// routes/deletion-requests.js
//
// Universal deletion request queue.
// Any authenticated staff member can create a request for a destructive
// action. Only an admin can approve or reject. Approval performs a
// soft-delete that is ISO 15189 §7.4.1.7-compliant:
//   - the row is not erased, only marked
//   - the denormalized patient/encounter snapshot is updated so downstream
//     reads (rowToPatient) see the deletion immediately
//   - the actor, timestamp, and reason are stamped on the row AND in
//     data_json
//   - the impact the admin saw at decision time is snapshotted into
//     action_taken_json
//   - every state change writes one row to audit_log
//   - the requester is notified on approval/rejection

const express = require('express');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { checkDeletion } = require('../utils/deletion-policy');
const professionalTitle = require('../utils/professional-title');

const router = express.Router();
router.use(requireAuth);

// Types the API accepts at creation time.
const VALID_ENTITY_TYPES = new Set([
  'encounter', 'order', 'result',
  'patient', 'specimen', 'payment', 'prescription', 'vitals', 'nursing-note', 'imaging'
]);

// Types performDeletion() knows how to handle.
// Anything else throws unsupported_entity_type so the admin sees a clean error.
const SUPPORTED_TYPES = new Set([
  'encounter', 'order', 'result',
  'patient',
  'specimen', 'payment', 'prescription', 'imaging',
  'vitals', 'nursing-note'
]);

const VALID_STATUSES = new Set(['pending', 'approved', 'rejected', 'cancelled']);

function safeParse(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}

function rowToRequest(r) {
  return {
    id: r.id,
    entityType: r.entity_type,
    entityId: r.entity_id,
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
    createdAt: r.created_at
  };
}

// ---------------------------------------------------------------------------
// IMPACT ANALYSIS
// Called from GET / for each pending row so the admin UI can render the
// amber "check before approving" callout. Must never throw — a failed
// lookup returns a null sub-field, not a 500.
// ---------------------------------------------------------------------------
async function computeImpact(row) {
  const parts = [];
  const meta = {};

  try {
    if (row.entity_type === 'encounter') {
      await impactEncounter(row, parts, meta);
    } else if (row.entity_type === 'order' || row.entity_type === 'result' ||
               row.entity_type === 'prescription' || row.entity_type === 'imaging') {
      await impactOrder(row, parts, meta);
    } else if (row.entity_type === 'specimen') {
      await impactSpecimen(row, parts, meta);
    } else if (row.entity_type === 'payment') {
      await impactPayment(row, parts, meta);
    } else if (row.entity_type === 'patient') {
      await impactPatient(row, parts, meta);
    } else if (row.entity_type === 'vitals' || row.entity_type === 'nursing-note') {
      await impactJsonEntry(row, parts, meta);
    }
  } catch (err) {
    console.warn('[deletion-requests] impact analysis failed:', err.message);
  }

  return {
    summary: parts.length ? parts.join(' ') : null,
    meta
  };
}

async function impactEncounter(row, parts, meta) {
  const enc = await db.prepare(
    'SELECT * FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(row.visit_id || row.entity_id, row.patient_id);
  if (!enc) {
    meta.entityAlreadyGone = true;
    parts.push('Encounter not found — the record may already be deleted.');
    return;
  }
  const encData = safeParse(enc.data_json) || {};

  const orders = await db.prepare(
    'SELECT type, status, result_status FROM orders WHERE encounter_id = ?'
  ).all(enc.visit_id);
  const validated = orders.filter(o =>
    (o.result_status === 'Validated' || o.status === 'Validated' || o.status === 'Completed')
  ).length;
  const pending = orders.length - validated;
  if (orders.length) {
    parts.push(orders.length + ' order(s): ' + validated + ' validated, ' + pending + ' still pending.');
    meta.orderCount = orders.length;
    meta.validatedCount = validated;
  }

  const billingLines = Array.isArray(encData.billing) ? encData.billing : [];
  if (billingLines.length) {
    const total = billingLines.reduce((s, b) => s + (Number(b.amount) || 0), 0);
    parts.push('Billing: GHS ' + total.toFixed(2) + ' across ' + billingLines.length + ' line(s).');
    meta.billingTotal = total;
    meta.billingLineCount = billingLines.length;
  }

  const paid = Number(encData.amountPaid) || 0;
  if (paid > 0) {
    parts.push('GHS ' + paid.toFixed(2) + ' has already been paid on this encounter.');
    meta.amountPaid = paid;
  }

  if (encData.clinicalNotes && typeof encData.clinicalNotes === 'object') {
    const signed = ['subjective', 'objective', 'assessment', 'plan']
      .some(k => encData.clinicalNotes[k] && String(encData.clinicalNotes[k]).trim());
    if (signed) parts.push('Clinical notes are present and will be retained in the audit trail.');
  }

  // Deliveries that reference this encounter
  const deliveries = await db.prepare(
    'SELECT channel, downloads FROM deliveries WHERE visit_id = ? AND downloads > 0 LIMIT 3'
  ).all(enc.visit_id).catch(() => []);
  if (deliveries.length) {
    parts.push('Report delivered ' + deliveries.length + ' time(s) — recipients will not be notified of deletion.');
    meta.deliveryCount = deliveries.length;
  }
}

async function impactOrder(row, parts, meta) {
  const order = await db.prepare(
    'SELECT * FROM orders WHERE id = ? AND encounter_id = ?'
  ).get(row.entity_id, row.visit_id);
  if (!order) {
    meta.entityAlreadyGone = true;
    parts.push('Order not found — it may already have been deleted.');
    return;
  }
  if (order.status === 'deleted') {
    meta.entityAlreadyGone = true;
    parts.push('Order is already marked deleted.');
    return;
  }
  meta.orderItem = order.item;
  meta.orderStatus = order.status;
  meta.resultStatus = order.result_status;
  if (row.request_type === 'Change validated result') {
    const data = safeParse(order.data_json) || {};
    const results = data.results && typeof data.results === 'object' ? data.results : {};
    const resultSummary = Object.entries(results)
      .filter(([, result]) => result && result.value != null && String(result.value).trim() !== '')
      .map(([parameter, result]) => parameter + ': ' + result.value +
        (result.unit ? ' ' + result.unit : '') +
        (result.flag ? ' [' + result.flag + ']' : ''))
      .slice(0, 20);
    parts.push('Current result for ' + (order.item || 'laboratory test') + ': ' +
      (resultSummary.length ? resultSummary.join('; ') : 'no entered values found') + '.');
  }

  const deliveries = await db.prepare(
    'SELECT channel, downloads FROM deliveries WHERE report_ref LIKE ? AND downloads > 0 LIMIT 3'
  ).all('%' + row.visit_id + '%').catch(() => []);
  if (deliveries.length) {
    parts.push('Result was delivered via ' + deliveries[0].channel +
      ' and opened ' + deliveries[0].downloads + ' time(s).');
    meta.deliveryCount = deliveries.length;
  }

  const criticals = await db.prepare(
    'SELECT COUNT(*) AS n FROM critical_alerts WHERE order_id = ?'
  ).get(row.entity_id).catch(() => ({ n: 0 }));
  if (criticals && Number(criticals.n) > 0) {
    parts.push(criticals.n + ' critical alert(s) were raised from this result.');
    meta.criticalAlertCount = Number(criticals.n);
  }

  if (order.validated_at) {
    const elapsedMs = Date.now() - new Date(order.validated_at).getTime();
    const minutesAgo = Math.floor(elapsedMs / 60000);
    meta.minutesSinceValidation = minutesAgo;
    if (elapsedMs > 72 * 60 * 60 * 1000) {
      parts.push('Validated ' + minutesAgo + ' min ago by ' +
        String(order.validated_by || 'unknown').split(' ')[0] +
        ' — result is outside the 72-hour amendment window.');
    }
  }
}

async function impactSpecimen(row, parts, meta) {
  const spec = await db.prepare(
    'SELECT * FROM specimens WHERE specimen_id = ?'
  ).get(row.entity_id);
  if (!spec) {
    meta.entityAlreadyGone = true;
    parts.push('Specimen not found.');
    return;
  }
  const linked = await db.prepare(
    "SELECT id, item, status, result_status FROM orders WHERE specimen_id = ?"
  ).all(spec.specimen_id);
  if (linked.length) {
    const validated = linked.filter(o =>
      o.result_status === 'Validated' || o.status === 'Validated' || o.status === 'Completed'
    ).length;
    parts.push(linked.length + ' order(s) reference this specimen (' + validated + ' validated).');
    meta.linkedOrderCount = linked.length;
    meta.linkedValidatedCount = validated;
  }
  if (spec.label_printed) {
    parts.push('A label has already been printed for this specimen.');
    meta.labelPrinted = true;
  }
}

async function impactPayment(row, parts, meta) {
  const payment = await db.prepare(
    'SELECT * FROM billing_payments WHERE id = ?'
  ).get(row.entity_id);
  if (!payment) {
    meta.entityAlreadyGone = true;
    parts.push('Payment not found.');
    return;
  }
  meta.paymentStatus = payment.status;
  meta.paymentMethod = payment.method;
  meta.paymentAmount = payment.amount;
  if (payment.status !== 'pending') {
    parts.push('Payment status is "' + payment.status + '" — only pending payments can be voided.');
  }
  const claim = await db.prepare(
    "SELECT id, status, payer, amount FROM insurance_claims WHERE visit_id = ? AND status IN ('submitted','approved')"
  ).get(payment.visit_id).catch(() => null);
  if (claim) {
    parts.push('Linked insurance claim (' + claim.payer + ', GHS ' +
      Number(claim.amount).toFixed(2) + ', ' + claim.status + ') will be unaffected.');
    meta.linkedClaimId = claim.id;
  }
}

async function impactJsonEntry(row, parts, meta) {
  // vitals / nursing-note inside patients.data_json
  const row2 = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(row.patient_id);
  if (!row2) {
    meta.entityAlreadyGone = true;
    parts.push('Patient not found.');
    return;
  }
  const p = safeParse(row2.data_json) || {};
  const entryId = row.entity_id;
  let found = null;

  const tryFind = (arr) => {
    if (!Array.isArray(arr)) return null;
    return arr.find(x => x && (x.id === entryId ||
      (row.entity_type === 'vitals' && x.at === entryId)));
  };

  if (p.admission) {
    const key = row.entity_type === 'vitals' ? 'vitals' : 'nursingNotes';
    found = tryFind(p.admission[key]);
  }
  if (!found) {
    for (const enc of (p.encounters || [])) {
      const key = row.entity_type === 'vitals' ? 'vitals' : 'nursingNotes';
      found = tryFind(enc[key]);
      if (found) break;
    }
  }
  if (!found) {
    meta.entityAlreadyGone = true;
    parts.push('Entry not found — it may already be flagged deleted.');
    return;
  }
  if (found.deleted) {
    meta.entityAlreadyGone = true;
    parts.push('Entry is already flagged deleted.');
  }
}


async function impactPatient(row, parts, meta) {
  const patient = await db.prepare('SELECT id, full_name, status FROM patients WHERE id = ?')
    .get(row.entity_id || row.patient_id);
  if (!patient) {
    meta.entityAlreadyGone = true;
    parts.push('Patient not found — may already be deleted.');
    return;
  }
  if (patient.status === 'deleted') {
    meta.entityAlreadyGone = true;
    parts.push('Patient is already marked deleted.');
  }
  const encounters = await db.prepare(
    "SELECT COUNT(*) AS c FROM encounters WHERE patient_id = ? AND (status IS NULL OR status != 'Deleted')"
  ).get(patient.id);
  const orders = await db.prepare(
    "SELECT COUNT(*) AS c FROM orders WHERE patient_id = ? AND status != 'deleted'"
  ).get(patient.id);
  const encCount = Number(encounters && encounters.c) || 0;
  const orderCount = Number(orders && orders.c) || 0;
  parts.push('Patient: ' + (patient.full_name || patient.id) + '.');
  if (encCount) parts.push(encCount + ' active encounter(s).');
  if (orderCount) parts.push(orderCount + ' order(s) remain linked.');
  parts.push('Approval soft-deletes the patient (history retained; hidden from active lists).');
  meta.encounterCount = encCount;
  meta.orderCount = orderCount;
}

// ---------------------------------------------------------------------------
// NOTIFICATIONS
// ---------------------------------------------------------------------------
// v8.9.52: notifications are keyed by staff_id, never by name — two
// staff sharing a name (or a rename to an admin's name) must not move
// or steal an inbox. staff_name is kept only as a display snapshot.
async function notifyStaffById(staffId, payload) {
  if (!staffId) return;
  try {
    const person = await db.prepare(
      'SELECT id, name FROM staff WHERE id = ?').get(staffId);
    if (!person) return;
    const id = 'NOTIF-' + uuid().slice(0, 12);
    await db.prepare(`
      INSERT INTO notifications (id, staff_id, staff_name, kind, type, title, body, link, icon, read, at, meta_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      id,
      person.id,
      person.name,
      payload.kind || 'deletion_request',
      payload.type || 'info',
      String(payload.title || 'Deletion request').slice(0, 200),
      String(payload.body || '').slice(0, 2000),
      payload.link ? '/' + String(payload.link).replace(/^\/+/, '') : null,
      payload.icon || '🔔',
      new Date().toISOString(),
      JSON.stringify(Object.assign({}, payload, { staffId: person.id }))
    );
  } catch (err) {
    console.warn('[deletion-requests] notify failed:', err.message);
  }
}

async function notifyAllAdmins(payload) {
  try {
    const admins = await db.prepare(
      "SELECT id FROM staff WHERE role = 'admin' AND status = 'active'"
    ).all();
    for (const a of admins) await notifyStaffById(a.id, payload);
  } catch (err) {
    console.warn('[deletion-requests] notifyAllAdmins failed:', err.message);
  }
}

// ---------------------------------------------------------------------------
// POST / — create a request
// ---------------------------------------------------------------------------
router.post('/', async (req, res) => {
  const body = req.body || {};

  const entityType = String(body.entityType || '').trim();
  const entityId = String(body.entityId || '').trim();
  const requestType = String(body.requestType || '').trim();
  const reason = String(body.reason || '').trim();
  let patientId = body.patientId || null;
  let patientName = body.patientName || null;
  let visitId = body.visitId || null;
  let department = body.department || null;

  if (!VALID_ENTITY_TYPES.has(entityType)) {
    return res.status(400).json({ error: 'invalid_entity_type' });
  }
  if (!entityId) return res.status(400).json({ error: 'entity_id_required' });
  if (!requestType) return res.status(400).json({ error: 'request_type_required' });
  if (!reason) return res.status(400).json({ error: 'reason_required' });

  if (requestType === 'Change validated result') {
    // v8.9.32: amendment requests go through the Lab Manager queue
    // (/api/lab-amendment-requests) with reason + proposed change.
    return res.status(410).json({
      error: 'use_lab_amendment_requests',
      message: 'Submit this from Result Entry / Amendment Requests so the Lab Manager receives the reason and proposed change.'
    });
    if (entityType !== 'result' || req.user.role !== 'scientist') {
      return res.status(403).json({ error: 'result_change_request_forbidden' });
    }
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(entityId);
    if (!order || order.type !== 'Laboratory') {
      return res.status(404).json({ error: 'laboratory_result_not_found' });
    }
    if (!(order.result_status === 'Validated' || order.status === 'Validated' || order.status === 'Completed') ||
        !order.validated_at) {
      return res.status(409).json({ error: 'result_not_validated' });
    }
    const suppliedValidation = Date.parse(body.payload && body.payload.validatedAt);
    const actualValidation = Date.parse(order.validated_at);
    const elapsedMs = Date.now() - actualValidation;
    if (!Number.isFinite(suppliedValidation) || suppliedValidation !== actualValidation) {
      return res.status(409).json({ error: 'validated_result_changed', message: 'Reload the current result before requesting a change.' });
    }
    if (elapsedMs <= 72 * 60 * 60 * 1000) {
      return res.status(409).json({
        error: 'amendment_window_open',
        elapsedMinutes: Math.floor(elapsedMs / 60000),
        message: 'This result can still be amended within the 72-hour window.'
      });
    }
    patientId = order.patient_id;
    visitId = order.encounter_id;
    department = 'Laboratory';
    const patient = await db.prepare('SELECT full_name FROM patients WHERE id = ?').get(patientId);
    if (patient) patientName = patient.full_name;
  }

  // Identity is derived from the entity itself, never trusted from the
  // client (approver must see the real patient/visit being deleted).
  if (requestType !== 'Change validated result') {
    if (entityType === 'patient') {
      patientId = entityId; visitId = null;
    } else if (entityType === 'encounter') {
      const enc = await db.prepare(
        'SELECT patient_id FROM encounters WHERE visit_id = ?').get(entityId).catch(() => null);
      if (!enc) return res.status(404).json({ error: 'encounter_not_found' });
      patientId = enc.patient_id; visitId = entityId;
    } else if (['order', 'result', 'imaging', 'prescription'].includes(entityType)) {
      const order = await db.prepare(
        'SELECT patient_id, encounter_id FROM orders WHERE id = ?').get(entityId).catch(() => null);
      if (order) { patientId = order.patient_id; visitId = order.encounter_id; }
      else if (entityType === 'imaging') {
        const study = await db.prepare(
          'SELECT patient_id, visit_id FROM imaging_studies WHERE id = ?').get(entityId).catch(() => null);
        if (!study) return res.status(404).json({ error: 'entity_not_found' });
        patientId = study.patient_id; visitId = study.visit_id;
      } else return res.status(404).json({ error: 'entity_not_found' });
    } else if (entityType === 'specimen') {
      const spec = await db.prepare(
        'SELECT patient_id, visit_id FROM specimens WHERE specimen_id = ?').get(entityId).catch(() => null);
      if (spec) { patientId = spec.patient_id; visitId = spec.visit_id; }
    }
    if (patientId) {
      const p = await db.prepare('SELECT full_name FROM patients WHERE id = ?')
        .get(patientId).catch(() => null);
      patientName = p ? p.full_name : null;
    }
  }

  const existing = await db.prepare(
    "SELECT id FROM deletion_requests WHERE entity_type = ? AND entity_id = ? AND status = 'pending'"
  ).get(entityType, entityId);
  if (existing) return res.status(409).json({ error: 'already_pending', id: existing.id });

  const refused = await checkDeletion({
    entity_type: entityType, entity_id: entityId, patient_id: patientId,
    visit_id: visitId, request_type: requestType, reason
  });
  if (refused) return res.status(409).json(refused);

  const id = 'DRQ-' + uuid().slice(0, 12).toUpperCase();
  const now = new Date().toISOString();

  if (!patientId && entityType === 'order') {
    const order = await db.prepare(
      'SELECT patient_id, encounter_id FROM orders WHERE id = ?'
    ).get(entityId).catch(() => null);
    if (order) {
      patientId = order.patient_id;
      visitId = visitId || order.encounter_id;
    }
  }
  if (!patientName && patientId) {
    const p = await db.prepare('SELECT full_name FROM patients WHERE id = ?').get(patientId).catch(() => null);
    if (p) patientName = p.full_name;
  }
  const deptVisitId = visitId || (entityType === 'encounter' ? entityId : null);
  if (deptVisitId) {
    const encRow = await db.prepare(
      'SELECT service, department FROM encounters WHERE visit_id = ?'
    ).get(deptVisitId).catch(() => null);
    if (encRow) department = encRow.department || encRow.service || department;
  }

  await db.prepare(`
    INSERT INTO deletion_requests
      (id, entity_type, entity_id, patient_id, patient_name, visit_id, department,
       request_type, reason, payload_json, requested_by_id, requested_by_name,
       requested_by_role, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(
    id, entityType, entityId, patientId, patientName, visitId, department,
    requestType, reason,
    body.payload ? JSON.stringify(body.payload) : null,
    req.user.id, req.user.name, req.user.role,
    now
  );

  await writeAudit(req, requestType === 'Change validated result'
    ? 'lab.result.change.requested'
    : 'deletion.request.created', {
    entity: 'deletion_request',
    entityId: id,
    patientId,
    patientName,
    visitId,
    department,
    panel: requestType === 'Change validated result' && body.payload
      ? body.payload.test
      : '',
    note: requestType + ' — ' + reason.slice(0, 120)
  });

  await notifyAllAdmins({
    kind: 'deletion_request',
    type: 'info',
    title: 'New admin request: ' + requestType,
    body: req.user.name + ' requested: ' + reason.slice(0, 100),
    link: 'admin-orders.html?id=' + id,
    icon: requestType === 'Change validated result' ? '✏️' : '🗑️'
  });

  const row = await db.prepare('SELECT * FROM deletion_requests WHERE id = ?').get(id);
  res.status(201).json(rowToRequest(row));
});

// ---------------------------------------------------------------------------
// GET / — admin queue
// ---------------------------------------------------------------------------
router.get('/', requireRole('admin'), async (req, res) => {
  const status = String(req.query.status || 'pending').trim();
  if (!VALID_STATUSES.has(status) && status !== 'all') {
    return res.status(400).json({ error: 'invalid_status' });
  }
  const department = String(req.query.department || '').trim();
  const q = String(req.query.q || '').trim().toLowerCase();

  const conditions = [];
  const args = [];
  if (status !== 'all') { conditions.push('status = ?'); args.push(status); }
  if (department) { conditions.push('department = ?'); args.push(department); }
  if (q) {
    conditions.push('(LOWER(patient_name) LIKE ? OR LOWER(patient_id) LIKE ? OR LOWER(requested_by_name) LIKE ? OR LOWER(request_type) LIKE ?)');
    const like = '%' + q + '%';
    args.push(like, like, like, like);
  }

  const sql = 'SELECT * FROM deletion_requests' +
    (conditions.length ? ' WHERE ' + conditions.join(' AND ') : '') +
    ' ORDER BY created_at DESC LIMIT 500';

  const rows = await db.prepare(sql).all(...args);
  const out = [];
  for (const r of rows) {
    const dto = rowToRequest(r);
    if (r.status === 'pending') {
      const imp = await computeImpact(r);
      dto.impact = imp.summary;
      dto.impactMeta = imp.meta;
      if (imp.meta && imp.meta.entityAlreadyGone) {
        dto.entityAlreadyGone = true;
      }
      const refused = await checkDeletion(r, req.user);
      if (refused) dto.blocked = refused.message;
    }
    out.push(dto);
  }
  res.json(out);
});

// ---------------------------------------------------------------------------
// GET /mine — user's own request history
// ---------------------------------------------------------------------------
router.get('/mine', async (req, res) => {
  const rows = await db.prepare(
    'SELECT * FROM deletion_requests WHERE requested_by_id = ? ORDER BY created_at DESC LIMIT 200'
  ).all(req.user.id);
  res.json(rows.map(rowToRequest));
});

// ---------------------------------------------------------------------------
// SOFT-DELETE PRIMITIVES
// ---------------------------------------------------------------------------

function stampJson(data, actor, reason, now) {
  data.deleted = true;
  data.deletedAt = now;
  data.deletedBy = actor;
  data.deletionReason = reason;
  return data;
}

/**
 * Update a patient's data_json in place, running `mutator(p)` to modify it.
 * Returns true if the patient existed and was saved.
 */
async function patchPatientData(patientId, mutator, now) {
  if (!patientId) return false;
  const row = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(patientId);
  if (!row) return false;
  const p = safeParse(row.data_json) || {};
  mutator(p);
  await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(p), now, patientId);
  return true;
}

/**
 * Update an encounter's data_json in place. Also mirrors into the
 * patient's encounters[] snapshot so both views stay consistent.
 */
async function patchEncounterData(visitId, patientId, mutator, now) {
  const encRow = await db.prepare('SELECT data_json FROM encounters WHERE visit_id = ? AND patient_id = ?')
    .get(visitId, patientId);
  if (encRow) {
    const e = safeParse(encRow.data_json) || {};
    mutator(e);
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
      .run(JSON.stringify(e), visitId);
  }
  await patchPatientData(patientId, (p) => {
    const enc = (p.encounters || []).find(x => x.visitId === visitId);
    if (enc) mutator(enc);
  }, now);
}

// ---------------------------------------------------------------------------
// PERFORM DELETION — 9 supported types
// ---------------------------------------------------------------------------
async function performDeletion(req, request, impactMeta) {
  const type = request.entity_type;
  const id = request.entity_id;
  const visitId = request.visit_id;
  const patientId = request.patient_id;
  const now = new Date().toISOString();
  const actor = req.user.name;
  const reason = request.reason;

  if (!SUPPORTED_TYPES.has(type)) {
    throw Object.assign(new Error('unsupported_entity_type'), { status: 400 });
  }

  // ---------- ENCOUNTER ----------
  if (type === 'encounter') {
    const enc = await db.prepare('SELECT * FROM encounters WHERE visit_id = ?')
      .get(visitId || id);
    if (!enc) return { deleted: 'encounter', alreadyGone: true, visitId: visitId || id };

    if (enc.deleted_at || enc.status === 'Deleted') {
      return { deleted: 'encounter', alreadyGone: true, visitId: enc.visit_id };
    }

    await db.prepare(
      'UPDATE encounters SET status = ?, deleted_at = ?, deleted_by = ?, delete_reason = ? WHERE visit_id = ?'
    ).run('Deleted', now, actor, reason, enc.visit_id);

    await patchEncounterData(enc.visit_id, enc.patient_id, (e) => {
      e.status = 'Deleted';
      e.deleted = true;
      e.deletedAt = now;
      e.deletedBy = actor;
      e.deletionReason = reason;
      (e.billing || []).forEach(line => {
        line.voided = true;
        line.voidedAt = now;
        line.voidedBy = actor;
        line.voidReason = reason;
      });
    }, now);

    return { deleted: 'encounter', visitId: enc.visit_id, voidedBillingLines: true };
  }

  // ---------- ORDER / RESULT / PRESCRIPTION / IMAGING ----------
  if (type === 'order' || type === 'result' || type === 'prescription' || type === 'imaging') {
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!order) return { deleted: type, alreadyGone: true, orderId: id };
    if (order.status === 'deleted') return { deleted: type, alreadyGone: true, orderId: id };

    const expectedType = type === 'prescription' ? 'Pharmacy'
      : type === 'imaging' ? 'Radiology'
      : 'Laboratory';
    if (type === 'prescription' && order.type !== 'Pharmacy') {
      throw Object.assign(new Error('wrong_order_type'), { status: 400 });
    }
    if (type === 'imaging' && order.type !== 'Radiology') {
      throw Object.assign(new Error('wrong_order_type'), { status: 400 });
    }

    const data = safeParse(order.data_json) || {};
    stampJson(data, actor, reason, now);
    data.status = 'deleted';
    data.resultStatus = 'deleted';

    await db.prepare(
      'UPDATE orders SET status = ?, deleted_at = ?, deleted_by = ?, delete_reason = ?, updated_at = ?, data_json = ? WHERE id = ?'
    ).run('deleted', now, actor, reason, now, JSON.stringify(data), order.id);

    // Propagate into the patient's orders[] snapshot (both admission and top-level encounters)
    await patchPatientData(patientId, (p) => {
      const applyTo = (list) => {
        (list || []).forEach(item => {
          if (item && item.id === order.id) {
            item.status = 'deleted';
            item.resultStatus = 'deleted';
            item.deleted = true;
            item.deletedAt = now;
            item.deletedBy = actor;
            item.deletionReason = reason;
          }
        });
      };
      applyTo(p.orders);
      (p.encounters || []).forEach(enc => applyTo(enc.orders));
      if (p.admission && Array.isArray(p.admission.encounters)) {
        p.admission.encounters.forEach(enc => applyTo(enc.orders));
      }
    }, now);

    // And into the encounter's orders[] snapshot. v8.9.29 (B2): the
    // deleted order's charge line is VOIDED in both snapshots and the
    // visit money recomputed — deleting an order must not leave its
    // charge billing forever; money already paid against it becomes
    // overpayment/refund-due for the refund flow.
    let voidedCharge = 0;
    let refundDue = 0;
    await patchEncounterData(order.encounter_id, patientId, (e) => {
      (e.orders || []).forEach(item => {
        if (item && item.id === order.id) {
          item.status = 'deleted';
          item.resultStatus = 'deleted';
          item.deleted = true;
          item.deletedAt = now;
          item.deletedBy = actor;
          item.deletionReason = reason;
        }
      });
      let voidedHere = 0;
      (e.billing || []).forEach(line => {
        if (line && line.chargeKey === 'order:' + order.id && !line.voided) {
          line.voided = true;
          line.voidedAt = now;
          line.voidedBy = actor;
          line.voidReason = 'Order deleted: ' + reason;
          voidedHere += Number(line.amount) || 0;
        }
      });
      if (voidedHere > 0) {
        e.billingAdjustments = (Array.isArray(e.billingAdjustments)
          ? e.billingAdjustments : []).concat([{
          type: 'order-deleted-charge-voided', orderId: order.id,
          item: order.item, voidedAmount: voidedHere,
          at: now, by: actor, reason
        }]);
      }
      const total = (e.billing || []).filter(l => l && !l.voided)
        .reduce((s, l) => s + (Number(l.amount) || 0), 0);
      const paid = Number(e.amountPaid) || 0;
      e.totalAmount = Math.round(total * 100) / 100;
      if (paid > total + 0.001) {
        e.overpayment = Math.round((paid - total) * 100) / 100;
        e.refundDue = e.overpayment;
        e.paymentStatus = 'paid';
      } else {
        delete e.overpayment;
        delete e.refundDue;
        e.paymentStatus = total > 0 && paid >= total - 0.001 ? 'paid'
          : paid > 0 ? 'partial' : 'unpaid';
      }
      voidedCharge = Math.max(voidedCharge, voidedHere);
      refundDue = e.overpayment || 0;
    }, now);

    return { deleted: type, orderId: order.id, orderItem: order.item,
      voidedCharge, refundDue };
  }

  // ---------- SPECIMEN ----------
  if (type === 'specimen') {
    const spec = await db.prepare('SELECT * FROM specimens WHERE specimen_id = ?').get(id);
    if (!spec) return { deleted: 'specimen', alreadyGone: true, specimenId: id };

    // Route through the same specimen_events mechanism that Specimen Tracking uses.
    const at = now;
    await db.prepare(
      'INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note) VALUES (?,?,?,?,?,?)'
    ).run(uuid(), spec.specimen_id, 'rejected', at, actor,
      'Rejected via deletion request ' + request.id + ': ' + reason);

    await writeAudit(req, 'specimen.status.changed', {
      entity: 'specimen',
      entityId: spec.specimen_id,
      specimenId: spec.specimen_id,
      patientId: spec.patient_id,
      patientName: spec.patient_name,
      visitId: spec.visit_id,
      after: { status: 'rejected' },
      note: reason
    });

    return { deleted: 'specimen', specimenId: spec.specimen_id, status: 'rejected' };
  }

  // ---------- PAYMENT ----------
  if (type === 'payment') {
    const payment = await db.prepare('SELECT * FROM billing_payments WHERE id = ?').get(id);
    if (!payment) return { deleted: 'payment', alreadyGone: true, paymentId: id };
    if (payment.status === 'rejected') {
      return { deleted: 'payment', alreadyGone: true, paymentId: id };
    }
    if (payment.status !== 'pending') {
      throw Object.assign(
        new Error('only_pending_payments_can_be_voided (current: ' + payment.status + ')'),
        { status: 409 }
      );
    }

    await db.prepare(
      'UPDATE billing_payments SET status = ?, received_at = ?, received_by = ? WHERE id = ?'
    ).run('rejected', now, actor, payment.id);

    return { deleted: 'payment', paymentId: payment.id, status: 'rejected' };
  }

  // ---------- VITALS / NURSING-NOTE ----------
  if (type === 'vitals' || type === 'nursing-note') {
    const key = type === 'vitals' ? 'vitals' : 'nursingNotes';
    let found = false;

    await patchPatientData(patientId, (p) => {
      const tryFlag = (arr) => {
        if (!Array.isArray(arr)) return false;
        for (const entry of arr) {
          if (!entry) continue;
          if (entry.id === id || (type === 'vitals' && entry.at === id)) {
            if (entry.deleted) return true; // already flagged
            entry.deleted = true;
            entry.deletedAt = now;
            entry.deletedBy = actor;
            entry.deletionReason = reason;
            found = true;
            return true;
          }
        }
        return false;
      };
      if (p.admission && tryFlag(p.admission[key])) return;
      for (const enc of (p.encounters || [])) {
        if (tryFlag(enc[key])) return;
      }
    }, now);

    if (!found) return { deleted: type, alreadyGone: true, entryId: id };
    return { deleted: type, entryId: id };
  }

  // ---------- PATIENT ----------
  if (type === 'patient') {
    const patient = await db.prepare('SELECT * FROM patients WHERE id = ?').get(id || patientId);
    if (!patient) return { deleted: 'patient', alreadyGone: true, patientId: id || patientId };
    if (patient.status === 'deleted') {
      return { deleted: 'patient', alreadyGone: true, patientId: patient.id };
    }
    await db.prepare(
      "UPDATE patients SET status = 'deleted', updated_at = ? WHERE id = ?"
    ).run(now, patient.id);
    try {
      const data = safeParse(patient.data_json) || {};
      data.status = 'deleted';
      data.deletedAt = now;
      data.deletedBy = actor;
      data.deletionReason = reason;
      await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?')
        .run(JSON.stringify(data), patient.id);
    } catch (e) {
      console.warn('[deletion-requests] patient data_json stamp failed:', e.message);
    }
    return { deleted: 'patient', patientId: patient.id, softDeleted: true };
  }

  throw Object.assign(new Error('unsupported_entity_type'), { status: 400 });
}

async function authorizeResultChange(req, request) {
  const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(request.entity_id);
  if (!order || order.type !== 'Laboratory') {
    throw Object.assign(new Error('laboratory_result_not_found'), { status: 404 });
  }
  if (!(order.result_status === 'Validated' || order.status === 'Validated' || order.status === 'Completed') ||
      !order.validated_at) {
    throw Object.assign(new Error('result_not_validated'), { status: 409 });
  }
  const payload = safeParse(request.payload_json) || {};
  if (Date.parse(payload.validatedAt) !== Date.parse(order.validated_at)) {
    throw Object.assign(new Error('validated_result_changed'), { status: 409 });
  }

  const now = new Date().toISOString();
  const data = safeParse(order.data_json) || {};
  const validator = professionalTitle.enrichValidatorTitle({
    validatedBy: order.validated_by || null,
    validatedById: data.validatedById || null,
    validatedByTitle: data.validatedByTitle === undefined ? null : data.validatedByTitle,
    validatedByDisplay: data.validatedByDisplay || null
  }, await professionalTitle.loadStaffTitleIndex(db));
  const before = {
    results: data.results || {},
    panelComment: data.panelComment || '',
    validatedAt: order.validated_at,
    validatedBy: validator.validatedBy,
    validatedById: validator.validatedById || null,
    validatedByTitle: validator.validatedByTitle,
    validatedByDisplay: validator.validatedByDisplay
  };
  const reason = request.reason;
  const amendments = Array.isArray(data.amendments) ? data.amendments.slice() : [];
  amendments.push({
    at: now,
    by: request.requested_by_name,
    reason,
    before,
    after: null,
    adminApprovedBy: req.user.name,
    adminApprovedAt: now,
    requestId: request.id
  });
  data.resultStatus = 'Preliminary';
  data.status = 'Preliminary';
  data.validatedAt = null;
  data.validatedBy = null;
  professionalTitle.clearValidatorSnapshot(data);
  data.amendments = amendments;
  data.amended = true;
  data.amendmentReason = reason;
  data.amendedAt = now;
  data.amendedBy = request.requested_by_name;
  data.previousValidation = before;
  data.adminApprovedAmendmentRequestId = request.id;
  data.adminApprovedAmendmentBy = req.user.name;
  data.adminApprovedAmendmentAt = now;
  data.auditTrail = Array.isArray(data.auditTrail) ? data.auditTrail.slice() : [];
  data.auditTrail.push({
    event: 'Admin approved result change',
    by: req.user.name,
    at: now,
    note: reason
  });

  const updated = Object.assign({}, data, {
    id: order.id,
    encounterId: order.encounter_id,
    patientId: order.patient_id,
    type: order.type,
    item: order.item,
    priority: order.priority,
    status: 'Preliminary',
    resultStatus: 'Preliminary',
    specimenId: order.specimen_id,
    orderedAt: order.ordered_at,
    enteredAt: order.entered_at,
    enteredBy: order.entered_by,
    validatedAt: null,
    validatedBy: null,
    validatedById: null,
    validatedByTitle: null,
    validatedByDisplay: null
  });
  const actionTaken = {
    action: 'result_change_authorized',
    orderId: order.id,
    status: 'Preliminary',
    authorizedBy: req.user.name,
    authorizedAt: now
  };

  const patient = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(order.patient_id);
  const encounter = await db.prepare(
    'SELECT data_json FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(order.encounter_id, order.patient_id);
  if (!patient || !encounter) {
    throw Object.assign(new Error('patient_or_encounter_not_found'), { status: 404 });
  }
  const patientData = safeParse(patient.data_json) || {};
  const encounterData = safeParse(encounter.data_json) || {};
  function syncOrders(list) {
    let found = false;
    (list || []).forEach((item, index) => {
      if (item && item.id === order.id) {
        list[index] = updated;
        found = true;
      }
    });
    if (!found && Array.isArray(list)) list.push(updated);
  }

  await db.exec('BEGIN IMMEDIATE');
  try {
    const updatedOrderRow = await db.prepare(`
      UPDATE orders
      SET status = 'Preliminary', result_status = 'Preliminary',
          validated_at = NULL, validated_by = NULL, data_json = ?
      WHERE id = ? AND validated_at = ?
        AND (result_status = 'Validated' OR status IN ('Validated', 'Completed'))
    `).run(JSON.stringify(updated), order.id, order.validated_at);
    if (!updatedOrderRow.changes) {
      throw Object.assign(new Error('validated_result_changed'), { status: 409 });
    }
    syncOrders(encounterData.orders);
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
      .run(JSON.stringify(encounterData), order.encounter_id);
    const patientEncounter = (patientData.encounters || []).find(item => item.visitId === order.encounter_id);
    if (patientEncounter) {
      patientEncounter.orders = Array.isArray(patientEncounter.orders) ? patientEncounter.orders : [];
      syncOrders(patientEncounter.orders);
    }
    syncOrders(patientData.orders);
    await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(patientData), now, order.patient_id);
    const reviewedRequest = await db.prepare(`
      UPDATE deletion_requests
      SET status = 'approved', reviewed_by_id = ?, reviewed_by_name = ?,
          reviewed_at = ?, review_note = ?, action_taken_json = ?
      WHERE id = ? AND status IN ('pending', 'approved') AND action_taken_json IS NULL
    `).run(
      req.user.id, req.user.name, now,
      String((req.body || {}).note || '').trim(),
      JSON.stringify(actionTaken), request.id
    );
    if (!reviewedRequest.changes) {
      throw Object.assign(new Error('already_reviewed'), { status: 409 });
    }
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK');
    throw error;
  }

  await writeAudit(req, 'lab.result.change.authorized', {
    entity: 'order',
    entityId: order.id,
    patientId: order.patient_id,
    patientName: request.patient_name,
    visitId: order.encounter_id,
    specimenId: order.specimen_id,
    panel: order.item,
    before,
    after: { status: 'Preliminary', requestId: request.id },
    note: 'Admin approved correction request from ' + request.requested_by_name + ': ' + reason
  });

  return actionTaken;
}

// ---------------------------------------------------------------------------
// POST /:id/approve
// ---------------------------------------------------------------------------
router.post('/:id/approve', requireRole('admin'), async (req, res) => {
  {
    const _reqRow = await db.prepare('SELECT entity_type, request_type FROM deletion_requests WHERE id = ?').get(req.params.id);
    if (_reqRow && _reqRow.entity_type === 'result' &&
        _reqRow.request_type === 'Change validated result') {
      return res.status(409).json({
        error: 'use_lab_amendment_requests',
        message: 'Amendment requests are decided in Amendment Requests (Lab Manager queue), not Order Corrections.'
      });
    }
  }
  const request = await db.prepare('SELECT * FROM deletion_requests WHERE id = ?').get(req.params.id);
  if (!request) return res.status(404).json({ error: 'not_found' });
  if (request.status !== 'pending') {
    return res.status(409).json({ error: 'already_reviewed', status: request.status });
  }

  const note = String((req.body || {}).note || '').trim();

  // Checked again here: the record or the rules may have changed since the request.
  const refused = await checkDeletion(request, req.user);
  if (refused) {
    await writeAudit(req, 'deletion.request.blocked', {
      entity: 'deletion_request', entityId: request.id, patientId: request.patient_id,
      patientName: request.patient_name, visitId: request.visit_id, note: refused.message
    });
    return res.status(409).json(refused);
  }

  // Snapshot the impact the admin saw. Recompute fresh so we store exactly
  // what was current at approval time.
  let impactSnapshot = null;
  try {
    const imp = await computeImpact(request);
    impactSnapshot = imp;
  } catch (e) {
    console.warn('[deletion-requests] impact snapshot failed:', e.message);
  }

  // Claim the request atomically so approve/reject cannot race.
  const claim = await db.prepare(
    "UPDATE deletion_requests SET status = 'approved', reviewed_by_id = ?, " +
    "reviewed_by_name = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'"
  ).run(req.user.id, req.user.name, new Date().toISOString(), request.id);
  if (!claim.changes) return res.status(409).json({ error: 'already_reviewed' });
  try {
    const isResultChange = request.entity_type === 'result' &&
      request.request_type === 'Change validated result';
    const actionTaken = isResultChange
      ? await authorizeResultChange(req, request)
      : await performDeletion(req, request, impactSnapshot && impactSnapshot.meta);

    const now = new Date().toISOString();
    const fullAction = {
      ...actionTaken,
      impactAtApproval: impactSnapshot,
      approvedAt: now,
      approvedBy: req.user.name
    };

    await db.prepare(`
      UPDATE deletion_requests SET
        review_note = ?,
        action_taken_json = ?
      WHERE id = ?
    `).run(note, JSON.stringify(fullAction), request.id);

    await writeAudit(req, 'deletion.request.approved', {
      entity: 'deletion_request',
      entityId: request.id,
      patientId: request.patient_id,
      patientName: request.patient_name,
      visitId: request.visit_id,
      after: actionTaken,
      note: request.request_type + ' — ' + (note || request.reason)
    });

    // Notify the requester, linking back to the affected record
    const link = request.patient_id
      ? 'patient-registration.html?focus=' + encodeURIComponent(request.patient_id)
      : 'admin-orders.html?id=' + request.id;
    await notifyStaffById(request.requested_by_id, {
      kind: 'deletion_request',
      type: 'success',
      title: 'Deletion request approved',
      body: 'Your request (' + request.request_type + ') was approved by ' + req.user.name + '.',
      link,
      icon: '✅'
    });

    res.json({ ok: true, actionTaken });
  } catch (err) {
    // Release the claim so the request can be reviewed again.
    await db.prepare(
      "UPDATE deletion_requests SET status = 'pending' WHERE id = ? AND status = 'approved' AND action_taken_json IS NULL"
    ).run(request.id).catch(() => {});
    const status = err.status || 500;
    await writeAudit(req, 'deletion.request.approve_failed', {
      entity: 'deletion_request',
      entityId: request.id,
      note: err.message
    });
    res.status(status).json({ error: err.message || 'approve_failed' });
  }
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// POST /:id/reject
// ---------------------------------------------------------------------------
router.post('/:id/reject', requireRole('admin'), async (req, res) => {
  {
    const _reqRow = await db.prepare('SELECT entity_type, request_type FROM deletion_requests WHERE id = ?').get(req.params.id);
    if (_reqRow && _reqRow.entity_type === 'result' &&
        _reqRow.request_type === 'Change validated result') {
      return res.status(409).json({
        error: 'use_lab_amendment_requests',
        message: 'Amendment requests are decided in Amendment Requests (Lab Manager queue), not Order Corrections.'
      });
    }
  }
  const request = await db.prepare('SELECT * FROM deletion_requests WHERE id = ?').get(req.params.id);
  if (!request) return res.status(404).json({ error: 'not_found' });
  if (request.status !== 'pending') {
    return res.status(409).json({ error: 'already_reviewed', status: request.status });
  }

  const note = String((req.body || {}).note || '').trim();
  if (!note) return res.status(400).json({ error: 'rejection_note_required' });

  const now = new Date().toISOString();
  const cas = await db.prepare(`
    UPDATE deletion_requests SET
      status = 'rejected',
      reviewed_by_id = ?,
      reviewed_by_name = ?,
      reviewed_at = ?,
      review_note = ?
    WHERE id = ? AND status = 'pending'
  `).run(req.user.id, req.user.name, now, note, request.id);
  if (!cas.changes) return res.status(409).json({ error: 'already_reviewed' });

  if (request.entity_type === 'patient') {
    const previous = (safeParse(request.payload_json) || {}).previousStatus || 'active';
    await db.prepare("UPDATE patients SET status = ?, updated_at = ? WHERE id = ? AND status = 'pending_deletion'")
      .run(previous, now, request.entity_id);
  }

  await writeAudit(req, 'deletion.request.rejected', {
    entity: 'deletion_request',
    entityId: request.id,
    patientId: request.patient_id,
    patientName: request.patient_name,
    visitId: request.visit_id,
    note
  });

  const link = request.patient_id
    ? 'patient-registration.html?focus=' + encodeURIComponent(request.patient_id)
    : 'admin-orders.html?id=' + request.id;

  await notifyStaffById(request.requested_by_id, {
    kind: 'deletion_request',
    type: 'warning',
    title: 'Deletion request rejected',
    body: req.user.name + ' rejected your request: ' + note.slice(0, 120),
    link,
    icon: '❌'
  });

  res.json({ ok: true, status: 'rejected' });
});

module.exports = router;