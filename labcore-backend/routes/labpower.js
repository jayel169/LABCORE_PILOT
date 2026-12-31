// routes/labpower.js — v7 bundle 3 API under /api/labpower
// Analysers + mappings + imports + unmatched, delta checks, critical
// escalation config/sweep, specimen rejection/recollection + custody,
// TAT dashboard data + CSV. See ANALYSER-DICOM-SETUP.md.
'use strict';

const express = require('express');
const multer = require('multer');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const lab = require('../utils/labpower');
const analyserUtil = require('../utils/analyser');

const router = express.Router();
const LAB = ['admin', 'scientist', 'lab_manager'];
const TRACKING = ['admin', 'scientist', 'lab_manager', 'nurse']; // v8.9.10 receptionist excluded
router.use(requireAuth);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 10, fieldSize: 64 * 1024 } });

function fail(res, e) {
  const status = e.status || (e.code && String(e.code).startsWith('invalid') ? 400 : 500);
  if (status >= 500) console.error('[labpower]', e);
  return res.status(status).json({
    error: e.code || 'labpower_failed',
    message: status >= 500 ? 'Import failed.' : e.message
  });
}
function parseJson(t, fb) { try { return t ? JSON.parse(t) : fb; } catch (e) { return fb; } }

// ---------- config (delta thresholds, escalation chain, rejection reasons) ----------
router.get('/config', requireRole(...LAB, 'billing'), async (req, res) => {
  const settings = await lab.getFacilitySettings();
  res.json({
    deltaThresholds: lab.deltaConfig(settings),
    criticalEscalation: lab.escalationConfig(settings),
    rejectionReasons: settings.specimenRejectionReasons || lab.REJECTION_REASONS
  });
});

router.put('/config', requireRole('admin'), async (req, res) => {
  const body = req.body || {};
  const settings = await lab.getFacilitySettings();
  if (body.deltaThresholds) settings.deltaThresholds = body.deltaThresholds;
  if (body.criticalEscalation) settings.criticalEscalation = body.criticalEscalation;
  if (Array.isArray(body.rejectionReasons) && body.rejectionReasons.length) {
    settings.specimenRejectionReasons = body.rejectionReasons.map(String).slice(0, 50);
  }
  await db.prepare(`
    INSERT INTO settings (key, value) VALUES ('facility', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(JSON.stringify(settings));
  await writeAudit(req, 'labpower.config.updated', {
    entity: 'facility-settings',
    after: { deltaThresholds: settings.deltaThresholds,
      criticalEscalation: settings.criticalEscalation },
    note: 'Delta / critical-escalation configuration updated'
  });
  res.json({ ok: true,
    deltaThresholds: lab.deltaConfig(settings),
    criticalEscalation: lab.escalationConfig(settings),
    rejectionReasons: settings.specimenRejectionReasons || lab.REJECTION_REASONS });
});

// ---------- analyser registry ----------
router.get('/analysers', requireRole(...LAB), async (req, res) => {
  const rows = await db.prepare('SELECT * FROM analysers ORDER BY name').all();
  const mappings = await db.prepare('SELECT * FROM analyser_mappings ORDER BY analyser_code').all();
  res.json(rows.map(a => ({
    id: a.id, name: a.name, department: a.department, protocol: a.protocol,
    config: parseJson(a.config_json, {}), active: !!a.active,
    createdBy: a.created_by, createdAt: a.created_at, updatedAt: a.updated_at,
    mappings: mappings.filter(m => m.analyser_id === a.id).map(m => ({
      id: m.id, analyserCode: m.analyser_code, panel: m.panel, analyte: m.analyte, unit: m.unit
    }))
  })));
});

router.post('/analysers', requireRole(...LAB), async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const protocol = String(b.protocol || 'csv').toLowerCase();
  if (!name || !['hl7', 'astm', 'csv'].includes(protocol)) {
    return res.status(400).json({ error: 'invalid_analyser', message: 'Name and protocol hl7|astm|csv required.' });
  }
  const id = b.id || 'AN-' + uuid();
  const at = new Date().toISOString();
  await db.prepare(`
    INSERT INTO analysers (id, name, department, protocol, config_json, active, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, department=excluded.department,
      protocol=excluded.protocol, config_json=excluded.config_json,
      active=excluded.active, updated_at=excluded.updated_at
  `).run(id, name, b.department || 'Laboratory', protocol,
    JSON.stringify(b.config || {}), b.active === false ? 0 : 1, req.user.name, at, at);
  await writeAudit(req, 'analyser.saved', { entity: 'analyser', entityId: id, note: name + ' (' + protocol + ')' });
  res.status(201).json({ id, name, protocol });
});

router.delete('/analysers/:id', requireRole('admin'), async (req, res) => {
  await db.prepare('UPDATE analysers SET active = 0, updated_at = ? WHERE id = ?')
    .run(new Date().toISOString(), req.params.id);
  await writeAudit(req, 'analyser.deactivated', { entity: 'analyser', entityId: req.params.id });
  res.json({ ok: true });
});

// ---------- test-code mappings ----------
router.post('/analysers/:id/mappings', requireRole(...LAB), async (req, res) => {
  const analyser = await db.prepare('SELECT * FROM analysers WHERE id = ?').get(req.params.id);
  if (!analyser) return res.status(404).json({ error: 'analyser_not_found' });
  const b = req.body || {};
  const code = String(b.analyserCode || b.code || '').trim();
  const panel = String(b.panel || '').trim();
  const analyte = String(b.analyte || '').trim();
  if (!code || !panel || !analyte) {
    return res.status(400).json({ error: 'invalid_mapping', message: 'analyserCode, panel and analyte required.' });
  }
  const id = b.id || 'MAP-' + uuid();
  await db.prepare(`
    INSERT INTO analyser_mappings (id, analyser_id, analyser_code, panel, analyte, unit)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(analyser_id, analyser_code) DO UPDATE SET
      panel=excluded.panel, analyte=excluded.analyte, unit=excluded.unit
  `).run(id, analyser.id, code, panel, analyte, b.unit || null);
  await writeAudit(req, 'analyser.mapping.saved', {
    entity: 'analyser', entityId: analyser.id, panel, test: analyte,
    note: code + ' → ' + panel + ' / ' + analyte
  });
  res.status(201).json({ id, analyserId: analyser.id, analyserCode: code, panel, analyte, unit: b.unit || null });
});

router.delete('/analysers/:id/mappings/:mappingId', requireRole(...LAB), async (req, res) => {
  const result = await db.prepare('DELETE FROM analyser_mappings WHERE id = ? AND analyser_id = ?')
    .run(req.params.mappingId, req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'mapping_not_found' });
  await writeAudit(req, 'analyser.mapping.deleted', { entity: 'analyser', entityId: req.params.id });
  res.json({ ok: true });
});

// ---------- imports ----------
async function loadAnalyser(id) {
  if (!id) return null;
  return db.prepare('SELECT * FROM analysers WHERE id = ?').get(id);
}

router.post('/import', requireRole(...LAB), async (req, res) => {
  try {
    const b = req.body || {};
    const analyser = await loadAnalyser(b.analyserId);
    if (b.analyserId && !analyser) return res.status(404).json({ error: 'analyser_not_found' });
    const protocol = String(b.protocol || (analyser && analyser.protocol) || 'csv').toLowerCase();
    if (!b.text || !String(b.text).trim()) {
      return res.status(400).json({ error: 'message_text_required' });
    }
    const summary = await lab.processImport(req, analyser, protocol, String(b.text), b.source || 'paste');
    res.status(201).json(summary);
  } catch (e) { return fail(res, e); }
});

router.post('/import/file', requireRole(...LAB), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'file_required' });
    const analyser = await loadAnalyser(req.body && req.body.analyserId);
    if (req.body && req.body.analyserId && !analyser) {
      return res.status(404).json({ error: 'analyser_not_found' });
    }
    const protocol = String((req.body && req.body.protocol) ||
      (analyser && analyser.protocol) || 'csv').toLowerCase();
    const summary = await lab.processImport(req, analyser, protocol,
      req.file.buffer.toString('utf8'), 'file:' + (req.file.originalname || 'upload'));
    res.status(201).json(summary);
  } catch (e) { return fail(res, e); }
});

router.get('/imports', requireRole(...LAB), async (req, res) => {
  const rows = await db.prepare(
    'SELECT * FROM analyser_imports ORDER BY created_at DESC LIMIT 100').all();
  res.json(rows.map(r => ({
    id: r.id, analyserId: r.analyser_id, source: r.source, status: r.status,
    matched: r.matched, unmatched: r.unmatched, duplicates: r.duplicates,
    createdBy: r.created_by, createdAt: r.created_at,
    details: parseJson(r.detail, [])
  })));
});

// Simulator: generate a demo message for a real specimen on the worklist
// (fictional values) and optionally import it straight away.
router.post('/simulate', requireRole(...LAB), async (req, res) => {
  try {
    const b = req.body || {};
    const specimenId = String(b.specimenId || '').trim();
    if (!specimenId) return res.status(400).json({ error: 'specimen_id_required' });
    const analyser = await loadAnalyser(b.analyserId);
    const protocol = String(b.protocol || (analyser && analyser.protocol) || 'hl7').toLowerCase();
    const specimen = await db.prepare('SELECT * FROM specimens WHERE specimen_id = ?').get(specimenId);
    let results = Array.isArray(b.results) ? b.results : null;
    if (!results) {
      const mappings = analyser
        ? await db.prepare('SELECT * FROM analyser_mappings WHERE analyser_id = ?').all(analyser.id)
        : [];
      results = mappings.map((m, i) => ({
        code: m.analyser_code, analyte: m.analyte, unit: m.unit || '',
        value: String(10 + i * 3.5) // fictional demo values
      }));
      if (!results.length) {
        return res.status(400).json({ error: 'no_mappings',
          message: 'Add test-code mappings first, or pass results[] explicitly.' });
      }
    }
    const payload = {
      specimenId,
      patientId: specimen ? specimen.patient_id : (b.patientId || ''),
      patientName: specimen ? specimen.patient_name : 'Demo Patient',
      analyserName: analyser ? analyser.name : 'DEMO-ANALYSER',
      results
    };
    const text = protocol === 'csv' ? analyserUtil.generateCSV(payload)
      : protocol === 'astm' ? analyserUtil.generateASTM(payload)
      : analyserUtil.generateHL7(payload);
    if (b.import) {
      if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_DATA !== 'true') {
        return res.status(403).json({ error: 'simulator_import_disabled_in_production',
          message: 'Simulator can generate a message but cannot import fictional values in production.' });
      }
      const summary = await lab.processImport(req, analyser, protocol, text, 'simulator');
      return res.status(201).json({ protocol, text, import: summary });
    }
    res.json({ protocol, text });
  } catch (e) { return fail(res, e); }
});

// ---------- unmatched queue ----------
router.get('/unmatched', requireRole(...LAB), async (req, res) => {
  const status = String(req.query.status || 'pending');
  const rows = await db.prepare(`
    SELECT u.*, a.name AS analyser_name FROM analyser_unmatched u
    LEFT JOIN analysers a ON a.id = u.analyser_id
    WHERE u.status = ? ORDER BY u.created_at DESC LIMIT 500
  `).all(status);
  res.json(rows.map(r => ({
    id: r.id, importId: r.import_id, analyserId: r.analyser_id, analyserName: r.analyser_name,
    specimenId: r.specimen_id, code: r.analyser_code, value: r.value, unit: r.unit,
    raw: r.raw, status: r.status, resolvedOrderId: r.resolved_order_id,
    resolvedBy: r.resolved_by, resolvedAt: r.resolved_at, createdAt: r.created_at
  })));
});

// Resolve: { panel, analyte, unit?, saveMapping? } maps the code (and
// optionally saves the mapping for next time) then re-applies the value.
// Or { orderId, analyte } assigns straight onto a chosen order.
router.post('/unmatched/:id/resolve', requireRole(...LAB), async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM analyser_unmatched WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'unmatched_not_found' });
    if (row.status !== 'pending') return res.status(409).json({ error: 'already_' + row.status });
    const b = req.body || {};
    const analyser = await loadAnalyser(row.analyser_id);
    const ctx = await lab.loadPanelsAndRanges();
    let mapping = null;
    let result = { specimenId: row.specimen_id, code: row.analyser_code,
      value: row.value, unit: row.unit || '', raw: row.raw };

    if (b.orderId) {
      const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(b.orderId);
      if (!order) return res.status(404).json({ error: 'order_not_found' });
      mapping = { panel: order.item, analyte: String(b.analyte || '').trim(), unit: b.unit || row.unit };
      if (!mapping.analyte) return res.status(400).json({ error: 'analyte_required' });
      result.specimenId = order.specimen_id;
    } else {
      mapping = { panel: String(b.panel || '').trim(),
        analyte: String(b.analyte || '').trim(), unit: b.unit || row.unit };
      if (!mapping.panel || !mapping.analyte) {
        return res.status(400).json({ error: 'panel_and_analyte_required' });
      }
      if (b.saveMapping && analyser) {
        await db.prepare(`
          INSERT INTO analyser_mappings (id, analyser_id, analyser_code, panel, analyte, unit)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(analyser_id, analyser_code) DO UPDATE SET
            panel=excluded.panel, analyte=excluded.analyte, unit=excluded.unit
        `).run('MAP-' + uuid(), analyser.id, row.analyser_code,
          mapping.panel, mapping.analyte, mapping.unit || null);
      }
    }
    const applied = await lab.applyResult(req, analyser, mapping, result, ctx);
    if (applied.outcome === 'unmatched') {
      return res.status(409).json({ error: 'still_unmatched', reason: applied.reason });
    }
    await db.prepare(`
      UPDATE analyser_unmatched SET status = 'resolved', resolved_order_id = ?,
        resolved_by = ?, resolved_at = ? WHERE id = ?
    `).run(applied.orderId || null, req.user.name, new Date().toISOString(), row.id);
    await writeAudit(req, 'analyser.unmatched.resolved', {
      entity: 'analyser_unmatched', entityId: row.id, specimenId: row.specimen_id,
      panel: mapping.panel, test: mapping.analyte,
      note: row.analyser_code + ' → ' + mapping.panel + ' / ' + mapping.analyte
    });
    res.json({ ok: true, applied });
  } catch (e) { return fail(res, e); }
});

router.post('/unmatched/:id/ignore', requireRole(...LAB), async (req, res) => {
  const row = await db.prepare('SELECT * FROM analyser_unmatched WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'unmatched_not_found' });
  await db.prepare(`
    UPDATE analyser_unmatched SET status = 'ignored', resolved_by = ?, resolved_at = ? WHERE id = ?
  `).run(req.user.name, new Date().toISOString(), row.id);
  await writeAudit(req, 'analyser.unmatched.ignored', {
    entity: 'analyser_unmatched', entityId: row.id, specimenId: row.specimen_id,
    note: String((req.body || {}).note || row.analyser_code)
  });
  res.json({ ok: true });
});

// ---------- delta checks ----------
router.get('/orders/:orderId/delta', requireRole(...LAB, 'doctor'), async (req, res) => {
  const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.orderId);
  if (!order) return res.status(404).json({ error: 'order_not_found' });
  if (order.delta_flag_json) return res.json(parseJson(order.delta_flag_json, { flags: [] }));
  const payload = await lab.computeAndStoreDelta(order);
  res.json(payload);
});

// Manual-entry hook: result-entry (or any client) posts the values being
// typed; flags are computed against the previous validated result and
// stored on the order. Does not save the results themselves.
router.post('/delta/check', requireRole(...LAB), async (req, res) => {
  const b = req.body || {};
  const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(b.orderId || '');
  if (!order) return res.status(404).json({ error: 'order_not_found' });
  const results = {};
  Object.entries(b.results || {}).forEach(([analyte, entry]) => {
    results[analyte] = (entry && typeof entry === 'object') ? entry : { value: entry };
  });
  const payload = await lab.computeAndStoreDelta(order, results);
  res.json(payload);
});

// ---------- critical escalation ----------
router.post('/escalation/sweep', requireRole(...LAB), async (req, res) => {
  try { res.json(await lab.runEscalationSweep()); } catch (e) { return fail(res, e); }
});

// ---------- specimen rejection / recollection / custody ----------
router.get('/rejection-reasons', requireRole(...TRACKING), async (req, res) => {
  const settings = await lab.getFacilitySettings();
  res.json(settings.specimenRejectionReasons || lab.REJECTION_REASONS);
});

router.post('/specimens/:id/reject', requireRole(...TRACKING), async (req, res) => {
  try {
    const b = req.body || {};
    const reason = String(b.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'rejection_reason_required' });
    const result = await lab.rejectSpecimen(req, req.params.id, reason,
      String(b.detail || '').trim(), { createRecollection: b.createRecollection, location: b.location });
    res.status(201).json(result);
  } catch (e) { return fail(res, e); }
});

router.get('/rejections', requireRole(...TRACKING, 'billing'), async (req, res) => {
  const rows = await db.prepare(`
    SELECT r.*, s.patient_name FROM specimen_rejections r
    LEFT JOIN specimens s ON s.specimen_id = r.specimen_id
    ORDER BY r.created_at DESC LIMIT 500
  `).all();
  const byReason = {};
  rows.forEach(r => { byReason[r.reason] = (byReason[r.reason] || 0) + 1; });
  res.json({
    rejections: rows.map(r => ({
      id: r.id, specimenId: r.specimen_id, patientId: r.patient_id,
      patientName: r.patient_name, visitId: r.visit_id, reason: r.reason,
      detail: r.detail, recollectionSpecimenId: r.recollection_specimen_id,
      recollectionOrderId: r.recollection_order_id, status: r.status,
      rejectedBy: r.rejected_by_name, notified: !!r.notified, createdAt: r.created_at
    })),
    byReason: Object.entries(byReason).map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
  });
});

router.post('/rejections/:id/close', requireRole(...LAB), async (req, res) => {
  const result = await db.prepare(
    "UPDATE specimen_rejections SET status = 'closed', updated_at = ? WHERE id = ?")
    .run(new Date().toISOString(), req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'rejection_not_found' });
  res.json({ ok: true });
});

// Custody scan/transfer: { location, note?, status? } — from_location is
// taken from the previous event unless supplied. Status defaults to the
// current status (a pure location move), or 'transferred' is recorded as
// a custody note on the current status so the state machine stays intact.
router.post('/specimens/:id/custody', requireRole(...TRACKING), async (req, res) => {
  try {
    const specimen = await db.prepare('SELECT * FROM specimens WHERE specimen_id = ?').get(req.params.id);
    if (!specimen) return res.status(404).json({ error: 'specimen_not_found' });
    const b = req.body || {};
    const location = String(b.location || '').trim();
    if (!location) return res.status(400).json({ error: 'location_required' });
    const current = await lab.currentSpecimenEvent(req.params.id);
    const requestedStatus = String(b.status || '').toLowerCase();
    const CUSTODY_STATUSES = ['received', 'transferred', 'in_transit', 'at_lab', 'stored', 'dispatched'];
    if (requestedStatus && !CUSTODY_STATUSES.includes(requestedStatus)) {
      return res.status(400).json({ error: 'invalid_custody_status',
        message: 'Custody cannot set specimen state; use rejection/disposal workflows.' });
    }
    const status = requestedStatus || (current && current.status) || 'received';
    const lastLocated = await db.prepare(`
      SELECT location FROM specimen_events
      WHERE specimen_id = ? AND location IS NOT NULL ORDER BY at DESC, id DESC LIMIT 1
    `).get(req.params.id);
    const fromLocation = b.fromLocation || (lastLocated && lastLocated.location) || null;
    const event = await lab.addCustodyEvent(req, specimen, status,
      String(b.note || ('Custody: ' + (fromLocation || '—') + ' → ' + location)),
      location, fromLocation);
    res.status(201).json(event);
  } catch (e) { return fail(res, e); }
});

router.get('/specimens/:id/custody', requireRole(...TRACKING), async (req, res) => {
  const specimen = await db.prepare('SELECT * FROM specimens WHERE specimen_id = ?').get(req.params.id);
  if (!specimen) return res.status(404).json({ error: 'specimen_not_found' });
  const events = await db.prepare(`
    SELECT * FROM specimen_events WHERE specimen_id = ? ORDER BY at ASC, id ASC
  `).all(req.params.id);
  res.json({
    specimenId: specimen.specimen_id, patientId: specimen.patient_id,
    patientName: specimen.patient_name, visitId: specimen.visit_id,
    currentLocation: events.length ? events[events.length - 1].location : null,
    events: events.map(e => ({
      status: e.status, at: e.at, by: e.by_name, note: e.note || '',
      location: e.location || null, fromLocation: e.from_location || null
    }))
  });
});

// ---------- TAT dashboard ----------
router.get('/tat', requireRole(...LAB, 'billing', 'receptionist'), async (req, res) => {
  try {
    res.json(await lab.computeTat({ from: req.query.from, to: req.query.to }));
  } catch (e) { return fail(res, e); }
});

router.get('/tat.csv', requireRole(...LAB, 'billing', 'receptionist'), async (req, res) => {
  try {
    const tat = await lab.computeTat({ from: req.query.from, to: req.query.to });
    const esc = require('../utils/security').csvSafeCell;
    const lines = ['section,name,completed,median_hours,p90_hours,mean_hours,target_hours,within_target_percent,open,overdue'];
    const push = (section, rows) => rows.forEach(r => lines.push([
      section, r.name, r.count, r.medianHours, r.p90Hours, r.meanHours,
      r.targetHours, r.withinTargetPercent, r.open, r.overdue].map(esc).join(',')));
    push('test', tat.byTest);
    push('department', tat.byDepartment);
    push('staff', tat.byStaff);
    push('requesting_doctor', tat.byDoctor);
    lines.push('');
    lines.push('overdue_order,patient,visit,specimen,test,priority,start,age_hours,target_hours');
    tat.overdueList.forEach(o => lines.push([
      o.orderId, o.patientName, o.visitId, o.specimenId, o.test, o.priority,
      o.startAt, o.hours, o.targetHours].map(esc).join(',')));
    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', 'attachment; filename="labcore-tat.csv"');
    res.send(lines.join('\n'));
  } catch (e) { return fail(res, e); }
});

module.exports = router;
