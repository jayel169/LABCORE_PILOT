// routes/patients.js
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { getConfiguredPrice } = require('../utils/pricing');

const router = express.Router();
router.use(requireAuth);

function findUnlinkedBillingLine(billing, item) {
  const normalized = String(item || '').trim().toLowerCase();
  return billing.find(line =>
    !line.chargeKey && String(line.item || '').trim().toLowerCase() === normalized
  );
}

async function ensureEncounterCharges(encounter, previousEncounter) {
  const billing = Array.isArray(previousEncounter && previousEncounter.billing)
    ? previousEncounter.billing.map(line => Object.assign({}, line))
    : [];
  encounter.billing = billing;

  async function addCharge({ category, item, chargeKey }) {
    if (!item || billing.some(line => line.chargeKey === chargeKey)) return;
    const existing = findUnlinkedBillingLine(billing, item);
    if (existing) {
      existing.chargeKey = chargeKey;
      if (existing.needsPricing) {
        const price = await getConfiguredPrice(category, item);
        existing.amount = price == null ? 0 : price;
        existing.needsPricing = price == null || price <= 0;
        existing.unitPrice = existing.amount;
      }
      return;
    }
    const price = await getConfiguredPrice(category, item);
    billing.push({
      item,
      chargeKey,
      amount: price == null ? 0 : price,
      unitPrice: price == null ? 0 : price,
      needsPricing: price == null || price <= 0
    });
  }

  const service = String(encounter.service || '');
  if (['OPD', 'ER', 'Consultation', 'Review', 'Nursing'].includes(service)) {
    await addCharge({
      category: 'services',
      item: service,
      chargeKey: 'service:' + encounter.visitId
    });
  }

  if (encounter.imagingExam && ['Radiographer', 'Sonographer'].includes(service)) {
    await addCharge({
      category: 'imaging',
      item: encounter.imagingExam,
      chargeKey: 'imaging-encounter:' + encounter.visitId
    });
  }

  const previousOrders = new Map(
    ((previousEncounter && previousEncounter.orders) || []).map(order => [order.id, order])
  );
  for (const order of encounter.orders || []) {
    if (order.type === 'Laboratory') {
      const previous = previousOrders.get(order.id);
      if (previous && previous.status === 'Cancelled') continue;
      await addCharge({
        category: 'labTests',
        item: order.item,
        chargeKey: 'order:' + (order.id || `${encounter.visitId}:${order.item}`)
      });
    } else if (['Radiology', 'Imaging', 'Sonography'].includes(order.type)) {
      const previous = previousOrders.get(order.id);
      if (previous && previous.status === 'Cancelled') continue;
      await addCharge({
        category: 'imaging',
        item: order.item,
        chargeKey: 'order:' + (order.id || `${encounter.visitId}:${order.item}`)
      });
    }
  }
}

function rowToPatient(row) {
  if (!row) return null;
  const base = row.data_json ? JSON.parse(row.data_json) : {};
  return Object.assign({}, base, {
    id: row.id,
    fullName: row.full_name,
    preferredName: row.preferred_name || base.preferredName,
    dob: row.dob,
    sex: row.sex,
    nationalId: row.national_id,
    mobile: row.mobile,
    email: row.email,
    address: row.address,
    emgName: row.emg_name,
    emgRelation: row.emg_relation,
    emgMobile: row.emg_mobile,
    altPhone: row.alt_phone,
    allergies: row.allergies,
    chronic: row.chronic,
    bloodGroup: row.blood_group,
    paymentType: row.payment_type,
    insName: row.ins_name,
    insNumber: row.ins_number,
    status: row.status,
    mergedInto: row.merged_into,
    createdAt: row.created_at || base.createdAt || null,
    updatedAt: row.updated_at || base.updatedAt || null,
    encounters: base.encounters || [],
    admission: base.admission || null
  });
}

/** GET /api/patients  — list all (or search with ?q=) */
router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase();
  let rows;
  if (q) {
    rows = await db.prepare(
      "SELECT * FROM patients " +
      "WHERE status != 'merged' AND (" +
      "  LOWER(full_name) LIKE ? OR LOWER(id) LIKE ? OR LOWER(mobile) LIKE ?" +
      ") " +
      "ORDER BY updated_at DESC LIMIT 500"
    ).all('%' + q + '%', '%' + q + '%', '%' + q + '%');
  } else {
    rows = await db.prepare(
      "SELECT * FROM patients WHERE status != 'merged' ORDER BY updated_at DESC LIMIT 500"
    ).all();
  }
  res.json(rows.map(rowToPatient));
});

/** GET /api/patients/:id */
router.get('/:id', async (req, res) => {
  const row = await db.prepare('SELECT * FROM patients WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  res.json(rowToPatient(row));
});

/**
 * POST /api/patients  — upsert one or many patients.
 * Body: a single patient object OR { patients: [ ... ] }
 */
router.post('/', async (req, res) => {
  const body = req.body || {};
  const list = Array.isArray(body.patients) ? body.patients : [body];

  const now = new Date().toISOString();

  const insertPatient = db.prepare(
    "INSERT INTO patients (id, full_name, preferred_name, dob, sex, national_id, mobile, email, " +
    "                      address, emg_name, emg_relation, emg_mobile, alt_phone, allergies, " +
    "                      chronic, blood_group, payment_type, ins_name, ins_number, status, " +
    "                      merged_into, merged_at, merged_by, created_at, updated_at, data_json) " +
    "VALUES (@id, @full_name, @preferred_name, @dob, @sex, @national_id, @mobile, @email, " +
    "        @address, @emg_name, @emg_relation, @emg_mobile, @alt_phone, @allergies, " +
    "        @chronic, @blood_group, @payment_type, @ins_name, @ins_number, @status, " +
    "        @merged_into, @merged_at, @merged_by, @created_at, @updated_at, @data_json) " +
    "ON CONFLICT(id) DO UPDATE SET " +
    "  full_name=excluded.full_name, preferred_name=excluded.preferred_name, " +
    "  dob=excluded.dob, sex=excluded.sex, national_id=excluded.national_id, " +
    "  mobile=excluded.mobile, email=excluded.email, address=excluded.address, " +
    "  emg_name=excluded.emg_name, emg_relation=excluded.emg_relation, " +
    "  emg_mobile=excluded.emg_mobile, alt_phone=excluded.alt_phone, " +
    "  allergies=excluded.allergies, chronic=excluded.chronic, " +
    "  blood_group=excluded.blood_group, payment_type=excluded.payment_type, " +
    "  ins_name=excluded.ins_name, ins_number=excluded.ins_number, " +
    "  status=excluded.status, merged_into=excluded.merged_into, " +
    "  merged_at=excluded.merged_at, merged_by=excluded.merged_by, " +
    "  updated_at=excluded.updated_at, data_json=excluded.data_json"
  );

  const deleteEncounters = db.prepare('DELETE FROM encounters WHERE patient_id = ?');
  const deleteOrders     = db.prepare('DELETE FROM orders WHERE patient_id = ?');
  const deleteAdmissions = db.prepare('DELETE FROM admissions WHERE patient_id = ?');

  const insertEncounter = db.prepare(
    "INSERT INTO encounters (visit_id, patient_id, date, service, department, consultant, " +
    "                        chief_complaint, priority, status, location_type, triage_level, " +
    "                        triage_note, created_at, closed_at, data_json) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
  );

  const insertOrder = db.prepare(
    "INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, " +
    "                    requested_by_staff_id, " +
    "                    result_status, specimen_id, ordered_at, entered_at, entered_by, " +
    "                    validated_at, validated_by, data_json) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
  );

  const insertAdmission = db.prepare(
    "INSERT INTO admissions (admission_id, patient_id, admitted_at, admitted_by, ward, ward_id, " +
    "                        bed, location_type, status, discharged_at, discharge_diagnosis, data_json) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
  );

  async function saveOnePatient(p) {
    const savedPatient = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(p.id);
    const previousPatient = savedPatient ? JSON.parse(savedPatient.data_json || '{}') : {};
    const existingOrders = await db.prepare(
      'SELECT * FROM orders WHERE patient_id = ?'
    ).all(p.id);
    const existingEncounterRows = await db.prepare(
      'SELECT * FROM encounters WHERE patient_id = ?'
    ).all(p.id);
    const existingKey = new Map();
    const existingById = new Map();
    existingOrders.forEach(function (row) {
      const key = row.encounter_id + '|' + (row.item || '') + '|' + (row.specimen_id || '');
      if (!existingKey.has(key)) existingKey.set(key, []);
      existingKey.get(key).push(row.id);
      existingById.set(row.id, row);
    });
    p.encounters = Array.isArray(p.encounters) ? p.encounters : [];
    for (const encounter of p.encounters) {
      for (const order of encounter.orders || []) {
        if (order.id) continue;
        const key = encounter.visitId + '|' + (order.item || '') + '|' + (order.specimenId || '');
        const matches = existingKey.get(key) || [];
        order.id = matches.length
          ? matches.shift()
          : (encounter.visitId + '-' + (order.item || 'order') + '-' + Math.random().toString(36).slice(2, 8));
      }
    }
    function orderSnapshot(row) {
      return Object.assign({}, row.data_json ? JSON.parse(row.data_json) : {}, {
        id: row.id,
        encounterId: row.encounter_id,
        patientId: row.patient_id,
        type: row.type,
        item: row.item,
        priority: row.priority,
        status: row.status,
        resultStatus: row.result_status,
        specimenId: row.specimen_id,
        orderedAt: row.ordered_at,
        enteredAt: row.entered_at,
        enteredBy: row.entered_by,
        validatedAt: row.validated_at,
        validatedBy: row.validated_by
      });
    }
    existingEncounterRows.forEach(function (row) {
      let encounter = p.encounters.find(item => item.visitId === row.visit_id);
      if (!encounter) {
        encounter = row.data_json ? JSON.parse(row.data_json) : { visitId: row.visit_id };
        p.encounters.push(encounter);
      }
      encounter.orders = Array.isArray(encounter.orders) ? encounter.orders : [];
      existingOrders.filter(order =>
        order.encounter_id === row.visit_id &&
        order.type === 'Laboratory' &&
        String(order.status || '').toLowerCase() !== 'deleted'
      ).forEach(function (order) {
        if (!encounter.orders.some(item => item.id === order.id)) {
          encounter.orders.push(orderSnapshot(order));
        }
      });
    });
    for (const encounter of p.encounters || []) {
      for (const order of encounter.orders || []) {
        if (order.id) continue;
        const key = encounter.visitId + '|' + (order.item || '') + '|' + (order.specimenId || '');
        const matches = existingKey.get(key) || [];
        order.id = matches.length
          ? matches.shift()
          : (encounter.visitId + '-' + (order.item || 'order') + '-' + Math.random().toString(36).slice(2, 8));
      }
      for (const order of encounter.orders || []) {
        const existing = existingById.get(order.id);
        if (existing && existing.type === 'Laboratory') {
          if (existing.encounter_id !== encounter.visitId) continue;
          order.type = existing.type;
        }
        if (order.type !== 'Laboratory') continue;
        if (!existing) {
          [
            'resultStatus', 'results', 'panelComment', 'instrument', 'attachments',
            'paramAttachments', 'enteredAt', 'enteredBy', 'submittedAt', 'submittedBy',
            'validatedAt', 'validatedBy', 'rejectReason', 'rejectedAt', 'rejectedBy',
            'rejectedSnapshot', 'criticalAcks', 'auditTrail', 'amendments', 'amended',
            'amendmentReason', 'previousValidation', 'amendmentApprovedBy',
            'amendmentApprovedAt', 'adminApprovedAmendmentRequestId',
            'adminApprovedAmendmentBy', 'adminApprovedAmendmentAt'
          ].forEach(function (field) { delete order[field]; });
          order.specimenId = null;
          order.status = 'Pending';
          continue;
        }
        order.id = existing.id;
        order.type = existing.type;
        order.item = existing.item;
        order.encounterId = existing.encounter_id;
        order.patientId = existing.patient_id;
        const savedOrder = existing.data_json ? JSON.parse(existing.data_json) : {};
        const protectedFields = [
          'resultStatus', 'results', 'panelComment', 'instrument', 'attachments',
          'paramAttachments', 'enteredAt', 'enteredBy', 'submittedAt', 'submittedBy',
          'validatedAt', 'validatedBy', 'rejectReason', 'rejectedAt', 'rejectedBy',
          'rejectedSnapshot', 'criticalAcks', 'auditTrail', 'amendments', 'amended',
          'amendmentReason', 'previousValidation', 'amendmentApprovedBy',
          'amendmentApprovedAt', 'adminApprovedAmendmentRequestId',
          'adminApprovedAmendmentBy', 'adminApprovedAmendmentAt'
        ];
        protectedFields.forEach(function (field) {
          if (Object.prototype.hasOwnProperty.call(savedOrder, field)) {
            order[field] = savedOrder[field];
          } else {
            delete order[field];
          }
        });
        order.status = existing.status;
        order.resultStatus = existing.result_status || savedOrder.resultStatus || null;
        order.specimenId = existing.specimen_id || savedOrder.specimenId || null;
      }
      const previousEncounter = (previousPatient.encounters || []).find(
        existing => existing.visitId === encounter.visitId
      );
      if (previousEncounter) {
        encounter.amountPaid = Math.max(
          Number(encounter.amountPaid) || 0,
          Number(previousEncounter.amountPaid) || 0
        );
        encounter.payments = Array.isArray(previousEncounter.payments)
          ? previousEncounter.payments
          : (Array.isArray(encounter.payments) ? encounter.payments : []);
        for (const key of ['paymentStatus', 'paymentMethod', 'paidAt', 'paidBy']) {
          if (previousEncounter[key] != null) encounter[key] = previousEncounter[key];
        }
      }
      await ensureEncounterCharges(encounter, previousEncounter);
    }

    const row = {
      id: p.id,
      full_name: p.fullName || '',
      preferred_name: p.preferredName || '',
      dob: p.dob || null,
      sex: p.sex || null,
      national_id: p.nationalId || null,
      mobile: p.mobile || null,
      email: p.email || null,
      address: p.address || null,
      emg_name: p.emgName || null,
      emg_relation: p.emgRelation || null,
      emg_mobile: p.emgMobile || null,
      alt_phone: p.altPhone || null,
      allergies: p.allergies || null,
      chronic: p.chronic || null,
      blood_group: p.bloodGroup || null,
      payment_type: p.paymentType || null,
      ins_name: p.insName || null,
      ins_number: p.insNumber || null,
      status: p.status || 'active',
      merged_into: p.mergedInto || null,
      merged_at: p.mergedAt || null,
      merged_by: p.mergedBy || null,
      created_at: p.createdAt || now,
      updated_at: now,
      data_json: JSON.stringify(p)
    };
    await insertPatient.run(row);

       // Before wiping child rows, remember the canonical order IDs that the
    // critical_alerts and audit_log tables already reference, so we can
    // reuse them on re-insert instead of generating new random IDs.
    //
    // Match key = (encounter_id, item, specimen_id). If the client copy is
    // missing o.id but an existing row matches, we reuse the existing ID.
    // Otherwise, the existing ID is unknown and we fall back to a generated
    // one (matching the old behaviour).
    function canonicalOrderId(enc, o) {
      return o.id;
    }

    // Rebuild child rows
    await deleteEncounters.run(p.id);
    await deleteOrders.run(p.id);
    await deleteAdmissions.run(p.id);

    for (const enc of (p.encounters || [])) {
      const requestingDoctor = enc.consultantId
        ? await db.prepare("SELECT id FROM staff WHERE id=? AND status='active' AND role='doctor'").get(enc.consultantId)
        : null;
      const requesterId = requestingDoctor ? requestingDoctor.id
        : (req.user.role === 'doctor' ? req.user.id : null);
      (enc.orders || []).forEach(order => {
        if (!order.requestedByStaffId) order.requestedByStaffId = requesterId;
      });
      await insertEncounter.run(
        enc.visitId,
        p.id,
        enc.date || null,
        enc.service || null,
        enc.department || null,
        enc.consultant || null,
        enc.chiefComplaint || null,
        enc.priority || null,
        enc.status || null,
        enc.locationType || null,
        enc.triageLevel || null,
        enc.triageNote || null,
        enc.createdAt || now,
        enc.closedAt || null,
        JSON.stringify(enc)
      );

          for (const o of (enc.orders || [])) {
        const orderId = canonicalOrderId(enc, o) ||
          (enc.visitId + '-' + o.item + '-' + Math.random().toString(36).slice(2, 8));
        await insertOrder.run(
          orderId,
          enc.visitId,
          p.id,
          o.type || null,
          o.item || null,
          o.priority || null,
          o.status || null,
          o.requestedByStaffId || null,
          o.resultStatus || null,
          o.specimenId || null,
          o.orderedAt || null,
          o.enteredAt || null,
          o.enteredBy || null,
          o.validatedAt || null,
          o.validatedBy || null,
          JSON.stringify(o)
        );

        // Fire critical alerts for newly-validated or manually-flagged
        // laboratory orders that came through this bulk-save path.
        // Idempotent — a repeat save of the same order won't duplicate.
        if (o.type === 'Laboratory') {
          try {
            const { createCriticalAlert } = require('../utils/critical-alerts');
            await createCriticalAlert(req, {
              id: orderId,
              encounterId: enc.visitId,
              patientId: p.id,
              specimenId: o.specimenId || null,
              item: o.item,
              requestedByStaffId: o.requestedByStaffId || enc.consultantId || null,
              resultStatus: o.resultStatus,
              status: o.status,
              results: o.results || {}
            });
          } catch (err) {
            console.error('[patients] critical-alert creation failed for order', orderId, err.message);
          }
        }
      }
    }

    if (p.admission) {
      const a = p.admission;
      await insertAdmission.run(
        a.admissionId || (p.id + '-adm'),
        p.id,
        a.admittedAt || null,
        a.admittedBy || null,
        a.ward || null,
        a.wardId || null,
        a.bed || null,
        a.locationType || null,
        a.status || null,
        a.dischargedAt || null,
        a.dischargeDiagnosis || null,
        JSON.stringify(a)
      );
    }
  }

  if (!Array.isArray(list) || list.some(p => !p || !p.id)) {
    return res.status(400).json({ error: 'each patient must include an id' });
  }

  try {
    await db.exec('BEGIN IMMEDIATE');
    for (const p of list) {
      await saveOnePatient(p);
    }
    await db.exec('COMMIT');
  } catch (e) {
    try { await db.exec('ROLLBACK'); } catch (rollbackError) {
      console.error('[patients] rollback failed:', rollbackError);
    }
    console.error('[patients] save failed:', e);
    return res.status(500).json({ error: 'save_failed', message: e.message });
  }

  await writeAudit(req, 'patient.saved', {
    entity: 'patient',
    entityId: list.length === 1 ? list[0].id : (list.length + ' patients'),
    note: list.length === 1
      ? ('Saved patient ' + list[0].id)
      : ('Bulk save of ' + list.length + ' patients')
  });

  res.json({ ok: true, count: list.length });
});

/** DELETE /api/patients/:id  (soft-delete by setting status='deleted') */
router.delete('/:id', async (req, res) => {
  await db.prepare("UPDATE patients SET status='deleted', updated_at=? WHERE id=?")
    .run(new Date().toISOString(), req.params.id);
  await writeAudit(req, 'patient.deleted', {
    entity: 'patient',
    entityId: req.params.id,
    note: 'Soft delete'
  });
  res.json({ ok: true });
});

module.exports = router;