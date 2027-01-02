// routes/encounters.js
// Read-only endpoints for encounters and orders.
// Writes happen via POST /api/patients (which rebuilds encounters + orders).
const express = require('express');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { rejectIfUnpaid, getVisitPayment } = require('../utils/payment');
const { requireAuth, requireRole } = require('../middleware/auth');
const { checkQcForOrder } = require('../utils/qc-gate');
const { writeAudit } = require('../utils/audit');
const { requestingDoctorName, syncEncounterStatus } = require('../utils/encounter-status');
const { notifyRoles, notifyStaff, buildLink } = require('../utils/notify');
const reservedIds = require('../utils/reserved-ids');
const professionalTitle = require('../utils/professional-title');
const { customClinicalReadGate } = require('../utils/custom-roles');

const router = express.Router();
router.use(requireAuth);

/* =========================================================
   HELPERS
   ========================================================= */

function rowToEncounter(row) {
  if (!row) return null;
  const base = row.data_json ? JSON.parse(row.data_json) : {};
  return Object.assign({}, base, {
    visitId: row.visit_id,
    // Alias: older screens key encounters by encounterId / id.
    encounterId: row.visit_id,
    patientId: row.patient_id,
    date: row.date,
    service: row.service,
    department: row.department,
    consultant: row.consultant,
    requestingDoctor: requestingDoctorName(row),
    chiefComplaint: row.chief_complaint,
    priority: row.priority,
    status: row.status,
    locationType: row.location_type,
    triageLevel: row.triage_level,
    triageNote: row.triage_note,
    createdAt: row.created_at,
    closedAt: row.closed_at,
    deletedAt: row.deleted_at || null,
    orders: base.orders || []
  });
}

function rowToOrder(row) {
  if (!row) return null;
  const base = row.data_json ? JSON.parse(row.data_json) : {};
  return Object.assign({}, base, {
    id: row.id,
    encounterId: row.encounter_id,
    // v8.9.30: visitId is the same visit. Orders saved by registration
    // carry no visitId in their snapshot, so screens reading o.visitId
    // got undefined and validated-result printing said "Visit not
    // found". Always emit both names from the row (never the snapshot).
    visitId: row.encounter_id,
    patientId: row.patient_id,
    type: row.type,
    item: row.item,
    priority: row.priority,
    status: row.status,
    resultStatus: row.result_status,
    requestedByStaffId: row.requested_by_staff_id || base.requestedByStaffId || null,
    specimenId: row.specimen_id,
    orderedAt: row.ordered_at,
    enteredAt: row.entered_at,
    enteredBy: row.entered_by,
    validatedAt: row.validated_at,
    validatedBy: row.validated_by,
    // v8.9.35 title snapshot (historical rows: null, resolved from
    // current staff title by enrichValidatorTitle at read time).
    validatedById: base.validatedById || null,
    validatedByTitle: base.validatedByTitle === undefined ? null : base.validatedByTitle,
    validatedByDisplay: base.validatedByDisplay || null,
    deletedAt: row.deleted_at || null,
    results: base.results || {}
  });
}

const RESULT_STAGES = new Set([
  'Draft',
  'Preliminary',
  'Awaiting Validation',
  'Validated',
  'Delivered',
  'Rejected'
]);

function getResultStage(order) {
  const stage = order.resultStatus || order.result_status;
  if (RESULT_STAGES.has(stage)) return stage;
  if (order.status === 'Completed') return 'Validated';
  return RESULT_STAGES.has(order.status) ? order.status : 'Awaiting Results';
}

/* =========================================================
   PUT /api/encounters/:visitId/specimens
   Register received specimens on existing laboratory orders.
   ========================================================= */
router.put('/:visitId/specimens', requireRole('admin', 'scientist', 'receptionist', 'nurse'), async (req, res) => {
  const orders = req.body && req.body.orders;
  if (!Array.isArray(orders) || !orders.length || orders.length > 100 ||
      orders.some(order => !order || typeof order.id !== 'string' ||
        (order.specimenId != null && typeof order.specimenId !== 'string') ||
        typeof order.specimenReceivedDate !== 'string' ||
        typeof order.specimenReceivedTime !== 'string' ||
        typeof order.container !== 'string' || !order.container.trim())) {
    return res.status(400).json({ error: 'invalid_specimen_registration' });
  }
  if (await rejectIfUnpaid(res, req.params.visitId, null, 'specimen')) return;
  const orderIds = orders.map(order => order.id);
  if (new Set(orderIds).size !== orderIds.length) {
    return res.status(400).json({ error: 'duplicate_order_id' });
  }

  const rows = [];
  for (const orderId of orderIds) {
    const row = await db.prepare(
      'SELECT * FROM orders WHERE id = ? AND encounter_id = ?'
    ).get(orderId, req.params.visitId);
    if (!row) return res.status(404).json({ error: 'order_not_found', orderId });
    if (String(row.type || '').toLowerCase() !== 'laboratory') {
      return res.status(400).json({ error: 'not_a_laboratory_order', orderId });
    }
    if (!['pending', 'awaiting specimen', 'awaiting sample', 'sample pending',
          'awaiting collection']
      .includes(String(row.status || '').trim().toLowerCase())) {
      return res.status(409).json({ error: 'specimen_already_registered', orderId });
    }
    // v8.9.36: a test on cancel+refund hold must not be received/run
    // while administrator approval is pending.
    if ((row.data_json ? JSON.parse(row.data_json) : {}).cancelRefundPending) {
      return res.status(409).json({ error: 'cancel_refund_pending', orderId,
        message: 'This test has a cancel test + refund request awaiting ' +
          'administrator approval. Do not collect or run it until the ' +
          'request is approved or rejected.' });
    }
    rows.push(row);
  }

  const patient = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(rows[0].patient_id);
  const encounter = await db.prepare(
    'SELECT data_json FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(req.params.visitId, rows[0].patient_id);
  if (!patient || !encounter || rows.some(row => row.patient_id !== rows[0].patient_id)) {
    return res.status(404).json({ error: 'patient_or_encounter_not_found' });
  }

  // v8.9.6: specimen numbers are server-allocated when the client does
  // not supply one, and a supplied number already issued to another
  // patient/visit (or tombstoned by a deleted specimen) is refused 409
  // rather than mislabelling this order with somebody else's specimen.
  // Orders in one registration sharing a supplied ID share one specimen.
  const ownerRef = rows[0].patient_id + '|' + req.params.visitId;
  for (const order of orders) {
    order.specimenId = String(order.specimenId || '').trim();
    if (!order.specimenId) {
      order.specimenId = (await reservedIds.allocateId('specimen', {
        ownerRef, source: 'specimen-registration'
      })).id;
      order.specimenAllocated = true;
      continue;
    }
    const existingSpecimen = await db.prepare(
      'SELECT patient_id, visit_id FROM specimens WHERE specimen_id = ?'
    ).get(order.specimenId);
    if (existingSpecimen && (String(existingSpecimen.patient_id) !== String(rows[0].patient_id) ||
        String(existingSpecimen.visit_id) !== String(req.params.visitId))) {
      return res.status(409).json({ error: 'reserved_id_conflict',
        message: 'That specimen ID has already been issued to a different patient/visit and can never be reused.',
        entityType: 'specimen', entityId: order.specimenId });
    }
    const otherOrder = await db.prepare(
      'SELECT id FROM orders WHERE specimen_id = ? AND encounter_id <> ? LIMIT 1'
    ).get(order.specimenId, req.params.visitId);
    if (otherOrder) {
      return res.status(409).json({ error: 'reserved_id_conflict',
        message: 'That specimen ID has already been issued on a different visit and can never be reused.',
        entityType: 'specimen', entityId: order.specimenId });
    }
    try {
      if (existingSpecimen) {
        // Live specimen on this visit proves ownership (backfilled
        // reservations may carry a coarser owner_ref).
        await reservedIds.reserveId('specimen', order.specimenId, {
          ownerRef, source: 'specimen-registration' });
      } else {
        await reservedIds.reserveOrConflict('specimen', order.specimenId, {
          ownerRef, source: 'specimen-registration' });
      }
    } catch (e) {
      if (e.status === 409) return res.status(409).json({ error: e.error, message: e.message,
        entityType: e.entityType, entityId: e.entityId });
      throw e;
    }
  }

  const now = new Date().toISOString();
  const updatedOrders = rows.map(row => {
    const registration = orders.find(order => order.id === row.id);
    const updated = Object.assign({}, row.data_json ? JSON.parse(row.data_json) : {}, {
      id: row.id,
      encounterId: row.encounter_id,
      patientId: row.patient_id,
      type: row.type,
      item: row.item,
      priority: row.priority,
      status: 'Specimen Received',
      specimenId: registration.specimenId.trim(),
      specimenType: String(registration.specimenType || ''),
      specimenReceivedDate: registration.specimenReceivedDate,
      specimenReceivedTime: registration.specimenReceivedTime,
      container: registration.container.trim(),
      specimenCondition: String(registration.specimenCondition || ''),
      receivedFrom: String(registration.receivedFrom || ''),
      receivedBy: req.user.name,
      remarks: String(registration.remarks || '').slice(0, 1000),
      specimenBarcode: {
        specimenId: registration.specimenId.trim(),
        tests: Array.isArray(registration.specimenBarcode && registration.specimenBarcode.tests)
          ? registration.specimenBarcode.tests.filter(test => typeof test === 'string').slice(0, 100)
          : [],
        container: registration.container.trim(),
        specimenType: String(registration.specimenType || ''),
        generatedAt: now,
        generatedBy: req.user.name,
        labelPrinted: false,
        labelPrintedAt: null,
        labelPrintedBy: null
      },
      specimenIds: [{
        id: registration.specimenId.trim(),
        type: String(registration.specimenType || ''),
        container: registration.container.trim(),
        receivedAt: registration.specimenReceivedDate + 'T' + registration.specimenReceivedTime,
        condition: String(registration.specimenCondition || ''),
        receivedFrom: String(registration.receivedFrom || ''),
        receivedBy: req.user.name,
        remarks: String(registration.remarks || '').slice(0, 1000)
      }]
    });
    return { row, updated };
  });

  const patientData = patient.data_json ? JSON.parse(patient.data_json) : {};
  const encounterData = encounter.data_json ? JSON.parse(encounter.data_json) : {};
  function syncOrderSnapshot(list, updated) {
    const items = Array.isArray(list) ? list : [];
    const index = items.findIndex(item => item.id === updated.id);
    if (index >= 0) items[index] = updated;
    else items.push(updated);
    return items;
  }
  encounterData.orders = updatedOrders.reduce(
    (list, entry) => syncOrderSnapshot(list, entry.updated), encounterData.orders || []
  );
  const patientEncounter = (patientData.encounters || []).find(
    item => item.visitId === req.params.visitId
  );
  if (patientEncounter) {
    patientEncounter.orders = updatedOrders.reduce(
      (list, entry) => syncOrderSnapshot(list, entry.updated), patientEncounter.orders || []
    );
  }
  if (Array.isArray(patientData.orders)) {
    patientData.orders = updatedOrders.reduce(
      (list, entry) => syncOrderSnapshot(list, entry.updated), patientData.orders
    );
  }

  await db.exec('BEGIN IMMEDIATE');
  try {
    for (const entry of updatedOrders) {
      await db.prepare(
        'UPDATE orders SET status=?, specimen_id=?, data_json=? WHERE id=?'
      ).run('Specimen Received', entry.updated.specimenId, JSON.stringify(entry.updated), entry.row.id);
    }
    await db.prepare('UPDATE encounters SET data_json=? WHERE visit_id=? AND patient_id=?')
      .run(JSON.stringify(encounterData), req.params.visitId, rows[0].patient_id);
    await db.prepare('UPDATE patients SET data_json=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(patientData), now, rows[0].patient_id);
    // Specimen received = work started: Waiting -> In Progress.
    await syncEncounterStatus(req.params.visitId, now);
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK');
    console.error('[encounters] specimen registration failed:', error);
    return res.status(500).json({ error: 'specimen_registration_failed' });
  }

  // v8.9.29 (A1): registering a recollection order collects its
  // awaiting-collection specimen (receipt stamps + custody event).
  for (const entry of updatedOrders) {
    try {
      const spec = await db.prepare(
        'SELECT received_at FROM specimens WHERE specimen_id = ?'
      ).get(entry.updated.specimenId);
      if (spec && !spec.received_at) {
        await db.prepare(
          'UPDATE specimens SET received_at = ?, received_by = ? WHERE specimen_id = ?'
        ).run(now, req.user.name, entry.updated.specimenId);
        await db.prepare(
          'INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note) VALUES (?, ?, ?, ?, ?, ?)'
        ).run('SEV-' + uuid(), entry.updated.specimenId, 'received', now,
          req.user.name, 'Recollection specimen collected and received');
      }
    } catch (e) { /* specimen row may not exist for a fresh registration */ }
  }
  for (const entry of updatedOrders) {
    await writeAudit(req, 'specimen.received', {
      entity: 'order',
      entityId: entry.row.id,
      patientId: entry.row.patient_id,
      visitId: req.params.visitId,
      specimenId: entry.updated.specimenId,
      panel: entry.row.item,
      after: { status: 'Specimen Received', specimenId: entry.updated.specimenId }
    });
  }
  // v8.9.9: specimen received -> lab scientists notified (ready to enter)
  await notifyRoles(req, ['scientist'], {
    kind: 'specimen-received', type: 'info', icon: '🧪',
    title: 'Specimen received — ready to enter',
    body: updatedOrders.map(e => e.row.item).join(', ') + ' (visit ' + req.params.visitId + ').',
    link: buildLink('result-entry.html', { patientId: rows[0].patient_id, visitId: req.params.visitId }),
    dedupeKey: 'specimen-received:' + req.params.visitId + ':' + updatedOrders.map(e => e.row.id).join(','),
    entity: 'visit', entityId: req.params.visitId,
    patientId: rows[0].patient_id, visitId: req.params.visitId,
    meta: { event: 'specimen.received', orderIds: updatedOrders.map(e => e.row.id) }
  });
  res.json({ ok: true, count: updatedOrders.length,
    specimens: updatedOrders.map(entry => ({ orderId: entry.row.id,
      specimenId: entry.updated.specimenId })) });
});

/* =========================================================
   v8.9.16 (Jacob point 1): flexible test editing before validation.
   POST /api/encounters/:visitId/orders            add a lab test
   POST /api/encounters/:visitId/orders/:orderId/change
        { action: 'remove'|'replace', newItem, reason, confirm }
   Receptionist/admin may add/change/remove/replace a patient's
   requested lab tests any time BEFORE validation:
     - before specimen collection: straightforward;
     - after specimen collected/received or result entry started:
       still allowed, but needs confirm + reason, the old order is
       cancelled (never hard-deleted, IDs stay reserved), its bill
       line is voided, and lab scientists are notified;
     - once validated (or a signed imaging report): cannot be
       changed or deleted — plain message, server blocks.
   Money: paid amounts are never lost; if the new billed total drops
   below what was paid, the difference shows as overpayment/refund
   due on the encounter for the existing refund flow.
   ========================================================= */
const { ensureEncounterCharges } = require('../utils/encounter-charges');

function orderStage(row, saved) {
  const status = String(row.status || '');
  const resultStatus = String(row.result_status || (saved && saved.resultStatus) || '');
  if (row.deleted_at || status === 'Deleted' || status === 'deleted') return 'deleted';
  if (status === 'Cancelled') return 'cancelled';
  if (resultStatus === 'Delivered' || status === 'Delivered' ||
      (saved && (saved.resultStatus === 'Delivered' || saved.status === 'Delivered' ||
                 saved.deliveredAt))) return 'delivered';
  if (row.validated_at || resultStatus === 'Validated' || status === 'Completed') {
    return 'validated';
  }
  const results = (saved && saved.results) || {};
  const hasResults = results && typeof results === 'object' &&
    Object.keys(results).some(k => {
      const v = results[k];
      return v != null && String(typeof v === 'object' ? (v.value ?? '') : v).trim() !== '';
    });
  if (row.specimen_id || row.entered_at || hasResults ||
      ['Specimen Received', 'In Progress', 'Awaiting Validation', 'Preliminary']
        .includes(status) ||
      ['Draft', 'Preliminary', 'Awaiting Validation', 'Rejected'].includes(resultStatus)) {
    return 'in-progress';
  }
  return 'requested';
}

async function loadVisitSnapshots(visitId, patientId) {
  const patient = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(patientId);
  const encounter = await db.prepare(
    'SELECT data_json, deleted_at FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(visitId, patientId);
  if (!patient || !encounter) return null;
  return {
    patientData: patient.data_json ? JSON.parse(patient.data_json) : {},
    encounterData: encounter.data_json ? JSON.parse(encounter.data_json) : {},
    encounterDeleted: !!encounter.deleted_at
  };
}

function syncVisitSnapshots(patientData, encounterData, visitId, encounter) {
  encounterData.orders = encounter.orders;
  encounterData.billing = encounter.billing;
  for (const key of ['amountPaid', 'paymentStatus', 'overpayment',
    'billingAdjustments', 'totalAmount']) {
    if (encounter[key] != null) encounterData[key] = encounter[key];
    else delete encounterData[key];
  }
  const patientEncounter = (patientData.encounters || [])
    .find(item => item.visitId === visitId);
  if (patientEncounter) {
    patientEncounter.orders = encounter.orders;
    patientEncounter.billing = encounter.billing;
    for (const key of ['amountPaid', 'paymentStatus', 'overpayment',
      'billingAdjustments', 'totalAmount']) {
      if (encounter[key] != null) patientEncounter[key] = encounter[key];
      else delete patientEncounter[key];
    }
  } else {
    patientData.encounters = (patientData.encounters || []).concat([encounter]);
  }
  if (Array.isArray(patientData.orders)) {
    const ids = new Set(encounter.orders.map(o => o.id));
    patientData.orders = patientData.orders
      .filter(o => !ids.has(o.id)).concat(encounter.orders);
  }
}

function recomputeEncounterMoney(encounter) {
  const total = (encounter.billing || []).filter(l => !l.voided)
    .reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const paid = Number(encounter.amountPaid) || 0;
  encounter.totalAmount = Math.round(total * 100) / 100;
  if (paid > total + 0.001) {
    encounter.overpayment = Math.round((paid - total) * 100) / 100;
    encounter.paymentStatus = 'paid';
  } else {
    delete encounter.overpayment;
    encounter.paymentStatus = total > 0 && paid >= total - 0.001 ? 'paid'
      : paid > 0 ? 'partial' : 'unpaid';
  }
  return { total: encounter.totalAmount, paid,
    balance: Math.max(0, Math.round((total - paid) * 100) / 100),
    overpayment: encounter.overpayment || 0 };
}

router.post('/:visitId/orders/:orderId/change',
  requireRole('admin', 'receptionist'), async (req, res) => {
  const body = req.body || {};
  const action = String(body.action || '').trim().toLowerCase();
  const reason = String(body.reason || '').trim().slice(0, 500);
  const newItem = String(body.newItem || '').trim().slice(0, 200);
  if (!['remove', 'replace'].includes(action)) {
    return res.status(400).json({ error: 'invalid_action',
      message: 'Choose Remove test or Replace test.' });
  }
  if (action === 'replace' && !newItem) {
    return res.status(400).json({ error: 'new_item_required',
      message: 'Choose the replacement test.' });
  }
  const row = await db.prepare(
    'SELECT * FROM orders WHERE id = ? AND encounter_id = ?'
  ).get(req.params.orderId, req.params.visitId);
  if (!row) return res.status(404).json({ error: 'order_not_found',
    message: 'That test request was not found on this visit.' });
  const saved = row.data_json ? JSON.parse(row.data_json) : {};
  if (saved.cancelRefundPending) {
    return res.status(409).json({ error: 'cancel_refund_pending',
      message: 'A cancel test + refund request is already pending approval ' +
        'for this test. It cannot be changed again until an administrator ' +
        'approves or rejects that request.' });
  }
  const stage = orderStage(row, saved);
  // v8.9.29 (A2): a DELIVERED result is final — the patient already
  // holds it. It was falling through to removal/replacement.
  if (stage === 'delivered') {
    return res.status(409).json({ error: 'delivered_test_locked', stage,
      message: 'This result has already been delivered to the patient, so it ' +
        'cannot be changed or deleted. If it is wrong, use the result ' +
        'amendment flow and re-deliver the amended report.' });
  }
  if (stage === 'validated') {
    return res.status(409).json({ error: 'validated_test_locked', stage,
      message: 'This test has been validated, so it cannot be changed or ' +
        'deleted. The validated result stays on the record. If it is wrong, ' +
        'use the result amendment flow instead.' });
  }
  if (stage === 'deleted' || stage === 'cancelled') {
    return res.status(409).json({ error: 'order_already_' + stage, stage,
      message: 'This test was already ' + stage + ' and cannot be changed again.' });
  }
  const isLab = String(row.type || '').toLowerCase() === 'laboratory';
  if (!isLab) {
    // Signed imaging is locked the same way as a validated lab test.
    const study = await db.prepare(
      'SELECT id, status FROM imaging_studies WHERE order_id = ?').get(row.id)
      .catch(() => null);
    if (study && ['Reported', 'Verified', 'Released', 'Amended'].includes(study.status)) {
      return res.status(409).json({ error: 'signed_report_locked', stage: 'validated',
        message: 'This exam already has a signed report, so it cannot be ' +
          'changed or deleted. Amend the report instead.' });
    }
    if (action === 'replace') {
      return res.status(400).json({ error: 'replace_imaging_unsupported',
        message: 'To change an X-ray/scan exam, remove this request and add ' +
          'the new exam from Radiography/Sonography.' });
    }
  }
  if (stage === 'in-progress' && (!body.confirm || reason.length < 3)) {
    return res.status(400).json({ error: 'confirmation_required', stage,
      needsConfirmation: true,
      message: 'Work has already started on this test (specimen collected ' +
        'or result entry begun). Confirm the change and give a short reason; ' +
        'the lab will be notified and the old request kept as cancelled.' });
  }

  const snapshots = await loadVisitSnapshots(req.params.visitId, row.patient_id);
  if (!snapshots || snapshots.encounterDeleted) {
    return res.status(404).json({ error: 'patient_or_encounter_not_found',
      message: 'That visit was not found.' });
  }
  const { patientData, encounterData } = snapshots;
  const encounter = (patientData.encounters || [])
    .find(item => item.visitId === req.params.visitId) || encounterData;
  encounter.orders = Array.isArray(encounter.orders) ? encounter.orders : [];
  encounter.billing = Array.isArray(encounter.billing) ? encounter.billing : [];
  const now = new Date().toISOString();

  const oldSnapshot = Object.assign({}, saved, {
    id: row.id, encounterId: row.encounter_id, patientId: row.patient_id,
    type: row.type, item: row.item, status: 'Cancelled',
    resultStatus: 'Cancelled',
    specimenId: row.specimen_id || saved.specimenId || null,
    cancelledAt: now, cancelledBy: req.user.name,
    cancelReason: reason || (action === 'replace'
      ? 'Replaced with ' + newItem : 'Removed before validation'),
    previousStatus: row.status, previousResultStatus: row.result_status || null,
    changedStage: stage
  });

  let newOrder = null;
  if (action === 'replace') {
    const allocated = await reservedIds.allocateId('order', {
      ownerRef: row.patient_id + '|' + req.params.visitId,
      source: 'order-change'
    });
    newOrder = {
      id: allocated.id, encounterId: req.params.visitId,
      patientId: row.patient_id, type: 'Laboratory', item: newItem,
      priority: row.priority || 'Routine', status: 'Pending',
      resultStatus: 'Pending', specimenId: null, orderedAt: now,
      replacesOrderId: row.id, changeReason: reason || null
    };
    oldSnapshot.replacedByOrderId = newOrder.id;
  }

  // Cancel old in snapshot, add replacement, void old bill line.
  encounter.orders = encounter.orders.filter(o => o.id !== row.id);
  encounter.orders.push(oldSnapshot);
  if (newOrder) encounter.orders.push(newOrder);
  let voidedAmount = 0;
  for (const line of encounter.billing) {
    if (line.chargeKey === 'order:' + row.id && !line.voided) {
      line.voided = true;
      line.voidedAt = now;
      line.voidedBy = req.user.name;
      line.voidReason = 'Test ' + (action === 'replace'
        ? 'replaced with ' + newItem : 'removed') + ' before validation' +
        (reason ? ': ' + reason : '');
      voidedAmount += Number(line.amount) || 0;
    }
  }
  encounter.billingAdjustments = (Array.isArray(encounter.billingAdjustments)
    ? encounter.billingAdjustments : []).concat([{
    type: action === 'replace' ? 'test-replaced' : 'test-removed',
    orderId: row.id, item: row.item,
    newOrderId: newOrder ? newOrder.id : null,
    newItem: newOrder ? newItem : null,
    voidedAmount, stage, reason: reason || null,
    at: now, by: req.user.name
  }]);
  if (newOrder) await ensureEncounterCharges(encounter, encounter);
  const money = recomputeEncounterMoney(encounter);
  syncVisitSnapshots(patientData, encounterData, req.params.visitId, encounter);

  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.prepare(
      'UPDATE orders SET status = ?, result_status = ?, data_json = ?, updated_at = ? WHERE id = ?'
    ).run('Cancelled', 'Cancelled', JSON.stringify(oldSnapshot), now, row.id);
    if (newOrder) {
      await db.prepare(
        'INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, ' +
        'status, result_status, specimen_id, ordered_at, data_json) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(newOrder.id, req.params.visitId, row.patient_id, 'Laboratory',
        newItem, newOrder.priority, 'Pending', 'Pending', null, now,
        JSON.stringify(newOrder));
    }
    if (!isLab) {
      await db.prepare(
        "UPDATE imaging_studies SET status = 'Cancelled', updated_at = ? " +
        "WHERE order_id = ? AND status NOT IN ('Reported', 'Verified', 'Released', 'Amended')"
      ).run(now, row.id).catch(() => {});
    }
    if (row.specimen_id) {
      const others = await db.prepare(
        "SELECT COUNT(*) AS n FROM orders WHERE specimen_id = ? AND id <> ? " +
        "AND status <> 'Cancelled'").get(row.specimen_id, row.id);
      if (!others || !others.n) {
        await db.prepare(
          'INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note) ' +
          'VALUES (?, ?, ?, ?, ?, ?)'
        ).run('SEV-' + uuid(), row.specimen_id, 'Cancelled', now, req.user.name,
          'Test ' + row.item + ' ' + (action === 'replace' ? 'replaced' : 'removed') +
          ' before validation' + (reason ? ': ' + reason : '')).catch(() => {});
      }
    }
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ? AND patient_id = ?')
      .run(JSON.stringify(encounterData), req.params.visitId, row.patient_id);
    await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(patientData), now, row.patient_id);
    await syncEncounterStatus(req.params.visitId, now);
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK').catch(() => {});
    console.error('[encounters] order change failed:', error);
    return res.status(500).json({ error: 'order_change_failed',
      message: 'The test could not be changed. Nothing was saved — try again.' });
  }

  await writeAudit(req, action === 'replace' ? 'order.replaced' : 'order.removed', {
    entity: 'order', entityId: row.id,
    patientId: row.patient_id, visitId: req.params.visitId,
    specimenId: row.specimen_id || undefined, panel: row.item,
    before: { item: row.item, status: row.status,
      resultStatus: row.result_status, stage },
    after: { status: 'Cancelled',
      newOrderId: newOrder ? newOrder.id : null, newItem: newItem || null,
      voidedAmount, billedTotal: money.total, balance: money.balance,
      overpayment: money.overpayment },
    note: (action === 'replace'
      ? 'Replaced ' + row.item + ' with ' + newItem
      : 'Removed ' + row.item) + ' before validation (' + stage + ')' +
      (reason ? ': ' + reason : '') +
      (money.overpayment > 0
        ? ' — GHS ' + money.overpayment.toFixed(2) + ' now overpaid/refund due'
        : '')
  });
  await notifyRoles(req, ['scientist'], {
    kind: 'lab-order-change', type: 'warning', icon: '🧪',
    title: action === 'replace' ? 'Test changed by reception' : 'Test removed by reception',
    body: row.item + (action === 'replace' ? ' → ' + newItem : '') +
      ' (visit ' + req.params.visitId + ')' +
      (stage === 'in-progress' ? ' — work had already started.' : '.') +
      (reason ? ' Reason: ' + reason : ''),
    link: buildLink('lab-reception.html',
      { patientId: row.patient_id, visitId: req.params.visitId }),
    dedupeKey: 'order-change:' + row.id + ':' + now,
    entity: 'order', entityId: row.id,
    patientId: row.patient_id, visitId: req.params.visitId,
    meta: { event: 'order.' + action, orderId: row.id,
      newOrderId: newOrder ? newOrder.id : null, stage }
  });

  res.json({ ok: true, action, stage,
    cancelledOrder: { id: row.id, item: row.item, status: 'Cancelled' },
    newOrder: newOrder ? { id: newOrder.id, item: newItem, status: 'Pending' } : null,
    money,
    message: action === 'replace'
      ? row.item + ' replaced with ' + newItem + '. The lab has been notified' +
        (stage === 'in-progress' ? '; a new specimen is needed for the new test.' : '.')
      : row.item + ' removed. The lab has been notified.' +
        (money.overpayment > 0
          ? ' GHS ' + money.overpayment.toFixed(2) + ' is now overpaid — refund due.'
          : '')
  });
});

router.post('/:visitId/orders', requireRole('admin', 'receptionist'),
  async (req, res) => {
  const item = String((req.body || {}).item || '').trim().slice(0, 200);
  if (!item) return res.status(400).json({ error: 'item_required',
    message: 'Choose the test to add.' });
  const encounterRow = await db.prepare(
    'SELECT patient_id, deleted_at FROM encounters WHERE visit_id = ?'
  ).get(req.params.visitId);
  if (!encounterRow || encounterRow.deleted_at) {
    return res.status(404).json({ error: 'visit_not_found',
      message: 'That visit was not found.' });
  }
  const snapshots = await loadVisitSnapshots(req.params.visitId, encounterRow.patient_id);
  if (!snapshots) return res.status(404).json({ error: 'visit_not_found',
    message: 'That visit was not found.' });
  const { patientData, encounterData } = snapshots;
  const encounter = (patientData.encounters || [])
    .find(entry => entry.visitId === req.params.visitId) || encounterData;
  encounter.orders = Array.isArray(encounter.orders) ? encounter.orders : [];
  encounter.billing = Array.isArray(encounter.billing) ? encounter.billing : [];
  const now = new Date().toISOString();
  const allocated = await reservedIds.allocateId('order', {
    ownerRef: encounterRow.patient_id + '|' + req.params.visitId,
    source: 'order-add'
  });
  const newOrder = {
    id: allocated.id, encounterId: req.params.visitId,
    patientId: encounterRow.patient_id, type: 'Laboratory', item,
    priority: String((req.body || {}).priority || 'Routine').slice(0, 30),
    status: 'Pending', resultStatus: 'Pending', specimenId: null,
    orderedAt: now
  };
  encounter.orders.push(newOrder);
  await ensureEncounterCharges(encounter, encounter);
  const money = recomputeEncounterMoney(encounter);
  syncVisitSnapshots(patientData, encounterData, req.params.visitId, encounter);
  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.prepare(
      'INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, ' +
      'status, result_status, specimen_id, ordered_at, data_json) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(newOrder.id, req.params.visitId, encounterRow.patient_id,
      'Laboratory', item, newOrder.priority, 'Pending', 'Pending', null,
      now, JSON.stringify(newOrder));
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ? AND patient_id = ?')
      .run(JSON.stringify(encounterData), req.params.visitId, encounterRow.patient_id);
    await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(patientData), now, encounterRow.patient_id);
    await syncEncounterStatus(req.params.visitId, now);
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK').catch(() => {});
    console.error('[encounters] order add failed:', error);
    return res.status(500).json({ error: 'order_add_failed',
      message: 'The test could not be added. Nothing was saved — try again.' });
  }
  await writeAudit(req, 'order.added', {
    entity: 'order', entityId: newOrder.id,
    patientId: encounterRow.patient_id, visitId: req.params.visitId,
    panel: item, after: { item, status: 'Pending', billedTotal: money.total },
    note: 'Added ' + item + ' to visit ' + req.params.visitId
  });
  await notifyRoles(req, ['scientist'], {
    kind: 'lab-order', type: 'info', icon: '🧪',
    title: 'Specimen to take',
    body: item + ' added (visit ' + req.params.visitId + ').',
    link: buildLink('lab-reception.html',
      { patientId: encounterRow.patient_id, visitId: req.params.visitId }),
    dedupeKey: 'order-added:' + newOrder.id,
    entity: 'order', entityId: newOrder.id,
    patientId: encounterRow.patient_id, visitId: req.params.visitId,
    meta: { event: 'order.added', orderId: newOrder.id }
  });
  res.status(201).json({ ok: true,
    order: { id: newOrder.id, item, status: 'Pending' }, money,
    message: item + ' added. The lab has been notified.' });
});


/* =========================================================
   v8.9.30: add / change / clear the requesting doctor on an
   ALREADY-SAVED visit (lab, X-ray/radiography, sonography).
   PATCH /api/encounters/:visitId/requesting-doctor
     { doctorId }                        pick from the directory
     { newDoctor: { name, phone, location } }  add to directory + assign
     { clear: true }                     walk-in / not set
     optional { reason }
   Receptionist/admin only (same gate as editing tests before
   validation; a custom role passes only when its ticked
   permissions give it the receptionist/admin base role).
   The directory itself stays GET/POST /api/referring-doctors
   (routes/commission.js, REGISTER_ROLES); the UI creates a new
   doctor through that POST, then assigns the returned id here.
   newDoctor above is the same create+dedupe for API callers.

   Every copy is updated in one transaction so Diagnostic
   Requests, Open patient, imaging worklists, Admin Reports and
   commission all agree: encounters.data_json, the encounter
   copy inside patients.data_json, and the encounters.consultant
   column (plus the snapshot consultant/aliases a patient re-save
   rebuilds the column from). Orders/results are never touched —
   a validated/delivered result keeps its values exactly.

   Commission rule (transparent): utils/commission.js recomputes
   accrual from money actually COLLECTED against the encounter's
   current referringDoctorId/Name, so changing the doctor moves
   the whole visit's accrued commission to the new doctor (and
   clearing removes it); nothing is duplicated and no payout row
   is created or altered. If the old doctor was already paid out,
   their due floors at 0 and the excess shows as overpaid there.
   ========================================================= */
const REQUESTING_DOCTOR_COMMISSION_RULE =
  'Commission is recalculated from money already collected for this visit: ' +
  'the new requesting doctor earns it, the previous doctor no longer does, ' +
  'and clearing the doctor removes it. No commission is duplicated.';

function doctorSnapshotFields(doctor) {
  // Registration stores "Dr. Name · 024..." in referringDoctorName.
  const display = doctor
    ? doctor.name + (doctor.phone ? ' · ' + doctor.phone : '') : null;
  return {
    referringDoctorId: doctor ? doctor.id : null,
    referringDoctorName: display,
    consultant: doctor ? doctor.name : null,
    requestingDoctor: doctor ? doctor.name : null
  };
}

function applyRequestingDoctor(snap, doctor, historyEntry) {
  if (!snap || typeof snap !== 'object') return snap;
  const fields = doctorSnapshotFields(doctor);
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) delete snap[key]; else snap[key] = value;
  }
  // Stale aliases must not resurrect the old doctor in any reader
  // (encounter-status/admin-reports fall back through these), and a
  // staff consultantId must not re-attribute a cleared visit.
  delete snap.referringDoctor;
  delete snap.doctor;
  delete snap.consultantId;
  snap.requestingDoctorUpdatedAt = historyEntry.at;
  snap.requestingDoctorUpdatedBy = historyEntry.by;
  snap.requestingDoctorHistory = (Array.isArray(snap.requestingDoctorHistory)
    ? snap.requestingDoctorHistory : []).concat([historyEntry]).slice(-50);
  return snap;
}

router.patch('/:visitId/requesting-doctor',
  requireRole('admin', 'receptionist'), async (req, res) => {
  const body = req.body || {};
  const reason = String(body.reason || '').trim().slice(0, 500);
  const clear = body.clear === true;
  const doctorId = String(body.doctorId || body.referringDoctorId || '').trim();
  const newDoctor = body.newDoctor && typeof body.newDoctor === 'object'
    ? body.newDoctor : null;
  if (!clear && !doctorId && !newDoctor) {
    return res.status(400).json({ error: 'doctor_required',
      message: 'Choose a requesting doctor from the list, add a new doctor, or choose Clear.' });
  }
  if (clear && (doctorId || newDoctor)) {
    return res.status(400).json({ error: 'ambiguous_doctor_change',
      message: 'Choose either a requesting doctor or Clear, not both.' });
  }

  const encounterRow = await db.prepare(
    'SELECT visit_id, patient_id, consultant, status, deleted_at, data_json ' +
    'FROM encounters WHERE visit_id = ?'
  ).get(req.params.visitId);
  if (!encounterRow) {
    return res.status(404).json({ error: 'visit_not_found',
      message: 'That visit was not found.' });
  }
  if (encounterRow.deleted_at || encounterRow.status === 'Deleted') {
    return res.status(409).json({ error: 'visit_deleted',
      message: 'This visit was deleted, so its requesting doctor cannot be changed.' });
  }
  const snapshots = await loadVisitSnapshots(req.params.visitId, encounterRow.patient_id);
  if (!snapshots) {
    return res.status(404).json({ error: 'patient_or_encounter_not_found',
      message: 'That visit was not found.' });
  }
  const { patientData, encounterData } = snapshots;

  // Resolve / validate the target doctor before touching anything.
  let doctor = null;
  let createdDoctor = false;
  if (!clear && doctorId) {
    const row = await db.prepare(
      'SELECT id, name, phone, location, active FROM referring_doctors WHERE id = ?'
    ).get(doctorId).catch(() => null);
    if (!row) {
      return res.status(400).json({ error: 'doctor_not_found',
        message: 'That doctor is not in the requesting-doctor list. ' +
          'Pick a doctor from the list or add them as a new doctor.' });
    }
    if (row.active === 0 || row.active === false) {
      return res.status(400).json({ error: 'doctor_inactive',
        message: row.name + ' was removed from the requesting-doctor list. ' +
          'Pick another doctor, or ask an administrator to restore them.' });
    }
    doctor = { id: row.id, name: row.name, phone: row.phone || '',
      location: row.location || '' };
  } else if (!clear && newDoctor) {
    const name = String(newDoctor.name || '').trim().slice(0, 120);
    const phone = String(newDoctor.phone || '').trim().slice(0, 40);
    const location = String(newDoctor.location || '').trim().slice(0, 120);
    if (name.length < 2) {
      return res.status(400).json({ error: 'doctor_name_required',
        message: 'Enter the new requesting doctor’s name.' });
    }
    const dupe = phone
      ? await db.prepare(
          'SELECT * FROM referring_doctors WHERE LOWER(name) = LOWER(?) AND phone = ?'
        ).get(name, phone)
      : await db.prepare(
          "SELECT * FROM referring_doctors WHERE LOWER(name) = LOWER(?) AND (phone IS NULL OR phone = '')"
        ).get(name);
    if (dupe) {
      doctor = { id: dupe.id, name: dupe.name, phone: dupe.phone || phone,
        location: dupe.location || location };
      if (dupe.active === 0 || dupe.active === false) {
        await db.prepare(
          'UPDATE referring_doctors SET active = 1, updated_at = ? WHERE id = ?'
        ).run(new Date().toISOString(), dupe.id);
      }
    } else {
      doctor = { id: 'rd-' + uuid().slice(0, 12), name, phone, location };
      const stamp = new Date().toISOString();
      await db.prepare(
        'INSERT INTO referring_doctors (id, name, phone, location, active, source, created_at, updated_at, created_by) ' +
        'VALUES (?,?,?,?,1,?,?,?,?)'
      ).run(doctor.id, doctor.name, doctor.phone, doctor.location,
        'requesting-doctor-edit', stamp, stamp, req.user.name);
      createdDoctor = true;
    }
  }

  const previous = {
    doctorId: String(encounterData.referringDoctorId || '').trim() || null,
    doctorName: requestingDoctorName({
      consultant: encounterRow.consultant, data_json: encounterRow.data_json
    }),
    consultant: encounterRow.consultant || null,
    consultantId: encounterData.consultantId || null
  };
  const unchanged = clear
    ? !previous.doctorId && !previous.doctorName
    : previous.doctorId === doctor.id;
  if (unchanged) {
    return res.json({ ok: true, changed: false, unchanged: true,
      visitId: req.params.visitId, patientId: encounterRow.patient_id,
      requestingDoctor: doctor, previous,
      commissionRule: REQUESTING_DOCTOR_COMMISSION_RULE,
      message: clear ? 'No requesting doctor is set on this visit.'
        : doctor.name + ' is already the requesting doctor for this visit.' });
  }

  const now = new Date().toISOString();
  const historyEntry = {
    at: now, by: req.user.name, byId: req.user.id || null,
    from: { doctorId: previous.doctorId, doctorName: previous.doctorName },
    to: { doctorId: doctor ? doctor.id : null,
      doctorName: doctor ? doctor.name : null },
    reason: reason || null
  };
  applyRequestingDoctor(encounterData, doctor, historyEntry);
  let patientEncounter = (patientData.encounters || [])
    .find(item => item && item.visitId === req.params.visitId);
  if (!patientEncounter) {
    // Open patient reads the patient snapshot: a visit missing there
    // (legacy rows) gets the full updated encounter copy.
    patientEncounter = JSON.parse(JSON.stringify(encounterData));
    patientData.encounters = (patientData.encounters || []).concat([patientEncounter]);
  } else {
    applyRequestingDoctor(patientEncounter, doctor, historyEntry);
  }

  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.prepare(
      'UPDATE encounters SET consultant = ?, data_json = ? WHERE visit_id = ? AND patient_id = ?'
    ).run(doctor ? doctor.name : null, JSON.stringify(encounterData),
      req.params.visitId, encounterRow.patient_id);
    await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(patientData), now, encounterRow.patient_id);
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK').catch(() => {});
    console.error('[encounters] requesting-doctor change failed:', error);
    return res.status(500).json({ error: 'requesting_doctor_change_failed',
      message: 'The requesting doctor could not be saved. Nothing was changed — try again.' });
  }

  const actionWord = clear ? 'cleared'
    : previous.doctorName ? 'changed' : 'added';
  await writeAudit(req, 'encounter.requesting_doctor_' + actionWord, {
    entity: 'encounter', entityId: req.params.visitId,
    patientId: encounterRow.patient_id, visitId: req.params.visitId,
    before: previous,
    after: { doctorId: doctor ? doctor.id : null,
      doctorName: doctor ? doctor.name : null,
      doctorPhone: doctor ? doctor.phone : null,
      consultant: doctor ? doctor.name : null, createdDoctor },
    note: 'Requesting doctor ' + actionWord + ' on visit ' + req.params.visitId +
      ': ' + (previous.doctorName || 'Not set') + ' → ' +
      (doctor ? doctor.name : 'Not set (walk-in)') +
      (reason ? '. Reason: ' + reason : '') +
      '. ' + REQUESTING_DOCTOR_COMMISSION_RULE
  });
  if (createdDoctor) {
    await writeAudit(req, 'referring_doctor.saved', {
      entity: 'referring_doctor', entityId: doctor.id,
      patientId: encounterRow.patient_id, visitId: req.params.visitId,
      after: doctor,
      note: 'Referring doctor added while editing visit ' +
        req.params.visitId + ': ' + doctor.name
    });
  }
  await notifyRoles(req, ['receptionist', 'admin'], {
    kind: 'requesting-doctor-change', type: 'info', icon: '🩺',
    title: 'Requesting doctor ' + actionWord,
    body: 'Visit ' + req.params.visitId + ': ' +
      (previous.doctorName || 'Not set') + ' → ' +
      (doctor ? doctor.name : 'Not set (walk-in)') +
      ' (by ' + req.user.name + ').',
    link: buildLink('requests.html', { q: req.params.visitId }),
    dedupeKey: 'requesting-doctor:' + req.params.visitId + ':' + uuid().slice(0, 12),
    entity: 'encounter', entityId: req.params.visitId,
    patientId: encounterRow.patient_id, visitId: req.params.visitId,
    meta: { event: 'encounter.requesting_doctor_' + actionWord,
      fromDoctorId: previous.doctorId, toDoctorId: doctor ? doctor.id : null }
  });

  res.json({ ok: true, changed: true, action: actionWord,
    visitId: req.params.visitId, patientId: encounterRow.patient_id,
    requestingDoctor: doctor, previous, createdDoctor,
    commissionRule: REQUESTING_DOCTOR_COMMISSION_RULE,
    message: clear
      ? 'Requesting doctor cleared for visit ' + req.params.visitId +
        '. ' + REQUESTING_DOCTOR_COMMISSION_RULE
      : 'Requesting doctor ' + actionWord + ' to ' + doctor.name +
        ' for visit ' + req.params.visitId + '. ' +
        REQUESTING_DOCTOR_COMMISSION_RULE });
});

/* =========================================================
   v8.9.29 (A3): a result cannot be submitted/validated empty.
   At Awaiting Validation and Validated the server requires at
   least one non-blank analyte value (censored '>30' and neutral
   coded 'Positive' count as values), and — when the panel is
   known — every entered analyte must belong to that panel.
   Draft/Preliminary may still be partial.
   ========================================================= */
function resultValueOf(v) {
  if (v == null) return '';
  const raw = typeof v === 'object' ? v.value : v;
  return raw == null ? '' : String(raw).trim();
}
async function validateResultPayload(item, results) {
  const entries = results && typeof results === 'object' && !Array.isArray(results)
    ? Object.entries(results) : [];
  const filled = entries.filter(([, v]) => resultValueOf(v) !== '');
  if (!filled.length) {
    return { error: 'empty_results',
      message: 'Enter at least one result value before submitting or validating. ' +
        'An empty result cannot be submitted for validation.' };
  }
  // Unknown analytes are rejected only when the panel is known and
  // defines its analytes; free-form/legacy panels stay permissive.
  try {
    const panelRow = await db.prepare(
      'SELECT data_json FROM panels WHERE LOWER(name) = LOWER(?) OR LOWER(code) = LOWER(?) LIMIT 1'
    ).get(String(item || '').trim(), String(item || '').trim());
    if (panelRow) {
      const panel = JSON.parse(panelRow.data_json || '{}');
      const tests = Array.isArray(panel.tests) ? panel.tests : [];
      const known = new Set();
      tests.forEach(t => {
        if (!t) return;
        if (typeof t === 'string') known.add(t.trim().toLowerCase());
        else {
          if (t.name) known.add(String(t.name).trim().toLowerCase());
          if (t.code) known.add(String(t.code).trim().toLowerCase());
        }
      });
      if (known.size) {
        const unknown = filled.map(([k]) => k)
          .filter(k => !known.has(String(k).trim().toLowerCase()));
        if (unknown.length) {
          return { error: 'unknown_analyte', unknown,
            message: 'These results do not belong to ' + item + ': ' +
              unknown.join(', ') + '. Remove them or check the panel setup.' };
        }
      }
    }
  } catch (e) { /* panel lookup failure must not block clinical work */ }
  return null;
}

/* =========================================================
   PUT /api/encounters/:visitId/orders/:orderId
   Persist a result-entry order and its patient/encounter snapshots.
   ========================================================= */
router.put('/:visitId/orders/:orderId', requireRole('admin', 'scientist'), async (req, res) => {
  const order = req.body || {};
  const isValidationDecision = ['Validated', 'Rejected'].includes(
    order.resultStatus || order.status
  );

  // ---- Order lock enforcement (Patch 2.2) ----
  // A scientist who opens the entry modal claims a lock via
  // PUT /:visitId/orders/:orderId/lock. That lock is advisory unless we
  // enforce it here — two scientists editing the same order would
  // silently overwrite each other.
  const LOCK_MS = 10 * 60 * 1000;
  let lockRow = await db.prepare(
    "SELECT value FROM settings WHERE key = ?"
  ).get('lock:order:' + req.params.orderId);
  if (lockRow && !isValidationDecision) {
    let lock = null;
    try { lock = JSON.parse(lockRow.value); } catch (e) {}
    if (lock && lock.lockedBy && lock.lockedBy !== req.user.name) {
      const lockAgeMs = lock.lockedAt ? (Date.now() - new Date(lock.lockedAt).getTime()) : Infinity;
      if (lockAgeMs < LOCK_MS) {
        return res.status(409).json({
          error: 'order_locked',
          message: 'This order is currently being edited by ' + lock.lockedBy +
                   '. Wait for their save, or ask them to close the entry modal.',
          lockedBy: lock.lockedBy,
          lockedAt: lock.lockedAt
        });
      }
    }
  }
  // Claim / refresh the lock for this caller.
  if (!isValidationDecision) {
    try {
      const claimed = {
        lockedBy: req.user.name,
        lockedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + LOCK_MS).toISOString()
      };
      await db.prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).run('lock:order:' + req.params.orderId, JSON.stringify(claimed));
    } catch (e) {
      console.warn('[encounters] could not claim lock:', e.message);
    }
  }

  const row = await db.prepare(
    'SELECT * FROM orders WHERE id = ? AND encounter_id = ?'
  ).get(req.params.orderId, req.params.visitId);
  if (!row) {
    await db.prepare("DELETE FROM settings WHERE key = ?").run('lock:order:' + req.params.orderId).catch(function () {});
    return res.status(404).json({ error: 'order_not_found' });
  }
  if (order.id && order.id !== row.id) {
    await db.prepare("DELETE FROM settings WHERE key = ?").run('lock:order:' + req.params.orderId).catch(function () {});
    return res.status(400).json({ error: 'order_id_mismatch' });
  }

  const patient = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(row.patient_id);
  const encounter = await db.prepare(
    'SELECT data_json FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(req.params.visitId, row.patient_id);
  if (!patient || !encounter) {
    await db.prepare("DELETE FROM settings WHERE key = ?").run('lock:order:' + req.params.orderId).catch(function () {});
    return res.status(404).json({ error: 'patient_or_encounter_not_found' });
  }

  const savedOrder = row.data_json ? JSON.parse(row.data_json) : {};
  // v8.9.36: cancel+refund hold — no result entry or validation while
  // administrator approval is pending, so approval can never race a
  // validation. The hold flag itself is server-owned (stripped below).
  if (['Cancelled', 'deleted', 'Deleted'].includes(row.status) ||
      savedOrder.resultStatus === 'Cancelled') {
    await db.prepare("DELETE FROM settings WHERE key = ?").run('lock:order:' + req.params.orderId).catch(function () {});
    return res.status(409).json({ error: 'order_cancelled',
      message: 'This test was cancelled and cannot receive results. ' +
        'Request a new test if it is needed again.' });
  }
  if (savedOrder.cancelRefundPending) {
    await db.prepare("DELETE FROM settings WHERE key = ?").run('lock:order:' + req.params.orderId).catch(function () {});
    return res.status(409).json({ error: 'cancel_refund_pending',
      message: 'This test has a cancel test + refund request awaiting ' +
        'administrator approval. Do not enter or validate results for it ' +
        'until the request is approved or rejected.' });
  }
  // History/attribution fields are server-owned: a client cannot erase
  // amendment history to make a validated result deletable.
  const clientOrder = Object.assign({}, order);
  ['amendments', 'previousValidation', 'amended', 'auditTrail', 'enteredById',
   'submittedById', 'lastEditedById', 'validatedAt', 'validatedBy',
   'validatedById', 'validatedByTitle', 'validatedByDisplay',
   'amendmentApprovedBy', 'amendmentApprovedAt', 'criticalAcks',
   'deliveredAt', 'deliveredBy', 'deliveryChannel', 'deliveryLog', 'awaitingDelivery',
   'rejection', 'recollectionOf', 'registeredBy', 'registeredById',
   'cancelRefundPending'].forEach(f => delete clientOrder[f]);
  const updated = Object.assign({}, savedOrder, clientOrder, {
    id: row.id,
    encounterId: row.encounter_id,
    patientId: row.patient_id,
    type: row.type,
    item: row.item,
    priority: row.priority,
    requestedByStaffId: row.requested_by_staff_id || (row.data_json ? JSON.parse(row.data_json).requestedByStaffId : null),
    specimenId: row.specimen_id,
    orderedAt: row.ordered_at
  });
  if (row.type === 'Laboratory') {
    const previousStage = getResultStage(Object.assign({}, savedOrder, {
      result_status: row.result_status,
      status: row.status
    }));
    const requestedStage = order.resultStatus ||
      (RESULT_STAGES.has(order.status) ? order.status : null) ||
      (order.status === 'Completed' ? 'Validated' : null);

    // v8.9.29 (A1): only the rejected ORIGINAL is blocked. A
    // recollection order (recollectionOf link; legacy rows may still
    // carry rejection_id from before this fix) is the usable order.
    const isRecollection = Boolean(savedOrder.recollectionOf);
    if (!isRecollection && (row.rejection_id || savedOrder.rejection)) {
      return res.status(409).json({
        error: 'specimen_rejected',
        message: 'This specimen was rejected. Enter results on the recollection specimen instead.'
      });
    }
    if (row.specimen_id) {
      // A recollection specimen awaiting collection has no sample yet:
      // results cannot be entered until it is collected/received.
      const spec = await db.prepare(
        'SELECT received_at FROM specimens WHERE specimen_id = ?'
      ).get(row.specimen_id).catch(() => null);
      if (spec && !spec.received_at) {
        const latest = await db.prepare(
          'SELECT status FROM specimen_events WHERE specimen_id = ? ORDER BY at DESC, id DESC LIMIT 1'
        ).get(row.specimen_id).catch(() => null);
        if (latest && latest.status === 'awaiting-collection') {
          return res.status(409).json({
            error: 'specimen_awaiting_collection',
            message: 'This recollection specimen is still awaiting collection. ' +
              'Collect and register the fresh sample before entering results.'
          });
        }
      }
    }
    if (!row.specimen_id) {
      return res.status(409).json({
        error: 'specimen_required',
        message: 'A specimen must be received before laboratory results can be saved.'
      });
    }
    if (!requestedStage || !RESULT_STAGES.has(requestedStage)) {
      return res.status(400).json({ error: 'invalid_result_status' });
    }
    if (requestedStage === 'Delivered') {
      return res.status(409).json({ error: 'use_delivered_endpoint',
        message: 'A result becomes Delivered when it is printed or sent to the patient.' });
    }
    // Payment gate: results cannot be entered until reception has collected the bill.
    // Only the FIRST entry is gated; once results exist, later saves and the
    // validation step are never blocked by a bill change.
    if (previousStage === 'Awaiting Results' &&
        ['Draft', 'Preliminary', 'Awaiting Validation'].includes(requestedStage)) {
      if (await rejectIfUnpaid(res, req.params.visitId, row.patient_id, 'result')) {
        await db.prepare("DELETE FROM settings WHERE key = ?").run('lock:order:' + req.params.orderId).catch(function () {});
        return;
      }
    }
    if (previousStage === 'Awaiting Validation') {
      if (requestedStage !== 'Validated' && requestedStage !== 'Rejected') {
        return res.status(409).json({
          error: 'result_locked_for_validation',
          message: 'Submitted results cannot be edited. Approve or reject the submitted result.'
        });
      }

      if (requestedStage === 'Validated') {
        // v8.9.29 (A3): never validate an empty/unknown-analyte result,
        // even if it was submitted before this rule existed.
        const payloadProblem = await validateResultPayload(row.item, savedOrder.results);
        if (payloadProblem) return res.status(400).json(payloadProblem);
        const data = row.data_json ? (function () { try { return JSON.parse(row.data_json); } catch (e) { return {}; } })() : {};
        // Four-eyes compares the LAST editor/submitter, not only the
        // original entrant (B editing A's work cannot validate it).
        const editorIds = [data.enteredById, data.submittedById, data.lastEditedById]
          .filter(Boolean).map(String);
        const editorNames = [row.entered_by, data.enteredBy, data.submittedBy, data.lastEditedBy]
          .filter(Boolean);
        const samePerson = editorIds.length
          ? editorIds.includes(String(req.user.id))
          : editorNames.includes(req.user.name);
        // v8.9.39 (Jacob): a Lab-Manager-approved post-72-hour
        // amendment may be revalidated by EITHER the requester or
        // the approver (or any other permitted validator). The
        // requester still cannot self-approve the amendment
        // request itself; that guard lives in lab-amendment-requests.
        // Because approval stamps the requester as submitter, the
        // four-eyes same-person block must not re-block either party
        // for this approved amendment.
        const pendingAmendment = Array.isArray(data.amendments) && data.amendments.length
          ? data.amendments[data.amendments.length - 1] : null;
        const amendmentParty = Boolean(pendingAmendment &&
          pendingAmendment.status === 'in-progress' && pendingAmendment.requestId &&
          [pendingAmendment.amendedById, pendingAmendment.requestedById,
           pendingAmendment.approvedById, data.amendmentApprovedById]
            .filter(Boolean).map(String).includes(String(req.user.id)));
        if (samePerson && !amendmentParty) {
          let fourEyes = true; // v8 default ON, fail closed
          try {
            const fac = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
            if (fac && fac.value) fourEyes = JSON.parse(fac.value).fourEyes !== false;
          } catch (e) { fourEyes = true; }
          if (fourEyes) {
            return res.status(403).json({
              error: 'four_eyes_required',
              message: 'Four-eyes rule is on: a different person must validate results you entered.'
            });
          }
        }
      }
      const event = requestedStage === 'Validated' ? 'Validated' : 'Rejected';
      const rejectionReason = String(order.rejectReason || '').trim();
      if (requestedStage === 'Rejected' && !rejectionReason) {
        return res.status(400).json({ error: 'rejection_reason_required' });
      }
      Object.assign(updated, savedOrder, {
        resultStatus: requestedStage,
        status: requestedStage,
        validatedAt: requestedStage === 'Validated' ? new Date().toISOString() : null,
        validatedBy: requestedStage === 'Validated' ? req.user.name : null
      });
      // v8.9.35: stamp the validator's professional title snapshot
      // (MLS for Lab Scientist / Lab Manager unless cleared/changed).
      if (requestedStage === 'Validated') {
        Object.assign(updated, professionalTitle.validatorSnapshot(req.user));
      } else {
        professionalTitle.clearValidatorSnapshot(updated);
      }
      if (requestedStage === 'Rejected') {
        updated.rejectedSnapshot = {
          results: savedOrder.results || {},
          panelComment: savedOrder.panelComment || '',
          attachments: Array.isArray(savedOrder.attachments) ? savedOrder.attachments : [],
          paramAttachments: savedOrder.paramAttachments || {},
          rejectedAt: new Date().toISOString(),
          rejectedBy: req.user.name,
          rejectReason: rejectionReason
        };
        updated.rejectReason = rejectionReason;
        updated.rejectedAt = updated.rejectedSnapshot.rejectedAt;
        updated.rejectedBy = req.user.name;
      }
      if (requestedStage === 'Validated') {
        updated.awaitingDelivery = true;
        if (Array.isArray(savedOrder.amendments) && savedOrder.amendments.length) {
          updated.amendments = savedOrder.amendments.slice();
          const pending = updated.amendments[updated.amendments.length - 1];
          if (pending && pending.status === 'in-progress') {
            pending.status = 'completed';
            pending.after = {
              results: JSON.parse(JSON.stringify(savedOrder.results || {})),
              panelComment: savedOrder.panelComment || '',
              comment: savedOrder.comment || savedOrder.panelComment || '',
              validatedAt: updated.validatedAt,
              validatedBy: updated.validatedBy,
              validatedById: updated.validatedById || null,
              validatedByTitle: updated.validatedByTitle === undefined ? null : updated.validatedByTitle,
              validatedByDisplay: updated.validatedByDisplay || null,
              performedBy: updated.performedBy || savedOrder.performedBy || savedOrder.submittedBy || null,
              performedById: updated.performedById || savedOrder.performedById || savedOrder.submittedById || null,
              performedByTitle: updated.performedByTitle === undefined ? null : updated.performedByTitle,
              performedByDisplay: updated.performedByDisplay || savedOrder.performedByDisplay || null,
              performedAt: updated.performedAt || savedOrder.performedAt || savedOrder.submittedAt || null
            };
            pending.completedAt = new Date().toISOString();
          }
          updated.amended = true;
        }
      }
      updated.auditTrail = Array.isArray(savedOrder.auditTrail) ? savedOrder.auditTrail.slice() : [];
      updated.auditTrail.push({
        event,
        by: req.user.name,
        at: new Date().toISOString(),
        note: requestedStage === 'Rejected' ? rejectionReason : ''
      });
    } else {
      const allowedTransitions = {
        'Awaiting Results': ['Draft', 'Preliminary'],
        Draft: ['Draft', 'Preliminary'],
        Preliminary: ['Preliminary', 'Awaiting Validation'],
        Rejected: ['Draft', 'Preliminary']
      };
      const amendment = ['Validated', 'Delivered'].includes(previousStage) &&
        requestedStage === 'Preliminary' &&
        require('../utils/custom-roles').hasEffectiveRole(req.user, 'admin', 'scientist');
      if (!(allowedTransitions[previousStage] || []).includes(requestedStage) && !amendment) {
        return res.status(409).json({
          error: 'invalid_result_transition',
          message: 'The result cannot move from ' + previousStage + ' to ' + requestedStage + '.'
        });
      }
      if (requestedStage === 'Awaiting Validation') {
        const payloadProblem = await validateResultPayload(
          row.item, order.results !== undefined ? order.results : savedOrder.results);
        if (payloadProblem) return res.status(400).json(payloadProblem);
      }
      updated.resultStatus = requestedStage;
      updated.status = requestedStage;
      if (!savedOrder.enteredAt) updated.enteredAt = new Date().toISOString();
      if (!savedOrder.enteredBy) updated.enteredBy = req.user.name;
      if (!savedOrder.enteredById) updated.enteredById = req.user.id;
      delete updated.submittedAt;
      delete updated.submittedBy;
      updated.lastEditedById = req.user.id;
      updated.lastEditedBy = req.user.name;
      if (requestedStage === 'Awaiting Validation') {
        updated.submittedAt = new Date().toISOString();
        updated.submittedBy = req.user.name;
        updated.submittedById = req.user.id;
        // v8.9.47: Performed By snapshot (typer/submitter).
        Object.assign(updated, professionalTitle.performerSnapshot(req.user, updated.submittedAt));
      }
      if (requestedStage === 'Preliminary' && ['Validated', 'Delivered'].includes(previousStage)) {
        if (!order.amendmentReason || !String(order.amendmentReason).trim()) {
          return res.status(400).json({ error: 'amendment_reason_required' });
        }
        const validatedAt = row.validated_at ? new Date(row.validated_at).getTime() : NaN;
        const elapsedMs = Date.now() - validatedAt;
        const amendmentWindowMs = 72 * 60 * 60 * 1000;
        // v8.9.32: exactly 72 hours is still inside the window;
        // after that NOBODY (admin included) amends directly — lab
        // staff submit an amendment request and the Lab Manager
        // decides. Invalid/future validation times fail closed.
        if (!Number.isFinite(validatedAt) || elapsedMs < 0) {
          await db.prepare("DELETE FROM settings WHERE key = ?")
            .run('lock:order:' + req.params.orderId);
          return res.status(409).json({
            error: 'validation_timestamp_invalid',
            validatedAt: row.validated_at,
            message: 'This result has no valid validation time, so the 72-hour rule cannot be applied. Ask the Lab Manager or an administrator to investigate — nothing was changed.'
          });
        }
        if (elapsedMs > amendmentWindowMs) {
          await db.prepare("DELETE FROM settings WHERE key = ?")
            .run('lock:order:' + req.params.orderId);
          return res.status(409).json({
            error: 'amendment_window_expired',
            elapsedMinutes: Math.floor(elapsedMs / 60000),
            validatedAt: row.validated_at,
            message: 'This result was validated over 72 hours ago. Submit an amendment request with the reason and proposed change — another Lab Scientist, the Lab Manager or an administrator will approve, reject or respond.'
          });
        }
        // v8.9.18: snapshot the ORIGINAL validated copy server-side so the
        // amended report always shows what was first issued (immutable).
        const originalValidator = professionalTitle.enrichValidatorTitle({
          validatedBy: row.validated_by || savedOrder.validatedBy || null,
          validatedById: savedOrder.validatedById || null,
          validatedByTitle: savedOrder.validatedByTitle === undefined
            ? null : savedOrder.validatedByTitle,
          validatedByDisplay: savedOrder.validatedByDisplay || null
        }, await professionalTitle.loadStaffTitleIndex(db));
        const originalSnapshot = {
          results: JSON.parse(JSON.stringify(savedOrder.results || {})),
          panelComment: savedOrder.panelComment || '',
          comment: savedOrder.comment || savedOrder.panelComment || '',
          validatedAt: row.validated_at || savedOrder.validatedAt || null,
          validatedBy: originalValidator.validatedBy,
          validatedById: originalValidator.validatedById || null,
          validatedByTitle: originalValidator.validatedByTitle,
          validatedByDisplay: originalValidator.validatedByDisplay,
          deliveredAt: savedOrder.deliveredAt || null,
          deliveryChannel: savedOrder.deliveryChannel || null
        };
        updated.previousValidation = originalSnapshot;
        updated.amendments = Array.isArray(savedOrder.amendments) ? savedOrder.amendments.slice() : [];
        updated.amendments.push({
          version: updated.amendments.length + 1,
          status: 'in-progress',
          before: originalSnapshot,
          after: null,
          reason: String(order.amendmentReason).trim(),
          amendedBy: req.user.name,
          amendedById: req.user.id,
          amendedAt: new Date().toISOString(),
          wasDelivered: previousStage === 'Delivered'
        });
        updated.amended = true;
        updated.awaitingDelivery = false;
        delete updated.deliveredAt;
        delete updated.deliveredBy;
        delete updated.deliveryChannel;
        updated.validatedAt = null;
        updated.validatedBy = null;
        professionalTitle.clearValidatorSnapshot(updated);
        professionalTitle.clearPerformerSnapshot(updated);
        delete updated.submittedAt; delete updated.submittedBy; delete updated.submittedById;
      }
      updated.auditTrail = Array.isArray(savedOrder.auditTrail) ? savedOrder.auditTrail.slice() : [];
      const event = ['Validated', 'Delivered'].includes(previousStage)
        ? 'Amendment started'
        : requestedStage === 'Draft'
          ? 'Result saved as Draft'
          : requestedStage === 'Preliminary'
            ? 'Result entered (Preliminary)'
            : 'Submitted for Validation';
      updated.auditTrail.push({
        event,
        by: req.user.name,
        at: new Date().toISOString(),
        note: requestedStage === 'Preliminary' && ['Validated', 'Delivered'].includes(previousStage)
          ? String(order.amendmentReason).trim()
          : ''
      });
    }
  }
  if (updated.resultStatus === 'Validated' || updated.status === 'Validated') {
    const holds = await checkQcForOrder(updated);
    if (holds.length) {
      return res.status(409).json({
        error: 'qc_hold',
        message: 'Validation is on hold: configured QC must pass today for this panel, analyte and instrument.',
        holds
      });
    }
  }
  const previousResultStatus = row.result_status || row.status;
  const patientData = patient.data_json ? JSON.parse(patient.data_json) : {};
  const encounterData = encounter.data_json ? JSON.parse(encounter.data_json) : {};
  await db.exec('BEGIN IMMEDIATE');
  try {
    const cas = await db.prepare(
      'UPDATE orders SET status=?, result_status=?, entered_at=?, entered_by=?, ' +
      'validated_at=?, validated_by=?, requested_by_staff_id=?, data_json=? ' +
      "WHERE id=? AND COALESCE(result_status,'') = COALESCE(?,'') AND COALESCE(status,'') = COALESCE(?,'')"
    ).run(
      updated.status ?? row.status, updated.resultStatus ?? row.result_status,
      updated.enteredAt !== undefined ? updated.enteredAt : row.entered_at,
      updated.enteredBy !== undefined ? updated.enteredBy : row.entered_by,
      updated.validatedAt !== undefined ? updated.validatedAt : row.validated_at,
      updated.validatedBy !== undefined ? updated.validatedBy : row.validated_by,
      updated.requestedByStaffId || row.requested_by_staff_id || null,
      JSON.stringify(updated), row.id, row.result_status, row.status
    );
    if (!cas.changes) {
      throw Object.assign(new Error('order_changed_concurrently'), { status: 409 });
    }
    function syncOrderSnapshot(data) {
      let matched = false;
      (data.encounters || []).forEach(function (enc) {
        if (enc.visitId !== req.params.visitId) return;
        (enc.orders || []).forEach(function (item, index) {
          if (item.id === row.id || (!item.id && item.item === row.item &&
              (item.specimenId || null) === (row.specimen_id || null))) {
            enc.orders[index] = updated;
            matched = true;
          }
        });
      });
      if (Array.isArray(data.orders)) {
        data.orders.forEach(function (item, index) {
          if (item.id === row.id) {
            data.orders[index] = updated;
            matched = true;
          }
        });
      }
      return matched;
    }
    let encounterOrderMatched = false;
    (encounterData.orders || []).forEach(function (item, index) {
      if (item.id === row.id || (!item.id && item.item === row.item &&
          (item.specimenId || null) === (row.specimen_id || null))) {
        encounterData.orders[index] = updated;
        encounterOrderMatched = true;
      }
    });
    if (!encounterOrderMatched) {
      encounterData.orders = (await db.prepare(
        'SELECT * FROM orders WHERE encounter_id = ? ORDER BY ordered_at ASC'
      ).all(req.params.visitId)).map(rowToOrder);
    }
    syncOrderSnapshot(encounterData);
    const patientEncounter = (patientData.encounters || []).find(function (enc) {
      return enc.visitId === req.params.visitId;
    });
    if (patientEncounter) {
      patientEncounter.orders = patientEncounter.orders || [];
      let patientOrderMatched = false;
      patientEncounter.orders.forEach(function (item, index) {
        if (item.id === row.id || (!item.id && item.item === row.item &&
            (item.specimenId || null) === (row.specimen_id || null))) {
          patientEncounter.orders[index] = updated;
          patientOrderMatched = true;
        }
      });
      if (!patientOrderMatched) patientEncounter.orders.push(updated);
    }
    await db.prepare('UPDATE encounters SET data_json=? WHERE visit_id=?').run(
      JSON.stringify(encounterData), req.params.visitId
    );
    await db.prepare('UPDATE patients SET data_json=?, updated_at=? WHERE id=?').run(
      JSON.stringify(patientData), new Date().toISOString(), row.patient_id
    );
    // Lab completion: when every order/study on the visit is final the
    // encounter closes (Completed) instead of staying Waiting/Pending;
    // an amendment reopening a result moves it back to In Progress.
    await syncEncounterStatus(req.params.visitId, new Date().toISOString());
    if (updated.type === 'Laboratory') {
      try {
        const { createCriticalAlert } = require('../utils/critical-alerts');
        await createCriticalAlert(req, {
          id: row.id,
          encounterId: row.encounter_id,
          patientId: row.patient_id,
          specimenId: row.specimen_id,
          item: row.item,
          requestedByStaffId: updated.requestedByStaffId || row.requested_by_staff_id || null,
          resultStatus: updated.resultStatus,
          status: updated.status,
          results: updated.results || {}
        });
      } catch (err) {
        console.error('[encounters] critical-alert creation failed:', err);
      }
    }
    await db.exec('COMMIT');
  } catch (e) {
    await db.exec('ROLLBACK');
    if (e.status === 409) return res.status(409).json({ error: e.message });
    console.error('[encounters] order update failed:', e);
    return res.status(500).json({ error: 'order_update_failed' });
  }

  if (updated.type === 'Laboratory') {
    const auditEvent = previousResultStatus === 'Validated' && updated.resultStatus === 'Preliminary'
      ? 'lab.result.amendment.started'
      : updated.resultStatus === 'Validated'
      ? 'lab.result.validated'
      : updated.resultStatus === 'Rejected'
        ? 'lab.result.rejected'
        : updated.resultStatus === 'Awaiting Validation'
          ? 'lab.result.submitted'
          : updated.resultStatus === 'Preliminary'
            ? 'lab.result.preliminary'
            : 'lab.result.draft';
    // v8.9.3: the moment a result is validated, reception (result
    // ready to give out) and the requesting doctor are notified with
    // a deep link to the exact result. Deduped per order + validatedAt,
    // so an amended-then-revalidated result pings again but a retry
    // never does. Best effort — never blocks the save.
    if (updated.resultStatus === 'Validated' && previousResultStatus !== 'Validated') {
      const validatedAt = updated.validatedAt || new Date().toISOString();
      const note = {
        kind: 'result-ready', type: 'success', icon: '✅',
        title: 'Result ready: ' + row.item,
        body: 'Validated for ' + (patientData.fullName || 'patient ' + row.patient_id) +
          ' (visit ' + row.encounter_id + ').',
        link: buildLink('results-ready.html', {
          patientId: row.patient_id, visitId: row.encounter_id, orderId: row.id
        }),
        dedupeKey: 'lab:validated:' + row.id + ':' + validatedAt,
        entity: 'order', entityId: row.id,
        patientId: row.patient_id, patientName: patientData.fullName || '',
        visitId: row.encounter_id,
        meta: {
          event: 'lab.validated', orderId: row.id, visitId: row.encounter_id,
          patientId: row.patient_id, item: row.item, validatedAt,
          validatedBy: updated.validatedBy || null,
          validatedByDisplay: updated.validatedByDisplay || null
        }
      };
      await notifyRoles(req, ['receptionist'], note);
      const reqId = row.requested_by_staff_id || updated.requestedByStaffId;
      if (reqId) await notifyStaff(req, [reqId], note);
    }
    // v8.9.9: submitted for validation -> other scientists/admin notified
    if (updated.resultStatus === 'Awaiting Validation' && previousResultStatus !== 'Awaiting Validation') {
      await notifyRoles(req, ['scientist', 'admin'], {
        kind: 'awaiting-validation', type: 'info', icon: '🔎',
        title: 'Awaiting validation: ' + row.item,
        body: 'Submitted for ' + (patientData.fullName || 'patient ' + row.patient_id) +
          ' (visit ' + row.encounter_id + ').',
        link: buildLink('result-entry.html', {
          patientId: row.patient_id, visitId: row.encounter_id, orderId: row.id
        }),
        dedupeKey: 'lab:awaiting-validation:' + row.id + ':' + (updated.enteredAt || updated.updatedAt || ''),
        entity: 'order', entityId: row.id,
        patientId: row.patient_id, patientName: patientData.fullName || '',
        visitId: row.encounter_id,
        meta: { event: 'lab.awaiting_validation', orderId: row.id }
      });
    }
    await writeAudit(req, auditEvent, {
      entity: 'order',
      entityId: row.id,
      patientId: row.patient_id,
      visitId: row.encounter_id,
      specimenId: row.specimen_id,
      panel: row.item,
      before: { status: previousResultStatus },
      after: {
        status: updated.resultStatus,
        enteredBy: updated.enteredBy,
        submittedBy: updated.submittedBy,
        validatedBy: updated.validatedBy,
        validatedByDisplay: updated.validatedByDisplay || null,
        rejectedBy: updated.rejectedBy,
        rejectReason: updated.rejectReason
      }
    });
  }

  if (updated.type === 'Laboratory') await require('../utils/specimen-sync').syncSpecimenFromResults(req, row.specimen_id);

  // Release the lock after a successful save (Patch 2.2).
  try {
    await db.prepare("DELETE FROM settings WHERE key = ?").run('lock:order:' + req.params.orderId);
  } catch (e) { /* non-fatal */ }

  res.json(professionalTitle.enrichValidatorTitle(
    rowToOrder(await db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id)),
    await professionalTitle.loadStaffTitleIndex(db)));
});

/* =========================================================
   GET /api/encounters/patient/:patientId
   All encounters for one patient (newest first).
   ========================================================= */

/* =========================================================
   POST /api/encounters/:visitId/orders/:orderId/delivered
   v8.9.18: a validated result becomes Delivered when printed or
   sent to the patient (or marked delivered by hand). Reprint/resend
   keeps Delivered and appends to the delivery log.
   ========================================================= */
router.post('/:visitId/orders/:orderId/delivered',
  requireRole('admin', 'receptionist', 'scientist'), async (req, res) => {
  const channel = String((req.body || {}).channel || 'print').trim().slice(0, 40) || 'print';
  const row = await db.prepare(
    "SELECT * FROM orders WHERE id = ? AND encounter_id = ? AND type = 'Laboratory'"
  ).get(req.params.orderId, req.params.visitId);
  if (!row) return res.status(404).json({ error: 'order_not_found' });
  const stage = getResultStage({ resultStatus: row.result_status, status: row.status });
  if (!['Validated', 'Delivered'].includes(stage)) {
    return res.status(409).json({ error: 'not_validated',
      message: 'Only a validated result can be marked delivered.' });
  }
  const data = row.data_json ? JSON.parse(row.data_json) : {};
  const at = new Date().toISOString();
  data.resultStatus = 'Delivered';
  data.status = 'Delivered';
  data.deliveredAt = at;
  data.deliveredBy = req.user.name;
  data.deliveryChannel = channel;
  data.awaitingDelivery = false;
  data.deliveryLog = Array.isArray(data.deliveryLog) ? data.deliveryLog : [];
  data.deliveryLog.push({ at, by: req.user.name, byId: req.user.id, channel });
  data.auditTrail = Array.isArray(data.auditTrail) ? data.auditTrail : [];
  data.auditTrail.push({ event: 'Delivered to patient (' + channel + ')', by: req.user.name, at, note: '' });
  await db.prepare(
    "UPDATE orders SET status = 'Delivered', result_status = 'Delivered', data_json = ? WHERE id = ?"
  ).run(JSON.stringify(data), row.id);
  // Sync both snapshots so every list agrees.
  for (const [table, keyCol, keyVal] of [['encounters', 'visit_id', req.params.visitId], ['patients', 'id', row.patient_id]]) {
    const snapRow = await db.prepare('SELECT data_json FROM ' + table + ' WHERE ' + keyCol + ' = ?').get(keyVal);
    if (!snapRow || !snapRow.data_json) continue;
    const snap = JSON.parse(snapRow.data_json);
    let touched = false;
    const patch = (orders) => (orders || []).forEach(o => {
      if (o && o.id === row.id) {
        o.status = 'Delivered'; o.resultStatus = 'Delivered';
        o.deliveredAt = at; o.deliveredBy = req.user.name;
        o.deliveryChannel = channel; o.deliveryLog = data.deliveryLog;
        o.awaitingDelivery = false; touched = true;
      }
    });
    patch(snap.orders);
    (snap.encounters || []).forEach(enc => patch(enc.orders));
    if (touched) {
      await db.prepare('UPDATE ' + table + ' SET data_json = ? WHERE ' + keyCol + ' = ?')
        .run(JSON.stringify(snap), keyVal);
    }
  }
  await writeAudit(req, 'result.delivered', {
    entity: 'order', entityId: row.id, patientId: row.patient_id,
    visitId: req.params.visitId, panel: row.item,
    after: { deliveredAt: at, deliveredBy: req.user.name, channel }
  });
  res.json(professionalTitle.enrichValidatorTitle(
    rowToOrder(await db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id)),
    await professionalTitle.loadStaffTitleIndex(db)));
});

// Lab-staff critical acknowledgement, persisted server-side per analyte+value.
// The order-save path strips client-sent criticalAcks (anti-forgery), so this
// endpoint is the only way an ack is recorded; it suppresses the popup only
// for the exact value acknowledged. A changed value re-alerts.
router.post('/:visitId/orders/:orderId/critical-ack', requireRole('admin', 'scientist'), async (req, res) => {
  const param = String((req.body || {}).param || '').trim().slice(0, 200);
  const value = String((req.body || {}).value == null ? '' : (req.body || {}).value).trim().slice(0, 100);
  if (!param || !value) return res.status(400).json({ error: 'param_and_value_required' });
  const row = await db.prepare(
    "SELECT * FROM orders WHERE id = ? AND encounter_id = ? AND type = 'Laboratory'"
  ).get(req.params.orderId, req.params.visitId);
  if (!row) return res.status(404).json({ error: 'order_not_found' });
  const data = row.data_json ? JSON.parse(row.data_json) : {};
  // v8.9.29 (A8): an acknowledgement can only be recorded for the
  // CURRENT saved value, and only while that value is actually
  // critical (LL/HH flag or manual critical). Pre-acknowledging a
  // future value would silence its popup before it ever appears.
  const { criticalValuesEqual: ackValuesEqual } = require('../utils/critical-alerts');
  const current = data.results && typeof data.results === 'object'
    ? data.results[param] : null;
  const currentValue = current == null ? ''
    : String(typeof current === 'object' ? (current.value ?? '') : current).trim();
  const currentFlag = current && typeof current === 'object'
    ? String(current.flag || '').toUpperCase() : '';
  const isCriticalNow = currentValue !== '' &&
    (currentFlag === 'LL' || currentFlag === 'HH' ||
     (current && typeof current === 'object' && current.manualCritical));
  if (!isCriticalNow || !ackValuesEqual(currentValue, value)) {
    return res.status(409).json({
      error: 'critical_value_not_current',
      message: 'Only the current critical value on this result can be acknowledged. ' +
        'Save the result first, then acknowledge the value shown.'
    });
  }
  const at = new Date().toISOString();
  data.criticalAcks = Object.assign({}, data.criticalAcks || {}, {
    [param]: { value, by: req.user.name, byId: req.user.id, at, action: 'seen_by_lab_staff' }
  });
  await db.prepare('UPDATE orders SET data_json = ? WHERE id = ?').run(JSON.stringify(data), row.id);
  const enc = await db.prepare('SELECT data_json FROM encounters WHERE visit_id = ?').get(req.params.visitId);
  if (enc && enc.data_json) {
    const encData = JSON.parse(enc.data_json);
    let touched = false;
    (encData.orders || []).forEach(o => {
      if (o && o.id === row.id) { o.criticalAcks = data.criticalAcks; touched = true; }
    });
    if (touched) {
      await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
        .run(JSON.stringify(encData), req.params.visitId);
    }
  }
  // v8.9.21: the same acknowledgement closes the follow-up queue row, so
  // banner/dashboard/follow-up counts drop immediately (was: popup acked,
  // queue still counted 1 unacknowledged).
  let alertsAcknowledged = 0;
  try {
    const { criticalValuesEqual } = require('../utils/critical-alerts');
    const open = await db.prepare(
      "SELECT id, result_value FROM critical_alerts WHERE order_id=? AND test=? AND is_active=1 AND status NOT IN ('acknowledged','prompted')"
    ).all(row.id, param);
    for (const a of open) {
      if (!criticalValuesEqual(a.result_value, value)) continue;
      const r = await db.prepare(`UPDATE critical_alerts SET status='acknowledged',
        acknowledged_at=?, acknowledged_by=?, acknowledgement_note=?,
        next_escalation_at=NULL WHERE id=?`)
        .run(at, req.user.name, 'Acknowledged in Result Entry (seen by lab staff)', a.id);
      alertsAcknowledged += r.changes || 0;
    }
  } catch (e) { console.error('[encounters] critical queue ack failed:', e.message); }
  await writeAudit(req, 'critical.acked', {
    entity: 'order', entityId: row.id, patientId: row.patient_id,
    visitId: req.params.visitId, panel: row.item, test: param,
    after: { value, acknowledgedAt: at, acknowledgedBy: req.user.name, alertsAcknowledged },
    note: 'Seen by laboratory staff: ' + param + ' = ' + value + '. Critical follow-up marked acknowledged.'
  });
  res.json({ ok: true, criticalAcks: data.criticalAcks, alertsAcknowledged });
});

router.get('/patient/:patientId', customClinicalReadGate, async (req, res) => {
  const rows = await db.prepare(
    'SELECT * FROM encounters WHERE patient_id = ? ORDER BY created_at DESC, visit_id DESC LIMIT 500'
  ).all(req.params.patientId);

  const orderStmt = db.prepare(
    'SELECT * FROM orders WHERE encounter_id = ? ORDER BY ordered_at ASC'
  );

  const titleIndex = await professionalTitle.loadStaffTitleIndex(db);
  const out = await Promise.all(rows.map(async function (e) {
    const enc = rowToEncounter(e);
    const orderRows = await orderStmt.all(e.visit_id);
    enc.orders = professionalTitle.enrichOrdersValidatorTitles(
      orderRows.map(rowToOrder), titleIndex);
    return enc;
  }));

  res.json(out);
});

/* =========================================================
   GET /api/encounters/diagnostic-imaging
   v8.9.31 (Jacob: unpaid diagnostic requests must still show):
   status-only imaging rows for the Diagnostic Requests page —
   pending X-ray/scan requests nobody has started, walk-in imaging
   visits, and studies already created — for EVERY role that can
   open that page. The old page read /imaging/studies/all +
   /imaging/pending, which 403 for the lab scientist, hide the
   other modality from radiographer/sonographer, hide studies
   performed by someone else, and 403 for ticked-sidebar users
   whose list lacks an imaging page — so unpaid (and paid) imaging
   requests silently vanished depending on who was looking.
   This summary carries no images, no report text and no amounts:
   patient, visit, exam, modality, status, requesting doctor and
   paymentState (paid/partial/unpaid) only. Work-start payment
   gates are unchanged; this only makes the request visible.
   ========================================================= */
router.get('/diagnostic-imaging', customClinicalReadGate, async (req, res) => {
  const from = req.query.from ? String(req.query.from) : '';
  const limit = Math.max(1, Math.min(Math.floor(Number(req.query.limit)) || 500, 2000));
  const inferModality = (name, fallback) => {
    const n = String(name || '').toLowerCase();
    if (/ultrasound|sonograph|doppler|echo|obstetric|pelvic|transvaginal/.test(n)) return 'US';
    if (/\bct\b|ct scan|computed tomography/.test(n)) return 'CT';
    if (/mri|magnetic resonance/.test(n)) return 'MRI';
    if (/mammogram|mammograph/.test(n)) return 'MG';
    return fallback || 'XR';
  };
  const rows = [];

  // Studies already created (any performer, any modality).
  const studyArgs = [];
  let studyWhere = '';
  if (from) { studyWhere = 'WHERE s.created_at >= ?'; studyArgs.push(from); }
  const studies = await db.prepare(
    `SELECT s.id, s.order_id, s.visit_id, s.patient_id, s.modality,
            s.study_description, s.status, s.priority, s.created_at,
            s.accession_number, p.full_name AS patient_name,
            (SELECT COUNT(*) FROM imaging_files f
              WHERE f.study_id = s.id AND f.category = 'image') +
            (SELECT COUNT(*) FROM dicom_instances d
              WHERE d.study_id = s.id) AS image_count,
            e.consultant, e.data_json AS encounter_data
     FROM imaging_studies s
     LEFT JOIN patients p ON p.id = s.patient_id
     LEFT JOIN encounters e ON e.visit_id = s.visit_id
     ${studyWhere}
     ORDER BY s.created_at DESC, s.id DESC LIMIT ${limit}`
  ).all(...studyArgs).catch(() => []);
  const studyOrderIds = new Set();
  for (const s of studies) {
    if (s.order_id) studyOrderIds.add(s.order_id);
    rows.push({
      id: s.id, orderId: s.order_id || null, pending: false,
      visitId: s.visit_id, patientId: s.patient_id,
      patientName: s.patient_name || '',
      modality: String(s.modality || '').toUpperCase() || 'XR',
      item: s.study_description || 'Imaging study',
      status: s.status || 'Requested', priority: s.priority || 'Routine',
      orderedAt: s.created_at, accessionNumber: s.accession_number || null,
      imageCount: Number(s.image_count || 0),
      requestingDoctor: requestingDoctorName({
        consultant: s.consultant, data_json: s.encounter_data }) || ''
    });
  }

  // Pending imaging orders nobody has started (always shown, paid or
  // not — payment only blocks starting the work, never visibility).
  const pending = await db.prepare(
    `SELECT o.id AS order_id, o.encounter_id AS visit_id, o.patient_id,
            o.type, o.item, o.priority, o.ordered_at,
            e.service AS encounter_service, e.created_at AS encounter_created,
            e.consultant, e.data_json AS encounter_data,
            p.full_name AS patient_name
     FROM orders o
     JOIN encounters e ON e.visit_id = o.encounter_id
     JOIN patients p ON p.id = o.patient_id
     WHERE o.type IN ('Radiology', 'Imaging', 'Sonography')
       AND o.status = 'Pending'
       AND e.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM imaging_studies s WHERE s.order_id = o.id)
     ORDER BY COALESCE(o.ordered_at, e.created_at) DESC, o.id DESC
     LIMIT 1000`
  ).all().catch(() => []);
  for (const o of pending) {
    if (studyOrderIds.has(o.order_id)) continue;
    const fallback = o.type === 'Sonography' ||
      o.encounter_service === 'Sonographer' ? 'US' : 'XR';
    rows.push({
      id: null, orderId: o.order_id, pendingId: o.order_id, pending: true,
      visitId: o.visit_id, patientId: o.patient_id,
      patientName: o.patient_name || '',
      modality: inferModality(o.item, fallback),
      item: o.item || 'Imaging study',
      status: 'Requested', priority: o.priority || 'Routine',
      orderedAt: o.ordered_at || o.encounter_created,
      accessionNumber: null,
      requestingDoctor: requestingDoctorName({
        consultant: o.consultant, data_json: o.encounter_data }) || ''
    });
  }

  // Walk-in imaging visits with no order and no study yet.
  const walkins = await db.prepare(
    `SELECT e.visit_id, e.patient_id, e.service, e.chief_complaint,
            e.priority, e.created_at, e.consultant,
            e.data_json AS encounter_data, p.full_name AS patient_name
     FROM encounters e
     JOIN patients p ON p.id = e.patient_id
     WHERE e.service IN ('Radiology', 'Imaging', 'Radiographer', 'Sonographer')
       AND e.status IN ('Waiting', 'In Progress')
       AND e.deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM imaging_studies s
         WHERE s.patient_id = e.patient_id AND s.visit_id = e.visit_id)
       AND NOT EXISTS (
         SELECT 1 FROM orders o
         WHERE o.encounter_id = e.visit_id
           AND o.type IN ('Radiology', 'Imaging', 'Sonography'))
     ORDER BY e.created_at DESC, e.visit_id DESC
     LIMIT 1000`
  ).all().catch(() => []);
  for (const w of walkins) {
    let snap = {};
    try { snap = JSON.parse(w.encounter_data || '{}'); } catch (e) { snap = {}; }
    const item = snap.imagingExam || w.chief_complaint || w.service || 'Imaging study';
    const fallback = w.service === 'Sonographer' ? 'US' : 'XR';
    rows.push({
      id: null, orderId: null,
      pendingId: 'visit:' + w.visit_id + ':' + String(item),
      pending: true,
      visitId: w.visit_id, patientId: w.patient_id,
      patientName: w.patient_name || '',
      modality: String(snap.imagingModality || '').toUpperCase() ||
        inferModality(item, fallback),
      item, status: 'Requested', priority: w.priority || 'Routine',
      orderedAt: w.created_at, accessionNumber: null,
      requestingDoctor: requestingDoctorName({
        consultant: w.consultant, data_json: w.encounter_data }) || ''
    });
  }

  // Payment state per visit (status only — never amounts here).
  const payCache = {};
  for (const row of rows) {
    if (!row.visitId) { row.paymentState = null; row.paymentOk = null; continue; }
    if (!payCache[row.visitId]) {
      payCache[row.visitId] = await getVisitPayment(row.visitId, row.patientId)
        .catch(() => null);
    }
    const pay = payCache[row.visitId];
    row.paymentState = pay ? (pay.paymentState || null) : null;
    row.paymentOk = pay ? pay.ok : null;
    row.paymentReason = pay ? pay.reason : '';
  }
  rows.sort((a, b) => String(b.orderedAt || '').localeCompare(String(a.orderedAt || '')));
  res.json(rows.slice(0, limit + 1000));
});

/* =========================================================
   GET /api/encounters/:visitId
   One encounter with all its orders.
   ========================================================= */
router.get('/:visitId', customClinicalReadGate, async (req, res) => {
  const row = await db.prepare('SELECT * FROM encounters WHERE visit_id = ?').get(req.params.visitId);
  if (!row) return res.status(404).json({ error: 'not_found' });
  const enc = rowToEncounter(row);
  const orderRows = await db.prepare(
    'SELECT * FROM orders WHERE encounter_id = ? ORDER BY ordered_at ASC'
  ).all(req.params.visitId);
  enc.orders = professionalTitle.enrichOrdersValidatorTitles(
    orderRows.map(rowToOrder),
    await professionalTitle.loadStaffTitleIndex(db));
  res.json(enc);
});

/* =========================================================
   GET /api/encounters
   ========================================================= */
router.get('/', customClinicalReadGate, async (req, res) => {
  const type         = req.query.type;
  const resultStatus = req.query.resultStatus;
  const status       = req.query.status;
  const from         = req.query.from;
  const to           = req.query.to;
  const limit        = Math.min(Number(req.query.limit) || 500, 2000);

  const where = [];
  const args = [];

  if (type)         { where.push('o.type = ?');          args.push(type); }
  if (resultStatus) { where.push('o.result_status = ?'); args.push(resultStatus); }
  if (status)       { where.push('o.status = ?');        args.push(status); }
  if (from)         { where.push("COALESCE(o.ordered_at, e.created_at) >= ?"); args.push(from); }
  if (to)           { where.push("COALESCE(o.ordered_at, e.created_at) <= ?"); args.push(to); }

  const sql =
    'SELECT o.*, e.visit_id AS enc_visit_id, e.patient_id AS enc_patient_id, ' +
    '       e.date AS enc_date, e.service AS enc_service, e.consultant AS enc_consultant, ' +
    '       e.data_json AS enc_data ' +
    'FROM orders o ' +
    // LEFT JOIN: a legacy/migrated order whose encounter row is
    // missing must still be listed (its validated result printable),
    // not silently hidden by an inner join.
    'LEFT JOIN encounters e ON e.visit_id = o.encounter_id ' +
    (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') +
    'ORDER BY COALESCE(o.ordered_at, e.created_at) DESC, o.id DESC LIMIT ?';
  args.push(limit);

  const rows = await db.prepare(sql).all(...args);

  const patientStmt = db.prepare('SELECT full_name FROM patients WHERE id = ?');

  const out = await Promise.all(rows.map(async function (r) {
    const o = rowToOrder(r);
    const p = await patientStmt.get(r.patient_id);
    const requestingDoctor = requestingDoctorName({
      consultant: r.enc_consultant, data_json: r.enc_data
    });
    let encSnap = {};
    try { encSnap = JSON.parse(r.enc_data || '{}'); } catch (e) { encSnap = {}; }
    return Object.assign(o, {
      referringDoctorId: encSnap.referringDoctorId || null,
      referringDoctorName: encSnap.referringDoctorName || null,
      patientName: p ? p.full_name : '',
      encounterDate: r.enc_date,
      service: r.enc_service,
      // consultant kept for back-compat; both are the requesting doctor.
      consultant: requestingDoctor,
      requestingDoctor
    });
  }));

  professionalTitle.enrichOrdersValidatorTitles(
    out, await professionalTitle.loadStaffTitleIndex(db));
  res.json(out);
});

/* ============ ORDER LOCKS (unchanged) ============ */
router.get('/:visitId/orders/:orderId/lock', requireAuth, async (req, res) => {
  const row = await db.prepare(
    "SELECT value FROM settings WHERE key = ?"
  ).get('lock:order:' + req.params.orderId);
  if (!row) return res.json(null);
  try { res.json(JSON.parse(row.value)); } catch (e) { res.json(null); }
});

router.put('/:visitId/orders/:orderId/lock', requireAuth, requireRole('admin', 'scientist'), async (req, res) => {
  const lock = {
    lockedBy: req.user.name,
    lockedById: req.user.id,
    lockedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
  };
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) " +
    "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run('lock:order:' + req.params.orderId, JSON.stringify(lock));
  res.json(lock);
});

router.delete('/:visitId/orders/:orderId/lock', requireAuth, requireRole('admin', 'scientist'), async (req, res) => {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?')
    .get('lock:order:' + req.params.orderId);
  if (row) {
    let lock = null;
    try { lock = JSON.parse(row.value); } catch (e) {}
    const owner = lock && (lock.lockedById === req.user.id || lock.lockedBy === req.user.name);
    if (!owner && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'lock_owned_by_another_user' });
    }
  }
  await db.prepare("DELETE FROM settings WHERE key = ?").run('lock:order:' + req.params.orderId);
  res.json({ ok: true });
});
/* =========================================================
   GET /admin/past-amendment-window
   ---------------------------------------------------------
   Lists validated orders whose 72-hour amendment window
   has expired.
   ========================================================= */
router.get('/admin/past-amendment-window', requireRole('admin'), async (_req, res) => {
  try {
    const rows = await db.prepare(`
      SELECT o.id, o.patient_id, o.encounter_id, o.item, o.specimen_id,
             o.validated_at, o.validated_by, o.status, o.result_status, o.data_json,
             o.type, p.full_name AS patient_name
      FROM orders o
      JOIN patients p ON p.id = o.patient_id
      WHERE (o.result_status = 'Validated' OR o.status = 'Validated' OR o.status = 'Completed')
        AND o.validated_at IS NOT NULL
        AND o.status != 'deleted'
        AND o.result_status IS NOT 'deleted'
      ORDER BY o.validated_at ASC
      LIMIT 500
    `).all();

    const now = Date.now();
    const cutoff = 72 * 60 * 60 * 1000;
    const past = rows
      .map(r => {
        const elapsedMs = now - new Date(r.validated_at).getTime();
        const minutesAgo = Math.floor(elapsedMs / 60000);
        return { ...r, minutesAgo, elapsedMs };
      })
      .filter(r => r.elapsedMs > cutoff);

    const titleIndex = await professionalTitle.loadStaffTitleIndex(db);
    res.json(past.map(r => {
      let data = {};
      try { data = JSON.parse(r.data_json || '{}'); } catch (e) { data = {}; }
      const validator = professionalTitle.enrichValidatorTitle({
        validatedBy: r.validated_by,
        validatedById: data.validatedById || null,
        validatedByTitle: data.validatedByTitle === undefined ? null : data.validatedByTitle,
        validatedByDisplay: data.validatedByDisplay || null
      }, titleIndex);
      return {
        id: r.id,
        patientId: r.patient_id,
        patientName: r.patient_name,
        visitId: r.encounter_id,
        item: r.item,
        type: r.type,
        specimenId: r.specimen_id,
        validatedAt: r.validated_at,
        validatedBy: r.validated_by,
        validatedByTitle: validator.validatedByTitle,
        validatedByDisplay: validator.validatedByDisplay,
        minutesAgo: r.minutesAgo
      };
    }));
  } catch (error) {
    console.error('[encounters] past-amendment-window failed:', error);
    res.status(500).json({ error: 'load_failed' });
  }
});
module.exports = router;