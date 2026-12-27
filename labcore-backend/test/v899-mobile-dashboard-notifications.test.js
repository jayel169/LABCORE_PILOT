// v899 — Jacob live bugs: dashboard zeros (localStorage), analytics
// zeros, notification gaps (specimen received / awaiting validation /
// rejection), claim-release deep link, patients limit for dashboards.
// Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v899-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v899.sqlite');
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
    },
    requireStepUp(req, _res, next) { next(); }
  }
};
const app = express();
app.use(express.json());
app.use('/api/patients', require('../routes/patients'));
app.use('/api/encounters', require('../routes/encounters'));
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

let server, baseUrl;
async function request(method, route, { role = 'admin', user, name, body } = {}) {
  const headers = { 'x-test-role': role, 'x-test-user': user || 'test-' + role };
  if (name) headers['x-test-name'] = name;
  let payload;
  if (body != null) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(baseUrl + route, { method, headers, body: payload });
  let parsed = null; try { parsed = await r.json(); } catch (e) {}
  return { status: r.status, body: parsed };
}
const RECEP = { role: 'receptionist', user: 'u-rec-899', name: 'Ruth Reception (Demo)' };
const SCI1 = { role: 'scientist', user: 'u-sci1-899', name: 'Sam Scientist (Demo)' };
const SCI2 = { role: 'scientist', user: 'u-sci2-899', name: 'Sara Scientist (Demo)' };
async function notes(name, title) {
  const rows = await db.prepare('SELECT * FROM notifications WHERE staff_name=?').all(name);
  return title ? rows.filter(r => r.title === title) : rows;
}

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO settings (key,value) VALUES ('facility',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre', payEnforce: false, fourEyes: true }));
  for (const [id, name, role] of [
    [RECEP.user, RECEP.name, 'receptionist'],
    [SCI1.user, SCI1.name, 'scientist'],
    [SCI2.user, SCI2.name, 'scientist'],
    ['test-admin', 'Test admin', 'admin']
  ]) {
    await db.prepare(`INSERT INTO staff (id,name,role,phone,pin_hash,status,created_at)
      VALUES (?,?,?,'','x','active',?)`).run(id, name, role, now);
  }
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('dashboard/analytics read server, not localStorage patients', () => {
  const root = path.join(__dirname, '..', '..');
  const dash = fs.readFileSync(path.join(root, 'dashboard.html'), 'utf8');
  const analytics = fs.readFileSync(path.join(root, 'shared', 'labcore-analytics.js'), 'utf8');
  assert.ok(!dash.includes("localStorage.getItem('hms_patients_v3')"), 'dashboard no localStorage patients');
  assert.ok(dash.includes('lcApiGetPatients(5000)'), 'dashboard fetches server patients');
  assert.ok(!analytics.includes("localStorage.getItem('hms_patients_v3')"), 'analytics no localStorage patients');
  assert.ok(analytics.includes('analytics.refresh'), 'analytics refresh exposed');
  const polish = fs.readFileSync(path.join(root, 'shared', 'labcore-polish.css'), 'utf8');
  assert.ok(polish.includes('v8.9.9'), 'mobile layer present');
  const sync = fs.readFileSync(path.join(__dirname, '..', 'utils', 'imaging-sync.js'), 'utf8');
  assert.ok(sync.includes("buildLink('radiographer.html', { study: study.id })"), 'claim-release link uses study param');
});

test('validate flow: specimen + awaiting + result-ready notifications, dashboard data today', async () => {
  let r = await request('POST', '/patients', { ...RECEP, body: {
    id: 'PAT-V899-1', fullName: 'Efua Mensah (Demo)', dob: '1990-05-01', sex: 'Female',
    mobile: '0244000000', paymentType: 'Self-Pay',
    encounters: [{ visitId: 'VIS-V899-1', date: new Date().toISOString().slice(0, 10),
      service: 'Laboratory', department: 'Laboratory', priority: 'Routine',
      status: 'Waiting', locationType: 'Outpatient', billing: [],
      orders: [{ id: 'ORD-V899-FBC', type: 'Laboratory', item: 'Full Blood Count (FBC)',
        priority: 'Routine', status: 'Pending' }] }]
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.equal((await notes(SCI1.name, 'Specimen to take')).length, 1, 'scientist specimen-to-take');

  const today = new Date().toISOString();
  r = await request('PUT', '/encounters/VIS-V899-1/specimens', { ...RECEP, body: { orders: [{
    id: 'ORD-V899-FBC', specimenId: 'SPEC-V899-1', specimenType: 'Blood',
    specimenReceivedDate: today.slice(0, 10), specimenReceivedTime: today.slice(11, 16),
    container: 'EDTA' }] } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.equal((await notes(SCI1.name, 'Specimen received — ready to enter')).length, 1,
    'scientist specimen-received');

  r = await request('PUT', '/encounters/VIS-V899-1/orders/ORD-V899-FBC',
    { ...SCI1, body: { id: 'ORD-V899-FBC', resultStatus: 'Preliminary',
      results: { Hb: { value: '12.5', unit: 'g/dL' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  r = await request('PUT', '/encounters/VIS-V899-1/orders/ORD-V899-FBC',
    { ...SCI1, body: { id: 'ORD-V899-FBC', resultStatus: 'Awaiting Validation',
      results: { Hb: { value: '12.5', unit: 'g/dL' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.equal((await notes(SCI2.name, 'Awaiting validation: Full Blood Count (FBC)')).length, 1,
    'validator notified');
  assert.equal((await notes(SCI1.name, 'Awaiting validation: Full Blood Count (FBC)')).length, 0,
    'submitter not notified');

  r = await request('PUT', '/encounters/VIS-V899-1/orders/ORD-V899-FBC',
    { ...SCI2, body: { id: 'ORD-V899-FBC', resultStatus: 'Validated' } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.equal((await notes(RECEP.name, 'Result ready: Full Blood Count (FBC)')).length, 1,
    'receptionist result-ready');

  // Dashboard source: /patients?limit=5000 carries validated-today + TAT inputs
  r = await request('GET', '/patients?limit=5000', { role: 'admin' });
  assert.equal(r.status, 200);
  const order = r.body[0].encounters[0].orders[0];
  assert.equal(order.resultStatus || order.status, 'Validated');
  assert.ok(order.validatedAt, 'validatedAt present for dashboard/TAT');
  assert.equal(new Date(order.validatedAt).toDateString(), new Date().toDateString(),
    'validated today');
});
