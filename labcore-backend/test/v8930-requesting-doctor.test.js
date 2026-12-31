// v8.9.30 — add/change/clear the requesting doctor on an already-saved
// lab / X-ray / sonography visit. Fictional demo data only, fresh DB.
//
// Commission rule under test: utils/commission.js recomputes accrual
// from money actually collected against the encounter's CURRENT
// referringDoctorId/Name, so moving the doctor moves the visit's
// accrued commission (never duplicates it) and clearing removes it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8930-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8930.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  // Real requireRole (custom-role effective-role logic included);
  // only authentication itself is stubbed.
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = {
        id: req.get('x-test-user') || 'test-' + role,
        name: 'Test ' + role + ' (Demo)', role,
        effectiveRoles: (req.get('x-test-effective') || '')
          .split(',').filter(Boolean)
      };
      next();
    }
  })
};
const app = express();
app.use(express.json());
app.use('/api/encounters', require('../routes/encounters'));
app.use('/api', require('../routes/commission'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500)
    .json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
const today = new Date().toISOString().slice(0, 10);
const now = new Date().toISOString();
async function request(method, route, { role = 'admin', user, effective, body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: {
      'content-type': 'application/json', 'x-test-role': role,
      ...(user ? { 'x-test-user': user } : {}),
      ...(effective ? { 'x-test-effective': effective } : {})
    },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, text };
}
const patchDoctor = (visitId, body, opts) =>
  request('PATCH', '/encounters/' + visitId + '/requesting-doctor',
    Object.assign({ body }, opts));

async function seedVisit({ patientId, visitId, service, order, line }) {
  const enc = {
    visitId, patientId, date: today, service, department: service,
    status: 'Completed', createdAt: now, amountPaid: line.amount,
    paymentStatus: 'paid', orders: [order], billing: [line]
  };
  await db.prepare(
    'INSERT INTO patients (id, full_name, sex, mobile, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?,?)'
  ).run(patientId, 'Demo Patient ' + visitId, 'Female', '0244000000',
    'active', now, now, JSON.stringify({
      id: patientId, fullName: 'Demo Patient ' + visitId, encounters: [enc]
    }));
  await db.prepare(
    'INSERT INTO encounters (visit_id, patient_id, date, service, department, consultant, status, created_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(visitId, patientId, today, service, service, null, 'Completed',
    now, JSON.stringify(enc));
  await db.prepare(
    'INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, specimen_id, ordered_at, entered_at, entered_by, validated_at, validated_by, data_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(order.id, visitId, patientId, order.type, order.item, 'Routine',
    order.status, order.resultStatus, order.specimenId || null, now,
    order.enteredAt || null, order.enteredBy || null,
    order.validatedAt || null, order.validatedBy || null,
    JSON.stringify(order));
  await db.prepare(
    'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, reference, received_at, received_by, created_at, data_json, accounting_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run('pay-' + visitId, patientId, visitId, line.amount, 'Cash',
    'successful', 'pay-' + visitId, now, 'Test receptionist (Demo)', now,
    '{}', today);
  return enc;
}

async function snapshots(visitId, patientId) {
  const encRow = await db.prepare(
    'SELECT consultant, data_json FROM encounters WHERE visit_id = ?'
  ).get(visitId);
  const patRow = await db.prepare(
    'SELECT data_json FROM patients WHERE id = ?').get(patientId);
  const patient = JSON.parse(patRow.data_json);
  return {
    consultant: encRow.consultant,
    encounter: JSON.parse(encRow.data_json),
    patientEncounter: patient.encounters.find(e => e.visitId === visitId)
  };
}
async function commissionDoctors() {
  const r = await request('GET',
    '/commission/summary?from=' + today + '&to=' + today);
  assert.equal(r.status, 200, r.text.slice(0, 300));
  return new Map(r.body.doctors.map(d => [d.id, d]));
}

const LAB_ORDER = {
  id: 'ORD-V8930-LAB', type: 'Laboratory', item: 'Full Blood Count (FBC)',
  status: 'Completed', resultStatus: 'Validated', specimenId: 'SPC-V8930',
  enteredAt: now, enteredBy: 'Test scientist (Demo)',
  validatedAt: now, validatedBy: 'Test scientist (Demo)',
  results: { Haemoglobin: { value: '13.5', unit: 'g/dL' } },
  panelComment: 'Demo comment'
};

test.before(async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';

  for (const [id, name, role] of [
    ['test-receptionist', 'Test receptionist (Demo)', 'receptionist'],
    ['recep-2', 'Second Receptionist (Demo)', 'receptionist'],
    ['admin-1', 'Admin One (Demo)', 'admin']
  ]) {
    await db.prepare(
      'INSERT INTO staff (id, name, role, pin_hash, status, created_at) VALUES (?,?,?,?,?,?)'
    ).run(id, name, role, 'x', 'active', now);
  }
  for (const [id, name, phone, active] of [
    ['rd-a', 'Dr. A (Demo)', '0244000001', 1],
    ['rd-b', 'Dr. B (Demo)', '0244000002', 1],
    ['rd-gone', 'Dr. Gone (Demo)', '0244000003', 0]
  ]) {
    await db.prepare(
      'INSERT INTO referring_doctors (id, name, phone, location, active, source, created_at, updated_at, created_by) VALUES (?,?,?,?,?,?,?,?,?)'
    ).run(id, name, phone, 'Demo Clinic', active, 'test', now, now, 'test');
  }
  for (const [service, rate] of [['lab', 10], ['rad', 15], ['sono', 20]]) {
    await db.prepare(
      'INSERT INTO commission_rates (service, rate, updated_at, updated_by) VALUES (?,?,?,?)'
    ).run(service, rate, now, 'test');
  }

  await seedVisit({
    patientId: 'PAT-V8930-LAB', visitId: 'VIS-V8930-LAB',
    service: 'Laboratory', order: LAB_ORDER,
    line: { item: 'Full Blood Count (FBC)', amount: 100,
      category: 'labTests', department: 'Laboratory',
      chargeKey: 'order:ORD-V8930-LAB' }
  });
  await seedVisit({
    patientId: 'PAT-V8930-XRAY', visitId: 'VIS-V8930-XRAY',
    service: 'Radiography',
    order: { id: 'ORD-V8930-XRAY', type: 'Radiology', item: 'X-Ray Chest PA',
      status: 'Completed', resultStatus: 'Validated', results: {} },
    line: { item: 'X-Ray Chest PA', amount: 100, category: 'radiography',
      department: 'Radiography', chargeKey: 'order:ORD-V8930-XRAY' }
  });
  await seedVisit({
    patientId: 'PAT-V8930-SONO', visitId: 'VIS-V8930-SONO',
    service: 'Sonography',
    order: { id: 'ORD-V8930-SONO', type: 'Sonography',
      item: 'Pelvic Ultrasound', status: 'Completed',
      resultStatus: 'Validated', results: {} },
    line: { item: 'Pelvic Ultrasound', amount: 100, category: 'sonography',
      department: 'Sonography', chargeKey: 'order:ORD-V8930-SONO' }
  });
});
test.after(() => server && server.close());

test('UI: requests row/modal + imaging display/edit entry', () => {
  const root = path.join(__dirname, '..', '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const requests = read('requests.html');
  assert.ok(requests.includes('Requesting doctor: '));
  assert.ok(requests.includes('Not set'));
  assert.ok(requests.includes('data-edit-doctor'));
  assert.ok(requests.includes("'/referring-doctors'"));
  assert.ok(requests.includes("'/requesting-doctor'"));
  assert.ok(requests.includes('id="doctorError"'));
  assert.ok(requests.includes('Add a new doctor'));
  assert.ok(requests.includes('Clear (walk-in / not set)'));
  assert.ok(requests.includes('No commission is duplicated'));
  for (const page of ['radiographer.html', 'sonographer.html',
    'radiologist-console.html']) {
    const html = read(page);
    assert.ok(html.includes('Requesting doctor'), page);
    assert.ok(html.includes('requests.html?q='), page + ' edit entry');
  }
});

test('add doctor to saved lab visit: all snapshots, audit, notify, validated result untouched', async () => {
  const orderBefore = await db.prepare(
    'SELECT data_json, status, result_status, validated_at, validated_by FROM orders WHERE id = ?'
  ).get(LAB_ORDER.id);

  const r = await patchDoctor('VIS-V8930-LAB',
    { doctorId: 'rd-a', reason: 'Missed at registration (demo)' },
    { role: 'receptionist' });
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.equal(r.body.changed, true);
  assert.equal(r.body.action, 'added');
  assert.equal(r.body.requestingDoctor.name, 'Dr. A (Demo)');
  assert.match(r.body.commissionRule, /not duplicated|No commission is duplicated/);

  const snap = await snapshots('VIS-V8930-LAB', 'PAT-V8930-LAB');
  assert.equal(snap.consultant, 'Dr. A (Demo)');
  for (const copy of [snap.encounter, snap.patientEncounter]) {
    assert.equal(copy.referringDoctorId, 'rd-a');
    assert.equal(copy.referringDoctorName, 'Dr. A (Demo) · 0244000001');
    assert.equal(copy.consultant, 'Dr. A (Demo)');
    assert.equal(copy.requestingDoctor, 'Dr. A (Demo)');
    assert.equal(copy.requestingDoctorHistory.length, 1);
    assert.equal(copy.requestingDoctorHistory[0].from.doctorName, null);
    assert.equal(copy.requestingDoctorHistory[0].to.doctorId, 'rd-a');
    assert.equal(copy.requestingDoctorUpdatedBy, 'Test receptionist (Demo)');
  }

  const got = await request('GET', '/encounters/VIS-V8930-LAB',
    { role: 'scientist' });
  assert.equal(got.body.requestingDoctor, 'Dr. A (Demo)');
  assert.equal(got.body.referringDoctorId, 'rd-a');
  const list = await request('GET',
    '/encounters?type=Laboratory', { role: 'scientist' });
  const row = list.body.find(o => o.id === LAB_ORDER.id);
  assert.equal(row.requestingDoctor, 'Dr. A (Demo)');
  assert.equal(row.referringDoctorId, 'rd-a');

  const audit = await db.prepare(
    "SELECT * FROM audit_log WHERE event = 'encounter.requesting_doctor_added' AND visit_id = ?"
  ).get('VIS-V8930-LAB');
  assert.ok(audit, 'audit row');
  assert.equal(audit.by_name, 'Test receptionist (Demo)');
  assert.equal(JSON.parse(audit.after_json).doctorId, 'rd-a');
  assert.match(audit.note, /Not set → Dr\. A \(Demo\)/);

  const notes = await db.prepare(
    "SELECT staff_name FROM notifications WHERE kind = 'requesting-doctor-change'"
  ).all();
  const names = notes.map(n => n.staff_name);
  assert.ok(names.includes('Second Receptionist (Demo)'));
  assert.ok(names.includes('Admin One (Demo)'));
  assert.ok(!names.includes('Test receptionist (Demo)'), 'actor not notified');

  const orderAfter = await db.prepare(
    'SELECT data_json, status, result_status, validated_at, validated_by FROM orders WHERE id = ?'
  ).get(LAB_ORDER.id);
  assert.deepEqual(orderAfter, orderBefore, 'validated order row untouched');
  assert.equal(JSON.parse(orderAfter.data_json).results.Haemoglobin.value, '13.5');
});

test('change doctor: commission moves (collected-only), invalid picks rejected', async () => {
  let doctors = await commissionDoctors();
  assert.equal(doctors.get('rd-a').accrued, 10, '10% of collected 100');
  assert.equal(doctors.get('rd-a').due, 10);

  for (const [body, error] of [
    [{}, 'doctor_required'],
    [{ doctorId: 'rd-nope' }, 'doctor_not_found'],
    [{ doctorId: 'rd-gone' }, 'doctor_inactive'],
    [{ clear: true, doctorId: 'rd-b' }, 'ambiguous_doctor_change']
  ]) {
    const bad = await patchDoctor('VIS-V8930-LAB', body,
      { role: 'receptionist' });
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.equal(bad.body.error, error);
    assert.ok(bad.body.message);
  }

  const r = await patchDoctor('VIS-V8930-LAB', { doctorId: 'rd-b' },
    { role: 'admin', user: 'admin-1' });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.action, 'changed');
  assert.equal(r.body.previous.doctorId, 'rd-a');

  doctors = await commissionDoctors();
  assert.ok(!doctors.has('rd-a') || doctors.get('rd-a').due === 0,
    'previous doctor no longer earns it');
  assert.equal(doctors.get('rd-b').accrued, 10, 'moved, not duplicated');
  assert.equal(doctors.get('rd-b').byService.lab.accrued, 10);

  const audit = await db.prepare(
    "SELECT * FROM audit_log WHERE event = 'encounter.requesting_doctor_changed' AND visit_id = ? ORDER BY id DESC"
  ).get('VIS-V8930-LAB');
  assert.equal(JSON.parse(audit.before_json).doctorId, 'rd-a');
  assert.equal(JSON.parse(audit.after_json).doctorId, 'rd-b');
});

test('clear doctor: snapshots cleared, commission removed, repeat is a no-op', async () => {
  const r = await patchDoctor('VIS-V8930-LAB', { clear: true },
    { role: 'receptionist' });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.action, 'cleared');
  assert.equal(r.body.requestingDoctor, null);

  const snap = await snapshots('VIS-V8930-LAB', 'PAT-V8930-LAB');
  assert.equal(snap.consultant, null);
  for (const copy of [snap.encounter, snap.patientEncounter]) {
    assert.equal(copy.referringDoctorId, undefined);
    assert.equal(copy.referringDoctorName, undefined);
    assert.equal(copy.consultant, undefined);
    assert.equal(copy.requestingDoctor, undefined);
    assert.equal(copy.consultantId, undefined);
  }
  const doctors = await commissionDoctors();
  assert.ok(!doctors.has('rd-b') || doctors.get('rd-b').due === 0);

  const again = await patchDoctor('VIS-V8930-LAB', { clear: true },
    { role: 'receptionist' });
  assert.equal(again.status, 200);
  assert.equal(again.body.changed, false);
});

test('X-ray + sonography visits: POST-directory flow and newDoctor create', async () => {
  // The exact UI flow: create via POST /api/referring-doctors, then assign.
  const created = await request('POST', '/referring-doctors', {
    role: 'receptionist',
    body: { name: 'Dr. Xray (Demo)', phone: '0244000010', location: 'Demo' }
  });
  assert.equal(created.status, 201, created.text.slice(0, 300));
  let r = await patchDoctor('VIS-V8930-XRAY',
    { doctorId: created.body.id }, { role: 'receptionist' });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  let snap = await snapshots('VIS-V8930-XRAY', 'PAT-V8930-XRAY');
  assert.equal(snap.consultant, 'Dr. Xray (Demo)');
  assert.equal(snap.patientEncounter.referringDoctorId, created.body.id);

  r = await patchDoctor('VIS-V8930-SONO', {
    newDoctor: { name: 'Dr. Sono (Demo)', phone: '0244000011' }
  }, { role: 'admin', user: 'admin-1' });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.createdDoctor, true);
  snap = await snapshots('VIS-V8930-SONO', 'PAT-V8930-SONO');
  assert.equal(snap.consultant, 'Dr. Sono (Demo)');
  assert.equal(snap.encounter.referringDoctorName,
    'Dr. Sono (Demo) · 0244000011');
  const dir = await db.prepare(
    'SELECT * FROM referring_doctors WHERE id = ?'
  ).get(r.body.requestingDoctor.id);
  assert.equal(dir.name, 'Dr. Sono (Demo)');

  const doctors = await commissionDoctors();
  assert.equal(doctors.get(created.body.id).byService.rad.accrued, 15);
  assert.equal(doctors.get(r.body.requestingDoctor.id)
    .byService.sono.accrued, 20);
});

test('permissions: scientist/imaging roles denied, custom receptionist-like role allowed', async () => {
  for (const role of ['scientist', 'radiographer', 'sonographer',
    'radiologist', 'billing']) {
    const r = await patchDoctor('VIS-V8930-LAB', { doctorId: 'rd-a' },
      { role });
    assert.equal(r.status, 403, role);
  }
  const customDenied = await patchDoctor('VIS-V8930-LAB',
    { doctorId: 'rd-a' }, { role: 'custom:lab-helper', effective: 'scientist' });
  assert.equal(customDenied.status, 403);
  const customOk = await patchDoctor('VIS-V8930-LAB',
    { doctorId: 'rd-a' }, { role: 'custom:front-desk', effective: 'receptionist' });
  assert.equal(customOk.status, 200, customOk.text.slice(0, 300));
  assert.equal(customOk.body.requestingDoctor.id, 'rd-a');

  const missing = await patchDoctor('VIS-NOPE', { doctorId: 'rd-a' },
    { role: 'receptionist' });
  assert.equal(missing.status, 404);
});
