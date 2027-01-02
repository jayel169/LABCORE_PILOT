// routes/commission.js
// Server-side income + doctor commission API (v6).
//
// Access matrix (see also middleware/money-policy.js):
//   GET  /income/summary        admin (with commission) + billing +
//                               receptionist (income only, no commission)
//   POST /income/export         admin + billing + receptionist
//                               (non-admin export has no commission)
//   GET  /commission/summary    admin only
//   PUT  /commission/rates      admin only, audit-logged
//   POST /commission/payouts    admin only, audit-logged, overpayment rejected
//   GET  /commission/payouts    admin only
//   POST /commission/export     admin only, audit-logged, returns CSV
//   POST /commission/import-local  admin only (first-load localStorage import)
//   GET/POST/PUT/DELETE /referring-doctors  registration roles (no money data)
//   POST /referring-doctors/import          registration roles (dedupe merge)
const express = require('express');
const crypto = require('crypto');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { csvSafeCell } = require('../utils/security');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const securityFeatures = require('../utils/security-features');
const commission = require('../utils/commission');
const patientAge = require('../utils/patient-age');

const router = express.Router();
// Scoped to this router's own prefixes only: mounted at /api, an
// unscoped requireAuth would also intercept /api/health and misc routes.
router.use(['/income', '/commission', '/referring-doctors'], requireAuth);

const REGISTER_ROLES = ['admin', 'receptionist', 'scientist', 'nurse', 'doctor', 'billing'];

function parsePeriod(req) {
  const today = new Date().toISOString().slice(0, 10);
  const valid = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
  const from = valid(req.query.from) ? req.query.from : (valid((req.body || {}).from) ? req.body.from : today);
  const to = valid(req.query.to) ? req.query.to : (valid((req.body || {}).to) ? req.body.to : today);
  if (from > to) return null;
  return { from, to };
}

function csvCell(v) { return csvSafeCell(v); }
function toCsv(rows) {
  return rows.map(r => r.map(csvCell).join(',')).join('\n') + '\n';
}

// Income view: billing/receptionist see income without any commission
// data (no rates, doctors, accrued/due — commission:null). Only a real
// admin (or admin-power custom role, a full administrator) gets it.
function incomeView(data, includeCommission) {
  const view = {
    period: data.period,
    totals: {},
    grandBilled: data.grandBilled,
    grandCollected: data.grandCollected,
    encounters: data.encounters,
    daily: data.daily,
    // v8.9.16: every department (no commission fields in these rows,
    // so receptionist sees departments without doctor commission).
    byDepartment: data.byDepartment || [],
    walkIn: data.walkIn,
    refunds: data.refunds
  };
  ['lab', 'rad', 'sono', 'other'].forEach(k => {
    view.totals[k] = {
      count: data.totals[k].count,
      billed: data.totals[k].billed,
      collected: data.totals[k].collected,
      amount: data.totals[k].amount
    };
    if (includeCommission) {
      view.totals[k].commissionAccrued = data.totals[k].commissionAccrued;
      view.totals[k].rate = data.totals[k].rate;
    }
  });
  if (includeCommission) {
    view.rates = data.rates;
    view.doctors = data.doctors;
    view.commission = data.commission;
  } else {
    view.commission = null;
  }
  return view;
}

router.get('/income/summary', requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  const period = parsePeriod(req);
  if (!period) return res.status(400).json({ error: 'invalid_period' });
  const data = await commission.computeIncome(period);
  res.json(incomeView(data, req.user.role === 'admin' || req.user.hasAdminPower === true));
});


/* =========================================================
   GET /income/visits — v8.9.18 visit-level income table.
   One row per visit: patient, age, sex, each diagnostic request
   with its price, total billed, discount, amount paid, balance,
   billing status, registered by, timestamp. Newest first.
   Filters: from/to (date or datetime), department, status,
   method, registeredBy, q (patient/visit search).
   ========================================================= */
router.get('/income/visits', requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  const period = parsePeriod(req);
  if (!period) return res.status(400).json({ error: 'invalid_period' });
  const fromTs = String(req.query.fromTs || (period.from + 'T00:00:00'));
  const toTs = String(req.query.toTs || (period.to + 'T23:59:59.999'));
  const encRows = await db.prepare(
    `SELECT e.visit_id, e.patient_id, e.department, e.service, e.status,
            e.created_at, e.data_json,
            p.full_name, p.dob, p.sex, p.data_json AS patient_json
       FROM encounters e JOIN patients p ON p.id = e.patient_id
      WHERE e.deleted_at IS NULL
        AND COALESCE(e.created_at, e.date) >= ? AND COALESCE(e.created_at, e.date) <= ?
      ORDER BY COALESCE(e.created_at, e.date) DESC, e.visit_id DESC
      LIMIT 5000`
  ).all(fromTs, toTs);
  const visitIds = encRows.map(r => r.visit_id);
  const paymentsByVisit = {};
  if (visitIds.length) {
    const marks = visitIds.map(() => '?').join(',');
    const pays = await db.prepare(
      `SELECT visit_id, amount, method, status, refunded_amount, reversed_amount, received_at
         FROM billing_payments WHERE visit_id IN (${marks})`
    ).all(...visitIds);
    pays.forEach(pay => {
      const bucket = paymentsByVisit[pay.visit_id] ||
        (paymentsByVisit[pay.visit_id] = { paid: 0, refunded: 0, methods: new Set() });
      // v8.9.29 (B1): settled payments are status 'successful' (a fully
      // voided settled payment stays 'voided' with received_at). The
      // old 'completed' check counted nothing, so Visit Income showed
      // paid = 0. refunded_amount already INCLUDES reversals
      // (utils/refunds.js adds the reversal take to both columns), so
      // subtracting reversed_amount too double-counted every reversal.
      const status = String(pay.status || '').toLowerCase();
      const settled = status === 'successful' || status === 'completed' ||
        (status === 'voided' && pay.received_at);
      if (settled) {
        bucket.paid += (Number(pay.amount) || 0) -
          (Number(pay.refunded_amount) || 0);
        bucket.refunded += (Number(pay.refunded_amount) || 0);
        if (pay.method) bucket.methods.add(pay.method);
      }
    });
  }
  const ageOf = (dob, at) => {
    if (!dob) return null;
    const born = new Date(dob); const when = at ? new Date(at) : new Date();
    if (isNaN(born) || isNaN(when)) return null;
    let age = when.getFullYear() - born.getFullYear();
    const m = when.getMonth() - born.getMonth();
    if (m < 0 || (m === 0 && when.getDate() < born.getDate())) age -= 1;
    return age >= 0 && age < 150 ? age : null;
  };
  const money = n => Math.round((Number(n) || 0) * 100) / 100;
  let rows = encRows.map(r => {
    let enc = {}; try { enc = JSON.parse(r.data_json || '{}'); } catch (e) {}
    let pat = {}; try { pat = JSON.parse(r.patient_json || '{}'); } catch (e) {}
    const lines = (Array.isArray(enc.billing) ? enc.billing : [])
      .filter(l => l && !l.voided)
      .map(l => ({
        item: l.item || 'Item',
        department: l.department || r.department || '',
        price: money(l.amount != null ? l.amount : l.unitPrice)
      }));
    const requests = lines.length ? lines
      : (Array.isArray(enc.orders) ? enc.orders : [])
          .filter(o => o && o.status !== 'Cancelled' && !o.deleted)
          .map(o => ({ item: o.item || 'Test', department: o.department || r.department || '', price: 0 }));
    const gross = money(requests.reduce((s, l) => s + l.price, 0));
    const discount = money(enc.discount != null ? enc.discount
      : enc.discountAmount != null ? enc.discountAmount
      : (Array.isArray(enc.billingAdjustments) ? enc.billingAdjustments : [])
          .filter(a => a && a.type === 'discount')
          .reduce((s, a) => s + (Number(a.amount) || 0), 0));
    const billed = money(Math.max(0, gross - discount));
    const pay = paymentsByVisit[r.visit_id] || { paid: 0, refunded: 0, methods: new Set() };
    const paid = money(pay.paid);
    const balance = money(billed - paid);
    const voided = String(r.status || '').toLowerCase() === 'cancelled' ||
      String(enc.paymentStatus || '').toLowerCase() === 'voided';
    const status = voided ? 'Voided'
      : balance < -0.001 ? 'Refund due'
      : billed <= 0.001 ? (paid > 0.001 ? 'Refund due' : 'No charge')
      : balance <= 0.001 ? 'Paid'
      : paid > 0.001 ? 'Partial' : 'Unpaid';
    return {
      visitId: r.visit_id,
      patientId: r.patient_id,
      patientName: r.full_name || pat.fullName || 'Unknown',
      age: patientAge.displayAge(r.dob || pat.dob, r.created_at ? new Date(r.created_at) : new Date()),
      sex: r.sex || pat.sex || '',
      requests,
      departments: Array.from(new Set(requests.map(l => l.department).filter(Boolean))),
      totalBilled: billed,
      grossBilled: gross,
      discount,
      amountPaid: paid,
      refunded: money(pay.refunded),
      balance: Math.max(0, balance),
      billingStatus: status,
      paymentMethods: Array.from(pay.methods),
      registeredBy: enc.registeredBy || pat.registeredBy || '',
      registeredById: enc.registeredById || '',
      timestamp: r.created_at || enc.createdAt || enc.date || null
    };
  });
  // v8.9.47: registrar choices stay stable after filtering (active
  // front-desk/admin staff + anyone named on rows in the period), so
  // filtering by Priscilla does not make Florence/Lizzy disappear.
  const registrarSet = new Set(rows.map(r => r.registeredBy).filter(Boolean));
  try {
    const staffRows = await db.prepare(
      `SELECT name FROM staff WHERE status = 'active' AND deleted_at IS NULL
        AND role IN ('admin', 'billing', 'receptionist')`).all();
    staffRows.forEach(s => { if (s.name) registrarSet.add(s.name); });
  } catch (e) { /* rows-only fallback */ }
  const registrars = Array.from(registrarSet).sort();
  const q = String(req.query.q || '').trim().toLowerCase();
  const dept = String(req.query.department || '').trim().toLowerCase();
  const statusF = String(req.query.status || '').trim().toLowerCase();
  const method = String(req.query.method || '').trim().toLowerCase();
  const regBy = String(req.query.registeredBy || '').trim().toLowerCase();
  rows = rows.filter(row =>
    (!q || row.patientName.toLowerCase().includes(q) || row.visitId.toLowerCase().includes(q)) &&
    (!dept || row.departments.some(d => d.toLowerCase() === dept)) &&
    (!statusF || row.billingStatus.toLowerCase() === statusF) &&
    (!method || row.paymentMethods.some(m => m.toLowerCase() === method)) &&
    (!regBy || row.registeredBy.toLowerCase() === regBy));
  const totals = rows.reduce((acc, row) => {
    acc.billed += row.totalBilled; acc.discount += row.discount;
    acc.paid += row.amountPaid; acc.balance += row.balance;
    acc.refunded += row.refunded; return acc;
  }, { billed: 0, discount: 0, paid: 0, balance: 0, refunded: 0 });
  Object.keys(totals).forEach(k => { totals[k] = money(totals[k]); });
  res.json({ period, rows, totals, count: rows.length, registrars });
});

router.get('/commission/summary', requireRole('admin'), async (req, res) => {
  const period = parsePeriod(req);
  if (!period) return res.status(400).json({ error: 'invalid_period' });
  const data = await commission.computeIncome(period);
  data.payouts = await commission.listPayouts();
  res.json(data);
});

router.put('/commission/rates', requireRole('admin'), async (req, res) => {
  const body = req.body || {};
  const next = {};
  for (const k of commission.SERVICES) {
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < 0 || v > 100) {
      return res.status(400).json({ error: 'invalid_rate', message: 'Rates must be between 0 and 100%.' });
    }
    next[k] = Math.round(v * 100) / 100;
  }
  const before = await commission.getRates();
  const now = new Date().toISOString();
  for (const k of commission.SERVICES) {
    await db.prepare(
      'INSERT INTO commission_rates (service, rate, updated_at, updated_by) VALUES (?,?,?,?) ' +
      'ON CONFLICT(service) DO UPDATE SET rate = excluded.rate, updated_at = excluded.updated_at, updated_by = excluded.updated_by'
    ).run(k, next[k], now, req.user.name);
  }
  await writeAudit(req, 'commission.rates_changed', {
    entity: 'commission_rates', entityId: 'service-rates', before, after: next,
    note: `Commission rates: Lab ${next.lab}% · Radiography ${next.rad}% · Sonography ${next.sono}%`
  });
  res.json({ ok: true, rates: next });
});

router.get('/commission/payouts', requireRole('admin'), async (req, res) => {
  res.json(await commission.listPayouts());
});

router.post('/commission/payouts', requireRole('admin'), async (req, res) => {
  const body = req.body || {};
  const doctorId = String(body.doctorId || body.id || '').trim();
  const amount = Math.round((Number(body.amount) || 0) * 100) / 100;
  if (!doctorId) return res.status(400).json({ error: 'doctor_required' });
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
    return res.status(400).json({ error: 'invalid_amount', message: 'Enter an amount greater than zero.' });
  }
  const clientRequestId = String(body.clientRequestId || '').trim() || null;
  if (!clientRequestId) {
    return res.status(400).json({ error: 'client_request_id_required',
      message: 'Payouts require an idempotency key (clientRequestId).' });
  }
  if (clientRequestId) {
    const existing = await db.prepare(
      'SELECT * FROM commission_payouts WHERE client_request_id = ?'
    ).get(clientRequestId);
    if (existing) {
      return res.json({ ok: true, duplicate: true, payoutId: existing.id, amount: commission.round2(existing.amount) });
    }
  }
  const dueInfo = await commission.doctorDue(doctorId);
  if (amount > dueInfo.due + 0.001) {
    return res.status(409).json({
      error: 'overpayment',
      message: `Amount exceeds commission due (${dueInfo.due.toFixed(2)}).`,
      due: dueInfo.due
    });
  }
  const doctors = await commission.listDoctors(true);
  const doc = doctors.find(d => d.id === doctorId);
  const doctorName = String(body.doctorName || (doc && doc.name) || dueInfo.name || doctorId);
  const id = 'CPO-' + uuid().slice(0, 12).toUpperCase();
  const now = new Date().toISOString();
  try {
    await db.prepare(
      'INSERT INTO commission_payouts (id, doctor_id, doctor_name, amount, note, period_from, period_to, ' +
      'paid_at, paid_by_id, paid_by_name, source, client_request_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(id, doctorId, doctorName, amount, String(body.note || '').slice(0, 300),
      body.periodFrom || null, body.periodTo || null, now,
      req.user.id, req.user.name, 'server', clientRequestId);
  } catch (e) {
    if (clientRequestId && /unique|duplicate/i.test(String(e.message))) {
      const existing = await db.prepare(
        'SELECT * FROM commission_payouts WHERE client_request_id = ?'
      ).get(clientRequestId);
      if (existing) return res.json({ ok: true, duplicate: true, payoutId: existing.id });
    }
    throw e;
  }
  await writeAudit(req, 'commission.payout_recorded', {
    entity: 'commission_payout', entityId: id,
    after: { doctorId, doctorName, amount, dueBefore: dueInfo.due },
    note: `Commission paid to ${doctorName}: GHS ${amount.toFixed(2)}` +
      (body.note ? ' · ' + String(body.note).slice(0, 200) : '')
  });
  const after = await commission.doctorDue(doctorId);
  res.status(201).json({ ok: true, payoutId: id, amount, due: after.due });
});

router.post('/commission/export', requireRole('admin'), async (req, res) => {
  const period = parsePeriod(req);
  if (!period) return res.status(400).json({ error: 'invalid_period' });
  const data = await commission.computeIncome(period);
  if (!await securityFeatures.requireLargeExportApproval(
      req, res, data.doctors.length, 'Commission export')) return;
  const rows = [[
    'Doctor', 'Phone', 'Cases (paid)', 'Collected (brought)', 'Effective %',
    'Lab %', 'Radiography %', 'Sonography %',
    'Accrued in period', 'Accrued all time', 'Paid all time', 'Commission due'
  ]];
  data.doctors.forEach(d => rows.push([
    d.name, d.phone, d.cases, d.collected.toFixed(2), d.effectiveRate,
    d.rates.lab, d.rates.rad, d.rates.sono,
    d.accruedInPeriod.toFixed(2), d.accrued.toFixed(2), d.paid.toFixed(2), d.due.toFixed(2)
  ]));
  rows.push(['Walk-in', '', data.walkIn.count, data.walkIn.collected.toFixed(2), 0,
    '', '', '', '0.00', '0.00', '0.00', '0.00']);
  await writeAudit(req, 'commission.exported', {
    entity: 'commission', entityId: period.from + '..' + period.to,
    note: `Commission export ${period.from} to ${period.to} (${data.doctors.length} doctor(s), due GHS ${data.commission.totalDue.toFixed(2)})`
  });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="commission-${period.from}-to-${period.to}.csv"`);
  res.send((await securityFeatures.exportStampLines(req, 'Commission export',
    period.from + ' to ' + period.to)).join('\n') + '\n' + toCsv(rows));
});

router.post('/income/export', requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  const period = parsePeriod(req);
  if (!period) return res.status(400).json({ error: 'invalid_period' });
  const includeCommission = req.user.role === 'admin' || req.user.hasAdminPower === true;
  const data = await commission.computeIncome(period);
  if (!await securityFeatures.requireLargeExportApproval(
      req, res, data.daily.length + data.doctors.length, 'Income export')) return;
  const rows = [['Date', 'Lab cases', 'Lab billed', 'Lab collected',
    'X-ray cases', 'X-ray billed', 'X-ray collected',
    'Sono cases', 'Sono billed', 'Sono collected', 'Other collected', 'Total collected']];
  data.daily.forEach(d => rows.push([
    d.date, d.lab.count, d.lab.billed.toFixed(2), d.lab.collected.toFixed(2),
    d.rad.count, d.rad.billed.toFixed(2), d.rad.collected.toFixed(2),
    d.sono.count, d.sono.billed.toFixed(2), d.sono.collected.toFixed(2),
    d.other.collected.toFixed(2), d.totalCollected.toFixed(2)
  ]));
  rows.push(['TOTAL', data.totals.lab.count, data.totals.lab.billed.toFixed(2), data.totals.lab.collected.toFixed(2),
    data.totals.rad.count, data.totals.rad.billed.toFixed(2), data.totals.rad.collected.toFixed(2),
    data.totals.sono.count, data.totals.sono.billed.toFixed(2), data.totals.sono.collected.toFixed(2),
    data.totals.other.collected.toFixed(2), data.grandCollected.toFixed(2)]);
  rows.push([]);
  rows.push(['BY DEPARTMENT (every department)']);
  rows.push(['Department', 'Cases', 'Billed', 'Collected (gross)', 'Refunds', 'Net collected']);
  (data.byDepartment || []).forEach(d => rows.push([
    d.department, d.count, d.billed.toFixed(2), d.grossCollected.toFixed(2),
    d.refunds.toFixed(2), d.net.toFixed(2)
  ]));
  rows.push(['TOTAL', '', data.grandBilled.toFixed(2), '', '', data.grandCollected.toFixed(2)]);
  if (includeCommission) {
    rows.push([]);
    rows.push(['SERVICE COMMISSION (accrued on collected, referred only)']);
    rows.push(['Service', 'Collected', 'Commission %', 'Accrued']);
    rows.push(['Laboratory', data.totals.lab.collected.toFixed(2), data.rates.lab, data.totals.lab.commissionAccrued.toFixed(2)]);
    rows.push(['Radiography', data.totals.rad.collected.toFixed(2), data.rates.rad, data.totals.rad.commissionAccrued.toFixed(2)]);
    rows.push(['Sonography', data.totals.sono.collected.toFixed(2), data.rates.sono, data.totals.sono.commissionAccrued.toFixed(2)]);
    rows.push([]);
    rows.push(['DOCTOR COMMISSION']);
    rows.push(['Doctor', 'Phone', 'Cases', 'Collected', 'Effective %', 'Accrued in period', 'Paid', 'Due']);
    data.doctors.forEach(d => rows.push([d.name, d.phone, d.cases, d.collected.toFixed(2),
      d.effectiveRate, d.accruedInPeriod.toFixed(2), d.paid.toFixed(2), d.due.toFixed(2)]));
  }
  rows.push(['Walk-in', '', data.walkIn.count, data.walkIn.collected.toFixed(2)]);
  await writeAudit(req, 'income.exported', {
    entity: 'income', entityId: period.from + '..' + period.to,
    note: `Income export ${period.from} to ${period.to}` + (includeCommission ? ' (with commission)' : ' (no commission)')
  });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="income-${period.from}-to-${period.to}.csv"`);
  res.send((await securityFeatures.exportStampLines(req, 'Income export',
    period.from + ' to ' + period.to)).join('\n') + '\n' + toCsv(rows));
});

/* ---------- Referring doctors (shared, server-side) ---------- */

async function upsertDoctor(doc, actor, source) {
  const id = String(doc.id || '').trim() || ('rd-' + uuid().slice(0, 12));
  const name = String(doc.name || '').trim();
  if (!name) return null;
  const now = new Date().toISOString();
  const existing = await db.prepare('SELECT * FROM referring_doctors WHERE id = ?').get(id);
  if (existing) {
    // Fill blanks only on import; explicit edits go through PUT.
    await db.prepare(
      'UPDATE referring_doctors SET name = ?, phone = ?, location = ?, active = 1, updated_at = ? WHERE id = ?'
    ).run(name,
      String(doc.phone || existing.phone || ''),
      String(doc.location || existing.location || ''),
      now, id);
    return { id, created: false };
  }
  // Same person under a different browser-generated id: merge by name+phone.
  const phone = String(doc.phone || '').trim();
  const dupe = phone
    ? await db.prepare(
        'SELECT * FROM referring_doctors WHERE LOWER(name) = LOWER(?) AND phone = ?'
      ).get(name, phone)
    : await db.prepare(
        "SELECT * FROM referring_doctors WHERE LOWER(name) = LOWER(?) AND (phone IS NULL OR phone = '')"
      ).get(name);
  if (dupe) return { id: dupe.id, created: false, merged: true };
  await db.prepare(
    'INSERT INTO referring_doctors (id, name, phone, location, active, source, created_at, updated_at, created_by) ' +
    'VALUES (?,?,?,?,1,?,?,?,?)'
  ).run(id, name, phone, String(doc.location || ''), source || 'server', now, now, actor || null);
  return { id, created: true };
}

router.get('/referring-doctors', requireRole(...REGISTER_ROLES), async (req, res) => {
  res.json(await commission.listDoctors(false));
});

router.post('/referring-doctors', requireRole(...REGISTER_ROLES), async (req, res) => {
  const result = await upsertDoctor(req.body || {}, req.user.name, 'server');
  if (!result) return res.status(400).json({ error: 'name_required' });
  await writeAudit(req, 'referring_doctor.saved', {
    entity: 'referring_doctor', entityId: result.id,
    note: 'Referring doctor saved: ' + String((req.body || {}).name || '')
  });
  const doctors = await commission.listDoctors(false);
  res.status(result.created ? 201 : 200).json(doctors.find(d => d.id === result.id) || { id: result.id });
});

router.put('/referring-doctors/:id', requireRole('admin'), async (req, res) => {
  const existing = await db.prepare('SELECT * FROM referring_doctors WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'not_found' });
  const body = req.body || {};
  await db.prepare(
    'UPDATE referring_doctors SET name = ?, phone = ?, location = ?, updated_at = ? WHERE id = ?'
  ).run(
    String(body.name != null ? body.name : existing.name).trim() || existing.name,
    String(body.phone != null ? body.phone : (existing.phone || '')),
    String(body.location != null ? body.location : (existing.location || '')),
    new Date().toISOString(), req.params.id
  );
  await writeAudit(req, 'referring_doctor.saved', {
    entity: 'referring_doctor', entityId: req.params.id, note: 'Referring doctor updated'
  });
  const doctors = await commission.listDoctors(true);
  res.json(doctors.find(d => d.id === req.params.id));
});

router.delete('/referring-doctors/:id', requireRole('admin'), async (req, res) => {
  // Soft delete: history (encounters, payouts) keeps resolving the name.
  await db.prepare('UPDATE referring_doctors SET active = 0, updated_at = ? WHERE id = ?')
    .run(new Date().toISOString(), req.params.id);
  await writeAudit(req, 'referring_doctor.removed', {
    entity: 'referring_doctor', entityId: req.params.id, note: 'Referring doctor removed from pick-list'
  });
  res.json({ ok: true });
});

router.post('/referring-doctors/import', requireRole('admin'), async (req, res) => {
  const list = Array.isArray((req.body || {}).doctors) ? req.body.doctors.slice(0, 500) : [];
  let created = 0;
  for (const doc of list) {
    const r = await upsertDoctor(doc, req.user.name, 'local-import');
    if (r && r.created) created++;
  }
  if (created) {
    await writeAudit(req, 'referring_doctor.imported', {
      entity: 'referring_doctor', entityId: 'local-import',
      note: `Imported ${created} referring doctor(s) from this browser`
    });
  }
  res.json({ ok: true, created, doctors: await commission.listDoctors(false) });
});

/* ---------- First-admin-load localStorage import ---------- */
// Idempotent: doctors merge by id / name+phone, payouts dedupe by a
// content hash, and rates are applied only on the FIRST import ever
// (settings marker), so a second browser cannot overwrite rates an
// admin has since set on the server.
router.post('/commission/import-local', requireRole('admin'), async (req, res) => {
  const body = req.body || {};
  const result = { doctorsCreated: 0, payoutsImported: 0, ratesApplied: false };

  const doctors = Array.isArray(body.doctors) ? body.doctors.slice(0, 500) : [];
  for (const doc of doctors) {
    const r = await upsertDoctor(doc, req.user.name, 'local-import');
    if (r && r.created) result.doctorsCreated++;
  }

  const payouts = Array.isArray(body.payouts) ? body.payouts.slice(0, 1000) : [];
  for (const p of payouts) {
    const doctorId = String(p.id || p.doctorId || '').trim();
    const amount = Math.round((Number(p.amount) || 0) * 100) / 100;
    if (!doctorId || amount <= 0) continue;
    const at = String(p.at || new Date().toISOString());
    const importKey = 'local:' + crypto.createHash('sha256')
      .update([doctorId, amount.toFixed(2), at, String(p.note || '')].join('|'))
      .digest('hex');
    const insert = await db.prepare(
      'INSERT INTO commission_payouts (id, doctor_id, doctor_name, amount, note, paid_at, ' +
      'paid_by_id, paid_by_name, source, import_key) VALUES (?,?,?,?,?,?,?,?,?,?) ' +
      'ON CONFLICT(import_key) DO NOTHING'
    ).run('CPO-' + uuid().slice(0, 12).toUpperCase(), doctorId,
      String(p.doctor || p.doctorName || doctorId), amount,
      String(p.note || '').slice(0, 300), at,
      req.user.id, req.user.name, 'local-import', importKey);
    if (insert.changes) result.payoutsImported++;
  }

  const marker = await db.prepare(
    "SELECT value FROM settings WHERE key = 'commission_local_import'"
  ).get();
  const rates = body.rates || {};
  const hasRates = commission.SERVICES.some(k => Number(rates[k]) > 0);
  if (!marker && hasRates) {
    const now = new Date().toISOString();
    for (const k of commission.SERVICES) {
      const v = Math.min(100, Math.max(0, Number(rates[k]) || 0));
      await db.prepare(
        'INSERT INTO commission_rates (service, rate, updated_at, updated_by) VALUES (?,?,?,?) ' +
        'ON CONFLICT(service) DO UPDATE SET rate = excluded.rate, updated_at = excluded.updated_at, updated_by = excluded.updated_by'
      ).run(k, v, now, req.user.name);
    }
    result.ratesApplied = true;
  }
  if (!marker) {
    await db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING'
    ).run('commission_local_import', JSON.stringify({ at: new Date().toISOString(), by: req.user.name }));
  }

  if (result.doctorsCreated || result.payoutsImported || result.ratesApplied) {
    await writeAudit(req, 'commission.local_imported', {
      entity: 'commission', entityId: 'local-import', after: result,
      note: `Imported from browser: ${result.doctorsCreated} doctor(s), ` +
        `${result.payoutsImported} payout(s)` + (result.ratesApplied ? ', rates applied' : '')
    });
  }
  result.rates = await commission.getRates();
  res.json(Object.assign({ ok: true }, result));
});

module.exports = router;
