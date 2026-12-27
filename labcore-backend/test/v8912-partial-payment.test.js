// v8912-partial-payment.test.js — Jacob's question, exact E2E regression:
// "If a patient pays part and later pays off the balance, is it accounted
// for?" Fictional data only.
//
// Scenario: invoice GHS 200 (lab 150 @10% commission + X-ray 50 @20%)
// via a referring doctor, visit date = yesterday.
//   Day 1: pays GHS 80 cash (partial)  -> balance 120, status partial.
//          Income day 1 collects 80 (lab 60 + rad 20 allocated
//          proportionally), commission accrues 6 + 4 = 10 that day.
//          Day-close day 1 expects cash 80, commission liability 10.
//   Day 2: pays GHS 120 cash (payoff)  -> balance 0, status paid.
//          Income day 2 collects 120 (lab 90 + rad 30), commission
//          accrues 9 + 6 = 15 that day; cumulative due 25.
//          Day-close day 2 expects cash 120 (not 200), liability 25.
//   Receipts + payment history show BOTH payments with the balance
//   after each (120, then 0). Overpaying the balance is refused.
//
// The payment APIs stamp "now" (money cannot be backdated by a client),
// so the day-1 payment is made through the real API and then its stored
// timestamps are moved to yesterday as a controlled fixture — exactly
// the state a real yesterday payment would have left behind.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8912-pay-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8912-pay.sqlite');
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

const app = express();
app.use(express.json());
app.use('/api/patients', require('../routes/patients'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api/golive', require('../routes/golive'));
app.use('/api', require('../routes/commission'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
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
const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const PATIENT = 'PAT-8912-PAY';
const VISIT = 'VIS-8912-PAY';

async function income(from, to) {
  const r = await request('GET', `/income/summary?from=${from}&to=${to}`);
  assert.equal(r.status, 200, r.text.slice(0, 300));
  return r.body;
}
async function draftInvoice() {
  const r = await request('POST', `/billing/visits/${VISIT}/draft-invoice`,
    { role: 'receptionist', body: { patientId: PATIENT } });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  return r.body;
}
async function pay(amount) {
  return request('POST', '/billing/payments',
    { role: 'receptionist', body: { patientId: PATIENT, visitId: VISIT, amount, method: 'Cash' } });
}

test('partial pay then payoff: balance, income, commission, receipts, day-close', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    for (const [category, key, price] of [
      ['labTests', 'Full Blood Count (FBC)', 150],
      ['imaging', 'X-Ray Chest PA', 50]
    ]) {
      await db.prepare(`INSERT INTO prices (category, key, data_json) VALUES (?,?,?)
        ON CONFLICT(category,key) DO UPDATE SET data_json = excluded.data_json`)
        .run(category, key, JSON.stringify({ price }));
    }
    let r = await request('PUT', '/commission/rates',
      { body: { lab: 10, rad: 20, sono: 0 } });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    r = await request('POST', '/referring-doctors', {
      role: 'receptionist',
      body: { id: 'rd-8912', name: 'Dr. Partial (Demo)', phone: '0244000000', location: 'Demo Clinic' }
    });
    assert.ok([200, 201].includes(r.status), r.text.slice(0, 300));

    r = await request('POST', '/patients', {
      role: 'receptionist',
      body: {
        id: PATIENT, fullName: 'Partial Payer (Demo)', dob: '1990-01-01',
        sex: 'Female', mobile: '0244000000',
        encounters: [{
          visitId: VISIT, date: yesterday, service: 'Mixed', department: 'Mixed',
          priority: 'Routine', status: 'Waiting', locationType: 'OPD',
          referringDoctorId: 'rd-8912',
          referringDoctorName: 'Dr. Partial (Demo) · 0244000000',
          imagingExam: 'X-Ray Chest PA', imagingModality: 'XR',
          orders: [
            { id: 'ORD-8912-P1', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' },
            { id: 'ORD-8912-P2', type: 'Radiology', item: 'X-Ray Chest PA', status: 'Pending' }
          ],
          billing: []
        }]
      }
    });
    assert.equal(r.status, 200, r.text.slice(0, 300));

    // Invoice: 200 total, nothing paid.
    let invoice = await draftInvoice();
    assert.equal(invoice.total, 200);
    assert.equal(invoice.paid, 0);
    assert.equal(invoice.balance, 200);
    assert.equal(invoice.status, 'unpaid');

    // ---- Day 1: partial payment of 80 ----
    r = await pay(80);
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.balance, 120);
    assert.equal(r.body.receipt.amountPaid, 80);
    assert.equal(r.body.receipt.previousPaid, 0);
    assert.equal(r.body.receipt.balanceRemaining, 120);
    assert.equal(r.body.receipt.totalCharged, 200);
    const firstPaymentId = r.body.paymentId;
    const firstReceiptNumber = r.body.receipt.receiptNumber;

    invoice = await draftInvoice();
    assert.equal(invoice.paid, 80);
    assert.equal(invoice.balance, 120);
    assert.equal(invoice.status, 'partial');
    r = await request('GET', `/billing/visits/${VISIT}/payment-status`,
      { role: 'scientist' });
    assert.equal(r.body.billed, 200);
    assert.equal(r.body.paid, 80);
    assert.equal(r.body.balance, 120);
    assert.equal(r.body.ok, false, 'partial does not unlock work');

    // Overpaying the remaining balance is refused, nothing recorded.
    r = await pay(121);
    assert.equal(r.status, 400, r.text.slice(0, 300));

    // Controlled fixture: move the day-1 payment to yesterday, exactly
    // as if it had been taken then (payment row, receipt, history).
    const day1At = yesterday + 'T10:00:00.000Z';
    await db.prepare(`UPDATE billing_payments
      SET received_at = ?, created_at = ?, accounting_date = ? WHERE id = ?`)
      .run(day1At, day1At, yesterday, firstPaymentId);
    const receiptRow = await db.prepare(
      'SELECT data_json FROM receipts WHERE receipt_number = ?')
      .get(firstReceiptNumber);
    const receiptJson = JSON.parse(receiptRow.data_json);
    receiptJson.printedAt = day1At;
    await db.prepare(`UPDATE receipts SET printed_at = ?, data_json = ?
      WHERE receipt_number = ?`)
      .run(day1At, JSON.stringify(receiptJson), firstReceiptNumber);
    for (const table of ['patients', 'encounters']) {
      const row = table === 'patients'
        ? await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(PATIENT)
        : await db.prepare('SELECT data_json FROM encounters WHERE visit_id = ?').get(VISIT);
      const data = JSON.parse(row.data_json);
      const enc = table === 'patients'
        ? data.encounters.find(e => e.visitId === VISIT) : data;
      enc.payments[0].at = day1At;
      enc.paidAt = day1At;
      if (table === 'patients') {
        await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?')
          .run(JSON.stringify(data), PATIENT);
      } else {
        await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
          .run(JSON.stringify(data), VISIT);
      }
    }

    // Income day 1: billed 200 on visit date, collected only the 80,
    // allocated lab 60 / rad 20; commission 6 + 4 = 10 accrued that day.
    let day1 = await income(yesterday, yesterday);
    assert.equal(day1.grandBilled, 200);
    assert.equal(day1.grandCollected, 80);
    assert.equal(day1.totals.lab.collected, 60);
    assert.equal(day1.totals.rad.collected, 20);
    assert.equal(day1.totals.lab.commissionAccrued, 6);
    assert.equal(day1.totals.rad.commissionAccrued, 4);
    let doctor = day1.doctors.find(d => d.id === 'rd-8912');
    assert.ok(doctor, 'referring doctor in income');
    assert.equal(doctor.collected, 80);
    assert.equal(doctor.accruedInPeriod, 10);
    assert.equal(doctor.due, 10);
    // Nothing collected "today" yet; due carried forward is still 10.
    let day2 = await income(today, today);
    assert.equal(day2.grandCollected, 0);
    assert.equal(day2.grandBilled, 0);
    doctor = day2.doctors.find(d => d.id === 'rd-8912');
    assert.equal(doctor.accruedInPeriod, 0);
    assert.equal(doctor.due, 10);

    // Day-close day 1: expects the 80 cash, liability 10, balanced.
    r = await request('GET', `/golive/day-close?date=${yesterday}`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.body.totals.expected.cash, 80);
    assert.equal(r.body.totals.expectedTotal, 80);
    assert.equal(r.body.totals.paymentCount, 1);
    assert.equal(r.body.commission.totalDue, 10);
    r = await request('POST', '/golive/day-close', {
      role: 'receptionist',
      body: { date: yesterday, counted: { cash: 80, momo: 0, card: 0, insurance: 0, other: 0 } }
    });
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.status, 'closed');
    assert.equal(r.body.discrepancies.cash, 0);

    // ---- Day 2 (today): payoff of the 120 balance ----
    r = await pay(120);
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.balance, 0);
    assert.equal(r.body.receipt.amountPaid, 120);
    assert.equal(r.body.receipt.previousPaid, 80);
    assert.equal(r.body.receipt.balanceRemaining, 0);
    assert.notEqual(r.body.receipt.receiptNumber, firstReceiptNumber);

    invoice = await draftInvoice();
    assert.equal(invoice.total, 200);
    assert.equal(invoice.paid, 200);
    assert.equal(invoice.balance, 0);
    assert.equal(invoice.status, 'paid');
    r = await request('GET', `/billing/visits/${VISIT}/payment-status`,
      { role: 'scientist' });
    assert.equal(r.body.ok, true);
    assert.equal(r.body.reason, 'paid');
    assert.equal(r.body.balance, 0);
    // Fully paid: any further payment is refused.
    r = await pay(1);
    assert.equal(r.status, 400);

    // Income day 2: collects the 120 payoff (lab 90 / rad 30),
    // commission 9 + 6 = 15 that day; cumulative due 25.
    day2 = await income(today, today);
    assert.equal(day2.grandCollected, 120);
    assert.equal(day2.totals.lab.collected, 90);
    assert.equal(day2.totals.rad.collected, 30);
    assert.equal(day2.totals.lab.commissionAccrued, 9);
    assert.equal(day2.totals.rad.commissionAccrued, 6);
    doctor = day2.doctors.find(d => d.id === 'rd-8912');
    assert.equal(doctor.collected, 120);
    assert.equal(doctor.accruedInPeriod, 15);
    assert.equal(doctor.due, 25);
    // Whole period: 200 collected once, 25 commission, daily split kept.
    const both = await income(yesterday, today);
    assert.equal(both.grandBilled, 200);
    assert.equal(both.grandCollected, 200);
    assert.equal(both.commission.accruedInPeriod, 25);
    assert.equal(both.commission.totalDue, 25);
    const daily = Object.fromEntries(both.daily.map(d => [d.date, d.totalCollected]));
    assert.equal(daily[yesterday], 80);
    assert.equal(daily[today], 120);

    // Receipts: both payments, balances 120 then 0, on their own dates.
    r = await request('GET', '/receipts?visitId=' + VISIT, { role: 'receptionist' });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    const receipts = r.body.filter(x => x.visitId === VISIT)
      .sort((a, b) => String(a.printedAt).localeCompare(String(b.printedAt)));
    assert.equal(receipts.length, 2);
    assert.deepEqual(receipts.map(x => x.amountPaid), [80, 120]);
    assert.deepEqual(receipts.map(x => x.balanceRemaining), [120, 0]);
    assert.equal(String(receipts[0].printedAt).slice(0, 10), yesterday);
    assert.equal(String(receipts[1].printedAt).slice(0, 10), today);

    // Payment history: billing_payments list + encounter history agree.
    r = await request('GET', '/billing/payments?status=successful&visitId=' + VISIT,
      { role: 'receptionist' });
    const payments = r.body.filter(p => p.visitId === VISIT)
      .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
    assert.equal(payments.length, 2);
    assert.deepEqual(payments.map(p => p.amount), [80, 120]);
    assert.equal(String(payments[0].receivedAt).slice(0, 10), yesterday);
    assert.equal(String(payments[1].receivedAt).slice(0, 10), today);
    r = await request('GET', '/patients/' + PATIENT);
    const enc = r.body.encounters.find(e => e.visitId === VISIT);
    assert.equal(enc.amountPaid, 200);
    assert.equal(enc.paymentStatus, 'paid');
    assert.equal(enc.payments.length, 2);
    assert.deepEqual(enc.payments.map(p => p.amount), [80, 120]);
    assert.deepEqual(enc.payments.map(p => p.balanceAfter), [120, 0]);

    // Day-close day 2: expects only today's 120 cash, liability 25.
    r = await request('GET', `/golive/day-close?date=${today}`);
    assert.equal(r.body.totals.expected.cash, 120);
    assert.equal(r.body.totals.expectedTotal, 120);
    assert.equal(r.body.totals.paymentCount, 1);
    assert.equal(r.body.commission.totalDue, 25);
    r = await request('POST', '/golive/day-close', {
      role: 'receptionist',
      body: { date: today, counted: { cash: 120, momo: 0, card: 0, insurance: 0, other: 0 } }
    });
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.discrepancies.cash, 0);
    assert.equal(r.body.commissionLiability, undefined,
      'commission liability hidden from receptionist');
    r = await request('GET', '/golive/day-close/list');
    const todayClose = r.body.find(c => c.date === today);
    assert.ok(todayClose, 'today close listed for admin');
    assert.equal(todayClose.commissionLiability, 25);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
