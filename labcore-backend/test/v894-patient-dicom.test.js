// v894-patient-dicom.test.js — simple patient-first DICOM flow (v8.9.4).
// Jacob: click patient -> DICOM viewer -> upload image/file -> view.
// No typed Patient/Study IDs: context by patient, upload auto-links or
// creates a study, compressed + uncompressed DICOM + JPEG all land in
// the synced gallery. Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v894-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v894.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

const db = require('../db');
const dicom = require('../utils/dicom');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: req.get('x-test-user') || 'test-' + role,
        name: req.get('x-test-name') || 'Test ' + role, role };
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
app.use('/api/dicom', require('../routes/dicom'));
app.use('/api/imaging', require('../routes/imaging'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server; let baseUrl;
const RADG = { role: 'radiographer', user: 'staff-radg-894', name: 'Rita Radiographer (Demo)' };
const RADIOLOGIST = { role: 'radiologist', user: 'staff-rad-894', name: 'Dr One (Demo)' };
const PATIENT = 'PAT-V894-1';

async function req(method, route, { role = 'admin', user, name, body, form } = {}) {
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
function jpegBytes(rows, columns) {
  const jpeg = require('jpeg-js');
  const rgba = Buffer.alloc(rows * columns * 4);
  for (let i = 0; i < rows * columns; i++) {
    const v = 40 + (i % 180);
    rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
  }
  return jpeg.encode({ width: columns, height: rows, data: rgba }, 92).data;
}
function uploadForm(buffer, filename, fields) {
  const form = new FormData();
  form.append('file', new Blob([buffer]), filename);
  for (const [k, v] of Object.entries(fields || {})) form.append(k, v);
  return form;
}

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, data_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(PATIENT, 'Ama Serwaa (Demo)', '1992-03-04', 'Female', JSON.stringify({ id: PATIENT, encounters: [] }), now, now);
  await db.prepare(`INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json)
    VALUES (?,?,?,?,?,?,?)`)
    // v8.9.52: DICOM upload starts work, so the visit is paid like a
    // real registration (unpaid upload is covered in v8950-area2b).
    .run('VIS-V894-1', PATIENT, now.slice(0, 10), 'Radiology', 'Waiting', now,
      JSON.stringify({ billing: [{ item: 'Chest X-Ray (Demo)', amount: 100 }],
        amountPaid: 100, paymentStatus: 'paid' }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('patient context: name banner data, no studies yet, upload allowed', async () => {
  const r = await req('GET', '/dicom/patient/' + PATIENT + '/context', RADG);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.patient.name, 'Ama Serwaa (Demo)');
  assert.deepEqual(r.body.studies, []);
  assert.deepEqual(r.body.gallery, []);
  assert.equal(r.body.canUpload, true);
  const missing = await req('GET', '/dicom/patient/NOPE/context', RADG);
  assert.equal(missing.status, 404);
});

test('upload uncompressed DICOM with NO ids: study auto-created + linked', async () => {
  const buf = dicom.buildSyntheticDicom({ rows: 32, columns: 32, modality: 'CR',
    studyDescription: 'Chest X-Ray (Demo)' });
  const r = await req('POST', '/dicom/patient/' + PATIENT + '/upload',
    { ...RADG, form: uploadForm(buf, 'chest.dcm') });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.kind, 'dicom');
  assert.equal(r.body.createdStudy, true);
  assert.equal(r.body.patient.name, 'Ama Serwaa (Demo)');
  assert.match(r.body.study.label, /X-ray/);
  const row = await db.prepare('SELECT * FROM dicom_instances WHERE id=?').get(r.body.id);
  assert.equal(row.patient_id, PATIENT);
  assert.equal(row.study_id, r.body.study.id);
});

test('upload compressed DICOM to picked study by plain dropdown value', async () => {
  const ctx = await req('GET', '/dicom/patient/' + PATIENT + '/context', RADG);
  assert.equal(ctx.body.studies.length, 1);
  const studyId = ctx.body.studies[0].id;
  const buf = dicom.buildEncapsulatedDicom({
    transferSyntax: '1.2.840.10008.1.2.4.50', bitsAllocated: 8,
    rows: 64, columns: 64, modality: 'CT', studyDescription: 'Chest CT (Demo)'
  }, [jpegBytes(64, 64)]);
  const r = await req('POST', '/dicom/patient/' + PATIENT + '/upload',
    { ...RADG, form: uploadForm(buf, 'ct.dcm', { studyId }) });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.createdStudy, false);
  assert.equal(r.body.supported, true);
  const pixels = await req('GET', '/dicom/instances/' + r.body.id + '/pixels', RADIOLOGIST);
  assert.equal(pixels.status, 200);
  assert.equal(pixels.body.rows, 64);
});

test('upload JPEG lands in same gallery; radiologist study sync sees all', async () => {
  const r = await req('POST', '/dicom/patient/' + PATIENT + '/upload',
    { ...RADG, form: uploadForm(jpegBytes(48, 48), 'xray.jpg') });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.kind, 'image');
  const ctx = await req('GET', '/dicom/patient/' + PATIENT + '/context', RADIOLOGIST);
  assert.equal(ctx.body.gallery.length, 3);
  assert.deepEqual(ctx.body.gallery.map(g => g.kind).sort(), ['dicom', 'dicom', 'image']);
  const detail = await req('GET', '/imaging/studies/' + r.body.study.id, RADIOLOGIST);
  assert.equal(detail.status, 200);
  assert.equal((detail.body.gallery || []).length, 3, 'radiologist gallery synced');
});

test('new study from dropdown + wrong-patient study rejected + bad file 415', async () => {
  const r = await req('POST', '/dicom/patient/' + PATIENT + '/upload',
    { ...RADG, form: uploadForm(jpegBytes(16, 16), 'knee.jpg',
      { studyId: '__new', studyDescription: 'Knee X-Ray (Demo)', modality: 'XR' }) });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.createdStudy, true);
  assert.match(r.body.study.label, /Knee X-Ray/);
  const bad = await req('POST', '/dicom/patient/' + PATIENT + '/upload',
    { ...RADG, form: uploadForm(Buffer.from('not an image'), 'notes.txt') });
  assert.equal(bad.status, 415);
  const wrong = await req('POST', '/dicom/patient/' + PATIENT + '/upload',
    { ...RADG, form: uploadForm(jpegBytes(8, 8), 'x.jpg', { studyId: 'IMG-NOPE' }) });
  assert.equal(wrong.status, 400);
});

test('viewer page is patient-first: banner, drop zone, IDs collapsed', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'dicom-viewer.html'), 'utf8');
  assert.match(html, /patientBanner/);
  assert.match(html, /dropZone/);
  assert.match(html, /Tap here or drop files to upload/);
  assert.match(html, /Which study does this image belong to/);
  assert.match(html, /<details class="advanced">/);
  assert.doesNotMatch(html, /Patient ID \(optional\)/);
  const list = fs.readFileSync(path.join(__dirname, '..', '..', 'shared/pages/patient-registration.js'), 'utf8');
  // v8.9.21 (Jacob): DICOM button removed from Register Patient page;
  // viewer stays reachable via sidebar/radiographer/radiologist.
  assert.doesNotMatch(list, /dicom-viewer\.html\?patientId=/);
  const sw = fs.readFileSync(path.join(__dirname, '..', '..', 'service-worker.js'), 'utf8');
  assert.ok(sw.includes('labcore-v8.9.52'));
});
