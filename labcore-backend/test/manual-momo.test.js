// Manual (walk-in) Mobile Money recording + analyte price tidy guard.
//
// Billing staff can record a MoMo payment a patient already sent:
// network + payer phone + unique transaction reference are required,
// partial payments work, the receipt/audit carry the reference, a
// duplicate reference is rejected, and the payment rule treats the
// recorded MoMo as paid. Also: ordering an unpriced analyte on its own
// still hits the billing missing-price guard (the Price Management
// tidy must not weaken that).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-momo-'));
process.env.DB_PATH = path.join(tempDir, 'momo.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
delete process.env.DATABASE_URL;
delete process.env.DISABLE_DEFAULT_CATALOGUE_SEED;

const db = require('../db');
const { seedDefaultCatalogue } = require('../utils/seed-catalogue');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: req.get('x-test-user') || 'test-' + role, name: 'Test ' + role, role };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next()
        : res.status(403).json({ error: 'Forbidden' });
    }
  }
};

const app = express();
app.use(express.json());
app.use('/api/patients', require('../routes/patients'));
app.use('/api/billing', require('../routes/billing'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server;
let baseUrl;
async function request(method, route, { role = 'billing', body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) { /* non-JSON */ }
  return { status: response.status, body: parsed };
}

test('manual Mobile Money: validation, partial, duplicate reference, settle, receipt, audit', async () => {
  await db.ready;
  await seedDefaultCatalogue();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  const today = new Date().toISOString().slice(0, 10);

  try {
    // Patient with FBC (60) + Stool R/E (40) = 100 placeholder GHS.
    let r = await request('POST', '/patients', {
      role: 'receptionist',
      body: {
        id: 'PAT-MOMO-1', fullName: 'Demo MoMo Patient', dob: '1992-01-01', sex: 'Female',
        mobile: '0244000000', paymentType: 'Self-Pay',
        encounters: [{
          visitId: 'VIS-MOMO-1', date: today, service: 'Laboratory', department: 'Laboratory',
          priority: 'Routine', status: 'Waiting', locationType: 'Outpatient', billing: [],
          orders: [
            { id: 'ORD-MOMO-FBC', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' },
            { id: 'ORD-MOMO-STOOL', type: 'Laboratory', item: 'Stool R/E', status: 'Pending' }
          ]
        }]
      }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

    const pay = (body) => request('POST', '/billing/payments', {
      body: Object.assign({ patientId: 'PAT-MOMO-1', visitId: 'VIS-MOMO-1', method: 'Mobile Money' }, body)
    });

    // Validation: network, reference and payer phone are all required.
    r = await pay({ amount: 40, reference: 'DEMO-MOMO-001', payerPhone: '0244000000' });
    assert.equal(r.status, 400, 'network required');
    r = await pay({ amount: 40, momoNetwork: 'Vodafone', reference: 'DEMO-MOMO-001', payerPhone: '0244000000' });
    assert.equal(r.status, 400, 'unknown network rejected');
    r = await pay({ amount: 40, momoNetwork: 'MTN', payerPhone: '0244000000' });
    assert.equal(r.status, 400, 'reference required');
    r = await pay({ amount: 40, momoNetwork: 'MTN', reference: 'DEMO-MOMO-001', payerPhone: '12345' });
    assert.equal(r.status, 400, 'bad phone rejected');
    r = await pay({ amount: 0, momoNetwork: 'MTN', reference: 'DEMO-MOMO-001', payerPhone: '0244000000' });
    assert.equal(r.status, 400, 'zero amount rejected');
    r = await pay({ amount: 101, momoNetwork: 'MTN', reference: 'DEMO-MOMO-001', payerPhone: '0244000000' });
    assert.equal(r.status, 400, 'overpayment rejected');

    // Partial manual MoMo payment settles immediately with a receipt.
    r = await pay({ amount: 40, momoNetwork: 'mtn', reference: 'DEMO-MOMO-001', payerPhone: '0244 000 000' });
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.balance, 60);
    assert.equal(r.body.receipt.paymentMethod, 'Mobile Money');
    assert.equal(r.body.receipt.momoNetwork, 'MTN');
    assert.equal(r.body.receipt.payerPhone, '0244000000');
    assert.match(r.body.receipt.paymentNote, /MTN · Ref DEMO-MOMO-001/);

    // The same transaction reference cannot be recorded again.
    r = await pay({ amount: 60, momoNetwork: 'MTN', reference: 'demo-momo-001', payerPhone: '0244000000' });
    assert.equal(r.status, 409, 'duplicate reference rejected (case-insensitive)');

    // Balance by a second MoMo payment on another network.
    r = await pay({ amount: 60, momoNetwork: 'Telecel', reference: 'DEMO-MOMO-002', payerPhone: '+233244000000' });
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.balance, 0);
    assert.equal(r.body.receipt.balanceRemaining, 0);

    // Payment rule now allows work.
    r = await request('POST', '/billing/visits/payment-status', {
      role: 'receptionist', body: { visitIds: ['VIS-MOMO-1'] }
    });
    assert.equal(r.body['VIS-MOMO-1'].ok, true, 'recorded MoMo counts as paid');

    // Encounter payments + payments list carry the MoMo details.
    r = await request('GET', '/patients/PAT-MOMO-1');
    const enc = r.body.encounters.find(e => e.visitId === 'VIS-MOMO-1');
    assert.equal(enc.paymentStatus, 'paid');
    assert.equal(enc.payments.length, 2);
    assert.equal(enc.payments[0].momoNetwork, 'MTN');
    assert.equal(enc.payments[0].reference, 'DEMO-MOMO-001');
    assert.equal(enc.payments[0].recordedManually, true);
    r = await request('GET', '/billing/payments?status=successful');
    const momoRows = r.body.filter(p => p.method === 'Mobile Money');
    assert.equal(momoRows.length, 2);
    assert.ok(momoRows.every(p => p.momoNetwork && p.payerPhone && p.recordedManually));

    // Audit log records the manual MoMo with its reference.
    const audit = await db.prepare(
      "SELECT note FROM audit_log WHERE visit_id = ? AND event IN ('bill.paid','bill.partial_payment') ORDER BY at"
    ).all('VIS-MOMO-1');
    assert.equal(audit.length, 2);
    assert.match(audit[0].note, /Mobile Money · MTN · Ref DEMO-MOMO-001/);
    assert.match(audit[1].note, /Telecel · Ref DEMO-MOMO-002/);

    // Unpriced individual analyte: billing guard still blocks payment
    // until a price is deliberately set for it.
    r = await request('POST', '/patients', {
      role: 'receptionist',
      body: {
        id: 'PAT-MOMO-2', fullName: 'Demo Analyte Patient', dob: '1990-01-01', sex: 'Male',
        mobile: '0244000001', paymentType: 'Self-Pay',
        encounters: [{
          visitId: 'VIS-MOMO-2', date: today, service: 'Laboratory', department: 'Laboratory',
          priority: 'Routine', status: 'Waiting', locationType: 'Outpatient', billing: [],
          orders: [{ id: 'ORD-MOMO-HB', type: 'Laboratory', item: 'Hemoglobin', status: 'Pending' }]
        }]
      }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    r = await request('POST', '/billing/payments', {
      body: { patientId: 'PAT-MOMO-2', visitId: 'VIS-MOMO-2', amount: 10, method: 'Cash' }
    });
    assert.equal(r.status, 409, 'unpriced analyte blocked by missing-price guard');
    assert.match(JSON.stringify(r.body), /Hemoglobin/);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
