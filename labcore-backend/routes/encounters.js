// routes/encounters.js
// Read-only endpoints for encounters and orders.
// Writes happen via POST /api/patients (which rebuilds encounters + orders).
const express = require('express');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { checkQcForOrder } = require('../utils/qc-gate');
const { writeAudit } = require('../utils/audit');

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
    patientId: row.patient_id,
    date: row.date,
    service: row.service,
    department: row.department,
    consultant: row.consultant,
    chiefComplaint: row.chief_complaint,
    priority: row.priority,
    status: row.status,
    locationType: row.location_type,
    triageLevel: row.triage_level,
    triageNote: row.triage_note,
    createdAt: row.created_at,
    closedAt: row.closed_at,
    orders: base.orders || []
  });
}

function rowToOrder(row) {
  if (!row) return null;
  const base = row.data_json ? JSON.parse(row.data_json) : {};
  return Object.assign({}, base, {
    id: row.id,
    encounterId: row.encounter_id,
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
    results: base.results || {}
  });
}

const RESULT_STAGES = new Set([
  'Draft',
  'Preliminary',
  'Awaiting Validation',
  'Validated',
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
        typeof order.specimenId !== 'string' || !order.specimenId.trim() ||
        typeof order.specimenReceivedDate !== 'string' ||
        typeof order.specimenReceivedTime !== 'string' ||
        typeof order.container !== 'string' || !order.container.trim())) {
    return res.status(400).json({ error: 'invalid_specimen_registration' });
  }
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
    if (!['pending', 'awaiting specimen', 'awaiting sample', 'sample pending']
      .includes(String(row.status || '').trim().toLowerCase())) {
      return res.status(409).json({ error: 'specimen_already_registered', orderId });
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
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK');
    console.error('[encounters] specimen registration failed:', error);
    return res.status(500).json({ error: 'specimen_registration_failed' });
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
  res.json({ ok: true, count: updatedOrders.length });
});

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
  const updated = Object.assign({}, savedOrder, order, {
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

    if (!row.specimen_id) {
      return res.status(409).json({
        error: 'specimen_required',
        message: 'A specimen must be received before laboratory results can be saved.'
      });
    }
    if (!requestedStage || !RESULT_STAGES.has(requestedStage)) {
      return res.status(400).json({ error: 'invalid_result_status' });
    }
    if (previousStage === 'Awaiting Validation') {
      if (requestedStage !== 'Validated' && requestedStage !== 'Rejected') {
        return res.status(409).json({
          error: 'result_locked_for_validation',
          message: 'Submitted results cannot be edited. Approve or reject the submitted result.'
        });
      }

      if (requestedStage === 'Validated' && row.entered_by && row.entered_by === req.user.name) {
        let fourEyes = false;
        try {
          const fac = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
          fourEyes = !!(fac && fac.value && JSON.parse(fac.value).fourEyes);
        } catch (e) { fourEyes = false; }
        if (fourEyes) {
          return res.status(403).json({
            error: 'four_eyes_required',
            message: 'Four-eyes rule is on: a different person must validate results you entered.'
          });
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
      const amendment = previousStage === 'Validated' &&
        requestedStage === 'Preliminary' &&
        ['admin', 'scientist'].includes(req.user.role);
      if (!(allowedTransitions[previousStage] || []).includes(requestedStage) && !amendment) {
        return res.status(409).json({
          error: 'invalid_result_transition',
          message: 'The result cannot move from ' + previousStage + ' to ' + requestedStage + '.'
        });
      }
      updated.resultStatus = requestedStage;
      updated.status = requestedStage;
      if (!savedOrder.enteredAt) updated.enteredAt = new Date().toISOString();
      if (!savedOrder.enteredBy) updated.enteredBy = req.user.name;
      delete updated.submittedAt;
      delete updated.submittedBy;
      if (requestedStage === 'Awaiting Validation') {
        updated.submittedAt = new Date().toISOString();
        updated.submittedBy = req.user.name;
      }
      if (requestedStage === 'Preliminary' && previousStage === 'Validated') {
        if (!order.amendmentReason || !String(order.amendmentReason).trim()) {
          return res.status(400).json({ error: 'amendment_reason_required' });
        }
        const validatedAt = row.validated_at ? new Date(row.validated_at).getTime() : NaN;
        const elapsedMs = Date.now() - validatedAt;
        const amendmentWindowMs = 10 * 60 * 1000;
        if (!Number.isFinite(validatedAt) || elapsedMs < 0 ||
            (elapsedMs > amendmentWindowMs && req.user.role !== 'admin')) {
          await db.prepare("DELETE FROM settings WHERE key = ?")
            .run('lock:order:' + req.params.orderId);
          return res.status(409).json({
            error: 'amendment_window_expired',
            elapsedMinutes: Number.isFinite(elapsedMs) ? Math.floor(elapsedMs / 60000) : null,
            validatedAt: row.validated_at,
            message: 'The 10-minute amendment window has expired. Request admin approval to change this result.'
          });
        }
        updated.validatedAt = null;
        updated.validatedBy = null;
        if (elapsedMs > amendmentWindowMs) {
          updated.amendmentApprovedBy = req.user.name;
          updated.amendmentApprovedAt = new Date().toISOString();
        }
      }
      updated.auditTrail = Array.isArray(savedOrder.auditTrail) ? savedOrder.auditTrail.slice() : [];
      const event = previousStage === 'Validated'
        ? (updated.amendmentApprovedBy ? 'Admin-authorized amendment started' : 'Amendment started')
        : requestedStage === 'Draft'
          ? 'Result saved as Draft'
          : requestedStage === 'Preliminary'
            ? 'Result entered (Preliminary)'
            : 'Submitted for Validation';
      updated.auditTrail.push({
        event,
        by: req.user.name,
        at: new Date().toISOString(),
        note: requestedStage === 'Preliminary' && previousStage === 'Validated'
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
    await db.prepare(
      'UPDATE orders SET status=?, result_status=?, entered_at=?, entered_by=?, ' +
      'validated_at=?, validated_by=?, requested_by_staff_id=?, data_json=? WHERE id=?'
    ).run(
      updated.status ?? row.status, updated.resultStatus ?? row.result_status,
      updated.enteredAt !== undefined ? updated.enteredAt : row.entered_at,
      updated.enteredBy !== undefined ? updated.enteredBy : row.entered_by,
      updated.validatedAt !== undefined ? updated.validatedAt : row.validated_at,
      updated.validatedBy !== undefined ? updated.validatedBy : row.validated_by,
      updated.requestedByStaffId || row.requested_by_staff_id || null,
      JSON.stringify(updated), row.id
    );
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
    // Tell the requesting doctor the moment a result is validated (best effort — never blocks the save)
    if (updated.resultStatus === 'Validated' && previousResultStatus !== 'Validated') {
      try {
        const reqId = row.requested_by_staff_id || updated.requestedByStaffId;
        const doc = reqId ? await db.prepare('SELECT name FROM staff WHERE id = ?').get(reqId) : null;
        if (doc && doc.name) {
          await db.prepare(
            'INSERT INTO notifications (id, staff_name, kind, type, title, body, link, icon, read, at, meta_json) VALUES (?,?,?,?,?,?,?,?,0,?,?)'
          ).run('NOTIF-' + require('crypto').randomUUID().slice(0, 12), doc.name, 'result-ready', 'success',
            'Result ready: ' + row.item,
            'Validated for patient ' + row.patient_id + ' (visit ' + row.encounter_id + ').',
            'results-ready.html', '✅', new Date().toISOString(),
            JSON.stringify({ orderId: row.id, visitId: row.encounter_id, patientId: row.patient_id }));
        }
      } catch (e) { console.error('[encounters] result-ready notification failed:', e.message); }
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

  res.json(rowToOrder(await db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id)));
});

/* =========================================================
   GET /api/encounters/patient/:patientId
   All encounters for one patient (newest first).
   ========================================================= */
router.get('/patient/:patientId', async (req, res) => {
  const rows = await db.prepare(
    'SELECT * FROM encounters WHERE patient_id = ? ORDER BY created_at DESC LIMIT 500'
  ).all(req.params.patientId);

  const orderStmt = db.prepare(
    'SELECT * FROM orders WHERE encounter_id = ? ORDER BY ordered_at ASC'
  );

  const out = await Promise.all(rows.map(async function (e) {
    const enc = rowToEncounter(e);
    const orderRows = await orderStmt.all(e.visit_id);
    enc.orders = orderRows.map(rowToOrder);
    return enc;
  }));

  res.json(out);
});

/* =========================================================
   GET /api/encounters/:visitId
   One encounter with all its orders.
   ========================================================= */
router.get('/:visitId', async (req, res) => {
  const row = await db.prepare('SELECT * FROM encounters WHERE visit_id = ?').get(req.params.visitId);
  if (!row) return res.status(404).json({ error: 'not_found' });
  const enc = rowToEncounter(row);
  const orderRows = await db.prepare(
    'SELECT * FROM orders WHERE encounter_id = ? ORDER BY ordered_at ASC'
  ).all(req.params.visitId);
  enc.orders = orderRows.map(rowToOrder);
  res.json(enc);
});

/* =========================================================
   GET /api/encounters
   ========================================================= */
router.get('/', async (req, res) => {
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
  if (from)         { where.push('e.created_at >= ?');   args.push(from); }
  if (to)           { where.push('e.created_at <= ?');   args.push(to); }

  const sql =
    'SELECT o.*, e.visit_id AS enc_visit_id, e.patient_id AS enc_patient_id, ' +
    '       e.date AS enc_date, e.service AS enc_service, e.consultant AS enc_consultant ' +
    'FROM orders o ' +
    'JOIN encounters e ON e.visit_id = o.encounter_id ' +
    (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') +
    'ORDER BY o.ordered_at DESC LIMIT ?';
  args.push(limit);

  const rows = await db.prepare(sql).all(...args);

  const patientStmt = db.prepare('SELECT full_name FROM patients WHERE id = ?');

  const out = await Promise.all(rows.map(async function (r) {
    const o = rowToOrder(r);
    const p = await patientStmt.get(r.patient_id);
    return Object.assign(o, {
      patientName: p ? p.full_name : '',
      encounterDate: r.enc_date,
      service: r.enc_service,
      consultant: r.enc_consultant
    });
  }));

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

router.put('/:visitId/orders/:orderId/lock', requireAuth, async (req, res) => {
  const lock = {
    lockedBy: req.user.name,
    lockedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
  };
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) " +
    "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run('lock:order:' + req.params.orderId, JSON.stringify(lock));
  res.json(lock);
});

router.delete('/:visitId/orders/:orderId/lock', requireAuth, async (req, res) => {
  await db.prepare("DELETE FROM settings WHERE key = ?").run('lock:order:' + req.params.orderId);
  res.json({ ok: true });
});
/* =========================================================
   PUT /:visitId/specimens
   ---------------------------------------------------------
   Called by Sample Registration when lab staff tick which
   specimens have arrived. For each order supplied, updates
   the order's specimen linkage and upserts the specimens row.
   Admin/scientist/receptionist/nurse only.
   ========================================================= */
router.put('/:visitId/specimens', requireRole('admin', 'scientist', 'receptionist', 'nurse'), async (req, res) => {
  const visitId = req.params.visitId;
  const list = Array.isArray((req.body || {}).orders) ? req.body.orders : [];
  if (!list.length) return res.status(400).json({ error: 'orders_required', message: 'Supply at least one order.' });

  try {
    const encounter = await db.prepare('SELECT * FROM encounters WHERE visit_id = ?').get(visitId);
    if (!encounter) return res.status(404).json({ error: 'encounter_not_found' });

    let updated = 0;
    await db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of list) {
        if (!item || !item.id) continue;
        const order = await db.prepare(
          'SELECT * FROM orders WHERE id = ? AND encounter_id = ?'
        ).get(item.id, visitId);
        if (!order) continue;

        // Never overwrite a specimen linkage on a finalized order.
        const st = String(order.status || '').toLowerCase();
        if (st === 'validated' || st === 'completed') continue;

        const specimenId = item.specimenId || order.specimen_id;
        if (!specimenId) continue;

        await db.prepare(`
          UPDATE orders
          SET specimen_id = ?, status = ?, updated_at = ?
          WHERE id = ?
        `).run(
          specimenId,
          item.status || 'Specimen Received',
          new Date().toISOString(),
          order.id
        );

        // Upsert the specimen row — idempotent.
        try {
          await db.prepare(`
            INSERT INTO specimens
              (specimen_id, patient_id, patient_name, visit_id, tests, container,
               specimen_type, priority, received_at, received_by, label_printed)
            VALUES (?,?,?,?,?,?,?,?,?,?,0)
            ON CONFLICT(specimen_id) DO UPDATE SET
              patient_id = excluded.patient_id,
              patient_name = excluded.patient_name,
              visit_id = excluded.visit_id,
              tests = excluded.tests,
              container = excluded.container,
              specimen_type = excluded.specimen_type,
              priority = excluded.priority,
              received_at = excluded.received_at,
              received_by = excluded.received_by
          `).run(
            specimenId,
            order.patient_id,
            (await db.prepare('SELECT full_name FROM patients WHERE id = ?').get(order.patient_id) || {}).full_name || null,
            visitId,
            JSON.stringify([order.item || '']),
            item.container || null,
            item.specimenType || null,
            item.priority || order.priority || 'Routine',
            item.receivedAt || new Date().toISOString(),
            req.user.name
          );

          // Add a specimen_events row only if this is a brand-new specimen.
          const ev = await db.prepare(
            "SELECT id FROM specimen_events WHERE specimen_id = ? AND status = 'received'"
          ).get(specimenId);
          if (!ev) {
            await db.prepare(
              'INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note) VALUES (?,?,?,?,?,?)'
            ).run(
              'SE-' + require('uuid').v4(),
              specimenId, 'received',
              item.receivedAt || new Date().toISOString(),
              req.user.name,
              'Specimen registered by Sample Registration'
            );
          }
        } catch (specimenErr) {
          // Non-fatal — the order update is the primary effect.
          console.warn('[encounters] specimen upsert failed:', specimenErr.message);
        }

        await writeAudit(req, 'specimen.received', {
          entity: 'order',
          entityId: order.id,
          patientId: order.patient_id,
          visitId,
          specimenId,
          panel: order.item,
          note: (item.specimenType || '') + ' · ' + (item.container || '')
        });

        updated++;
      }
      await db.exec('COMMIT');
    } catch (error) {
      await db.exec('ROLLBACK');
      throw error;
    }

    res.json({ ok: true, count: list.length, updated });
  } catch (error) {
    console.error('[encounters] /specimens failed:', error);
    res.status(500).json({ error: 'specimen_registration_failed', message: error.message });
  }
});

/* =========================================================
   GET /admin/past-amendment-window
   ---------------------------------------------------------
   Lists validated orders whose 10-minute amendment window
   has expired.
   ========================================================= */
router.get('/admin/past-amendment-window', requireRole('admin'), async (_req, res) => {
  try {
    const rows = await db.prepare(`
      SELECT o.id, o.patient_id, o.encounter_id, o.item, o.specimen_id,
             o.validated_at, o.validated_by, o.status, o.result_status,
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
    const cutoff = 10 * 60 * 1000;
    const past = rows
      .map(r => {
        const elapsedMs = now - new Date(r.validated_at).getTime();
        const minutesAgo = Math.floor(elapsedMs / 60000);
        return { ...r, minutesAgo, elapsedMs };
      })
      .filter(r => r.elapsedMs > cutoff);

    res.json(past.map(r => ({
      id: r.id,
      patientId: r.patient_id,
      patientName: r.patient_name,
      visitId: r.encounter_id,
      item: r.item,
      type: r.type,
      specimenId: r.specimen_id,
      validatedAt: r.validated_at,
      validatedBy: r.validated_by,
      minutesAgo: r.minutesAgo
    })));
  } catch (error) {
    console.error('[encounters] past-amendment-window failed:', error);
    res.status(500).json({ error: 'load_failed', message: error.message });
  }
});
module.exports = router;