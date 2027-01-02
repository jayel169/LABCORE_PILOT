// utils/commission.js
// ============================================================
// Server-side income + referring-doctor commission (v6).
//
// Replaces the browser-localStorage maths that used to live in
// income-report.html / reports.html (labcore_service_commission,
// labcore_commission_payouts, labcore_referring_doctors), which was
// per-browser, billed-based (unpaid visits accrued commission),
// double-counted walk-ins in service totals, never reduced the due
// amount after "mark paid", and was not audit-logged.
//
// ALLOCATION RULE (the one rule, used by Income Report AND Logistics):
//   Commission accrues only on money actually COLLECTED (successful
//   billing_payments; legacy encounters with amountPaid but no payment
//   rows count as collected on their paidAt/encounter date).
//   Each collected amount is allocated across the visit's bill lines
//   PROPORTIONALLY to each line's share of the billed total, then each
//   line's allocated collected amount earns commission at its service
//   rate (lab / rad / sono; other lines earn none). So a half-paid
//   mixed bill accrues half of each service's commission, and the
//   unpaid remainder accrues nothing until it is collected.
//   A payment accrues in the period it was RECEIVED, not the visit date.
//   Walk-ins (no referring doctor) earn no commission and are counted
//   exactly once in income/service totals.
//   Due per doctor = accrued (all time up to period end, at CURRENT
//   rates) - payouts recorded up to period end, floored at 0 (any
//   excess is reported as `overpaid`, e.g. after a rate cut).
//   Deleted encounters and voided/duplicate lines never count.
//   REFUNDS/VOIDS (v7): a completed refund or settled void is a NEGATIVE
//   collection on its completion date, allocated across the same bill
//   lines proportionally, so refunded money stops accruing commission in
//   the period it was handed back. If the doctor was already paid out,
//   due floors at 0 and the excess shows as overpaid (liability to
//   recover / offset against future commission). Voids of unpaid bills
//   or pending payments move no money and never appear here.
// ============================================================
'use strict';

const db = require('../db');
const departments = require('./departments');

const SERVICES = ['lab', 'rad', 'sono'];
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

function isDeletedEncounter(enc, row) {
  if (row && (row.deleted_at || row.status === 'Deleted')) return true;
  if (!enc) return false;
  return Boolean(enc.deleted || enc.deletedAt || enc.deleted_at || enc.status === 'Deleted');
}

function isSonoName(name) {
  return /ultrasound|sonograph|doppler|echocardiograph|\becho\b|obstetric|transvaginal|scrotal|pelvic scan|abdominal scan/.test(norm(name));
}
function isRadName(name) {
  return /x-?ray|radiograph|\bct\b|computed tomography|\bmri\b|magnetic resonance|mammogram|mammograph|fluoroscop|\bpet\b|barium|ivp\b/.test(norm(name));
}
const LAB_NAME = /full blood|fbc|complete blood|cbc|liver function|lft|renal function|rft|kidney function|malaria|hiv|hbsag|hcv|hepatitis|glucose|urinalysis|urine|stool|widal|h\.? ?pylori|hba1c|electrolyte|creatinine|urea|esr|lipid|cholesterol|triglyceride|albumin|bilirubin|\bast\b|\balt\b|\balp\b|\bggt\b|protein|sodium|potassium|chloride|bicarbonate|calcium|phosphate|magnesium|thyroid|\btft\b|\btsh\b|\bpsa\b|\bcea\b|\bafp\b|\bcrp\b|prothrombin|\bpt\b|aptt|\binr\b|d-?dimer|blood film|blood group|\brdt\b|culture|\bmcs\b|microscopy|semen|pregnancy test|blood count|haemoglobin|hemoglobin|platelet|wbc|differential|panel|assay|serology|antigen|antibody/;

// Classify one billing line into lab | rad | sono | other.
// orderType: type of the order the line was charged for, when known.
function classifyLine(line, encounter, orderType) {
  const item = norm(line && line.item);
  const cat = norm(line && (line.category || line.type || line.service));
  const key = String((line && line.chargeKey) || '');
  if (key.startsWith('service:') || key.startsWith('dispense')) return 'other';
  if (cat === 'pharmacy' || cat === 'rx' || cat === 'medication' ||
      cat === 'consultation' || cat === 'service' || cat === 'consult' || cat === 'services') return 'other';
  if (cat === 'laboratory' || cat === 'lab' || cat === 'labtests') return 'lab';
  if (cat === 'sonography' || cat === 'sono' || cat === 'ultrasound') return 'sono';
  if (cat === 'radiography' || cat === 'radiology' || cat === 'rad' || cat === 'x-ray' || cat === 'xray') {
    return isSonoName(item) ? 'sono' : 'rad';
  }
  if (cat === 'imaging') return isSonoName(item) ? 'sono' : 'rad';

  const ot = String(orderType || '');
  if (ot === 'Laboratory') return 'lab';
  if (ot === 'Sonography') return 'sono';
  if (ot === 'Radiology' || ot === 'Imaging') return isSonoName(item) ? 'sono' : 'rad';
  if (ot === 'Pharmacy') return 'other';
  if (key.startsWith('imaging-encounter:')) {
    if (isSonoName(item)) return 'sono';
    const svc = norm(encounter && encounter.service);
    if (svc === 'sonographer') return 'sono';
    return 'rad';
  }
  if (isSonoName(item)) return 'sono';
  if (isRadName(item)) return 'rad';
  if (LAB_NAME.test(item)) return 'lab';
  const svc = norm(encounter && encounter.service);
  if (svc === 'laboratory') return 'lab';
  if (svc === 'radiographer') return 'rad';
  if (svc === 'sonographer') return 'sono';
  return 'other';
}

// Bill lines that count: not voided, and with the legacy imaging
// double-charge collapsed (an 'imaging-encounter:' line plus an
// 'order:' line for the same exam count once, even before the
// encounter is re-saved and repaired by routes/patients.js).
function effectiveLines(encounter, orderTypeById) {
  const raw = (Array.isArray(encounter && encounter.billing) ? encounter.billing : [])
    .filter(l => l && !l.voided);
  const orderItems = new Set(
    raw.filter(l => String(l.chargeKey || '').startsWith('order:')).map(l => norm(l.item))
  );
  const seenKeys = new Set();
  const out = [];
  for (const line of raw) {
    const key = String(line.chargeKey || '');
    if (key && seenKeys.has(key)) continue;
    if (key) seenKeys.add(key);
    if (key.startsWith('imaging-encounter:') && orderItems.has(norm(line.item))) continue;
    let orderType = null;
    if (key.startsWith('order:') && orderTypeById) {
      orderType = orderTypeById.get(key.slice('order:'.length)) || null;
    }
    const department = departments.lineDepartment(line, encounter, orderType);
    out.push({
      item: line.item || 'Service',
      amount: Math.max(0, Number(line.amount) || 0),
      department,
      service: departments.serviceBucket(department),
      chargeKey: key || null,
      category: line.category || line.type || null
    });
  }
  return out;
}

// v8.9.36/v8.9.52: lines voided because their test was cancelled
// with a refund, REMOVED, or REPLACED before validation. They are
// not billed any more, but collections must still allocate over the
// ORIGINAL lines and a refund negative must land on the voided line
// first — otherwise removing one of two paid tests and refunding it
// allocated the refund over the surviving line only and income for
// the visit dropped to 0.
const VOIDED_TEST_ADJUSTMENTS = ['test-cancelled-refund', 'test-removed', 'test-replaced'];
function cancelledLines(encounter, orderTypeById) {
  const adjustments = Array.isArray(encounter && encounter.billingAdjustments)
    ? encounter.billingAdjustments : [];
  const cancelledOrderIds = new Set(adjustments
    .filter(a => a && VOIDED_TEST_ADJUSTMENTS.includes(a.type) && a.orderId)
    .map(a => String(a.orderId)));
  const raw = (Array.isArray(encounter && encounter.billing) ? encounter.billing : [])
    .filter(l => l && l.voided && String(l.chargeKey || '').startsWith('order:') &&
      (cancelledOrderIds.has(String(l.chargeKey).slice(6)) ||
       /^Test (cancelled with refund|removed|replaced)\b/.test(String(l.voidReason || ''))));
  return raw.map(line => {
    const key = String(line.chargeKey || '');
    const orderType = orderTypeById
      ? orderTypeById.get(key.slice('order:'.length)) || null : null;
    const department = departments.lineDepartment(line, encounter, orderType);
    return {
      item: line.item || 'Service',
      amount: Math.max(0, Number(line.amount) || 0),
      department, service: departments.serviceBucket(department),
      chargeKey: key, category: line.category || line.type || null,
      cancelledWithRefund: true
    };
  });
}

async function getRates() {
  const rates = { lab: 0, rad: 0, sono: 0 };
  try {
    const rows = await db.prepare('SELECT service, rate FROM commission_rates').all();
    rows.forEach(r => { if (SERVICES.includes(r.service)) rates[r.service] = Number(r.rate) || 0; });
  } catch (e) { /* table created by schema; defaults stand */ }
  return rates;
}

async function listDoctors(includeInactive) {
  const rows = await db.prepare(
    'SELECT * FROM referring_doctors' + (includeInactive ? '' : ' WHERE active = 1') + ' ORDER BY name'
  ).all();
  return rows.map(r => ({
    id: r.id, name: r.name, phone: r.phone || '', location: r.location || '',
    active: r.active !== 0 && r.active !== false
  }));
}

async function listPayouts() {
  const rows = await db.prepare(
    'SELECT * FROM commission_payouts ORDER BY paid_at DESC LIMIT 500'
  ).all();
  return rows.map(r => ({
    id: r.id, doctorId: r.doctor_id, doctor: r.doctor_name || r.doctor_id,
    amount: round2(r.amount), note: r.note || '',
    periodFrom: r.period_from || null, periodTo: r.period_to || null,
    at: r.paid_at, paidBy: r.paid_by_name || '', source: r.source || 'server'
  }));
}

function doctorKey(encounter, doctorsById, doctorsByName) {
  const id = String(encounter.referringDoctorId || '').trim();
  if (id) {
    const doc = doctorsById.get(id);
    return {
      id,
      name: (doc && doc.name) || cleanDoctorName(encounter.referringDoctorName) || id,
      phone: (doc && doc.phone) || '',
      location: (doc && doc.location) || ''
    };
  }
  const name = cleanDoctorName(encounter.referringDoctorName);
  if (!name || norm(name) === 'walk-in' || norm(name) === 'walk in') return null;
  const doc = doctorsByName.get(norm(name));
  if (doc) return { id: doc.id, name: doc.name, phone: doc.phone, location: doc.location };
  return { id: 'name:' + norm(name).replace(/[^a-z0-9]+/g, '-'), name, phone: '', location: '' };
}
function cleanDoctorName(name) {
  // Registration stores "Dr. Name · 024..." in referringDoctorName.
  return String(name || '').split('·')[0].trim();
}

/**
 * computeIncome({ from, to }) — from/to are 'YYYY-MM-DD' inclusive.
 * Billed figures use the encounter date; collected/commission figures
 * use the payment-received date (see allocation rule above).
 */
async function computeIncome({ from, to }) {
  const rates = await getRates();
  const doctors = await listDoctors(true);
  const doctorsById = new Map(doctors.map(d => [d.id, d]));
  const doctorsByName = new Map(doctors.map(d => [norm(d.name), d]));

  const encounterRows = await db.prepare(`
    SELECT e.visit_id, e.patient_id, e.date, e.created_at, e.service, e.status,
           e.deleted_at, e.data_json, p.full_name AS patient_name, p.status AS patient_status
    FROM encounters e LEFT JOIN patients p ON p.id = e.patient_id
  `).all();
  const orderRows = await db.prepare(
    'SELECT id, encounter_id, type, item, status FROM orders'
  ).all();
  const orderTypeById = new Map(orderRows.map(o => [o.id, o.type]));
  // Voided payments stay in the gross collections: the completed void
  // request below subtracts them again on the void date, which keeps
  // each period's collected/commission figures historically correct.
  const paymentRows = await db.prepare(`
    SELECT id, patient_id, visit_id, amount, method, received_at, created_at, accounting_date
    FROM billing_payments WHERE (status = 'successful' OR (status = 'voided' AND received_at IS NOT NULL)) ORDER BY COALESCE(accounting_date, received_at, created_at)
  `).all();
  let refundRows = [];
  try {
    refundRows = await db.prepare(`
      SELECT id, patient_id, visit_id, kind, amount, method, completed_at, data_json
      FROM refund_requests WHERE status = 'completed' ORDER BY completed_at
    `).all();
  } catch (e) { refundRows = []; }
  refundRows = refundRows.filter(r => {
    try {
      const d = JSON.parse(r.data_json || '{}');
      return !d.voidUnpaidBill && !d.voidPendingPayment;
    } catch (e) { return true; }
  });
  const refundsByVisit = new Map();
  refundRows.forEach(r => {
    if (!refundsByVisit.has(r.visit_id)) refundsByVisit.set(r.visit_id, []);
    refundsByVisit.get(r.visit_id).push(r);
  });
  const paymentsByVisit = new Map();
  paymentRows.forEach(p => {
    if (!paymentsByVisit.has(p.visit_id)) paymentsByVisit.set(p.visit_id, []);
    paymentsByVisit.get(p.visit_id).push(p);
  });

  const inPeriod = day => day && day >= from && day <= to;
  const emptySvc = () => ({ count: 0, billed: 0, collected: 0, commissionAccrued: 0 });
  const totals = { lab: emptySvc(), rad: emptySvc(), sono: emptySvc(), other: emptySvc() };
  // v8.9.16 (Jacob point 2): EVERY department present gets its own
  // bucket — Laboratory, Radiography, Sonography, Pharmacy and any
  // facility department on a bill line. Nothing hides in Other.
  const deptBuckets = new Map();
  const deptBucket = name => {
    if (!deptBuckets.has(name)) {
      deptBuckets.set(name, { department: name, count: 0, billed: 0,
        grossCollected: 0, refunds: 0, collected: 0 });
    }
    return deptBuckets.get(name);
  };
  ['Laboratory', 'Radiography', 'Sonography'].forEach(deptBucket);
  const daily = {};
  const dayBucket = day => {
    if (!daily[day]) {
      daily[day] = { date: day, lab: emptySvc(), rad: emptySvc(), sono: emptySvc(), other: emptySvc() };
    }
    return daily[day];
  };
  const byDoctor = new Map();
  const walkIn = { count: 0, billed: 0, collected: 0 };
  let encountersInPeriod = 0;

  function doctorBucket(doc) {
    if (!byDoctor.has(doc.id)) {
      byDoctor.set(doc.id, {
        id: doc.id, name: doc.name, phone: doc.phone || '', location: doc.location || '',
        cases: 0, billed: 0, collected: 0, accrued: 0,
        byService: { lab: { collected: 0, accrued: 0 }, rad: { collected: 0, accrued: 0 }, sono: { collected: 0, accrued: 0 } },
        items: []
      });
    }
    return byDoctor.get(doc.id);
  }

  for (const row of encounterRows) {
    if (row.patient_status === 'deleted') continue;
    let enc = {};
    try { enc = JSON.parse(row.data_json || '{}'); } catch (e) { enc = {}; }
    if (isDeletedEncounter(enc, row)) continue;
    const lines = effectiveLines(enc, orderTypeById);
    const billedTotal = lines.reduce((s, l) => s + l.amount, 0);
    const collectionLines = lines.concat(cancelledLines(enc, orderTypeById));
    const collectionBilledTotal = collectionLines.reduce((s, l) => s + l.amount, 0);
    const encDay = String(enc.date || row.date || enc.createdAt || row.created_at || '').slice(0, 10);
    const doc = doctorKey(enc, doctorsById, doctorsByName);

    // --- billed side (encounter date) ---
    if (inPeriod(encDay)) {
      encountersInPeriod++;
      const day = dayBucket(encDay);
      const seenSvc = new Set();
      const seenDept = new Set();
      lines.forEach(l => {
        totals[l.service].billed += l.amount;
        day[l.service].billed += l.amount;
        if (!seenSvc.has(l.service)) { totals[l.service].count++; day[l.service].count++; seenSvc.add(l.service); }
        const bucket = deptBucket(l.department);
        bucket.billed += l.amount;
        if (!seenDept.has(l.department)) { bucket.count++; seenDept.add(l.department); }
      });
      if (doc) {
        const b = doctorBucket(doc);
        b.billed += billedTotal;
      } else {
        walkIn.count++;
        walkIn.billed += billedTotal;
      }
    }

    // --- collected side (payment-received date, proportional) ---
    const visitRefunds = refundsByVisit.get(row.visit_id) || [];
    let collections = (paymentsByVisit.get(row.visit_id) || []).map(p => ({
      amount: Number(p.amount) || 0,
      day: String(p.accounting_date || p.received_at || p.created_at || '').slice(0, 10)
    }));
    if (!collections.length && !enc.ledgerManaged && (Number(enc.amountPaid) > 0 || visitRefunds.length)) {
      // Legacy/imported visit: amountPaid is already net of refunds, so
      // gross it back up and let the negative refund collections below
      // land in their own periods.
      const refundedTotal = visitRefunds.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
      collections = [{
        amount: (Number(enc.amountPaid) || 0) + refundedTotal,
        day: String(enc.paidAt || encDay || '').slice(0, 10)
      }];
    }
    visitRefunds.forEach(r => {
      let cancelTest = null;
      try { cancelTest = (JSON.parse(r.data_json || '{}') || {}).cancelTest || null; } catch (e) {}
      collections.push({
        amount: -(Number(r.amount) || 0),
        day: String(r.completed_at || '').slice(0, 10),
        refund: true, cancelTest
      });
    });
    collections.sort((a, b) => String(a.day).localeCompare(String(b.day)) ||
      (a.amount < 0 ? 1 : 0) - (b.amount < 0 ? 1 : 0));
    if (!collections.length || collectionBilledTotal <= 0) continue;

    // Cap cumulative collected at the billed total (an overpayment,
    // e.g. a repaired duplicate charge, earns no extra commission).
    // A refund reverses at most what was counted, never more.
    let countedCumulative = 0;
    const countedCaseDays = new Set();
    // Per-line counted collected, so a plain refund after Remove/
    // Replace test lands on the voided line(s) first (up to what
    // they were allocated) instead of eating the surviving lines.
    const lineCounted = collectionLines.map(() => 0);
    for (const c of collections) {
      let amount;
      if (c.amount >= 0) {
        amount = Math.min(c.amount, Math.max(0, collectionBilledTotal - countedCumulative));
      } else {
        amount = Math.max(c.amount, -countedCumulative);
      }
      countedCumulative += amount;
      if (amount === 0) continue;
      const uptoPeriodEnd = c.day && c.day <= to;
      const period = inPeriod(c.day);
      if (!uptoPeriodEnd && !period) continue;
      const day = period ? dayBucket(c.day) : null;
      if (period && !doc) walkIn.collected += amount;
      let doctorCollectedHere = 0;
      const allocations = collectionLines.map(() => 0);
      if (c.cancelTest && c.cancelTest.orderId) {
        // Cancel+refund: the whole negative lands on the cancelled line.
        collectionLines.forEach((l, i) => {
          if (l.chargeKey === 'order:' + c.cancelTest.orderId) allocations[i] = amount;
        });
      } else if (amount < 0 && collectionLines.some(l => l.cancelledWithRefund)) {
        let remaining = -amount;
        const voidedIdx = collectionLines
          .map((l, i) => (l.cancelledWithRefund ? i : -1)).filter(i => i >= 0);
        const voidedCounted = voidedIdx.reduce((sum, i) => sum + Math.max(0, lineCounted[i]), 0);
        const onVoided = Math.min(remaining, voidedCounted);
        if (onVoided > 0 && voidedCounted > 0) {
          voidedIdx.forEach(i => {
            allocations[i] = -onVoided * (Math.max(0, lineCounted[i]) / voidedCounted);
          });
          remaining -= onVoided;
        }
        if (remaining > 0) {
          const liveIdx = collectionLines
            .map((l, i) => (l.cancelledWithRefund ? -1 : i)).filter(i => i >= 0);
          const liveTotal = liveIdx.reduce((sum, i) => sum + collectionLines[i].amount, 0);
          liveIdx.forEach(i => {
            allocations[i] -= liveTotal > 0
              ? remaining * (collectionLines[i].amount / liveTotal) : 0;
          });
        }
      } else {
        collectionLines.forEach((l, i) => {
          allocations[i] = amount * (l.amount / collectionBilledTotal);
        });
      }
      collectionLines.forEach((l, i) => { lineCounted[i] += allocations[i]; });
      for (let li = 0; li < collectionLines.length; li++) {
        const l = collectionLines[li];
        const allocated = allocations[li];
        if (allocated === 0) continue;
        if (period) {
          totals[l.service].collected += allocated;
          if (day) day[l.service].collected += allocated;
          const bucket = deptBucket(l.department);
          bucket.collected += allocated;
          if (c.refund) bucket.refunds += -allocated;
          else bucket.grossCollected += allocated;
        }
        if (doc && SERVICES.includes(l.service)) {
          const accrued = allocated * (rates[l.service] / 100);
          if (period) {
            totals[l.service].commissionAccrued += accrued;
            const b = doctorBucket(doc);
            b.byService[l.service].collected += allocated;
            b.byService[l.service].accrued += accrued;
            b.items.push({
              item: c.refund ? l.item + ' (refund)' : l.item,
              service: l.service, price: round2(l.amount),
              collected: round2(allocated), commission: round2(accrued),
              patientName: row.patient_name || '', visitId: row.visit_id, date: c.day
            });
          }
          if (uptoPeriodEnd) doctorBucket(doc).accrued += accrued;
        }
        if (doc) doctorCollectedHere += allocated;
      }
      if (doc && period) {
        const b = doctorBucket(doc);
        b.collected += doctorCollectedHere;
        if (!countedCaseDays.has(row.visit_id)) { b.cases++; countedCaseDays.add(row.visit_id); }
      }
    }
  }

  // --- payouts + due ---
  const payoutRows = await db.prepare('SELECT * FROM commission_payouts ORDER BY paid_at').all();
  const paidByDoctor = new Map();
  const paidInPeriodByDoctor = new Map();
  payoutRows.forEach(p => {
    const day = String(p.paid_at || '').slice(0, 10);
    if (day && day <= to) {
      paidByDoctor.set(p.doctor_id, (paidByDoctor.get(p.doctor_id) || 0) + (Number(p.amount) || 0));
    }
    if (inPeriod(day)) {
      paidInPeriodByDoctor.set(p.doctor_id, (paidInPeriodByDoctor.get(p.doctor_id) || 0) + (Number(p.amount) || 0));
    }
    if (!byDoctor.has(p.doctor_id) && day && day <= to) {
      const doc = doctorsById.get(p.doctor_id);
      doctorBucket({
        id: p.doctor_id,
        name: p.doctor_name || (doc && doc.name) || p.doctor_id,
        phone: (doc && doc.phone) || '', location: (doc && doc.location) || ''
      });
    }
  });

  const doctorList = Array.from(byDoctor.values()).map(b => {
    const paid = paidByDoctor.get(b.id) || 0;
    const dueRaw = b.accrued - paid;
    const accruedInPeriod = SERVICES.reduce((s, k) => s + b.byService[k].accrued, 0);
    const effectiveRate = b.collected > 0 ? (accruedInPeriod / b.collected) * 100 : 0;
    return {
      id: b.id, name: b.name, phone: b.phone, location: b.location,
      cases: b.cases,
      billed: round2(b.billed),
      collected: round2(b.collected),
      totalBrought: round2(b.collected),
      accruedInPeriod: round2(accruedInPeriod),
      accrued: round2(b.accrued),
      paid: round2(paid),
      paidInPeriod: round2(paidInPeriodByDoctor.get(b.id) || 0),
      due: round2(Math.max(0, dueRaw)),
      overpaid: round2(Math.max(0, -dueRaw)),
      effectiveRate: Math.round(effectiveRate * 10) / 10,
      rates: { lab: rates.lab, rad: rates.rad, sono: rates.sono },
      byService: {
        lab: { collected: round2(b.byService.lab.collected), accrued: round2(b.byService.lab.accrued), rate: rates.lab },
        rad: { collected: round2(b.byService.rad.collected), accrued: round2(b.byService.rad.accrued), rate: rates.rad },
        sono: { collected: round2(b.byService.sono.collected), accrued: round2(b.byService.sono.accrued), rate: rates.sono }
      },
      items: b.items
    };
  }).sort((a, b) => b.due - a.due || b.collected - a.collected);

  const svcOut = {};
  ['lab', 'rad', 'sono', 'other'].forEach(k => {
    svcOut[k] = {
      count: totals[k].count,
      billed: round2(totals[k].billed),
      collected: round2(totals[k].collected),
      amount: round2(totals[k].collected),
      commissionAccrued: round2(totals[k].commissionAccrued),
      rate: rates[k] || 0
    };
  });
  const dailyList = Object.values(daily).sort((a, b) => a.date.localeCompare(b.date)).map(d => {
    const out = { date: d.date };
    ['lab', 'rad', 'sono', 'other'].forEach(k => {
      out[k] = { count: d[k].count, billed: round2(d[k].billed), collected: round2(d[k].collected) };
    });
    out.totalBilled = round2(d.lab.billed + d.rad.billed + d.sono.billed + d.other.billed);
    out.totalCollected = round2(d.lab.collected + d.rad.collected + d.sono.collected + d.other.collected);
    return out;
  });

  // Refund totals for the period (full amounts handed back, including
  // any overpayment refund beyond the billed cap above).
  const periodRefunds = refundRows.filter(r => {
    const day = String(r.completed_at || '').slice(0, 10);
    return day >= from && day <= to;
  });
  const refundsByDay = {};
  const refundsByMethod = {};
  const refundsByKind = {};
  periodRefunds.forEach(r => {
    const day = String(r.completed_at || '').slice(0, 10);
    refundsByDay[day] = round2((refundsByDay[day] || 0) + (Number(r.amount) || 0));
    const m = r.method || 'Other';
    refundsByMethod[m] = round2((refundsByMethod[m] || 0) + (Number(r.amount) || 0));
    const kd = r.kind || 'refund';
    refundsByKind[kd] = round2((refundsByKind[kd] || 0) + (Number(r.amount) || 0));
  });
  dailyList.forEach(d => { d.refunds = refundsByDay[d.date] || 0; });
  Object.keys(refundsByDay).forEach(day => {
    if (!dailyList.some(d => d.date === day)) {
      const empty = { count: 0, billed: 0, collected: 0 };
      dailyList.push({
        date: day, lab: Object.assign({}, empty), rad: Object.assign({}, empty),
        sono: Object.assign({}, empty), other: Object.assign({}, empty),
        totalBilled: 0, totalCollected: 0, refunds: refundsByDay[day]
      });
    }
  });
  dailyList.sort((a, b) => a.date.localeCompare(b.date));

  return {
    period: { from, to },
    refunds: {
      total: round2(periodRefunds.reduce((sum, r) => sum + (Number(r.amount) || 0), 0)),
      count: periodRefunds.length,
      byMethod: refundsByMethod,
      byDay: refundsByDay,
      byKind: refundsByKind
    },
    rates,
    totals: svcOut,
    // Every department, reconciling to grandBilled/grandCollected.
    byDepartment: Array.from(deptBuckets.values()).map(b => ({
      department: b.department,
      count: b.count,
      billed: round2(b.billed),
      grossCollected: round2(b.grossCollected),
      refunds: round2(b.refunds),
      collected: round2(b.collected),
      net: round2(b.collected),
      needsSorting: b.department === 'Needs sorting'
    })).sort((a, b) => {
      const rank = d => ['Laboratory', 'Radiography', 'Sonography', 'Pharmacy']
        .indexOf(d.department);
      const ra = rank(a), rb = rank(b);
      if (ra !== -1 || rb !== -1) return (ra === -1 ? 99 : ra) - (rb === -1 ? 99 : rb);
      return b.billed - a.billed || a.department.localeCompare(b.department);
    }),
    grandBilled: round2(svcOut.lab.billed + svcOut.rad.billed + svcOut.sono.billed + svcOut.other.billed),
    grandCollected: round2(svcOut.lab.collected + svcOut.rad.collected + svcOut.sono.collected + svcOut.other.collected),
    encounters: encountersInPeriod,
    daily: dailyList,
    walkIn: { count: walkIn.count, billed: round2(walkIn.billed), collected: round2(walkIn.collected), amount: round2(walkIn.collected) },
    doctors: doctorList,
    commission: {
      accruedInPeriod: round2(doctorList.reduce((s, d) => s + d.accruedInPeriod, 0)),
      totalDue: round2(doctorList.reduce((s, d) => s + d.due, 0)),
      byService: {
        lab: { accrued: svcOut.lab.commissionAccrued, rate: rates.lab },
        rad: { accrued: svcOut.rad.commissionAccrued, rate: rates.rad },
        sono: { accrued: svcOut.sono.commissionAccrued, rate: rates.sono }
      }
    }
  };
}

// Current outstanding due for one doctor (all time, current rates).
async function doctorDue(doctorId) {
  const today = new Date().toISOString().slice(0, 10);
  const data = await computeIncome({ from: '0001-01-01', to: today });
  const doc = data.doctors.find(d => d.id === doctorId);
  return doc || { id: doctorId, accrued: 0, paid: 0, due: 0, overpaid: 0 };
}

module.exports = {
  SERVICES, round2, norm, classifyLine, effectiveLines, cancelledLines, isDeletedEncounter,
  getRates, listDoctors, listPayouts, computeIncome, doctorDue
};
