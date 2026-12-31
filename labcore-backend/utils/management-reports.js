// utils/management-reports.js
// ============================================================
// Management reports (v7, bundle 4).
//
// MONEY RULES — deliberately the SAME rules as utils/commission.js
// (the source of truth for income/commission), not a second set:
//   * Billed is counted on the encounter date, from
//     commission.effectiveLines() (voided lines out, legacy imaging
//     double-charge collapsed, service classification shared).
//   * Collected is counted on the date money was RECEIVED
//     (successful billing_payments; a legacy visit with amountPaid
//     but no payment rows counts as collected on paidAt/encounter
//     date, method "Legacy / unspecified").
//   * Each collection is allocated across the visit's bill lines
//     PROPORTIONALLY to each line's share of the billed total, and
//     cumulative collected is capped at the billed total (an
//     overpayment is reported as excluded, never as revenue).
//   * Deleted encounters / deleted patients never count.
// This module walks collections itself only because management
// reports need splits computeIncome() does not expose (payment
// method, department, item, refunds). The walk is reconciled
// against commission.computeIncome() in every response
// (see `reconciliation`): unfiltered, billed and gross collected
// must tie to the income report exactly, or the difference is
// flagged rather than hidden.
//
// REFUNDS/VOIDS (WS1 semantics, mirrored from commission.js):
// a completed refund or settled void is a NEGATIVE collection on
// its completion date, allocated across the visit's lines
// proportionally, reversing at most what was counted as collected.
// Voided payment rows stay in gross collected and the void request
// subtracts them again, keeping each period historically correct.
// Voids that move no money (unpaid bill / pending payment, flagged
// in data_json) never deduct. A refund reopens the visit balance
// in ageing. Commission liability comes straight from
// computeIncome(), so refunded money also stops accruing
// commission there (due floors at 0, excess shows as overpaid).
//
// FILTERS: department / requesting doctor restrict the visits
// counted. Service (lab|rad|sono|other) restricts the bill LINES
// counted (collections are still allocated across all lines first,
// then only the filtered lines are summed — same as commission).
// Payment method restricts collections/refunds; billed is not
// method-specific, so billed ignores the method filter (labelled
// in the response). Ageing respects doctor/department filters
// only. Productivity / volume / stock are date-only (admin).
// ============================================================
'use strict';

const db = require('../db');
const { csvSafeCell } = require('./security');
const commission = require('./commission');

const { round2, norm } = commission;
const SERVICE_LABELS = { lab: 'Laboratory', rad: 'Radiography', sono: 'Sonography', other: 'Other' };
const AGE_BUCKETS = [
  { key: '0-7', label: '0–7 days', min: 0, max: 7 },
  { key: '8-30', label: '8–30 days', min: 8, max: 30 },
  { key: '31-60', label: '31–60 days', min: 31, max: 60 },
  { key: '60+', label: 'Over 60 days', min: 61, max: Infinity }
];
const EXPIRY_SOON_DAYS = 30;
const AGEING_LIST_LIMIT = 500;

const dayOf = v => String(v || '').slice(0, 10);
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) &&
  !Number.isNaN(Date.parse(String(s) + 'T00:00:00Z'));
function addDays(day, n) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function daysBetween(fromDay, toDay) {
  return Math.round((Date.parse(toDay + 'T00:00:00Z') - Date.parse(fromDay + 'T00:00:00Z')) / 86400000);
}
function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const v = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return Math.round(v * 10) / 10;
}
function hoursBetween(a, b) {
  const t1 = Date.parse(a || ''), t2 = Date.parse(b || '');
  if (Number.isNaN(t1) || Number.isNaN(t2) || t2 < t1) return null;
  return (t2 - t1) / 3600000;
}
async function safeAll(sql, params) {
  try { return await db.prepare(sql).all(...(params || [])); }
  catch (e) { return null; } // table not there yet (parallel workstreams)
}
function cleanDoctorName(name) {
  return String(name || '').split('·')[0].trim();
}
// Same doctor identity rule as utils/commission.js doctorKey()
// (not exported there): id first, then name match, walk-in = none.
function doctorOf(enc, doctorsById, doctorsByName) {
  const id = String((enc && enc.referringDoctorId) || '').trim();
  if (id) {
    const doc = doctorsById.get(id);
    return { id, name: (doc && doc.name) || cleanDoctorName(enc.referringDoctorName) || id };
  }
  const name = cleanDoctorName(enc && enc.referringDoctorName);
  if (!name || norm(name) === 'walk-in' || norm(name) === 'walk in') return null;
  const doc = doctorsByName.get(norm(name));
  if (doc) return { id: doc.id, name: doc.name };
  return { id: 'name:' + norm(name).replace(/[^a-z0-9]+/g, '-'), name };
}

function parseFilters(query) {
  const q = query || {};
  const today = new Date().toISOString().slice(0, 10);
  let from = isDay(q.from) ? q.from : null;
  let to = isDay(q.to) ? q.to : null;
  const preset = String(q.preset || '').toLowerCase();
  if (!from && !to && preset) {
    to = today;
    if (preset === 'today') from = today;
    else if (preset === 'week') {
      const dow = new Date(today + 'T00:00:00Z').getUTCDay(); // Mon..Sun
      from = addDays(today, -(dow === 0 ? 6 : dow - 1));
      to = addDays(from, 6);
    } else if (preset === 'month') {
      from = today.slice(0, 8) + '01';
      to = addDays(addDays(from, 32).slice(0, 8) + '01', -1);
    } else return { error: 'invalid_preset' };
  }
  if (!from) from = today;
  if (!to) to = today;
  if (from > to) return { error: 'invalid_period' };
  if (daysBetween(from, to) > 1826) return { error: 'period_too_long' };
  const service = String(q.service || '').trim().toLowerCase();
  if (service && !SERVICE_LABELS[service]) return { error: 'invalid_service' };
  const clip = v => String(v || '').trim().slice(0, 120);
  return {
    from, to, preset: preset || null,
    department: clip(q.department), service,
    doctorId: clip(q.doctorId || q.doctor), method: clip(q.method)
  };
}

async function loadVisits() {
  const doctors = await commission.listDoctors(true);
  const doctorsById = new Map(doctors.map(d => [d.id, d]));
  const doctorsByName = new Map(doctors.map(d => [norm(d.name), d]));
  const encounterRows = await db.prepare(`
    SELECT e.visit_id, e.patient_id, e.date, e.created_at, e.service, e.department,
           e.status, e.deleted_at, e.data_json,
           p.full_name AS patient_name, p.status AS patient_status
    FROM encounters e LEFT JOIN patients p ON p.id = e.patient_id
  `).all();
  const orderRows = await db.prepare('SELECT id, type FROM orders').all();
  const orderTypeById = new Map(orderRows.map(o => [o.id, o.type]));
  const visits = [];
  for (const row of encounterRows) {
    if (row.patient_status === 'deleted') continue;
    let enc = {};
    try { enc = JSON.parse(row.data_json || '{}'); } catch (e) { enc = {}; }
    if (commission.isDeletedEncounter(enc, row)) continue;
    const lines = commission.effectiveLines(enc, orderTypeById);
    visits.push({
      visitId: row.visit_id, patientId: row.patient_id,
      patientName: row.patient_name || '',
      day: dayOf(enc.date || row.date || enc.createdAt || row.created_at),
      department: String(row.department || enc.department || row.service || enc.service || 'Unspecified'),
      doctor: doctorOf(enc, doctorsById, doctorsByName),
      lines, billedTotal: lines.reduce((s, l) => s + l.amount, 0),
      amountPaid: Number(enc.amountPaid) || 0, paidAt: enc.paidAt || null
    });
  }
  return { visits, doctors };
}

async function buildReport(filters, role) {
  const { from, to } = filters;
  const inPeriod = day => day && day >= from && day <= to;
  const isAdmin = role === 'admin';
  const notes = [
    'Collected basis: revenue counts when money is received, allocated across bill lines in proportion to line price (same rule as the income report). Billed counts on the visit date, so billed minus net collected for a period is not the same as money owed — see ageing for balances.',
    'Completed refunds are deducted on the date the refund was completed and reopen the visit balance in ageing.'
  ];
  if (filters.method) notes.push('Billed ignores the payment-method filter (a bill has no method until it is paid); collected and refunds respect it.');
  if (isAdmin) notes.push('Commission liability comes from the commission calculation (accrued minus payouts); refunded money stops accruing commission from the refund date.');

  const { visits, doctors } = await loadVisits();
  const visitById = new Map(visits.map(v => [v.visitId, v]));

  const paymentRows = await db.prepare(`
    SELECT id, patient_id, visit_id, amount, method, received_at, created_at, accounting_date
    FROM billing_payments WHERE (status = 'successful' OR (status = 'voided' AND received_at IS NOT NULL))
    ORDER BY COALESCE(accounting_date, received_at, created_at)
  `).all();
  const paymentsByVisit = new Map();
  paymentRows.forEach(p => {
    if (!paymentsByVisit.has(p.visit_id)) paymentsByVisit.set(p.visit_id, []);
    paymentsByVisit.get(p.visit_id).push(p);
  });

  // Refunds (WS1 table; read defensively).
  const refundRowsRaw = await safeAll('SELECT * FROM refund_requests ORDER BY created_at');
  const refundsAvailable = refundRowsRaw !== null;
  const completedRefunds = (refundRowsRaw || []).filter(r => String(r.status || '').toLowerCase() === 'completed')
    .map(r => ({
      id: r.id, visitId: r.visit_id, patientId: r.patient_id,
      kind: r.kind || 'refund', amount: Number(r.amount) || 0,
      method: String(r.method || '').trim() || 'Unspecified',
      reason: String(r.reason || '').trim() || 'No reason recorded',
      day: dayOf(r.completed_at || r.reviewed_at || r.created_at),
      creditNoteNumber: r.credit_note_number || null,
      moneyMoving: (() => {
        try {
          const d = JSON.parse(r.data_json || '{}');
          return !d.voidUnpaidBill && !d.voidPendingPayment;
        } catch (e) { return true; }
      })()
    }));
  const refundsByVisit = new Map();
  completedRefunds.filter(r => r.moneyMoving).forEach(r => {
    if (!refundsByVisit.has(r.visitId)) refundsByVisit.set(r.visitId, []);
    refundsByVisit.get(r.visitId).push(r);
  });
  if (!refundsAvailable) notes.push('Refund table not available yet; refunds shown as zero.');

  const visitMatches = v =>
    (!filters.department || norm(v.department) === norm(filters.department)) &&
    (!filters.doctorId || (filters.doctorId === 'walk-in' ? !v.doctor : (v.doctor && v.doctor.id === filters.doctorId)));
  const lineMatches = l => !filters.service || l.service === filters.service;
  const methodMatches = m => !filters.method || norm(m) === norm(filters.method);

  // ---- revenue buckets -------------------------------------------------
  const blank = () => ({ billed: 0, grossCollected: 0, refunds: 0, netCollected: 0, cases: 0 });
  const totals = blank();
  let encountersInPeriod = 0, paymentsInPeriod = 0, overpaymentExcluded = 0;
  const byDoctor = new Map(), byDept = new Map(), byMethod = new Map(),
    byDay = new Map(), byItem = new Map();
  const byServiceCategory = {};
  Object.keys(SERVICE_LABELS).forEach(k => { byServiceCategory[k] = blank(); });
  const bucket = (map, key, seed) => {
    if (!map.has(key)) map.set(key, Object.assign(blank(), seed || {}));
    return map.get(key);
  };
  const doctorBucket = v => bucket(byDoctor, v.doctor ? v.doctor.id : 'walk-in',
    { doctorId: v.doctor ? v.doctor.id : 'walk-in', doctor: v.doctor ? v.doctor.name : 'Walk-in' });
  const deptBucket = v => bucket(byDept, norm(v.department), { department: v.department });
  const dayBucket = day => bucket(byDay, day, { date: day });
  const methodBucket = m => bucket(byMethod, norm(m), { method: m, payments: 0, refundCount: 0 });
  const itemBucket = l => bucket(byItem, norm(l.item) + '|' + l.service,
    { item: l.item, service: l.service, serviceLabel: SERVICE_LABELS[l.service], lines: 0 });

  // Per-visit collected/refunded up to `to`, for ageing (unfiltered
  // by service/method; doctor/department applied when listing).
  const ageingPaidNet = new Map();

  for (const v of visits) {
    const matched = visitMatches(v);
    // Billed side (visit date).
    if (matched && inPeriod(v.day)) {
      encountersInPeriod++;
      let countedCase = false;
      for (const l of v.lines) {
        if (!lineMatches(l)) continue;
        totals.billed += l.amount;
        byServiceCategory[l.service].billed += l.amount;
        doctorBucket(v).billed += l.amount;
        deptBucket(v).billed += l.amount;
        dayBucket(v.day).billed += l.amount;
        const ib = itemBucket(l); ib.billed += l.amount; ib.lines++;
        if (!countedCase) {
          totals.cases++; doctorBucket(v).cases++; deptBucket(v).cases++;
          byServiceCategory[l.service].cases++;
          countedCase = true;
        }
      }
    }
    // Collected side: payments and completed refunds as one
    // chronological event stream (same cap rule as commission.js:
    // cumulative counted collected stays within [0, billed]).
    const visitRefunds = refundsByVisit.get(v.visitId) || [];
    let events = (paymentsByVisit.get(v.visitId) || []).map(p => ({
      amount: Number(p.amount) || 0,
      day: dayOf(p.accounting_date || p.received_at || p.created_at),
      method: String(p.method || '').trim() || 'Unspecified',
      refund: false
    }));
    if (!events.length && (v.amountPaid > 0 || visitRefunds.length)) {
      // Legacy visit: amountPaid is already net of refunds; gross it
      // back up and let the negative refund events land separately.
      const refundedTotal = visitRefunds.reduce((sum, r) => sum + r.amount, 0);
      events = [{
        amount: v.amountPaid + refundedTotal,
        day: dayOf(v.paidAt || v.day), method: 'Legacy / unspecified', refund: false
      }];
    }
    visitRefunds.forEach(r => events.push({
      amount: -r.amount, day: r.day, method: r.method, refund: true
    }));
    events.sort((a, b) => String(a.day).localeCompare(String(b.day)) ||
      (a.amount < 0 ? 1 : 0) - (b.amount < 0 ? 1 : 0));

    let countedCumulative = 0;
    for (const c of events) {
      let amount;
      if (c.amount >= 0) {
        amount = Math.min(c.amount, Math.max(0, v.billedTotal - countedCumulative));
        if (c.amount > amount && matched && inPeriod(c.day) && methodMatches(c.method)) {
          overpaymentExcluded += c.amount - amount;
        }
      } else {
        amount = Math.max(c.amount, -countedCumulative);
      }
      countedCumulative += amount;
      if (c.day && c.day <= to) ageingPaidNet.set(v.visitId, countedCumulative);
      if (amount === 0 || v.billedTotal <= 0) continue;
      if (!matched || !inPeriod(c.day) || !methodMatches(c.method)) continue;
      let filtered = 0;
      for (const l of v.lines) {
        if (!lineMatches(l)) continue;
        const allocated = Math.abs(amount) * (l.amount / v.billedTotal);
        filtered += allocated;
        if (c.refund) {
          byServiceCategory[l.service].refunds += allocated;
          itemBucket(l).refunds += allocated;
        } else {
          byServiceCategory[l.service].grossCollected += allocated;
          itemBucket(l).grossCollected += allocated;
        }
      }
      if (filtered <= 0) continue;
      if (c.refund) {
        totals.refunds += filtered;
        doctorBucket(v).refunds += filtered;
        deptBucket(v).refunds += filtered;
        dayBucket(c.day).refunds += filtered;
        const mb = methodBucket(c.method); mb.refunds += filtered; mb.refundCount++;
      } else {
        paymentsInPeriod++;
        totals.grossCollected += filtered;
        doctorBucket(v).grossCollected += filtered;
        deptBucket(v).grossCollected += filtered;
        dayBucket(c.day).grossCollected += filtered;
        const mb = methodBucket(c.method); mb.grossCollected += filtered; mb.payments++;
      }
    }
  }

  // ---- refunds ----------------------------------------------------------
  const refundSummary = { count: 0, totalAmount: 0, byMethod: new Map(), byReason: new Map(), rows: [] };
  let nonMoneyVoids = 0;
  for (const r of completedRefunds) {
    if (!inPeriod(r.day) || !methodMatches(r.method)) continue;
    const v = visitById.get(r.visitId);
    if (v && !visitMatches(v)) continue;
    if (!v && (filters.doctorId || filters.department)) continue;
    if (!r.moneyMoving) { nonMoneyVoids++; continue; }
    refundSummary.count++;
    refundSummary.totalAmount += r.amount;
    const rm = bucket(refundSummary.byMethod, norm(r.method), { method: r.method, count: 0, amount: 0 });
    rm.count++; rm.amount += r.amount;
    const rr = bucket(refundSummary.byReason, norm(r.reason), { reason: r.reason, count: 0, amount: 0 });
    rr.count++; rr.amount += r.amount;
    refundSummary.rows.push({
      id: r.id, visitId: r.visitId, patientId: r.patientId,
      patientName: v ? v.patientName : '', kind: r.kind,
      amount: round2(r.amount), method: r.method, reason: r.reason,
      date: r.day, creditNoteNumber: r.creditNoteNumber
    });
  }

  const finish = b => ({
    billed: round2(b.billed), grossCollected: round2(b.grossCollected),
    refunds: round2(b.refunds),
    netCollected: round2(b.grossCollected - b.refunds),
    balance: round2(b.billed - (b.grossCollected - b.refunds)),
    cases: b.cases || 0
  });
  const revenue = {
    totals: Object.assign(finish(totals), { encounters: encountersInPeriod, payments: paymentsInPeriod }),
    overpaymentExcluded: round2(overpaymentExcluded),
    byDoctor: [...byDoctor.values()].map(b => Object.assign(
      { doctorId: b.doctorId, doctor: b.doctor }, finish(b)))
      .sort((a, b) => b.netCollected - a.netCollected),
    byDepartment: [...byDept.values()].map(b => Object.assign(
      { department: b.department }, finish(b)))
      .sort((a, b) => b.netCollected - a.netCollected),
    byServiceCategory: Object.keys(SERVICE_LABELS).map(k => Object.assign(
      { service: k, serviceLabel: SERVICE_LABELS[k] }, finish(byServiceCategory[k]))),
    byServiceItem: [...byItem.values()].map(b => Object.assign(
      { item: b.item, service: b.service, serviceLabel: b.serviceLabel, lines: b.lines }, finish(b)))
      .sort((a, b) => b.netCollected - a.netCollected).slice(0, 100),
    byPaymentMethod: [...byMethod.values()].map(b => ({
      method: b.method, payments: b.payments, refundCount: b.refundCount,
      grossCollected: round2(b.grossCollected), refunds: round2(b.refunds),
      netCollected: round2(b.grossCollected - b.refunds)
    })).sort((a, b) => b.netCollected - a.netCollected),
    byDay: [...byDay.values()].map(b => Object.assign({ date: b.date }, finish(b)))
      .sort((a, b) => a.date.localeCompare(b.date))
  };

  // ---- ageing (balances owed as of `to`) --------------------------------
  const ageingBuckets = AGE_BUCKETS.map(b => ({ key: b.key, label: b.label, visits: 0, amount: 0 }));
  const ageingRows = [];
  for (const v of visits) {
    if (!visitMatches(v) || v.billedTotal <= 0 || !v.day || v.day > to) continue;
    const paidNet = ageingPaidNet.get(v.visitId) || 0;
    const balance = round2(v.billedTotal - paidNet);
    if (balance <= 0.005) continue;
    const ageDays = Math.max(0, daysBetween(v.day, to));
    const idx = AGE_BUCKETS.findIndex(b => ageDays >= b.min && ageDays <= b.max);
    ageingBuckets[idx].visits++;
    ageingBuckets[idx].amount += balance;
    ageingRows.push({
      patientId: v.patientId, patientName: v.patientName, visitId: v.visitId,
      date: v.day, ageDays, bucket: AGE_BUCKETS[idx].key,
      department: v.department, doctor: v.doctor ? v.doctor.name : 'Walk-in',
      billed: round2(v.billedTotal), paidNet: round2(paidNet), balance
    });
  }
  ageingRows.sort((a, b) => b.ageDays - a.ageDays || b.balance - a.balance);
  const ageing = {
    asOf: to,
    buckets: ageingBuckets.map(b => ({ key: b.key, label: b.label, visits: b.visits, amount: round2(b.amount) })),
    totalVisits: ageingRows.length,
    totalAmount: round2(ageingRows.reduce((s, r) => s + r.balance, 0)),
    rows: ageingRows.slice(0, AGEING_LIST_LIMIT),
    truncated: ageingRows.length > AGEING_LIST_LIMIT
  };

  // ---- income / commission (source of truth) + reconciliation -----------
  const income = await commission.computeIncome({ from, to });
  const sumNet = rows => round2(rows.reduce((s, r) => s + r.netCollected, 0));
  const filtered = Boolean(filters.department || filters.service || filters.doctorId || filters.method);
  const checks = [
    { name: 'Net collected: total vs sum by payment method', expected: revenue.totals.netCollected, actual: sumNet(revenue.byPaymentMethod) },
    { name: 'Net collected: total vs sum by service', expected: revenue.totals.netCollected, actual: sumNet(revenue.byServiceCategory) },
    { name: 'Net collected: total vs sum by doctor (incl. walk-in)', expected: revenue.totals.netCollected, actual: sumNet(revenue.byDoctor) },
    { name: 'Net collected: total vs sum by day', expected: revenue.totals.netCollected, actual: sumNet(revenue.byDay) },
    { name: 'Net collected vs income report (unfiltered)', expected: income.grandCollected, actual: revenue.totals.netCollected, onlyWhenUnfiltered: true },
    { name: 'Refunds total vs income report refunds (unfiltered)', expected: (income.refunds || {}).total || 0, actual: refundSummary.totalAmount, onlyWhenUnfiltered: true },
    { name: 'Billed vs income report (unfiltered)', expected: income.grandBilled, actual: revenue.totals.billed, onlyWhenUnfiltered: true }
  ].map(c => {
    const difference = round2(c.actual - c.expected);
    const applicable = !c.onlyWhenUnfiltered || !filtered;
    return {
      name: c.name, expected: round2(c.expected), actual: round2(c.actual),
      difference, applicable,
      ok: applicable ? Math.abs(difference) <= 0.01 : null,
      note: applicable ? '' : 'Filters applied — income report total is unfiltered, difference expected.'
    };
  });
  const reconciliation = {
    incomeGrandBilled: income.grandBilled,
    incomeGrandCollected: income.grandCollected, // net of completed refunds
    incomeRefundsTotal: (income.refunds || {}).total || 0,
    refundsDeducted: revenue.totals.refunds,
    filtered, checks,
    ok: checks.every(c => c.ok !== false)
  };

  // Day closes (WS1 cash-up) — surfaced for tie-out, read defensively.
  const closeRows = await safeAll(
    'SELECT * FROM day_closes WHERE close_date >= ? AND close_date <= ? ORDER BY close_date', [from, to]);
  const dayCloses = (closeRows || []).map(r => {
    const out = {
      id: r.id, closeDate: r.close_date, status: r.status,
      periodStart: r.period_start || null, periodEnd: r.period_end || null,
      timezone: r.timezone || 'Africa/Accra',
      signedBy: r.signed_by_name || '', signedAt: r.signed_at || null
    };
    if (isAdmin) {
      out.commissionLiability = round2(r.commission_liability);
      try { out.totals = r.totals_json ? JSON.parse(r.totals_json) : null; } catch (e) { out.totals = null; }
    }
    return out;
  });

  const report = {
    period: { from, to, preset: filters.preset },
    filters: {
      department: filters.department || null, service: filters.service || null,
      doctorId: filters.doctorId || null, method: filters.method || null
    },
    access: isAdmin ? 'admin-full' : 'billing-limited',
    generatedAt: new Date().toISOString(),
    notes, revenue, ageing,
    refunds: {
      available: refundsAvailable,
      count: refundSummary.count,
      totalAmount: round2(refundSummary.totalAmount),
      deductedFromRevenue: revenue.totals.refunds,
      nonMoneyVoidsExcluded: nonMoneyVoids,
      byMethod: [...refundSummary.byMethod.values()]
        .map(b => ({ method: b.method, count: b.count, amount: round2(b.amount) }))
        .sort((a, b) => b.amount - a.amount),
      byReason: [...refundSummary.byReason.values()]
        .map(b => ({ reason: b.reason, count: b.count, amount: round2(b.amount) }))
        .sort((a, b) => b.amount - a.amount),
      rows: refundSummary.rows.slice(0, 200)
    },
    reconciliation, dayCloses
  };

  if (!isAdmin) return report; // billing: revenue / ageing / refunds only

  // ---- commission liability (admin only, from commission util) ----------
  const liabilityDoctors = income.doctors
    .filter(d => !filters.doctorId || d.id === filters.doctorId)
    .map(d => ({
      doctorId: d.id, doctor: d.name, cases: d.cases,
      collected: d.collected, accruedInPeriod: d.accruedInPeriod,
      accruedTotal: d.accrued, paidTotal: d.paid, paidInPeriod: d.paidInPeriod,
      due: d.due, overpaid: d.overpaid, effectiveRate: d.effectiveRate
    }));
  const payouts = (await commission.listPayouts())
    .filter(p => inPeriod(dayOf(p.at)) && (!filters.doctorId || p.doctorId === filters.doctorId));
  report.commissionLiability = {
    asOf: to,
    totalDue: round2(liabilityDoctors.reduce((s, d) => s + d.due, 0)),
    accruedInPeriod: round2(liabilityDoctors.reduce((s, d) => s + d.accruedInPeriod, 0)),
    accruedTotal: round2(liabilityDoctors.reduce((s, d) => s + d.accruedTotal, 0)),
    paidTotal: round2(liabilityDoctors.reduce((s, d) => s + d.paidTotal, 0)),
    paidInPeriod: round2(payouts.reduce((s, p) => s + p.amount, 0)),
    doctors: liabilityDoctors,
    payoutsInPeriod: payouts.map(p => ({
      id: p.id, doctorId: p.doctorId, doctor: p.doctor, amount: p.amount,
      at: p.at, paidBy: p.paidBy, note: p.note
    }))
  };

  report.productivity = await buildProductivity(from, to);
  report.volumeTat = await buildVolumeTat(from, to);
  report.stock = await buildStock();
  return report;
}

// Staff productivity. Sources (documented in the response):
// registrations = audit_log 'patient.registered'; results entered /
// validations = orders.entered_at/entered_by, validated_at/
// validated_by; imaging acquired/reported = imaging_studies
// performed_at/performed_by_name, reported_at/reported_by_name.
async function buildProductivity(from, to) {
  const inPeriod = day => day && day >= from && day <= to;
  const staff = new Map();
  const person = name => {
    const key = norm(name) || 'unknown';
    if (!staff.has(key)) {
      staff.set(key, {
        staff: String(name || '').trim() || 'Unknown',
        registrations: 0, resultsEntered: 0, validations: 0,
        imagingAcquired: 0, imagingReported: 0
      });
    }
    return staff.get(key);
  };
  const auditRows = await safeAll(
    "SELECT by_name, at FROM audit_log WHERE event = 'patient.registered'") || [];
  auditRows.forEach(r => { if (inPeriod(dayOf(r.at))) person(r.by_name).registrations++; });

  const orderRows = await safeAll(
    'SELECT entered_at, entered_by, validated_at, validated_by FROM orders WHERE deleted_at IS NULL') || [];
  orderRows.forEach(o => {
    if (inPeriod(dayOf(o.entered_at))) person(o.entered_by).resultsEntered++;
    if (inPeriod(dayOf(o.validated_at))) person(o.validated_by).validations++;
  });

  const studyRows = await safeAll(
    'SELECT performed_at, performed_by_name, reported_at, reported_by_name, status FROM imaging_studies') || [];
  studyRows.forEach(s => {
    if (String(s.status || '').toLowerCase() === 'cancelled') return;
    if (inPeriod(dayOf(s.performed_at))) person(s.performed_by_name).imagingAcquired++;
    if (inPeriod(dayOf(s.reported_at))) person(s.reported_by_name).imagingReported++;
  });

  return {
    sources: {
      registrations: "audit_log event 'patient.registered'",
      resultsEntered: 'orders.entered_at / entered_by',
      validations: 'orders.validated_at / validated_by',
      imagingAcquired: 'imaging_studies.performed_at / performed_by_name',
      imagingReported: 'imaging_studies.reported_at / reported_by_name'
    },
    rows: [...staff.values()].sort((a, b) =>
      (b.registrations + b.resultsEntered + b.validations + b.imagingAcquired + b.imagingReported) -
      (a.registrations + a.resultsEntered + a.validations + a.imagingAcquired + a.imagingReported))
  };
}

// Simple volume + median TAT (WS3 owns the full TAT dashboard).
// Lab TAT = ordered_at -> validated_at; imaging = created_at -> reported_at.
async function buildVolumeTat(from, to) {
  const inPeriod = day => day && day >= from && day <= to;
  const lab = new Map(), imaging = new Map();
  const orderRows = await safeAll(
    `SELECT item, type, status, result_status, ordered_at, validated_at
     FROM orders WHERE deleted_at IS NULL`) || [];
  orderRows.forEach(o => {
    if (String(o.type || '') !== 'Laboratory' || !inPeriod(dayOf(o.ordered_at))) return;
    const key = norm(o.item) || 'unspecified';
    if (!lab.has(key)) lab.set(key, { item: o.item || 'Unspecified', count: 0, validated: 0, tat: [] });
    const b = lab.get(key);
    b.count++;
    const validated = /validated|completed/i.test(String(o.result_status || o.status || ''));
    if (validated && o.validated_at) {
      b.validated++;
      const h = hoursBetween(o.ordered_at, o.validated_at);
      if (h !== null) b.tat.push(h);
    }
  });
  const studyRows = await safeAll(
    `SELECT study_description, modality, status, created_at, reported_at
     FROM imaging_studies`) || [];
  studyRows.forEach(s => {
    if (String(s.status || '').toLowerCase() === 'cancelled' || !inPeriod(dayOf(s.created_at))) return;
    const key = norm(s.study_description) + '|' + String(s.modality || '');
    if (!imaging.has(key)) {
      imaging.set(key, { item: s.study_description || 'Unspecified', modality: s.modality || '', count: 0, reported: 0, tat: [] });
    }
    const b = imaging.get(key);
    b.count++;
    if (s.reported_at) {
      b.reported++;
      const h = hoursBetween(s.created_at, s.reported_at);
      if (h !== null) b.tat.push(h);
    }
  });
  const finishRows = (map, doneKey) => [...map.values()].map(b => {
    const out = { item: b.item, count: b.count, medianTatHours: median(b.tat), tatSample: b.tat.length };
    if (b.modality !== undefined) out.modality = b.modality;
    out[doneKey] = b[doneKey];
    return out;
  }).sort((a, b) => b.count - a.count);
  return {
    lab: finishRows(lab, 'validated'),
    imaging: finishRows(imaging, 'reported'),
    note: 'Median turnaround: lab ordered to validated; imaging requested (created) to reported. Simple summary only.'
  };
}

// Stock snapshot as of today. stock_items has no cost price today,
// so department value is quantity-only unless a cost column appears
// (checked defensively); pharmacy batches do carry unit_cost and
// are included as the Pharmacy department with a real value.
async function buildStock() {
  const today = new Date().toISOString().slice(0, 10);
  const soonLimit = addDays(today, EXPIRY_SOON_DAYS);
  const depts = new Map();
  const dept = name => {
    if (!depts.has(name)) {
      depts.set(name, {
        department: name, batches: 0, quantity: 0, lowStock: 0,
        expiredBatches: 0, expiredQuantity: 0, expiringSoonBatches: 0,
        expiringSoonQuantity: 0, value: 0, expiredValue: 0,
        expiringSoonValue: 0, costedBatches: 0
      });
    }
    return depts.get(name);
  };
  const addBatch = (deptName, qty, expiry, unitCost, minLevel) => {
    const d = dept(deptName);
    const q = Number(qty) || 0;
    d.batches++; d.quantity += q;
    if (minLevel != null && q <= (Number(minLevel) || 0)) d.lowStock++;
    const cost = unitCost == null || unitCost === '' ? null : Number(unitCost);
    const value = cost !== null && Number.isFinite(cost) ? q * cost : null;
    if (value !== null) { d.value += value; d.costedBatches++; }
    const exp = dayOf(expiry);
    if (exp && exp < today) {
      d.expiredBatches++; d.expiredQuantity += q;
      if (value !== null) d.expiredValue += value;
    } else if (exp && exp <= soonLimit) {
      d.expiringSoonBatches++; d.expiringSoonQuantity += q;
      if (value !== null) d.expiringSoonValue += value;
    }
  };

  const items = await safeAll('SELECT * FROM stock_items WHERE active = 1') || [];
  items.forEach(r => addBatch(
    r.department || 'Unspecified', r.quantity, r.expiry_date,
    r.cost_price != null ? r.cost_price : (r.unit_cost != null ? r.unit_cost : r.cost),
    r.min_level));
  const batches = await safeAll(
    'SELECT quantity, expiry_date, unit_cost FROM pharmacy_batches') || [];
  batches.forEach(r => addBatch('Pharmacy', r.quantity, r.expiry_date, r.unit_cost, null));

  const rows = [...depts.values()].map(d => ({
    department: d.department, batches: d.batches,
    quantity: round2(d.quantity), lowStock: d.lowStock,
    expiredBatches: d.expiredBatches, expiredQuantity: round2(d.expiredQuantity),
    expiringSoonBatches: d.expiringSoonBatches,
    expiringSoonQuantity: round2(d.expiringSoonQuantity),
    value: d.costedBatches ? round2(d.value) : null,
    expiredValue: d.costedBatches ? round2(d.expiredValue) : null,
    expiringSoonValue: d.costedBatches ? round2(d.expiringSoonValue) : null,
    costedBatches: d.costedBatches
  })).sort((a, b) => a.department.localeCompare(b.department));
  const costed = rows.filter(r => r.value !== null);
  return {
    asOf: today, expirySoonDays: EXPIRY_SOON_DAYS,
    byDepartment: rows,
    totalValue: costed.length ? round2(costed.reduce((s, r) => s + r.value, 0)) : null,
    note: 'Stock items carry no cost price, so laboratory/radiography/sonography value is quantity-only; pharmacy batches carry unit cost and are valued. Expiring soon = expiry within ' + EXPIRY_SOON_DAYS + ' days.'
  };
}

async function listFilterOptions() {
  const { visits, doctors } = await loadVisits();
  const departments = [...new Set(visits.map(v => v.department))].sort();
  const paymentRows = await db.prepare(
    "SELECT DISTINCT method FROM billing_payments WHERE (status = 'successful' OR (status = 'voided' AND received_at IS NOT NULL))").all();
  const methods = [...new Set(paymentRows.map(r => String(r.method || '').trim()).filter(Boolean))].sort();
  return {
    departments,
    services: Object.keys(SERVICE_LABELS).map(k => ({ value: k, label: SERVICE_LABELS[k] })),
    doctors: doctors.filter(d => d.active).map(d => ({ id: d.id, name: d.name })),
    methods
  };
}

// ---- exports (built from the role-filtered report object) ---------------
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function reportSections(report) {
  const m = n => (Number(n) || 0).toFixed(2);
  const sections = [];
  const t = report.revenue.totals;
  sections.push({
    title: 'Summary',
    head: ['Measure', 'Amount (GHS)'],
    rows: [
      ['Billed (visit date)', m(t.billed)],
      ['Gross collected (received date)', m(t.grossCollected)],
      ['Refunds deducted', m(t.refunds)],
      ['Net collected', m(t.netCollected)],
      ['Billed minus net collected (period)', m(t.balance)],
      ['Unpaid balances owed (ageing total)', m(report.ageing.totalAmount)],
      ['Visits billed in period', t.encounters],
      ['Payments received in period', t.payments]
    ]
  });
  const revRows = rows => rows.map(r => [r.label, m(r.billed), m(r.grossCollected), m(r.refunds), m(r.netCollected), m(r.balance)]);
  const revHead = ['', 'Billed', 'Gross collected', 'Refunds', 'Net collected', 'Balance'];
  sections.push({ title: 'Revenue by requesting doctor', head: revHead,
    rows: revRows(report.revenue.byDoctor.map(r => Object.assign({ label: r.doctor }, r))) });
  sections.push({ title: 'Revenue by department', head: revHead,
    rows: revRows(report.revenue.byDepartment.map(r => Object.assign({ label: r.department }, r))) });
  sections.push({ title: 'Revenue by service', head: revHead,
    rows: revRows(report.revenue.byServiceCategory.map(r => Object.assign({ label: r.serviceLabel }, r))) });
  sections.push({ title: 'Revenue by service item', head: ['Item', 'Service', 'Lines', 'Billed', 'Gross collected', 'Refunds', 'Net collected'],
    rows: report.revenue.byServiceItem.map(r => [r.item, r.serviceLabel, r.lines, m(r.billed), m(r.grossCollected), m(r.refunds), m(r.netCollected)]) });
  sections.push({ title: 'Revenue by payment method', head: ['Method', 'Payments', 'Gross collected', 'Refunds', 'Net collected'],
    rows: report.revenue.byPaymentMethod.map(r => [r.method, r.payments, m(r.grossCollected), m(r.refunds), m(r.netCollected)]) });
  sections.push({ title: 'Revenue by day', head: revHead,
    rows: revRows(report.revenue.byDay.map(r => Object.assign({ label: r.date }, r))) });
  sections.push({ title: 'Unpaid balances ageing (as of ' + report.ageing.asOf + ')',
    head: ['Age', 'Visits', 'Amount owed'],
    rows: report.ageing.buckets.map(b => [b.label, b.visits, m(b.amount)]) });
  sections.push({ title: 'Unpaid balance detail', head: ['Patient', 'Patient ID', 'Visit', 'Date', 'Age (days)', 'Department', 'Doctor', 'Billed', 'Paid (net)', 'Balance'],
    rows: report.ageing.rows.map(r => [r.patientName, r.patientId, r.visitId, r.date, r.ageDays, r.department, r.doctor, m(r.billed), m(r.paidNet), m(r.balance)]) });
  sections.push({ title: 'Refunds summary', head: ['Measure', 'Value'],
    rows: [['Completed refunds in period', report.refunds.count],
      ['Total refunded', m(report.refunds.totalAmount)]] });
  sections.push({ title: 'Refunds by method', head: ['Method', 'Count', 'Amount'],
    rows: report.refunds.byMethod.map(r => [r.method, r.count, m(r.amount)]) });
  sections.push({ title: 'Refunds by reason', head: ['Reason', 'Count', 'Amount'],
    rows: report.refunds.byReason.map(r => [r.reason, r.count, m(r.amount)]) });
  sections.push({ title: 'Reconciliation', head: ['Check', 'Expected', 'Actual', 'Difference', 'OK'],
    rows: report.reconciliation.checks.map(c => [c.name, m(c.expected), m(c.actual), m(c.difference),
      c.ok === null ? 'n/a (filtered)' : (c.ok ? 'Yes' : 'NO — investigate')]) });

  if (report.commissionLiability) {
    const c = report.commissionLiability;
    sections.push({ title: 'Commission liability (as of ' + c.asOf + ')',
      head: ['Doctor', 'Cases', 'Collected', 'Accrued (period)', 'Accrued (total)', 'Paid (total)', 'Paid (period)', 'Due'],
      rows: c.doctors.map(d => [d.doctor, d.cases, m(d.collected), m(d.accruedInPeriod),
        m(d.accruedTotal), m(d.paidTotal), m(d.paidInPeriod), m(d.due)]) });
    sections.push({ title: 'Commission payouts in period', head: ['Doctor', 'Amount', 'Paid at', 'Paid by', 'Note'],
      rows: c.payoutsInPeriod.map(p => [p.doctor, m(p.amount), p.at, p.paidBy, p.note]) });
  }
  if (report.productivity) {
    sections.push({ title: 'Staff productivity',
      head: ['Staff', 'Registrations', 'Results entered', 'Validations', 'Imaging acquired', 'Imaging reported'],
      rows: report.productivity.rows.map(r => [r.staff, r.registrations, r.resultsEntered,
        r.validations, r.imagingAcquired, r.imagingReported]) });
  }
  if (report.volumeTat) {
    sections.push({ title: 'Lab volume and median TAT (hours)', head: ['Panel / test', 'Count', 'Validated', 'Median TAT h'],
      rows: report.volumeTat.lab.map(r => [r.item, r.count, r.validated, r.medianTatHours == null ? '' : r.medianTatHours]) });
    sections.push({ title: 'Imaging volume and median TAT (hours)', head: ['Exam', 'Modality', 'Count', 'Reported', 'Median TAT h'],
      rows: report.volumeTat.imaging.map(r => [r.item, r.modality, r.count, r.reported, r.medianTatHours == null ? '' : r.medianTatHours]) });
  }
  if (report.stock) {
    sections.push({ title: 'Stock value and expiry risk (as of ' + report.stock.asOf + ')',
      head: ['Department', 'Batches', 'Quantity', 'Low stock', 'Expired batches', 'Expired qty', 'Expiring soon batches', 'Expiring soon qty', 'Value (GHS)'],
      rows: report.stock.byDepartment.map(r => [r.department, r.batches, r.quantity, r.lowStock,
        r.expiredBatches, r.expiredQuantity, r.expiringSoonBatches, r.expiringSoonQuantity,
        r.value === null ? 'quantity only (no cost price)' : m(r.value)]) });
  }
  return sections;
}
function csvCell(v) { return csvSafeCell(v); }
function exportTitle(report) {
  return 'Management report ' + report.period.from + ' to ' + report.period.to;
}
function buildCsv(report) {
  const lines = [[exportTitle(report)], ['Generated', report.generatedAt], []];
  report.notes.forEach(n => lines.push(['Note', n]));
  lines.push([]);
  reportSections(report).forEach(s => {
    lines.push([s.title]);
    lines.push(s.head);
    s.rows.forEach(r => lines.push(r));
    lines.push([]);
  });
  return lines.map(r => r.map(csvCell).join(',')).join('\n') + '\n';
}
function buildHtml(report, forPrint) {
  const tables = reportSections(report).map(s =>
    '<h2>' + esc(s.title) + '</h2><table border="1" cellspacing="0" cellpadding="5"><thead><tr>' +
    s.head.map(h => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' +
    s.rows.map(r => '<tr>' + r.map(c => '<td>' + esc(c) + '</td>').join('') + '</tr>').join('') +
    '</tbody></table>').join('\n');
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + esc(exportTitle(report)) + '</title>' +
    '<style>body{font-family:Arial,sans-serif;font-size:12px;color:#111}table{border-collapse:collapse;margin:0 0 18px;width:100%}' +
    'th{background:#eee;text-align:left}h1{font-size:18px}h2{font-size:14px;margin:16px 0 6px}' +
    (forPrint ? '@media print{body{margin:10mm}}' : '') + '</style></head><body>' +
    '<h1>' + esc(exportTitle(report)) + '</h1>' +
    '<p>Generated ' + esc(report.generatedAt) + '</p>' +
    report.notes.map(n => '<p>' + esc(n) + '</p>').join('') + tables +
    (forPrint ? '<script>window.print()<\/script>' : '') +
    '</body></html>';
}

module.exports = {
  parseFilters, buildReport, listFilterOptions,
  buildCsv, buildHtml, reportSections, SERVICE_LABELS, AGE_BUCKETS
};
