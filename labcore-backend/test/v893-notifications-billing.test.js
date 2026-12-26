// v893-notifications-billing.test.js — v8.9.3 server notifications +
// direct billing. Fictional demo data only.
//
// Journey: register a patient with lab + X-ray + ultrasound orders ->
// scientists / radiographers / sonographers are notified once (grouped,
// deep-linked, actor + inactive excluded) -> re-save does not re-ping ->
// a later lab order pings as its own set -> draft invoice is idempotent
// (and 403 for a scientist) -> specimen + result + four-eyes validation
// notifies reception + requesting doctor -> imaging study creation,
// assignment, submission and signed/amended reports notify their
// worklists with dedupe keys -> a legacy visit with no billing lines
// gets them ensured by draft-invoice, unpriced items reported.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v893-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v893.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

const db = require('../db');
const notify = require('../utils/notify');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = {
        id: req.get('x-test-user') || 'test-' + role,
        name: req.get('x-test-name') || 'Test ' + role,
        role
      };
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
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server; let baseUrl;
async function request(method, route, { role = 'admin', user, name, body } = {}) {
  const headers = { 'x-test-role': role, 'x-test-user': user || 'test-' + role };
  if (name) headers['x-test-name'] = name;
  let payload;
  if (body != null) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const response = await fetch(baseUrl + route, { method, headers, body: payload });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) {}
  return { status: response.status, body: parsed };
}

const RECEP = { role: 'receptionist', user: 'staff-recep-893-1', name: 'Ruth Reception (Demo)' };
const RECEP2 = { role: 'receptionist', user: 'staff-recep-893-2', name: 'Renee Reception (Demo)' };
const SCI1 = { role: 'scientist', user: 'staff-sci-893-1', name: 'Sam Scientist (Demo)' };
const SCI2 = { role: 'scientist', user: 'staff-sci-893-2', name: 'Sara Scientist (Demo)' };
const RADG1 = { role: 'radiographer', user: 'staff-radg-893-1', name: 'Rita Radiographer (Demo)' };
const RADG2 = { role: 'radiographer', user: 'staff-radg-893-2', name: 'Ralph Radiographer (Demo)' };
const SONO1 = { role: 'sonographer', user: 'staff-sono-893-1', name: 'Sue Sonographer (Demo)' };
const SONO2 = { role: 'sonographer', user: 'staff-sono-893-2', name: 'Stella Sonographer (Demo)' };
const RADIOLOGIST = { role: 'radiologist', user: 'staff-rad-893-1', name: 'Dr One Radiologist (Demo)' };
const DOCTOR = { role: 'doctor', user: 'staff-doc-893-1', name: 'Dr Requester (Demo)' };
const BILLING = { role: 'billing', user: 'staff-bill-893-1', name: 'Bina Billing (Demo)' };

const PATIENT = 'PAT-V893-1';
const VISIT = 'VIS-V893-1';
let studyId;

function patientPayload(extraOrders) {
  return {
    id: PATIENT,
    fullName: 'Efua Mensah (Demo)',
    dob: '1990-05-01', sex: 'Female', mobile: '0244000000',
    paymentType: 'Self-Pay',
    encounters: [{
      visitId: VISIT,
      date: new Date().toISOString().slice(0, 10),
      service: 'Laboratory', department: 'Laboratory',
      priority: 'Routine', status: 'Waiting', locationType: 'Outpatient',
      consultant: DOCTOR.name, consultantId: DOCTOR.user,
      billing: [],
      orders: [
        { id: 'ORD-V893-FBC', type: 'Laboratory', item: 'Full Blood Count (FBC)', priority: 'Routine', status: 'Pending' },
        { id: 'ORD-V893-XR', type: 'Radiology', item: 'X-Ray Chest PA', priority: 'Routine', status: 'Pending' },
        { id: 'ORD-V893-US', type: 'Sonography', item: 'Pelvic Ultrasound', priority: 'Routine', status: 'Pending' }
      ].concat(extraOrders || [])
    }]
  };
}

async function notificationsFor(name, title) {
  const rows = await db.prepare(
    'SELECT * FROM notifications WHERE staff_name = ? ORDER BY at ASC, id ASC').all(name);
  return title ? rows.filter(r => r.title === title) : rows;
}
async function auditCount(event) {
  return (await db.prepare(
    'SELECT COUNT(*) AS n FROM audit_log WHERE event = ?').get(event)).n;
}

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(JSON.stringify({
      facilityName: 'Demo Diagnostic Centre', payEnforce: false, fourEyes: true
    }));
  for (const [id, name, role, status] of [
    [RECEP.user, RECEP.name, 'receptionist', 'active'],
    [RECEP2.user, RECEP2.name, 'receptionist', 'active'],
    [SCI1.user, SCI1.name, 'scientist', 'active'],
    [SCI2.user, SCI2.name, 'scientist', 'active'],
    ['staff-sci-893-inactive', 'Ivan Inactive (Demo)', 'scientist', 'inactive'],
    [RADG1.user, RADG1.name, 'radiographer', 'active'],
    [RADG2.user, RADG2.name, 'radiographer', 'active'],
    [SONO1.user, SONO1.name, 'sonographer', 'active'],
    [SONO2.user, SONO2.name, 'sonographer', 'active'],
    [RADIOLOGIST.user, RADIOLOGIST.name, 'radiologist', 'active'],
    [DOCTOR.user, DOCTOR.name, 'doctor', 'active'],
    [BILLING.user, BILLING.name, 'billing', 'active'],
    ['test-admin', 'Test admin', 'admin', 'active']
  ]) {
    await db.prepare(`INSERT INTO staff (id, name, role, phone, pin_hash, status, created_at)
      VALUES (?, ?, ?, '', 'x', ?, ?)`).run(id, name, role, status, now);
  }
  for (const [category, key, price] of [
    ['labTests', 'Full Blood Count (FBC)', 60],
    ['labTests', 'Blood Group', 25],
    ['imaging', 'X-Ray Chest PA', 100],
    ['imaging', 'Pelvic Ultrasound', 80]
  ]) {
    await db.prepare('INSERT INTO prices (category, key, data_json) VALUES (?, ?, ?) ' +
      'ON CONFLICT(category, key) DO UPDATE SET data_json = excluded.data_json')
      .run(category, key, JSON.stringify({ price }));
  }
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('deep-link validation: query + fragment ok, schemes/traversal stripped', () => {
  assert.equal(notify.validateDeepLink('/results-ready.html?patientId=P1&visitId=V1'),
    '/results-ready.html?patientId=P1&visitId=V1');
  assert.equal(notify.validateDeepLink('lab-reception.html?patientId=P1#queue'),
    '/lab-reception.html?patientId=P1#queue');
  assert.equal(notify.buildLink('radiographer.html', { pending: 'visit:V1:X-Ray' }),
    '/radiographer.html?pending=visit%3AV1%3AX-Ray');
  for (const bad of ['javascript:alert(1)', 'https://evil.example/x.html',
    '//evil.example/x.html', '../secret.html', '/a/../../b.html',
    '/page.html?x=<script>', 'data:text/html,hi', '', null]) {
    assert.equal(notify.validateDeepLink(bad), null, 'rejects ' + bad);
  }
});

test('register lab + X-ray + ultrasound: each worklist notified once, grouped', async () => {
  const r = await request('POST', '/patients', { ...RECEP, body: patientPayload() });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

  for (const sci of [SCI1, SCI2]) {
    const notes = await notificationsFor(sci.name, 'Specimen to take');
    assert.equal(notes.length, 1, sci.name + ' pinged once');
    assert.equal(notes[0].link,
      '/lab-reception.html?patientId=' + PATIENT + '&visitId=' + VISIT);
    assert.match(notes[0].body, /Full Blood Count/);
    const meta = JSON.parse(notes[0].meta_json);
    assert.match(meta.dedupeKey, /^orders:new:lab:/);
    assert.deepEqual(meta.orderIds, ['ORD-V893-FBC']);
  }
  assert.equal((await notificationsFor('Ivan Inactive (Demo)')).length, 0,
    'inactive staff never notified');

  for (const radg of [RADG1, RADG2]) {
    const notes = await notificationsFor(radg.name, 'New study assigned to your worklist');
    assert.equal(notes.length, 1, radg.name + ' pinged once');
    assert.equal(notes[0].link,
      '/radiographer.html?pending=ORD-V893-XR&patientId=' + PATIENT + '&visitId=' + VISIT);
    assert.match(notes[0].body, /X-Ray Chest PA/);
  }
  for (const sono of [SONO1, SONO2]) {
    const notes = await notificationsFor(sono.name, 'New study assigned to your worklist');
    assert.equal(notes.length, 1, sono.name + ' pinged once');
    assert.equal(notes[0].link,
      '/sonographer.html?pending=ORD-V893-US&patientId=' + PATIENT + '&visitId=' + VISIT);
  }
  assert.equal((await notificationsFor(RECEP.name)).length, 0, 'actor not notified');
  assert.equal((await notificationsFor(RADIOLOGIST.name)).length, 0,
    'radiologist not pinged for a new request');
  assert.equal(await auditCount('notification.sent'), 3,
    'one audit event per notification batch (lab, radiology, sonography)');
});

test('re-save does not re-ping; a later lab order pings as its own set', async () => {
  let r = await request('POST', '/patients', { ...RECEP, body: patientPayload() });
  assert.equal(r.status, 200);
  assert.equal((await notificationsFor(SCI1.name, 'Specimen to take')).length, 1);
  assert.equal((await notificationsFor(RADG1.name)).length, 1);
  assert.equal(await auditCount('notification.sent'), 3, 'no new batches on re-save');

  r = await request('POST', '/patients', {
    ...RECEP,
    body: patientPayload([
      { id: 'ORD-V893-BG', type: 'Laboratory', item: 'Blood Group', priority: 'Routine', status: 'Pending' }
    ])
  });
  assert.equal(r.status, 200);
  const notes = await notificationsFor(SCI1.name, 'Specimen to take');
  assert.equal(notes.length, 2, 'new order set pings again');
  assert.match(notes[1].body, /Blood Group/);
  assert.doesNotMatch(notes[1].body, /Full Blood Count/,
    'only the new orders are in the second ping');
});

test('draft invoice: ensured from live orders, idempotent, scientist 403', async () => {
  let r = await request('POST', '/billing/visits/' + VISIT + '/draft-invoice',
    { ...SCI1, body: { patientId: PATIENT } });
  assert.equal(r.status, 403, 'scientist cannot open billing');

  r = await request('POST', '/billing/visits/' + VISIT + '/draft-invoice',
    { ...RECEP, body: { patientId: PATIENT } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const invoice = r.body.invoice;
  assert.equal(invoice.patientId, PATIENT);
  assert.equal(invoice.visitId, VISIT);
  assert.equal(invoice.items.length, 4, 'FBC + Blood Group + X-ray + ultrasound');
  assert.equal(invoice.total, 265);
  assert.equal(invoice.paid, 0);
  assert.equal(invoice.balance, 265);
  assert.equal(invoice.status, 'unpaid');
  assert.deepEqual(invoice.needsPricing, []);

  const again = await request('POST', '/billing/visits/' + VISIT + '/draft-invoice',
    { ...BILLING, body: { patientId: PATIENT } });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.invoice.items, invoice.items, 'same lines, no duplicates');
  assert.equal(again.body.invoice.total, 265);
  const enc = JSON.parse((await db.prepare(
    'SELECT data_json FROM encounters WHERE visit_id = ?').get(VISIT)).data_json);
  assert.equal(enc.billing.filter(l => !l.voided).length, 4, 'still four charge lines');
  assert.ok(await auditCount('billing.draft_invoice_opened') >= 1, 'opened audited');

  r = await request('POST', '/billing/visits/' + VISIT + '/draft-invoice',
    { ...RECEP, body: {} });
  assert.equal(r.status, 400, 'patientId required');
  r = await request('POST', '/billing/visits/' + VISIT + '/draft-invoice',
    { ...RECEP, body: { patientId: 'PAT-V893-OTHER' } });
  assert.equal(r.status, 404, 'visit/patient mismatch refused');
});

test('draft invoice ensures missing lines on a legacy visit, reports unpriced', async () => {
  const now = new Date().toISOString();
  const patient2 = 'PAT-V893-2'; const visit2 = 'VIS-V893-2';
  const encounter = {
    visitId: visit2, date: now.slice(0, 10), service: 'Laboratory',
    status: 'Waiting', billing: [], amountPaid: 0,
    orders: [
      { id: 'ORD-V893-L1', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' },
      { id: 'ORD-V893-L2', type: 'Laboratory', item: 'Mystery Panel (Demo)', status: 'Pending' }
    ]
  };
  const patient = {
    id: patient2, fullName: 'Kofi Legacy (Demo)', encounters: [encounter]
  };
  await db.prepare('INSERT INTO patients (id, full_name, created_at, updated_at, data_json) VALUES (?,?,?,?,?)')
    .run(patient2, patient.fullName, now, now, JSON.stringify(patient));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, service, status, date, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(visit2, patient2, 'Laboratory', 'Waiting', encounter.date, now, JSON.stringify(encounter));
  for (const o of encounter.orders) {
    await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, ordered_at, data_json)
      VALUES (?, ?, ?, 'Laboratory', ?, 'Routine', 'Pending', ?, '{}')`)
      .run(o.id, visit2, patient2, o.item, now);
  }

  let r = await request('POST', '/billing/visits/' + visit2 + '/draft-invoice',
    { ...BILLING, body: { patientId: patient2 } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.invoice.items.length, 2, 'lines ensured from live orders');
  assert.equal(r.body.invoice.total, 60);
  assert.equal(r.body.invoice.status, 'needs_pricing');
  assert.deepEqual(r.body.invoice.needsPricing, ['Mystery Panel (Demo)']);
  assert.ok(await auditCount('billing.draft_invoice_created') >= 1, 'created audited');

  r = await request('POST', '/billing/visits/' + visit2 + '/draft-invoice',
    { ...BILLING, body: { patientId: patient2 } });
  assert.equal(r.body.invoice.items.length, 2, 'second open adds nothing');
  assert.equal(r.body.invoice.total, 60);
});

test('lab validated: reception + requesting doctor notified, deduped', async () => {
  const today = new Date().toISOString();
  let r = await request('PUT', '/encounters/' + VISIT + '/specimens', {
    ...SCI1,
    body: { orders: [{
      id: 'ORD-V893-FBC', specimenId: 'SPEC-V893-1', specimenType: 'Blood',
      specimenReceivedDate: today.slice(0, 10), specimenReceivedTime: today.slice(11, 16),
      container: 'EDTA'
    }] }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

  r = await request('PUT', '/encounters/' + VISIT + '/orders/ORD-V893-FBC', {
    ...SCI1,
    body: { id: 'ORD-V893-FBC', resultStatus: 'Preliminary',
      results: { Hb: { value: '12.5', unit: 'g/dL' } } }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  r = await request('PUT', '/encounters/' + VISIT + '/orders/ORD-V893-FBC', {
    ...SCI1,
    body: { id: 'ORD-V893-FBC', resultStatus: 'Awaiting Validation',
      results: { Hb: { value: '12.5', unit: 'g/dL' } } }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  r = await request('PUT', '/encounters/' + VISIT + '/orders/ORD-V893-FBC', {
    ...SCI2, body: { id: 'ORD-V893-FBC', resultStatus: 'Validated' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

  const title = 'Result ready: Full Blood Count (FBC)';
  const link = '/results-ready.html?patientId=' + PATIENT +
    '&visitId=' + VISIT + '&orderId=ORD-V893-FBC';
  for (const person of [RECEP, RECEP2, DOCTOR]) {
    const notes = await notificationsFor(person.name, title);
    assert.equal(notes.length, 1, person.name + ' notified once');
    assert.equal(notes[0].link, link);
    assert.match(JSON.parse(notes[0].meta_json).dedupeKey, /^lab:validated:ORD-V893-FBC:/);
  }
  assert.equal((await notificationsFor(SCI2.name, title)).length, 0,
    'validator not notified');

  // Same dedupeKey again (retry): nobody is pinged twice, actor excluded.
  const meta = JSON.parse((await notificationsFor(RECEP.name, title))[0].meta_json);
  const retry = await notify.notifyRoles(
    { user: { id: RECEP.user, name: RECEP.name, role: 'receptionist' } },
    ['receptionist'],
    { title, dedupeKey: meta.dedupeKey });
  assert.equal(retry.sent, 0, 'duplicate batch sends nothing');
  assert.equal(retry.skippedDuplicates, 1, 'other receptionist deduped, actor excluded');
  assert.equal((await notificationsFor(RECEP2.name, title)).length, 1);
});

test('imaging: study create, assign, submit, sign + amend notify worklists', async () => {
  // X-ray study created by Rita: Ralph hears, Rita (actor) does not.
  let r = await request('POST', '/imaging/studies', {
    ...RADG1,
    body: { patientId: PATIENT, visitId: VISIT, modality: 'XR', bodyPart: 'Chest',
      studyDescription: 'X-Ray Chest PA', orderId: 'ORD-V893-XR',
      clinicalIndication: 'Demo cough' }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  studyId = r.body.id;
  let notes = await notificationsFor(RADG2.name, 'New study assigned to your worklist');
  assert.equal(notes.length, 2, 'order ping + study-created ping');
  assert.equal(notes[1].link, '/radiographer.html?study=' + studyId);
  assert.equal(JSON.parse(notes[1].meta_json).dedupeKey,
    'imaging:study-created:' + studyId);
  assert.equal((await notificationsFor(RADG1.name,
    'New study assigned to your worklist')).length, 1, 'creator excluded');

  // Ultrasound study created by Sue: Stella hears, radiographers do not.
  r = await request('POST', '/imaging/studies', {
    ...SONO1,
    body: { patientId: PATIENT, visitId: VISIT, modality: 'US',
      studyDescription: 'Pelvic Ultrasound', orderId: 'ORD-V893-US' }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  notes = await notificationsFor(SONO2.name, 'New study assigned to your worklist');
  assert.equal(notes.length, 2);
  assert.match(notes[1].link, /^\/sonographer\.html\?study=/);
  assert.equal((await notificationsFor(SONO1.name,
    'New study assigned to your worklist')).length, 1, 'creator excluded');

  // Assign + submit: radiologist deep-linked, re-assign is a no-op.
  r = await request('PUT', '/imaging/studies/' + studyId + '/safety-checklist', {
    ...RADG1,
    body: { pregnancyStatus: 'not_pregnant', identityConfirmed: true, examConfirmed: true }
  });
  assert.equal(r.status, 200);
  r = await request('PATCH', '/imaging/studies/' + studyId + '/status',
    { ...RADG1, body: { status: 'Acquired' } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  r = await request('POST', '/imaging/studies/' + studyId + '/assign',
    { ...RADG1, body: { radiologistId: RADIOLOGIST.user } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  r = await request('POST', '/imaging/studies/' + studyId + '/assign',
    { ...RADG1, body: { radiologistId: RADIOLOGIST.user } });
  assert.equal(r.status, 200);
  assert.equal(r.body.assignmentChange, 'unchanged');
  notes = await notificationsFor(RADIOLOGIST.name, 'Imaging study assigned to you');
  assert.equal(notes.length, 1, 'assignment pinged once');
  assert.equal(notes[0].link, '/radiologist-console.html?study=' + studyId);
  assert.match(JSON.parse(notes[0].meta_json).dedupeKey, /^imaging:assigned:/);

  r = await request('PATCH', '/imaging/studies/' + studyId + '/status',
    { ...RADG1, body: { status: 'submitted' } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  notes = await notificationsFor(RADIOLOGIST.name, 'Imaging study submitted for reporting');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].link, '/radiologist-console.html?study=' + studyId);

  // Sign: reception notified once with a results-ready deep link.
  const report = {
    clinicalHistory: 'Demo cough', technique: 'PA chest',
    findings: 'Clear lungs (demo).', impression: 'Normal chest (demo).',
    release: true
  };
  r = await request('POST', '/imaging/studies/' + studyId + '/reports',
    { ...RADIOLOGIST, body: report });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body).slice(0, 300));
  notes = await notificationsFor(RECEP.name, 'Imaging report signed and ready');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].link, '/results-ready.html?patientId=' + PATIENT +
    '&visitId=' + VISIT + '&studyId=' + studyId);
  assert.equal(JSON.parse(notes[0].meta_json).dedupeKey,
    'imaging:signed:' + studyId + ':v1');

  // Amend + re-release: a new version pings again, distinctly.
  r = await request('POST', '/imaging/studies/' + studyId + '/reports', {
    ...RADIOLOGIST,
    body: Object.assign({}, report, {
      impression: 'Normal chest, amended (demo).',
      amendedReason: 'Demo correction'
    })
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body).slice(0, 300));
  notes = await notificationsFor(RECEP.name, 'Imaging report amended and re-released');
  assert.equal(notes.length, 1);
  assert.equal(JSON.parse(notes[0].meta_json).dedupeKey,
    'imaging:amended:' + studyId + ':v2');

  // Draft invoice still totals the same after studies were created
  // (study charges never duplicate the order charges).
  r = await request('POST', '/billing/visits/' + VISIT + '/draft-invoice',
    { ...RECEP, body: { patientId: PATIENT } });
  assert.equal(r.status, 200);
  assert.equal(r.body.invoice.items.length, 4);
  assert.equal(r.body.invoice.total, 265);
});
