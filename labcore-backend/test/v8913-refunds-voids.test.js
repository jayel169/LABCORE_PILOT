// v8913-refunds-voids.test.js — Jacob: "how does refunds and voids
// play out in the sections and income reports?" Exact semantics,
// fictional data, example numbers (also in the v8.9.13 report):
//
// Visit A: billed 200 (lab 150 + X-ray 50, doctor 10%/20%), paid 200
//   cash yesterday, yesterday closed, doctor paid out 25 commission.
//   Pending refund 50: nothing changes, 50 reserved (a second 160
//   request is refused). Admin completes it today: balance reopens
//   50, paid net 150, billed still 200, credit note issued, income
//   today collected -50 with Refunds section 50, yesterday's income
//   and closed day-close unchanged, today day-close expected cash
//   -50, commission accrued today -6.25 and doctor overpaid 6.25.
// Visit B: settled 60 voided -> payment marked voided, balance 60,
//   -60 in today's income/day-close. Original record retained.
// Visit C: unpaid 150 bill voided -> billed/balance 0, no money
//   moves, no income deduction.
// Visit D: pending bank transfer voided -> cancelled, no income.
// Visit E: wrong 40 payment reversed -> RV note, balance 40, -40
//   today, original retained as reversed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8913-ref-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8913-ref.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: 'test-' + role, name: 'Test ' + role + ' (Demo)', role };
      next();
    }
  })
};
require('express-async-errors');
const app = express();
app.use(express.json());
app.use('/api/billing', require('../routes/billing'));
app.use('/api/refunds', require('../routes/refunds'));
app.use('/api/golive', require('../routes/golive'));
app.use('/api', require('../routes/commission'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
async function request(method, route, { role = 'admin', body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, text };
}
const day = o => new Date(Date.now() + o * 86400000).toISOString().slice(0, 10);
const yesterday = day(-1), today = day(0);

async function addVisit(patientId, visitId, enc) {
  const now = new Date().toISOString();
  const patient = { fullName: 'Demo ' + visitId + ' (Fictional)', encounters: [enc] };
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(patientId, patient.fullName, '1990-01-01', 'Female', now, now, JSON.stringify(patient));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(visitId, patientId, enc.date, enc.service || 'Laboratory', 'Waiting', now, JSON.stringify(enc));
}
async function payYesterday(patientId, visitId, amount) {
  const r = await request('POST', '/billing/payments',
    { role: 'receptionist', body: { patientId, visitId, amount, method: 'Cash' } });
  assert.equal(r.status, 201, r.text.slice(0, 300));
  const at = yesterday + 'T10:00:00.000Z';
  await db.prepare('UPDATE billing_payments SET received_at = ?, created_at = ?, accounting_date = ? WHERE id = ?')
    .run(at, at, yesterday, r.body.paymentId);
  return r.body;
}
async function income(from, to, role = 'admin') {
  const r = await request('GET', `/income/summary?from=${from}&to=${to}`, { role });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  return r.body;
}
async function visitMoney(patientId, visitId) {
  const r = await request('GET', `/refunds/visit/${patientId}/${visitId}`, { role: 'receptionist' });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  return r.body;
}

test('refunds/voids/reversal in sections + income reports', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    let r = await request('PUT', '/commission/rates', { body: { lab: 10, rad: 20, sono: 0 } });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    r = await request('POST', '/referring-doctors', {
      role: 'receptionist',
      body: { id: 'rd-8913r', name: 'Dr. Refund (Demo)', phone: '0244000000', location: 'Demo Clinic' }
    });
    assert.ok([200, 201].includes(r.status), r.text.slice(0, 200));

    await addVisit('PAT-A', 'VIS-A', {
      visitId: 'VIS-A', date: yesterday, service: 'Mixed', status: 'Waiting',
      referringDoctorId: 'rd-8913r', referringDoctorName: 'Dr. Refund (Demo) · 0244000000',
      billing: [
        { item: 'Full Blood Count (FBC)', category: 'labTests', amount: 150 },
        { item: 'X-Ray Chest PA', category: 'imaging', amount: 50 }
      ], amountPaid: 0, orders: []
    });
    await addVisit('PAT-B', 'VIS-B', {
      visitId: 'VIS-B', date: yesterday, service: 'Laboratory', status: 'Waiting',
      billing: [{ item: 'Full Blood Count (FBC)', category: 'labTests', amount: 60 }],
      amountPaid: 0, orders: []
    });
    await addVisit('PAT-C', 'VIS-C', {
      visitId: 'VIS-C', date: yesterday, service: 'Laboratory', status: 'Waiting',
      billing: [{ item: 'Full Blood Count (FBC)', category: 'labTests', amount: 150 }],
      amountPaid: 0, orders: []
    });
    await addVisit('PAT-D', 'VIS-D', {
      visitId: 'VIS-D', date: today, service: 'Laboratory', status: 'Waiting',
      billing: [{ item: 'Full Blood Count (FBC)', category: 'labTests', amount: 70 }],
      amountPaid: 0, orders: []
    });
    await addVisit('PAT-E', 'VIS-E', {
      visitId: 'VIS-E', date: yesterday, service: 'Laboratory', status: 'Waiting',
      billing: [{ item: 'Full Blood Count (FBC)', category: 'labTests', amount: 40 }],
      amountPaid: 0, orders: []
    });

    const payA = await payYesterday('PAT-A', 'VIS-A', 200);
    const payB = await payYesterday('PAT-B', 'VIS-B', 60);
    const payE = await payYesterday('PAT-E', 'VIS-E', 40);
    // Pending bank transfer on D.
    r = await request('POST', '/billing/payments/bank-transfer', {
      role: 'receptionist',
      body: { patientId: 'PAT-D', visitId: 'VIS-D', amount: 70, reference: 'DEMO-BANK-8913' }
    });
    assert.equal(r.status, 201, r.text.slice(0, 200));
    const pendingId = r.body.paymentId;

    // Close yesterday (cash 200+60+40=300) and pay doctor 25.
    r = await request('POST', '/golive/day-close', {
      role: 'receptionist',
      body: { date: yesterday, counted: { cash: 300, momo: 0, card: 0, insurance: 0, other: 0 } }
    });
    assert.equal(r.status, 201, r.text.slice(0, 300));
    r = await request('POST', '/commission/payouts', {
      body: { doctorId: 'rd-8913r', amount: 25, clientRequestId: 'demo-payout-8913' }
    });
    assert.equal(r.status, 201, r.text.slice(0, 300));

    // 1) Pending refund: reserved, nothing moves.
    r = await request('POST', '/refunds', {
      role: 'receptionist',
      body: { patientId: 'PAT-A', visitId: 'VIS-A', kind: 'refund', amount: 50, reason: 'Test not done (demo)' }
    });
    assert.equal(r.status, 201, r.text.slice(0, 200));
    const refundA = r.body.id;
    let money = await visitMoney('PAT-A', 'VIS-A');
    assert.equal(money.paid, 200); assert.equal(money.balance, 0);
    assert.equal(money.reservedTotal, 50); assert.equal(money.refundable, 150);
    let inc = await income(today, today);
    assert.equal(inc.grandCollected, 0, 'pending refund does not touch income');
    assert.equal(inc.refunds.total, 0);
    r = await request('POST', '/refunds', {
      role: 'receptionist',
      body: { patientId: 'PAT-A', visitId: 'VIS-A', kind: 'refund', amount: 160, reason: 'Too much (demo)' }
    });
    assert.equal(r.status, 409, 'reserved amount blocks over-refund');

    // 2) Admin completes refund today; original day closed, today open.
    r = await request('POST', `/refunds/${refundA}/approve`, { body: {} });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.match(r.body.creditNoteNumber, /^CN-/);
    assert.equal(r.body.visit.billed, 200);
    assert.equal(r.body.visit.paid, 150);
    assert.equal(r.body.visit.balance, 50, 'balance reopens by refunded amount');
    money = await visitMoney('PAT-A', 'VIS-A');
    assert.equal(money.payments[0].id, payA.paymentId, 'original payment retained');
    assert.equal(money.payments[0].refundedAmount, 50);

    // 3) Void settled payment B (full remaining 60).
    r = await request('POST', '/refunds', {
      role: 'receptionist',
      body: { patientId: 'PAT-B', visitId: 'VIS-B', paymentId: payB.paymentId, kind: 'void', reason: 'Wrong patient paid (demo)' }
    });
    assert.equal(r.status, 201, r.text.slice(0, 200));
    assert.equal(r.body.amount, 60);
    r = await request('POST', `/refunds/${r.body.id}/approve`, { body: {} });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    money = await visitMoney('PAT-B', 'VIS-B');
    assert.equal(money.paid, 0); assert.equal(money.balance, 60);
    assert.equal(money.payments[0].status, 'voided');

    // 4) Void unpaid bill C: billed/balance zero, no money.
    r = await request('POST', '/refunds', {
      role: 'receptionist',
      body: { patientId: 'PAT-C', visitId: 'VIS-C', kind: 'void', reason: 'Patient left (demo)' }
    });
    assert.equal(r.status, 201, r.text.slice(0, 200));
    r = await request('POST', `/refunds/${r.body.id}/approve`, { body: {} });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    money = await visitMoney('PAT-C', 'VIS-C');
    assert.equal(money.billed, 0); assert.equal(money.balance, 0); assert.equal(money.paid, 0);

    // 5) Void pending payment D: cancelled, no income effect.
    r = await request('POST', '/refunds', {
      role: 'receptionist',
      body: { patientId: 'PAT-D', visitId: 'VIS-D', paymentId: pendingId, kind: 'void', reason: 'Transfer never arrived (demo)' }
    });
    assert.equal(r.status, 201, r.text.slice(0, 200));
    r = await request('POST', `/refunds/${r.body.id}/approve`, { body: {} });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    money = await visitMoney('PAT-D', 'VIS-D');
    assert.equal(money.payments[0].status, 'cancelled');
    assert.equal(money.balance, 70, 'bill still owed');

    // 6) Reversal of wrong payment E.
    r = await request('POST', '/refunds', {
      role: 'receptionist',
      body: { patientId: 'PAT-E', visitId: 'VIS-E', paymentId: payE.paymentId, kind: 'reversal', amount: 40, reason: 'Entered twice (demo)' }
    });
    assert.equal(r.status, 201, r.text.slice(0, 200));
    r = await request('POST', `/refunds/${r.body.id}/approve`, { body: {} });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.match(r.body.creditNoteNumber, /^RV-/);
    money = await visitMoney('PAT-E', 'VIS-E');
    assert.equal(money.paid, 0); assert.equal(money.balance, 40);
    assert.equal(money.payments[0].status, 'reversed');

    // Income today: -50 -60 -40 = -150 net; Refunds section 150
    // (void unpaid/pending excluded). Yesterday unchanged at 300.
    inc = await income(today, today);
    assert.equal(inc.grandCollected, -150);
    assert.equal(inc.refunds.total, 150);
    assert.equal(inc.refunds.count, 3);
    assert.equal(inc.refunds.byKind.refund, 50);
    assert.equal(inc.refunds.byKind.void, 60);
    assert.equal(inc.refunds.byKind.reversal, 40);
    const incY = await income(yesterday, yesterday);
    assert.equal(incY.grandCollected, 300, 'original collection day not rewritten');
    assert.equal(incY.refunds.total, 0);
    // Commission: accrued today -6.25; doctor paid 25, now overpaid.
    const doctor = inc.doctors.find(d => d.id === 'rd-8913r');
    assert.equal(doctor.accruedInPeriod, -6.25);
    assert.equal(doctor.overpaid, 6.25);
    assert.equal(doctor.due, 0);

    // Receptionist income: refunds visible, commission hidden.
    const incRec = await income(today, today, 'receptionist');
    assert.equal(incRec.refunds.total, 150);
    assert.equal(incRec.commission, null);
    assert.equal(incRec.doctors, undefined);

    // Day-close: today expected cash -150; yesterday closed at 300.
    r = await request('GET', `/golive/day-close?date=${today}`);
    assert.equal(r.body.totals.expected.cash, -150);
    assert.equal(r.body.totals.refunds.cash, 150);
    r = await request('GET', `/golive/day-close?date=${yesterday}&collectorId=test-receptionist`);
    assert.equal(r.body.totals.expected.cash, 300, 'closed original day unchanged');
    assert.equal(r.body.close.status, 'closed');

    // Audit covers request + completion for each kind.
    const audit = await db.prepare('SELECT event FROM audit_log').all();
    const events = new Set(audit.map(a => a.event));
    for (const e of ['refund.requested', 'refund.completed', 'refund.voided',
      'payment.reversal_requested', 'payment.reversal_completed']) {
      assert.ok(events.has(e), 'audit ' + e);
    }
    assert.ok(!events.has('day_close.reopened'), 'original closed day never reopened');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
