// utils/labpower.js — v7 bundle 3 core: analyser import application, delta
// checks, critical-alert escalation, specimen rejection/recollection +
// chain of custody, radiologist assignment, TAT maths.
//
// Safety invariants:
//  - Analyser results are entered as Preliminary only. They are NEVER
//    auto-validated: QC gate + four-eyes in routes/encounters.js still
//    apply at validation exactly as for manual entry.
//  - Re-importing the same specimen/code/value is idempotent (duplicate).
//  - Nothing here deletes clinical records; rejection/recollection append.
'use strict';

const { v4: uuid } = require('uuid');
const db = require('../db');
const { writeAudit } = require('./audit');
const reservedIds = require('./reserved-ids');
const analyserUtil = require('./analyser');
const { notifyRoles, buildLink } = require('./notify');

const REJECTION_REASONS = [
  'Haemolysed', 'Clotted', 'Insufficient volume', 'Wrong container',
  'Unlabelled / mislabelled', 'Leaking / broken container', 'Too old / delayed',
  'Contaminated', 'Wrong specimen type', 'Other'
];

function nowIso() { return new Date().toISOString(); }
function parseJson(text, fallback) {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch (e) { return fallback; }
}

// ---------- facility settings (shared 'facility' JSON blob) ----------
async function getFacilitySettings() {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
  return row ? parseJson(row.value, {}) : {};
}

function deltaConfig(settings) {
  const cfg = (settings && settings.deltaThresholds) || {};
  return {
    defaultPercent: Number.isFinite(Number(cfg.defaultPercent)) && Number(cfg.defaultPercent) > 0
      ? Number(cfg.defaultPercent) : 25,
    analytes: (cfg.analytes && typeof cfg.analytes === 'object') ? cfg.analytes : {}
  };
}

function escalationConfig(settings) {
  const cfg = (settings && settings.criticalEscalation) || {};
  let minutes = Array.isArray(cfg.minutes) ? cfg.minutes.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
  if (!minutes.length) {
    const base = Number(settings && settings.critEscalationMinutes);
    const first = Number.isFinite(base) && base >= 5 ? base : 15;
    minutes = [first, first * 2, first * 4];
  }
  return {
    minutes,
    contacts: Array.isArray(cfg.contacts) ? cfg.contacts.filter(c => c && (c.name || c.role || c.phone)) : []
  };
}

// ---------- WhatsApp hook (WS2 owns utils/whatsapp; guard everything) ----------
async function whatsappHook(payload) {
  try {
    const wa = require('./whatsapp');
    if (wa && typeof wa.enqueueTemplate === 'function') {
      return await wa.enqueueTemplate(payload);
    }
  } catch (e) { /* stub/absent during parallel work — simulated below */ }
  return { simulated: true, template: payload.template };
}

// ---------- delta checks ----------
const resultValues = require('./result-values');
function computeDelta(analyte, newValue, previousValue, cfg) {
  // Censored results (>30, <0.5) have no exact value: delta is skipped,
  // never computed from the bound as if it were the result.
  const parsedNew = resultValues.parseNumericResult(newValue);
  const parsedPrev = resultValues.parseNumericResult(previousValue);
  if (!parsedNew || !parsedPrev || parsedNew.censored || parsedPrev.censored) return null;
  const n = Number(newValue);
  const p = Number(previousValue);
  if (!Number.isFinite(n) || !Number.isFinite(p)) return null;
  const per = (cfg.analytes && (cfg.analytes[analyte] ||
    cfg.analytes[Object.keys(cfg.analytes).find(k => k.toLowerCase() === String(analyte).toLowerCase())])) || {};
  const percentThreshold = Number.isFinite(Number(per.percent)) && Number(per.percent) > 0
    ? Number(per.percent) : cfg.defaultPercent;
  const absoluteThreshold = Number.isFinite(Number(per.absolute)) && Number(per.absolute) > 0
    ? Number(per.absolute) : null;
  const absoluteChange = n - p;
  const percentChange = p !== 0 ? (absoluteChange / Math.abs(p)) * 100 : null;
  const percentHit = percentChange != null && Math.abs(percentChange) >= percentThreshold;
  const absoluteHit = absoluteThreshold != null && Math.abs(absoluteChange) >= absoluteThreshold;
  if (!percentHit && !absoluteHit) return null;
  return {
    analyte,
    previousValue: p,
    newValue: n,
    absoluteChange: Number(absoluteChange.toFixed(4)),
    percentChange: percentChange == null ? null : Number(percentChange.toFixed(1)),
    direction: absoluteChange > 0 ? 'up' : 'down',
    percentThreshold,
    absoluteThreshold,
    triggeredBy: percentHit && absoluteHit ? 'percent+absolute' : percentHit ? 'percent' : 'absolute'
  };
}

async function previousValidatedResult(patientId, panel, analyte, excludeOrderId) {
  const rows = await db.prepare(`
    SELECT id, item, data_json, validated_at FROM orders
    WHERE patient_id = ? AND type = 'Laboratory'
      AND (result_status = 'Validated' OR status = 'Validated' OR status = 'Completed')
      AND deleted_at IS NULL
    ORDER BY COALESCE(validated_at, ordered_at) DESC LIMIT 200
  `).all(patientId);
  for (const row of rows) {
    if (excludeOrderId && row.id === excludeOrderId) continue;
    if (panel && String(row.item || '').toLowerCase() !== String(panel).toLowerCase()) continue;
    const data = parseJson(row.data_json, {});
    const results = data.results || {};
    const key = Object.keys(results).find(k => k.toLowerCase() === String(analyte).toLowerCase());
    if (!key) continue;
    const entry = results[key] || {};
    if (entry.value == null || String(entry.value).trim() === '') continue;
    const parsedPrev = resultValues.parseNumericResult(entry.value);
    if (!parsedPrev || parsedPrev.censored) continue;
    return { orderId: row.id, value: parsedPrev.value, unit: entry.unit || '',
      validatedAt: row.validated_at || data.validatedAt || null };
  }
  return null;
}

async function computeAndStoreDelta(orderRow, resultsOverride) {
  const settings = await getFacilitySettings();
  const cfg = deltaConfig(settings);
  const data = parseJson(orderRow.data_json, {});
  const results = resultsOverride || data.results || {};
  const flags = [];
  for (const [analyte, entry] of Object.entries(results)) {
    if (!entry || entry.value == null || String(entry.value).trim() === '') continue;
    const prev = await previousValidatedResult(orderRow.patient_id, orderRow.item, analyte, orderRow.id);
    if (!prev) continue;
    const flag = computeDelta(analyte, entry.value, prev.value, cfg);
    if (flag) flags.push(Object.assign(flag, {
      unit: entry.unit || prev.unit || '',
      previousOrderId: prev.orderId,
      previousValidatedAt: prev.validatedAt
    }));
  }
  const payload = { computedAt: nowIso(), flags };
  await db.prepare('UPDATE orders SET delta_flag_json = ? WHERE id = ?')
    .run(JSON.stringify(payload), orderRow.id);
  return payload;
}

// ---------- analyser import application ----------
async function loadPanelsAndRanges() {
  const panelRows = await db.prepare('SELECT id, name, code, data_json FROM panels').all();
  const panels = panelRows.map(r => {
    const data = parseJson(r.data_json, {});
    return { id: r.id, name: r.name, code: r.code, tests: data.tests || [] };
  });
  const rangeRows = await db.prepare('SELECT panel_id, data_json FROM reference_ranges').all();
  const ranges = {};
  rangeRows.forEach(r => { ranges[r.panel_id] = parseJson(r.data_json, {}); });
  return { panels, ranges };
}

function panelMatches(panelName, orderItem, panels) {
  const wanted = String(panelName || '').toLowerCase();
  if (String(orderItem || '').toLowerCase() === wanted) return true;
  const panel = panels.find(p =>
    String(p.name).toLowerCase() === wanted || String(p.code || '').toLowerCase() === wanted ||
    String(p.id).toLowerCase() === wanted);
  if (!panel) return false;
  const item = String(orderItem || '').toLowerCase();
  return item === String(panel.name).toLowerCase() ||
    item === String(panel.code || '').toLowerCase() || item === String(panel.id).toLowerCase();
}

function rangeFor(panels, ranges, panelName, analyte) {
  const panel = panels.find(p =>
    String(p.name).toLowerCase() === String(panelName).toLowerCase() ||
    String(p.code || '').toLowerCase() === String(panelName).toLowerCase() ||
    String(p.id).toLowerCase() === String(panelName).toLowerCase());
  if (panel && ranges[panel.id]) {
    const hit = analyserUtil.findRange(ranges[panel.id], analyte);
    if (hit) return hit;
  }
  for (const blob of Object.values(ranges)) {
    const hit = analyserUtil.findRange(blob, analyte);
    if (hit) return hit;
  }
  return null;
}

async function applyResult(req, analyser, mapping, result, ctx) {
  if (!mapping) return { outcome: 'unmatched', reason: 'unmapped_code' };
  if (!result.specimenId) return { outcome: 'unmatched', reason: 'missing_specimen' };

  const orders = await db.prepare(`
    SELECT * FROM orders
    WHERE specimen_id = ? AND type = 'Laboratory' AND deleted_at IS NULL
    ORDER BY ordered_at ASC
  `).all(result.specimenId);
  if (!orders.length) return { outcome: 'unmatched', reason: 'specimen_not_found' };

  const candidates = orders.filter(o => panelMatches(mapping.panel, o.item, ctx.panels));
  if (!candidates.length) return { outcome: 'unmatched', reason: 'no_order_for_panel' };
  const order = candidates.find(o => !['Validated', 'Awaiting Validation'].includes(o.result_status)) ||
    candidates[0];
  if (order.result_status === 'Validated' || order.status === 'Validated' || order.status === 'Completed') {
    return { outcome: 'unmatched', reason: 'order_already_validated', orderId: order.id };
  }
  if (order.result_status === 'Awaiting Validation') {
    return { outcome: 'unmatched', reason: 'order_locked_for_validation', orderId: order.id };
  }

  // Patient cross-check: message patient must match the specimen's order.
  if (result.patientId && String(result.patientId) !== String(order.patient_id)) {
    return { outcome: 'unmatched', reason: 'patient_mismatch', orderId: order.id };
  }
  // Payment gate parity with manual entry.
  try {
    const { getVisitPayment } = require('./payment');
    const pay = await getVisitPayment(order.encounter_id, order.patient_id, 'result');
    if (!pay.ok) return { outcome: 'unmatched', reason: 'payment_required', orderId: order.id };
  } catch (e) { /* gate errors fail closed below via unmatched */ 
    return { outcome: 'unmatched', reason: 'payment_check_failed', orderId: order.id };
  }
  if (String(result.value).length > 100) {
    return { outcome: 'unmatched', reason: 'value_too_long', orderId: order.id };
  }
  const data = parseJson(order.data_json, {});
  data.results = data.results || {};
  const existingKey = Object.keys(data.results)
    .find(k => k.toLowerCase() === String(mapping.analyte).toLowerCase());
  const analyteKey = existingKey || mapping.analyte;
  const existing = data.results[analyteKey];
  if (existing && String(existing.value) === String(result.value) &&
      existing.source === 'analyser' &&
      String(existing.analyserCode || '').toLowerCase() === String(result.code).toLowerCase()) {
    return { outcome: 'duplicate', orderId: order.id };
  }

  // Never silently overwrite a manually entered value.
  if (existing && existing.value != null && String(existing.value) !== '' &&
      existing.source !== 'analyser' &&
      String(existing.value) !== String(result.value)) {
    return { outcome: 'unmatched', reason: 'manual_value_exists', orderId: order.id };
  }
  const unit = result.unit || mapping.unit || (existing && existing.unit) || '';
  const range = rangeFor(ctx.panels, ctx.ranges, mapping.panel, mapping.analyte);
  const flag = analyserUtil.flagValue(result.value, range) || result.flag || '';
  const at = nowIso();
  data.results[analyteKey] = Object.assign({}, existing || {}, {
    value: result.value,
    unit,
    flag,
    source: 'analyser',
    analyserId: analyser ? analyser.id : null,
    analyserName: analyser ? analyser.name : null,
    analyserCode: result.code,
    importedAt: at,
    importedBy: req.user.name
  });
  if (analyser && analyser.name && !data.instrument) data.instrument = analyser.name;
  if (!data.enteredAt) data.enteredAt = at;
  if (!data.enteredBy) { data.enteredBy = req.user.name; data.enteredById = req.user.id; }
  data.resultStatus = 'Preliminary';
  data.status = 'Preliminary';
  data.auditTrail = Array.isArray(data.auditTrail) ? data.auditTrail : [];
  data.auditTrail.push({ event: 'Analyser result imported (Preliminary)', by: req.user.name, at,
    note: (analyser ? analyser.name + ' · ' : '') + result.code + ' → ' + mapping.analyte +
      ' · ' + (existing && existing.value != null ? String(existing.value) : '∅') + ' → ' + String(result.value) });

  await db.prepare(`
    UPDATE orders SET status = 'Preliminary', result_status = 'Preliminary',
      entered_at = COALESCE(entered_at, ?), entered_by = COALESCE(entered_by, ?),
      data_json = ?, updated_at = ?
    WHERE id = ?
  `).run(at, req.user.name, JSON.stringify(data), at, order.id);

  try {
    const fresh = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    const delta = await computeAndStoreDelta(fresh);
    data.deltaFlags = delta.flags;
    await db.prepare('UPDATE orders SET data_json = ? WHERE id = ?')
      .run(JSON.stringify(data), order.id);
  } catch (e) { console.warn('[labpower] delta after import failed:', e.message); }

  try {
    await require('./specimen-sync').syncSpecimenFromResults(req, result.specimenId);
  } catch (e) { /* non-fatal */ }

  return { outcome: 'matched', orderId: order.id, flag, analyte: mapping.analyte, panel: order.item };
}

async function processImport(req, analyser, protocol, text, source) {
  if (analyser && !analyser.active) {
    throw Object.assign(new Error('Analyser is inactive'), { status: 409, code: 'analyser_inactive' });
  }
  if (String(text || '').length > 5 * 1024 * 1024) {
    throw Object.assign(new Error('Import too large'), { status: 413, code: 'import_too_large' });
  }
  const parsed = analyserUtil.parseAnalyserMessage(protocol, text);
  if (parsed.length > 5000) {
    throw Object.assign(new Error('Too many results in one import'), { status: 413, code: 'import_too_large' });
  }
  const mappings = analyser
    ? await db.prepare('SELECT * FROM analyser_mappings WHERE analyser_id = ?').all(analyser.id)
    : [];
  const mappingByCode = new Map(mappings.map(m => [String(m.analyser_code).toLowerCase(), m]));
  const ctx = await loadPanelsAndRanges();
  const importId = 'IMP-' + uuid();
  const at = nowIso();
  let matched = 0; let unmatched = 0; let duplicates = 0;
  const details = [];

  for (const result of parsed) {
    const mapping = mappingByCode.get(String(result.code).toLowerCase()) || null;
    const applied = await applyResult(req, analyser, mapping, result, ctx);
    if (applied.outcome === 'matched') matched++;
    else if (applied.outcome === 'duplicate') duplicates++;
    else {
      unmatched++;
      await db.prepare(`
        INSERT INTO analyser_unmatched
          (id, import_id, analyser_id, specimen_id, analyser_code, value, unit, raw, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run('UNM-' + uuid(), importId, analyser ? analyser.id : null,
        result.specimenId || null, result.code, String(result.value),
        result.unit || null, (applied.reason + ' :: ' + (result.raw || '')).slice(0, 2000), at);
    }
    details.push(Object.assign({ code: result.code, specimenId: result.specimenId,
      value: result.value }, applied));
  }

  await db.prepare(`
    INSERT INTO analyser_imports
      (id, analyser_id, source, filename, status, matched, unmatched, duplicates, detail, created_by, created_at)
    VALUES (?, ?, ?, ?, 'processed', ?, ?, ?, ?, ?, ?)
  `).run(importId, analyser ? analyser.id : null, source || protocol, null,
    matched, unmatched, duplicates,
    JSON.stringify(details).slice(0, 8000), req.user.name, at);

  await writeAudit(req, 'analyser.import', {
    entity: 'analyser_import', entityId: importId,
    note: (analyser ? analyser.name : 'Unregistered') + ' ' + protocol +
      ': ' + matched + ' matched, ' + duplicates + ' duplicate, ' + unmatched + ' unmatched'
  });
  return { importId, protocol, total: parsed.length, matched, duplicates, unmatched, details };
}

// ---------- critical-alert escalation ----------
/**
 * Escalate unacknowledged critical alerts through the configured chain.
 * Level 0 = raised. When age passes minutes[level], level++ and the alert
 * is escalated to contacts[level-1] (or the next role pool when no contact
 * list is configured: doctor -> scientist -> admin). Acknowledgement (or
 * supersede) stops escalation because only active unacknowledged rows are
 * swept. Idempotent per level via the escalation_level guard in UPDATE.
 * `now` injectable for tests.
 */
async function runEscalationSweep(now) {
  const settings = await getFacilitySettings();
  const cfg = escalationConfig(settings);
  const at = now ? new Date(now) : new Date();
  const atIso = at.toISOString();
  const alerts = await db.prepare(`
    SELECT * FROM critical_alerts
    WHERE is_active = 1 AND status NOT IN ('acknowledged', 'prompted')
    ORDER BY created_at DESC LIMIT 500
  `).all();
  const escalated = [];
  for (const alert of alerts) {
    const level = Number(alert.escalation_level) || 0;
    if (level >= cfg.minutes.length) continue;
    const ageMinutes = (at.getTime() - Date.parse(alert.created_at)) / 60000;
    if (!Number.isFinite(ageMinutes) || ageMinutes < cfg.minutes[level]) continue;

    const nextLevel = level + 1;
    const contact = cfg.contacts[level] || null;
    const rolePool = ['doctor', 'scientist', 'lab_manager', 'admin'];
    const escalatedTo = contact
      ? [contact.name, contact.role].filter(Boolean).join(' · ') || contact.phone
      : 'role:' + rolePool[Math.min(level, rolePool.length - 1)];
    const nextAt = nextLevel < cfg.minutes.length
      ? new Date(Date.parse(alert.created_at) + cfg.minutes[nextLevel] * 60000).toISOString()
      : null;

    const updated = await db.prepare(`
      UPDATE critical_alerts
      SET escalation_level = ?, escalated_to = ?, next_escalation_at = ?,
          escalation_notified_at = COALESCE(escalation_notified_at, ?)
      WHERE id = ? AND is_active = 1 AND status NOT IN ('acknowledged', 'prompted')
        AND COALESCE(escalation_level, 0) = ?
    `).run(nextLevel, escalatedTo, nextAt, atIso, alert.id, level);
    if (!updated.changes) continue;

    // In-app notifications: named contact if a staff member matches,
    // otherwise everyone active in the escalated role pool.
    let recipients = [];
    if (contact && contact.name) {
      recipients = await db.prepare(
        "SELECT id, name, phone FROM staff WHERE status = 'active' AND LOWER(name) = LOWER(?)"
      ).all(contact.name);
    }
    if (!recipients.length) {
      const role = contact && contact.role ? contact.role : rolePool[Math.min(level, rolePool.length - 1)];
      recipients = await db.prepare(
        "SELECT id, name, phone FROM staff WHERE status = 'active' AND role = ? ORDER BY name LIMIT 20"
      ).all(role);
    }
    // Level 1 is the legacy overdue notification (routes/critical-alerts
    // notifyOverdueAlerts): if that already fired, advance the level
    // without duplicating in-app notifications.
    const alreadyNotified = level === 0 && !!alert.escalation_notified_at;
    for (const staff of alreadyNotified ? [] : recipients) {
      await db.prepare(`
        INSERT INTO notifications (id, staff_id, staff_name, kind, type, title, body, link, icon, read, at, meta_json)
        VALUES (?, ?, ?, 'critical_alert_escalation', 'critical', ?, ?, '/critical-followup.html', '⚠', 0, ?, ?)
      `).run('NOTIF-' + uuid(), staff.id, staff.name,
        'Critical result escalated (level ' + nextLevel + ')',
        alert.patient_name + ': ' + alert.test + ' ' + alert.result_value +
          (alert.result_unit ? ' ' + alert.result_unit : '') +
          ' still unacknowledged after ' + Math.floor(ageMinutes) + ' min. Escalated to ' + escalatedTo + '.',
        atIso, JSON.stringify({ alertId: alert.id, visitId: alert.visit_id, escalationLevel: nextLevel, staffId: staff.id }));
    }
    const phone = (contact && contact.phone) ||
      (recipients.find(r => r.phone) || {}).phone || null;
    if (phone) {
      await whatsappHook({
        template: 'critical_alert_staff', phone,
        patientId: alert.patient_id, visitId: alert.visit_id,
        dedupeKey: 'crit-esc:' + alert.id + ':' + nextLevel + ':' + phone,
        vars: { patientId: alert.patient_id, visitId: alert.visit_id, testName: alert.test },
        source: 'critical-escalation'
      });
    }
    await writeAudit({ user: { name: 'LabCore', role: 'system' } }, 'critical.alert.escalated', {
      entity: 'critical_alert', entityId: alert.id, patientId: alert.patient_id,
      patientName: alert.patient_name, visitId: alert.visit_id, specimenId: alert.specimen_id,
      panel: alert.panel, test: alert.test,
      before: { escalationLevel: level },
      after: { escalationLevel: nextLevel, escalatedTo, nextEscalationAt: nextAt },
      note: 'Unacknowledged after ' + cfg.minutes[level] + ' min; escalated to ' + escalatedTo
    });
    escalated.push({ id: alert.id, level: nextLevel, escalatedTo, nextEscalationAt: nextAt });
  }
  return { escalated, checked: alerts.length, at: atIso };
}

let sweepTimer = null;
function startEscalationSweep() {
  if (sweepTimer) return sweepTimer;
  const tick = () => runEscalationSweep().catch(e =>
    console.error('[labpower] escalation sweep failed:', e.message));
  sweepTimer = setInterval(tick, 60 * 1000);
  if (sweepTimer.unref) sweepTimer.unref();
  tick();
  return sweepTimer;
}

// ---------- specimen chain of custody ----------
async function currentSpecimenEvent(specimenId) {
  return db.prepare(`
    SELECT * FROM specimen_events WHERE specimen_id = ?
    ORDER BY at DESC, id DESC LIMIT 1
  `).get(specimenId);
}

async function addCustodyEvent(req, specimen, status, note, location, fromLocation) {
  const at = nowIso();
  await db.prepare(`
    INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note, location, from_location)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(uuid(), specimen.specimen_id, status, at, req.user.name,
    note || '', location || null, fromLocation || null);
  await writeAudit(req, 'specimen.custody.' + status, {
    entity: 'specimen', entityId: specimen.specimen_id, specimenId: specimen.specimen_id,
    patientId: specimen.patient_id, patientName: specimen.patient_name, visitId: specimen.visit_id,
    after: { status, location: location || null, fromLocation: fromLocation || null },
    note: note || ''
  });
  return { status, at, by: req.user.name, note: note || '', location: location || null, fromLocation: fromLocation || null };
}

// ---------- specimen rejection + recollection ----------
/**
 * Reject a specimen and create the linked recollection specimen + order(s).
 * The original orders are stamped with rejection_id and a data_json link;
 * the recollection order is a fresh Laboratory order on the same visit
 * pointing back via data_json.recollectionOf. TAT for the recollection
 * starts at its own specimen receipt (see computeTat) — the rejected
 * attempt is excluded from completed TAT and reported separately.
 */
async function rejectSpecimen(req, specimenId, reason, detail, opts) {
  opts = opts || {};
  const specimen = await db.prepare('SELECT * FROM specimens WHERE specimen_id = ?').get(specimenId);
  if (!specimen) throw Object.assign(new Error('specimen_not_found'), { status: 404 });
  const current = await currentSpecimenEvent(specimenId);
  if (current && current.status === 'rejected') {
    throw Object.assign(new Error('specimen_already_rejected'), { status: 409 });
  }
  if (current && current.status === 'dispatched') {
    throw Object.assign(new Error('specimen_already_dispatched'), { status: 409 });
  }
  const at = nowIso();
  const rejectionId = 'REJ-' + uuid();
  let orders = await db.prepare(`
    SELECT * FROM orders WHERE specimen_id = ? AND type = 'Laboratory' AND deleted_at IS NULL
    ORDER BY ordered_at ASC
  `).all(specimenId);
  if (!orders.length && specimen.visit_id) {
    // Fallback: orders registered before specimen linking (specimen_id not
    // yet stamped) — match this visit's lab orders for the specimen's tests.
    const tests = parseJson(specimen.tests, []);
    const visitOrders = await db.prepare(`
      SELECT * FROM orders WHERE encounter_id = ? AND type = 'Laboratory' AND deleted_at IS NULL
      ORDER BY ordered_at ASC
    `).all(specimen.visit_id);
    orders = tests.length
      ? visitOrders.filter(o => tests.some(t => String(t).toLowerCase() === String(o.item || '').toLowerCase()))
      : visitOrders;
    for (const o of orders) {
      await db.prepare('UPDATE orders SET specimen_id = ? WHERE id = ? AND specimen_id IS NULL').run(specimenId, o.id);
      o.specimen_id = specimenId;
    }
  }

  // v8.9.50: a Cancelled (removed / cancel+refund) or refunded order
  // must never be resurrected as a free recollection. Only live
  // orders are rejected/recollected; cancelled ones are left exactly
  // as they are (no rejection stamp, no new order).
  const isCancelledOrder = o => {
    const st = String(o.status || '').toLowerCase();
    const rs = String(o.result_status || '').toLowerCase();
    if (['cancelled', 'canceled', 'deleted'].includes(st) ||
        ['cancelled', 'canceled', 'deleted'].includes(rs)) return true;
    const d = parseJson(o.data_json, {});
    return Boolean(d.cancelledAt || d.cancelled ||
      d.refundedAt || d.refunded === true ||
      String(d.status || '').toLowerCase() === 'cancelled' ||
      String(d.resultStatus || '').toLowerCase() === 'cancelled');
  };
  const activeOrders = orders.filter(o => !isCancelledOrder(o));
  if (activeOrders.some(o => ['Validated', 'Delivered'].includes(o.result_status) ||
      ['Validated', 'Delivered', 'Completed'].includes(o.status))) {
    throw Object.assign(new Error('specimen_has_validated_result'), { status: 409 });
  }
  let recollectionSpecimenId = null;
  let recollectionOrderId = null;
  const createRecollection = opts.createRecollection !== false && activeOrders.length > 0;
  if (createRecollection) {
    // v8.9.6: recollection specimen/order IDs are permanently
    // reserved; the timestamp suffix is bumped until unissued so two
    // rejections in the same second (or after a delete) never reuse.
    recollectionSpecimenId = specimenId + '-R' + Math.floor(Date.now() / 1000).toString(36).toUpperCase();
    for (let suffix = 2; ; suffix++) {
      const r = await reservedIds.reserveId('specimen', recollectionSpecimenId, {
        ownerRef: specimen.patient_id + '|' + specimen.visit_id,
        source: 'specimen-recollection' });
      if (!r.already) break;
      recollectionSpecimenId = specimenId + '-R' +
        Math.floor(Date.now() / 1000).toString(36).toUpperCase() + '-' + suffix;
    }
    // Recollection covers only the live orders' tests.
    const tests = Array.from(new Set(activeOrders.map(o => o.item).filter(Boolean)));
    // v8.9.29 (A1): the recollection specimen does not exist yet — the
    // patient must be recalled and a fresh sample taken. It starts
    // AWAITING COLLECTION (no received_at/by, custody event
    // 'awaiting-collection'), never pre-received; registering it via
    // Specimen Tracking / specimen registration marks it received.
    await db.prepare(`
      INSERT INTO specimens (specimen_id, patient_id, patient_name, visit_id, tests,
        container, specimen_type, priority, received_at, received_by, label_printed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0)
    `).run(recollectionSpecimenId, specimen.patient_id, specimen.patient_name,
      specimen.visit_id, JSON.stringify(tests), specimen.container,
      specimen.specimen_type, specimen.priority);
    await addCustodyEvent(req,
      { specimen_id: recollectionSpecimenId, patient_id: specimen.patient_id,
        patient_name: specimen.patient_name, visit_id: specimen.visit_id },
      'awaiting-collection', 'Recollection requested for rejected ' + specimenId +
        ' (' + reason + ') — awaiting collection',
      opts.location || null, null);

    for (const order of activeOrders) {
      if (['Validated'].includes(order.result_status)) continue;
      const newOrderId = 'ORD-' + uuid();
      await reservedIds.reserveId('order', newOrderId, {
        ownerRef: order.patient_id + '|' + order.encounter_id,
        source: 'specimen-recollection' });
      const oldData = parseJson(order.data_json, {});
      const newData = {
        id: newOrderId, encounterId: order.encounter_id, patientId: order.patient_id,
        type: 'Laboratory', item: order.item, priority: order.priority,
        status: 'Awaiting Collection', resultStatus: null,
        specimenId: recollectionSpecimenId,
        requestedByStaffId: order.requested_by_staff_id || oldData.requestedByStaffId || null,
        requestingDoctor: oldData.requestingDoctor || null,
        recollectionOf: { orderId: order.id, specimenId, rejectionId, reason },
        results: {},
        auditTrail: [{ event: 'Recollection order created', by: req.user.name, at,
          note: 'Original specimen ' + specimenId + ' rejected: ' + reason }]
      };
      // v8.9.29 (A1): rejection_id belongs ONLY to the rejected original
      // order. Stamping it on the recollection order made Result Entry
      // refuse the recollection's own results as "specimen rejected".
      await db.prepare(`
        INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status,
          result_status, requested_by_staff_id, specimen_id, ordered_at, data_json, rejection_id)
        VALUES (?, ?, ?, 'Laboratory', ?, ?, 'Awaiting Collection', NULL, ?, ?, ?, ?, NULL)
      `).run(newOrderId, order.encounter_id, order.patient_id, order.item,
        order.priority, order.requested_by_staff_id || null,
        recollectionSpecimenId, at, JSON.stringify(newData));
      if (!recollectionOrderId) recollectionOrderId = newOrderId;

      oldData.rejection = { rejectionId, reason, detail: detail || '', at,
        by: req.user.name, recollectionSpecimenId, recollectionOrderId: newOrderId };
      await db.prepare('UPDATE orders SET rejection_id = ?, data_json = ? WHERE id = ?')
        .run(rejectionId, JSON.stringify(oldData), order.id);
    }
  }

  await db.prepare(`
    INSERT INTO specimen_rejections
      (id, specimen_id, patient_id, visit_id, reason, detail,
       recollection_specimen_id, recollection_order_id, status,
       rejected_by_id, rejected_by_name, notified, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `).run(rejectionId, specimenId, specimen.patient_id, specimen.visit_id,
    reason, detail || null, recollectionSpecimenId, recollectionOrderId,
    recollectionSpecimenId ? 'recollection-requested' : 'rejected',
    req.user.id, req.user.name, at, at);

  await addCustodyEvent(req, specimen, 'rejected',
    reason + (detail ? ' — ' + detail : '') +
      (recollectionSpecimenId ? ' · Recollection: ' + recollectionSpecimenId : ''),
    opts.location || null, null);

  // Notify requesting doctor(s) in-app + WhatsApp hook (simulated until WS2).
  let notified = 0;
  const doctorIds = Array.from(new Set(activeOrders.map(o => o.requested_by_staff_id).filter(Boolean)));
  for (const doctorId of doctorIds) {
    const doctor = await db.prepare('SELECT id, name, phone FROM staff WHERE id = ?').get(doctorId);
    if (!doctor) continue;
    await db.prepare(`
      INSERT INTO notifications (id, staff_id, staff_name, kind, type, title, body, link, icon, read, at, meta_json)
      VALUES (?, ?, ?, 'specimen_rejected', 'warning', ?, ?, '/specimen-tracking.html', '⚠', 0, ?, ?)
    `).run('NOTIF-' + uuid(), doctor.id, doctor.name, 'Specimen rejected — recollection needed',
      specimenId + ' for ' + (specimen.patient_name || specimen.patient_id) +
        ' rejected: ' + reason + '. ' +
        (recollectionSpecimenId ? 'Recollection specimen ' + recollectionSpecimenId + ' created.' : ''),
      at, JSON.stringify({ rejectionId, specimenId, recollectionSpecimenId, staffId: doctor.id }));
    if (doctor.phone) {
      await whatsappHook({
        template: 'specimen_rejection_staff', phone: doctor.phone,
        patientId: specimen.patient_id, visitId: specimen.visit_id,
        dedupeKey: 'rej:' + rejectionId + ':' + doctor.id,
        vars: { patientId: specimen.patient_id, visitId: specimen.visit_id,
          specimenId, reason, recollectionSpecimenId: recollectionSpecimenId || '' },
        source: 'specimen-rejection'
      });
      // Patient-facing recollection message too (opt-in enforced by WS2).
      await whatsappHook({
        template: 'specimen_rejection',
        patientId: specimen.patient_id, visitId: specimen.visit_id,
        dedupeKey: 'rej-patient:' + rejectionId,
        vars: { reason },
        source: 'specimen-rejection'
      });
    }
    notified++;
  }
  // v8.9.9: reception (recall patient) + scientists (recollection) too
  await notifyRoles(req, ['receptionist', 'scientist'], {
    kind: 'specimen-rejected', type: 'warning', icon: '⚠',
    title: 'Specimen rejected — recollection needed',
    body: specimenId + ' for ' + (specimen.patient_name || specimen.patient_id) +
      ' rejected: ' + reason + '.' +
      (recollectionSpecimenId ? ' Recollection specimen ' + recollectionSpecimenId + ' created.' : ''),
    link: buildLink('specimen-tracking.html', {
      patientId: specimen.patient_id, visitId: specimen.visit_id, specimenId
    }),
    dedupeKey: 'specimen-rejected:' + rejectionId,
    entity: 'specimen', entityId: specimenId,
    patientId: specimen.patient_id, visitId: specimen.visit_id,
    meta: { event: 'specimen.rejected', rejectionId, specimenId, recollectionSpecimenId }
  });
  if (notified) {
    await db.prepare('UPDATE specimen_rejections SET notified = 1 WHERE id = ?').run(rejectionId);
  }
  await writeAudit(req, 'specimen.rejected', {
    entity: 'specimen', entityId: specimenId, specimenId,
    patientId: specimen.patient_id, patientName: specimen.patient_name, visitId: specimen.visit_id,
    after: { rejectionId, reason, recollectionSpecimenId, recollectionOrderId },
    note: detail || reason
  });
  return { rejectionId, specimenId, reason, recollectionSpecimenId, recollectionOrderId,
    status: recollectionSpecimenId ? 'recollection-requested' : 'rejected', notified };
}

// ---------- radiologist worklist balancing ----------
const OPEN_STUDY_STATUSES = ['Requested', 'In Progress', 'Acquired', 'With Radiologist'];

async function radiologistQueue() {
  const studies = await db.prepare(`
    SELECT s.*, p.full_name AS patient_name FROM imaging_studies s
    LEFT JOIN patients p ON p.id = s.patient_id
    WHERE s.status IN ('Requested', 'In Progress', 'Acquired', 'With Radiologist')
    ORDER BY CASE s.priority WHEN 'STAT' THEN 0 WHEN 'Urgent' THEN 1 ELSE 2 END,
      s.created_at DESC LIMIT 1000
  `).all();
  const radiologists = await db.prepare(`
    SELECT id, name FROM staff WHERE role = 'radiologist' AND status = 'active' ORDER BY name
  `).all();
  const counts = radiologists.map(r => ({
    id: r.id, name: r.name,
    assigned: studies.filter(s => s.assigned_to_id === r.id).length,
    stat: studies.filter(s => s.assigned_to_id === r.id && s.priority === 'STAT').length
  }));
  const reported = await db.prepare(`
    SELECT reported_by_id, reported_by_name, created_at, reported_at
    FROM imaging_studies
    WHERE reported_at IS NOT NULL AND reported_by_id IS NOT NULL
    ORDER BY reported_at DESC LIMIT 2000
  `).all();
  const tatByAssignee = {};
  for (const row of reported) {
    const hours = (Date.parse(row.reported_at) - Date.parse(row.created_at)) / 3600000;
    if (!Number.isFinite(hours) || hours < 0) continue;
    const key = row.reported_by_id;
    tatByAssignee[key] = tatByAssignee[key] ||
      { id: key, name: row.reported_by_name, count: 0, hours: [] };
    tatByAssignee[key].count++;
    tatByAssignee[key].hours.push(hours);
  }
  Object.values(tatByAssignee).forEach(t => {
    t.medianHours = median(t.hours);
    t.p90Hours = percentile(t.hours, 90);
    delete t.hours;
  });
  return {
    queue: studies.map(s => ({
      id: s.id, accessionNumber: s.accession_number, patientId: s.patient_id,
      patientName: s.patient_name, visitId: s.visit_id, modality: s.modality,
      studyDescription: s.study_description, priority: s.priority, status: s.status,
      assignedToId: s.assigned_to_id || null, assignedToName: s.assigned_to_name || null,
      assignedById: s.assigned_by_id || null, assignedByName: s.assigned_by_name || null,
      assignedAt: s.assigned_at || null,
      claimed: !!(s.claimed_at && (s.claimed_by_id || s.assigned_to_id)),
      assignmentLocked: !!(s.claimed_at && (s.claimed_by_id || s.assigned_to_id)),
      claimedById: (s.claimed_at && (s.claimed_by_id || s.assigned_to_id)) || null,
      claimedByName: (s.claimed_at && (s.claimed_by_name || s.assigned_to_name)) || null,
      claimedAt: s.claimed_at || null,
      dicomStudyUid: s.dicom_study_uid || null, createdAt: s.created_at,
      ageHours: Number(Math.max(0, (Date.now() - Date.parse(s.created_at)) / 3600000).toFixed(2))
    })),
    unassigned: studies.filter(s => !s.assigned_to_id).length,
    radiologists: counts,
    turnaroundByAssignee: Object.values(tatByAssignee)
  };
}

async function assignStudy(req, studyId, assignee) {
  // v8.9.2: delegate to the shared assignment core so the claim lock,
  // admin override, notifications and audit events match every surface.
  const imagingSync = require('./imaging-sync');
  const study = await db.prepare(
    'SELECT s.*, p.full_name AS patient_name FROM imaging_studies s ' +
    'LEFT JOIN patients p ON p.id = s.patient_id WHERE s.id = ?').get(studyId);
  if (!study) throw Object.assign(new Error('study_not_found'), { status: 404 });
  const result = await imagingSync.assignRadiologist(req, study, assignee || null);
  return Object.assign({ studyId, assignmentChange: result.kind },
    imagingSync.assignmentFields(result.study));
}

// ---------- TAT maths ----------
function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const v = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(v.toFixed(2));
}
function percentile(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return Number(sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))].toFixed(2));
}
function summariseHours(hoursList, targetHours) {
  const completed = hoursList.filter(h => h != null);
  return {
    count: completed.length,
    medianHours: median(completed),
    p90Hours: percentile(completed, 90),
    meanHours: completed.length
      ? Number((completed.reduce((a, b) => a + b, 0) / completed.length).toFixed(2)) : null,
    targetHours: targetHours != null ? targetHours : null,
    withinTarget: targetHours == null ? null
      : completed.filter(h => h <= targetHours).length,
    withinTargetPercent: targetHours == null || !completed.length ? null
      : Math.round(100 * completed.filter(h => h <= targetHours).length / completed.length)
  };
}

/**
 * TAT definitions (also in ANALYSER-DICOM-SETUP.md):
 *  Lab: start = specimen received (specimens.received_at, else order
 *       specimenReceivedAt, else ordered_at); stop = validated_at.
 *       Recollection orders start at the RECOLLECTION specimen receipt —
 *       the rejected attempt restarts the clock and is counted in
 *       `rejections`, never in completed TAT.
 *  Imaging: start = study created_at; stop = reported_at (else verified).
 * Open items age against now and are overdue past their tat_targets panel
 * target (lab) — imaging has no target table, so age only.
 */
async function computeTat(filters) {
  filters = filters || {};
  const from = filters.from || null;
  const to = filters.to || null;
  const targets = await db.prepare('SELECT panel, target_hours FROM tat_targets').all();
  const targetMap = new Map(targets.map(t => [String(t.panel).toLowerCase(), t.target_hours]));
  const globalTarget = await require('./tat-target').globalDefaultHours();

  const labRows = await db.prepare(`
    SELECT o.*, p.full_name AS patient_name, e.consultant, e.department,
      e.data_json AS encounter_json, s.received_at AS specimen_received_at
    FROM orders o
    JOIN patients p ON p.id = o.patient_id
    JOIN encounters e ON e.visit_id = o.encounter_id
    LEFT JOIN specimens s ON s.specimen_id = o.specimen_id
    WHERE o.type = 'Laboratory' AND o.deleted_at IS NULL
    ORDER BY o.ordered_at ASC LIMIT 10000
  `).all();
  const now = Date.now();
  const items = [];
  for (const row of labRows) {
    const data = parseJson(row.data_json, {});
    const enc = parseJson(row.encounter_json, {});
    const startAt = row.specimen_received_at || data.specimenReceivedAt || row.ordered_at;
    if (!startAt || !Number.isFinite(Date.parse(startAt))) continue;
    if (from && startAt < from) continue;
    if (to && startAt > to) continue;
    const finishAt = row.validated_at || data.validatedAt || null;
    const rejected = !!row.rejection_id && !data.recollectionOf;
    const hours = Math.max(0, ((finishAt ? Date.parse(finishAt) : now) - Date.parse(startAt)) / 3600000);
    const panelTarget = targetMap.get(String(row.item || '').toLowerCase());
    const target = panelTarget != null ? panelTarget : globalTarget;
    items.push({
      kind: 'lab', orderId: row.id, patientId: row.patient_id, patientName: row.patient_name,
      visitId: row.encounter_id, specimenId: row.specimen_id || '',
      test: row.item || '', department: row.department || enc.department || 'Laboratory',
      staff: row.validated_by || row.entered_by || '',
      requestingDoctor: enc.referringDoctorName || row.consultant || enc.consultant || '',
      priority: row.priority || 'Routine',
      status: row.result_status || row.status || '',
      startAt, finishAt, hours: Number(hours.toFixed(2)),
      targetHours: target,
      targetSource: panelTarget != null ? 'panel' : 'global-default',
      dueAt: new Date(Date.parse(startAt) + target * 3600000).toISOString(),
      overdue: !finishAt && !rejected && hours > target,
      breached: !!finishAt && hours > target,
      rejected, recollection: !!data.recollectionOf
    });
  }

  const imagingRows = await db.prepare(`
    SELECT s.*, p.full_name AS patient_name, e.consultant, e.data_json AS encounter_json
    FROM imaging_studies s
    LEFT JOIN patients p ON p.id = s.patient_id
    LEFT JOIN encounters e ON e.visit_id = s.visit_id
    WHERE s.status != 'Cancelled'
    ORDER BY s.created_at DESC LIMIT 10000
  `).all();
  for (const row of imagingRows) {
    if (from && row.created_at < from) continue;
    if (to && row.created_at > to) continue;
    const enc = parseJson(row.encounter_json, {});
    const finishAt = row.reported_at || row.verified_at || null;
    const hours = Math.max(0, ((finishAt ? Date.parse(finishAt) : now) - Date.parse(row.created_at)) / 3600000);
    items.push({
      kind: 'imaging', orderId: row.id, patientId: row.patient_id, patientName: row.patient_name,
      visitId: row.visit_id, specimenId: row.accession_number || '',
      test: row.study_description || row.modality, department: 'Imaging · ' + row.modality,
      staff: row.assigned_to_name || row.reported_by_name || row.performed_by_name || '',
      requestingDoctor: enc.referringDoctorName || row.consultant || '',
      priority: row.priority, status: row.status,
      startAt: row.created_at, finishAt, hours: Number(hours.toFixed(2)),
      targetHours: null, overdue: false, breached: false, rejected: false, recollection: false
    });
  }

  const completed = items.filter(i => i.finishAt && !i.rejected);
  const open = items.filter(i => !i.finishAt && !i.rejected);
  function groupBy(keyFn, targetFn) {
    const groups = new Map();
    for (const item of items) {
      if (item.rejected) continue;
      const key = keyFn(item) || '—';
      if (!groups.has(key)) groups.set(key, { name: key, completedHours: [], open: 0, overdue: 0, hasLab: false });
      const g = groups.get(key);
      if (item.kind === 'lab') g.hasLab = true;
      if (item.finishAt) g.completedHours.push(item.hours);
      else { g.open++; if (item.overdue) g.overdue++; }
    }
    return Array.from(groups.values()).map(g => Object.assign(
      { name: g.name, open: g.open, overdue: g.overdue },
      summariseHours(g.completedHours, targetFn ? targetFn(g.name, g) : null)
    )).sort((a, b) => b.overdue - a.overdue || (b.p90Hours || 0) - (a.p90Hours || 0));
  }

  // Lab panels judge against their panel target (else the global default);
  // imaging-only groups have no lab target and must not inherit one.
  const byTest = groupBy(i => i.test, (name, g) => {
    if (!g.hasLab) return null;
    const v = targetMap.get(String(name).toLowerCase());
    return v != null ? v : globalTarget;
  });
  // A panel TAT saved in Test Configuration shows on the dashboard
  // immediately, even before its first order is received/validated.
  targets.forEach(t => {
    if (!byTest.some(g => g.name.toLowerCase() === String(t.panel).toLowerCase())) {
      byTest.push(Object.assign({ name: t.panel, open: 0, overdue: 0 },
        summariseHours([], t.target_hours)));
    }
  });
  byTest.sort((a, b) => b.overdue - a.overdue || (b.p90Hours || 0) - (a.p90Hours || 0) ||
    a.name.localeCompare(b.name));
  const byDepartment = groupBy(i => i.department);
  const byStaff = groupBy(i => i.staff);
  const byDoctor = groupBy(i => String(i.requestingDoctor || '').split('·')[0].trim());

  const bottlenecks = [];
  byTest.forEach(g => {
    if (g.targetHours != null && g.p90Hours != null && g.p90Hours > g.targetHours) {
      bottlenecks.push({ scope: 'test', name: g.name, p90Hours: g.p90Hours,
        targetHours: g.targetHours, overdue: g.overdue,
        message: g.name + ' p90 ' + g.p90Hours + 'h exceeds target ' + g.targetHours + 'h' });
    } else if (g.overdue >= 3) {
      bottlenecks.push({ scope: 'test', name: g.name, overdue: g.overdue,
        message: g.name + ' has ' + g.overdue + ' overdue open orders' });
    }
  });
  byDepartment.forEach(g => {
    if (g.overdue >= 5) bottlenecks.push({ scope: 'department', name: g.name,
      overdue: g.overdue, message: g.name + ' has ' + g.overdue + ' overdue open items' });
  });

  const rejectionRows = await db.prepare(
    'SELECT reason, COUNT(*) AS n FROM specimen_rejections GROUP BY reason ORDER BY n DESC'
  ).all();

  return {
    generatedAt: nowIso(),
    filters: { from, to },
    definitions: {
      lab: 'Specimen received → result validated. Recollection restarts the clock at recollection specimen receipt; rejected attempts excluded from completed TAT.',
      imaging: 'Study created → report written (reported_at, else verified_at).'
    },
    summary: Object.assign(summariseHours(completed.map(i => i.hours), null), {
      open: open.length,
      overdue: open.filter(i => i.overdue).length,
      rejectedAttempts: items.filter(i => i.rejected).length
    }),
    byTest, byDepartment, byStaff, byDoctor,
    overdueList: open.filter(i => i.overdue).sort((a, b) => b.hours - a.hours).slice(0, 200),
    openList: open.sort((a, b) => b.hours - a.hours).slice(0, 200),
    bottlenecks,
    rejectionsByReason: rejectionRows.map(r => ({ reason: r.reason, count: Number(r.n) })),
    targets: targets.map(t => ({ panel: t.panel, targetHours: t.target_hours }))
  };
}

module.exports = {
  REJECTION_REASONS,
  getFacilitySettings, deltaConfig, escalationConfig, whatsappHook,
  computeDelta, previousValidatedResult, computeAndStoreDelta,
  loadPanelsAndRanges, applyResult, processImport,
  runEscalationSweep, startEscalationSweep,
  currentSpecimenEvent, addCustodyEvent, rejectSpecimen,
  radiologistQueue, assignStudy,
  median, percentile, summariseHours, computeTat
};
