// v89-imaging-sync.test.js — v8.9 imaging sync E2E.
// One fictional chest X-ray through the whole lifecycle:
// requested -> acquired (JPEG + DICOM uploads, either page) -> submitted
// (radiologist notified) -> reporting (claim/assign + server draft) ->
// signed (receptionist notified, Report Centre) -> amended.
// Plus compressed-DICOM decoding (v8.9.1), measurements/annotations per
// instance, priors, role gates and audit. Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v89-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v89.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

const db = require('../db');
const dicomUtil = require('../utils/dicom');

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
app.use('/api/activity', require('../routes/activity'));

let server; let baseUrl;
async function request(method, route, { role = 'admin', user, name, body, form } = {}) {
  const headers = { 'x-test-role': role, 'x-test-user': user || 'test-' + role };
  if (name) headers['x-test-name'] = name;
  let payload;
  if (form) payload = form;
  else if (body != null) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const response = await fetch(baseUrl + route, { method, headers, body: payload });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) {}
  return { status: response.status, body: parsed };
}
function uploadForm(fields, filename, bytes, type) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields || {})) form.append(k, v);
  form.append('file', new Blob([bytes], { type }), filename);
  return form;
}
// Minimal JPEG magic bytes (sniffer checks content, not extension).
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0 fictional chest xray jpeg bytes'),
  Buffer.from([0xff, 0xd9])
]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fictional png bytes')
]);

const PATIENT = 'PAT-V89-1';
const VISIT = 'VIS-V89-1';
const RAD = { role: 'radiographer', user: 'staff-radg-1', name: 'Rita Radiographer (Demo)' };
const RAD2 = { role: 'radiographer', user: 'staff-radg-2', name: 'Other Radiographer (Demo)' };
const DOC1 = { role: 'radiologist', user: 'staff-rad-1', name: 'Dr One Radiologist (Demo)' };
const DOC2 = { role: 'radiologist', user: 'staff-rad-2', name: 'Dr Two Radiologist (Demo)' };
const RECEP = { role: 'receptionist', user: 'staff-recep-1', name: 'Ruth Reception (Demo)' };

let studyId; let dicomId; let compressedId;

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre', payEnforce: false }));
  for (const [id, name, role] of [
    [RAD.user, RAD.name, 'radiographer'], [RAD2.user, RAD2.name, 'radiographer'],
    [DOC1.user, DOC1.name, 'radiologist'], [DOC2.user, DOC2.name, 'radiologist'],
    [RECEP.user, RECEP.name, 'receptionist'], ['test-admin', 'Test admin', 'admin']
  ]) {
    await db.prepare(`INSERT INTO staff (id, name, role, phone, pin_hash, status, created_at)
      VALUES (?, ?, ?, '', 'x', 'active', ?)`).run(id, name, role, now);
  }
  const encounter = {
    visitId: VISIT, date: now.slice(0, 10), service: 'Radiographer', status: 'Waiting',
    referringDoctorName: 'Dr Demo Referrer', billing: [],
    orders: [{ id: 'ORD-V89-XR', type: 'Radiology', item: 'X-Ray Chest PA', status: 'Pending' }]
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
    VALUES ('ORD-V89-XR', ?, ?, 'Radiology', 'X-Ray Chest PA', 'Routine', 'Pending', ?, '{}')`)
    .run(VISIT, PATIENT, now);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('requested: one study truth, lifecycle + counts on list and detail', async () => {
  let r = await request('POST', '/imaging/studies', {
    ...RAD,
    body: { patientId: PATIENT, visitId: VISIT, modality: 'XR', bodyPart: 'Chest',
      studyDescription: 'X-Ray Chest PA', orderId: 'ORD-V89-XR',
      clinicalIndication: 'Demo cough' }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  studyId = r.body.id;
  assert.equal(r.body.lifecycleStatus, 'requested');
  assert.equal(r.body.counts.total, 0);
  assert.equal(r.body.reportState.state, 'none');

  r = await request('PUT', '/imaging/studies/' + studyId + '/safety-checklist', {
    ...RAD,
    body: { pregnancyStatus: 'not_pregnant', identityConfirmed: true,
      examConfirmed: true, shieldingUsed: true }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
});

test('acquired: JPEG on radiographer page + DICOM via imaging route + compressed metadata-only, one gallery everywhere', async () => {
  // JPEG upload auto-acquires.
  let r = await request('POST', '/imaging/studies/' + studyId + '/files', {
    ...RAD, form: uploadForm({ category: 'image' }, 'chest-pa.jpg', JPEG, 'image/jpeg')
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.kind, 'image');
  assert.equal(r.body.studyStatus, 'Acquired');
  assert.equal(r.body.lifecycleStatus, 'acquired');

  // DICOM sent to the imaging files route (radiographer; v8.9.5 radiologist view-only) becomes
  // a dicom_instance in the same gallery.
  const dicomBytes = dicomUtil.buildSyntheticDicom({
    patientId: PATIENT, modality: 'XR', studyDescription: 'X-Ray Chest PA',
    seriesDescription: 'PA erect', rows: 32, columns: 32,
    studyInstanceUID: '1.2.3.v89.study.1', seriesInstanceUID: '1.2.3.v89.series.1',
    sopInstanceUID: '1.2.3.v89.sop.1'
  });
  r = await request('POST', '/imaging/studies/' + studyId + '/files', {
    ...RAD, form: uploadForm({ category: 'image' }, 'chest-pa.dcm', dicomBytes, 'application/dicom')
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.kind, 'dicom');
  assert.equal(r.body.source, 'dicom_instance');
  assert.equal(r.body.metadataOnly, false);
  dicomId = r.body.instanceId || r.body.id;
  assert.ok(dicomId);

  // Same SOP re-sent is a duplicate, not a second gallery item.
  r = await request('POST', '/dicom/upload', {
    ...RAD, form: uploadForm({ studyId }, 'chest-pa-again.dcm', dicomBytes, 'application/dicom')
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.equal(r.body.duplicate, true);
  assert.equal(r.body.id, dicomId);

  // Compressed DICOM (real JPEG Baseline bitstream, encapsulated) decodes
  // in the viewer since v8.9.1 — not metadata-only.
  const jpeg = require('jpeg-js');
  const rgba = Buffer.alloc(128 * 128 * 4);
  for (let i = 0; i < 128 * 128; i++) {
    const v = (i % 128) * 2;
    rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
  }
  const jpegBytes = jpeg.encode({ width: 128, height: 128, data: rgba }, 90).data;
  const compressed = dicomUtil.buildEncapsulatedDicom({
    patientId: PATIENT, modality: 'XR', studyDescription: 'X-Ray Chest PA',
    transferSyntax: '1.2.840.10008.1.2.4.50', // JPEG baseline
    bitsAllocated: 8,
    studyInstanceUID: '1.2.3.v89.study.1', seriesInstanceUID: '1.2.3.v89.series.2',
    sopInstanceUID: '1.2.3.v89.sop.2'
  }, [jpegBytes]);
  r = await request('POST', '/dicom/upload', {
    ...RAD, form: uploadForm({ studyId }, 'chest-compressed.dcm', compressed, 'application/dicom')
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.metadataOnly, false);
  assert.equal(r.body.compressed, true);
  assert.equal(r.body.supported, true);
  compressedId = r.body.id;

  r = await request('GET', '/dicom/instances/' + compressedId + '/pixels', { ...DOC1 });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.equal(r.body.rows, 128);
  assert.ok(r.body.max > 100, 'JPEG pixels decoded, max=' + r.body.max);

  // Every surface sees the same gallery: JPEG + 2 DICOM (1 metadata-only).
  for (const who of [RAD, DOC1]) {
    r = await request('GET', '/imaging/studies/' + studyId, who);
    assert.equal(r.status, 200);
    assert.equal(r.body.study.lifecycleStatus, 'acquired');
    assert.equal(r.body.counts.images, 3, JSON.stringify(r.body.counts));
    assert.equal(r.body.counts.imageFiles, 1);
    assert.equal(r.body.counts.dicomInstances, 2);
    assert.equal(r.body.counts.metadataOnly, 0);
    assert.equal(r.body.gallery.length, 3);
    assert.ok(r.body.gallery.some(g => g.kind === 'image'));
    assert.ok(r.body.gallery.some(g => g.kind === 'dicom' && g.id === dicomId));
    assert.ok(r.body.gallery.some(g => g.kind === 'dicom' && g.compressed && !g.metadataOnly));
  }
  r = await request('GET', '/dicom/instances?studyId=' + studyId, { ...DOC1 });
  assert.equal(r.body.length, 2);
  r = await request('GET', '/imaging/studies?status=acquired', { ...DOC1 });
  assert.ok(r.body.some(s => s.id === studyId), 'lifecycle filter finds acquired study');
});

test('submitted: lifecycle name, stamp, radiologists notified; receptionist sees status only', async () => {
  let r = await request('PATCH', '/imaging/studies/' + studyId + '/status', {
    ...RAD, body: { status: 'submitted' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.status, 'With Radiologist');
  assert.equal(r.body.lifecycleStatus, 'submitted');
  assert.equal(r.body.submittedByName, RAD.name);
  assert.ok(r.body.submittedAt);

  const notes = await db.prepare(
    "SELECT * FROM notifications WHERE kind = 'imaging'").all();
  const toRad = notes.filter(n => /submitted/i.test(n.title));
  assert.ok(toRad.some(n => n.staff_name === DOC1.name), 'radiologist 1 notified');
  assert.ok(toRad.some(n => n.staff_name === DOC2.name), 'radiologist 2 notified');
  assert.ok(toRad.every(n => n.link.startsWith('/radiologist-console.html?study=')));

  // Receptionist: counts/report state, no gallery or report text.
  r = await request('GET', '/imaging/studies/' + studyId, { ...RECEP });
  assert.equal(r.status, 200);
  assert.equal(r.body.study.lifecycleStatus, 'submitted');
  assert.equal(r.body.counts.images, 3);
  assert.deepEqual(r.body.gallery, []);
  assert.deepEqual(r.body.files, []);
  assert.deepEqual(r.body.reports, []);
  const fileId = (await request('GET', '/imaging/studies/' + studyId, { ...DOC1 }))
    .body.files[0].id;
  r = await request('GET', '/imaging/studies/' + studyId + '/files/' + fileId, { ...RECEP });
  assert.equal(r.status, 403, 'receptionist cannot download images');

  // Role gates: scientist has no imaging access; sonographer cannot see XR;
  // another radiographer cannot see a study performed by someone else.
  r = await request('GET', '/imaging/studies/' + studyId,
    { role: 'scientist', user: 'staff-sci-1', name: 'Sci Demo' });
  assert.equal(r.status, 403);
  r = await request('GET', '/imaging/studies/' + studyId,
    { role: 'sonographer', user: 'staff-sono-1', name: 'Sono Demo' });
  assert.equal(r.status, 404);
  r = await request('GET', '/imaging/studies/' + studyId, { ...RAD2 });
  assert.equal(r.status, 404);
});

test('reporting: claim conflicts, assign notifies assignee only, server draft upserts one version', async () => {
  let r = await request('POST', '/dicom/studies/' + studyId + '/claim', { ...DOC1 });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.assignedToId, DOC1.user);
  assert.ok(r.body.claimedAt);
  assert.equal(r.body.lifecycleStatus, 'reporting');

  r = await request('POST', '/dicom/studies/' + studyId + '/claim', { ...DOC2 });
  assert.equal(r.status, 409, 'second claim conflicts');

  r = await request('POST', '/dicom/studies/' + studyId + '/assign', {
    role: 'admin', body: { staffId: DOC2.user }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.assignedToName, DOC2.name);
  // Exact title: v8.9.3 also sends 'New study assigned to your
  // worklist' to radiographers when the study is created.
  const assigned = await db.prepare(
    "SELECT * FROM notifications WHERE title = 'Imaging study assigned to you'").all();
  assert.equal(assigned.length, 1);
  assert.equal(assigned[0].staff_name, DOC2.name);

  // Back to DOC1 for reporting.
  r = await request('POST', '/dicom/studies/' + studyId + '/assign', {
    role: 'admin', body: { staffId: DOC1.user }
  });
  assert.equal(r.status, 200);

  // Server draft autosave: partial, then updated — same id/version.
  r = await request('PUT', '/imaging/studies/' + studyId + '/report-draft', {
    ...DOC1, body: { findings: 'Lungs clear.' }
  });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.state, 'draft');
  assert.equal(r.body.lifecycleStatus, 'reporting');
  const draftId = r.body.id; const draftVersion = r.body.version;

  r = await request('PUT', '/imaging/studies/' + studyId + '/report-draft', {
    ...DOC1,
    body: { clinicalHistory: 'Demo cough', technique: 'PA erect chest radiograph.',
      findings: 'Lungs clear. No effusion.', impression: 'Normal chest radiograph.' }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.id, draftId, 'draft updated in place');
  assert.equal(r.body.version, draftVersion, 'no version spam');

  // Draft is synced for reporting roles, hidden from radiographer/reception.
  r = await request('GET', '/imaging/studies/' + studyId, { ...DOC2 });
  assert.equal(r.body.study.reportState.state, 'draft');
  assert.equal(r.body.currentReport.impression, 'Normal chest radiograph.');
  r = await request('GET', '/imaging/studies/' + studyId, { ...RAD });
  assert.equal(r.body.study.lifecycleStatus, 'reporting');
  assert.equal(r.body.currentReport, null, 'unsigned draft hidden from radiographer');
  assert.deepEqual(r.body.reports, []);
  r = await request('GET', '/activity/scan/' + studyId, { ...RECEP });
  assert.equal(r.status, 409, 'Report Centre never shows a draft as final');
});

test('measurements and annotations saved per DICOM instance, author-gated delete', async () => {
  let r = await request('POST', '/dicom/instances/' + dicomId + '/measurements', {
    ...DOC1,
    body: { kind: 'length', label: 'Cardiac width', value: 42.5, unit: 'mm',
      points: [{ x: 4, y: 16 }, { x: 28, y: 16 }] }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  const meaId = r.body.id;
  assert.equal(r.body.authorName, DOC1.name);
  assert.deepEqual(r.body.points, [{ x: 4, y: 16 }, { x: 28, y: 16 }]);

  r = await request('POST', '/dicom/instances/' + dicomId + '/measurements', {
    ...DOC1, body: { kind: 'text', label: 'Note', text: 'Check left base (demo)',
      points: [{ x: 8, y: 24 }] }
  });
  assert.equal(r.status, 201);
  assert.equal(r.body.text, 'Check left base (demo)');

  r = await request('GET', '/dicom/instances/' + dicomId + '/measurements', { ...RAD });
  assert.equal(r.body.length, 2, 'radiographer sees saved measurements');

  r = await request('DELETE', '/dicom/instances/' + dicomId + '/measurements/' + meaId,
    { ...DOC2 });
  assert.equal(r.status, 403, 'only author/admin deletes');
  r = await request('POST', '/dicom/instances/' + dicomId + '/measurements', {
    role: 'doctor', user: 'staff-doc-legacy', name: 'Legacy Doctor',
    body: { kind: 'length', value: 1, unit: 'mm', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }
  });
  assert.equal(r.status, 403, 'doctor is read-only for measurements');
  r = await request('DELETE', '/dicom/instances/' + dicomId + '/measurements/' + meaId,
    { ...DOC1 });
  assert.equal(r.status, 200);
});

test('signed: same draft version signed, receptionist notified, Report Centre + patient profile sync', async () => {
  let r = await request('POST', '/imaging/studies/' + studyId + '/reports', {
    ...DOC1,
    body: { clinicalHistory: 'Demo cough', technique: 'PA erect chest radiograph.',
      findings: 'Lungs clear. No effusion.', impression: 'Normal chest radiograph.',
      recommendation: 'Clinical correlation.', release: true }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.version, 1, 'draft signed in place as v1');
  assert.equal(r.body.state, 'signed');
  assert.equal(r.body.lifecycleStatus, 'signed');
  assert.ok(r.body.signedAt);

  const notes = await db.prepare(
    "SELECT * FROM notifications WHERE staff_name = ? AND title LIKE '%signed%'")
    .all(RECEP.name);
  assert.ok(notes.length >= 1, 'receptionist notified on sign');

  r = await request('GET', '/activity/scan/' + studyId, { ...RECEP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.lifecycleStatus, 'signed');
  assert.equal(r.body.report.impression, 'Normal chest radiograph.');
  assert.equal(r.body.study.counts.images, 3);

  r = await request('GET', '/imaging/patients/' + PATIENT, { ...RECEP });
  const mine = r.body.find(s => s.id === studyId);
  assert.equal(mine.lifecycleStatus, 'signed');
  assert.equal(mine.currentReport.impression, 'Normal chest radiograph.');
  assert.deepEqual(mine.gallery, [], 'receptionist patient view has no gallery URLs');

  r = await request('GET', '/imaging/studies/all?status=signed', { ...DOC1 });
  assert.ok(r.body.some(s => s.id === studyId));

  // Locked after signing.
  r = await request('POST', '/imaging/studies/' + studyId + '/files', {
    ...RAD, form: uploadForm({ category: 'image' }, 'late.png', PNG, 'image/png')
  });
  assert.equal(r.status, 409);
  r = await request('PUT', '/imaging/studies/' + studyId + '/report-draft', {
    ...DOC1, body: { findings: 'Sneaky edit' }
  });
  assert.equal(r.status, 409, 'signed report cannot be draft-edited');
});

test('amended: reason required, v2 current everywhere, v1 preserved', async () => {
  let r = await request('POST', '/imaging/studies/' + studyId + '/reports', {
    ...DOC1,
    body: { clinicalHistory: 'Demo cough', technique: 'PA erect chest radiograph.',
      findings: 'Changed.', impression: 'Changed.', release: true }
  });
  assert.equal(r.status, 400, 'amendment without reason refused');

  r = await request('POST', '/imaging/studies/' + studyId + '/reports', {
    ...DOC1,
    body: { clinicalHistory: 'Demo cough', technique: 'PA erect chest radiograph.',
      findings: 'Lungs clear. Small granuloma, left upper lobe.',
      impression: 'No acute abnormality; likely old granuloma.',
      amendedReason: 'Demo: granuloma missed on first read', release: true }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.version, 2);
  assert.equal(r.body.state, 'amended');
  assert.equal(r.body.lifecycleStatus, 'amended');

  r = await request('GET', '/imaging/studies/' + studyId, { ...RAD });
  assert.equal(r.body.study.lifecycleStatus, 'amended');
  const versions = r.body.reports.slice().sort((a, b) => a.version - b.version);
  assert.equal(versions.length, 2);
  assert.equal(versions[0].impression, 'Normal chest radiograph.', 'v1 preserved');
  assert.equal(versions[1].isCurrent, true);

  r = await request('GET', '/activity/scan/' + studyId, { ...RECEP });
  assert.equal(r.body.lifecycleStatus, 'amended');
  assert.equal(r.body.report.version, 2);
  assert.match(r.body.report.amendedReason, /granuloma/);
});

test('priors: second study sees the signed prior with gallery; safety gate delays auto-acquire', async () => {
  // New visit/study for same patient, no safety checklist yet.
  const now = new Date().toISOString();
  const visit2 = 'VIS-V89-2';
  const patientRow = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(PATIENT);
  const patient = JSON.parse(patientRow.data_json);
  const enc2 = { visitId: visit2, date: now.slice(0, 10), service: 'Radiographer',
    status: 'Waiting', billing: [], orders: [] };
  patient.encounters.push(enc2);
  await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?')
    .run(JSON.stringify(patient), PATIENT);
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, service, status, date, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(visit2, PATIENT, 'Radiographer', 'Waiting', enc2.date, now, JSON.stringify(enc2));

  let r = await request('POST', '/imaging/studies', {
    ...RAD,
    body: { patientId: PATIENT, visitId: visit2, modality: 'XR', bodyPart: 'Chest',
      studyDescription: 'X-Ray Chest PA', clinicalIndication: 'Demo follow-up' }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 200));
  const study2 = r.body.id;

  // Upload before safety checklist: stored, but not acquired.
  r = await request('POST', '/imaging/studies/' + study2 + '/files', {
    ...RAD, form: uploadForm({ category: 'image' }, 'followup.jpg', JPEG, 'image/jpeg')
  });
  assert.equal(r.status, 201);
  assert.equal(r.body.safetyBlocked, true);
  assert.equal(r.body.studyStatus, 'Requested');

  // Saving the checklist auto-acquires because images exist.
  r = await request('PUT', '/imaging/studies/' + study2 + '/safety-checklist', {
    ...RAD,
    body: { pregnancyStatus: 'not_applicable', identityConfirmed: true, examConfirmed: true }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'Acquired');
  assert.equal(r.body.lifecycleStatus, 'acquired');

  // Priors on the new study include the amended signed study + gallery.
  r = await request('GET', '/imaging/studies/' + study2, { ...DOC1 });
  assert.equal(r.status, 200);
  const prior = r.body.priors.find(pr => pr.id === studyId);
  assert.ok(prior, 'prior study listed');
  assert.equal(prior.lifecycleStatus, 'amended');
  assert.equal(prior.counts.images, 3);
  assert.ok(prior.gallery.some(g => g.kind === 'dicom'));
  assert.match(prior.impression, /granuloma/);

  // DICOM priors endpoint from the first instance.
  const dicom2 = dicomUtil.buildSyntheticDicom({
    patientId: PATIENT, modality: 'XR', studyDescription: 'X-Ray Chest PA',
    rows: 16, columns: 16, studyInstanceUID: '1.2.3.v89.study.2',
    seriesInstanceUID: '1.2.3.v89.series.3', sopInstanceUID: '1.2.3.v89.sop.3'
  });
  r = await request('POST', '/dicom/upload', {
    ...RAD, form: uploadForm({ studyId: study2 }, 'followup.dcm', dicom2, 'application/dicom')
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 200));
  r = await request('GET', '/dicom/instances/' + r.body.id + '/priors', { ...DOC1 });
  assert.ok(r.body.some(i => i.id === dicomId), 'prior DICOM instance listed');
});

test('audit trail covers the lifecycle; pages wire the sync surfaces', async () => {
  const events = (await db.prepare('SELECT event FROM audit_log').all()).map(r => r.event);
  for (const ev of ['imaging.study.created', 'imaging.file.uploaded',
    'dicom.instance.imported', 'imaging.study.status_changed',
    // v8.9.2: admin assign after claim is an audited override, not a plain assign.
    'imaging.study.claimed', 'imaging.study.assignment_override',
    'imaging.report.draft_created', 'imaging.report.released',
    'imaging.report.amended', 'dicom.measurement.created']) {
    assert.ok(events.includes(ev), 'audit event ' + ev);
  }
  const root = path.join(__dirname, '..', '..');
  const rad = fs.readFileSync(path.join(root, 'radiographer.html'), 'utf8');
  const doc = fs.readFileSync(path.join(root, 'radiologist-console.html'), 'utf8');
  const dicom = fs.readFileSync(path.join(root, 'dicom-viewer.html'), 'utf8');
  for (const [name, html] of [['radiographer', rad], ['radiologist', doc], ['dicom', dicom]]) {
    assert.ok(html.includes('labcore-imaging-sync.js'), name + ' loads imaging sync');
  }
  assert.ok(rad.includes('btnOpenDicom') && rad.includes('dicomLink'), 'radiographer Open DICOM deep-link');
  assert.ok(doc.includes('btnOpenDicom') && doc.includes('dicomLink'), 'radiologist Open DICOM exact instance');
  assert.ok(doc.includes('lcApiSaveImagingReportDraft'), 'radiologist server draft autosave');
  assert.ok(dicom.includes('instanceId') && dicom.includes('saveMeasurement'),
    'dicom viewer exact instance + saved measurements');
});
