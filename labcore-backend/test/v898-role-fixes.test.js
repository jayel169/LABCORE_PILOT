// v898-role-fixes.test.js — Jacob v8.9.8:
//  1) Sonographer has NO DICOM viewer: every /api/dicom route 403s
//     (context/instances/pixels/file/priors/measurements/worklist/
//     upload/claim). Own ultrasound study upload + report via
//     /api/imaging still works. Custom roles need imaging.view itself
//     for DICOM (imaging.upload/report alone do not open it).
//  2) Prices: admin + receptionist every category; v8.9.44 Lab
//     Scientist/Lab Manager add/update Laboratory only (no delete/
//     clear/other categories). Imaging creation by other roles saves
//     needsPricing and notifies admin+receptionist once (deduped).
// Real requireRole/requireStepUp + attachCustomRole; only requireAuth
// is stubbed (identity from headers). Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v898-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v898.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

const db = require('../db');
const customRoles = require('../utils/custom-roles');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    async requireAuth(req, _res, next) {
      req.user = {
        id: req.get('x-test-user') || 'staff-admin-898',
        name: req.get('x-test-name') || 'Ada Admin (Demo)',
        role: req.get('x-test-role') || 'admin',
        department: ''
      };
      req.sessionStepUpAt = req.get('x-step-up') === '1'
        ? new Date().toISOString() : null;
      await customRoles.attachCustomRole(db, req.user);
      next();
    }
  })
};

const app = express();
app.use(express.json());
app.use('/api/dicom', require('../routes/dicom'));
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/config', require('../routes/config'));
app.use('/api', require('../routes/misc')); // prices + panels

let server; let baseUrl;
const ADMIN = { role: 'admin', user: 'staff-admin-898', name: 'Ada Admin (Demo)' };
const RECEP = { role: 'receptionist', user: 'staff-recep-898', name: 'Ruth Reception (Demo)' };
const SONO = { role: 'sonographer', user: 'staff-sono-898', name: 'Sue Sonographer (Demo)' };
const RADG = { role: 'radiographer', user: 'staff-radg-898', name: 'Rita Radiographer (Demo)' };
const RADIOLOGIST = { role: 'radiologist', user: 'staff-rad-898', name: 'Dr Ray Radiologist (Demo)' };
const SCI = { role: 'scientist', user: 'staff-sci-898', name: 'Sam Scientist (Demo)' };
const PATIENT = 'PAT-V898-1'; const VISIT = 'VIS-V898-1'; const US_STUDY = 'IMG-V898-US';

async function req(method, route, { role = 'admin', user, name, body, form, stepUp } = {}) {
  const headers = { 'x-test-role': role, 'x-test-user': user || 'test-' + role };
  if (name) headers['x-test-name'] = name;
  if (stepUp) headers['x-step-up'] = '1';
  let payload;
  if (form) payload = form;
  else if (body != null) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const response = await fetch(baseUrl + route, { method, headers, body: payload });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) {}
  return { status: response.status, body: parsed };
}
function jpegForm() {
  const j = require('jpeg-js');
  const rgba = Buffer.alloc(16 * 16 * 4, 180);
  const buf = j.encode({ width: 16, height: 16, data: rgba }, 90).data;
  const f = new FormData();
  f.append('file', new Blob([buf], { type: 'image/jpeg' }), 'us-demo.jpg');
  f.append('category', 'image');
  return f;
}
async function priceNeededNotes() {
  return db.prepare(
    "SELECT * FROM notifications WHERE kind='price_needed' ORDER BY staff_name, title").all();
}

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  for (const [id, name, role] of [
    [ADMIN.user, ADMIN.name, 'admin'], [RECEP.user, RECEP.name, 'receptionist'],
    [SONO.user, SONO.name, 'sonographer'], [RADG.user, RADG.name, 'radiographer'],
    [RADIOLOGIST.user, RADIOLOGIST.name, 'radiologist'], [SCI.user, SCI.name, 'scientist']]) {
    await db.prepare(`INSERT INTO staff (id, name, role, phone, pin_hash, status, created_at)
      VALUES (?, ?, ?, '', 'x', 'active', ?)`).run(id, name, role, now);
  }
  for (const [slug, name, perms] of [
    ['upload-only-898', 'Upload Only 898', ['imaging.upload']],
    ['dicom-viewer-898', 'DICOM Viewer 898', ['imaging.view']],
    ['price-helper-898', 'Price Helper 898', ['prices.edit', 'patients.view']]]) {
    await db.prepare(`INSERT INTO custom_roles
      (id, slug, name, description, permissions_json, created_at, updated_at)
      VALUES (?, ?, ?, '', ?, ?, ?)`)
      .run('CR-' + slug, slug, name, JSON.stringify(perms), now, now);
  }
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, data_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(PATIENT, 'Ama Serwaa (Demo)', '1992-03-04', 'Female',
      JSON.stringify({ id: PATIENT, encounters: [{ visitId: VISIT, orders: [] }] }), now, now);
  await db.prepare(`INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json)
    VALUES (?,?,?,?,?,?,?)`).run(VISIT, PATIENT, now.slice(0, 10), 'Ultrasound', 'Waiting', now, '{}');
  await db.prepare(`INSERT INTO imaging_studies
    (id, patient_id, visit_id, modality, study_description, priority, status,
     performed_by_id, performed_by_name, created_at, updated_at)
    VALUES (?,?,?,'US','Demo Pelvic Ultrasound','Routine','Acquired',?,?,?,?)`)
    .run(US_STUDY, PATIENT, VISIT, SONO.user, SONO.name, now, now);
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('sonographer: every DICOM route 403; radiographer/radiologist/admin unchanged', async () => {
  const routes = [
    ['GET', '/dicom/patient/' + PATIENT + '/context'],
    ['GET', '/dicom/instances?studyId=' + US_STUDY],
    ['GET', '/dicom/instances/DICOM-DEMO-1'],
    ['GET', '/dicom/instances/DICOM-DEMO-1/pixels'],
    ['GET', '/dicom/instances/DICOM-DEMO-1/file'],
    ['GET', '/dicom/instances/DICOM-DEMO-1/priors'],
    ['GET', '/dicom/instances/DICOM-DEMO-1/measurements'],
    ['POST', '/dicom/instances/DICOM-DEMO-1/measurements'],
    ['PUT', '/dicom/instances/DICOM-DEMO-1/measurements/MEA-1'],
    ['DELETE', '/dicom/instances/DICOM-DEMO-1/measurements/MEA-1'],
    ['GET', '/dicom/worklist'],
    ['POST', '/dicom/upload'],
    ['POST', '/dicom/patient/' + PATIENT + '/upload'],
    ['POST', '/dicom/studies/' + US_STUDY + '/claim'],
    ['POST', '/dicom/studies/' + US_STUDY + '/release-claim'],
    ['POST', '/dicom/studies/' + US_STUDY + '/assign']
  ];
  for (const [method, route] of routes) {
    const r = await req(method, route, { ...SONO, body: method === 'GET' ? undefined : {} });
    assert.equal(r.status, 403, method + ' ' + route + ' -> ' + r.status);
    assert.equal(r.body.error, 'sonographer_no_dicom', method + ' ' + route);
  }
  // Unchanged for the DICOM roles.
  assert.equal((await req('GET', '/dicom/patient/' + PATIENT + '/context', RADG)).status, 200);
  assert.equal((await req('GET', '/dicom/instances?studyId=' + US_STUDY, RADIOLOGIST)).status, 200);
  assert.equal((await req('GET', '/dicom/worklist', ADMIN)).status, 200);
});

test('sonographer own imaging study upload + report still works', async () => {
  let r = await req('GET', '/imaging/studies/' + US_STUDY, SONO);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  r = await req('POST', '/imaging/studies/' + US_STUDY + '/files',
    { ...SONO, form: jpegForm() });
  assert.ok([200, 201].includes(r.status), 'own US upload: ' + JSON.stringify(r.body).slice(0, 200));
  r = await req('PUT', '/imaging/studies/' + US_STUDY + '/report-draft',
    { ...SONO, body: { findings: 'Demo findings (fictional).', impression: 'Demo impression.' } });
  assert.ok([200, 201].includes(r.status), 'own US report draft: ' + JSON.stringify(r.body).slice(0, 200));
});

test('custom roles: DICOM requires imaging.view itself', async () => {
  const uploadOnly = { role: 'custom:upload-only-898', user: 'staff-up-898', name: 'Uma Upload (Demo)' };
  let r = await req('GET', '/dicom/instances?studyId=' + US_STUDY, uploadOnly);
  assert.equal(r.status, 403, 'imaging.upload alone does not open DICOM');
  r = await req('POST', '/dicom/upload', { ...uploadOnly, body: {} });
  assert.equal(r.status, 403);
  const viewer = { role: 'custom:dicom-viewer-898', user: 'staff-view-898', name: 'Vera Viewer (Demo)' };
  r = await req('GET', '/dicom/instances?studyId=' + US_STUDY, viewer);
  assert.equal(r.status, 200, 'imaging.view opens DICOM');
  r = await req('POST', '/dicom/upload', { ...viewer, body: {} });
  assert.equal(r.status, 403, 'view-only still cannot upload');
});

test('prices v8.9.44: scientist lab add/update only; delete/clear/other categories blocked', async () => {
  const key = 'Demo Price Item 898';
  const path = '/prices/labTests/' + encodeURIComponent(key);
  // Receptionist creates; admin edits.
  let r = await req('PUT', path, { ...RECEP, stepUp: true, body: { name: key, price: 40 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await req('PUT', path, { ...ADMIN, stepUp: true, body: { name: key, price: 45 } });
  assert.equal(r.status, 200);
  // Everyone can view.
  for (const who of [ADMIN, RECEP, SCI, RADG, SONO, RADIOLOGIST]) {
    r = await req('GET', '/prices', who);
    assert.equal(r.status, 200, who.role + ' views prices');
    assert.equal(r.body.labTests[key].price, 45);
  }
  // Scientist updates the Laboratory price (step-up), but cannot
  // delete/clear or touch imaging; imaging roles + custom helper
  // cannot write/delete/clear anything.
  r = await req('PUT', path, { ...SCI, stepUp: true, body: { name: key, price: 45 } });
  assert.equal(r.status, 200, 'scientist updates lab price');
  r = await req('PUT', '/prices/imaging/' + encodeURIComponent(key),
    { ...SCI, stepUp: true, body: { name: key, price: 1 } });
  assert.equal(r.status, 403, 'scientist imaging price blocked');
  assert.match(r.body.message, /Laboratory prices only/);
  r = await req('DELETE', path, { ...SCI, stepUp: true });
  assert.equal(r.status, 403, 'scientist delete blocked');
  r = await req('POST', '/prices/clear-all',
    { ...SCI, stepUp: true, body: { confirm: 'CLEAR PRICES' } });
  assert.equal(r.status, 403, 'scientist clear blocked');
  const helper = { role: 'custom:price-helper-898', user: 'staff-help-898', name: 'Hana Helper (Demo)' };
  for (const who of [RADG, SONO, RADIOLOGIST, helper]) {
    r = await req('PUT', path, { ...who, body: { name: key, price: 1 } });
    assert.equal(r.status, 403, who.role + ' PUT price');
    assert.equal(r.body.error, 'price_edit_not_allowed');
    r = await req('DELETE', path, who);
    assert.equal(r.status, 403, who.role + ' DELETE price');
    r = await req('POST', '/prices/clear-all',
      { ...who, stepUp: true, body: { confirm: 'CLEAR PRICES' } });
    assert.equal(r.status, 403, who.role + ' clear prices');
    r = await req('POST', '/prices/sync',
      { ...who, body: { labTests: { 'Sync Sneak 898': { name: 'Sync Sneak 898', price: 9 } } } });
    assert.equal(r.status, 200, who.role + ' sync loads');
    assert.equal(r.body.inserted, 0, who.role + ' sync inserts nothing');
  }
  // Receptionist sync inserts; receptionist delete works; audit kept.
  // v8.9.29 (H4): sync inserts need step-up (+ approval path) like PUT.
  r = await req('POST', '/prices/sync',
    { ...RECEP, body: { labTests: { 'Sync Sneak 898': { name: 'Sync Sneak 898', price: 9 } } } });
  assert.equal(r.status, 403, 'sync insert without step-up refused');
  r = await req('POST', '/prices/sync',
    { ...RECEP, stepUp: true, body: { labTests: { 'Sync Sneak 898': { name: 'Sync Sneak 898', price: 9 } } } });
  assert.equal(r.body.inserted, 1);
  r = await req('DELETE', '/prices/labTests/' + encodeURIComponent('Sync Sneak 898'), { ...RECEP, stepUp: true });
  assert.equal(r.status, 200, 'receptionist deletes price');
  const audit = await db.prepare(
    "SELECT COUNT(*) AS n FROM audit_log WHERE event IN ('price.changed','price.deleted')").get();
  assert.ok(Number(audit.n) >= 3, 'price changes audited');
  // Clear-all: receptionist allowed (step-up + confirm), on a throwaway
  // check that the gate passes — use wrong confirm to avoid wiping data.
  r = await req('POST', '/prices/clear-all', { ...RECEP, stepUp: true, body: { confirm: 'no' } });
  assert.equal(r.status, 400, 'receptionist passes clear gate, confirm still required');
  r = await req('POST', '/prices/clear-all', { ...RECEP, body: { confirm: 'CLEAR PRICES' } });
  assert.equal(r.status, 403, 'clear still needs step-up');
  assert.equal(r.body.error, 'step_up_required');
});

test('imaging exam by sonographer/radiographer: no price written, needsPricing + notify deduped; receptionist price syncs', async () => {
  let r = await req('POST', '/imaging/procedures',
    { ...SONO, body: { name: 'Demo Obstetric Ultrasound 898', modality: 'US', code: 'US-898', price: 300 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.price, null);
  assert.equal(r.body.needsPricing, true);
  assert.equal(r.body.priceIgnored, true);
  r = await req('POST', '/imaging/procedures',
    { ...RADG, body: { name: 'Demo Chest X-Ray 898', modality: 'XR', code: 'XR-898', price: 150 } });
  assert.equal(r.status, 201);
  assert.equal(r.body.needsPricing, true);
  assert.equal(r.body.price, null);

  let prices = await req('GET', '/prices', ADMIN);
  assert.equal(prices.body.imaging['Demo Obstetric Ultrasound 898'], undefined);
  assert.equal(prices.body.imaging['Demo Chest X-Ray 898'], undefined);

  // Admin + receptionist each notified once per exam, deep-linked.
  let notes = await priceNeededNotes();
  const usNotes = notes.filter(n => n.title.includes('Demo Obstetric Ultrasound 898'));
  assert.deepEqual(usNotes.map(n => n.staff_name).sort(), [ADMIN.name, RECEP.name].sort());
  assert.match(usNotes[0].link, /^\/price-management\.html\?category=imaging&item=/);
  // Re-saving the same unpriced exam does not re-notify (dedupe).
  r = await req('POST', '/imaging/procedures',
    { ...SONO, body: { name: 'Demo Obstetric Ultrasound 898', modality: 'US', price: 999 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.needsPricing, true);
  notes = await priceNeededNotes();
  assert.equal(notes.filter(n => n.title.includes('Demo Obstetric Ultrasound 898')).length, 2,
    'deduped: still one per admin/receptionist');

  // Receptionist sets the price via the catalogue; it syncs to prices.
  r = await req('POST', '/imaging/procedures',
    { ...RECEP, body: { name: 'Demo Obstetric Ultrasound 898', modality: 'US', price: 300 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.price, 300);
  assert.equal(r.body.needsPricing, false);
  prices = await req('GET', '/prices', SONO);
  assert.equal(prices.body.imaging['Demo Obstetric Ultrasound 898'].price, 300);
  // Sonographer cannot change it afterwards.
  r = await req('POST', '/imaging/procedures',
    { ...SONO, body: { name: 'Demo Obstetric Ultrasound 898', modality: 'US', price: 1 } });
  assert.equal(r.body.price, 300, 'existing price kept');
  assert.equal(r.body.priceIgnored, true);
});

test('lab panel by scientist: v8.9.44 scientist price writes; unpriced notifies lab editors', async () => {
  // Unpriced panel: needsPricing + notify admin/receptionist/scientists.
  let r = await req('PUT', '/config/panels/PANEL-V898B',
    { ...SCI, body: { id: 'PANEL-V898B', name: 'Demo Unpriced Panel 898', code: 'UNP898', tests: [{ name: 'Urea' }] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.needsPricing, true);
  let notes = await priceNeededNotes();
  const panelNotes = notes.filter(n => n.title.includes('Demo Unpriced Panel 898'));
  assert.ok(panelNotes.length >= 2, 'admin/receptionist notified');
  assert.match(panelNotes[0].body || '', /Lab Scientist or Lab Manager can do this/);
  assert.match(panelNotes[0].link, /^\/price-management\.html\?category=labTests&item=/);

  // Scientist panel save carrying a Laboratory price writes it.
  r = await req('PUT', '/config/panels/PANEL-V898',
    { ...SCI, body: { id: 'PANEL-V898', name: 'Demo Renal Panel 898', code: 'REN898', price: 500, tests: [{ name: 'Urea' }] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.needsPricing, false);
  assert.equal(r.body.priceIgnored, false);
  let prices = await req('GET', '/prices', RECEP);
  assert.equal(prices.body.labTests['Demo Renal Panel 898'].price, 500);
  // Scientist can update the Laboratory price too.
  r = await req('PUT', '/panels/PANEL-V898',
    { ...SCI, body: { id: 'PANEL-V898', name: 'Demo Renal Panel 898', code: 'REN898', price: 450, tests: [{ name: 'Urea' }] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.priceIgnored, false);
  prices = await req('GET', '/prices', ADMIN);
  assert.equal(prices.body.labTests['Demo Renal Panel 898'].price, 450);
});
