// v8.9.28 blocker/critical regression tests (fictional demo data only).
// A1 recollection, A2 delivered lock, A3 empty/unknown results,
// A4 patient-save forgery, A6 unsigned imaging, A8 critical pre-ack,
// A15 simulated notifications, B1 visit income, B2 deletion charge,
// B3 approval payload binding, C1 billing.view writes, C2 delegated
// admin payments/day-close, C3 receipts, H4 archived/sync prices,
// H6 staff enable, H7 registered-by.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8927-'));
process.env.DB_PATH = path.join(tempDir, 'v8927.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
delete process.env.DATABASE_URL;

const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = {
        id: req.get('x-test-user') || 'test-' + role,
        name: req.get('x-test-name') || 'Test ' + role,
        role,
        permissions: (req.get('x-test-perms') || '').split(',').filter(Boolean),
        effectiveRoles: (req.get('x-test-eff') || '').split(',').filter(Boolean),
        hasAdminPower: req.get('x-test-adminpower') === '1',
        is_owner: req.get('x-test-owner') === '1' ? 1 : 0,
        admin_permissions_json: req.get('x-test-adminticks') || '[]'
      };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => {
        if (roles.includes(req.user.role)) return next();
        const eff = req.user.effectiveRoles || [];
        if (String(req.user.role).startsWith('custom:') &&
            roles.some(r => eff.includes(r))) return next();
        return res.status(403).json({ error: 'Forbidden' });
      };
    },
    requireStepUp(req, res, next) {
      if (req.get('x-test-stepup') === '0') {
        return res.status(403).json({ error: 'step_up_required' });
      }
      next();
    }
  }
};

const app = express();
app.use(express.json());
app.use('/api', require.cache[authPath].exports.requireAuth);
app.use('/api', require('../middleware/delegated-admin').delegatedAdminGate);
app.use('/api/patients', require('../routes/patients'));
app.use('/api/encounters', require('../routes/encounters'));
app.use('/api/specimens', require('../routes/specimens'));
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/deletion-requests', require('../routes/deletion-requests'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api/refunds', require('../routes/refunds'));
app.use('/api/golive', require('../routes/golive'));
app.use('/api/staff', require('../routes/staff'));
app.use('/api/notifications', require('../routes/notifications'));
app.use('/api', require('../routes/commission'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server; let baseUrl; let seq = 0;
const nid = p => p + '-V27-' + (++seq);
async function request(method, route, opts = {}) {
  const headers = { 'content-type': 'application/json',
    'x-test-role': opts.role || 'admin',
    'x-test-user': opts.user || 'test-' + (opts.role || 'admin') };
  if (opts.name) headers['x-test-name'] = opts.name;
  if (opts.perms) headers['x-test-perms'] = opts.perms;
  if (opts.eff) headers['x-test-eff'] = opts.eff;
  if (opts.stepup != null) headers['x-test-stepup'] = String(opts.stepup);
  if (opts.owner !== false && (opts.role || 'admin') === 'admin') headers['x-test-owner'] = '1';
  if (opts.ticks) headers['x-test-adminticks'] = JSON.stringify(opts.ticks);
  if (opts.headers) Object.assign(headers, opts.headers);
  const res = await fetch(baseUrl + route, { method, headers,
    body: opts.body == null ? undefined : JSON.stringify(opts.body) });
  let body = null;
  try { body = await res.json(); } catch (e) {}
  return { status: res.status, body };
}

async function seedVisit({ billing = [], amountPaid = 0, orders = [] } = {}) {
  const patientId = nid('PAT'); const visitId = nid('VIS');
  const now = new Date().toISOString();
  const enc = { visitId, date: now.slice(0, 10), service: 'Laboratory',
    status: 'Waiting', createdAt: now, billing, amountPaid,
    paymentStatus: amountPaid > 0 ? 'paid' : 'unpaid', orders,
    registeredBy: 'Registrar One', registeredById: 'reg-1', registeredAt: now };
  const patient = { id: patientId, fullName: 'Demo Patient ' + patientId,
    encounters: [enc] };
  await db.prepare('INSERT INTO patients (id, full_name, created_at, updated_at, data_json) VALUES (?,?,?,?,?)')
    .run(patientId, patient.fullName, now, now, JSON.stringify(patient));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, service, status, created_at, data_json) VALUES (?,?,?,?,?,?)')
    .run(visitId, patientId, 'Laboratory', 'Waiting', now, JSON.stringify(enc));
  return { patientId, visitId, enc };
}
async function seedOrder(patientId, visitId, extra = {}) {
  const id = extra.id || nid('ORD');
  const now = new Date().toISOString();
  const data = Object.assign({ id, encounterId: visitId, patientId,
    type: 'Laboratory', item: 'FBC', status: 'Specimen Received',
    specimenId: extra.specimenId || null, results: {} }, extra.data || {});
  await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority,
      status, result_status, specimen_id, ordered_at, validated_at, validated_by, data_json, rejection_id)
    VALUES (?,?,?,?,?,'Routine',?,?,?,?,?,?,?,?)`)
    .run(id, visitId, patientId, extra.type || 'Laboratory', extra.item || 'FBC',
      extra.status || data.status, extra.resultStatus || data.resultStatus || null,
      extra.specimenId || null, now, extra.validatedAt || null,
      extra.validatedBy || null, JSON.stringify(data), extra.rejectionId || null);
  return id;
}
async function seedSpecimen(patientId, visitId, specimenId, tests = ['FBC']) {
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO specimens (specimen_id, patient_id, patient_name, visit_id,
      tests, container, specimen_type, priority, received_at, received_by, label_printed)
    VALUES (?,?,?,?,?,'EDTA','Blood','Routine',?,'Test scientist',0)`)
    .run(specimenId, patientId, 'Demo', visitId, JSON.stringify(tests), now);
  await db.prepare('INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note) VALUES (?,?,?,?,?,?)')
    .run(nid('SEV'), specimenId, 'received', now, 'Test scientist', 'received');
}

test.before(async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) { server.closeAllConnections(); server.close(); } });

test('A1+A3+A8: recollection awaiting collection, usable after collect, no double charge', async () => {
  await db.prepare("INSERT INTO prices (category, key, data_json) VALUES ('labTests','FBC',?) " +
    'ON CONFLICT(category,key) DO UPDATE SET data_json=excluded.data_json')
    .run(JSON.stringify({ price: 50 }));
  await db.prepare("INSERT INTO panels (id, name, code, data_json) VALUES ('panel-fbc','FBC','FBC',?) " +
    'ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json')
    .run(JSON.stringify({ id: 'panel-fbc', name: 'FBC', code: 'FBC',
      tests: [{ name: 'Haemoglobin' }, { name: 'WBC' }] }));
  const specimenId = nid('SPC');
  const orderId = nid('ORD');
  const { patientId, visitId } = await seedVisit({
    billing: [{ item: 'FBC', chargeKey: 'order:' + orderId, amount: 50 }],
    amountPaid: 50,
    orders: [{ id: orderId, type: 'Laboratory', item: 'FBC',
      status: 'Specimen Received', specimenId }]
  });
  await seedOrder(patientId, visitId, { id: orderId, specimenId });
  await seedSpecimen(patientId, visitId, specimenId);

  const rej = await request('POST', '/specimens/' + specimenId + '/events',
    { role: 'scientist', body: { status: 'rejected', note: 'Haemolysed' } });
  assert.equal(rej.status, 201, JSON.stringify(rej.body));
  const recolSpec = rej.body.rejection.recollectionSpecimenId;
  const recolOrder = rej.body.rejection.recollectionOrderId;
  assert.ok(recolSpec && recolOrder);
  const specRow = await db.prepare('SELECT received_at FROM specimens WHERE specimen_id=?').get(recolSpec);
  assert.equal(specRow.received_at, null, 'awaiting collection, not received');
  const orderRow = await db.prepare('SELECT status, rejection_id FROM orders WHERE id=?').get(recolOrder);
  assert.equal(orderRow.status, 'Awaiting Collection');
  assert.equal(orderRow.rejection_id, null, 'recollection not stamped rejected');

  // Results blocked before collection; original blocked as rejected.
  let r = await request('PUT', `/encounters/${visitId}/orders/${recolOrder}`,
    { role: 'scientist', user: 'sci-1', body: { resultStatus: 'Preliminary',
      results: { Haemoglobin: { value: '>30', flag: 'HH' } } } });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'specimen_awaiting_collection');
  r = await request('PUT', `/encounters/${visitId}/orders/${orderId}`,
    { role: 'scientist', user: 'sci-1', body: { resultStatus: 'Preliminary',
      results: { Haemoglobin: { value: '12' } } } });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'specimen_rejected');

  // A8: cannot pre-ack a future critical value.
  r = await request('POST', `/encounters/${visitId}/orders/${recolOrder}/critical-ack`,
    { role: 'scientist', user: 'sci-1', body: { param: 'Haemoglobin', value: '99' } });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'critical_value_not_current');

  // Collect the recollection specimen.
  r = await request('POST', '/specimens', { role: 'scientist', user: 'sci-1',
    body: [{ specimenId: recolSpec, patientId, visitId, tests: ['FBC'] }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const collected = await db.prepare('SELECT received_at FROM specimens WHERE specimen_id=?').get(recolSpec);
  assert.ok(collected.received_at, 'collection stamps receipt');

  // Enter censored critical, ack current value, submit, validate (other person).
  r = await request('PUT', `/encounters/${visitId}/orders/${recolOrder}`,
    { role: 'scientist', user: 'sci-1', body: { resultStatus: 'Preliminary',
      results: { Haemoglobin: { value: '>30', flag: 'HH' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await request('POST', `/encounters/${visitId}/orders/${recolOrder}/critical-ack`,
    { role: 'scientist', user: 'sci-1', body: { param: 'Haemoglobin', value: '31' } });
  assert.equal(r.status, 409, 'different value cannot be acked');
  r = await request('POST', `/encounters/${visitId}/orders/${recolOrder}/critical-ack`,
    { role: 'scientist', user: 'sci-1', body: { param: 'Haemoglobin', value: '>30' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await request('PUT', `/encounters/${visitId}/orders/${recolOrder}`,
    { role: 'scientist', user: 'sci-1', body: { resultStatus: 'Awaiting Validation',
      results: { Haemoglobin: { value: '>30', flag: 'HH' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await request('PUT', `/encounters/${visitId}/orders/${recolOrder}`,
    { role: 'scientist', user: 'sci-2', body: { resultStatus: 'Validated' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // No double charge after a patient re-save carrying both orders.
  const pat = await db.prepare('SELECT data_json FROM patients WHERE id=?').get(patientId);
  const patient = JSON.parse(pat.data_json);
  if (!patient.encounters[0].orders.some(o => o.id === recolOrder)) {
    patient.encounters[0].orders.push({ id: recolOrder, type: 'Laboratory',
      item: 'FBC', status: 'Validated', recollectionOf: { orderId } });
  }
  r = await request('POST', '/patients', { role: 'receptionist', body: patient });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const encRow = await db.prepare('SELECT data_json FROM encounters WHERE visit_id=?').get(visitId);
  const enc = JSON.parse(encRow.data_json);
  const live = (enc.billing || []).filter(l => !l.voided);
  assert.equal(live.length, 1, 'one charge line only: ' + JSON.stringify(enc.billing));
  assert.equal(live[0].amount, 50);
});

test('A3: empty and unknown-analyte results cannot submit/validate; neutral coded can', async () => {
  const specimenId = nid('SPC');
  const { patientId, visitId } = await seedVisit({ amountPaid: 50,
    billing: [{ item: 'FBC', amount: 50 }] });
  const orderId = await seedOrder(patientId, visitId, { specimenId });
  await seedSpecimen(patientId, visitId, specimenId);
  let r = await request('PUT', `/encounters/${visitId}/orders/${orderId}`,
    { role: 'scientist', user: 'sci-1', body: { resultStatus: 'Preliminary',
      results: { Haemoglobin: { value: '  ' } } } });
  assert.equal(r.status, 200, 'draft/preliminary may be partial');
  r = await request('PUT', `/encounters/${visitId}/orders/${orderId}`,
    { role: 'scientist', user: 'sci-1', body: { resultStatus: 'Awaiting Validation',
      results: { Haemoglobin: { value: '' }, WBC: { value: null } } } });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'empty_results');
  r = await request('PUT', `/encounters/${visitId}/orders/${orderId}`,
    { role: 'scientist', user: 'sci-1', body: { resultStatus: 'Awaiting Validation',
      results: { NotARealAnalyte: { value: '5' } } } });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'unknown_analyte');
  // Neutral coded value on an unknown panel is a real value.
  const order2 = await seedOrder(patientId, visitId,
    { specimenId, item: 'Pregnancy Test' });
  r = await request('PUT', `/encounters/${visitId}/orders/${order2}`,
    { role: 'scientist', user: 'sci-1', body: { resultStatus: 'Preliminary',
      results: { Result: { value: 'Positive', flag: '' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await request('PUT', `/encounters/${visitId}/orders/${order2}`,
    { role: 'scientist', user: 'sci-1', body: { resultStatus: 'Awaiting Validation',
      results: { Result: { value: 'Positive', flag: '' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('A2: delivered lab test cannot be removed/replaced', async () => {
  const { patientId, visitId } = await seedVisit({});
  const orderId = await seedOrder(patientId, visitId, {
    status: 'Delivered', resultStatus: 'Delivered',
    validatedAt: new Date().toISOString(),
    data: { status: 'Delivered', resultStatus: 'Delivered',
      deliveredAt: new Date().toISOString(), results: { Haemoglobin: { value: '12' } } }
  });
  for (const action of ['remove', 'replace']) {
    const r = await request('POST', `/encounters/${visitId}/orders/${orderId}/change`,
      { role: 'receptionist', body: { action, newItem: 'WBC', confirm: true, reason: 'test' } });
    assert.equal(r.status, 409, action + ' ' + JSON.stringify(r.body));
    assert.equal(r.body.error, 'delivered_test_locked');
  }
});

test('A4+H7: patient save cannot forge comment/delivered/registeredBy; registered-by survives', async () => {
  const orderId = nid('ORD');
  const { patientId, visitId } = await seedVisit({
    orders: [{ id: orderId, type: 'Laboratory', item: 'FBC', status: 'Pending' }]
  });
  await seedOrder(patientId, visitId, { id: orderId, status: 'Pending',
    data: { status: 'Pending', comment: 'Real comment', results: {} } });
  const patRow = await db.prepare('SELECT data_json FROM patients WHERE id=?').get(patientId);
  const patient = JSON.parse(patRow.data_json);
  patient.encounters[0].registeredBy = 'Forged Person';
  patient.encounters[0].orders[0].comment = 'Forged comment';
  patient.encounters[0].orders[0].deliveredAt = new Date().toISOString();
  patient.encounters[0].orders[0].status = 'Delivered';
  let r = await request('POST', '/patients',
    { role: 'receptionist', user: 'rec-9', name: 'Other Receptionist', body: patient });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let enc = JSON.parse((await db.prepare('SELECT data_json FROM encounters WHERE visit_id=?').get(visitId)).data_json);
  assert.equal(enc.registeredBy, 'Registrar One');
  const savedOrder = enc.orders.find(o => o.id === orderId);
  assert.equal(savedOrder.comment, 'Real comment');
  assert.ok(!savedOrder.deliveredAt, 'delivered not forged');
  assert.notEqual(savedOrder.status, 'Delivered');

  // New visit: registeredBy stamped by server and present in BOTH snapshots.
  const newPatient = { id: nid('PAT'), fullName: 'Demo New',
    encounters: [{ visitId: nid('VIS'), service: 'Laboratory', status: 'Waiting',
      registeredBy: 'Forged Again', orders: [] }] };
  r = await request('POST', '/patients',
    { role: 'receptionist', user: 'rec-1', name: 'Registrar One', body: newPatient });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const p2 = JSON.parse((await db.prepare('SELECT data_json FROM patients WHERE id=?').get(newPatient.id)).data_json);
  assert.equal(p2.encounters[0].registeredBy, 'Registrar One',
    'patient snapshot carries registeredBy (H7)');
  // Re-save by someone else (payment-style) keeps it.
  r = await request('POST', '/patients',
    { role: 'receptionist', user: 'rec-9', name: 'Other Receptionist', body: p2 });
  assert.equal(r.status, 200);
  const p3 = JSON.parse((await db.prepare('SELECT data_json FROM patients WHERE id=?').get(newPatient.id)).data_json);
  assert.equal(p3.encounters[0].registeredBy, 'Registrar One');
});

test('A6: unsigned imaging draft is not Reported/completed/deliverable; signed is', async () => {
  const { patientId, visitId } = await seedVisit({});
  const orderId = await seedOrder(patientId, visitId,
    { type: 'Sonography', item: 'US Abdomen', status: 'Pending' });
  const studyId = nid('STU'); const now = new Date().toISOString();
  await db.prepare(`INSERT INTO imaging_studies (id, patient_id, visit_id, order_id, modality,
      study_description, status, created_at, updated_at) VALUES (?,?,?,?,'US','US Abdomen','Acquired',?,?)`)
    .run(studyId, patientId, visitId, orderId, now, now);
  let r = await request('POST', `/imaging/studies/${studyId}/reports`,
    { role: 'sonographer', user: 'sono-1', body: { findings: 'Normal', impression: 'Normal',
      clinicalHistory: 'Pain', technique: 'US', release: false } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  let study = await db.prepare('SELECT status FROM imaging_studies WHERE id=?').get(studyId);
  assert.equal(study.status, 'Acquired', 'unsigned draft does not become Reported');
  const ord = await db.prepare('SELECT status FROM orders WHERE id=?').get(orderId);
  assert.notEqual(ord.status, 'Completed');
  r = await request('POST', `/imaging/studies/${studyId}/delivered`,
    { role: 'receptionist', body: { channel: 'print' } });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'report_not_signed');
  r = await request('PATCH', `/imaging/studies/${studyId}/status`,
    { role: 'admin', body: { status: 'Verified' } });
  assert.notEqual(r.status, 200, 'unsigned cannot verify: ' + JSON.stringify(r.body));
  // Sign/release, then delivered works.
  r = await request('POST', `/imaging/studies/${studyId}/reports`,
    { role: 'sonographer', user: 'sono-1', body: { findings: 'Normal', impression: 'Normal',
      clinicalHistory: 'Pain', technique: 'US', release: true } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  study = await db.prepare('SELECT status FROM imaging_studies WHERE id=?').get(studyId);
  assert.equal(study.status, 'Released');
  r = await request('POST', `/imaging/studies/${studyId}/delivered`,
    { role: 'receptionist', body: { channel: 'print' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('A15: simulated notifications endpoint refuses 501', async () => {
  const r = await request('POST', '/notifications/results-ready',
    { role: 'receptionist', body: { patientId: 'PAT-X', recipient: '0240000000' } });
  assert.equal(r.status, 501);
  assert.equal(r.body.error, 'notifications_not_configured');
});

test('B1: Visit Income paid uses successful net of refunds, reversal counted once', async () => {
  const orderId = nid('ORD');
  const { patientId, visitId } = await seedVisit({
    billing: [{ item: 'FBC', chargeKey: 'order:' + orderId, amount: 100 }],
    amountPaid: 70 });
  const now = new Date().toISOString();
  // 100 collected, 30 reversed (refunded_amount includes the reversal).
  await db.prepare(`INSERT INTO billing_payments (id, patient_id, visit_id, amount, method,
      status, received_at, created_at, data_json, refunded_amount, reversed_amount)
    VALUES (?,?,?,100,'Cash','successful',?,?, '{}',30,30)`)
    .run(nid('PAY'), patientId, visitId, now, now);
  await db.prepare(`INSERT INTO billing_payments (id, patient_id, visit_id, amount, method,
      status, received_at, created_at, data_json) VALUES (?,?,?,500,'Cash','pending',?,?, '{}')`)
    .run(nid('PAY'), patientId, visitId, now, now);
  const today = now.slice(0, 10);
  const r = await request('GET', `/income/visits?from=${today}&to=${today}`,
    { role: 'receptionist' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = r.body.rows.find(x => x.visitId === visitId);
  assert.ok(row, 'visit row present');
  assert.equal(row.amountPaid, 70);
  assert.equal(row.refunded, 30);
  assert.equal(row.balance, 30);
  assert.equal(row.registeredBy, 'Registrar One');
});

test('B2: deleting an order voids its charge and flags refund due', async () => {
  const orderId = nid('ORD');
  const { patientId, visitId } = await seedVisit({
    billing: [{ item: 'FBC', chargeKey: 'order:' + orderId, amount: 80 }],
    amountPaid: 80,
    orders: [{ id: orderId, type: 'Laboratory', item: 'FBC', status: 'Pending' }] });
  await seedOrder(patientId, visitId, { id: orderId, status: 'Pending' });
  const reqId = nid('DRQ');
  await db.prepare(`INSERT INTO deletion_requests (id, entity_type, entity_id, patient_id,
      patient_name, visit_id, department, request_type, reason, payload_json,
      requested_by_id, requested_by_name, requested_by_role, status, created_at)
    VALUES (?,'order',?,?, 'Demo',?,'Laboratory','Delete order','Wrong test','{}',
      'rec-1','Registrar One','receptionist','pending',?)`)
    .run(reqId, orderId, patientId, visitId, new Date().toISOString());
  const r = await request('POST', `/deletion-requests/${reqId}/approve`,
    { role: 'admin', user: 'admin-1', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const enc = JSON.parse((await db.prepare('SELECT data_json FROM encounters WHERE visit_id=?').get(visitId)).data_json);
  const line = enc.billing.find(l => l.chargeKey === 'order:' + orderId);
  assert.equal(line.voided, true, 'charge voided');
  assert.equal(enc.totalAmount, 0);
  assert.equal(enc.overpayment, 80, 'refund due flagged');
  const pat = JSON.parse((await db.prepare('SELECT data_json FROM patients WHERE id=?').get(patientId)).data_json);
  assert.equal(pat.encounters[0].billing[0].voided, true, 'patient snapshot too');
});

test('B3: approval bound to kind+target+payload, CAS single use', async () => {
  const now = new Date().toISOString();
  // Owner + delegated admin + approver admin.
  for (const [id, owner] of [['own-1', 1], ['del-1', 0], ['app-1', 0]]) {
    await db.prepare(`INSERT INTO staff (id, name, role, pin_hash, status, created_at, is_owner,
        admin_permissions_json) VALUES (?,?,'admin','x','active',?,?,?)
      ON CONFLICT(id) DO UPDATE SET is_owner=excluded.is_owner,
        admin_permissions_json=excluded.admin_permissions_json`)
      .run(id, 'Admin ' + id, now, owner, JSON.stringify(['approvals']));
  }
  const sf = require('../utils/security-features');
  const mkReq = body => ({ user: { id: 'del-1', name: 'Admin del-1', role: 'admin' },
    method: 'PUT', path: '/prices/labTests/FBC', originalUrl: '/api/prices/labTests/FBC',
    params: { category: 'labTests', key: 'FBC' }, body, query: {}, headers: {} });
  const mkRes = () => ({ statusCode: null, payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; } });
  const opts = { kind: 'price_change', title: 'Price change: FBC to GHS 60.00' };
  let res = mkRes();
  let ok = await sf.requireSensitiveApproval(mkReq({ price: 60 }), res, opts);
  assert.equal(ok, false); assert.equal(res.statusCode, 202);
  const approvalId = res.payload.approvalId;
  await db.prepare("UPDATE sensitive_approvals SET status='approved', approved_by='app-1' WHERE id=?")
    .run(approvalId);
  // Different payload with same approval id: refused (new request).
  res = mkRes();
  const badReq = mkReq({ price: 9999 });
  badReq.headers = { 'x-approval-id': approvalId };
  ok = await sf.requireSensitiveApproval(badReq, res, opts);
  assert.equal(ok, false, 'payload mismatch must not execute');
  // Exact payload: executes once.
  res = mkRes();
  const goodReq = mkReq({ price: 60 });
  goodReq.headers = { 'x-approval-id': approvalId };
  ok = await sf.requireSensitiveApproval(goodReq, res, opts);
  assert.equal(ok, true);
  // Replay: cannot execute again.
  res = mkRes();
  ok = await sf.requireSensitiveApproval(goodReq, res, opts);
  assert.equal(ok, false, 'approval is single-use');
});

test('C1: custom billing.view cannot write payments/receipts/refunds/day-close', async () => {
  const custom = { role: 'custom:viewer', user: 'cust-1',
    perms: 'billing.view', eff: 'billing' };
  let r = await request('POST', '/billing/payments', { ...custom, body: {} });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  r = await request('POST', '/receipts', { ...custom,
    body: { patientId: 'PAT-X', visitId: 'VIS-X', amountPaid: 1 } });
  assert.equal(r.status, 403);
  r = await request('POST', '/refunds', { ...custom, body: {} });
  assert.equal(r.status, 403);
  r = await request('POST', '/golive/day-close', { ...custom, body: {} });
  assert.equal(r.status, 403);
  // Mapping itself: billing.view no longer yields receptionist.
  const cr = require('../utils/custom-roles');
  assert.deepEqual(cr.effectiveRolesFor(['billing.view'], {}), ['billing']);
});

test('C2: delegated admin with no ticks cannot take payments or close day', async () => {
  const delegated = { role: 'admin', user: 'del-1', ticks: [], owner: false };
  let r = await request('POST', '/billing/payments', { ...delegated, body: {} });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'admin_permission_required');
  r = await request('POST', '/golive/day-close', { ...delegated, body: {} });
  assert.equal(r.status, 403); assert.equal(r.body.permission, 'income');
  r = await request('POST', '/receipts', { ...delegated,
    body: { patientId: 'PAT-X', visitId: 'VIS-X', amountPaid: 1 } });
  assert.equal(r.status, 403);
  // With the income tick the gate passes (handler may then 400).
  r = await request('POST', '/billing/payments',
    { role: 'admin', user: 'del-1', ticks: ['income'], owner: false, body: {} });
  assert.notEqual(r.body && r.body.error, 'admin_permission_required');
});

test('C3: receipts cumulative cap, real visit, server balance/name', async () => {
  const orderId = nid('ORD');
  const { patientId, visitId } = await seedVisit({
    billing: [{ item: 'FBC', chargeKey: 'order:' + orderId, amount: 100 }],
    amountPaid: 60 });
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO billing_payments (id, patient_id, visit_id, amount, method,
      status, received_at, created_at, data_json, refunded_amount)
    VALUES (?,?,?,80,'Cash','successful',?,?, '{}',20)`)
    .run(nid('PAY'), patientId, visitId, now, now);
  // Forged visit.
  let r = await request('POST', '/receipts', { role: 'receptionist',
    body: { patientId, visitId: 'VIS-FAKE', amountPaid: 10 } });
  assert.equal(r.status, 404);
  // First receipt 60 (net collected) with forged name/balance.
  r = await request('POST', '/receipts', { role: 'receptionist',
    body: { patientId, visitId, amountPaid: 60, patientName: 'Forged Name',
      balanceRemaining: 0, paymentMethod: 'ForgedMethod' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const stored = await db.prepare('SELECT * FROM receipts WHERE visit_id=?').get(visitId);
  assert.notEqual(stored.patient_name, 'Forged Name');
  assert.equal(stored.balance_remaining, 40, 'server balance 100-60');
  assert.equal(stored.payment_method, 'Cash');
  // Duplicate receipt for same money: cumulative cap refuses.
  r = await request('POST', '/receipts', { role: 'receptionist',
    body: { patientId, visitId, amountPaid: 60 } });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'receipt_exceeds_recorded_payments');
});

test('H4: archived price not billable; price sync needs step-up/approval path', async () => {
  await db.prepare("INSERT INTO prices (category, key, data_json) VALUES ('labTests','OldTest',?) " +
    'ON CONFLICT(category,key) DO UPDATE SET data_json=excluded.data_json')
    .run(JSON.stringify({ price: 75, archived: true }));
  const { getConfiguredPrice } = require('../utils/pricing');
  assert.equal(await getConfiguredPrice('labTests', 'OldTest'), null);
  // Sync insert without step-up: refused, nothing inserted.
  let r = await request('POST', '/prices/sync', { role: 'receptionist', stepup: 0,
    body: { labTests: { SyncNewTest: { price: 10 } } } });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  let row = await db.prepare("SELECT key FROM prices WHERE category='labTests' AND key='SyncNewTest'").get();
  assert.equal(row, undefined);
  // With step-up (sole/no eligible approver path in this fixture may
  // still 202 if admins exist — accept either gated outcome, but the
  // insert must not silently happen without approval when 202).
  r = await request('POST', '/prices/sync', { role: 'admin', user: 'own-1', owner: true,
    body: { labTests: { SyncNewTest: { price: 10 } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  row = await db.prepare("SELECT key FROM prices WHERE category='labTests' AND key='SyncNewTest'").get();
  assert.ok(row, 'owner with step-up can sync');
  // Sync cannot resurrect an archived price.
  r = await request('POST', '/prices/sync', { role: 'admin', user: 'own-1', owner: true,
    body: { labTests: { OldTest: { price: 75 } } } });
  assert.equal(r.status, 200);
  assert.equal(await getConfiguredPrice('labTests', 'OldTest'), null);
});

test('H6: staff enable 404 + admin enable needs step-up/approval', async () => {
  let r = await request('POST', '/staff/no-such-id/enable', { role: 'admin', user: 'own-1' });
  assert.equal(r.status, 404);
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO staff (id, name, role, pin_hash, status, created_at)
    VALUES ('disabled-admin','Disabled Admin','admin','x','disabled',?)
    ON CONFLICT(id) DO UPDATE SET status='disabled'`).run(now);
  r = await request('POST', '/staff/disabled-admin/enable',
    { role: 'admin', user: 'del-1', stepup: 0 });
  assert.equal(r.status, 403, 'step-up required: ' + JSON.stringify(r.body));
  let row = await db.prepare("SELECT status FROM staff WHERE id='disabled-admin'").get();
  assert.equal(row.status, 'disabled');
  // Owner with step-up proceeds (owner rule), audited.
  r = await request('POST', '/staff/disabled-admin/enable',
    { role: 'admin', user: 'own-1', owner: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  row = await db.prepare("SELECT status FROM staff WHERE id='disabled-admin'").get();
  assert.equal(row.status, 'active');
});
