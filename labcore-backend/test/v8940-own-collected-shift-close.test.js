// v8.9.40 — Jacob: "make the end of day shift specific, for instance
// Jacob registered some cases and billed them, but i opened my login
// and im seeing it and I have the value to enter amounts, which I
// didn't even register". Chosen rule: OWN-COLLECTED shift close.
// Registered-by is shown in detail; collected-by owns the shift.
// Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8940-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8940.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
const USERS = {
  jacob: { id: 'staff-jacob', name: 'Jacob Demo', role: 'receptionist' },
  ama: { id: 'staff-ama', name: 'Ama Demo', role: 'receptionist' },
  kofi: { id: 'staff-kofi', name: 'Kofi Demo', role: 'billing' },
  admin: { id: 'staff-admin', name: 'Admin Demo', role: 'admin', is_owner: 1 },
  cashier: { id: 'staff-cashier', name: 'Cashier Demo', role: 'custom:cashier',
    effectiveRoles: ['receptionist'] }
};
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      req.user = USERS[req.get('x-test-user') || 'admin'];
      next();
    }
  })
};
const app = express();
app.use(express.json());
app.use('/api/golive', require('../routes/golive'));
app.use('/api/billing', require('../routes/billing'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.error || 'server_error', message: err.message });
});
let server; let baseUrl;
async function request(method, route, { user = 'admin', body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, text };
}
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const dayOffset = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const D = dayOffset(-2); // shift day
const START = D + 'T08:00';
const END = D + 'T16:00';
const preview = (user, extra = '') => request('GET',
  '/golive/day-close/preview?start=' + encodeURIComponent(START) +
  '&end=' + encodeURIComponent(END) + extra, { user });

test('v8.9.40 static: personal shift UI, collector columns, version', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.47'));
  const page = read('day-close.html');
  assert.ok(page.includes('?v=8.9.47'));
  assert.ok(page.includes('Your shift is personal'));
  assert.ok(page.includes('collected by you'));
  assert.ok(page.includes('id="collectorSelect"'));
  assert.ok(page.includes('Facility total (all collectors)'));
  assert.ok(page.includes('Registered by'));
  assert.ok(page.includes('Collected by'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.47"));
  assert.ok(read('labcore-backend/db/schema.sql').includes('received_by_id'));
  assert.ok(read('labcore-backend/db/schema-v7.sql').includes('collector_id'));
});

test('own-collected shift: preview, close, overlap, admin, history, reopen', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    const now = new Date().toISOString();
    for (const u of Object.values(USERS)) {
      await db.prepare(
        'INSERT INTO staff (id, name, role, pin_hash, status, created_at) VALUES (?,?,?,?,?,?)'
      ).run(u.id, u.name, u.role, 'x', 'active', now);
    }
    // Visits: registeredBy differs from collector on purpose.
    const visits = [
      ['VIS-JJ', 'Jacob Demo'], ['VIS-AJ', 'Ama Demo'], ['VIS-JA', 'Jacob Demo'],
      ['VIS-AA', 'Ama Demo'], ['VIS-U', 'Jacob Demo']
    ];
    for (const [visitId, registeredBy] of visits) {
      const patientId = 'PAT-' + visitId;
      const enc = { visitId, patientId, date: D, service: 'Laboratory',
        registeredBy, billing: [{ item: 'FBC', amount: 200, category: 'labTests', department: 'Laboratory' }],
        amountPaid: 0, paymentStatus: 'unpaid' };
      await db.prepare(
        'INSERT INTO patients (id, full_name, sex, mobile, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?,?)'
      ).run(patientId, 'Patient ' + visitId + ' (Demo)', 'Female', '0244000000', 'active', now, now,
        JSON.stringify({ id: patientId, fullName: 'Patient ' + visitId, encounters: [enc] }));
      await db.prepare(
        'INSERT INTO encounters (visit_id, patient_id, date, service, department, status, created_at, data_json) VALUES (?,?,?,?,?,?,?,?)'
      ).run(visitId, patientId, D, 'Laboratory', 'Laboratory', 'Completed', now, JSON.stringify(enc));
    }
    const payments = [
      // id, visit, amount, method, collectorId, collectorName
      ['pay-jj', 'VIS-JJ', 100, 'Cash', 'staff-jacob', 'Jacob Demo'],
      ['pay-aj', 'VIS-AJ', 50, 'Mobile Money', 'staff-jacob', 'Jacob Demo'],
      ['pay-ja', 'VIS-JA', 70, 'Cash', 'staff-ama', 'Ama Demo'],
      ['pay-aa', 'VIS-AA', 30, 'Card', 'staff-ama', 'Ama Demo'],
      ['pay-kofi', 'VIS-JA', 40, 'Cash', 'staff-kofi', 'Kofi Demo'],
      ['pay-unknown', 'VIS-U', 25, 'Bank transfer', null, '']
    ];
    let minute = 0;
    for (const [id, visitId, amount, method, collectorId, collectorName] of payments) {
      const at = D + 'T09:' + String(minute += 5).padStart(2, '0') + ':00.000Z';
      await db.prepare(
        'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, reference, received_at, received_by, received_by_id, created_at, data_json, accounting_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
      ).run(id, 'PAT-' + visitId, visitId, amount, method, 'successful', id, at,
        collectorName, collectorId, at, '{}', D);
    }
    // Refund 20 approved by admin, allocated to Jacob + Ama payments:
    // portions belong to the original collectors' drawers.
    await db.prepare(
      'INSERT INTO refund_requests (id, patient_id, visit_id, kind, amount, method, reason, status, reviewed_by_id, reviewed_by_name, data_json, created_at, completed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run('ref-split', 'PAT-VIS-JJ', 'VIS-JJ', 'refund', 20, 'Cash', 'Demo refund',
      'completed', 'staff-admin', 'Admin Demo',
      JSON.stringify({ allocations: [
        { paymentId: 'pay-jj', amount: 12 }, { paymentId: 'pay-ja', amount: 8 }] }),
      D + 'T12:00:00.000Z', D + 'T12:00:00.000Z');
    // Receipts printed by the other person still follow the collector.
    for (const [no, visitId, amount, printedBy, printedById, paymentId] of [
      ['RCP-J', 'VIS-JJ', 100, 'Ama Demo', 'staff-ama', 'pay-jj'],
      ['RCP-A', 'VIS-JA', 70, 'Jacob Demo', 'staff-jacob', 'pay-ja']
    ]) {
      await db.prepare(
        'INSERT INTO receipts (receipt_number, patient_id, patient_name, visit_id, amount_paid, balance_remaining, payment_method, printed_at, printed_by, printed_by_id, data_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
      ).run(no, 'PAT-' + visitId, 'Patient (Demo)', visitId, amount, 0, 'Cash',
        D + 'T10:00:00.000Z', printedBy, printedById, JSON.stringify({ paymentId }));
    }
    // Legacy facility close on an earlier day: readable, labelled.
    const legacyDay = dayOffset(-5);
    await db.prepare(
      'INSERT INTO day_closes (id, close_date, period_start, period_end, timezone, status, totals_json, counted_json, signed_by_name, signed_at, scope, data_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run('close-legacy', legacyDay, legacyDay + 'T00:00:00.000Z',
      dayOffset(-4) + 'T00:00:00.000Z', 'Africa/Accra', 'closed',
      JSON.stringify({ expectedTotal: 999 }), JSON.stringify({ cash: 999 }),
      'Old Admin (Demo)', legacyDay + 'T20:00:00.000Z', 'facility-legacy', '{}', now);

    // --- Ama preview: only her collected money ---
    let r = await preview('ama');
    assert.equal(r.status, 200, r.text.slice(0, 400));
    assert.equal(r.body.scope.label, 'My shift — collected by Ama Demo');
    assert.equal(r.body.scope.canClose, true);
    assert.equal(r.body.collectors, undefined, 'no collector list for non-admin');
    assert.equal(r.body.totals.grossTotal, 100);
    assert.equal(r.body.totals.refundsTotal, 8);
    assert.equal(r.body.totals.expectedTotal, 92);
    assert.equal(r.body.totals.expected.cash, 62);
    assert.equal(r.body.totals.expected.card, 30);
    assert.deepEqual(r.body.totals.payments.map(p => p.id).sort(), ['pay-aa', 'pay-ja']);
    const jaRow = r.body.totals.payments.find(p => p.id === 'pay-ja');
    assert.equal(jaRow.registeredBy, 'Jacob Demo', 'registered-by visible');
    assert.equal(jaRow.collectorName, 'Ama Demo', 'collector owns shift');
    assert.equal(r.body.totals.receiptCount, 1);
    assert.equal(r.body.totals.receiptRows[0].receiptNumber, 'RCP-A');
    assert.ok(!JSON.stringify(r.body.totals).includes('pay-jj'), 'Jacob case hidden');
    assert.ok(!JSON.stringify(r.body.totals).includes('pay-unknown'), 'unknown hidden');

    // --- Jacob preview: his collections incl. Ama-registered case ---
    r = await preview('jacob');
    assert.equal(r.body.totals.grossTotal, 150);
    assert.equal(r.body.totals.refundsTotal, 12);
    assert.equal(r.body.totals.expectedTotal, 138);
    assert.equal(r.body.totals.expected.cash, 88);
    assert.equal(r.body.totals.expected.momo, 50);
    assert.equal(r.body.totals.receiptRows[0].receiptNumber, 'RCP-J');

    // --- API refuses another person's shift / facility for non-admin ---
    r = await preview('ama', '&collectorId=staff-jacob');
    assert.equal(r.status, 403, r.text.slice(0, 300));
    assert.match(r.body.message, /only see and close money collected by you/);
    r = await preview('ama', '&collectorId=facility');
    assert.equal(r.status, 403);
    r = await request('POST', '/golive/day-close', { user: 'ama', body: {
      periodStart: START, periodEnd: END, collectorId: 'staff-jacob',
      counted: { cash: 88, momo: 50 } } });
    assert.equal(r.status, 403, 'cannot enter counted amounts for Jacob');

    // --- Admin facility reconciles: collectors + unknown = facility ---
    r = await preview('admin');
    assert.equal(r.body.scope.type, 'facility');
    assert.equal(r.body.scope.canClose, false);
    assert.equal(r.body.totals.grossTotal, 315);
    assert.equal(r.body.totals.refundsTotal, 20);
    assert.equal(r.body.totals.expectedTotal, 295);
    const byUser = Object.fromEntries(r.body.totals.byUser.map(u => [u.id, u]));
    assert.equal(byUser['staff-jacob'].net, 138);
    assert.equal(byUser['staff-ama'].net, 92);
    assert.equal(byUser['staff-kofi'].net, 40);
    assert.equal(byUser.__unknown__.net, 25);
    assert.equal(Object.values(byUser).reduce((s, u) => s + u.net, 0), 295);
    assert.ok(r.body.collectors.some(c => c.id === '__unknown__'));
    r = await preview('admin', '&collectorId=staff-ama');
    assert.equal(r.body.totals.expectedTotal, 92);
    assert.equal(r.body.scope.onBehalf, true);

    // Facility sign-off and on-behalf without reason are refused.
    r = await request('POST', '/golive/day-close', { user: 'admin', body: {
      periodStart: START, periodEnd: END, collectorId: 'facility', counted: {} } });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /summary only/);
    r = await request('POST', '/golive/day-close', { user: 'admin', body: {
      periodStart: START, periodEnd: END, collectorId: 'staff-kofi',
      counted: { cash: 40 } } });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /on their behalf/);

    // --- Overlapping periods close independently per collector ---
    r = await request('POST', '/golive/day-close', { user: 'ama', body: {
      periodStart: START, periodEnd: END, counted: { cash: 62, card: 30 } } });
    assert.equal(r.status, 201, r.text.slice(0, 400));
    assert.equal(r.body.collectorId, 'staff-ama');
    assert.equal(r.body.scopeLabel, 'Collected by Ama Demo');
    const amaCloseId = r.body.id;
    r = await request('POST', '/golive/day-close', { user: 'jacob', body: {
      periodStart: START, periodEnd: END, counted: { cash: 88, momo: 50 } } });
    assert.equal(r.status, 201, 'same period, different collector: ' + r.text.slice(0, 300));
    const jacobCloseId = r.body.id;
    // Same collector overlapping again is refused.
    r = await request('POST', '/golive/day-close', { user: 'ama', body: {
      periodStart: START, periodEnd: END, counted: { cash: 62, card: 30 } } });
    assert.equal(r.status, 409);
    // Admin closes Kofi + unknown bucket on behalf, labelled.
    r = await request('POST', '/golive/day-close', { user: 'admin', body: {
      periodStart: START, periodEnd: END, collectorId: 'staff-kofi',
      onBehalfReason: 'Kofi left before sign-off', counted: { cash: 40 } } });
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.onBehalf.reason, 'Kofi left before sign-off');
    assert.equal(r.body.signedBy, 'Admin Demo');
    r = await request('POST', '/golive/day-close', { user: 'admin', body: {
      periodStart: START, periodEnd: END, collectorId: '__unknown__',
      onBehalfReason: 'Online payment with no collector recorded',
      counted: { other: 25 } } });
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.collectorName, 'Not recorded (unknown collector)');

    // --- History scoped; legacy admin-only ---
    r = await request('GET', '/golive/day-close/list?limit=30', { user: 'ama' });
    assert.deepEqual(r.body.map(c => c.id), [amaCloseId]);
    r = await request('GET', '/golive/day-close/list?limit=30', { user: 'admin' });
    assert.ok(r.body.some(c => c.id === 'close-legacy' &&
      /Facility \(legacy/.test(c.scopeLabel)), 'legacy labelled');
    assert.equal(r.body.filter(c => c.scope === 'collector').length, 4);

    // --- Reopen: own only for non-admin, any for admin ---
    r = await request('POST', '/golive/day-close/reopen', { user: 'ama',
      body: { id: jacobCloseId, reason: 'Trying to reopen Jacob shift' } });
    assert.equal(r.status, 403);
    r = await request('POST', '/golive/day-close/reopen', { user: 'ama',
      body: { id: amaCloseId, reason: 'Counted card amount wrong' } });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    r = await request('POST', '/golive/day-close', { user: 'ama', body: {
      periodStart: START, periodEnd: END, counted: { cash: 62, card: 30 } } });
    assert.equal(r.status, 201, 're-close after reopen');

    // --- Name-only legacy payment resolves to unique staff member ---
    const D2 = dayOffset(-1);
    await db.prepare(
      'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, reference, received_at, received_by, created_at, data_json, accounting_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run('pay-name-only', 'PAT-VIS-AA', 'VIS-AA', 15, 'Cash', 'successful',
      'pay-name-only', D2 + 'T09:00:00.000Z', 'Ama Demo', D2 + 'T09:00:00.000Z', '{}', D2);
    r = await request('GET', '/golive/day-close/preview?start=' +
      encodeURIComponent(D2 + 'T08:00') + '&end=' + encodeURIComponent(D2 + 'T16:00'),
      { user: 'ama' });
    assert.equal(r.body.totals.grossTotal, 15, 'unique-name backfill attribution');

    // --- Custom role with receptionist permission closes own shift ---
    r = await request('GET', '/golive/day-close/preview?start=' +
      encodeURIComponent(D2 + 'T08:00') + '&end=' + encodeURIComponent(D2 + 'T16:00'),
      { user: 'cashier' });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.body.totals.grossTotal, 0);
    assert.equal(r.body.scope.collectorId, 'staff-cashier');

    // --- Real payment stamps collector id (Ama collects Jacob case) ---
    r = await request('POST', '/billing/payments', { user: 'ama', body: {
      patientId: 'PAT-VIS-JJ', visitId: 'VIS-JJ', amount: 10, method: 'Cash' } });
    assert.equal(r.status, 201, r.text.slice(0, 400));
    const stamped = await db.prepare(
      'SELECT received_by, received_by_id FROM billing_payments WHERE id = ?'
    ).get(r.body.paymentId);
    assert.equal(stamped.received_by, 'Ama Demo');
    assert.equal(stamped.received_by_id, 'staff-ama');
    const receiptRow = await db.prepare(
      'SELECT printed_by_id FROM receipts WHERE receipt_number = ?'
    ).get(r.body.receipt.receiptNumber);
    assert.equal(receiptRow.printed_by_id, 'staff-ama');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
