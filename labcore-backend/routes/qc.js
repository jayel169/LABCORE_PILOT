const express = require('express');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { sdFor, zScore, evaluateLatest, evaluateSeries, hasReject } = require('../utils/westgard');

const router = express.Router();
const LAB_ROLES = ['admin', 'scientist', 'lab_manager'];
router.use(requireAuth, requireRole(...LAB_ROLES));

function isNumericInput(value) {
  return (typeof value === 'number' || typeof value === 'string') &&
    String(value).trim() !== '' && Number.isFinite(Number(value));
}

function facilityDate(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Accra',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function controlDto(row) {
  return {
    id: row.id,
    panel: row.panel,
    test: row.test,
    instrument: row.instrument,
    lot: row.lot,
    level: row.level,
    target: row.target,
    lowerLimit: row.lower_limit,
    upperLimit: row.upper_limit,
    sd: Number(row.sd) > 0 ? row.sd : null,
    effectiveSd: sdFor(row).sd,
    sdDerived: sdFor(row).derived,
    expiresOn: row.expires_on,
    active: !!row.active,
    createdAt: row.created_at,
    createdBy: row.created_by
  };
}

router.get('/controls', async (req, res) => {
  const rows = await db.prepare('SELECT * FROM qc_controls ORDER BY active DESC, panel, test, instrument, level').all();
  res.json(rows.map(controlDto));
});

router.post('/controls', async (req, res) => {
  const p = req.body || {};
  const panel = String(p.panel || '').trim();
  const test = String(p.test || '').trim();
  const instrument = String(p.instrument || '').trim();
  const lot = String(p.lot || '').trim();
  const level = String(p.level || '').trim();
  if (!isNumericInput(p.target) || !isNumericInput(p.lowerLimit) || !isNumericInput(p.upperLimit)) {
    return res.status(400).json({ error: 'invalid_control', message: 'Target and both QC limits are required.' });
  }
  const target = Number(p.target);
  const lowerLimit = Number(p.lowerLimit);
  const upperLimit = Number(p.upperLimit);
  const expiresOn = p.expiresOn ? String(p.expiresOn) : null;
  const hasSd = p.sd !== undefined && p.sd !== null && String(p.sd).trim() !== '';
  const sd = hasSd ? Number(p.sd) : 0;
  if (hasSd && (!isNumericInput(p.sd) || sd <= 0)) {
    return res.status(400).json({ error: 'invalid_sd', message: 'Standard deviation must be a number greater than zero.' });
  }

  if (!panel || !test || !instrument || !lot || !level ||
      !Number.isFinite(target) || !Number.isFinite(lowerLimit) ||
      !Number.isFinite(upperLimit) || lowerLimit >= upperLimit ||
      target < lowerLimit || target > upperLimit) {
    return res.status(400).json({ error: 'invalid_control', message: 'Enter panel, analyte, instrument, lot, level and valid target/limits (lower ≤ target ≤ upper).' });
  }
  if (expiresOn) {
    const expiryDate = new Date(expiresOn + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresOn) ||
        !Number.isFinite(expiryDate.getTime()) ||
        expiryDate.toISOString().slice(0, 10) !== expiresOn) {
      return res.status(400).json({ error: 'invalid_expiry_date' });
    }
  }
  if (expiresOn && expiresOn < facilityDate(new Date())) {
    return res.status(400).json({ error: 'control_expired', message: 'An expired control cannot be activated.' });
  }
  const duplicate = await db.prepare(`
    SELECT id FROM qc_controls
    WHERE active = 1 AND LOWER(panel) = LOWER(?) AND LOWER(test) = LOWER(?)
      AND LOWER(instrument) = LOWER(?) AND LOWER(lot) = LOWER(?) AND LOWER(level) = LOWER(?)
  `).get(panel, test, instrument, lot, level);
  if (duplicate) return res.status(409).json({ error: 'control_exists' });

  const id = uuid();
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO qc_controls
      (id, panel, test, instrument, lot, level, target, lower_limit, upper_limit, sd, expires_on, active, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, panel, test, instrument, lot, level, target, lowerLimit, upperLimit, sd, expiresOn, now, req.user.name);
  await writeAudit(req, 'qc.control.created', {
    entity: 'qc_control', entityId: id, panel, test,
    after: { instrument, lot, level, target, lowerLimit, upperLimit, sd: sd || null, expiresOn }
  });
  res.status(201).json(controlDto(await db.prepare('SELECT * FROM qc_controls WHERE id = ?').get(id)));
});

router.patch('/controls/:id/deactivate', requireRole('admin'), async (req, res) => {
  const control = await db.prepare('SELECT * FROM qc_controls WHERE id = ?').get(req.params.id);
  if (!control) return res.status(404).json({ error: 'control_not_found' });
  if (!control.active) return res.json({ ok: true, alreadyInactive: true });
  await db.prepare('UPDATE qc_controls SET active = 0 WHERE id = ?').run(control.id);
  await writeAudit(req, 'qc.control.deactivated', {
    entity: 'qc_control', entityId: control.id, panel: control.panel, test: control.test,
    before: { active: true }, after: { active: false }
  });
  res.json({ ok: true });
});

function parseRules(text) {
  if (!text) return [];
  try { const v = JSON.parse(text); return Array.isArray(v) ? v : []; } catch (_e) { return []; }
}

function runDto(row, control, fallbackFlags) {
  const c = control || row;
  const { sd } = sdFor(c);
  const stored = parseRules(row.rules);
  const flags = row.rules != null ? stored : (fallbackFlags || []);
  return {
    id: row.id,
    controlId: row.control_id,
    panel: c.panel,
    test: c.test,
    instrument: c.instrument,
    lot: c.lot,
    level: c.level,
    value: row.value,
    status: row.status,
    z: row.z_score != null ? row.z_score : zScore(row.value, c.target, sd),
    rules: flags,
    runAt: row.run_at,
    runBy: row.run_by,
    note: row.note || '',
    correctiveAction: row.corrective_action || '',
    reviewedBy: row.reviewed_by || null,
    reviewedAt: row.reviewed_at || null
  };
}

router.get('/runs', async (req, res) => {
  const where = [];
  const params = [];
  if (req.query.controlId) { where.push('r.control_id = ?'); params.push(String(req.query.controlId)); }
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 300, 1), 1000);
  const rows = await db.prepare(`
    SELECT r.*, c.panel, c.test, c.instrument, c.lot, c.level, c.target, c.lower_limit, c.upper_limit, c.sd
    FROM qc_runs r JOIN qc_controls c ON c.id = r.control_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY r.run_at DESC, r.id DESC LIMIT ${limit}
  `).all(...params);
  res.json(rows.map(row => runDto(row, row)));
});

/**
 * Levey-Jennings data for one control: points oldest-first with z-scores and
 * Westgard flags, plus summary statistics for the selected window.
 */
router.get('/controls/:id/chart', async (req, res) => {
  const control = await db.prepare('SELECT * FROM qc_controls WHERE id = ?').get(req.params.id);
  if (!control) return res.status(404).json({ error: 'control_not_found' });
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 0, 0), 3650);
  const rows = (await db.prepare(
    'SELECT * FROM qc_runs WHERE control_id = ? ORDER BY run_at DESC, id DESC LIMIT 1000'
  ).all(control.id)).reverse();

  const { sd, derived } = sdFor(control);
  const zs = rows.map(r => zScore(r.value, control.target, sd));
  const computed = evaluateSeries(zs);
  const cutoff = days ? new Date(Date.now() - days * 86400000).toISOString() : '';
  const points = [];
  rows.forEach((row, i) => {
    if (row.run_at >= cutoff) points.push(runDto(row, control, computed[i]));
  });

  const values = points.map(p => p.value);
  const n = values.length;
  const mean = n ? values.reduce((a, b) => a + b, 0) / n : null;
  const obsSd = n > 1 ? Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1)) : null;
  res.json({
    control: controlDto(control),
    points,
    stats: {
      n,
      mean,
      sd: obsSd,
      cv: mean && obsSd != null ? Math.abs(obsSd / mean) * 100 : null,
      biasPct: mean != null && Number(control.target) !== 0 ? ((mean - control.target) / control.target) * 100 : null,
      passRate: n ? (points.filter(p => p.status === 'Pass').length / n) * 100 : null,
      failures: points.filter(p => p.status === 'Fail').length,
      warnings: points.filter(p => p.status === 'Pass' && p.rules.length).length
    }
  });
});

/** Today's QC board: one entry per active control, plus headline counts. */
router.get('/status', async (req, res) => {
  const today = facilityDate(new Date());
  const controls = await db.prepare('SELECT * FROM qc_controls WHERE active = 1 ORDER BY panel, test, instrument, level').all();
  const items = [];
  for (const control of controls) {
    const latest = await db.prepare(`
      SELECT * FROM qc_runs WHERE control_id = ? AND substr(run_at, 1, 10) = ?
      ORDER BY run_at DESC, id DESC LIMIT 1
    `).get(control.id, today);
    const last = latest || await db.prepare(
      'SELECT run_at FROM qc_runs WHERE control_id = ? ORDER BY run_at DESC, id DESC LIMIT 1'
    ).get(control.id);
    const expired = !!control.expires_on && control.expires_on < today;
    let daysToExpiry = null;
    if (control.expires_on) {
      daysToExpiry = Math.round((Date.parse(control.expires_on + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
    }
    let state = 'pending';
    if (expired) state = 'expired';
    else if (latest) state = latest.status === 'Pass' ? 'passed' : 'failed';
    items.push({
      control: controlDto(control),
      state,
      daysToExpiry,
      expiringSoon: !expired && daysToExpiry != null && daysToExpiry <= 30,
      latestRun: latest ? runDto(latest, control) : null,
      lastRunAt: last ? last.run_at : null,
      needsReview: !!latest && latest.status === 'Fail' && !latest.corrective_action
    });
  }
  const count = state => items.filter(i => i.state === state).length;
  res.json({
    today,
    summary: {
      active: items.length,
      passed: count('passed'),
      failed: count('failed'),
      pending: count('pending'),
      expired: count('expired'),
      expiringSoon: items.filter(i => i.expiringSoon).length,
      awaitingReview: items.filter(i => i.needsReview).length
    },
    items
  });
});

router.post('/runs', async (req, res) => {
  const p = req.body || {};
  if (!isNumericInput(p.value)) {
    return res.status(400).json({ error: 'control_and_numeric_value_required' });
  }
  const value = Number(p.value);
  if (!p.controlId || !Number.isFinite(value)) {
    return res.status(400).json({ error: 'control_and_numeric_value_required' });
  }
  const control = await db.prepare('SELECT * FROM qc_controls WHERE id = ? AND active = 1').get(p.controlId);
  if (!control) return res.status(404).json({ error: 'active_control_not_found' });
  const today = facilityDate(new Date());
  if (control.expires_on && control.expires_on < today) {
    return res.status(409).json({ error: 'control_expired', message: 'Expired controls cannot be recorded.' });
  }

  const { sd } = sdFor(control);
  const z = zScore(value, control.target, sd);
  const history = (await db.prepare(
    'SELECT value FROM qc_runs WHERE control_id = ? ORDER BY run_at DESC, id DESC LIMIT 9'
  ).all(control.id)).reverse().map(r => zScore(r.value, control.target, sd));

  // Another level of the same analyte and instrument, already run today.
  let peerZ = null;
  const peers = await db.prepare(`
    SELECT * FROM qc_controls
    WHERE active = 1 AND id != ? AND LOWER(panel) = LOWER(?) AND LOWER(test) = LOWER(?) AND LOWER(instrument) = LOWER(?)
  `).all(control.id, control.panel, control.test, control.instrument);
  for (const peer of peers) {
    const peerRun = await db.prepare(
      'SELECT value FROM qc_runs WHERE control_id = ? AND substr(run_at, 1, 10) = ? ORDER BY run_at DESC, id DESC LIMIT 1'
    ).get(peer.id, today);
    if (peerRun) {
      const peerValue = zScore(peerRun.value, peer.target, sdFor(peer).sd);
      if (peerZ == null || Math.abs(peerValue) > Math.abs(peerZ)) peerZ = peerValue;
    }
  }

  const flags = evaluateLatest(history.concat(z), peerZ);
  const outsideLimits = value < control.lower_limit || value > control.upper_limit;
  const status = outsideLimits || hasReject(flags) ? 'Fail' : 'Pass';
  const id = uuid();
  const runAt = new Date().toISOString();
  const note = String(p.note || '').trim().slice(0, 1000);
  await db.prepare(`
    INSERT INTO qc_runs (id, control_id, value, status, run_at, run_by, note, z_score, rules)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, control.id, value, status, runAt, req.user.name, note, z, JSON.stringify(flags));
  await writeAudit(req, status === 'Pass' ? 'qc.run.passed' : 'qc.run.failed', {
    entity: 'qc_run', entityId: id, panel: control.panel, test: control.test,
    after: {
      controlId: control.id, value, status, z: Number(z.toFixed(2)),
      rules: flags.map(f => f.rule), instrument: control.instrument, lot: control.lot, level: control.level
    },
    note
  });
  res.status(201).json(runDto(
    { id, control_id: control.id, value, status, z_score: z, rules: JSON.stringify(flags), run_at: runAt, run_by: req.user.name, note },
    control
  ));
});

/** Record the corrective action taken for a failed (or warned) run. */
router.patch('/runs/:id/review', async (req, res) => {
  const run = await db.prepare('SELECT * FROM qc_runs WHERE id = ?').get(req.params.id);
  if (!run) return res.status(404).json({ error: 'run_not_found' });
  const action = String((req.body || {}).correctiveAction || '').trim().slice(0, 2000);
  if (action.length < 5) {
    return res.status(400).json({ error: 'corrective_action_required', message: 'Describe the corrective action taken (at least a few words).' });
  }
  const control = await db.prepare('SELECT * FROM qc_controls WHERE id = ?').get(run.control_id);
  const now = new Date().toISOString();
  await db.prepare('UPDATE qc_runs SET corrective_action = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?')
    .run(action, req.user.name, now, run.id);
  await writeAudit(req, 'qc.run.reviewed', {
    entity: 'qc_run', entityId: run.id, panel: control && control.panel, test: control && control.test,
    after: { correctiveAction: action }, note: action
  });
  res.json({ ok: true, reviewedBy: req.user.name, reviewedAt: now, correctiveAction: action });
});

module.exports = router;
