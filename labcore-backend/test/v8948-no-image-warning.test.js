// v8.9.49 — images optional, warn when none attached (Jacob, 2027-01-02).
// Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const root = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8948-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8948.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
const db = require('../db');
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
    }
  }
};
const app = express();
app.use(express.json());
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/activity', require('../routes/activity'));
app.use('/api/encounters', require('../routes/encounters'));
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
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0 fictional image'), Buffer.from([0xff, 0xd9])]);
const PDF = Buffer.from('%PDF-1.4\n% fictional report attachment\n%%EOF\n');
const RAD = { role: 'radiographer', user: 'radg-48', name: 'Rita Radiographer (Demo)' };
const DOC = { role: 'radiologist', user: 'rad-48', name: 'Dr Demo Radiologist' };
const SONO = { role: 'sonographer', user: 'sono-48', name: 'Sue Sonographer (Demo)' };
const RECEP = { role: 'receptionist', user: 'recep-48', name: 'Ruth Reception (Demo)' };
let xrId; let usId;

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre', payEnforce: false }));
  for (const [id, name, role] of [[RAD.user, RAD.name, RAD.role], [DOC.user, DOC.name, DOC.role],
    [SONO.user, SONO.name, SONO.role], [RECEP.user, RECEP.name, RECEP.role],
    ['test-admin', 'Test admin', 'admin']]) {
    await db.prepare(`INSERT INTO staff (id, name, role, phone, pin_hash, status, created_at)
      VALUES (?, ?, ?, '', 'x', 'active', ?)`).run(id, name, role, now);
  }
  const encounter = { visitId: 'VIS-48', date: now.slice(0, 10), service: 'Diagnostic',
    status: 'Waiting', billing: [], orders: [] };
  const patient = { id: 'PAT-48', fullName: 'Demo Patient 48', dob: '1990-01-01',
    sex: 'Female', encounters: [encounter] };
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(patient.id, patient.fullName, patient.dob, patient.sex, now, now, JSON.stringify(patient));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, service, status, date, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run('VIS-48', patient.id, 'Diagnostic', 'Waiting', encounter.date, now, JSON.stringify(encounter));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('radiographer can send zero-image X-ray; acknowledgement audited', async () => {
  let r = await request('POST', '/imaging/studies', { ...RAD, body: {
    patientId: 'PAT-48', visitId: 'VIS-48', modality: 'XR', bodyPart: 'Chest',
    studyDescription: 'X-Ray Chest PA (Demo)', clinicalIndication: 'Demo' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  xrId = r.body.id;
  assert.equal(r.body.imageCount, 0);
  r = await request('PUT', '/imaging/studies/' + xrId + '/safety-checklist', { ...RAD, body: {
    pregnancyStatus: 'not_pregnant', identityConfirmed: true, examConfirmed: true, shieldingUsed: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await request('PATCH', '/imaging/studies/' + xrId + '/status', { ...RAD, body: { status: 'Acquired' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await request('PATCH', '/imaging/studies/' + xrId + '/status', { ...RAD, body: {
    status: 'With Radiologist', noImageAcknowledged: true, noImageReason: 'Film held at machine (demo)' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.imageCount, 0);
  const audit = await db.prepare(
    "SELECT * FROM audit_log WHERE event = 'imaging.no_image_acknowledged'").all();
  assert.ok(audit.some(a => JSON.stringify(a).includes('sent_to_radiologist')));
});

test('report attachment does not count; radiologist signs/delivers zero-image with audit', async () => {
  let r = await request('POST', '/imaging/studies/' + xrId + '/files', { ...DOC,
    form: uploadForm({ category: 'report' }, 'demo-report.pdf', PDF, 'application/pdf') });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await request('GET', '/imaging/studies/' + xrId, { ...DOC });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.study.imageCount, 0, 'PDF report attachment is not an image');
  // Radiologist remains view-only for images; radiographer cannot report.
  r = await request('POST', '/imaging/studies/' + xrId + '/files', { ...DOC,
    form: uploadForm({ category: 'image' }, 'x.jpg', JPEG, 'image/jpeg') });
  assert.equal(r.status, 403);
  r = await request('POST', '/imaging/studies/' + xrId + '/reports', { ...RAD,
    body: { findings: 'Nope', impression: 'Nope', release: true } });
  assert.equal(r.status, 403);
  r = await request('POST', '/imaging/studies/' + xrId + '/reports', { ...DOC, body: {
    clinicalHistory: 'Demo history.', technique: 'Demo technique.', findings: 'Demo findings.', impression: 'Demo impression.', richText: 'Demo findings. Demo impression.', release: true,
    noImageAcknowledged: true, noImageReason: 'Reported from film (demo)' } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  r = await request('POST', '/imaging/studies/' + xrId + '/delivered', { ...RECEP,
    body: { channel: 'print' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.imageCount, 0);
  const audit = await db.prepare(
    "SELECT * FROM audit_log WHERE event = 'imaging.no_image_acknowledged'").all();
  const text = JSON.stringify(audit);
  assert.ok(text.includes('signed_and_released'));
  assert.ok(text.includes('delivered'));
  r = await request('GET', '/encounters/diagnostic-imaging?limit=50', { ...RECEP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const row = (Array.isArray(r.body) ? r.body : []).find(x => x.id === xrId || x.studyId === xrId);
  assert.ok(row, 'diagnostic summary row');
  assert.equal(row.imageCount, 0);
});

test('upload clears count; deleting last image restores zero; sonographer signs zero-image', async () => {
  let r = await request('POST', '/imaging/studies', { ...SONO, body: {
    patientId: 'PAT-48', visitId: 'VIS-48', modality: 'US', bodyPart: 'Abdomen',
    studyDescription: 'Abdominal Ultrasound (Demo)', clinicalIndication: 'Demo' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  usId = r.body.id;
  r = await request('POST', '/imaging/studies/' + usId + '/files', { ...SONO,
    form: uploadForm({ category: 'image' }, 'us.jpg', JPEG, 'image/jpeg') });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const fileId = r.body.id || r.body.fileId;
  r = await request('GET', '/imaging/studies/' + usId, { ...SONO });
  assert.equal(r.body.study.imageCount, 1);
  r = await request('DELETE', '/imaging/studies/' + usId + '/files/' + fileId, { ...SONO });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await request('GET', '/imaging/studies/' + usId, { ...SONO });
  assert.equal(r.body.study.imageCount, 0, 'warning returns after last image deleted');
  r = await request('POST', '/imaging/studies/' + usId + '/reports', { ...SONO, body: {
    clinicalHistory: 'Demo history.', technique: 'Demo technique.', findings: 'Demo scan findings.', impression: 'Demo scan impression.', richText: 'Demo scan findings.', release: true,
    noImageAcknowledged: true } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
});

test('warning surfaces, modal choices, patient print exclusion, version', () => {
  const sync = read('shared/labcore-imaging-sync.js');
  assert.ok(sync.includes('No image attached'));
  assert.ok(sync.includes('confirmNoImage'));
  assert.ok(sync.includes('Reason (optional)'));
  assert.ok(read('radiographer.html').includes('Send without image'));
  assert.ok(!read('radiographer.html').includes('Upload at least one image first'));
  assert.ok(read('radiologist-console.html').includes('Request more images'));
  assert.ok(read('radiologist-console.html').includes('report with caution'));
  assert.ok(read('sonographer.html').includes('Continue without image'));
  assert.ok(read('requests.html').includes('data-no-image-badge'));
  assert.ok(read('shared/labcore-report-centre.js').includes('not printed on the patient report'));
  assert.ok(read('results-ready.html').includes('noImageBadge'));
  assert.ok(read('diagnostic-reports.html').includes('noImageBadge'));
  assert.ok(read('dashboard.html').includes('No image attached'));
  assert.ok(!read('shared/labcore-imaging-print.js').includes('No image attached'),
    'patient print/PDF/Word carries no internal warning');
  assert.ok(read('service-worker.js').includes('labcore-v8.9.52'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.52"));
  assert.equal(JSON.parse(read('package.json')).version, '8.9.52');
});

test('thermal labels print at actual mm size, not A4 (Jacob addition)', () => {
  const designer = read('label-designer.html');
  const labels = read('shared/labcore-labels.js');
  for (const preset of ['50x25', '50x30', '40x25', '38x25', '30x20', '58x40', '80x50', 'custom', 'a4sheet']) {
    assert.ok(labels.includes("'" + preset + "'"), preset);
  }
  assert.ok(designer.includes("'@page { size: ' + d.widthMm + 'mm ' + d.heightMm + 'mm; margin: 0; }'"));
  assert.ok(!designer.includes('@page{size:A4;margin:5mm}'), 'old forced A4 label page gone');
  assert.ok(designer.includes('one label per page'));
  assert.ok(designer.includes('Scale 100%'));
  assert.ok(designer.includes('Margins: None'));
  assert.ok(designer.includes('Headers and footers off'));
  assert.ok(designer.includes('Actual size (100%)'));
  assert.ok(designer.includes('tplOrientation') && designer.includes('tplGap') &&
    designer.includes('tplInset') && designer.includes('tplFontScale') &&
    designer.includes('tplBarcodeScale'));
  assert.ok(labels.includes('lcLabelSaveFacilityTemplate'));
  assert.ok(read('settings.html').includes('Default specimen label size (thermal)'));
  assert.ok(read('dashboard.html').includes('Labels and receipts print at the size you choose'));
});

test('receipt paper sizes are truthful and A4/A5 guidance is plain', () => {
  const receipts = read('shared/labcore-receipts.js');
  const settings = read('settings.html');
  const billing = read('billing.html');
  const income = read('income-list.html');
  const receiptsPage = read('receipts.html');
  for (const id of ['a4', 'a5', 'a6', '58mm', '80mm', 'custom']) {
    assert.match(receipts, new RegExp("'" + id + "':"), id + ' preset');
    assert.ok(billing.includes('value="' + id + '"'), 'Billing offers ' + id);
    assert.ok(settings.includes('value="' + id + '"'), 'Settings default offers ' + id);
  }
  assert.match(receipts, /'a5':\s+\{ label: 'A5 \(148 × 210mm\) — one person', widthMm: 148, heightMm: 210/);
  assert.ok(receipts.indexOf("'a4':") < receipts.indexOf("'a5':") && receipts.indexOf("'a5':") < receipts.indexOf("'a6':") && receipts.indexOf("'a6':") < receipts.indexOf("'58mm':"), 'A4/A5/A6 first');
  assert.match(receipts, /Printing on A4 paper\? Choose A4 — no A5 printer setup is needed/);
  assert.match(receipts, /Only choose A5 when A5 paper is loaded/);
  assert.match(receipts, /Scale 100%, Margins None, Headers\/footers off/);
  assert.match(settings, /no A5 printer setup is needed/);
  assert.match(billing, /lcBindReceiptPaperControls\('receiptPaper'/);
  assert.match(billing, /lcReceiptPaperControlsHTML\('modalPaper'\)/);
  assert.match(income, /lcReceiptPaperControlsHTML\(\s*'ppPaper'\)|lcReceiptPaperControlsHTML\('ppPaper'\)/);
  assert.match(receiptsPage, /lcReceiptPaperControlsHTML\('reprintPaper'\)/);
  assert.match(receipts, /measured receipt length/);
});
