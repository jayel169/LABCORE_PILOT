// routes/lab-amendment-requests.js — v8.9.32 (Jacob).
//
// Amendment queue. A validated laboratory result may be amended
// directly only within 72 hours of validation (server time vs
// orders.validated_at; exactly 72:00:00.000 is still inside).
// After that, lab staff submit an amendment request — reason plus
// the exact proposed change. v8.9.44 (Jacob): EVERY Lab Scientist
// gets the chance to review another person's request — any other
// Lab Scientist, the Lab Manager, an admin, or a custom role ticked
// 'lab.amendments.review' approves, rejects, or responds. The
// requester can never decide their own. Nobody, admin included,
// amends a post-72-hour result directly.
//
// Approval applies the exact proposed change and puts the result in
// Awaiting Validation: the original is preserved in amendments[]
// .before / previousValidation, delivered stamps are cleared (log
// kept). v8.9.39 (Jacob): either the requester or the approver may
// revalidate (any other permitted validator may too); the requester
// still cannot self-approve. Rejection leaves the result untouched.
//
// Requests reuse the deletion_requests table (entity_type='result',
// request_type='Change validated result') so backups, legacy pending
// requests and the one-pending rule carry over; reviewers never
// see the generic deletion queue. The respond thread lives
// in lab_amendment_responses (schema-v8932.sql).
'use strict';

const express = require('express');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const customRoles = require('../utils/custom-roles');
const { notifyRoles, notifyStaff, buildLink } = require('../utils/notify');
const professionalTitle = require('../utils/professional-title');
const analyserUtil = require('../utils/analyser');
const resultValues = require('../utils/result-values');

const router = express.Router();
router.use(requireAuth);

const WINDOW_MS = 72 * 60 * 60 * 1000;
const REQUEST_TYPE = 'Change validated result';

function safeParse(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}
function clone(v) { return JSON.parse(JSON.stringify(v == null ? null : v)); }
async function validatorFields(order, data) {
  const validator = professionalTitle.enrichValidatorTitle({
    validatedBy: order.validated_by || null,
    validatedById: data.validatedById || null,
    validatedByTitle: data.validatedByTitle === undefined ? null : data.validatedByTitle,
    validatedByDisplay: data.validatedByDisplay || null
  }, await professionalTitle.loadStaffTitleIndex(db));
  return {
    validatedBy: validator.validatedBy,
    validatedById: validator.validatedById || null,
    validatedByTitle: validator.validatedByTitle,
    validatedByDisplay: validator.validatedByDisplay
  };
}

/* Who may ask: anyone who can do lab result work (scientist, Lab
   Manager, admin, custom lab.results via effective scientist). */
function canRequest(user) {
  return customRoles.hasEffectiveRole(user, 'admin', 'scientist');
}
/* Who may decide (v8.9.44): every Lab Scientist, the Lab Manager,
   admin (oversight), or a custom role ticked 'lab.amendments.review'.
   Self-decision is blocked separately on approve/reject. Delegated
   admins are additionally gated by the deletion_approvals tick. */
function canReview(user) {
  if (!user) return false;
  if (user.role === 'scientist' || user.role === 'lab_manager' ||
      user.role === 'admin') return true;
  if (user.hasAdminPower) return true;
  return customRoles.hasPermission(user, 'lab.amendments.review');
}

function rowToRequest(r, responses) {
  return {
    id: r.id,
    entityType: r.entity_type,
    entityId: r.entity_id,
    orderId: r.entity_id,
    patientId: r.patient_id,
    patientName: r.patient_name,
    visitId: r.visit_id,
    department: r.department,
    requestType: r.request_type,
    reason: r.reason,
    payload: r.payload_json ? safeParse(r.payload_json) : null,
    requestedById: r.requested_by_id,
    requestedByName: r.requested_by_name,
    requestedByRole: r.requested_by_role,
    status: r.status,
    reviewedById: r.reviewed_by_id,
    reviewedByName: r.reviewed_by_name,
    reviewedAt: r.reviewed_at,
    reviewNote: r.review_note,
    actionTaken: r.action_taken_json ? safeParse(r.action_taken_json) : null,
    createdAt: r.created_at,
    responses: responses || []
  };
}

async function responsesFor(requestIds) {
  const map = new Map();
  if (!requestIds.length) return map;
  try {
    const marks = requestIds.map(() => '?').join(',');
    const rows = await db.prepare(
      'SELECT * FROM lab_amendment_responses WHERE request_id IN (' + marks +
      ') ORDER BY created_at ASC, id ASC'
    ).all(...requestIds);
    for (const r of rows) {
      if (!map.has(r.request_id)) map.set(r.request_id, []);
      map.get(r.request_id).push({
        id: r.id, requestId: r.request_id,
        authorId: r.author_id, authorName: r.author_name,
        authorRole: r.author_role, kind: r.kind, body: r.body,
        createdAt: r.created_at
      });
    }
  } catch (e) { /* table not migrated yet: thread reads empty */ }
  return map;
}

async function loadRequest(id) {
  const row = await db.prepare(
    "SELECT * FROM deletion_requests WHERE id = ? AND entity_type = 'result' AND request_type = ?"
  ).get(id, REQUEST_TYPE);
  return row || null;
}

function valueOf(v) {
  if (v == null) return '';
  const raw = typeof v === 'object' ? v.value : v;
  return raw == null ? '' : String(raw).trim();
}


/* v8.9.50: recompute flag + refText SERVER-side from the panel's
   reference ranges (age/sex aware). A changed value used to keep
   flag:'' unless the client happened to send one, so an amended
   critical value raised no alert and printed unflagged. Client-sent
   flags are never trusted here. When no range is configured the
   current refText is kept and the flag is cleared for a changed
   value (nothing to flag against); a manual critical on an
   UNCHANGED value is preserved. */
async function recomputeResultFlags(order, results, current) {
  current = current || {};
  let panel = null, panelId = null, blob = null, patient = null;
  try {
    const panelRow = await db.prepare(
      'SELECT id, data_json FROM panels WHERE LOWER(name) = LOWER(?) OR LOWER(code) = LOWER(?) LIMIT 1'
    ).get(String(order.item || '').trim(), String(order.item || '').trim());
    if (panelRow) { panelId = panelRow.id; panel = safeParse(panelRow.data_json) || {}; }
    const rangeRow = panelId
      ? await db.prepare('SELECT data_json FROM reference_ranges WHERE panel_id = ?').get(panelId)
      : null;
    if (rangeRow) blob = safeParse(rangeRow.data_json);
    if (!blob && order.item) {
      const byName = await db.prepare(
        'SELECT data_json FROM reference_ranges WHERE panel_id = ?').get(order.item);
      if (byName) blob = safeParse(byName.data_json);
    }
    patient = await db.prepare('SELECT dob, sex FROM patients WHERE id = ?')
      .get(order.patient_id).catch(() => null);
  } catch (e) { /* ranges unavailable: flags cleared below, never invented */ }
  const tests = panel && Array.isArray(panel.tests) ? panel.tests : [];
  const ageDays = patient && patient.dob
    ? Math.floor((Date.now() - new Date(String(patient.dob).slice(0, 10) + 'T00:00:00').getTime()) / 86400000)
    : null;
  const fmt = v => Number(v).toLocaleString('en-GB', { maximumFractionDigits: 6 });
  for (const [name, entry] of Object.entries(results || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const cur = current[name] || {};
    const value = valueOf(entry);
    const testCfg = tests.find(t => t && typeof t === 'object' &&
      (String(t.name || '').toLowerCase() === name.toLowerCase() ||
       String(t.code || '').toLowerCase() === name.toLowerCase())) || null;
    let range = null;
    if (blob) {
      const found = resultValues.findAnalyteRange(
        blob.ageGroups || blob, name,
        Number.isFinite(ageDays) && ageDays >= 0 ? ageDays : null,
        patient ? patient.sex : null);
      if (found) range = found.range;
    }
    const cfg = range || testCfg;
    if (!cfg) {
      entry.flag = value === valueOf(cur) ? (cur.flag || '') : '';
      if (!entry.refText) entry.refText = cur.refText || '';
    } else if (entry.mode === 'coded' || cur.mode === 'coded') {
      const options = (Array.isArray(cfg.allowedValues) && cfg.allowedValues.length)
        ? cfg.allowedValues
        : (cfg.codedOptions || (cfg.possibleValues || []).map(v => ({
            value: v,
            role: (cfg.normalValues || []).some(n =>
              String(n).toLowerCase() === String(v).toLowerCase())
              ? 'normal' : /invalid|indeterminate/i.test(v) ? 'neutral' : 'abnormal'
          })));
      entry.flag = resultValues.flagCoded(value, options).code;
      entry.refText = resultValues.codedRefText(options, cfg.interpretation || '');
    } else {
      entry.flag = analyserUtil.flagValue(value, cfg) || '';
      const nr = cfg.numericRange || cfg;
      const unit = entry.unit || cfg.unit || (testCfg && testCfg.unit) || '';
      if (nr.min != null || nr.max != null) {
        entry.refText = (nr.min != null && nr.max != null
          ? fmt(nr.min) + ' \u2013 ' + fmt(nr.max)
          : nr.min != null ? '\u2265 ' + fmt(nr.min) : '\u2264 ' + fmt(nr.max)) +
          (unit ? ' ' + unit : '');
      } else if (cfg.interpretation) {
        entry.refText = String(cfg.interpretation);
      } else if (!entry.refText) {
        entry.refText = cur.refText || '';
      }
      if (!entry.unit && unit) entry.unit = unit;
    }
    if (cur.manualCritical && value === valueOf(cur)) {
      entry.manualCritical = true;
      entry.manualCriticalBy = cur.manualCriticalBy;
      entry.manualCriticalAt = cur.manualCriticalAt;
      entry.manualCriticalReason = cur.manualCriticalReason || '';
      if (!entry.flag || entry.flag === 'N') entry.flag = cur.flag || 'HH';
    }
  }
  return results;
}

/* Canonical proposed results: only analytes already on the result
   (or defined by the panel). Flag/refText are recomputed
   server-side from panel ranges (recomputeResultFlags) — a
   client-sent flag is never trusted. */
async function buildProposed(order, data, proposedInput) {
  const proposed = proposedInput && typeof proposedInput === 'object'
    ? proposedInput : {};
  const inputResults = proposed.results && typeof proposed.results === 'object' &&
    !Array.isArray(proposed.results) ? proposed.results : null;
  if (!inputResults) {
    return { error: 'proposed_change_required',
      message: 'Show the exact proposed change: enter the corrected result values.' };
  }
  const current = data.results || {};
  const known = new Set(Object.keys(current).map(k => k.trim().toLowerCase()));
  try {
    const panelRow = await db.prepare(
      'SELECT data_json FROM panels WHERE LOWER(name) = LOWER(?) OR LOWER(code) = LOWER(?) LIMIT 1'
    ).get(String(order.item || '').trim(), String(order.item || '').trim());
    if (panelRow) {
      const panel = safeParse(panelRow.data_json) || {};
      (Array.isArray(panel.tests) ? panel.tests : []).forEach(t => {
        if (!t) return;
        if (typeof t === 'string') known.add(t.trim().toLowerCase());
        else {
          if (t.name) known.add(String(t.name).trim().toLowerCase());
          if (t.code) known.add(String(t.code).trim().toLowerCase());
        }
      });
    }
  } catch (e) { /* panel lookup must not block the request */ }

  const results = {};
  const diff = [];
  for (const [param, raw] of Object.entries(inputResults)) {
    const name = String(param || '').trim();
    if (!name) continue;
    if (known.size && !known.has(name.toLowerCase())) {
      return { error: 'unknown_analyte', unknown: [name],
        message: '"' + name + '" does not belong to ' + order.item + '.' };
    }
    const cur = current[name] || {};
    const value = valueOf(raw);
    const entry = {
      value,
      unit: cur.unit || (raw && typeof raw === 'object' ? raw.unit || '' : ''),
      flag: '',
      refText: cur.refText || ''
    };
    if (cur.mode) entry.mode = cur.mode;
    results[name] = entry;
    if (value !== valueOf(cur)) {
      diff.push({ param: name, from: valueOf(cur), to: value });
    }
  }
  const filled = Object.values(results).filter(r => valueOf(r) !== '');
  if (!filled.length) {
    return { error: 'empty_results',
      message: 'Enter at least one corrected result value.' };
  }
  const panelComment = proposed.panelComment != null
    ? String(proposed.panelComment).trim()
    : String(data.panelComment || '');
  if (panelComment !== String(data.panelComment || '').trim()) {
    diff.push({ param: 'Panel comment',
      from: String(data.panelComment || ''), to: panelComment });
  }
  await recomputeResultFlags(order, results, current);
  if (!diff.length) {
    return { error: 'no_change_proposed',
      message: 'The proposed values are the same as the validated result. Change at least one value or the comment.' };
  }
  return { results, panelComment, diff };
}

function boundaryCheck(order) {
  const validatedMs = order.validated_at ? Date.parse(order.validated_at) : NaN;
  if (!Number.isFinite(validatedMs) || validatedMs > Date.now()) {
    return { error: 'validation_timestamp_invalid',
      message: 'This result has no valid validation time, so the 72-hour rule cannot be applied. Ask the Lab Manager or an administrator to investigate — nothing was changed.' };
  }
  const elapsedMs = Date.now() - validatedMs;
  return { validatedMs, elapsedMs, withinWindow: elapsedMs <= WINDOW_MS };
}

function isValidatedOrder(order) {
  return order && order.type === 'Laboratory' &&
    (order.result_status === 'Validated' || order.result_status === 'Delivered' ||
     order.status === 'Validated' || order.status === 'Completed' ||
     order.status === 'Delivered') && order.validated_at;
}

/* ------------------------------------------------------------------ */
/* POST / — submit an amendment request (post-72-hour only)            */
/* ------------------------------------------------------------------ */
router.post('/', async (req, res) => {
  if (!canRequest(req.user)) {
    return res.status(403).json({
      error: 'result_change_request_forbidden',
      message: 'Only laboratory staff can request an amendment to a validated result.'
    });
  }
  const body = req.body || {};
  const orderId = String(body.orderId || body.entityId || '').trim();
  const reason = String(body.reason || '').trim();
  if (!orderId) return res.status(400).json({ error: 'order_id_required' });
  if (reason.length < 3) {
    return res.status(400).json({ error: 'reason_required',
      message: 'Give the reason for amending this validated result.' });
  }
  const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!order || order.type !== 'Laboratory') {
    return res.status(404).json({ error: 'laboratory_result_not_found' });
  }
  if (!isValidatedOrder(order)) {
    return res.status(409).json({ error: 'result_not_validated',
      message: 'Only a validated result needs an amendment request.' });
  }
  const boundary = boundaryCheck(order);
  if (boundary.error) return res.status(409).json(boundary);
  if (boundary.withinWindow) {
    return res.status(409).json({
      error: 'amendment_window_open',
      elapsedMinutes: Math.floor(boundary.elapsedMs / 60000),
      message: 'This result was validated within the last 72 hours, so it can still be amended directly with a reason. No amendment request is needed yet.'
    });
  }
  const supplied = body.validatedAt || (body.payload && body.payload.validatedAt);
  if (supplied && Date.parse(supplied) !== boundary.validatedMs) {
    return res.status(409).json({ error: 'validated_result_changed',
      message: 'This result changed since you opened it. Reload the current result before requesting an amendment.' });
  }

  const data = safeParse(order.data_json) || {};
  const built = await buildProposed(order, data, body.proposed);
  if (built.error) return res.status(400).json(built);

  const existing = await db.prepare(
    "SELECT id FROM deletion_requests WHERE entity_type = 'result' AND entity_id = ? AND status = 'pending'"
  ).get(orderId);
  if (existing) {
    return res.status(409).json({ error: 'already_pending', id: existing.id,
      message: 'An amendment request for this result is already waiting for another Lab Scientist, the Lab Manager or an administrator to decide.' });
  }

  const patient = await db.prepare('SELECT full_name FROM patients WHERE id = ?')
    .get(order.patient_id).catch(() => null);
  const payload = {
    version: 2,
    test: order.item,
    specimenId: order.specimen_id || null,
    validatedAt: order.validated_at,
    current: Object.assign({
      results: clone(data.results || {}),
      panelComment: data.panelComment || '',
      comment: data.comment || data.panelComment || '',
      deliveredAt: data.deliveredAt || null
    }, await validatorFields(order, data)),
    proposed: { results: built.results, panelComment: built.panelComment },
    diff: built.diff,
    changeSummary: String(body.changeSummary || '').trim().slice(0, 500)
  };
  const id = 'DRQ-' + uuid().slice(0, 12).toUpperCase();
  const now = new Date().toISOString();
  try {
    await db.prepare(`
      INSERT INTO deletion_requests
        (id, entity_type, entity_id, patient_id, patient_name, visit_id, department,
         request_type, reason, payload_json, requested_by_id, requested_by_name,
         requested_by_role, status, created_at)
      VALUES (?, 'result', ?, ?, ?, ?, 'Laboratory', ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, orderId, order.patient_id, patient ? patient.full_name : null,
      order.encounter_id, REQUEST_TYPE, reason, JSON.stringify(payload),
      req.user.id, req.user.name, req.user.role, now);
  } catch (e) {
    if (/unique|duplicate/i.test(e.message || '')) {
      return res.status(409).json({ error: 'already_pending',
        message: 'An amendment request for this result is already waiting for another Lab Scientist, the Lab Manager or an administrator to decide.' });
    }
    throw e;
  }

  await writeAudit(req, 'lab.result.change.requested', {
    entity: 'order', entityId: orderId,
    patientId: order.patient_id, patientName: patient ? patient.full_name : '',
    visitId: order.encounter_id, specimenId: order.specimen_id,
    panel: order.item,
    before: payload.current,
    after: { proposed: payload.proposed, diff: built.diff, requestId: id },
    note: 'Amendment requested after 72 hours: ' + reason.slice(0, 160)
  });

  const note = {
    kind: 'lab-amendment-request', type: 'warning', icon: '✏️',
    title: 'Amendment request: ' + order.item,
    body: req.user.name + ' asks to amend a result validated over 72 hours ago. Reason: ' +
      reason.slice(0, 120),
    link: buildLink('amendment-requests.html', { id }),
    dedupeKey: 'lab:amendment-request:' + id,
    entity: 'deletion_request', entityId: id,
    patientId: order.patient_id,
    patientName: patient ? patient.full_name : '',
    visitId: order.encounter_id,
    meta: { event: 'lab.amendment_requested', requestId: id, orderId }
  };
  // Every other scientist + Lab Manager + admins (actor excluded).
  await notifyRoles(req, ['scientist', 'lab_manager', 'admin'], note);
  // Custom roles ticked for review duty are notified by name.
  try {
    const rows = await db.prepare(
      "SELECT id, name, role FROM staff WHERE role LIKE 'custom:%' AND status = 'active'"
    ).all();
    const reviewers = [];
    for (const row of rows) {
      await customRoles.attachCustomRole(db, row);
      if (customRoles.hasPermission(row, 'lab.amendments.review')) reviewers.push(row.id);
    }
    if (reviewers.length) await notifyStaff(req, reviewers, note);
  } catch (e) { /* best effort */ }

  const row = await loadRequest(id);
  res.status(201).json(rowToRequest(row, []));
});

/* ------------------------------------------------------------------ */
/* GET / — reviewer queue (scientist / manager / admin / ticked)      */
/* GET /mine — my own requests                                         */
/* ------------------------------------------------------------------ */
router.get('/', async (req, res) => {
  if (!canReview(req.user)) {
    return res.status(403).json({
      error: 'amendment_review_forbidden',
      message: 'Amendment requests are reviewed by another Lab Scientist, the Lab Manager or an administrator. Your own requests are under "My requests".'
    });
  }
  const status = String(req.query.status || 'pending').trim();
  if (!['pending', 'approved', 'rejected', 'cancelled', 'all'].includes(status)) {
    return res.status(400).json({ error: 'invalid_status' });
  }
  const conditions = ["entity_type = 'result'", 'request_type = ?'];
  const args = [REQUEST_TYPE];
  if (status !== 'all') { conditions.push('status = ?'); args.push(status); }
  const rows = await db.prepare(
    'SELECT * FROM deletion_requests WHERE ' + conditions.join(' AND ') +
    ' ORDER BY created_at DESC'
  ).all(...args);
  const responses = await responsesFor(rows.map(r => r.id));
  res.json({
    requests: rows.map(r => rowToRequest(r, responses.get(r.id) || [])),
    canReview: true,
    reviewerRole: req.user.role
  });
});

router.get('/mine', async (req, res) => {
  const rows = await db.prepare(
    "SELECT * FROM deletion_requests WHERE entity_type = 'result' AND request_type = ?" +
    ' AND requested_by_id = ? ORDER BY created_at DESC'
  ).all(REQUEST_TYPE, req.user.id);
  const responses = await responsesFor(rows.map(r => r.id));
  res.json({
    requests: rows.map(r => rowToRequest(r, responses.get(r.id) || [])),
    canReview: canReview(req.user)
  });
});

router.get('/:id', async (req, res) => {
  const row = await loadRequest(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (!canReview(req.user) && String(row.requested_by_id) !== String(req.user.id)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const responses = await responsesFor([row.id]);
  res.json(rowToRequest(row, responses.get(row.id) || []));
});

/* ------------------------------------------------------------------ */
/* POST /:id/respond — Lab Manager / requester conversation            */
/* ------------------------------------------------------------------ */
router.post('/:id/respond', async (req, res) => {
  const row = await loadRequest(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  const isRequester = String(row.requested_by_id) === String(req.user.id);
  if (!canReview(req.user) && !isRequester) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (row.status !== 'pending') {
    return res.status(409).json({ error: 'already_reviewed', status: row.status,
      message: 'This request has already been decided.' });
  }
  const bodyText = String((req.body || {}).body || '').trim();
  if (!bodyText) return res.status(400).json({ error: 'response_required' });
  const kind = (req.body || {}).kind === 'needs_info' ? 'needs_info' : 'comment';
  const id = 'AMR-' + uuid().slice(0, 12).toUpperCase();
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO lab_amendment_responses
      (id, request_id, author_id, author_name, author_role, kind, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, row.id, req.user.id, req.user.name, req.user.role, kind,
    bodyText.slice(0, 2000), now);

  await writeAudit(req, 'lab.result.change.responded', {
    entity: 'deletion_request', entityId: row.id,
    patientId: row.patient_id, patientName: row.patient_name,
    visitId: row.visit_id,
    note: (kind === 'needs_info' ? 'Needs more information: ' : 'Response: ') +
      bodyText.slice(0, 160)
  });

  const note = {
    kind: 'lab-amendment-response', type: 'info', icon: '💬',
    title: 'Amendment request update',
    body: req.user.name + ' responded: ' + bodyText.slice(0, 140),
    link: buildLink('amendment-requests.html', { id: row.id }),
    entity: 'deletion_request', entityId: row.id,
    patientId: row.patient_id, patientName: row.patient_name || '',
    visitId: row.visit_id,
    meta: { event: 'lab.amendment_responded', requestId: row.id }
  };
  if (isRequester) await notifyRoles(req, ['scientist', 'lab_manager', 'admin'], note);
  else if (row.requested_by_id) await notifyStaff(req, [row.requested_by_id], note);

  const responses = await responsesFor([row.id]);
  res.status(201).json(rowToRequest(row, responses.get(row.id) || []));
});

/* ------------------------------------------------------------------ */
/* POST /:id/cancel — requester withdraws a pending request            */
/* ------------------------------------------------------------------ */
router.post('/:id/cancel', async (req, res) => {
  const row = await loadRequest(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (String(row.requested_by_id) !== String(req.user.id)) {
    return res.status(403).json({ error: 'forbidden',
      message: 'Only the person who raised this request can withdraw it.' });
  }
  const cas = await db.prepare(
    "UPDATE deletion_requests SET status = 'cancelled', reviewed_at = ?" +
    " WHERE id = ? AND status = 'pending'"
  ).run(new Date().toISOString(), row.id);
  if (!cas.changes) {
    return res.status(409).json({ error: 'already_reviewed', status: row.status });
  }
  await writeAudit(req, 'lab.result.change.cancelled', {
    entity: 'deletion_request', entityId: row.id,
    patientId: row.patient_id, patientName: row.patient_name,
    visitId: row.visit_id, note: 'Amendment request withdrawn by requester'
  });
  res.json({ ok: true, status: 'cancelled' });
});

/* ------------------------------------------------------------------ */
/* POST /:id/reject — note required, result unchanged                  */
/* ------------------------------------------------------------------ */
router.post('/:id/reject', async (req, res) => {
  if (!canReview(req.user)) {
    return res.status(403).json({ error: 'amendment_review_forbidden' });
  }
  const row = await loadRequest(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (String(row.requested_by_id) === String(req.user.id)) {
    return res.status(403).json({ error: 'self_review_forbidden',
      message: 'You cannot decide your own amendment request. Another Lab Scientist, the Lab Manager or an administrator must decide it.' });
  }
  const note = String((req.body || {}).note || '').trim();
  if (!note) {
    return res.status(400).json({ error: 'rejection_note_required',
      message: 'Tell the requester why this amendment is not approved.' });
  }
  const now = new Date().toISOString();
  const cas = await db.prepare(`
    UPDATE deletion_requests
    SET status = 'rejected', reviewed_by_id = ?, reviewed_by_name = ?,
        reviewed_at = ?, review_note = ?
    WHERE id = ? AND status = 'pending'
  `).run(req.user.id, req.user.name, now, note, row.id);
  if (!cas.changes) {
    return res.status(409).json({ error: 'already_reviewed', status: row.status });
  }
  await writeAudit(req, 'lab.result.change.rejected', {
    entity: 'deletion_request', entityId: row.id,
    patientId: row.patient_id, patientName: row.patient_name,
    visitId: row.visit_id, note
  });
  if (row.requested_by_id) {
    await notifyStaff(req, [row.requested_by_id], {
      kind: 'lab-amendment-decision', type: 'warning', icon: '❌',
      title: 'Amendment request not approved',
      body: req.user.name + ' did not approve the amendment: ' + note.slice(0, 140) +
        ' The validated result is unchanged.',
      link: buildLink('amendment-requests.html', { id: row.id }),
      entity: 'deletion_request', entityId: row.id,
      patientId: row.patient_id, patientName: row.patient_name || '',
      visitId: row.visit_id,
      meta: { event: 'lab.amendment_rejected', requestId: row.id }
    });
  }
  res.json({ ok: true, status: 'rejected' });
});

/* ------------------------------------------------------------------ */
/* POST /:id/approve — apply exact proposal → Awaiting Validation      */
/* ------------------------------------------------------------------ */
router.post('/:id/approve', async (req, res) => {
  if (!canReview(req.user)) {
    return res.status(403).json({ error: 'amendment_review_forbidden' });
  }
  const request = await loadRequest(req.params.id);
  if (!request) return res.status(404).json({ error: 'not_found' });
  if (request.status !== 'pending') {
    return res.status(409).json({ error: 'already_reviewed', status: request.status });
  }
  if (String(request.requested_by_id) === String(req.user.id)) {
    return res.status(403).json({ error: 'self_review_forbidden',
      message: 'You cannot approve your own amendment request. Another Lab Scientist, the Lab Manager or an administrator must decide it.' });
  }
  const note = String((req.body || {}).note || '').trim();
  const payload = safeParse(request.payload_json) || {};
  const order = await db.prepare('SELECT * FROM orders WHERE id = ?')
    .get(request.entity_id);
  if (!order || order.type !== 'Laboratory') {
    return res.status(404).json({ error: 'laboratory_result_not_found' });
  }
  if (!isValidatedOrder(order)) {
    return res.status(409).json({ error: 'result_not_validated',
      message: 'This result is no longer validated, so the request cannot be approved. Reject it or ask the requester to raise a fresh request.' });
  }
  if (Date.parse(payload.validatedAt) !== Date.parse(order.validated_at)) {
    return res.status(409).json({ error: 'validated_result_changed',
      message: 'This result was revalidated or changed after the request. Review the current result before deciding.' });
  }
  const legacy = !payload.proposed || !payload.proposed.results;
  if (legacy && req.user.role !== 'admin') {
    return res.status(409).json({ error: 'legacy_request_no_proposal',
      message: 'This older request does not record the proposed change. Ask the requester to withdraw it and submit a new request showing the exact correction, or ask an administrator to decide it.' });
  }

  const now = new Date().toISOString();
  const data = safeParse(order.data_json) || {};
  const before = Object.assign({
    results: clone(data.results || {}),
    panelComment: data.panelComment || '',
    comment: data.comment || data.panelComment || '',
    validatedAt: order.validated_at,
    deliveredAt: data.deliveredAt || null,
    deliveryChannel: data.deliveryChannel || null
  }, await validatorFields(order, data));
  const proposedResults = legacy ? clone(data.results || {}) : clone(payload.proposed.results);
  if (!legacy) await recomputeResultFlags(order, proposedResults, data.results || {});
  const proposedComment = legacy
    ? (data.panelComment || '')
    : (payload.proposed.panelComment || '');

  const amendments = Array.isArray(data.amendments) ? data.amendments.slice() : [];
  amendments.push({
    version: amendments.length + 1,
    status: 'in-progress',
    before,
    after: null,
    reason: request.reason,
    amendedBy: request.requested_by_name,
    amendedById: request.requested_by_id,
    amendedAt: now,
    wasDelivered: Boolean(data.deliveredAt),
    requestId: request.id,
    requestedById: request.requested_by_id,
    approvedBy: req.user.name,
    approvedById: req.user.id,
    approvedByRole: req.user.role,
    approvedAt: now,
    proposed: { results: clone(proposedResults), panelComment: proposedComment },
    diff: payload.diff || []
  });

  const updated = Object.assign({}, data, {
    id: order.id,
    encounterId: order.encounter_id,
    patientId: order.patient_id,
    type: order.type,
    item: order.item,
    priority: order.priority,
    specimenId: order.specimen_id,
    orderedAt: order.ordered_at,
    enteredAt: order.entered_at,
    enteredBy: order.entered_by,
    results: proposedResults,
    panelComment: proposedComment,
    comment: proposedComment,
    status: legacy ? 'Preliminary' : 'Awaiting Validation',
    resultStatus: legacy ? 'Preliminary' : 'Awaiting Validation',
    validatedAt: null,
    validatedBy: null,
    validatedById: null,
    validatedByTitle: null,
    validatedByDisplay: null,
    performedByTitle: undefined,
    performedByDisplay: null,
    amendments,
    amended: true,
    amendmentReason: request.reason,
    amendedAt: now,
    amendedBy: request.requested_by_name,
    previousValidation: before,
    amendmentRequestId: request.id,
    amendmentApprovedBy: req.user.name,
    amendmentApprovedById: req.user.id,
    amendmentApprovedAt: now,
    awaitingDelivery: false,
    submittedBy: request.requested_by_name,
    submittedById: request.requested_by_id,
    submittedAt: now,
    // v8.9.47: Performed By = requester who typed the correction;
    // title resolves from their staff record on read.
    performedBy: request.requested_by_name,
    performedById: request.requested_by_id,
    performedAt: now,
    lastEditedBy: request.requested_by_name,
    lastEditedById: request.requested_by_id
  });
  // Un-deliver: stamps cleared, delivery log kept for audit.
  delete updated.deliveredAt;
  delete updated.deliveredBy;
  delete updated.deliveryChannel;
  updated.auditTrail = Array.isArray(data.auditTrail) ? data.auditTrail.slice() : [];
  updated.auditTrail.push({
    event: legacy
      ? 'Amendment authorised (legacy request)'
      : 'Lab Manager approved amendment — awaiting revalidation',
    by: req.user.name, at: now, note: request.reason
  });

  const patient = await db.prepare('SELECT data_json FROM patients WHERE id = ?')
    .get(order.patient_id);
  const encounter = await db.prepare(
    'SELECT data_json FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(order.encounter_id, order.patient_id);
  if (!patient || !encounter) {
    return res.status(404).json({ error: 'patient_or_encounter_not_found' });
  }
  const patientData = safeParse(patient.data_json) || {};
  const encounterData = safeParse(encounter.data_json) || {};
  function syncOrders(list) {
    if (!Array.isArray(list)) return;
    let found = false;
    list.forEach((item, index) => {
      if (item && item.id === order.id) { list[index] = updated; found = true; }
    });
    if (!found) list.push(updated);
  }
  const actionTaken = {
    action: 'result_change_authorized',
    orderId: order.id,
    status: updated.resultStatus,
    authorizedBy: req.user.name,
    authorizedByRole: req.user.role,
    authorizedAt: now,
    legacy: Boolean(legacy)
  };

  await db.exec('BEGIN IMMEDIATE');
  try {
    const claim = await db.prepare(
      "UPDATE deletion_requests SET status = 'approved', reviewed_by_id = ?," +
      " reviewed_by_name = ?, reviewed_at = ?, review_note = ?," +
      " action_taken_json = ? WHERE id = ? AND status = 'pending'"
    ).run(req.user.id, req.user.name, now, note,
      JSON.stringify(actionTaken), request.id);
    if (!claim.changes) {
      throw Object.assign(new Error('already_reviewed'), { status: 409 });
    }
    const updatedOrder = await db.prepare(`
      UPDATE orders
      SET status = ?, result_status = ?, validated_at = NULL,
          validated_by = NULL, data_json = ?
      WHERE id = ? AND validated_at = ?
        AND (result_status IN ('Validated', 'Delivered')
             OR status IN ('Validated', 'Completed', 'Delivered'))
    `).run(updated.status, updated.resultStatus, JSON.stringify(updated),
      order.id, order.validated_at);
    if (!updatedOrder.changes) {
      throw Object.assign(new Error('validated_result_changed'), { status: 409 });
    }
    syncOrders(encounterData.orders);
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
      .run(JSON.stringify(encounterData), order.encounter_id);
    const patientEncounter = (patientData.encounters || [])
      .find(item => item.visitId === order.encounter_id);
    if (patientEncounter) {
      patientEncounter.orders = Array.isArray(patientEncounter.orders)
        ? patientEncounter.orders : [];
      syncOrders(patientEncounter.orders);
    }
    syncOrders(patientData.orders);
    await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(patientData), now, order.patient_id);
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK');
    return res.status(error.status || 500).json({
      error: error.message || 'approve_failed',
      message: error.message === 'validated_result_changed'
        ? 'This result changed while you were deciding. Reload and review the current result.'
        : undefined
    });
  }

  // Critical proposed values raise alerts like any submitted result.
  try {
    const { createCriticalAlert } = require('../utils/critical-alerts');
    await createCriticalAlert(req, {
      id: order.id, encounterId: order.encounter_id,
      patientId: order.patient_id, specimenId: order.specimen_id,
      item: order.item, resultStatus: updated.resultStatus,
      status: updated.status, results: updated.results || {}
    });
  } catch (e) { console.error('[lab-amendments] critical sync failed:', e.message); }

  await writeAudit(req, 'lab.result.change.authorized', {
    entity: 'order', entityId: order.id,
    patientId: order.patient_id, patientName: request.patient_name,
    visitId: order.encounter_id, specimenId: order.specimen_id,
    panel: order.item, before,
    after: { status: updated.resultStatus, proposed: payload.proposed || null,
      requestId: request.id },
    note: (req.user.role === 'lab_manager' ? 'Lab Manager' : 'Administrator') +
      ' approved amendment request from ' + request.requested_by_name +
      ': ' + request.reason
  });
  await writeAudit(req, 'lab.result.amendment.started', {
    entity: 'order', entityId: order.id,
    patientId: order.patient_id, patientName: request.patient_name,
    visitId: order.encounter_id, specimenId: order.specimen_id,
    panel: order.item,
    note: 'Post-72-hour amendment approved; awaiting revalidation by the requester, the approver, or another permitted validator'
  });

  if (request.requested_by_id) {
    await notifyStaff(req, [request.requested_by_id], {
      kind: 'lab-amendment-decision', type: 'success', icon: '✅',
      title: 'Amendment approved: ' + order.item,
      body: req.user.name + ' approved your amendment. The corrected result is ' +
        'now awaiting validation — you or the approver may revalidate it; the original is preserved.',
      link: buildLink('amendment-requests.html', { id: request.id }),
      entity: 'deletion_request', entityId: request.id,
      patientId: order.patient_id, patientName: request.patient_name || '',
      visitId: order.encounter_id,
      meta: { event: 'lab.amendment_approved', requestId: request.id }
    });
  }
  // Validators (other scientists / manager / admin) see it in queue.
  await notifyRoles(req, ['scientist', 'admin'], {
    kind: 'awaiting-validation', type: 'info', icon: '🔎',
    title: 'Amended result awaiting validation: ' + order.item,
    body: 'A post-72-hour amendment was approved and needs revalidation. ' +
      'The requester or the approver may revalidate it.',
    link: buildLink('result-entry.html', {
      patientId: order.patient_id, visitId: order.encounter_id, orderId: order.id
    }),
    dedupeKey: 'lab:amendment-awaiting-validation:' + request.id,
    entity: 'order', entityId: order.id,
    patientId: order.patient_id, patientName: request.patient_name || '',
    visitId: order.encounter_id,
    meta: { event: 'lab.amendment_awaiting_validation', requestId: request.id }
  });

  res.json({ ok: true, status: 'approved', actionTaken });
});

module.exports = router;
module.exports.canRequest = canRequest;
module.exports.canReview = canReview;
module.exports.boundaryCheck = boundaryCheck;
