// v8936-cancel-test-refund.test.js — Jacob approved the combined
// "Cancel test + refund" workflow (2027-01-01). Fictional data only.
//
// Covered: preview stages (not collected / received / run
// unvalidated / validated / delivered), suggested-refund allocation
// with multiple tests + partial payment, hold blocking specimen
// receipt + result entry/validation + double request, second-person
// approval, atomic cancel+void+refund+credit note on approval,
// notifications/audit, IDs never reused, unpaid cancel with no
// refund, validated refund-only (result stays, balance reopens),
// reject releasing the hold, remove-only regression, commission
// reversal, closed-day override, imaging cancel + signed refund-only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8936-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8936.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      const id = req.get('x-test-id') || ('test-' + role);
      req.user = { id, name: 'Test ' + id + ' (Demo)', role };
      next();
    }
  })
};
require('express-async-errors');
const app = express();
app.use(express.json());
app.use('/api/billing', require('../routes/billing'));
app.use('/api/refunds', require('../routes/refunds'));
app.use('/api/encounters', require('../routes/encounters'));
app.use('/api', require('../routes/commission'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
async function request(method, route, { role = 'admin', id, body } = {}) {
  const headers = { 'content-type': 'application/json', 'x-test-role': role };
  if (id) headers['x-test-id'] = id;
  const response = await fetch(baseUrl + route, {
    method, headers, body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, text };
}
const NOW = new Date().toISOString();
const today = NOW.slice(0, 10);

async function seedVisit(patientId, visitId, orders, extra = {}) {
  const billing = orders.map(o => ({
    item: o.item, category: o.type === 'Laboratory' ? 'labTests' : 'imaging',
    amount: o.price, chargeKey: 'order:' + o.id
  }));
  const enc = Object.assign({
    visitId, date: today, service: 'Laboratory', status: 'Waiting',
    billing, amountPaid: 0, paymentStatus: 'unpaid',
    orders: orders.map(o => Object.assign({}, o, { visitId, patientId }))
  }, extra);
  const patient = { fullName: 'Demo ' + visitId + ' (Fictional)', encounters: [enc] };
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(patientId, patient.fullName, '1990-01-01', 'Female', NOW, NOW, JSON.stringify(patient));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(visitId, patientId, today, 'Laboratory', 'Waiting', NOW, JSON.stringify(enc));
  for (const o of orders) {
    await db.prepare(
      'INSERT INTO orders (id, encounter_id, patient_id, type, item, status, ' +
      'result_status, specimen_id, ordered_at, entered_at, validated_at, data_json) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(o.id, visitId, patientId, o.type || 'Laboratory', o.item,
      o.status || 'Pending', o.resultStatus || 'Pending',
      o.specimenId || null, NOW, o.enteredAt || null,
      o.validatedAt || null, JSON.stringify(Object.assign({}, o, { visitId, patientId })));
  }
  return enc;
}
async function pay(patientId, visitId, amount) {
  const r = await request('POST', '/billing/payments',
    { role: 'receptionist', body: { patientId, visitId, amount, method: 'Cash' } });
  assert.equal(r.status, 201, r.text.slice(0, 300));
  return r.body;
}
const preview = (p, v, o, role = 'receptionist') =>
  request('GET', `/refunds/cancel-test/preview?patientId=${p}&visitId=${v}&orderId=${o}`, { role });
const combined = (p, v, o, body, role = 'receptionist', id) =>
  request('POST', '/refunds/cancel-test', { role, id, body: Object.assign(
    { patientId: p, visitId: v, orderId: o, reason: 'Patient changed their mind', confirm: true }, body) });
async function orderRow(id) {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
}

test('v8.9.36 combined Cancel test + refund', async (t) => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    for (const [id, role] of [['staff-rec', 'receptionist'], ['staff-sci', 'scientist'],
      ['staff-admin2', 'admin']]) {
      await db.prepare('INSERT INTO staff (id, name, role, pin_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, 'Demo ' + id, role, 'x', 'active', NOW);
    }

    await t.test('preview: received sample, two tests fully paid, suggested = test price', async () => {
      await seedVisit('PAT-1', 'VIS-1', [
        { id: 'ORD-1A', item: 'Full Blood Count (FBC)', type: 'Laboratory', price: 100,
          status: 'Specimen Received', resultStatus: 'Pending', specimenId: 'SPC-1A' },
        { id: 'ORD-1B', item: 'Malaria Film', type: 'Laboratory', price: 100,
          status: 'Pending', resultStatus: 'Pending' }
      ]);
      await db.prepare('INSERT INTO specimens (specimen_id, patient_id, visit_id, received_at) VALUES (?, ?, ?, ?)')
        .run('SPC-1A', 'PAT-1', 'VIS-1', NOW);
      await pay('PAT-1', 'VIS-1', 200);
      const r = await preview('PAT-1', 'VIS-1', 'ORD-1A');
      assert.equal(r.status, 200, r.text.slice(0, 300));
      assert.equal(r.body.stage, 'received');
      assert.equal(r.body.specimenId, 'SPC-1A');
      assert.equal(r.body.testAmount, 100);
      assert.equal(r.body.billed, 200);
      assert.equal(r.body.paid, 200);
      assert.equal(r.body.suggestedRefund, 100);
      assert.equal(r.body.maxRefund, 100);
      assert.equal(r.body.billedAfter, 100);
      assert.equal(r.body.balanceAfterSuggested, 0);
      assert.equal(r.body.cancellable, true);
      assert.equal(r.body.idsReserved, true);
    });

    let requestId;
    await t.test('request puts test on hold; lab cannot receive/validate; no double request', async () => {
      const r = await combined('PAT-1', 'VIS-1', 'ORD-1A', { amount: 100 });
      assert.equal(r.status, 201, r.text.slice(0, 300));
      assert.equal(r.body.pendingApproval, true);
      requestId = r.body.refund.id;
      assert.equal(r.body.refund.cancelTest.orderId, 'ORD-1A');
      // Money has not moved and the test is not cancelled yet.
      let row = await orderRow('ORD-1A');
      assert.notEqual(row.status, 'Cancelled');
      assert.ok(JSON.parse(row.data_json).cancelRefundPending);
      const money = await request('GET', '/refunds/visit/PAT-1/VIS-1', { role: 'receptionist' });
      assert.equal(money.body.paid, 200);
      assert.equal(money.body.reservedTotal, 100);
      assert.equal(money.body.orders.find(o => o.id === 'ORD-1A').cancelRefundPending, true);
      // Double combined request refused.
      const again = await combined('PAT-1', 'VIS-1', 'ORD-1A', { amount: 100 });
      assert.equal(again.status, 409, again.text.slice(0, 200));
      // Result entry / validation blocked while pending.
      const put = await request('PUT', '/encounters/VIS-1/orders/ORD-1A',
        { role: 'scientist', body: { id: 'ORD-1A', results: { hb: '13' }, resultStatus: 'Validated' } });
      assert.equal(put.status, 409, put.text.slice(0, 200));
      assert.equal(put.body.error, 'cancel_refund_pending');
      // Remove/replace blocked too.
      const change = await request('POST', '/encounters/VIS-1/orders/ORD-1A/change',
        { role: 'receptionist', body: { action: 'remove', confirm: true, reason: 'duplicate request' } });
      assert.equal(change.status, 409, change.text.slice(0, 200));
      // Scientists were notified about the hold.
      const notes = await db.prepare(
        "SELECT * FROM notifications WHERE kind = 'cancel-test-refund'").all();
      assert.ok(notes.length >= 1, 'hold notification exists');
    });

    await t.test('approval cancels test+specimen, voids bill, refunds, credit note, IDs kept', async () => {
      // Receptionist cannot approve; admin (not requester) can.
      const no = await request('POST', `/refunds/${requestId}/approve`, { role: 'receptionist', body: {} });
      assert.equal(no.status, 403, no.text.slice(0, 200));
      const r = await request('POST', `/refunds/${requestId}/approve`,
        { role: 'admin', id: 'admin-owner', body: {} });
      assert.equal(r.status, 200, r.text.slice(0, 300));
      assert.ok(r.body.creditNoteNumber, 'credit note issued');
      assert.equal(r.body.cancelledTest.orderId, 'ORD-1A');
      const row = await orderRow('ORD-1A');
      assert.equal(row.status, 'Cancelled');
      assert.equal(row.specimen_id, 'SPC-1A', 'specimen ID kept, never reused');
      const saved = JSON.parse(row.data_json);
      assert.equal(saved.cancelReason, 'Patient changed their mind');
      assert.ok(!saved.cancelRefundPending);
      const events = await db.prepare(
        "SELECT * FROM specimen_events WHERE specimen_id = 'SPC-1A' AND status = 'Cancelled'").all();
      assert.equal(events.length, 1);
      const money = await request('GET', '/refunds/visit/PAT-1/VIS-1', { role: 'receptionist' });
      assert.equal(money.body.billed, 100, 'cancelled line voided');
      assert.equal(money.body.paid, 100);
      assert.equal(money.body.balance, 0);
      assert.equal(money.body.refundedTotal, 100);
      // The other test is untouched and still workable.
      const other = await orderRow('ORD-1B');
      assert.notEqual(other.status, 'Cancelled');
      // Audit + notification for completion.
      const audits = await db.prepare(
        "SELECT * FROM audit_log WHERE event = 'order.cancelled_refund_completed'").all();
      assert.equal(audits.length, 1);
      // Cancelling again is refused.
      const again = await combined('PAT-1', 'VIS-1', 'ORD-1A', { amount: 0 });
      assert.equal(again.status, 409);
    });

    await t.test('partial payment allocation: paid 150 of 200, suggested refund 50', async () => {
      await seedVisit('PAT-2', 'VIS-2', [
        { id: 'ORD-2A', item: 'CRP', type: 'Laboratory', price: 100, status: 'Pending', resultStatus: 'Pending' },
        { id: 'ORD-2B', item: 'ESR', type: 'Laboratory', price: 100, status: 'Pending', resultStatus: 'Pending' }
      ]);
      await pay('PAT-2', 'VIS-2', 150);
      const p = await preview('PAT-2', 'VIS-2', 'ORD-2A');
      assert.equal(p.body.stage, 'not-collected');
      assert.equal(p.body.suggestedRefund, 50);
      assert.equal(p.body.balanceAfterSuggested, 0);
      const r = await combined('PAT-2', 'VIS-2', 'ORD-2A', {});
      assert.equal(r.status, 201, r.text.slice(0, 300));
      assert.equal(r.body.refund.amount, 50);
      const ok = await request('POST', `/refunds/${r.body.refund.id}/approve`,
        { role: 'admin', id: 'admin-owner', body: {} });
      assert.equal(ok.status, 200, ok.text.slice(0, 300));
      const money = await request('GET', '/refunds/visit/PAT-2/VIS-2', { role: 'receptionist' });
      assert.equal(money.body.billed, 100);
      assert.equal(money.body.paid, 100);
      assert.equal(money.body.balance, 0);
    });

    await t.test('unpaid test: amount 0 cancels immediately, no refund request', async () => {
      await seedVisit('PAT-3', 'VIS-3', [
        { id: 'ORD-3A', item: 'Urinalysis', type: 'Laboratory', price: 80,
          status: 'Specimen Received', resultStatus: 'Pending', specimenId: 'SPC-3A' }
      ]);
      const p = await preview('PAT-3', 'VIS-3', 'ORD-3A');
      assert.equal(p.body.suggestedRefund, 0);
      const r = await combined('PAT-3', 'VIS-3', 'ORD-3A', {});
      assert.equal(r.status, 200, r.text.slice(0, 300));
      assert.equal(r.body.cancelled, true);
      assert.equal(r.body.refund, null);
      assert.equal((await orderRow('ORD-3A')).status, 'Cancelled');
      const reqs = await db.prepare(
        "SELECT * FROM refund_requests WHERE visit_id = 'VIS-3'").all();
      assert.equal(reqs.length, 0);
    });

    await t.test('run but unvalidated: cancellable, entered result stays in cancelled history', async () => {
      await seedVisit('PAT-4', 'VIS-4', [
        { id: 'ORD-4A', item: 'Liver Function', type: 'Laboratory', price: 120,
          status: 'Awaiting Validation', resultStatus: 'Awaiting Validation',
          specimenId: 'SPC-4A', enteredAt: NOW, results: { alt: '40' } }
      ]);
      await pay('PAT-4', 'VIS-4', 120);
      const p = await preview('PAT-4', 'VIS-4', 'ORD-4A');
      assert.equal(p.body.stage, 'run-unvalidated');
      assert.equal(p.body.cancellable, true);
      const r = await combined('PAT-4', 'VIS-4', 'ORD-4A', { amount: 120 });
      assert.equal(r.status, 201, r.text.slice(0, 300));
      const ok = await request('POST', `/refunds/${r.body.refund.id}/approve`,
        { role: 'admin', id: 'admin-owner', body: {} });
      assert.equal(ok.status, 200, ok.text.slice(0, 300));
      const row = await orderRow('ORD-4A');
      assert.equal(row.status, 'Cancelled');
      assert.equal(JSON.parse(row.data_json).results.alt, '40', 'history kept, not validated');
    });

    await t.test('validated/delivered: combined blocked, refund-only keeps result, balance reopens', async () => {
      await seedVisit('PAT-5', 'VIS-5', [
        { id: 'ORD-5A', item: 'HbA1c', type: 'Laboratory', price: 90,
          status: 'Completed', resultStatus: 'Validated', specimenId: 'SPC-5A',
          validatedAt: NOW, results: { hba1c: '6.1' } },
        { id: 'ORD-5B', item: 'Lipid Profile', type: 'Laboratory', price: 90,
          status: 'Delivered', resultStatus: 'Delivered', specimenId: 'SPC-5B',
          validatedAt: NOW, results: { tc: '4.2' } }
      ]);
      await pay('PAT-5', 'VIS-5', 180);
      for (const [oid, stage] of [['ORD-5A', 'validated'], ['ORD-5B', 'delivered']]) {
        const p = await preview('PAT-5', 'VIS-5', oid);
        assert.equal(p.body.stage, stage);
        assert.equal(p.body.cancellable, false);
        assert.equal(p.body.refundOnly, true);
        assert.match(p.body.warning, /NOT be cancelled/);
        const r = await combined('PAT-5', 'VIS-5', oid, { amount: 90 });
        assert.equal(r.status, 409, r.text.slice(0, 200));
        assert.equal(r.body.error, 'validated_test_locked');
      }
      // Refund-only path still works and never touches the result.
      const req = await request('POST', '/refunds', { role: 'receptionist', body: {
        patientId: 'PAT-5', visitId: 'VIS-5', kind: 'refund', amount: 90,
        reason: 'Goodwill refund after validation' } });
      assert.equal(req.status, 201, req.text.slice(0, 300));
      const ok = await request('POST', `/refunds/${req.body.id}/approve`,
        { role: 'admin', id: 'admin-owner', body: {} });
      assert.equal(ok.status, 200, ok.text.slice(0, 300));
      assert.equal((await orderRow('ORD-5A')).result_status, 'Validated');
      const money = await request('GET', '/refunds/visit/PAT-5/VIS-5', { role: 'receptionist' });
      assert.equal(money.body.billed, 180, 'bill not voided for validated refund');
      assert.equal(money.body.balance, 90, 'balance reopens');
    });

    await t.test('reject releases hold; admin requester cannot self-approve', async () => {
      await seedVisit('PAT-6', 'VIS-6', [
        { id: 'ORD-6A', item: 'Widal', type: 'Laboratory', price: 60,
          status: 'Pending', resultStatus: 'Pending' }
      ]);
      await pay('PAT-6', 'VIS-6', 60);
      const r = await combined('PAT-6', 'VIS-6', 'ORD-6A', { amount: 60 }, 'admin', 'admin-owner');
      assert.equal(r.status, 201, r.text.slice(0, 300));
      const self = await request('POST', `/refunds/${r.body.refund.id}/approve`,
        { role: 'admin', id: 'admin-owner', body: {} });
      assert.equal(self.status, 403, self.text.slice(0, 200));
      assert.equal(self.body.error, 'second_admin_required');
      const rej = await request('POST', `/refunds/${r.body.refund.id}/reject`,
        { role: 'admin', id: 'admin-second', body: { note: 'Test still needed' } });
      assert.equal(rej.status, 200, rej.text.slice(0, 300));
      const row = await orderRow('ORD-6A');
      assert.notEqual(row.status, 'Cancelled');
      assert.ok(!JSON.parse(row.data_json).cancelRefundPending, 'hold cleared');
      const p = await preview('PAT-6', 'VIS-6', 'ORD-6A');
      assert.equal(p.body.pendingRequestId, null);
      assert.equal(p.body.cancellable, true);
    });

    await t.test('remove-only regression still works', async () => {
      const r = await request('POST', '/encounters/VIS-6/orders/ORD-6A/change',
        { role: 'receptionist', body: { action: 'remove' } });
      assert.equal(r.status, 200, r.text.slice(0, 300));
      assert.equal((await orderRow('ORD-6A')).status, 'Cancelled');
    });

    await t.test('commission reverses on combined cancel+refund', async () => {
      let r = await request('PUT', '/commission/rates', { body: { lab: 10, rad: 20, sono: 0 } });
      assert.equal(r.status, 200, r.text.slice(0, 200));
      r = await request('POST', '/referring-doctors', { role: 'receptionist', body: {
        id: 'rd-8936', name: 'Dr. Cancel (Demo)', phone: '0244000001', location: 'Demo' } });
      assert.ok([200, 201].includes(r.status), r.text.slice(0, 200));
      await seedVisit('PAT-7', 'VIS-7', [
        { id: 'ORD-7A', item: 'Thyroid Panel', type: 'Laboratory', price: 200,
          status: 'Pending', resultStatus: 'Pending' }
      ], { referringDoctorId: 'rd-8936', referringDoctorName: 'Dr. Cancel (Demo)' });
      await pay('PAT-7', 'VIS-7', 200);
      const c = await combined('PAT-7', 'VIS-7', 'ORD-7A', { amount: 200 });
      assert.equal(c.status, 201, c.text.slice(0, 300));
      const ok = await request('POST', `/refunds/${c.body.refund.id}/approve`,
        { role: 'admin', id: 'admin-owner', body: {} });
      assert.equal(ok.status, 200, ok.text.slice(0, 300));
      assert.ok(ok.body.commissionEffect, 'commission effect reported');
      assert.equal(ok.body.commissionEffect.dueBefore, 20);
      assert.equal(ok.body.commissionEffect.dueAfter, 0);
    });

    await t.test('imaging: unsigned exam cancels with refund; signed is refund-only', async () => {
      await seedVisit('PAT-8', 'VIS-8', [
        { id: 'ORD-8A', item: 'X-Ray Chest PA', type: 'X-ray', price: 150,
          status: 'Pending', resultStatus: 'Pending' },
        { id: 'ORD-8B', item: 'Abdominal Scan', type: 'Scan', price: 150,
          status: 'Completed', resultStatus: 'Pending' }
      ]);
      await db.prepare(
        'INSERT INTO imaging_studies (id, order_id, patient_id, visit_id, modality, study_description, status, accession_number, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('IMG-8A', 'ORD-8A', 'PAT-8', 'VIS-8', 'XR', 'X-Ray Chest PA', 'Requested', 'ACC-8A', NOW, NOW);
      await db.prepare(
        'INSERT INTO imaging_studies (id, order_id, patient_id, visit_id, modality, study_description, status, accession_number, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('IMG-8B', 'ORD-8B', 'PAT-8', 'VIS-8', 'US', 'Abdominal Scan', 'Reported', 'ACC-8B', NOW, NOW);
      await pay('PAT-8', 'VIS-8', 300);
      const p = await preview('PAT-8', 'VIS-8', 'ORD-8A');
      assert.equal(p.body.cancellable, true, p.text.slice(0, 300));
      assert.equal(p.body.accessionNumber, 'ACC-8A');
      const c = await combined('PAT-8', 'VIS-8', 'ORD-8A', { amount: 150 });
      assert.equal(c.status, 201, c.text.slice(0, 300));
      const ok = await request('POST', `/refunds/${c.body.refund.id}/approve`,
        { role: 'admin', id: 'admin-owner', body: {} });
      assert.equal(ok.status, 200, ok.text.slice(0, 300));
      const study = await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get('IMG-8A');
      assert.equal(study.status, 'Cancelled');
      assert.equal(study.accession_number, 'ACC-8A', 'accession kept');
      const signed = await preview('PAT-8', 'VIS-8', 'ORD-8B');
      assert.equal(signed.body.refundOnly, true);
      const blocked = await combined('PAT-8', 'VIS-8', 'ORD-8B', { amount: 150 });
      assert.equal(blocked.status, 409);
    });

    await t.test('closed day: approval needs override reason, then completes', async () => {
      await seedVisit('PAT-9', 'VIS-9', [
        { id: 'ORD-9A', item: 'Stool Routine', type: 'Laboratory', price: 50,
          status: 'Pending', resultStatus: 'Pending' }
      ]);
      await pay('PAT-9', 'VIS-9', 50);
      const c = await combined('PAT-9', 'VIS-9', 'ORD-9A', { amount: 50 });
      assert.equal(c.status, 201, c.text.slice(0, 300));
      await db.prepare(
        'INSERT INTO day_closes (id, close_date, status, totals_json, signed_by_name, signed_at, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('DC-8936', today, 'closed', JSON.stringify({}), 'Demo Admin', NOW, NOW);
      const blocked = await request('POST', `/refunds/${c.body.refund.id}/approve`,
        { role: 'admin', id: 'admin-owner', body: {} });
      assert.equal(blocked.status, 409, blocked.text.slice(0, 300));
      assert.notEqual((await orderRow('ORD-9A')).status, 'Cancelled',
        'nothing cancelled while day-lock blocks approval');
      const ok = await request('POST', `/refunds/${c.body.refund.id}/approve`,
        { role: 'admin', id: 'admin-owner',
          body: { overrideReason: 'Patient refund approved after close' } });
      assert.equal(ok.status, 200, ok.text.slice(0, 300));
      assert.equal((await orderRow('ORD-9A')).status, 'Cancelled');
    });

    await t.test('surviving test keeps commission; cancelled loses only its own', async () => {
      await seedVisit('PAT-10', 'VIS-10', [
        { id: 'ORD-10A', item: 'Full Blood Count (FBC)', type: 'Laboratory', price: 100,
          status: 'Pending', resultStatus: 'Pending' },
        { id: 'ORD-10B', item: 'Liver Function', type: 'Laboratory', price: 100,
          status: 'Pending', resultStatus: 'Pending' }
      ], { referringDoctorId: 'rd-8936', referringDoctorName: 'Dr. Cancel (Demo)' });
      await pay('PAT-10', 'VIS-10', 200);
      // Payment after the closed day rolls to tomorrow's accounting
      // date; pin it to today so commission snapshot maths is exact.
      await db.prepare("UPDATE billing_payments SET accounting_date = ? WHERE visit_id = 'VIS-10'")
        .run(today);
      const c = await combined('PAT-10', 'VIS-10', 'ORD-10B', { amount: 100 });
      assert.equal(c.status, 201, c.text.slice(0, 300));
      const ok = await request('POST', `/refunds/${c.body.refund.id}/approve`,
        { role: 'admin', id: 'admin-owner', body: { overrideReason: 'Demo approval after close' } });
      assert.equal(ok.status, 200, ok.text.slice(0, 300));
      // 10% lab: before 20 (both), after 10 (surviving FBC only) —
      // not 0 from allocating the refund over the surviving line.
      assert.equal(ok.body.commissionEffect.dueBefore, 20);
      assert.equal(ok.body.commissionEffect.dueAfter, 10);
      // Cancelled order cannot be resurrected with results.
      const put = await request('PUT', '/encounters/VIS-10/orders/ORD-10B',
        { role: 'scientist', body: { id: 'ORD-10B', results: { alt: '40' } } });
      assert.equal(put.status, 409, put.text.slice(0, 200));
      assert.equal(put.body.error, 'order_cancelled');
    });

    await t.test('ever-validated (amended back) stays locked; imaging-study line voids', async () => {
      await seedVisit('PAT-11', 'VIS-11', [
        { id: 'ORD-11A', item: 'CRP', type: 'Laboratory', price: 70,
          status: 'Awaiting Validation', resultStatus: 'Awaiting Validation',
          specimenId: 'SPC-11A', amended: true,
          amendments: [{ at: NOW, by: 'Demo', reason: 'correction' }],
          results: { crp: '9' } }
      ]);
      await pay('PAT-11', 'VIS-11', 70);
      const p = await preview('PAT-11', 'VIS-11', 'ORD-11A');
      assert.equal(p.body.cancellable, false);
      assert.equal(p.body.refundOnly, true);

      // Imaging billed via imaging-study:<id> charge key.
      const enc12 = await seedVisit('PAT-12', 'VIS-12', [
        { id: 'ORD-12A', item: 'Pelvic Scan', type: 'Scan', price: 160,
          status: 'Pending', resultStatus: 'Pending' }
      ]);
      await db.prepare(
        'INSERT INTO imaging_studies (id, order_id, patient_id, visit_id, modality, study_description, status, accession_number, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('IMG-12A', 'ORD-12A', 'PAT-12', 'VIS-12', 'US', 'Pelvic Scan', 'Requested', 'ACC-12A', NOW, NOW);
      // Rewrite the bill line to the imaging-study key, as imaging.js does.
      const prow = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get('PAT-12');
      const patient = JSON.parse(prow.data_json);
      patient.encounters[0].billing[0].chargeKey = 'imaging-study:IMG-12A';
      await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?')
        .run(JSON.stringify(patient), 'PAT-12');
      const erow = await db.prepare('SELECT data_json FROM encounters WHERE visit_id = ?').get('VIS-12');
      const encData = JSON.parse(erow.data_json);
      encData.billing[0].chargeKey = 'imaging-study:IMG-12A';
      await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
        .run(JSON.stringify(encData), 'VIS-12');
      await pay('PAT-12', 'VIS-12', 160);
      const p12 = await preview('PAT-12', 'VIS-12', 'ORD-12A');
      assert.equal(p12.body.testAmount, 160, p12.text.slice(0, 300));
      const c12 = await combined('PAT-12', 'VIS-12', 'ORD-12A', { amount: 160 });
      assert.equal(c12.status, 201, c12.text.slice(0, 300));
      const ok12 = await request('POST', `/refunds/${c12.body.refund.id}/approve`,
        { role: 'admin', id: 'admin-owner', body: { overrideReason: 'Demo approval after close' } });
      assert.equal(ok12.status, 200, ok12.text.slice(0, 300));
      const money = await request('GET', '/refunds/visit/PAT-12/VIS-12', { role: 'receptionist' });
      assert.equal(money.body.billed, 0, 'imaging-study line voided');
      assert.equal(money.body.balance, 0);
    });

    await t.test('static wiring: version, modal, entry points, approver wording', () => {
      const read = f => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');
      assert.ok(read('dashboard.html').includes("What's new in v8.9.52"));
      assert.ok(read('dashboard.html').includes('Cancel test + refund'));
      assert.ok(read('service-worker.js').includes('labcore-v8.9.52'));
      assert.ok(read('shared/labcore-cancel-refund.js').includes('lcCancelRefund'));
      assert.ok(read('requests.html').includes('labcore-cancel-refund.js?v=8.9.52'));
      assert.ok(read('requests.html').includes('data-cancel-refund'));
      assert.ok(read('requests.html').includes('Refund only'));
      assert.ok(read('income-list.html').includes('pp-cancel-refund'));
      assert.ok(read('billing.html').includes('data-billing-cancel-refund'));
      assert.ok(read('refunds.html').includes('Cancel test + refund'));
      assert.ok(read('refunds.html').includes('approving cancels the test'));
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
  }
});
