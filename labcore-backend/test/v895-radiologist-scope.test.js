// v895-radiologist-scope.test.js — Jacob: radiologist DICOM view-only,
// radiologist only claims (assignment is radiographer's). Fictional data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v895-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v895.sqlite');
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

let server; let baseUrl;
const RADG = { role: 'radiographer', user: 'staff-radg-895', name: 'Rita Radiographer (Demo)' };
const DOC1 = { role: 'radiologist', user: 'staff-rad-895-1', name: 'Dr One (Demo)' };
const DOC2 = { role: 'radiologist', user: 'staff-rad-895-2', name: 'Dr Two (Demo)' };
const SONO = { role: 'sonographer', user: 'staff-sono-895', name: 'Sue Sonographer (Demo)' };
const ADMIN = { role: 'admin', user: 'test-admin', name: 'Test admin' };
const PATIENT = 'PAT-V895-1'; const VISIT = 'VIS-V895-1';
let studyId;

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
function form(buffer, filename, fields) {
  const f = new FormData();
  f.append('file', new Blob([buffer]), filename);
  for (const [k, v] of Object.entries(fields || {})) f.append(k, v);
  return f;
}
function jpeg() {
  const j = require('jpeg-js');
  const rgba = Buffer.alloc(16 * 16 * 4, 200);
  return j.encode({ width: 16, height: 16, data: rgba }, 90).data;
}

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  for (const [id, name, role] of [
    [RADG.user, RADG.name, 'radiographer'], [DOC1.user, DOC1.name, 'radiologist'],
    [DOC2.user, DOC2.name, 'radiologist'], [SONO.user, SONO.name, 'sonographer'],
    ['test-admin', 'Test admin', 'admin']]) {
    await db.prepare(`INSERT INTO staff (id, name, role, phone, pin_hash, status, created_at)
      VALUES (?, ?, ?, '', 'x', 'active', ?)`).run(id, name, role, now);
  }
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, data_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(PATIENT, 'Ama Serwaa (Demo)', '1992-03-04', 'Female',
      JSON.stringify({ id: PATIENT, encounters: [{ visitId: VISIT, orders: [] }] }), now, now);
  await db.prepare(`INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json)
    VALUES (?,?,?,?,?,?,?)`).run(VISIT, PATIENT, now.slice(0, 10), 'Radiology', 'Waiting', now, '{}');
  studyId = 'IMG-V895-1';
  await db.prepare(`INSERT INTO imaging_studies
    (id, patient_id, visit_id, modality, study_description, priority, status, created_at, updated_at)
    VALUES (?,?,?,'XR','Chest X-Ray (Demo)','Routine','Acquired',?,?)`)
    .run(studyId, PATIENT, VISIT, now, now);
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('radiologist DICOM upload 403 (patient + plain), radiographer/admin ok (v8.9.8 sonographer: no DICOM)', async () => {
  const buf = dicom.buildSyntheticDicom({ rows: 16, columns: 16, modality: 'CR' });
  let r = await req('POST', '/dicom/patient/' + PATIENT + '/upload',
    { ...DOC1, form: form(buf, 'a.dcm', { studyId }) });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  r = await req('POST', '/dicom/upload', { ...DOC1, form: form(buf, 'a.dcm', { studyId }) });
  assert.equal(r.status, 403);
  const ctx = await req('GET', '/dicom/patient/' + PATIENT + '/context', DOC1);
  assert.equal(ctx.status, 200);
  assert.equal(ctx.body.canUpload, false, 'radiologist context view-only');
  r = await req('POST', '/dicom/patient/' + PATIENT + '/upload',
    { ...RADG, form: form(buf, 'a.dcm', { studyId }) });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  const ctx2 = await req('GET', '/dicom/patient/' + PATIENT + '/context', RADG);
  assert.equal(ctx2.body.canUpload, true);
});

test('radiologist imaging image upload 403, report document allowed', async () => {
  let r = await req('POST', '/imaging/studies/' + studyId + '/files',
    { ...DOC1, form: form(jpeg(), 'x.jpg', { category: 'image' }) });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.error, 'radiologist_view_only');
  r = await req('POST', '/imaging/studies/' + studyId + '/files',
    { ...RADG, form: form(jpeg(), 'x.jpg', { category: 'image' }) });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body).slice(0, 300));
});

test('radiologist assign others/self/unassign 403; radiographer assigns; claim+release own', async () => {
  let r = await req('POST', '/dicom/studies/' + studyId + '/assign',
    { ...DOC1, body: { staffId: DOC2.user } });
  assert.equal(r.status, 403);
  r = await req('POST', '/dicom/studies/' + studyId + '/assign',
    { ...DOC1, body: { staffId: DOC1.user } });
  assert.equal(r.status, 403, 'self-assign is not a claim path');
  r = await req('POST', '/imaging/studies/' + studyId + '/assign',
    { ...DOC1, body: { radiologistId: DOC2.user } });
  assert.equal(r.status, 403);
  r = await req('GET', '/imaging/radiologists', DOC1);
  assert.equal(r.status, 403, 'no assign list for radiologist');

  r = await req('POST', '/imaging/studies/' + studyId + '/assign',
    { ...RADG, body: { radiologistId: DOC1.user } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

  r = await req('POST', '/imaging/studies/' + studyId + '/claim', { ...DOC1, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

  // other radiologist cannot release DOC1 claim
  r = await req('POST', '/imaging/studies/' + studyId + '/release-claim', { ...DOC2, body: {} });
  assert.equal(r.status, 403);
  // radiographer cannot change while claimed
  r = await req('POST', '/imaging/studies/' + studyId + '/assign',
    { ...RADG, body: { radiologistId: DOC2.user } });
  assert.equal(r.status, 409);
  // owner releases; assignment kept (radiographer-assigned), changeable again
  r = await req('POST', '/imaging/studies/' + studyId + '/release-claim', { ...DOC1, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.assignmentChange, 'released');
  r = await req('POST', '/imaging/studies/' + studyId + '/assign',
    { ...RADG, body: { radiologistId: DOC2.user } });
  assert.equal(r.status, 200, 'radiographer can reassign after release');
  const audit = await db.prepare(
    "SELECT COUNT(*) AS n FROM audit_log WHERE event='imaging.study.claim_released'").get();
  assert.ok(Number(audit.n) >= 1, 'release audited');
});

test('pages: radiologist view-only markers, no assign select for radiologist logic', async () => {
  const root = path.join(__dirname, '..', '..');
  const dicomPage = fs.readFileSync(path.join(root, 'dicom-viewer.html'), 'utf8');
  assert.match(dicomPage, /View only — radiologist/);
  assert.match(dicomPage, /canUploadDicom/);
  const consolePage = fs.readFileSync(path.join(root, 'radiologist-console.html'), 'utf8');
  assert.match(consolePage, /btnReleaseClaim/);
  assert.match(consolePage, /sel\.style\.display = isAdmin/);
  assert.match(consolePage, /role !== 'admin'\) \? ''/);
});
