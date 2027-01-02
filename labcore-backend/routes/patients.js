// routes/patients.js
const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { v4: uuid } = require('uuid');
const { writeAudit } = require('../utils/audit');
const { checkDeletion, everFinalised } = require('../utils/deletion-policy');
const { resolveIds } = require('../utils/resolve-ids');
const reservedIds = require('../utils/reserved-ids');
const { ensureEncounterCharges } = require('../utils/encounter-charges');
const { syncEncounterStatus } = require('../utils/encounter-status');
const { notifyRoles, buildLink, hashKey } = require('../utils/notify');
const duplicatePatients = require('../utils/duplicate-patients');
const professionalTitle = require('../utils/professional-title');
const patientAge = require('../utils/patient-age');
const { customClinicalReadGate } = require('../utils/custom-roles');

const router = express.Router();
router.use(requireAuth);

// v8: IDs are interpolated into pages/labels; reject quote/angle/semicolon
// breakouts at the API boundary (defence in depth behind output escaping).
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9 .()_\/-]{0,127}$/;
function isSafeId(v) { return typeof v === 'string' && SAFE_ID.test(v) && !v.includes('..'); }
function likeEscape(v) { return String(v).replace(/[\\%_]/g, c => '\\' + c); }

// v8 least-privilege DTO: roles that do not need identifiers/clinical
// detail do not receive them in bulk reads.
function sanitizePatientForRole(patient, role) {
  const p = JSON.parse(JSON.stringify(patient));
  if (['billing', 'pharmacist', 'radiographer', 'sonographer', 'radiologist'].includes(role)) {
    delete p.nationalId; delete p.insNumber; delete p.address;
    delete p.emgMobile; delete p.altPhone;
  }
  if (['billing', 'pharmacist'].includes(role)) {
    (p.encounters || []).forEach(enc => (enc.orders || []).forEach(o => {
      delete o.results; delete o.panelComment; delete o.attachments; delete o.paramAttachments;
    }));
  }
  return p;
}

function rowToPatient(row) {
  if (!row) return null;
  const base = row.data_json ? JSON.parse(row.data_json) : {};
  return patientAge.enrich(Object.assign({}, base, {
    id: row.id,
    fullName: row.full_name,
    preferredName: row.preferred_name || base.preferredName,
    dob: row.dob,
    ageValue: row.age_value == null ? (base.ageValue ?? null) : row.age_value,
    ageUnit: row.age_unit || base.ageUnit || null,
    ageRecordedAt: row.age_recorded_at || base.ageRecordedAt || null,
    dobEstimated: Boolean(row.dob_estimated ?? base.dobEstimated),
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
  }));
}

/** GET /api/patients  — list all (or search with ?q=) */
router.get('/', customClinicalReadGate, async (req, res) => {
  const q = likeEscape((req.query.q || '').trim().toLowerCase().slice(0, 100));
  const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 200));
  let rows;
  if (q) {
    rows = await db.prepare(
      "SELECT * FROM patients " +
      "WHERE status != 'merged' AND (" +
      "  LOWER(full_name) LIKE ? ESCAPE '\\' OR LOWER(id) LIKE ? ESCAPE '\\' OR LOWER(mobile) LIKE ? ESCAPE '\\'" +
      ") " +
      "ORDER BY created_at DESC, id DESC LIMIT " + limit
    ).all('%' + q + '%', '%' + q + '%', '%' + q + '%');
  } else {
    rows = await db.prepare(
      "SELECT * FROM patients WHERE status != 'merged' ORDER BY created_at DESC, id DESC LIMIT " + limit
    ).all();
  }
  const titleIndex = await professionalTitle.loadStaffTitleIndex(db);
  res.json(rows.map(r => sanitizePatientForRole(
    professionalTitle.enrichPatientValidatorTitles(rowToPatient(r), titleIndex),
    req.user.role)));
});

/** GET /api/patients/:id */
router.get('/:id', customClinicalReadGate, async (req, res) => {
  const row = await db.prepare('SELECT * FROM patients WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  // v8.9.23 per-patient access timeline: opening a patient record is
  // audited (who/when/IP) for the admin timeline.
  await writeAudit(req, 'patient.viewed', {
    entity: 'patient', entityId: row.id, patientId: row.id,
    patientName: row.full_name || '', note: 'Patient record opened'
  });
  res.json(sanitizePatientForRole(
    professionalTitle.enrichPatientValidatorTitles(
      rowToPatient(row), await professionalTitle.loadStaffTitleIndex(db)),
    req.user.role));
});

// v8.9.3: group the NEW orders of one encounter (ids the server has
// never seen — a re-save of known orders groups nothing) into one
// notification batch per worklist: laboratory -> scientists ("Specimen
// to take"), radiology/imaging -> radiographers, sonography ->
// sonographers. The dedupeKey covers the exact order set, so the same
// set never pings twice while orders added later ping as their own set.
const NEW_ORDER_WORKLISTS = [
  { key: 'lab', types: ['Laboratory'], roles: ['scientist'], kind: 'lab-order',
    icon: '🧪', title: 'Specimen to take',
    link: (patientId, visitId) => buildLink('lab-reception.html', { patientId, visitId }) },
  { key: 'radiology', types: ['Radiology', 'Imaging'], roles: ['radiographer'],
    kind: 'imaging', icon: '🩻', title: 'New study assigned to your worklist',
    link: (patientId, visitId, orders) => buildLink('radiographer.html',
      { pending: orders[0].id, patientId, visitId }) },
  { key: 'sonography', types: ['Sonography'], roles: ['sonographer'],
    kind: 'imaging', icon: '🩻', title: 'New study assigned to your worklist',
    link: (patientId, visitId, orders) => buildLink('sonographer.html',
      { pending: orders[0].id, patientId, visitId }) }
];

function collectNewOrderBatches(patient, encounter, existingById, batches) {
  if (!encounter || encounter.deleted || encounter.status === 'Deleted') return;
  const seen = new Set();
  const fresh = (encounter.orders || []).filter(order =>
    order && order.id && !seen.has(order.id) && seen.add(order.id) &&
    !existingById.has(order.id) && !order.deleted &&
    order.status !== 'deleted' && order.status !== 'Cancelled');
  for (const worklist of NEW_ORDER_WORKLISTS) {
    const orders = fresh.filter(order => worklist.types.includes(order.type));
    if (!orders.length) continue;
    const orderIds = orders.map(order => order.id).sort();
    batches.push({
      roles: worklist.roles,
      note: {
        kind: worklist.kind, type: 'info', icon: worklist.icon,
        title: worklist.title,
        body: (patient.fullName ? patient.fullName + ' · ' : '') +
          orders.map(order => order.item).filter(Boolean).join(', ') +
          ' · Visit ' + encounter.visitId,
        link: worklist.link(patient.id, encounter.visitId, orders),
        dedupeKey: 'orders:new:' + worklist.key + ':' + patient.id + ':' +
          encounter.visitId + ':' + hashKey(orderIds),
        entity: 'encounter', entityId: encounter.visitId,
        patientId: patient.id, patientName: patient.fullName || '',
        visitId: encounter.visitId,
        meta: {
          event: 'orders.new.' + worklist.key,
          patientId: patient.id, visitId: encounter.visitId,
          orderIds, items: orders.map(order => order.item || null)
        }
      }
    });
  }
}

/**
 * POST /api/patients/duplicate-check — v8.9.15. Warn before registering
 * a likely duplicate. Read-only; returns matching summaries only (no
 * clinical detail). Registration is never blocked by this check.
 */
router.post('/duplicate-check',
  requireRole('admin', 'receptionist', 'scientist', 'nurse', 'doctor', 'billing'),
  async (req, res) => {
    const body = req.body || {};
    const candidate = {
      id: body.id || null,
      fullName: String(body.fullName || '').slice(0, 200),
      dob: (body.ageValue !== undefined && body.ageValue !== null && String(body.ageValue).trim() !== '' ? (patientAge.validateAgeInput(body).dob || null) : (body.dob || null)),
      mobile: String(body.mobile || '').slice(0, 40),
      altPhone: String(body.altPhone || '').slice(0, 40)
    };
    if (!candidate.fullName.trim() && !candidate.mobile.trim()) {
      return res.json({ matches: [] });
    }
    const rows = await db.prepare(
      "SELECT id, full_name, dob, sex, mobile, alt_phone, status FROM patients " +
      "WHERE status != 'merged' ORDER BY created_at DESC, id DESC LIMIT 5000"
    ).all();
    res.json({ matches: duplicatePatients.findDuplicates(candidate, rows, 5) });
  });

/**
 * POST /api/patients/duplicate-override — staff saw the warning and
 * chose "Continue registering". Audited; creates nothing by itself.
 */
router.post('/duplicate-override',
  requireRole('admin', 'receptionist', 'scientist', 'nurse', 'doctor', 'billing'),
  async (req, res) => {
    const body = req.body || {};
    const matchIds = (Array.isArray(body.matchIds) ? body.matchIds : [])
      .map(v => String(v).slice(0, 80)).slice(0, 10);
    await writeAudit(req, 'patient.duplicate_override', {
      entity: 'patient',
      entityId: String(body.newPatientId || ''),
      patientName: String(body.fullName || '').slice(0, 200),
      after: { matchIds, reasons: (Array.isArray(body.reasons) ? body.reasons : []).slice(0, 10) },
      note: 'Duplicate-patient warning shown; staff chose to continue registering'
    });
    res.json({ ok: true });
  });

/**
 * POST /api/patients  — upsert one or many patients.
 * Body: a single patient object OR { patients: [ ... ] }
 */
router.post('/', requireRole('admin', 'receptionist', 'scientist', 'nurse', 'doctor', 'billing'), async (req, res) => {
  const body = req.body || {};
  const list = Array.isArray(body.patients) ? body.patients : [body];

  const now = new Date().toISOString();

  const insertPatient = db.prepare(
    "INSERT INTO patients (id, full_name, preferred_name, dob, age_value, age_unit, age_recorded_at, dob_estimated, sex, national_id, mobile, email, " +
    "                      address, emg_name, emg_relation, emg_mobile, alt_phone, allergies, " +
    "                      chronic, blood_group, payment_type, ins_name, ins_number, status, " +
    "                      merged_into, merged_at, merged_by, created_at, updated_at, data_json) " +
    "VALUES (@id, @full_name, @preferred_name, @dob, @age_value, @age_unit, @age_recorded_at, @dob_estimated, @sex, @national_id, @mobile, @email, " +
    "        @address, @emg_name, @emg_relation, @emg_mobile, @alt_phone, @allergies, " +
    "        @chronic, @blood_group, @payment_type, @ins_name, @ins_number, @status, " +
    "        @merged_into, @merged_at, @merged_by, @created_at, @updated_at, @data_json) " +
    "ON CONFLICT(id) DO UPDATE SET " +
    "  full_name=excluded.full_name, preferred_name=excluded.preferred_name, " +
    "  dob=excluded.dob, age_value=excluded.age_value, age_unit=excluded.age_unit, age_recorded_at=excluded.age_recorded_at, dob_estimated=excluded.dob_estimated, sex=excluded.sex, national_id=excluded.national_id, " +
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

  const renamed = [];
  const registered = [];
  const chargeRepairs = [];
  const newOrderBatches = [];
  async function saveOnePatient(p) {
    await resolveIds(p, renamed);
    const savedPatient = await db.prepare('SELECT status, merged_into, merged_at, merged_by, created_at, data_json FROM patients WHERE id = ?').get(p.id);
    const previousPatient = savedPatient ? JSON.parse(savedPatient.data_json || '{}') : {};
    // v8.9.35 age units: explicit age+unit wins; explicit DOB wins;
    // a resave omitting both preserves existing DOB/age-as-entered.
    const hasAgeInput = p.ageValue !== undefined && p.ageValue !== null && String(p.ageValue).trim() !== '';
    if (hasAgeInput || p.dob) {
      const checkedAge = patientAge.validateAgeInput(p);
      if (checkedAge.error) { const e = new Error(checkedAge.error); e.status = 400; e.error = 'invalid_age'; throw e; }
      Object.assign(p, checkedAge);
    } else if (savedPatient) {
      p.dob = previousPatient.dob || null;
      p.ageValue = previousPatient.ageValue ?? null;
      p.ageUnit = previousPatient.ageUnit || null;
      p.ageRecordedAt = previousPatient.ageRecordedAt || null;
      p.dobEstimated = Boolean(previousPatient.dobEstimated);
    } else {
      // Legacy/API saves without age stay valid (existing patients/flows
      // unchanged); the registration UI requires DOB or age + unit.
      p.dob = p.dob || null; p.ageValue = null; p.ageUnit = null;
      p.ageRecordedAt = null; p.dobEstimated = false;
    }
    patientAge.enrich(p);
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
          : (await reservedIds.allocateId('order', {
              ownerRef: p.id + '|' + encounter.visitId, source: 'patient-save'
            })).id;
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
        validatedBy: row.validated_by,
        validatedById: (row.data_json ? JSON.parse(row.data_json) : {}).validatedById || null,
        validatedByTitle: (row.data_json ? JSON.parse(row.data_json) : {}).validatedByTitle === undefined
          ? null : JSON.parse(row.data_json).validatedByTitle,
        validatedByDisplay: (row.data_json ? JSON.parse(row.data_json) : {}).validatedByDisplay || null
      });
    }
    existingEncounterRows.forEach(function (row) {
      let encounter = p.encounters.find(item => item.visitId === row.visit_id);
      if (!encounter) {
        encounter = row.data_json ? JSON.parse(row.data_json) : { visitId: row.visit_id };
        p.encounters.push(encounter);
      }
      encounter.orders = Array.isArray(encounter.orders) ? encounter.orders : [];
      // v8: never hard-delete any existing order a client left out of
      // the snapshot; removal only via the deletion-request flow.
      existingOrders.filter(order => order.encounter_id === row.visit_id)
        .forEach(function (order) {
        if (!encounter.orders.some(item => item.id === order.id)) {
          encounter.orders.push(orderSnapshot(order));
        }
      });
    });
    const deletedEncountersEarly = existingEncounterRows.filter(r => r.deleted_at);
    const deletedOrdersEarly = existingOrders.filter(r => r.deleted_at);
    for (const encounter of p.encounters || []) {
      for (const order of encounter.orders || []) {
        if (order.id) continue;
        const key = encounter.visitId + '|' + (order.item || '') + '|' + (order.specimenId || '');
        const matches = existingKey.get(key) || [];
        order.id = matches.length
          ? matches.shift()
          : (await reservedIds.allocateId('order', {
              ownerRef: p.id + '|' + encounter.visitId, source: 'patient-save'
            })).id;
      }
      for (const order of encounter.orders || []) {
        const existing = existingById.get(order.id);
        if (existing && existing.type === 'Laboratory') {
          if (existing.encounter_id !== encounter.visitId) continue;
          order.type = existing.type;
        }
        if (order.type !== 'Laboratory') {
          if (!existing) {
            // New non-lab orders start Pending with no results/validation;
            // completion happens through imaging/pharmacy workflows.
            order.status = 'Pending';
            ['results', 'resultStatus', 'validatedAt', 'validatedBy', 'validatedById',
             'validatedByTitle', 'validatedByDisplay', 'enteredAt',
             'enteredBy', 'amendments', 'previousValidation',
             // v8.9.29 (A4): server-owned delivery/comment/link fields
             // cannot be forged on a brand-new order either.
             'comment', 'panelComment', 'deliveredAt', 'deliveredBy',
             'deliveryChannel', 'deliveryLog', 'awaitingDelivery',
             'rejection', 'recollectionOf', 'criticalAcks'].forEach(f => delete order[f]);
          } else {
            // Server copy wins for status/results/validation on existing
            // non-lab orders (stale or forged snapshots cannot reopen or
            // fabricate a finished study).
            const savedOrder = existing.data_json ? JSON.parse(existing.data_json) : {};
            order.status = existing.status;
            order.item = existing.item;
            order.type = existing.type;
            ['results', 'resultStatus', 'validatedAt', 'validatedBy', 'validatedById',
             'validatedByTitle', 'validatedByDisplay', 'enteredAt',
             'enteredBy', 'amendments', 'previousValidation', 'report', 'findings',
             'impression', 'comment', 'panelComment', 'deliveredAt', 'deliveredBy',
             'deliveryChannel', 'deliveryLog', 'awaitingDelivery',
             'rejection', 'recollectionOf', 'criticalAcks'].forEach(f => {
              if (Object.prototype.hasOwnProperty.call(savedOrder, f)) order[f] = savedOrder[f];
              else delete order[f];
            });
          }
          continue;
        }
        if (!existing) {
          [
            'resultStatus', 'results', 'panelComment', 'instrument', 'attachments',
            'paramAttachments', 'enteredAt', 'enteredBy', 'enteredById', 'submittedAt', 'submittedBy', 'submittedById', 'lastEditedById',
            'validatedAt', 'validatedBy', 'validatedById', 'validatedByTitle',
            'validatedByDisplay', 'rejectReason', 'rejectedAt', 'rejectedBy',
            'rejectedSnapshot', 'criticalAcks', 'auditTrail', 'amendments', 'amended',
            'amendmentReason', 'previousValidation', 'amendmentApprovedBy',
            'amendmentApprovedAt', 'adminApprovedAmendmentRequestId',
            'adminApprovedAmendmentBy', 'adminApprovedAmendmentAt',
            // v8.9.29 (A4)
            'comment', 'deliveredAt', 'deliveredBy', 'deliveryChannel',
            'deliveryLog', 'awaitingDelivery', 'rejection', 'recollectionOf'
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
          'paramAttachments', 'enteredAt', 'enteredBy', 'enteredById', 'submittedAt', 'submittedBy', 'submittedById', 'lastEditedById',
          'validatedAt', 'validatedBy', 'validatedById', 'validatedByTitle',
            'validatedByDisplay', 'rejectReason', 'rejectedAt', 'rejectedBy',
          'rejectedSnapshot', 'criticalAcks', 'auditTrail', 'amendments', 'amended',
          'amendmentReason', 'previousValidation', 'amendmentApprovedBy',
          'amendmentApprovedAt', 'adminApprovedAmendmentRequestId',
          'adminApprovedAmendmentBy', 'adminApprovedAmendmentAt',
          // v8.9.29 (A4): comment + delivery + rejection linkage are
          // server-owned; a patient save cannot forge/erase them.
          'comment', 'deliveredAt', 'deliveredBy', 'deliveryChannel',
          'deliveryLog', 'awaitingDelivery', 'rejection', 'recollectionOf'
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
      ) || (function () {
        // Visit exists server-side but not in the patient snapshot
        // (legacy/H7): the encounter row is still the server truth,
        // so payment/registration state is restored, not reset.
        const row = existingEncounterRows.find(r => r.visit_id === encounter.visitId);
        if (!row) return null;
        try { return JSON.parse(row.data_json || '{}'); } catch (e) { return {}; }
      })();
      // v8 CRITICAL FIX: payment state is server-owned. It changes only
      // through billing settlement / refund approval, never through a
      // patient-record save. Existing encounters restore the server copy;
      // new encounters start unpaid with an empty payment list.
      if (previousEncounter) {
        // v8.9.29 (A4/H7): who registered the visit is server-owned.
        // Restore it from the server snapshot (or the encounter row,
        // for visits registered before it reached the patient
        // snapshot) — a re-save/payment can neither forge nor erase it.
        const encRowForReg = existingEncounterRows.find(r => r.visit_id === encounter.visitId);
        const encRowData = encRowForReg && encRowForReg.data_json
          ? JSON.parse(encRowForReg.data_json) : {};
        for (const key of ['registeredBy', 'registeredById', 'registeredAt']) {
          const serverValue = previousEncounter[key] != null && previousEncounter[key] !== ''
            ? previousEncounter[key] : encRowData[key];
          if (serverValue != null && serverValue !== '') encounter[key] = serverValue;
          else delete encounter[key];
        }
        encounter.amountPaid = Number(previousEncounter.amountPaid) || 0;
        encounter.payments = Array.isArray(previousEncounter.payments)
          ? previousEncounter.payments : [];
        for (const key of ['paymentStatus', 'paymentMethod', 'paidAt', 'paidBy',
          'billingAdjustments', 'overpayment', 'ledgerManaged', 'createdAt']) {
          if (previousEncounter[key] != null) encounter[key] = previousEncounter[key];
          else delete encounter[key];
        }
        // Commission attribution locks once money has been collected,
        // and a requesting-doctor edit made through the dedicated
        // endpoint (v8.9.30, marked by requestingDoctorHistory) is
        // server-owned: a stale patient re-save cannot undo it.
        const doctorSource = (Array.isArray(encRowData.requestingDoctorHistory) &&
          encRowData.requestingDoctorHistory.length) ? encRowData : previousEncounter;
        const doctorLocked = (Number(previousEncounter.amountPaid) || 0) > 0 ||
          (Array.isArray(doctorSource.requestingDoctorHistory) &&
            doctorSource.requestingDoctorHistory.length > 0);
        if (doctorLocked) {
          for (const key of ['referringDoctorId', 'referringDoctorName', 'consultantId',
            'consultant', 'requestingDoctor', 'requestingDoctorHistory',
            'requestingDoctorUpdatedBy', 'requestingDoctorUpdatedAt']) {
            if (doctorSource[key] != null) encounter[key] = doctorSource[key];
            else delete encounter[key];
          }
          delete encounter.referringDoctor; delete encounter.doctor;
        }
      } else {
        encounter.amountPaid = 0;
        encounter.payments = [];
        encounter.paymentStatus = 'unpaid';
        encounter.ledgerManaged = true;
        encounter.createdAt = now;
        // v8.9.29 (A4): registration attribution is stamped by the
        // server from the signed-in user, never client-claimed.
        delete encounter.registeredBy; delete encounter.registeredById;
        delete encounter.registeredAt;
        delete encounter.paidAt; delete encounter.paidBy;
        delete encounter.paymentMethod; delete encounter.overpayment;
        delete encounter.billingAdjustments;
        if (encounter.referringDoctorId) {
          const rd = await db.prepare(
            'SELECT id, name FROM referring_doctors WHERE id = ? AND active = 1'
          ).get(encounter.referringDoctorId).catch(() => null);
          if (!rd) { delete encounter.referringDoctorId; }
        }
      }
      // Client cannot mark encounters/orders deleted (deletion-request
      // flow only); server deletion stamps are re-applied below.
      const serverDeletedEnc = deletedEncountersEarly.find(r => r.visit_id === encounter.visitId);
      if (!serverDeletedEnc) {
        delete encounter.deleted; delete encounter.deletedAt;
        delete encounter.deletedBy; delete encounter.deletionReason;
        if (encounter.status === 'Deleted') {
          encounter.status = (previousEncounter && previousEncounter.status) || 'Waiting';
        }
      }
      for (const order of encounter.orders || []) {
        const serverDeletedOrder = deletedOrdersEarly.find(r => r.id === order.id);
        if (!serverDeletedOrder) {
          delete order.deleted; delete order.deletedAt;
          delete order.deletedBy; delete order.deletionReason;
          if (order.status === 'deleted') order.status = 'Pending';
        }
        // Requesting clinician is server-attributed (existing preserved).
        const existingOrder = existingById.get(order.id);
        if (existingOrder) {
          const so = existingOrder.data_json ? JSON.parse(existingOrder.data_json) : {};
          if (so.requestedByStaffId) order.requestedByStaffId = so.requestedByStaffId;
          else delete order.requestedByStaffId;
        } else {
          delete order.requestedByStaffId;
        }
      }
      const repairs = await ensureEncounterCharges(encounter, previousEncounter);
      repairs.forEach(r => chargeRepairs.push({ patient: p, visitId: encounter.visitId, repair: r }));
    }

    // A stale browser copy must not bring a deleted record back.
    const deletedEncounters = existingEncounterRows.filter(r => r.deleted_at);
    const deletedOrders = existingOrders.filter(r => r.deleted_at);
    function restamp(target, r) {
      Object.assign(target, {
        deleted: true, deletedAt: r.deleted_at, deletedBy: r.deleted_by, deletionReason: r.delete_reason
      });
    }
    for (const encounter of p.encounters) {
      const gone = deletedEncounters.find(r => r.visit_id === encounter.visitId);
      if (gone) { encounter.status = 'Deleted'; restamp(encounter, gone); }
      for (const order of encounter.orders || []) {
        const goneOrder = deletedOrders.find(r => r.id === order.id);
        if (goneOrder) { order.status = 'deleted'; order.resultStatus = 'deleted'; restamp(order, goneOrder); }
      }
    }
    // v8.9.3: remember which orders are genuinely new (server-sanitised
    // above, deletion stamps re-applied) so their worklists can be
    // notified once the save commits — never on a rolled-back save.
    for (const encounter of p.encounters) {
      collectNewOrderBatches(p, encounter, existingById, newOrderBatches);
    }
    // Patient lifecycle is server-owned: status/merge fields change only
    // through deletion/merge workflows, never a record save.
    if (savedPatient) {
      p.status = savedPatient.status;
      p.mergedInto = savedPatient.merged_into || null;
      p.mergedAt = savedPatient.merged_at || null;
      p.mergedBy = savedPatient.merged_by || null;
      p.createdAt = savedPatient.created_at || previousPatient.createdAt || now;
      if (!p.admission && previousPatient.admission) p.admission = previousPatient.admission;
    } else {
      p.status = 'active';
      p.mergedInto = null; p.mergedAt = null; p.mergedBy = null;
      p.createdAt = now;
    }

    // v8.9.6: reserve every ID in this aggregate permanently, in the
    // same transaction as the save. resolveIds has already renumbered
    // any newcomer carrying a reserved/tombstoned ID, so what remains
    // is either brand new or this record's own ID being re-saved.
    await reservedIds.reserveId('patient', p.id, {
      ownerRef: p.createdAt || p.id, source: 'patient-save' });
    for (const enc of p.encounters || []) {
      await reservedIds.reserveId('visit', enc.visitId, {
        ownerRef: p.id, source: 'patient-save' });
      if (enc.invoiceNumber || enc.invoiceId) {
        await reservedIds.reserveId('invoice', enc.invoiceNumber || enc.invoiceId, {
          ownerRef: enc.visitId, source: 'patient-save' });
      }
      for (const o of enc.orders || []) {
        if (o.id) await reservedIds.reserveId('order', o.id, {
          ownerRef: p.id + '|' + enc.visitId, source: 'patient-save' });
        if (o.specimenId) await reservedIds.reserveId('specimen', o.specimenId, {
          ownerRef: p.id + '|' + enc.visitId, source: 'patient-save' });
      }
    }

    // v8.9.29 (H7): stamp registered-by on NEW visits BEFORE the
    // patient snapshot is written. It used to be stamped during the
    // child-row rebuild, after data_json was saved, so the patient
    // snapshot never carried it and the next save (e.g. payment)
    // erased it from the encounter too.
    const existingVisitIdsEarly = new Set(existingEncounterRows.map(r => r.visit_id));
    for (const enc of p.encounters || []) {
      if (!existingVisitIdsEarly.has(enc.visitId) && !enc.registeredBy) {
        enc.registeredBy = req.user.name;
        enc.registeredById = req.user.id;
        enc.registeredAt = enc.createdAt || now;
      }
    }
    const row = {
      id: p.id,
      full_name: p.fullName || '',
      preferred_name: p.preferredName || '',
      dob: p.dob || null,
      age_value: p.ageValue ?? null,
      age_unit: p.ageUnit || null,
      age_recorded_at: p.ageRecordedAt || null,
      dob_estimated: p.dobEstimated ? 1 : 0,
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
    if (!savedPatient) registered.push(p);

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

    // v8.9.18: remember which visits already existed so a re-save by
    // someone else never rewrites who registered the patient.
    const existingVisitIds = new Set((await db.prepare(
      'SELECT visit_id FROM encounters WHERE patient_id = ?').all(p.id)).map(r => r.visit_id));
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
      if (!existingVisitIds.has(enc.visitId) && !enc.registeredBy) {
        enc.registeredBy = req.user.name;
        enc.registeredById = req.user.id;
        enc.registeredAt = enc.createdAt || now;
      }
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
          (await reservedIds.allocateId('order', {
            ownerRef: p.id + '|' + enc.visitId, source: 'patient-save'
          })).id;
        o.id = orderId;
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

    // The rebuild above does not write these columns, so put them back.
    for (const r of deletedEncounters) {
      await db.prepare('UPDATE encounters SET deleted_at = ?, deleted_by = ?, delete_reason = ? WHERE visit_id = ?')
        .run(r.deleted_at, r.deleted_by, r.delete_reason, r.visit_id);
    }
    for (const r of deletedOrders) {
      await db.prepare('UPDATE orders SET deleted_at = ?, deleted_by = ?, delete_reason = ? WHERE id = ?')
        .run(r.deleted_at, r.deleted_by, r.delete_reason, r.id);
    }

    // Encounter status is server-derived from orders + imaging studies:
    // a stale snapshot saying Waiting must not reopen a completed visit.
    for (const enc of (p.encounters || [])) {
      if (enc && enc.visitId) await syncEncounterStatus(enc.visitId, now);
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

  if (!Array.isArray(list) || list.length > 100 || list.some(p => !p || !p.id)) {
    return res.status(400).json({ error: 'each patient must include an id (max 100 per save)' });
  }
  for (const p of list) {
    if (!isSafeId(p.id)) return res.status(400).json({ error: 'invalid patient id' });
    if (Array.isArray(p.encounters) && p.encounters.length > 200) {
      return res.status(400).json({ error: 'too many encounters' });
    }
    for (const enc of p.encounters || []) {
      if (!enc || !isSafeId(enc.visitId)) return res.status(400).json({ error: 'invalid visit id' });
      if (Array.isArray(enc.orders) && enc.orders.length > 200) {
        return res.status(400).json({ error: 'too many orders' });
      }
      for (const o of enc.orders || []) {
        if (o && o.id && !isSafeId(o.id)) return res.status(400).json({ error: 'invalid order id' });
      }
    }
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
    if (e.status) return res.status(e.status).json({ error: e.error || 'invalid_patient', message: e.message });
    console.error('[patients] save failed:', e);
    return res.status(500).json({ error: 'save_failed', message: 'Patient could not be saved. Nothing was changed.' });
  }

  for (const p of registered) {
    await writeAudit(req, 'patient.registered', {
      entity: 'patient', entityId: p.id, patientId: p.id, patientName: p.fullName
    });
  }
  for (const { patient, visitId, repair } of chargeRepairs) {
    await writeAudit(req, 'billing.duplicate_charge_repaired', {
      entity: 'encounter', entityId: visitId, visitId,
      patientId: patient.id, patientName: patient.fullName,
      after: repair,
      note: `Removed duplicate charge ${repair.item} GHS ${repair.amount.toFixed(2)} (${repair.chargeKey}); paid history unchanged`
    });
  }

  // v8.9.3: ping the worklists about genuinely new orders (grouped per
  // encounter, deduped per order set, actor excluded). Best-effort.
  for (const batch of newOrderBatches) {
    await notifyRoles(req, batch.roles, batch.note);
  }

  await writeAudit(req, 'patient.saved', {
    entity: 'patient',
    entityId: list.length === 1 ? list[0].id : (list.length + ' patients'),
    note: list.length === 1
      ? ('Saved patient ' + list[0].id)
      : ('Bulk save of ' + list.length + ' patients')
  });

  res.json({ ok: true, count: list.length, renamed });
});

/**
 * DELETE /api/patients/:id
 * Receptionist / billing / scientist / nurse: open a deletion *request*
 * (soft workflow). Admin still sees it under deletion requests and must
 * approve before status becomes 'deleted'.
 * Direct permanent soft-delete is only applied when an admin approves the
 * request (see deletion-requests performDeletion for entity_type=patient).
 */
router.delete('/:id', requireRole('admin', 'receptionist', 'billing', 'scientist', 'nurse'), async (req, res) => {
  const patientId = String(req.params.id || '').trim();
  if (!patientId) return res.status(400).json({ error: 'patient_id_required' });

  const patient = await db.prepare('SELECT id, full_name, status FROM patients WHERE id = ?').get(patientId);
  if (!patient) return res.status(404).json({ error: 'not_found' });
  if (patient.status === 'deleted') {
    return res.status(409).json({ error: 'already_deleted' });
  }

  const reason = String((req.body && req.body.reason) || req.query.reason || 'Patient deletion requested (e.g. refund / registration correction)').trim();
  const existing = await db.prepare(
    "SELECT id FROM deletion_requests WHERE entity_type = 'patient' AND entity_id = ? AND status = 'pending'"
  ).get(patientId);
  if (existing) {
    return res.status(409).json({
      error: 'already_pending',
      id: existing.id,
      message: 'A deletion request for this patient is already waiting for admin approval.'
    });
  }

  const refused = await checkDeletion({
    entity_type: 'patient', entity_id: patientId, patient_id: patientId,
    request_type: 'Delete patient record', reason
  });
  if (refused) return res.status(409).json(refused);

  const id = 'DRQ-' + uuid().slice(0, 12).toUpperCase();
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO deletion_requests
      (id, entity_type, entity_id, patient_id, patient_name, visit_id, department,
       request_type, reason, payload_json, requested_by_id, requested_by_name,
       requested_by_role, status, created_at)
    VALUES (?, 'patient', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(
    id, patientId, patientId, patient.full_name || null,
    req.user.department || 'Reception',
    'Delete patient record',
    reason,
    JSON.stringify({ previousStatus: patient.status || 'active' }),
    req.user.id, req.user.name, req.user.role, now
  );

  // Flag for front-desk visibility without removing clinical history yet
  try {
    await db.prepare(
      "UPDATE patients SET status = 'pending_deletion', updated_at = ? WHERE id = ?"
    ).run(now, patientId);
  } catch (e) {
    // status column accepts free text; ignore if constrained elsewhere
    console.warn('[patients] pending_deletion flag:', e.message);
  }

  await writeAudit(req, 'patient.deletion_requested', {
    entity: 'patient',
    entityId: patientId,
    patientId,
    patientName: patient.full_name,
    note: 'Deletion request ' + id + ' — awaiting admin approval · ' + reason
  });

  res.status(202).json({
    ok: true,
    pending: true,
    requestId: id,
    message: 'Deletion request submitted. An administrator must approve before the patient is removed from active lists.'
  });
});

module.exports = router;