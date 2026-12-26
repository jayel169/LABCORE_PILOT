// v892-assignment.test.js — v8.9.2 radiologist assignment regression.
// Jacob: assignment to a radiologist is done by the radiographer and can
// be changed until the radiologist claims the study; claiming locks it
// (admin override only, audited); radiographers do not type reports.
// Flow: assign -> reassign -> unassign -> assign -> submit -> claim ->
// radiographer change 409 -> admin override ok -> radiographer report
// draft/save/sign/amend 403. Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v892-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v892.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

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
        role
      };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'Forbidden' });
    }
  }
};

const app = express();
app.use(express.json());
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/dicom', require('../routes/dicom'));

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

const PATIENT = 'PAT-V892-1';
const VISIT = 'VIS-V892-1';
const RAD = { role: 'radiographer', user: 'staff-radg-892', name: 'Rita Radiographer (Demo)' };
const DOC1 = { role: 'radiologist', user: 'staff-rad-892-1', name: 'Dr One Radiologist (Demo)' };
const DOC2 = { role: 'radiologist', user: 'staff-rad-892-2', name: 'Dr Two Radiologist (Demo)' };
const RECEP = { role: 'receptionist', user: 'staff-recep-892', name: 'Ruth Reception (Demo)' };
const SONO = { role: 'sonographer', user: 'staff-sono-892', name: 'Sue Sonographer (Demo)' };
const ADMIN = { role: 'admin', user: 'test-admin', name: 'Test admin' };

let studyId;

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre', payEnforce: false }));
  for (const [id, name, role] of [
    [RAD.user, RAD.name, 'radiographer'],
    [DOC1.user, DOC1.name, 'radiologist'], [DOC2.user, DOC2.name, 'radiologist'],
    ['staff-rad-892-inactive', 'Dr Gone Radiologist (Demo)', 'radiologist'],
    [RECEP.user, RECEP.name, 'receptionist'], [SONO.user, SONO.name, 'sonographer'],
    ['test-admin', 'Test admin', 'admin']
  ]) {
    await db.prepare(`INSERT INTO staff (id, name, role, phone, pin_hash, status, created_at)
      VALUES (?, ?, ?, '', 'x', ?, ?)`)
      .run(id, name, role, id.endsWith('inactive') ? 'inactive' : 'active', now);
  }
  const encounter = {
    visitId: VISIT, date: now.slice(0, 10), service: 'Radiographer', status: 'Waiting',
    referringDoctorName: 'Dr Demo Referrer', billing: [],
    orders: [{ id: 'ORD-V892-XR', type: 'Radiology', item: 'X-Ray Chest PA', status: 'Pending' }]
  };
  const patient = {
    id: PATIENT, fullName: 'Efua Mensah (Demo)', dob: '1990-05-01', sex: 'Female',
    encounters: [encounter]
  };
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(PATIENT, patient.fullName, patient.dob, patient.sex, now, now, JSON.stringify(patient));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, service, status, date, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(VISIT, PATIENT, 'Radiographer', 'Waiting', encounter.date, now, JSON.stringify(encounter));
  await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, ordered_at, data_json)
    VALUES ('ORD-V892-XR', ?, ?, 'Radiology', 'X-Ray Chest PA', 'Routine', 'Pending', ?, '{}')`)
    .run(VISIT, PATIENT, now);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('schema: assignment/claim columns migrated', async () => {
  const cols = (await db.prepare('PRAGMA table_info(imaging_studies)').all())
    .map(c => c.name);
  for (const col of ['assigned_to_id', 'assigned_to_name', 'assigned_by_id',
    'assigned_by_name', 'assigned_at', 'claimed_by_id', 'claimed_by_name',
    'claimed_at']) {
    assert.ok(cols.includes(col), 'column ' + col);
  }
});

test('radiologists list: id+name, active only, role-gated', async () => {
  let r = await request('GET', '/imaging/radiologists', { ...RAD });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.deepEqual(r.body, [
    { id: DOC1.user, name: DOC1.name },
    { id: DOC2.user, name: DOC2.name }
  ]);
  r = await request('GET', '/imaging/radiologists', { ...DOC1 });
  assert.equal(r.status, 403, 'v8.9.5 radiologist does not assign');
  r = await request('GET', '/imaging/radiologists', { ...ADMIN });
  assert.equal(r.status, 200);
  r = await request('GET', '/imaging/radiologists', { ...RECEP });
  assert.equal(r.status, 403, 'receptionist cannot list radiologists for assignment');
  r = await request('GET', '/imaging/radiologists', { ...SONO });
  assert.equal(r.status, 403, 'sonographer cannot list radiologists for assignment');
});

test('setup: radiographer creates and acquires a study', async () => {
  let r = await request('POST', '/imaging/studies', {
    ...RAD,
    body: { patientId: PATIENT, visitId: VISIT, modality: 'XR', bodyPart: 'Chest',
      studyDescription: 'X-Ray Chest PA', orderId: 'ORD-V892-XR',
      clinicalIndication: 'Demo cough' }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  studyId = r.body.id;
  assert.equal(r.body.assignedToId, null);
  assert.equal(r.body.claimed, false);
  assert.equal(r.body.assignmentLocked, false);

  r = await request('PUT', '/imaging/studies/' + studyId + '/safety-checklist', {
    ...RAD,
    body: { pregnancyStatus: 'not_pregnant', identityConfirmed: true, examConfirmed: true }
  });
  assert.equal(r.status, 200);
  r = await request('PATCH', '/imaging/studies/' + studyId + '/status', {
    ...RAD, body: { status: 'Acquired' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.lifecycleStatus, 'acquired');
});

test('assign -> reassign -> unassign -> assign, all before claim', async () => {
  let r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: DOC1.user }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.assignedToId, DOC1.user);
  assert.equal(r.body.assignedToName, DOC1.name);
  assert.equal(r.body.assignedById, RAD.user);
  assert.ok(r.body.assignedAt);
  assert.equal(r.body.claimed, false, 'assignment is not a claim');
  assert.equal(r.body.claimedById, null);
  assert.equal(r.body.claimedAt, null);
  assert.equal(r.body.assignmentLocked, false);
  assert.equal(r.body.assignmentChange, 'assigned');

  // Reassign to the other radiologist: still free, previous notified.
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: DOC2.user }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.assignedToId, DOC2.user);
  assert.equal(r.body.assignmentChange, 'changed');

  // Unassign, then assign back to DOC1 for the claim flow.
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: null }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.assignedToId, null);
  assert.equal(r.body.assignedById, null);
  assert.equal(r.body.assignmentChange, 'unassigned');

  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: DOC1.user }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.assignedToId, DOC1.user);

  // Same assignment again is an idempotent no-op.
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: DOC1.user }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.assignmentChange, 'unchanged');

  // Notifications: each new assignee pinged, each previous one told.
  const notes = await db.prepare(
    "SELECT * FROM notifications WHERE kind = 'imaging'").all();
  const assignedTo = name => notes.filter(
    n => n.staff_name === name && n.title === 'Imaging study assigned to you').length;
  assert.equal(assignedTo(DOC1.name), 2, 'DOC1 assigned twice');
  assert.equal(assignedTo(DOC2.name), 1, 'DOC2 assigned once');
  assert.ok(notes.some(n => n.staff_name === DOC1.name &&
    n.title === 'Imaging study moved to another radiologist'),
    'previous radiologist told about the move');
  assert.ok(notes.some(n => n.staff_name === DOC2.name &&
    n.title === 'Imaging study removed from your worklist'),
    'unassigned radiologist told');

  // Bad targets and wrong roles are refused.
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: 'staff-rad-892-inactive' }
  });
  assert.equal(r.status, 400, 'inactive radiologist refused');
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: RAD.user }
  });
  assert.equal(r.status, 400, 'non-radiologist refused');
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: {}
  });
  assert.equal(r.status, 400, 'missing radiologistId refused');
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...DOC2, body: { radiologistId: DOC2.user }
  });
  assert.equal(r.status, 403, 'radiologist cannot assign via imaging route');
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RECEP, body: { radiologistId: DOC2.user }
  });
  assert.equal(r.status, 403, 'receptionist cannot assign');
});

test('submit keeps lifecycle submitted while merely assigned; only assignee pinged', async () => {
  const before = (await db.prepare(
    "SELECT COUNT(*) AS n FROM notifications WHERE title LIKE '%submitted%'").get()).n;
  let r = await request('PATCH', '/imaging/studies/' + studyId + '/status', {
    ...RAD, body: { status: 'submitted' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.lifecycleStatus, 'submitted',
    'assigned but unclaimed is still submitted, not reporting');
  assert.equal(r.body.assignedToId, DOC1.user);
  assert.equal(r.body.claimed, false);
  const notes = await db.prepare(
    "SELECT * FROM notifications WHERE title LIKE '%submitted%'").all();
  assert.equal(notes.length, before + 1, 'only the assignee is pinged on submit');
  assert.equal(notes[notes.length - 1].staff_name, DOC1.name);
});

test('claim locks: other radiologist cannot claim, assignee claim stamps claimed', async () => {
  let r = await request('POST', '/imaging/studies/' + studyId + '/claim', { ...DOC2 });
  assert.equal(r.status, 409, 'assigned-to-other claim conflicts');
  assert.match(r.body.message, /assigned to/);

  r = await request('POST', '/imaging/studies/' + studyId + '/claim', { ...DOC1 });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.claimed, true);
  assert.equal(r.body.assignmentLocked, true);
  assert.equal(r.body.claimedById, DOC1.user);
  assert.equal(r.body.claimedByName, DOC1.name);
  assert.ok(r.body.claimedAt);
  assert.equal(r.body.assignedToId, DOC1.user);
  assert.equal(r.body.assignedById, RAD.user, 'radiographer assignment attribution kept');
  assert.equal(r.body.lifecycleStatus, 'reporting');

  // Idempotent re-claim by the holder; conflict for anyone else.
  r = await request('POST', '/imaging/studies/' + studyId + '/claim', { ...DOC1 });
  assert.equal(r.status, 200);
  r = await request('POST', '/dicom/studies/' + studyId + '/claim', { ...DOC2 });
  assert.equal(r.status, 409, 'dicom claim also conflicts after claim');
});

test('after claim: radiographer change/unassign 409, admin override ok', async () => {
  let r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: DOC2.user }
  });
  assert.equal(r.status, 409, 'radiographer reassign after claim locked');
  assert.equal(r.body.error, 'assignment_locked');
  assert.match(r.body.message, /already been claimed/);
  assert.equal(r.body.claimedById, DOC1.user);

  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: null }
  });
  assert.equal(r.status, 409, 'radiographer unassign after claim locked');

  // Study unchanged by the refused attempts.
  r = await request('GET', '/imaging/studies/' + studyId, { ...RAD });
  assert.equal(r.body.study.assignedToId, DOC1.user);
  assert.equal(r.body.study.claimedById, DOC1.user);

  // Admin override moves assignment AND claim to DOC2.
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...ADMIN, body: { radiologistId: DOC2.user }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.assignmentChange, 'override');
  assert.equal(r.body.assignedToId, DOC2.user);
  assert.equal(r.body.claimedById, DOC2.user);
  assert.equal(r.body.claimed, true);
  assert.equal(r.body.assignedById, ADMIN.user);

  const notes = await db.prepare(
    "SELECT * FROM notifications WHERE kind = 'imaging'").all();
  assert.ok(notes.some(n => n.staff_name === DOC2.name &&
    n.title === 'Imaging study assigned to you'), 'override assignee notified');
  assert.ok(notes.some(n => n.staff_name === DOC1.name &&
    n.title === 'Imaging study moved to another radiologist'),
    'previous claimed radiologist notified of override');

  // Still locked for the radiographer after the override.
  r = await request('POST', '/imaging/studies/' + studyId + '/assign', {
    ...RAD, body: { radiologistId: DOC1.user }
  });
  assert.equal(r.status, 409);
});

test('radiographer cannot type reports: draft/save/sign/amend all 403', async () => {
  let r = await request('PUT', '/imaging/studies/' + studyId + '/report-draft', {
    ...RAD, body: { findings: 'Radiographer typing a report.' }
  });
  assert.equal(r.status, 403, 'report draft refused for radiographer');
  assert.equal(r.body.error, 'radiographer_cannot_report');
  assert.match(r.body.message, /do not type reports/);

  const report = { clinicalHistory: 'Demo cough', technique: 'PA erect.',
    findings: 'Lungs clear.', impression: 'Normal.' };
  r = await request('POST', '/imaging/studies/' + studyId + '/reports', {
    ...RAD, body: { ...report }
  });
  assert.equal(r.status, 403, 'report save refused for radiographer');
  r = await request('POST', '/imaging/studies/' + studyId + '/reports', {
    ...RAD, body: { ...report, release: true }
  });
  assert.equal(r.status, 403, 'report sign refused for radiographer');
  r = await request('POST', '/imaging/studies/' + studyId + '/reports', {
    ...RAD, body: { ...report, release: true, amendedReason: 'Demo amend' }
  });
  assert.equal(r.status, 403, 'report amend refused for radiographer');
  r = await request('PATCH', '/imaging/studies/' + studyId + '/status', {
    ...RAD, body: { status: 'Released' }
  });
  assert.equal(r.status, 403, 'status sign refused for radiographer');

  // The claimed radiologist (DOC2 after override) can still draft;
  // the radiologist who lost the override cannot.
  r = await request('PUT', '/imaging/studies/' + studyId + '/report-draft', {
    ...DOC1, body: { findings: 'Not my study any more.' }
  });
  assert.equal(r.status, 409, 'previous radiologist draft refused after override');
  r = await request('PUT', '/imaging/studies/' + studyId + '/report-draft', {
    ...DOC2, body: { clinicalHistory: 'Demo cough', technique: 'PA erect.',
      findings: 'Lungs clear.', impression: 'Normal chest radiograph.' }
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.study.claimedById, DOC2.user);
});

test('dicom claim endpoint also locks a radiographer assignment', async () => {
  const now = new Date().toISOString();
  const id2 = 'IMG-V892-2';
  await db.prepare(`INSERT INTO imaging_studies (
      id, patient_id, visit_id, modality, study_description, priority, status,
      performed_by_id, performed_by_name, performed_at,
      submitted_by_id, submitted_by_name, submitted_at, created_at, updated_at)
    VALUES (?, ?, ?, 'XR', 'X-Ray Chest PA', 'Routine', 'With Radiologist',
      ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id2, PATIENT, VISIT, RAD.user, RAD.name, now, RAD.user, RAD.name, now, now, now);

  let r = await request('POST', '/imaging/studies/' + id2 + '/assign', {
    ...RAD, body: { radiologistId: DOC2.user }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.claimed, false);

  r = await request('POST', '/dicom/studies/' + id2 + '/claim', { ...DOC2 });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.claimed, true);
  assert.equal(r.body.assignmentLocked, true);
  assert.equal(r.body.claimedById, DOC2.user);
  assert.equal(r.body.lifecycleStatus, 'reporting');

  r = await request('POST', '/imaging/studies/' + id2 + '/assign', {
    ...RAD, body: { radiologistId: DOC1.user }
  });
  assert.equal(r.status, 409, 'radiographer locked out after dicom claim');

  // Radiologist assigning someone else via dicom is refused too.
  r = await request('POST', '/dicom/studies/' + id2 + '/assign', {
    ...DOC1, body: { staffId: DOC2.user }
  });
  assert.equal(r.status, 403);
});

test('audit trail covers assign/change/unassign/claim/override', async () => {
  const events = (await db.prepare('SELECT event FROM audit_log').all()).map(r => r.event);
  for (const ev of ['imaging.study.assigned', 'imaging.study.assignment_changed',
    'imaging.study.unassigned', 'imaging.study.claimed',
    'imaging.study.assignment_override']) {
    assert.ok(events.includes(ev), 'audit event ' + ev);
  }
});
