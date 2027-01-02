// labcore-backend/routes/analytics.js
//
// Logistics analytics — aggregates diagnostics + pharmacy throughput and
// revenue across the given period, with per-doctor, per-department,
// per-discipline, per-test/study/drug, priority, modality, specimen,
// referral-source, day-of-week, demographic, payer, and payment-method
// breakdowns.
//
// Design notes
// ─────────────
// • Period filter uses the encounter date (falls back to created_at).
// • Billed = sum of billing line amounts on encounters in period.
// • Collected = sum of successful payments received in period.
// • Outstanding = billed − collected (never negative).
// • Deleted orders and deleted encounters are excluded from all counts.
// • Doctor attribution (operational table) = encounters.consultant.
// • Commission (admin only) = referring doctor, collected-only,
//   per-service rates, via utils/commission.js — same figures as the
//   Income Report. Billing/receptionist see logistics revenue without
//   commission (commission:null, fields also stripped by money-policy).
// • Cache for 60s per (from, to) pair so repeat requests are instant.

const express = require('express');
const db = require('../db');
const departments = require('../utils/departments');
const { requireAuth, requireRole } = require('../middleware/auth');
const commissionUtil = require('../utils/commission');

const router = express.Router();

/* =========================================================
   CACHE
   ========================================================= */
const CACHE_TTL_MS = 60 * 1000;
const cache = new Map();

function cacheKey(from, to) { return from + '|' + to; }
function cacheGet(from, to) {
  const entry = cache.get(cacheKey(from, to));
  if (!entry) return null;
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    cache.delete(cacheKey(from, to));
    return null;
  }
  return entry.data;
}
function cacheSet(from, to, data) {
  cache.set(cacheKey(from, to), { at: Date.now(), data });
  if (cache.size > 100) {
    const first = cache.keys().next().value;
    cache.delete(first);
  }
}

/* =========================================================
   HELPERS
   ========================================================= */
function parseDate(s) {
  if (!s) return null;
  const d = new Date(s + 'T00:00:00Z');
  return isNaN(d.getTime()) ? null : d;
}
function isoDate(d) { return d.toISOString().slice(0, 10); }
function hoursBetween(a, b) {
  if (!a || !b) return null;
  const ta = new Date(a).getTime(), tb = new Date(b).getTime();
  if (isNaN(ta) || isNaN(tb) || tb < ta) return null;
  return (tb - ta) / 3600000;
}
function mean(arr) {
  const v = arr.filter(x => typeof x === 'number' && !isNaN(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
function pct(n, d) { return d > 0 ? Math.round((n / d) * 1000) / 10 : 0; }
function dayOfWeek(d) {
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return names[new Date(d).getUTCDay()];
}
function ageGroupOf(dob) {
  if (!dob) return 'Unknown';
  const b = new Date(dob), t = new Date();
  if (isNaN(b.getTime())) return 'Unknown';
  let a = t.getFullYear() - b.getFullYear();
  const m = t.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && t.getDate() < b.getDate())) a--;
  if (a < 0) return 'Unknown';
  if (a <= 17) return '0–17';
  if (a <= 35) return '18–35';
  if (a <= 50) return '36–50';
  if (a <= 65) return '51–65';
  return '65+';
}
function modalityOf(itemName) {
  const n = String(itemName || '').toLowerCase();
  if (/mammogram|mammograph/.test(n)) return 'Mammogram';
  if (/mri|magnetic resonance/.test(n)) return 'MRI';
  if (/\bct\b|ct scan|computed tomography/.test(n)) return 'CT';
  if (/x-?ray|xray|radiograph/.test(n)) return 'X-Ray';
  if (/ultrasound|sonograph|doppler|echo/.test(n)) return 'Ultrasound';
  if (/fluoroscop/.test(n)) return 'Fluoroscopy';
  if (/pet\b/.test(n)) return 'PET';
  return 'Other';
}
function referralOf(locType) {
  const n = String(locType || '').toLowerCase();
  if (n === 'opd') return 'OPD';
  if (n === 'emergency') return 'Emergency';
  if (['ward', 'icu', 'hdu'].includes(n)) return 'Inpatient';
  if (n === 'theatre') return 'Theatre';
  if (n === 'daycase') return 'Day Case';
  if (n === 'review') return 'Review';
  return 'Unspecified';
}
function rxBucket(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'dispensed' || s === 'completed' || s === 'issued') return 'dispensed';
  if (s === 'cancelled' || s === 'rejected' || s === 'stopped') return 'cancelled';
  return 'pending';
}
function safeParse(s) { try { return JSON.parse(s); } catch (e) { return {}; } }
function round2(n) { return Math.round(Number(n) * 100) / 100; }
function roundAll(obj) {
  const out = {};
  Object.entries(obj).forEach(([k, v]) => { out[k] = typeof v === 'number' ? round2(v) : v; });
  return out;
}

/* =========================================================
   AGGREGATION
   ========================================================= */
async function getLogistics(fromStr, toStr) {
  const fromDate = parseDate(fromStr);
  const toDate   = parseDate(toStr);
  if (!fromDate || !toDate) throw Object.assign(new Error('invalid_dates'), { status: 400 });
  if (fromDate > toDate)   throw Object.assign(new Error('from_after_to'), { status: 400 });

  const fromIso = isoDate(fromDate);
  const toIso   = isoDate(toDate);
  const days = Math.round((toDate - fromDate) / 86400000) + 1;

  // ---- Load encounters in period ---------------------------------------
  const encounterRows = await db.prepare(`
    SELECT visit_id, patient_id, date, created_at, consultant, department,
           service, location_type, status, data_json
    FROM encounters
    WHERE COALESCE(date, substr(created_at, 1, 10)) BETWEEN ? AND ?
      AND status != 'Deleted'
      AND deleted_at IS NULL
      AND patient_id NOT IN (SELECT id FROM patients WHERE status = 'deleted')
  `).all(fromIso, toIso);

  // ---- Load orders for those encounters --------------------------------
  const visitIds = encounterRows.map(e => e.visit_id);
  let orders = [];
  if (visitIds.length) {
    const placeholders = visitIds.map(() => '?').join(',');
    orders = await db.prepare(`
      SELECT id, encounter_id, patient_id, type, item, priority, status,
             result_status, ordered_at, entered_at, validated_at, validated_by,
             specimen_id, data_json
      FROM orders
      WHERE encounter_id IN (${placeholders})
        AND status != 'deleted'
        AND (result_status IS NULL OR result_status != 'deleted')
    `).all(...visitIds);
  }

  // ---- Load successful payments in period ------------------------------
  const payments = await db.prepare(`
    SELECT id, patient_id, visit_id, amount, method, status, received_at, created_at, accounting_date
    FROM billing_payments
    WHERE status = 'successful'
      AND substr(COALESCE(accounting_date, received_at, created_at), 1, 10) BETWEEN ? AND ?
  `).all(fromIso, toIso);

  // ---- Load patients ----------------------------------------------------
  const patientIds = [...new Set(encounterRows.map(e => e.patient_id))];
  let patients = [];
  if (patientIds.length) {
    const ph = patientIds.map(() => '?').join(',');
    patients = await db.prepare(`
      SELECT id, full_name, sex, dob, payment_type, created_at
      FROM patients WHERE id IN (${ph})
    `).all(...patientIds);
  }
  const patientById = Object.fromEntries(patients.map(p => [p.id, p]));

  // ---- Build per-encounter billing aggregates --------------------------
  const orderTypeById = new Map(orders.map(o => [o.id, o.type]));
  const encounterBilling = {};
  encounterRows.forEach(e => {
    const data = e.data_json ? safeParse(e.data_json) : {};
    if (commissionUtil.isDeletedEncounter(data, e)) {
      encounterBilling[e.visit_id] = { consultBilled: 0, labBilled: 0, imagingBilled: 0, rxBilled: 0, otherBilled: 0, totalBilled: 0 };
      return;
    }
    let consultBilled = 0, labBilled = 0, imagingBilled = 0, rxBilled = 0, otherBilled = 0;
    commissionUtil.effectiveLines(data, orderTypeById).forEach(l => {
      const cat = String(l.category || '').toLowerCase();
      if (l.service === 'lab') labBilled += l.amount;
      else if (l.service === 'rad' || l.service === 'sono') imagingBilled += l.amount;
      else if (cat === 'pharmacy' || cat === 'rx' || String(l.chargeKey || '').startsWith('dispense')) rxBilled += l.amount;
      else consultBilled += l.amount;
    });
    encounterBilling[e.visit_id] = {
      consultBilled, labBilled, imagingBilled, rxBilled, otherBilled,
      totalBilled: consultBilled + labBilled + imagingBilled + rxBilled + otherBilled
    };
  });

  // ---- Per-encounter collected -----------------------------------------
  const encounterCollected = {};
  payments.forEach(p => {
    if (!p.visit_id) return;
    encounterCollected[p.visit_id] = (encounterCollected[p.visit_id] || 0) + (Number(p.amount) || 0);
  });

  // ---- TOTALS -----------------------------------------------------------
  const totals = {
    encounters: encounterRows.length,
    patients: patientIds.length,
    newPatients: patients.filter(p => {
      const created = String(p.created_at || '').slice(0, 10);
      return created >= fromIso && created <= toIso;
    }).length,
    consultsBilled: 0, consultsCollected: 0,
    labOrdersPlaced: 0, labValidated: 0, labPending: 0, labRejected: 0,
    labBilled: 0, labCollected: 0, labOutstanding: 0,
    imagingOrdered: 0, imagingCompleted: 0, imagingPending: 0, imagingRejected: 0,
    imagingBilled: 0, imagingCollected: 0, imagingOutstanding: 0,
    rxPrescribed: 0, rxDispensed: 0, rxPending: 0, rxCancelled: 0,
    rxBilled: 0, rxCollected: 0, rxOutstanding: 0,
    totalBilled: 0, totalCollected: 0, totalOutstanding: 0
  };
  totals.returnPatients = Math.max(0, totals.patients - totals.newPatients);

  const labTatArr = [], imgTatArr = [];

  // ---- Per-DOCTOR buckets ----------------------------------------------
  const doctorBuckets = {};
  function ensureDoctor(name, dept) {
    const key = name || 'Unassigned';
    if (!doctorBuckets[key]) {
      doctorBuckets[key] = {
        staffId: null, name: key, department: dept || '—',
        encounters: 0, patients: new Set(),
        consultsBilled: 0, consultsCollected: 0,
        labOrdered: 0, labValidated: 0, labBilled: 0, labCollected: 0,
        imagingOrdered: 0, imagingCompleted: 0, imagingBilled: 0, imagingCollected: 0,
        rxPrescribed: 0, rxDispensed: 0, rxBilled: 0, rxCollected: 0,
        totalBilled: 0, totalCollected: 0
      };
    }
    return doctorBuckets[key];
  }

  // ---- Per-DEPARTMENT buckets ------------------------------------------
  const deptBuckets = {};
  function ensureDept(name) {
    // v8.9.16: canonical departments (Radiology -> Radiography,
    // ultrasound -> Sonography); blank stays visible, not hidden.
    const key = departments.canonicalDepartment(name) || name || 'Needs sorting';
    if (!deptBuckets[key]) {
      deptBuckets[key] = {
        department: key,
        encounters: 0, patients: new Set(),
        labOrdered: 0, labValidated: 0,
        imagingOrdered: 0, imagingCompleted: 0,
        rxPrescribed: 0, rxDispensed: 0,
        totalBilled: 0, totalCollected: 0
      };
    }
    return deptBuckets[key];
  }

  // ---- Per-DAY buckets --------------------------------------------------
  const dayBuckets = {};
  for (let d = new Date(fromDate); d <= toDate; d.setUTCDate(d.getUTCDate() + 1)) {
    const k = isoDate(d);
    dayBuckets[k] = {
      date: k, encounters: 0, newPatients: 0,
      labOrdered: 0, labValidated: 0,
      imagingOrdered: 0, imagingCompleted: 0,
      rxPrescribed: 0, rxDispensed: 0,
      consultBilled: 0, labBilled: 0, imagingBilled: 0, rxBilled: 0,
      totalBilled: 0, totalCollected: 0
    };
  }

  // ---- Per-TEST / STUDY / DRUG buckets ---------------------------------
  const labTestBuckets = {};
  const imgStudyBuckets = {};
  const drugBuckets = {};
  const priorityBuckets = {
    STAT:    { priority: 'STAT',    labCount: 0, imagingCount: 0, rxCount: 0, labTat: [], imagingTat: [] },
    Urgent:  { priority: 'Urgent',  labCount: 0, imagingCount: 0, rxCount: 0, labTat: [], imagingTat: [] },
    Routine: { priority: 'Routine', labCount: 0, imagingCount: 0, rxCount: 0, labTat: [], imagingTat: [] }
  };
  const modalityBuckets = {};
  const specimenBuckets = {};
  const referralBuckets = {};
  const serviceBuckets = {};
  const methodBuckets = {};
  const ageBuckets = {};
  const sexBuckets = {};
  const payerBuckets = {};

  // ---- Walk encounters --------------------------------------------------
  for (const e of encounterRows) {
    const b = encounterBilling[e.visit_id] || { consultBilled: 0, labBilled: 0, imagingBilled: 0, rxBilled: 0, totalBilled: 0 };
    const collected = encounterCollected[e.visit_id] || 0;
    const patient = patientById[e.patient_id] || {};
    const doc = ensureDoctor(e.consultant, e.department);
    const dep = ensureDept(e.department ||
      departments.lineDepartment({ item: e.service || '' }, e, null));
    const dayKey = String(e.date || e.created_at || '').slice(0, 10);
    const day = dayBuckets[dayKey];

    // Collected allocated proportionally across disciplines (same rule
    // as commission), capped at the billed total.
    const cappedCollected = Math.min(collected, b.totalBilled);
    const alloc = part => b.totalBilled > 0 ? cappedCollected * (part / b.totalBilled) : 0;
    const labCollected = alloc(b.labBilled);
    const imagingCollected = alloc(b.imagingBilled);
    const rxCollected = alloc(b.rxBilled);
    const consultCollected = alloc(b.consultBilled);
    totals.labCollected += labCollected;
    totals.imagingCollected += imagingCollected;
    totals.rxCollected += rxCollected;

    doc.encounters++;
    doc.patients.add(e.patient_id);
    doc.consultsBilled += b.consultBilled;
    doc.labBilled += b.labBilled;
    doc.imagingBilled += b.imagingBilled;
    doc.rxBilled += b.rxBilled;
    doc.labCollected += labCollected;
    doc.imagingCollected += imagingCollected;
    doc.rxCollected += rxCollected;
    doc.totalBilled += b.totalBilled;
    doc.totalCollected += collected;
    doc.consultsCollected += consultCollected;

    dep.encounters++;
    dep.patients.add(e.patient_id);
    dep.totalBilled += b.totalBilled;
    dep.totalCollected += collected;

    if (day) {
      day.encounters++;
      day.consultBilled += b.consultBilled;
      day.labBilled += b.labBilled;
      day.imagingBilled += b.imagingBilled;
      day.rxBilled += b.rxBilled;
      day.totalBilled += b.totalBilled;
      day.totalCollected += collected;
    }

    totals.consultsBilled += b.consultBilled;
    totals.consultsCollected += consultCollected;
    totals.totalBilled += b.totalBilled;
    totals.totalCollected += collected;
    totals.labBilled += b.labBilled;
    totals.imagingBilled += b.imagingBilled;
    totals.rxBilled += b.rxBilled;

    const ag = ageGroupOf(patient.dob);
    if (!ageBuckets[ag]) ageBuckets[ag] = { ageGroup: ag, patients: new Set(), encounters: 0, labOrdered: 0, imagingOrdered: 0, rxPrescribed: 0, billed: 0, collected: 0 };
    ageBuckets[ag].patients.add(e.patient_id);
    ageBuckets[ag].encounters++;
    ageBuckets[ag].billed += b.totalBilled;
    ageBuckets[ag].collected += collected;

    const sx = patient.sex || 'Unknown';
    if (!sexBuckets[sx]) sexBuckets[sx] = { sex: sx, patients: new Set(), encounters: 0, labOrdered: 0, imagingOrdered: 0, rxPrescribed: 0, billed: 0, collected: 0 };
    sexBuckets[sx].patients.add(e.patient_id);
    sexBuckets[sx].encounters++;
    sexBuckets[sx].billed += b.totalBilled;
    sexBuckets[sx].collected += collected;

    const pt = patient.payment_type || 'Unknown';
    if (!payerBuckets[pt]) payerBuckets[pt] = { paymentType: pt, encounters: 0, billed: 0, collected: 0 };
    payerBuckets[pt].encounters++;
    payerBuckets[pt].billed += b.totalBilled;
    payerBuckets[pt].collected += collected;

    const ref = referralOf(e.location_type);
    if (!referralBuckets[ref]) referralBuckets[ref] = { source: ref, encounters: 0, labOrdered: 0, imagingOrdered: 0, rxPrescribed: 0, totalBilled: 0 };
    referralBuckets[ref].encounters++;
    referralBuckets[ref].totalBilled += b.totalBilled;

    const svc = e.service || 'Other';
    if (!serviceBuckets[svc]) serviceBuckets[svc] = { service: svc, count: 0, billed: 0, collected: 0 };
    serviceBuckets[svc].count++;
    serviceBuckets[svc].billed += b.totalBilled;
    serviceBuckets[svc].collected += collected;

    if (day && patient.created_at && String(patient.created_at).slice(0, 10) === dayKey) {
      day.newPatients++;
    }
  }

  // ---- Walk orders -----------------------------------------------------
  for (const o of orders) {
    const e = encounterRows.find(x => x.visit_id === o.encounter_id);
    if (!e) continue;
    const data = o.data_json ? safeParse(o.data_json) : {};
    const item = o.item || '';
    const priority = o.priority || 'Routine';
    const priorityBucket = priorityBuckets[priority] ||
      (priorityBuckets[priority] = { priority, labCount: 0, imagingCount: 0, rxCount: 0, labTat: [], imagingTat: [] });
    const dayKey = String(e.date || e.created_at || '').slice(0, 10);
    const day = dayBuckets[dayKey];
    const doc = ensureDoctor(e.consultant, e.department);
    // Order's own department: lab / Radiography / Sonography split.
    const dep = ensureDept(departments.lineDepartment(
      { item: o.item || '' }, e, o.type));

    if (o.type === 'Laboratory') {
      const validated = o.result_status === 'Validated' || o.status === 'Validated' || o.status === 'Completed';
      const rejected = o.result_status === 'Rejected' || o.status === 'Rejected';
      const tat = validated ? hoursBetween(o.ordered_at, o.validated_at) : null;
      if (tat != null) labTatArr.push(tat);

      totals.labOrdersPlaced++;
      if (validated) totals.labValidated++;
      else if (rejected) totals.labRejected++;
      else totals.labPending++;

      doc.labOrdered++;
      if (validated) doc.labValidated++;
      dep.labOrdered++;
      if (validated) dep.labValidated++;

      if (day) {
        day.labOrdered++;
        if (validated) day.labValidated++;
      }

      const ag = ageGroupOf((patientById[o.patient_id] || {}).dob);
      if (ageBuckets[ag]) ageBuckets[ag].labOrdered++;
      const sx = (patientById[o.patient_id] || {}).sex || 'Unknown';
      if (sexBuckets[sx]) sexBuckets[sx].labOrdered++;
      const ref = referralOf(e.location_type);
      if (referralBuckets[ref]) referralBuckets[ref].labOrdered++;

      priorityBucket.labCount++;
      if (tat != null) priorityBucket.labTat.push(tat);

      const testKey = item;
      if (!labTestBuckets[testKey]) {
        labTestBuckets[testKey] = {
          testName: item, code: data.code || '',
          department: e.department || '',
          specimenType: data.specimenType || '',
          ordered: 0, validated: 0, rejected: 0,
          billed: 0, collected: 0, tatSum: 0, tatN: 0,
          priorityMix: {}
        };
      }
      const tb = labTestBuckets[testKey];
      tb.ordered++;
      if (validated) tb.validated++;
      if (rejected) tb.rejected++;
      if (tat != null) { tb.tatSum += tat; tb.tatN++; }
      tb.priorityMix[priority] = (tb.priorityMix[priority] || 0) + 1;

      const spec = data.specimenType || data.specimen || 'Unknown';
      if (!specimenBuckets[spec]) specimenBuckets[spec] = { specimenType: spec, labCount: 0, tatSum: 0, tatN: 0, rejected: 0 };
      const sp = specimenBuckets[spec];
      sp.labCount++;
      if (tat != null) { sp.tatSum += tat; sp.tatN++; }
      if (rejected) sp.rejected++;
    } else if (o.type === 'Radiology' || o.type === 'Imaging' || o.type === 'Sonography') {
      const completed = o.status === 'Completed' || o.status === 'Validated';
      const rejected = o.status === 'Rejected';
      const tat = completed ? hoursBetween(o.ordered_at, o.validated_at) : null;
      if (tat != null) imgTatArr.push(tat);

      totals.imagingOrdered++;
      if (completed) totals.imagingCompleted++;
      else if (rejected) totals.imagingRejected++;
      else totals.imagingPending++;

      doc.imagingOrdered++;
      if (completed) doc.imagingCompleted++;
      dep.imagingOrdered++;
      if (completed) dep.imagingCompleted++;

      if (day) {
        day.imagingOrdered++;
        if (completed) day.imagingCompleted++;
      }

      const ag = ageGroupOf((patientById[o.patient_id] || {}).dob);
      if (ageBuckets[ag]) ageBuckets[ag].imagingOrdered++;
      const sx = (patientById[o.patient_id] || {}).sex || 'Unknown';
      if (sexBuckets[sx]) sexBuckets[sx].imagingOrdered++;
      const ref = referralOf(e.location_type);
      if (referralBuckets[ref]) referralBuckets[ref].imagingOrdered++;

      priorityBucket.imagingCount++;
      if (tat != null) priorityBucket.imagingTat.push(tat);

      const studyKey = item;
      if (!imgStudyBuckets[studyKey]) {
        imgStudyBuckets[studyKey] = {
          studyName: item,
          modality: modalityOf(item),
          ordered: 0, completed: 0, rejected: 0,
          billed: 0, collected: 0, tatSum: 0, tatN: 0,
          priorityMix: {}
        };
      }
      const ib = imgStudyBuckets[studyKey];
      ib.ordered++;
      if (completed) ib.completed++;
      if (rejected) ib.rejected++;
      if (tat != null) { ib.tatSum += tat; ib.tatN++; }
      ib.priorityMix[priority] = (ib.priorityMix[priority] || 0) + 1;

      const mod = ib.modality;
      if (!modalityBuckets[mod]) modalityBuckets[mod] = { modality: mod, studyCount: 0, billed: 0, collected: 0 };
      modalityBuckets[mod].studyCount++;
    } else if (o.type === 'Pharmacy') {
      const bucket = rxBucket(o.status);
      totals.rxPrescribed++;
      if (bucket === 'dispensed') totals.rxDispensed++;
      else if (bucket === 'cancelled') totals.rxCancelled++;
      else totals.rxPending++;

      doc.rxPrescribed++;
      if (bucket === 'dispensed') doc.rxDispensed++;
      dep.rxPrescribed++;
      if (bucket === 'dispensed') dep.rxDispensed++;

      if (day) {
        day.rxPrescribed++;
        if (bucket === 'dispensed') day.rxDispensed++;
      }

      const ag = ageGroupOf((patientById[o.patient_id] || {}).dob);
      if (ageBuckets[ag]) ageBuckets[ag].rxPrescribed++;
      const sx = (patientById[o.patient_id] || {}).sex || 'Unknown';
      if (sexBuckets[sx]) sexBuckets[sx].rxPrescribed++;
      const ref = referralOf(e.location_type);
      if (referralBuckets[ref]) referralBuckets[ref].rxPrescribed++;

      priorityBucket.rxCount++;

      const drugKey = item;
      if (!drugBuckets[drugKey]) {
        drugBuckets[drugKey] = {
          drugName: item,
          prescribed: 0, dispensed: 0, cancelled: 0,
          billed: 0, collected: 0, qtySum: 0, qtyN: 0
        };
      }
      const db_ = drugBuckets[drugKey];
      db_.prescribed++;
      if (bucket === 'dispensed') db_.dispensed++;
      if (bucket === 'cancelled') db_.cancelled++;
      const qty = Number(data.qty) || 0;
      if (qty > 0) { db_.qtySum += qty; db_.qtyN++; }
    }
  }

  // ---- Allocate billed revenue per order (even split by discipline) ----
  const billedByDiscipline = { Laboratory: {}, Imaging: {}, Pharmacy: {} };
  for (const e of encounterRows) {
    const b = encounterBilling[e.visit_id] || {};
    const encOrders = orders.filter(o => o.encounter_id === e.visit_id);
    const labOrders = encOrders.filter(o => o.type === 'Laboratory');
    const imgOrders = encOrders.filter(o => ['Radiology','Imaging','Sonography'].includes(o.type));
    const rxOrders = encOrders.filter(o => o.type === 'Pharmacy');
    const perLab = labOrders.length ? b.labBilled / labOrders.length : 0;
    const perImg = imgOrders.length ? b.imagingBilled / imgOrders.length : 0;
    const perRx = rxOrders.length ? b.rxBilled / rxOrders.length : 0;
    labOrders.forEach(o => {
      const k = o.item;
      billedByDiscipline.Laboratory[k] = (billedByDiscipline.Laboratory[k] || 0) + perLab;
    });
    imgOrders.forEach(o => {
      const k = o.item;
      billedByDiscipline.Imaging[k] = (billedByDiscipline.Imaging[k] || 0) + perImg;
    });
    rxOrders.forEach(o => {
      const k = o.item;
      billedByDiscipline.Pharmacy[k] = (billedByDiscipline.Pharmacy[k] || 0) + perRx;
    });
  }
  Object.entries(labTestBuckets).forEach(([k, v]) => { v.billed = billedByDiscipline.Laboratory[k] || 0; });
  Object.entries(imgStudyBuckets).forEach(([k, v]) => { v.billed = billedByDiscipline.Imaging[k] || 0; });
  Object.entries(drugBuckets).forEach(([k, v]) => { v.billed = billedByDiscipline.Pharmacy[k] || 0; });
  Object.entries(modalityBuckets).forEach(([k]) => {
    modalityBuckets[k].billed = Object.values(imgStudyBuckets)
      .filter(s => s.modality === k)
      .reduce((sum, s) => sum + s.billed, 0);
  });

  // ---- Collected per method -------------------------------------------
  payments.forEach(p => {
    const m = p.method || 'Unknown';
    if (!methodBuckets[m]) methodBuckets[m] = { method: m, count: 0, collected: 0 };
    methodBuckets[m].count++;
    methodBuckets[m].collected += Number(p.amount) || 0;
  });

  // ---- Outstanding + TAT averages --------------------------------------
  totals.labOutstanding = Math.max(0, totals.labBilled - totals.labCollected);
  totals.imagingOutstanding = Math.max(0, totals.imagingBilled - totals.imagingCollected);
  totals.rxOutstanding = Math.max(0, totals.rxBilled - totals.rxCollected);
  totals.totalOutstanding = Math.max(0, totals.totalBilled - totals.totalCollected);
  totals.labAvgTatHours = mean(labTatArr);
  totals.imagingAvgTatHours = mean(imgTatArr);

  // ---- Assemble outputs ------------------------------------------------
  const byDoctor = Object.values(doctorBuckets).map(d => ({
    staffId: d.staffId,
    name: d.name,
    department: d.department,
    encounters: d.encounters,
    patients: d.patients.size,
    consultsBilled: round2(d.consultsBilled),
    consultsCollected: round2(d.consultsCollected),
    labOrdered: d.labOrdered,
    labValidated: d.labValidated,
    labBilled: round2(d.labBilled),
    labCollected: round2(d.labCollected),
    imagingOrdered: d.imagingOrdered,
    imagingCompleted: d.imagingCompleted,
    imagingBilled: round2(d.imagingBilled),
    imagingCollected: round2(d.imagingCollected),
    rxPrescribed: d.rxPrescribed,
    rxDispensed: d.rxDispensed,
    rxBilled: round2(d.rxBilled),
    rxCollected: round2(d.rxCollected),
    totalBilled: round2(d.totalBilled),
    totalCollected: round2(d.totalCollected),
    shareOfTotal: pct(d.totalBilled, totals.totalBilled)
  })).sort((a, b) => b.totalBilled - a.totalBilled);

  const byDepartment = Object.values(deptBuckets).map(d => ({
    department: d.department,
    encounters: d.encounters,
    patients: d.patients.size,
    labOrdered: d.labOrdered,
    labValidated: d.labValidated,
    imagingOrdered: d.imagingOrdered,
    imagingCompleted: d.imagingCompleted,
    rxPrescribed: d.rxPrescribed,
    rxDispensed: d.rxDispensed,
    totalBilled: round2(d.totalBilled),
    totalCollected: round2(d.totalCollected),
    outstanding: round2(Math.max(0, d.totalBilled - d.totalCollected)),
    shareOfTotal: pct(d.totalBilled, totals.totalBilled)
  })).sort((a, b) => b.totalBilled - a.totalBilled);

  const byDay = Object.values(dayBuckets).map(d => ({
    date: d.date,
    encounters: d.encounters,
    newPatients: d.newPatients,
    labOrdered: d.labOrdered,
    labValidated: d.labValidated,
    imagingOrdered: d.imagingOrdered,
    imagingCompleted: d.imagingCompleted,
    rxPrescribed: d.rxPrescribed,
    rxDispensed: d.rxDispensed,
    consultBilled: round2(d.consultBilled),
    labBilled: round2(d.labBilled),
    imagingBilled: round2(d.imagingBilled),
    rxBilled: round2(d.rxBilled),
    totalBilled: round2(d.totalBilled),
    totalCollected: round2(d.totalCollected)
  })).sort((a, b) => a.date.localeCompare(b.date));

  const byLabTest = Object.values(labTestBuckets).map(t => ({
    testName: t.testName,
    code: t.code,
    department: t.department,
    specimenType: t.specimenType,
    ordered: t.ordered,
    validated: t.validated,
    rejected: t.rejected,
    billed: round2(t.billed),
    collected: round2(t.collected || 0),
    avgTatHours: t.tatN ? round2(t.tatSum / t.tatN) : null,
    priorityMix: t.priorityMix
  })).sort((a, b) => b.ordered - a.ordered).slice(0, 50);

  const byImagingStudy = Object.values(imgStudyBuckets).map(s => ({
    studyName: s.studyName,
    modality: s.modality,
    ordered: s.ordered,
    completed: s.completed,
    rejected: s.rejected,
    billed: round2(s.billed),
    collected: round2(s.collected || 0),
    avgTatHours: s.tatN ? round2(s.tatSum / s.tatN) : null,
    priorityMix: s.priorityMix
  })).sort((a, b) => b.ordered - a.ordered).slice(0, 50);

  const byDrug = Object.values(drugBuckets).map(d => ({
    drugName: d.drugName,
    prescribed: d.prescribed,
    dispensed: d.dispensed,
    cancelled: d.cancelled,
    billed: round2(d.billed),
    collected: round2(d.collected || 0),
    avgQtyPerRx: d.qtyN ? round2(d.qtySum / d.qtyN) : null
  })).sort((a, b) => b.prescribed - a.prescribed).slice(0, 50);

  const byPriority = Object.values(priorityBuckets).map(p => ({
    priority: p.priority,
    labCount: p.labCount,
    imagingCount: p.imagingCount,
    rxCount: p.rxCount,
    labAvgTat: p.labTat.length ? round2(mean(p.labTat)) : null,
    imagingAvgTat: p.imagingTat.length ? round2(mean(p.imagingTat)) : null
  }));

  const byModality = Object.values(modalityBuckets).map(m => ({
    modality: m.modality,
    studyCount: m.studyCount,
    billed: round2(m.billed),
    collected: round2(m.collected || 0)
  })).sort((a, b) => b.studyCount - a.studyCount);

  const bySpecimenType = Object.values(specimenBuckets).map(s => ({
    specimenType: s.specimenType,
    labCount: s.labCount,
    avgTatHours: s.tatN ? round2(s.tatSum / s.tatN) : null,
    rejectionPct: pct(s.rejected, s.labCount)
  })).sort((a, b) => b.labCount - a.labCount);

  const byReferralSource = Object.values(referralBuckets).map(r => ({
    source: r.source,
    encounters: r.encounters,
    labOrdered: r.labOrdered,
    imagingOrdered: r.imagingOrdered,
    rxPrescribed: r.rxPrescribed,
    totalBilled: round2(r.totalBilled)
  })).sort((a, b) => b.encounters - a.encounters);

  const dowBuckets = {};
  Object.values(dayBuckets).forEach(d => {
    const name = dayOfWeek(d.date);
    if (!dowBuckets[name]) dowBuckets[name] = { day: name, encounters: 0, labOrdered: 0, imagingOrdered: 0, rxPrescribed: 0, billed: 0, collected: 0 };
    const b = dowBuckets[name];
    b.encounters += d.encounters;
    b.labOrdered += d.labOrdered;
    b.imagingOrdered += d.imagingOrdered;
    b.rxPrescribed += d.rxPrescribed;
    b.billed += d.totalBilled;
    b.collected += d.totalCollected;
  });
  const dayOrder = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  const byDayOfWeek = dayOrder
    .filter(d => dowBuckets[d])
    .map(d => Object.assign({}, dowBuckets[d], { billed: round2(dowBuckets[d].billed), collected: round2(dowBuckets[d].collected) }));

  const byAgeGroup = Object.values(ageBuckets).map(a => ({
    ageGroup: a.ageGroup,
    patients: a.patients.size,
    encounters: a.encounters,
    labOrdered: a.labOrdered,
    imagingOrdered: a.imagingOrdered,
    rxPrescribed: a.rxPrescribed,
    billed: round2(a.billed),
    collected: round2(a.collected)
  }));

  const bySex = Object.values(sexBuckets).map(s => ({
    sex: s.sex,
    patients: s.patients.size,
    encounters: s.encounters,
    labOrdered: s.labOrdered,
    imagingOrdered: s.imagingOrdered,
    rxPrescribed: s.rxPrescribed,
    billed: round2(s.billed),
    collected: round2(s.collected)
  }));

  const byPayerType = Object.values(payerBuckets).map(p => ({
    paymentType: p.paymentType,
    encounters: p.encounters,
    billed: round2(p.billed),
    collected: round2(p.collected)
  }));

  const byPaymentMethod = Object.values(methodBuckets).map(m => ({
    method: m.method,
    count: m.count,
    collected: round2(m.collected)
  })).sort((a, b) => b.collected - a.collected);

  // v8.9.13: named byServiceType, NOT byService — money-policy strips
  // any 'byService' key as commission data, which deleted this array
  // for receptionists and crashed Logistics ("reading 'length'").
  const byServiceType = Object.values(serviceBuckets).map(s => ({
    service: s.service,
    count: s.count,
    billed: round2(s.billed),
    collected: round2(s.collected)
  })).sort((a, b) => b.count - a.count);

  return {
    period: { from: fromIso, to: toIso, days },
    totals: roundAll(totals),
    byDay,
    byDoctor,
    byDepartment,
    byLabTest,
    byImagingStudy,
    byDrug,
    byPriority,
    byModality,
    bySpecimenType,
    byReferralSource,
    byDayOfWeek,
    byAgeGroup,
    bySex,
    byPayerType,
    byPaymentMethod,
    byServiceType
  };
}

/* =========================================================
   ROUTES
   ========================================================= */
// v8.9.47: exact-shift individual analytics. Registration cohort is
// [start,end) by registered-by; collected money reuses Shift Close
// totals for the same collector/period, so Analytics, Income users
// breakdown and the signed Z-report reconcile. Self or admin only.
router.get('/person', requireAuth, async (req, res, next) => {
  try {
    const dayClose = require('../utils/day-close');
    const staffId = String(req.query.staffId || req.user.id);
    const isAdmin = dayClose.isAdminActor(req.user);
    if (!isAdmin && staffId !== String(req.user.id)) {
      return res.status(403).json({
        error: 'own_analytics_only',
        message: 'You can only view your own shift analytics. Ask an administrator to view another person.'
      });
    }
    const person = await db.prepare(
      'SELECT id, name, role, department, status FROM staff WHERE id = ?'
    ).get(staffId);
    if (!person) {
      return res.status(404).json({ error: 'staff_not_found', message: 'That staff member was not found.' });
    }
    const period = dayClose.parsePeriod(req.query.start, req.query.end, { allowFuture: true });
    const preview = await dayClose.previewPeriod(period.start, period.end, {
      actor: req.user, collectorId: staffId
    }).catch(async err => {
      // previewPeriod refuses future ends; analytics may look ahead.
      if (err && err.error === 'future_period') {
        const scope = await dayClose.resolveScope(req.user, staffId);
        return { totals: await dayClose.getPeriodTotals(period, scope), overlaps: [] };
      }
      throw err;
    });
    const totals = preview.totals || {};
    const encRows = await db.prepare(`
      SELECT e.visit_id, e.patient_id, e.department, e.service, e.status,
             e.created_at, e.data_json, p.full_name
        FROM encounters e JOIN patients p ON p.id = e.patient_id
       WHERE e.deleted_at IS NULL
         AND COALESCE(e.created_at, e.date) >= ?
         AND COALESCE(e.created_at, e.date) < ?
       ORDER BY COALESCE(e.created_at, e.date), e.visit_id
    `).all(period.start, period.end);
    const mine = encRows.filter(row => {
      const enc = safeParse(row.data_json || '{}');
      return String(enc.registeredById || '') === staffId ||
        (!enc.registeredById && String(enc.registeredBy || '') === person.name);
    });
    const visitIds = mine.map(r => r.visit_id);
    const paidByVisit = {};
    if (visitIds.length) {
      const marks = visitIds.map(() => '?').join(',');
      const pays = await db.prepare(`
        SELECT visit_id, amount, status, refunded_amount, received_at
          FROM billing_payments WHERE visit_id IN (${marks})
      `).all(...visitIds);
      pays.forEach(pay => {
        const status = String(pay.status || '').toLowerCase();
        const settled = status === 'successful' || status === 'completed' ||
          (status === 'voided' && pay.received_at);
        if (!settled) return;
        paidByVisit[pay.visit_id] = (paidByVisit[pay.visit_id] || 0) +
          (Number(pay.amount) || 0) - (Number(pay.refunded_amount) || 0);
      });
    }
    const byDepartment = {};
    const byStatus = {};
    let billed = 0, paidToDate = 0, requests = 0, cancelledRequests = 0;
    const rows = mine.map(row => {
      const enc = safeParse(row.data_json || '{}');
      const lines = (Array.isArray(enc.billing) ? enc.billing : [])
        .filter(l => l && !l.voided);
      const orders = Array.isArray(enc.orders) ? enc.orders : [];
      const rowBilled = round2(lines.reduce(
        (s, l) => s + (Number(l.amount != null ? l.amount : l.unitPrice) || 0), 0));
      const discount = round2(Number(enc.discount != null ? enc.discount : enc.discountAmount) || 0);
      const netBilled = round2(Math.max(0, rowBilled - discount));
      const paid = round2(paidByVisit[row.visit_id] || 0);
      const balance = round2(Math.max(0, netBilled - paid));
      const status = netBilled <= 0.001 ? 'No charge'
        : balance <= 0.001 ? 'Paid' : paid > 0.001 ? 'Partial' : 'Unpaid';
      billed += netBilled; paidToDate += paid;
      byStatus[status] = (byStatus[status] || 0) + 1;
      const reqs = lines.length ? lines.map(l => ({
        item: l.item || 'Item', department: l.department || row.department || '',
        price: round2(l.amount != null ? l.amount : l.unitPrice)
      })) : orders.filter(o => o && !o.deleted).map(o => ({
        item: o.item || 'Test', department: o.department || row.department || '', price: 0
      }));
      reqs.forEach(q => {
        requests++;
        const dept = q.department || 'Not recorded';
        byDepartment[dept] = byDepartment[dept] || { department: dept, requests: 0, billed: 0 };
        byDepartment[dept].requests++;
        byDepartment[dept].billed = round2(byDepartment[dept].billed + q.price);
      });
      cancelledRequests += orders.filter(o => o &&
        String(o.status || '').toLowerCase() === 'cancelled').length;
      return {
        visitId: row.visit_id, patientId: row.patient_id,
        patientName: row.full_name || '', registeredAt: row.created_at,
        registeredBy: enc.registeredBy || person.name,
        departments: Array.from(new Set(reqs.map(q => q.department).filter(Boolean))),
        requests: reqs, billed: netBilled, paidToDate: paid,
        balance, billingStatus: status
      };
    });
    const closes = (await dayClose.listCloses(100, req.user))
      .filter(c => String(c.collectorId || '') === staffId &&
        dayClose.parseInstant(c.periodStart) < period.endMs &&
        dayClose.parseInstant(c.periodEnd) > period.startMs);
    const byMethod = {};
    (totals.byMethod || []).forEach(m => {
      byMethod[m.method] = { gross: round2(m.gross), refunds: round2(m.refunds), net: round2(m.net) };
    });
    res.json({
      person: { id: person.id, name: person.name, role: person.role,
        department: person.department || '', status: person.status },
      period: { start: period.start, end: period.end,
        startLocal: period.startLocal, endLocal: period.endLocal,
        timezone: period.timezone, label: period.label },
      registrations: {
        visits: rows.length,
        patients: new Set(rows.map(r => r.patientId)).size,
        requests, cancelledRequests,
        billed: round2(billed), paidToDate: round2(paidToDate),
        outstanding: round2(Math.max(0, billed - paidToDate)),
        byDepartment: Object.values(byDepartment),
        byStatus, rows
      },
      collected: {
        gross: round2(totals.grossTotal), refunds: round2(totals.refundsTotal),
        net: round2(totals.expectedTotal), byMethod,
        paymentCount: (totals.payments || []).length,
        refundCount: (totals.refundRows || []).length,
        payments: totals.payments || [], refundRows: totals.refundRows || []
      },
      shiftCloses: closes
    });
  } catch (err) { next(err); }
});

router.get('/me', requireAuth, async (req, res) => {
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const isDate = value => {
    if (!datePattern.test(value)) return false;
    const date = new Date(value + 'T00:00:00Z');
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  if (!isDate(from) || !isDate(to)) {
    return res.status(400).json({ error: 'invalid_date_range', message: 'Provide valid from and to dates.' });
  }
  if (from > to) return res.status(400).json({ error: 'from_after_to' });

  const rangeStart = from + 'T00:00:00.000Z';
  const rangeEnd = to + 'T23:59:59.999Z';
  const staffId = req.user.id;
  try {
    // Real audit rows carry staff_id; older rows may only hold the person's
    // NAME (or id) in by_name, so match either without double-counting.
    const rows = await db.prepare(`
      SELECT event, at, entity_id, panel, test, after_json
      FROM audit_log
      WHERE (staff_id = ? OR (staff_id IS NULL AND by_name IN (?, ?))) AND at >= ? AND at <= ?
      ORDER BY at DESC
    `).all(staffId, req.user.name || staffId, staffId, rangeStart, rangeEnd);

    // metric -> does this log row count towards it?
    const studyStatus = r => r.event === 'imaging.study.status_changed' ? safeParse(r.after_json || '{}').status : null;
    const METRICS = {
      testsEntered: r => ['lab.result.preliminary', 'lab.result.submitted'].includes(r.event),
      resultsValidated: r => r.event === 'lab.result.validated',
      amendments: r => ['lab.result.amendment.started', 'lab.result.change.requested',
        'lab.result.change.authorized', 'imaging.report.amended'].includes(r.event),
      reportsPrinted: r => ['report.printed', 'report.sent', 'report_collected'].includes(r.event),
      patientsRegistered: r => r.event === 'patient.registered',
      receiptsPrinted: r => r.event === 'receipt.printed' || r.event === 'receipt.reprinted',
      paymentsTaken: r => r.event === 'bill.paid' || r.event === 'bill.partial_payment',
      claimsProcessed: r => String(r.event).startsWith('bill.insurance_claim_'),
      studiesAcquired: r => studyStatus(r) === 'Acquired',
      studiesReported: r => ['Reported', 'Released'].includes(studyStatus(r)) || r.event === 'imaging.report.released'
    };
    // These count things, not clicks: saving the same test twice is still one test.
    const ONCE = ['testsEntered', 'studiesAcquired', 'studiesReported'];

    const totals = { actions: rows.length };
    const days = new Map();
    Object.keys(METRICS).forEach(k => { totals[k] = 0; });
    const seen = new Set();
    const seenDay = new Set();
    const panelMap = new Map();
    rows.forEach(r => {
      const day = String(r.at).slice(0, 10);
      if (!days.has(day)) days.set(day, { day });
      const d = days.get(day);
      Object.keys(METRICS).forEach(k => {
        if (!METRICS[k](r)) return;
        const key = k + '|' + r.entity_id;
        if (!ONCE.includes(k) || !seen.has(key)) { totals[k]++; seen.add(key); }
        if (!ONCE.includes(k) || !seenDay.has(day + key)) { d[k] = (d[k] || 0) + 1; seenDay.add(day + key); }
      });
      if (r.panel && (METRICS.testsEntered(r) || METRICS.resultsValidated(r))) {
        if (!panelMap.has(r.panel)) panelMap.set(r.panel, { panel: r.panel, ids: new Set(), validated: 0 });
        const p = panelMap.get(r.panel);
        if (METRICS.testsEntered(r)) p.ids.add(r.entity_id);
        if (METRICS.resultsValidated(r)) p.validated++;
      }
    });

    res.json({
      profile: {
        id: staffId,
        name: req.user.name,
        role: req.user.role,
        department: req.user.department || '',
        email: req.user.email || ''
      },
      period: { from, to },
      totals,
      daily: Array.from(days.values()).sort((a, b) => a.day.localeCompare(b.day)),
      panels: Array.from(panelMap.values())
        .map(p => ({ panel: p.panel, entered: p.ids.size, validated: p.validated }))
        .sort((a, b) => b.entered - a.entered || a.panel.localeCompare(b.panel)).slice(0, 20),
      recent: rows.filter(r => !String(r.event).startsWith('session.')).slice(0, 12)
        .map(r => ({ event: r.event, at: r.at, panel: r.panel || '', test: r.test || '' }))
    });
  } catch (error) {
    console.error('[analytics] personal analytics failed:', error);
    res.status(500).json({ error: 'personal_analytics_failed' });
  }
});

// v8.9.18: every department sees its OWN logistics. Admin/billing/
// receptionist (front desk) see the whole flow; clinical roles are
// scoped server-side to their department with money stripped.
router.use(requireAuth);

const LOGISTICS_SCOPE = {
  scientist: ['Laboratory'],
  lab_manager: ['Laboratory'],
  radiographer: ['Radiography'],
  sonographer: ['Sonography'],
  radiologist: ['Radiography', 'Sonography']
};
const MONEY_KEY = /billed|collected|outstanding|revenue|shareoftotal|commission|amount|price/i;
function stripMoney(value) {
  if (Array.isArray(value)) return value.map(stripMoney);
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach(k => { if (!MONEY_KEY.test(k)) out[k] = stripMoney(value[k]); });
    return out;
  }
  return value;
}
function scopeLogistics(data, user) {
  const role = user.role;
  if (['admin', 'billing', 'receptionist'].includes(role) || user.hasAdminPower === true) {
    return Object.assign({}, data, { scope: { departments: 'all' } });
  }
  let allowed = LOGISTICS_SCOPE[role];
  if (!allowed && user.department) {
    const canon = departments.canonicalDepartment(user.department);
    allowed = canon ? [canon] : [];
  }
  if (!allowed) allowed = [];
  const inScope = name => allowed.includes(departments.canonicalDepartment(name) || name);
  const scoped = Object.assign({}, data, {
    byDepartment: (data.byDepartment || []).filter(d => inScope(d.department)),
    byLabTest: allowed.includes('Laboratory') ? (data.byLabTest || []) : [],
    byImagingStudy: (data.byImagingStudy || []).filter(s =>
      inScope(departments.imagingDepartment(s.studyName, s) || '')),
    byDrug: allowed.includes('Pharmacy') ? (data.byDrug || []) : [],
    byDoctor: [],
    byPayerType: [],
    byPaymentMethod: [],
    byServiceType: (data.byServiceType || []).filter(s => inScope(s.service)),
    scope: { departments: allowed }
  });
  return stripMoney(scoped);
}

router.get('/logistics', async (req, res) => {
  const from = String(req.query.from || '').trim();
  const to   = String(req.query.to   || '').trim();
  if (!from || !to) return res.status(400).json({ error: 'from_and_to_required' });
  try {
    let data = cacheGet(from, to);
    if (!data) {
      data = await getLogistics(from, to);
      cacheSet(from, to, data);
    }
    if (req.user.role === 'admin' || req.user.hasAdminPower === true) {
      const comm = await commissionUtil.computeIncome({ from, to });
      return res.json(Object.assign({}, data, {
        commission: {
          rates: comm.rates,
          doctors: comm.doctors,
          walkIn: comm.walkIn,
          accruedInPeriod: comm.commission.accruedInPeriod,
          totalDue: comm.commission.totalDue,
          byService: comm.commission.byService
        }
      }));
    }
    return res.json(Object.assign({}, scopeLogistics(data, req.user), { commission: null }));
  } catch (e) {
    console.error('[analytics] logistics failed:', e);
    res.status(e.status || 500).json({ error: e.message || 'logistics_failed' });
  }
});

module.exports = router;