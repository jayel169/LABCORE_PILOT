// v8916-points.test.js — Jacob's 7 points, 2026-12-29 (backend parts):
// 1 flexible test editing before validation, 2 income every
// department, 3 imaging Radiography/Sonography sorting, 5 radiologist
// report notifies receptionist + radiographer/sonographer, plus
// role-scoped Needs attention (point 4 backend). Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8916-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8916.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = {
        id: req.get('x-test-id') || ('test-' + role),
        name: 'Test ' + role + ' (Demo)', role,
        effectiveRoles: (req.get('x-test-effective') || '').split(',').filter(Boolean)
      };
      req.sessionStepUpAt = new Date().toISOString();
      next();
    }
  })
};
const departments = require('../utils/departments');
const commission = require('../utils/commission');
const { buildNeedsAttention } = require('../utils/needs-attention');
const seedCatalogue = require('../utils/seed-catalogue');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/encounters', require('../routes/encounters'));
app.use('/api', require('../routes/commission'));
app.use('/api', require('../routes/misc'));
app.use('/api/imaging', require('../routes/imaging'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});
let server; let baseUrl;
async function request(method, route, { role = 'admin', id, body } = {}) {
  const headers = { 'content-type': 'application/json', 'x-test-role': role };
  if (id) headers['x-test-id'] = id;
  const response = await fetch(baseUrl + route, {
    method, headers,
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed };
}
const TODAY = new Date().toISOString().slice(0, 10);
const NOW = new Date().toISOString();

async function seedVisit({ patientId, visitId, orders, billing, amountPaid }) {
  const encounter = {
    visitId, date: TODAY, service: 'Laboratory', status: 'Waiting',
    orders, billing, amountPaid: amountPaid || 0,
    paymentStatus: amountPaid ? 'partial' : 'unpaid', payments: []
  };
  await db.prepare(
    'INSERT INTO patients (id, full_name, status, created_at, updated_at, data_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?)'
  ).run(patientId, 'Demo ' + patientId, 'active', NOW, NOW,
    JSON.stringify({ fullName: 'Demo ' + patientId, encounters: [encounter] }));
  await db.prepare(
    'INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(visitId, patientId, TODAY, 'Laboratory', 'Waiting', NOW,
    JSON.stringify(encounter));
  for (const o of orders) {
    await db.prepare(
      'INSERT INTO orders (id, encounter_id, patient_id, type, item, status, ' +
      'result_status, specimen_id, ordered_at, entered_at, validated_at, data_json) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(o.id, visitId, patientId, o.type || 'Laboratory', o.item,
      o.status || 'Pending', o.resultStatus || 'Pending',
      o.specimenId || null, NOW, o.enteredAt || null,
      o.validatedAt || null, JSON.stringify(o));
  }
  return encounter;
}
const labOrder = (id, item, extra) => Object.assign({
  id, type: 'Laboratory', item, status: 'Pending',
  resultStatus: 'Pending', specimenId: null
}, extra || {});
const billLine = (orderId, item, amount, extra) => Object.assign({
  item, amount, unitPrice: amount, category: 'labTests',
  department: 'Laboratory', chargeKey: 'order:' + orderId
}, extra || {});

test.before(async () => {
  await db.ready;
  const staff = db.prepare(
    'INSERT INTO staff (id, name, role, pin_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  await staff.run('rec-1', 'Demo Receptionist', 'receptionist', 'x', 'active', NOW);
  await staff.run('sci-1', 'Demo Scientist', 'scientist', 'x', 'active', NOW);
  await staff.run('rad-1', 'Demo Radiographer', 'radiographer', 'x', 'active', NOW);
  await staff.run('sono-1', 'Demo Sonographer', 'sonographer', 'x', 'active', NOW);
  await staff.run('radiologist-1', 'Demo Radiologist', 'radiologist', 'x', 'active', NOW);
  const price = db.prepare(
    'INSERT INTO prices (category, key, data_json) VALUES (?, ?, ?)');
  await price.run('labTests', 'FBC', JSON.stringify({ price: 100, code: 'FBC', name: 'FBC' }));
  await price.run('labTests', 'LFT', JSON.stringify({ price: 80, code: 'LFT', name: 'LFT' }));
  await price.run('labTests', 'Malaria RDT', JSON.stringify({ price: 50, code: 'MRDT', name: 'Malaria RDT' }));
  await new Promise(resolve => { server = app.listen(0, resolve); });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

// ---------- point 3: department classification ----------
test('imaging sorts into Radiography / Sonography, ambiguous flagged', () => {
  assert.equal(departments.imagingDepartment('Chest PA', { modality: 'XR' }), 'Radiography');
  assert.equal(departments.imagingDepartment('CT Head', { modality: 'CT' }), 'Radiography');
  assert.equal(departments.imagingDepartment('MRI Brain', {}), 'Radiography');
  assert.equal(departments.imagingDepartment('Mammogram', {}), 'Radiography');
  assert.equal(departments.imagingDepartment('Pelvic Ultrasound', {}), 'Sonography');
  assert.equal(departments.imagingDepartment('Obstetric Scan', { modality: 'US' }), 'Sonography');
  assert.equal(departments.imagingDepartment('Special Procedure', {}), null);
  assert.equal(departments.priceDepartment('imaging', 'Special Procedure', {}), null);
  assert.equal(departments.lineDepartment(
    { item: 'Chest X-Ray', category: 'imaging' }, {}, null), 'Radiography');
  assert.equal(departments.lineDepartment(
    { item: 'Abdominal Ultrasound', category: 'imaging' }, {}, null), 'Sonography');
  assert.equal(departments.lineDepartment(
    { item: 'FBC', category: 'Haematology' }, {}, null), 'Haematology');
});

test('existing imaging prices backfill sorted or needs-sorting', async () => {
  const price = db.prepare(
    'INSERT INTO prices (category, key, data_json) VALUES (?, ?, ?)');
  await price.run('imaging', 'Chest X-Ray', JSON.stringify({ price: 120, code: 'XR-CXR', name: 'Chest X-Ray' }));
  await price.run('imaging', 'Pelvic Ultrasound', JSON.stringify({ price: 150, code: 'US-PEL', name: 'Pelvic Ultrasound' }));
  await price.run('imaging', 'Mystery Exam', JSON.stringify({ price: 90, code: 'ZZ-1', name: 'Mystery Exam' }));
  const out = await seedCatalogue.backfillImagingDepartments();
  assert.equal(out.sorted, 2);
  assert.equal(out.needsSorting, 1);
  const res = await request('GET', '/api/prices', { role: 'scientist' });
  assert.equal(res.body.imaging['Chest X-Ray'].department, 'Radiography');
  assert.equal(res.body.imaging['Pelvic Ultrasound'].department, 'Sonography');
  assert.equal(res.body.imaging['Mystery Exam'].department, null);
  assert.equal(res.body.imaging['Mystery Exam'].needsSorting, true);
  // Admin/receptionist sorts the ambiguous row; scientist cannot edit.
  const denied = await request('PUT', '/api/prices/imaging/Mystery%20Exam',
    { role: 'scientist', body: { price: 90, department: 'Sonography' } });
  assert.equal(denied.status, 403);
  const sorted = await request('PUT', '/api/prices/imaging/Mystery%20Exam',
    { role: 'receptionist', body: { price: 90, code: 'ZZ-1', name: 'Mystery Exam', department: 'Sonography' } });
  assert.equal(sorted.status, 200);
  assert.equal(sorted.body.department, 'Sonography');
  assert.equal(sorted.body.needsSorting, false);
});

// ---------- point 1: flexible editing ----------
test('receptionist removes a requested test before specimen collection', async () => {
  await seedVisit({
    patientId: 'PAT-1', visitId: 'VIS-1',
    orders: [labOrder('ORD-1', 'FBC'), labOrder('ORD-2', 'LFT')],
    billing: [billLine('ORD-1', 'FBC', 100), billLine('ORD-2', 'LFT', 80)],
    amountPaid: 0
  });
  const res = await request('POST', '/api/encounters/VIS-1/orders/ORD-2/change',
    { role: 'receptionist', id: 'rec-1', body: { action: 'remove' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.stage, 'requested');
  assert.equal(res.body.money.total, 100);
  assert.equal(res.body.money.balance, 100);
  const row = await db.prepare('SELECT status FROM orders WHERE id = ?').get('ORD-2');
  assert.equal(row.status, 'Cancelled'); // kept, never hard-deleted
  const patient = JSON.parse((await db.prepare(
    'SELECT data_json FROM patients WHERE id = ?').get('PAT-1')).data_json);
  const enc = patient.encounters[0];
  assert.equal(enc.billing.find(l => l.chargeKey === 'order:ORD-2').voided, true);
  const notes = await db.prepare(
    "SELECT * FROM notifications WHERE staff_name = 'Demo Scientist'").all();
  assert.ok(notes.some(n => /removed/i.test(n.title)), 'scientist notified');
});

test('after specimen collected: confirm + reason required, then replace works', async () => {
  await seedVisit({
    patientId: 'PAT-2', visitId: 'VIS-2',
    orders: [labOrder('ORD-3', 'FBC', {
      status: 'Specimen Received', specimenId: 'SPEC-3' })],
    billing: [billLine('ORD-3', 'FBC', 100)],
    amountPaid: 100
  });
  const noConfirm = await request('POST', '/api/encounters/VIS-2/orders/ORD-3/change',
    { role: 'receptionist', id: 'rec-1',
      body: { action: 'replace', newItem: 'Malaria RDT' } });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.needsConfirmation, true);
  const res = await request('POST', '/api/encounters/VIS-2/orders/ORD-3/change',
    { role: 'receptionist', id: 'rec-1',
      body: { action: 'replace', newItem: 'Malaria RDT',
        confirm: true, reason: 'Doctor changed request' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.stage, 'in-progress');
  assert.ok(res.body.newOrder.id !== 'ORD-3', 'new order, old ID stays reserved');
  assert.equal(res.body.money.total, 50);
  assert.equal(res.body.money.overpayment, 50); // paid 100, now billed 50
  const old = await db.prepare('SELECT status, specimen_id FROM orders WHERE id = ?').get('ORD-3');
  assert.equal(old.status, 'Cancelled');
  assert.equal(old.specimen_id, 'SPEC-3'); // specimen history kept
});

test('result typed but unvalidated can still be removed with reason', async () => {
  await seedVisit({
    patientId: 'PAT-3', visitId: 'VIS-3',
    orders: [labOrder('ORD-4', 'LFT', {
      status: 'Awaiting Validation', resultStatus: 'Awaiting Validation',
      specimenId: 'SPEC-4', enteredAt: NOW,
      results: { ALT: { value: '40' } } })],
    billing: [billLine('ORD-4', 'LFT', 80)],
    amountPaid: 0
  });
  const res = await request('POST', '/api/encounters/VIS-3/orders/ORD-4/change',
    { role: 'receptionist', id: 'rec-1',
      body: { action: 'remove', confirm: true, reason: 'Wrong patient request' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.money.total, 0);
});

test('validated test cannot be changed or deleted (server blocks)', async () => {
  await seedVisit({
    patientId: 'PAT-4', visitId: 'VIS-4',
    orders: [labOrder('ORD-5', 'FBC', {
      status: 'Completed', resultStatus: 'Validated',
      specimenId: 'SPEC-5', validatedAt: NOW })],
    billing: [billLine('ORD-5', 'FBC', 100)],
    amountPaid: 100
  });
  for (const action of ['remove', 'replace']) {
    const res = await request('POST', '/api/encounters/VIS-4/orders/ORD-5/change',
      { role: 'receptionist', id: 'rec-1',
        body: { action, newItem: 'LFT', confirm: true, reason: 'try anyway' } });
    assert.equal(res.status, 409, action);
    assert.match(res.body.message, /validated/i);
  }
  const row = await db.prepare('SELECT status FROM orders WHERE id = ?').get('ORD-5');
  assert.equal(row.status, 'Completed');
  // Scientist cannot use the receptionist edit endpoint at all.
  const denied = await request('POST', '/api/encounters/VIS-4/orders/ORD-5/change',
    { role: 'scientist', id: 'sci-1', body: { action: 'remove' } });
  assert.equal(denied.status, 403);
});

test('receptionist can add a test to an existing visit', async () => {
  const res = await request('POST', '/api/encounters/VIS-1/orders',
    { role: 'receptionist', id: 'rec-1', body: { item: 'Malaria RDT' } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.money.total, 150); // FBC 100 + RDT 50
});

// ---------- point 2: income every department ----------
test('income byDepartment includes every department and reconciles', async () => {
  await seedVisit({
    patientId: 'PAT-5', visitId: 'VIS-5',
    orders: [],
    billing: [
      { item: 'FBC', amount: 100, category: 'labTests', chargeKey: 'order:X1' },
      { item: 'Chest X-Ray', amount: 120, category: 'imaging', chargeKey: 'order:X2' },
      { item: 'Pelvic Ultrasound', amount: 150, category: 'imaging', chargeKey: 'order:X3' },
      { item: 'Paracetamol', amount: 30, category: 'pharmacy', chargeKey: 'dispense:X4' },
      { item: 'Blood Film', amount: 60, category: 'Haematology', chargeKey: 'order:X5' }
    ],
    amountPaid: 460
  });
  await db.prepare(
    'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, received_at, created_at, data_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('PAY-5', 'PAT-5', 'VIS-5', 460, 'Cash', 'successful', NOW, NOW, '{}');
  const data = await commission.computeIncome({ from: TODAY, to: TODAY });
  const byDept = Object.fromEntries(data.byDepartment.map(d => [d.department, d]));
  for (const dept of ['Laboratory', 'Radiography', 'Sonography', 'Pharmacy', 'Haematology']) {
    assert.ok(byDept[dept], dept + ' present: ' + JSON.stringify(data.byDepartment));
  }
  assert.ok(!byDept.Other, 'no catch-all Other');
  const sumBilled = data.byDepartment.reduce((s, d) => s + d.billed, 0);
  const sumNet = data.byDepartment.reduce((s, d) => s + d.net, 0);
  assert.equal(Math.round(sumBilled * 100) / 100, data.grandBilled);
  assert.equal(Math.round(sumNet * 100) / 100, data.grandCollected);
  // Receptionist view: departments yes, commission no.
  const view = await request('GET',
    '/api/income/summary?from=' + TODAY + '&to=' + TODAY,
    { role: 'receptionist', id: 'rec-1' });
  assert.equal(view.status, 200);
  assert.ok(Array.isArray(view.body.byDepartment) && view.body.byDepartment.length >= 5);
  assert.equal(view.body.commission, null);
  assert.equal(view.body.totals.lab.commissionAccrued, undefined);
});

// ---------- point 5: report notifications ----------
test('radiologist sign notifies receptionist and radiographer', async () => {
  await seedVisit({ patientId: 'PAT-6', visitId: 'VIS-6', orders: [], billing: [], amountPaid: 0 });
  await db.prepare(
    'INSERT INTO imaging_studies (id, patient_id, visit_id, modality, study_description, ' +
    'status, performed_by_id, performed_by_name, submitted_by_id, created_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('STU-6', 'PAT-6', 'VIS-6', 'XR', 'Chest PA', 'With Radiologist',
    'rad-1', 'Demo Radiographer', 'rad-1', NOW, NOW);
  const res = await request('POST', '/api/imaging/studies/STU-6/reports',
    { role: 'radiologist', id: 'radiologist-1',
      body: { release: true, clinicalHistory: 'Cough', technique: 'PA erect',
        findings: 'Clear lungs (demo)', impression: 'Normal (demo)' } });
  assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
  const notes = await db.prepare(
    'SELECT staff_name, title, link FROM notifications').all();
  const rec = notes.filter(n => n.staff_name === 'Demo Receptionist' &&
    /signed and ready/i.test(n.title));
  const rad = notes.filter(n => n.staff_name === 'Demo Radiographer' &&
    /report submitted/i.test(n.title));
  assert.ok(rec.length >= 1, 'receptionist notified: ' + JSON.stringify(notes));
  assert.ok(rad.length >= 1, 'radiographer notified: ' + JSON.stringify(notes));
  assert.match(rad[0].link, /radiographer\.html\?study=STU-6/);
  assert.ok(!notes.some(n => n.staff_name === 'Test radiologist (Demo)' &&
    /signed|submitted/i.test(n.title)), 'actor not notified');
});

test('sonographer sign notifies receptionist and sonographer', async () => {
  await seedVisit({ patientId: 'PAT-7', visitId: 'VIS-7', orders: [], billing: [], amountPaid: 0 });
  await db.prepare(
    'INSERT INTO imaging_studies (id, patient_id, visit_id, modality, study_description, ' +
    'status, performed_by_id, performed_by_name, created_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('STU-7', 'PAT-7', 'VIS-7', 'US', 'Pelvic Ultrasound', 'Acquired',
    'sono-1', 'Demo Sonographer', NOW, NOW);
  const res = await request('POST', '/api/imaging/studies/STU-7/reports',
    { role: 'sonographer', id: 'sono-1',
      body: { release: true, clinicalHistory: 'Pain', technique: 'Transabdominal',
        findings: 'Normal (demo)', impression: 'Normal (demo)' } });
  assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
  const notes = await db.prepare(
    'SELECT staff_name, title, link FROM notifications').all();
  assert.ok(notes.some(n => n.staff_name === 'Demo Receptionist' &&
    /signed and ready/i.test(n.title)), 'receptionist notified');
  // Actor is the sonographer herself, so she is not pinged redundantly;
  // a different performer would be (covered by radiographer case).
  assert.ok(!notes.some(n => n.staff_name === 'Demo Sonographer' &&
    /report submitted/i.test(n.title)), 'actor sonographer not self-notified');
});

// ---------- point 4 backend: needs attention role scope ----------
test('radiographer needs-attention has no lab or money categories', async () => {
  const rad = await buildNeedsAttention({ id: 'rad-1', role: 'radiographer' });
  const keys = rad.categories.map(c => c.key);
  assert.ok(!keys.includes('specimen-waiting'), keys.join(','));
  assert.ok(!keys.includes('awaiting-validation'), keys.join(','));
  assert.ok(!keys.includes('unpaid-balance'), keys.join(','));
  const sci = await buildNeedsAttention({ id: 'sci-1', role: 'scientist' });
  assert.ok(sci.categories.map(c => c.key).includes('specimen-waiting'));
  assert.ok(!sci.categories.map(c => c.key).includes('imaging-report'));
});
