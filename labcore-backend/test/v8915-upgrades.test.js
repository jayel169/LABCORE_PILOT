// v8915-upgrades.test.js — Jacob, 2026-12-29: "a little upgrades and
// updates" for LabCore Pilot. Custom-role notifications, dashboard
// Needs-attention aging queue, duplicate-patient warning, unsaved-
// changes protection (UI hooks asserted in source; behaviour proven in
// the browser verification). Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8915-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8915.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = {
        id: 'test-' + role, name: 'Test ' + role + ' (Demo)', role,
        effectiveRoles: (req.get('x-test-effective') || '').split(',').filter(Boolean)
      };
      next();
    }
  })
};
const notify = require('../utils/notify');
const dup = require('../utils/duplicate-patients');
const { buildNeedsAttention, ageLabel } = require('../utils/needs-attention');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/patients', require('../routes/patients'));
app.use('/api/activity', require('../routes/activity'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});
let server; let baseUrl;
async function request(method, route, { role = 'admin', effective = '', body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-test-role': role, 'x-test-effective': effective
    },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed };
}

const NOW = Date.now();
const iso = msAgo => new Date(NOW - msAgo).toISOString();
const H = 3600000; const D = 24 * H;

test.before(async () => {
  await db.ready;
  const staff = db.prepare(
    'INSERT INTO staff (id, name, role, pin_hash, status, created_at, sidebar_permissions_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?)');
  const now = iso(0);
  await staff.run('sci-1', 'Demo Scientist', 'scientist', 'x', 'active', now, null);
  await staff.run('rec-1', 'Demo Receptionist', 'receptionist', 'x', 'active', now, null);
  await staff.run('lab-custom', 'Demo Lab Assistant', 'custom:lab-assistant', 'x', 'active', now, null);
  await staff.run('front-custom', 'Demo Front Desk', 'custom:front-desk', 'x', 'active', now, null);
  // Lab-like custom role whose sidebar does NOT tick Result Entry.
  await staff.run('lab-restricted', 'Demo Restricted Lab', 'custom:lab-assistant', 'x', 'active', now,
    JSON.stringify(['dashboard.html', 'lab-reception.html']));
  await staff.run('inactive-custom', 'Demo Inactive', 'custom:lab-assistant', 'x', 'inactive', now, null);
  const role = db.prepare(
    'INSERT INTO custom_roles (id, slug, name, permissions_json, created_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?)');
  await role.run('cr-1', 'lab-assistant', 'Lab Assistant (Demo)',
    JSON.stringify(['lab.view', 'lab.results', 'lab.specimens']), now, now);
  await role.run('cr-2', 'front-desk', 'Front Desk (Demo)',
    JSON.stringify(['patients.register', 'billing.payments']), now, now);

  const patient = db.prepare(
    'INSERT INTO patients (id, full_name, dob, sex, mobile, status, created_at, updated_at, data_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  await patient.run('PAT-DEMO-1', 'Ama Serwaa', '1990-05-01', 'Female', '0244123456',
    'active', now, now, JSON.stringify({
      fullName: 'Ama Serwaa',
      encounters: [{
        visitId: 'VIS-DEMO-1', date: iso(9 * D).slice(0, 10),
        billing: [{ item: 'FBC', amount: 100 }], amountPaid: 40
      }]
    }));
  await patient.run('PAT-DEMO-2', 'Kwame Mensah', '1985-01-15', 'Male', '+233 20 765 4321',
    'active', now, now, JSON.stringify({ fullName: 'Kwame Mensah', encounters: [] }));

  const enc = db.prepare(
    'INSERT INTO encounters (visit_id, patient_id, date, status, created_at, data_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?)');
  await enc.run('VIS-DEMO-1', 'PAT-DEMO-1', iso(9 * D).slice(0, 10), 'Waiting', iso(9 * D), '{}');
  await enc.run('VIS-DEMO-2', 'PAT-DEMO-2', iso(2 * D).slice(0, 10), 'Waiting', iso(2 * D), '{}');

  const order = db.prepare(
    'INSERT INTO orders (id, encounter_id, patient_id, type, item, status, result_status, ' +
    'specimen_id, ordered_at, entered_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  // Awaiting specimen for 3h20m; panel TAT 2h -> overdue.
  await order.run('ORD-DEMO-1', 'VIS-DEMO-1', 'PAT-DEMO-1', 'Laboratory', 'FBC',
    'Pending', 'Pending', null, iso(3 * H + 20 * 60000), null, '{}');
  // Awaiting validation, entered 30h ago -> past global 24h TAT.
  await order.run('ORD-DEMO-2', 'VIS-DEMO-2', 'PAT-DEMO-2', 'Laboratory', 'LFT',
    'Awaiting Validation', 'Awaiting Validation', 'SPEC-DEMO-2', iso(32 * H), iso(30 * H), '{}');
  await db.prepare(
    'INSERT INTO tat_targets (panel, target_hours, updated_at, updated_by) VALUES (?, ?, ?, ?)'
  ).run('FBC', 2, now, 'Demo');

  await db.prepare(
    'INSERT INTO imaging_studies (id, patient_id, visit_id, modality, study_description, ' +
    'status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('STU-DEMO-1', 'PAT-DEMO-2', 'VIS-DEMO-2', 'XR', 'Chest PA', 'Acquired',
    iso(50 * H), iso(50 * H));

  await new Promise(resolve => { server = app.listen(0, resolve); });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('custom-role staff get role notifications by effective permissions', async () => {
  const req = { user: { id: 'admin-1', name: 'Demo Admin', role: 'admin' } };
  const lab = await notify.notifyRoles(req, ['scientist'], {
    kind: 'lab-order', title: 'Specimen to take', body: 'Demo',
    link: 'lab-reception.html?patientId=PAT-DEMO-1&visitId=VIS-DEMO-1',
    dedupeKey: 'v8915:lab:1'
  });
  assert.ok(lab.recipientIds.includes('sci-1'), 'main scientist still notified');
  assert.ok(lab.recipientIds.includes('lab-custom'), 'lab-like custom role notified');
  assert.ok(lab.recipientIds.includes('lab-restricted'),
    'restricted custom role ticked lab-reception, so notified');
  assert.ok(!lab.recipientIds.includes('front-custom'), 'front-desk custom role not notified for lab');
  assert.ok(!lab.recipientIds.includes('inactive-custom'), 'inactive custom staff skipped');

  const validation = await notify.notifyRoles(req, ['scientist'], {
    kind: 'validation', title: 'Awaiting validation', body: 'Demo',
    link: 'result-entry.html?patientId=PAT-DEMO-2&visitId=VIS-DEMO-2',
    dedupeKey: 'v8915:validation:1'
  });
  assert.ok(validation.recipientIds.includes('lab-custom'));
  assert.ok(!validation.recipientIds.includes('lab-restricted'),
    'no leak: Result Entry unticked for restricted custom role');

  const front = await notify.notifyRoles(req, ['receptionist'], {
    kind: 'result-ready', title: 'Result ready', body: 'Demo',
    link: 'results-ready.html?open=VIS-DEMO-1',
    dedupeKey: 'v8915:front:1'
  });
  assert.ok(front.recipientIds.includes('rec-1'));
  assert.ok(front.recipientIds.includes('front-custom'), 'reception-like custom role notified');
  assert.ok(!front.recipientIds.includes('lab-custom'));

  // Dedupe still applies to custom recipients.
  const again = await notify.notifyRoles(req, ['scientist'], {
    kind: 'lab-order', title: 'Specimen to take', body: 'Demo',
    link: 'lab-reception.html?patientId=PAT-DEMO-1&visitId=VIS-DEMO-1',
    dedupeKey: 'v8915:lab:1'
  });
  assert.equal(again.sent, 0);
  assert.ok(again.skippedDuplicates >= 3);
});

test('needs-attention queue: aging, overdue, oldest first, role-filtered', async () => {
  assert.equal(ageLabel(200), 'waiting 3h 20m');
  assert.equal(ageLabel(45), 'waiting 45m');
  assert.equal(ageLabel(50 * 60), 'waiting 2d 2h');

  const admin = await buildNeedsAttention({ id: 'a', role: 'admin' }, { now: NOW });
  const byKey = Object.fromEntries(admin.categories.map(c => [c.key, c]));
  assert.equal(byKey['specimen-waiting'].count, 1);
  assert.equal(byKey['specimen-waiting'].items[0].ageLabel, 'waiting 3h 20m');
  assert.equal(byKey['specimen-waiting'].items[0].overdue, true, 'past 2h panel TAT');
  assert.match(byKey['specimen-waiting'].items[0].link, /lab-reception\.html\?patientId=PAT-DEMO-1/);
  assert.equal(byKey['awaiting-validation'].count, 1);
  assert.equal(byKey['awaiting-validation'].items[0].overdue, true, 'past global TAT');
  assert.equal(byKey['unpaid-balance'].count, 1);
  assert.equal(byKey['unpaid-balance'].items[0].balance, 60);
  assert.equal(byKey['unpaid-balance'].items[0].overdue, true, '9-day balance in 7+ bucket');
  assert.match(byKey['unpaid-balance'].items[0].detail, /Part paid/);
  assert.equal(byKey['imaging-report'].count, 1);
  assert.match(byKey['imaging-report'].items[0].detail, /not assigned/);

  const scientist = await buildNeedsAttention({ id: 's', role: 'scientist' }, { now: NOW });
  assert.deepEqual(scientist.categories.map(c => c.key),
    ['specimen-waiting', 'awaiting-validation', 'amendment-requests'],
    'scientist sees lab queue + amendment review (v8.9.44), no money/imaging');

  const receptionist = await buildNeedsAttention({ id: 'r', role: 'receptionist' }, { now: NOW });
  assert.deepEqual(receptionist.categories.map(c => c.key), ['unpaid-balance']);

  const customLab = await buildNeedsAttention(
    { id: 'c', role: 'custom:lab-assistant', effectiveRoles: ['scientist'] }, { now: NOW });
  assert.deepEqual(customLab.categories.map(c => c.key),
    ['specimen-waiting', 'awaiting-validation', 'amendment-requests'],
    'custom lab role sees lab queue + amendment review');

  const radiologist = await buildNeedsAttention({ id: 'rad', role: 'radiologist' }, { now: NOW });
  assert.deepEqual(radiologist.categories.map(c => c.key), ['imaging-report']);
  assert.match(radiologist.categories[0].items[0].link, /radiologist-console\.html/);

  const viaApi = await request('GET', '/api/activity/needs-attention', { role: 'scientist' });
  assert.equal(viaApi.status, 200);
  assert.equal(viaApi.body.total, 2);
});

test('duplicate-patient matching: Ghana phones, name+DOB, similar, same-name', () => {
  assert.equal(dup.normalizePhone('+233 24 412 3456'), '0244123456');
  assert.equal(dup.normalizePhone('233244123456'), '0244123456');
  assert.equal(dup.normalizePhone('244123456'), '0244123456');
  assert.equal(dup.normalizePhone('024-412-3456'), '0244123456');

  const rows = [
    { id: 'P1', full_name: 'Ama Serwaa', dob: '1990-05-01', sex: 'Female', mobile: '0244123456', status: 'active' },
    { id: 'P2', full_name: 'Kwame Mensah', dob: '1985-01-15', sex: 'Male', mobile: '+233207654321', status: 'active' },
    { id: 'P3', full_name: 'Ama Serwaa', dob: '2001-01-01', sex: 'Female', mobile: '0555000111', status: 'merged' }
  ];
  let m = dup.findDuplicates(
    { fullName: 'Serwaa Ama', dob: '1990-05-01', mobile: '+233244123456' }, rows);
  assert.equal(m.length, 1);
  assert.equal(m[0].id, 'P1');
  assert.equal(m[0].reason, 'same-phone');

  m = dup.findDuplicates(
    { fullName: 'Ama Serwaa', dob: '1990-05-01', mobile: '0599999999' }, rows);
  assert.equal(m[0].reason, 'name-and-dob');

  m = dup.findDuplicates(
    { fullName: 'Ama Serwaa', dob: '1995-01-01', mobile: '0599999999' }, rows);
  assert.equal(m.length, 1, 'merged record excluded');
  assert.equal(m[0].reason, 'same-name', 'same name alone only warns, never blocks');

  m = dup.findDuplicates(
    { fullName: 'Efua Boateng', dob: '1992-02-02', mobile: '0277777777' }, rows);
  assert.equal(m.length, 0);
});

test('duplicate-check endpoint + audited override', async () => {
  const check = await request('POST', '/api/patients/duplicate-check', {
    role: 'receptionist',
    body: { fullName: 'Ama Serwaa', dob: '1990-05-01', mobile: '+233 24 412 3456' }
  });
  assert.equal(check.status, 200);
  assert.equal(check.body.matches.length, 1);
  assert.equal(check.body.matches[0].id, 'PAT-DEMO-1');
  assert.equal(check.body.matches[0].reasonLabel, 'Same phone number');
  assert.ok(!('encounters' in check.body.matches[0]), 'summary only, no clinical detail');

  const none = await request('POST', '/api/patients/duplicate-check', {
    role: 'receptionist',
    body: { fullName: 'New Person', dob: '2000-01-01', mobile: '0266666666' }
  });
  assert.deepEqual(none.body.matches, []);

  const override = await request('POST', '/api/patients/duplicate-override', {
    role: 'receptionist',
    body: { fullName: 'Ama Serwaa', matchIds: ['PAT-DEMO-1'], reasons: ['same-phone'] }
  });
  assert.equal(override.status, 200);
  const audit = await db.prepare(
    "SELECT event FROM audit_log WHERE event = 'patient.duplicate_override'").all();
  assert.equal(audit.length, 1, 'override audited');
});

test('unsaved-changes hooks are wired in both editors', () => {
  const root = path.join(__dirname, '..', '..');
  const helper = fs.readFileSync(path.join(root, 'shared/labcore-unsaved.js'), 'utf8');
  assert.match(helper, /beforeunload/);
  assert.match(helper, /confirmDiscard/);
  assert.ok(!/localStorage|sessionStorage/.test(helper), 'nothing stored in browser storage');
  const resultEntry = fs.readFileSync(path.join(root, 'shared/pages/result-entry.js'), 'utf8');
  assert.match(resultEntry, /lcUnsaved\.guard\('result-entry'/);
  assert.match(resultEntry, /lcUnsaved\.confirmDiscard\('result-entry'\)/);
  assert.match(resultEntry, /lcUnsaved\.clear\('result-entry'\)/);
  const testConfig = fs.readFileSync(path.join(root, 'shared/pages/test-configuration.js'), 'utf8');
  assert.match(testConfig, /UNSAVED_SCOPES/);
  assert.match(testConfig, /lcUnsaved\.clear\('test-panel'\)/);
  assert.match(testConfig, /lcUnsaved\.clear\('reference-ranges'\)/);
  for (const page of ['result-entry.html', 'test-configuration.html']) {
    assert.match(fs.readFileSync(path.join(root, page), 'utf8'),
      /labcore-unsaved\.js\?v=8\.9\.50/, page + ' loads helper');
  }
  const dashboard = fs.readFileSync(path.join(root, 'dashboard.html'), 'utf8');
  assert.match(dashboard, /Needs attention/);
  assert.match(dashboard, /What's new in v8\.9\.50/);
  assert.match(dashboard, /\/activity\/needs-attention/);
});
