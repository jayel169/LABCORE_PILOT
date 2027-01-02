// v8.9.6 permanent reserved IDs (demo data only).
//
// Once issued, an ID is never issued again — after delete, refund,
// void, cancel or factory reset. Server allocation (specimen, employee,
// receipt, invoice, imaging accession, credit/reversal notes) is
// monotonic; client-generated IDs (patient/visit/order/specimen/receipt)
// are reserved on first save, renumbered (patient aggregate sync) or
// refused 409 (direct creation) when a newcomer carries a tombstone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v896-'));
process.env.DB_PATH = path.join(tempDir, 'v896.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
delete process.env.DATABASE_URL;
delete process.env.DISABLE_DEFAULT_CATALOGUE_SEED;

const db = require('../db');
const reservedIds = require('../utils/reserved-ids');
const { seedDefaultCatalogue } = require('../utils/seed-catalogue');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: req.get('x-test-user') || 'test-' + role,
        name: 'Test ' + role, role };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'Forbidden' });
    },
    requireStepUp(req, _res, next) { next(); }
  }
};

const app = express();
app.use(express.json());
app.use('/api/patients', require('../routes/patients'));
app.use('/api/encounters', require('../routes/encounters'));
app.use('/api/specimens', require('../routes/specimens'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api/refunds', require('../routes/refunds'));
app.use('/api/deliveries', require('../routes/deliveries'));
app.use('/api/staff', require('../routes/staff'));
app.use('/api/ids', require('../routes/ids'));
app.use('/api/backup', require('../routes/backup'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || err.statusCode || 500)
    .json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
async function request(method, route, { role = 'admin', user, body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role,
      'x-test-user': user || 'test-' + role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) { /* non-JSON */ }
  return { status: response.status, body: parsed };
}
const seqOf = id => Number(String(id).match(/(\d+)$/)[1]);
function assertMonotonic(ids, label) {
  assert.equal(new Set(ids).size, ids.length, label + ' unique: ' + ids.join(','));
  for (let i = 1; i < ids.length; i++) {
    assert.ok(seqOf(ids[i]) > seqOf(ids[i - 1]),
      label + ' monotonic: ' + ids.join(','));
  }
}
const today = new Date().toISOString().slice(0, 10);
function patientPayload(id, name, createdAt, visitId, orderId) {
  return {
    id, fullName: name, createdAt, dob: '1990-01-01', sex: 'Female',
    mobile: '0244000000', paymentType: 'Self-Pay', status: 'active',
    encounters: [{
      visitId, createdAt, date: today, service: 'Laboratory',
      department: 'Laboratory', priority: 'Routine', status: 'Waiting',
      locationType: 'Outpatient', billing: [],
      orders: [{ id: orderId, type: 'Laboratory',
        item: 'Full Blood Count (FBC)', status: 'Pending' }]
    }]
  };
}

test('v8.9.6 reserved IDs: delete/refund/cancel then create many, no reuse', async () => {
  await db.ready;
  await seedDefaultCatalogue();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    // ---- Patient / visit / order: hard-delete, then reuse attempts ----
    let r = await request('POST', '/patients', { role: 'receptionist',
      body: patientPayload('DC-20261226-0001', 'First Demo',
        '2026-12-26T08:00:00.000Z', 'DC-20261226-1001', 'ORD-20261226-0001') });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    for (const [type, id] of [['patient', 'DC-20261226-0001'],
      ['visit', 'DC-20261226-1001'], ['order', 'ORD-20261226-0001']]) {
      assert.ok(await reservedIds.isReserved(type, id), type + ' reserved');
    }
    // Simulate a hard delete of the whole aggregate.
    await db.prepare("DELETE FROM orders WHERE patient_id = 'DC-20261226-0001'").run();
    await db.prepare("DELETE FROM encounters WHERE patient_id = 'DC-20261226-0001'").run();
    await db.prepare("DELETE FROM patients WHERE id = 'DC-20261226-0001'").run();

    const patientIds = [];
    for (let i = 0; i < 5; i++) {
      r = await request('POST', '/patients', { role: 'receptionist',
        body: patientPayload('DC-20261226-0001', 'Newcomer Demo ' + i,
          '2026-12-26T09:0' + i + ':00.000Z', 'DC-20261226-1001', 'ORD-20261226-0001') });
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
      const renamedPatient = r.body.renamed.find(x => x.type === 'patient');
      assert.ok(renamedPatient, 'tombstoned patient renumbered, not reused');
      assert.notEqual(renamedPatient.to, 'DC-20261226-0001');
      patientIds.push(renamedPatient.to);
      const saved = await request('GET', '/patients/' + renamedPatient.to);
      assert.notEqual(saved.body.encounters[0].visitId, 'DC-20261226-1001',
        'tombstoned visit not reused');
      assert.notEqual(saved.body.encounters[0].orders[0].id, 'ORD-20261226-0001',
        'tombstoned order not reused');
    }
    assertMonotonic(patientIds, 'renumbered patients');

    // A live patient/visit to bill, refund and deliver against.
    r = await request('POST', '/patients', { role: 'receptionist',
      body: patientPayload('PAT-V896-1', 'Money Demo',
        '2026-12-26T10:00:00.000Z', 'VIS-V896-1', 'ORD-V896-1') });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

    // ---- Invoice: allocated once, same on re-open ----
    r = await request('POST', '/billing/visits/VIS-V896-1/draft-invoice',
      { role: 'billing', body: { patientId: 'PAT-V896-1' } });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    const invoiceNumber = r.body.invoiceNumber;
    assert.match(invoiceNumber, /^INV-\d{8}-\d{4}$/);
    r = await request('POST', '/billing/visits/VIS-V896-1/draft-invoice',
      { role: 'billing', body: { patientId: 'PAT-V896-1' } });
    assert.equal(r.body.invoiceNumber, invoiceNumber, 'invoice number stable on re-open');

    // ---- Payment + receipt: server-allocated, reserved ----
    r = await request('POST', '/billing/payments', { role: 'billing',
      body: { patientId: 'PAT-V896-1', visitId: 'VIS-V896-1', amount: 60,
        method: 'Mobile Money', momoNetwork: 'MTN',
        reference: 'MOMO-V896-1', payerPhone: '0244000000' } });
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
    const paymentId = r.body.paymentId;
    const receiptNumber = r.body.receipt.receiptNumber;
    assert.ok(await reservedIds.isReserved('payment', paymentId));
    assert.ok(await reservedIds.isReserved('payment_reference', 'MOMO-V896-1'));
    assert.ok(await reservedIds.isReserved('receipt', receiptNumber));
    // Same MoMo reference again (on another open bill): duplicate is 409.
    r = await request('POST', '/patients', { role: 'receptionist',
      body: patientPayload('PAT-V896-2', 'Second Money Demo',
        '2026-12-26T10:05:00.000Z', 'VIS-V896-2', 'ORD-V896-2') });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    r = await request('POST', '/billing/payments', { role: 'billing',
      body: { patientId: 'PAT-V896-2', visitId: 'VIS-V896-2', amount: 60,
        method: 'Mobile Money', momoNetwork: 'MTN',
        reference: 'MOMO-V896-1', payerPhone: '0244000000' } });
    assert.equal(r.status, 409, 'duplicate MoMo reference refused');

    // ---- Specimen: server allocation + clash 409 ----
    r = await request('POST', '/specimens', { role: 'scientist',
      body: { patientId: 'PAT-V896-1', visitId: 'VIS-V896-1',
        tests: ['Full Blood Count (FBC)'], container: 'EDTA Tube' } });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    const specimenId = r.body.specimens[0].specimenId;
    assert.match(specimenId, /^SP-\d{8}-\d{4}$/);
    assert.equal(r.body.specimens[0].allocated, true);
    // Same ID for a different patient/visit: 409, never mislabelled.
    r = await request('POST', '/billing/payments', { role: 'billing',
      body: { patientId: 'PAT-V896-2', visitId: 'VIS-V896-2', amount: 60, method: 'Cash' } });
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 200));
    r = await request('POST', '/specimens', { role: 'scientist',
      body: { specimenId, patientId: 'PAT-V896-2', visitId: 'VIS-V896-2',
        tests: [], container: 'EDTA Tube' } });
    assert.equal(r.status, 409, 'specimen clash refused: ' + JSON.stringify(r.body));
    assert.equal(r.body.error, 'reserved_id_conflict');
    // Delete the specimen, then create many: no reuse, monotonic.
    await db.prepare('DELETE FROM specimen_events WHERE specimen_id = ?').run(specimenId);
    await db.prepare('DELETE FROM specimens WHERE specimen_id = ?').run(specimenId);
    r = await request('POST', '/specimens', { role: 'scientist',
      body: { specimenId, patientId: 'PAT-V896-1', visitId: 'VIS-V896-1',
        tests: [], container: 'EDTA Tube' } });
    assert.equal(r.status, 409, 'tombstoned specimen ID refused');
    const specimenIds = [specimenId];
    for (let i = 0; i < 5; i++) {
      r = await request('POST', '/specimens', { role: 'scientist',
        body: { patientId: 'PAT-V896-1', visitId: 'VIS-V896-1',
          tests: [], container: 'EDTA Tube' } });
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
      specimenIds.push(r.body.specimens[0].specimenId);
    }
    assertMonotonic(specimenIds, 'specimens');

    // ---- Receipt (misc): allocation, reprint, tombstone 409 ----
    // On VIS-V896-2 (cash-paid, no auto-receipt yet): v8.9.29 (C3)
    // cumulative receipts cannot exceed net collected, and the
    // MoMo payment on VIS-V896-1 already auto-receipted its 60.
    // Remove VIS-V896-2's settlement auto-receipt so the manual
    // receipt endpoint can issue against its collected 60.
    await db.prepare("DELETE FROM receipts WHERE visit_id = 'VIS-V896-2'").run();
    r = await request('POST', '/receipts', { role: 'billing',
      body: { patientId: 'PAT-V896-2', visitId: 'VIS-V896-2',
        amountPaid: 60, balanceRemaining: 0, paymentMethod: 'Cash' } });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    const manualReceipt = r.body.receiptNumber;
    assert.match(manualReceipt, /^RCPT-\d{8}-\d{6}$/);
    r = await request('POST', '/receipts', { role: 'billing',
      body: { receiptNumber: manualReceipt, patientId: 'PAT-V896-2',
        visitId: 'VIS-V896-2', amountPaid: 60, balanceRemaining: 0 } });
    assert.equal(r.body.reprint, true, 'same-visit reprint idempotent');
    await db.prepare('DELETE FROM receipts WHERE receipt_number = ?').run(manualReceipt);
    r = await request('POST', '/receipts', { role: 'billing',
      body: { receiptNumber: manualReceipt, patientId: 'PAT-V896-2',
        visitId: 'VIS-V896-2', amountPaid: 60, balanceRemaining: 0 } });
    assert.equal(r.status, 409, 'tombstoned receipt number refused');
    const receiptIds = [manualReceipt];
    for (let i = 0; i < 5; i++) {
      // v8.9.29 (C3): cumulative receipts cannot exceed net collected,
      // so the five new receipts split the collected 60 (12 each)
      // instead of each claiming the full 60 again.
      r = await request('POST', '/receipts', { role: 'billing',
        body: { patientId: 'PAT-V896-2', visitId: 'VIS-V896-2',
          amountPaid: 12, balanceRemaining: 0, paymentMethod: 'Cash' } });
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
      receiptIds.push(r.body.receiptNumber);
    }
    assertMonotonic(receiptIds, 'receipts');

    // ---- Refund: original IDs kept, credit note monotonic ----
    r = await request('POST', '/refunds', { role: 'billing', user: 'bill-1',
      body: { patientId: 'PAT-V896-1', visitId: 'VIS-V896-1', paymentId,
        kind: 'refund', amount: 60, reason: 'Test refund for reserved IDs' } });
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
    const refundId = r.body.id;
    r = await request('POST', '/refunds/' + refundId + '/approve',
      { role: 'admin', user: 'admin-2', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    const creditNote = r.body.creditNoteNumber;
    assert.match(creditNote, /^CN-\d{8}-\d{4}$/);
    assert.ok(await reservedIds.isReserved('refund', refundId));
    assert.ok(await reservedIds.isReserved('credit_note', creditNote));
    // Original payment / receipt / invoice IDs unchanged by the refund.
    const paymentRow = await db.prepare('SELECT id FROM billing_payments WHERE id = ?').get(paymentId);
    assert.ok(paymentRow, 'original payment row kept');
    assert.ok(await db.prepare('SELECT receipt_number FROM receipts WHERE receipt_number = ?')
      .get(receiptNumber), 'original receipt kept');
    r = await request('POST', '/billing/visits/VIS-V896-1/draft-invoice',
      { role: 'billing', body: { patientId: 'PAT-V896-1' } });
    assert.equal(r.body.invoiceNumber, invoiceNumber, 'invoice kept after refund');
    // Delete the refund row; credit-note allocation must not reuse.
    await db.prepare('DELETE FROM refund_requests WHERE id = ?').run(refundId);
    const creditNotes = [creditNote];
    for (let i = 0; i < 5; i++) {
      const allocated = await reservedIds.allocateId('credit_note', {
        config: { pattern: 'CN-{YYYY}{MM}{DD}-{seq:4}', reset: 'daily', facilityShort: 'DC' }
      });
      creditNotes.push(allocated.id);
    }
    assertMonotonic(creditNotes, 'credit notes');

    // ---- Employee: allocation, hard-delete, no reuse ----
    const employeeIds = [];
    let firstStaffId = null;
    for (let i = 0; i < 3; i++) {
      r = await request('POST', '/staff', { role: 'admin',
        body: { name: 'Staff Demo ' + i, role: 'receptionist', pin: '583941',
          email: 'staff-v896-' + i + '@demo.local' } });
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
      employeeIds.push(r.body.employeeId);
      if (!firstStaffId) firstStaffId = r.body.id;
    }
    assertMonotonic(employeeIds, 'employees');
    await db.prepare(
      'INSERT OR IGNORE INTO staff (id, name, role, pin_hash, password_hash, status, created_at, is_owner, is_builder_admin) VALUES (?,?,?,?,?,?,?,?,?)'
    ).run('admin-9', 'Owner Demo', 'admin', 'x', 'hash', 'active', new Date().toISOString(), 1, 1);
    r = await request('DELETE', '/staff/' + firstStaffId,
      { role: 'admin', user: 'admin-9', body: { confirm: employeeIds[0] } });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    r = await request('POST', '/staff', { role: 'admin',
      body: { name: 'Staff Reuse Demo', role: 'receptionist', pin: '583941',
        email: 'staff-v896-reuse@demo.local', employeeId: employeeIds[0] } });
    assert.equal(r.status, 409, 'deleted employee ID refused');
    for (let i = 3; i < 8; i++) {
      r = await request('POST', '/staff', { role: 'admin',
        body: { name: 'Staff Demo ' + i, role: 'receptionist', pin: '583941',
          email: 'staff-v896-' + i + '@demo.local' } });
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
      employeeIds.push(r.body.employeeId);
    }
    assertMonotonic(employeeIds, 'employees after delete');

    // ---- Imaging accession: cancel/delete, allocate many ----
    const accessionIds = [];
    for (let i = 0; i < 3; i++) {
      r = await request('POST', '/ids/allocate', { role: 'radiographer',
        body: { type: 'imaging_accession' } });
      assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 200));
      accessionIds.push(r.body.id);
    }
    assertMonotonic(accessionIds, 'accessions');
    // Cancelled study keeps its accession reserved even if row removed.
    await db.prepare(
      "INSERT INTO imaging_studies (id, accession_number, patient_id, visit_id, modality, " +
      "study_description, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).run('IMG-V896-1', accessionIds[0], 'PAT-V896-1', 'VIS-V896-1', 'XR',
      'Chest X-Ray', 'Cancelled', new Date().toISOString(), new Date().toISOString());
    await db.prepare("DELETE FROM imaging_studies WHERE id = 'IMG-V896-1'").run();
    for (let i = 0; i < 5; i++) {
      r = await request('POST', '/ids/allocate', { role: 'radiographer',
        body: { type: 'imaging_accession' } });
      accessionIds.push(r.body.id);
    }
    assertMonotonic(accessionIds, 'accessions after cancel/delete');

    // ---- Delivery: revoke, then create many ----
    await db.prepare(
      "UPDATE orders SET status = 'Validated', result_status = 'Validated' WHERE id = 'ORD-V896-1'"
    ).run();
    const deliveryIds = [];
    for (let i = 0; i < 3; i++) {
      r = await request('POST', '/deliveries', { role: 'scientist',
        body: { channel: 'print', reportRef: 'VIS-V896-1',
          patientId: 'PAT-V896-1', visitId: 'VIS-V896-1' } });
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
      deliveryIds.push(r.body.id);
      await request('POST', '/deliveries/' + r.body.id + '/revoke',
        { role: 'scientist', body: { reason: 'test revoke' } });
    }
    assert.equal(new Set(deliveryIds).size, 3, 'delivery IDs unique');
    for (const id of deliveryIds) {
      assert.ok(await reservedIds.isReserved('delivery', id), 'delivery reserved');
    }
    await db.prepare('DELETE FROM deliveries WHERE visit_id = ?').run('VIS-V896-1');
    for (let i = 0; i < 3; i++) {
      r = await request('POST', '/deliveries', { role: 'scientist',
        body: { channel: 'print', reportRef: 'VIS-V896-1',
          patientId: 'PAT-V896-1', visitId: 'VIS-V896-1' } });
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
      assert.ok(!deliveryIds.includes(r.body.id), 'revoked/deleted delivery ID not reused');
      deliveryIds.push(r.body.id);
    }

    // ---- Factory reset keeps the registry by default ----
    // v8.9.50: factory reset is owner-only, so the mock admin is a
    // real Owner Admin staff row.
    await db.prepare(`INSERT INTO staff (id, name, role, email, pin_hash,
      password_hash, status, is_owner, created_at)
      VALUES ('test-admin', 'Test admin', 'admin', 'owner896@demo.local',
      'x', 'x', 'active', 1, ?) ON CONFLICT(id) DO UPDATE SET is_owner = 1`)
      .run(new Date().toISOString());
    const specimenSeqBefore = seqOf(specimenIds[specimenIds.length - 1]);
    r = await request('POST', '/backup/factory-reset', { role: 'admin',
      body: { confirm: 'DELETE ALL DATA' } });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.reservedIdsKept, true);
    assert.ok(await reservedIds.isReserved('patient', 'DC-20261226-0001'),
      'patient tombstone survives factory reset');
    assert.ok(await reservedIds.isReserved('employee', employeeIds[0]),
      'employee tombstone survives factory reset');
    assert.ok(await reservedIds.isReserved('receipt', receiptNumber),
      'receipt tombstone survives factory reset');
    // Allocation continues monotonically after the reset.
    r = await request('POST', '/ids/allocate', { role: 'scientist',
      body: { type: 'specimen' } });
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 200));
    assert.ok(seqOf(r.body.id) > specimenSeqBefore,
      'specimen sequence continues after factory reset: ' + r.body.id);
    assert.ok(!specimenIds.includes(r.body.id));
    r = await request('POST', '/ids/allocate', { role: 'admin',
      body: { type: 'employee' } });
    assert.ok(seqOf(r.body.id) > seqOf(employeeIds[employeeIds.length - 1]),
      'employee sequence continues after factory reset');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('v8.9.6 backfill reserves existing IDs and is idempotent', async () => {
  // Rows written directly (as a pre-v8.9.6 database would hold them).
  const now = new Date().toISOString();
  await db.prepare(
    "INSERT INTO patients (id, full_name, created_at, updated_at, status, data_json) " +
    "VALUES ('PAT-LEGACY-9', 'Legacy Demo', ?, ?, 'active', '{}')"
  ).run(now, now);
  await db.prepare(
    "INSERT INTO receipts (receipt_number, patient_id, visit_id, amount_paid, printed_at) " +
    "VALUES ('RCPT-LEGACY-9', 'PAT-LEGACY-9', 'VIS-LEGACY-9', 10, ?)"
  ).run(now);
  const q = {
    postgres: false,
    all: async (sql, ...p) => db.prepare(sql).all(...p),
    get: async (sql, ...p) => db.prepare(sql).get(...p),
    run: async (sql, ...p) => db.prepare(sql).run(...p)
  };
  const first = await reservedIds.backfillReservedIds(q);
  assert.ok(first.reserved >= 2, 'legacy IDs reserved: ' + first.reserved);
  assert.ok(await reservedIds.isReserved('patient', 'PAT-LEGACY-9'));
  assert.ok(await reservedIds.isReserved('receipt', 'RCPT-LEGACY-9'));
  const second = await reservedIds.backfillReservedIds(q);
  assert.equal(second.reserved, 0, 'backfill idempotent');
});
