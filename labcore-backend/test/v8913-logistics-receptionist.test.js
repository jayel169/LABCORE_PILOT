// v8913-logistics-receptionist.test.js — Jacob's laptop screenshots:
// LIZZY (Receptionist) opened Reports & Analytics -> Logistics and got
// "Could not load logistics: Cannot read properties of undefined
// (reading 'length')", plus duplicate/old export controls.
// Root cause: the logistics payload's service breakdown was named
// `byService`, and money-policy strips every `byService` key as
// commission data — so receptionists received the payload with that
// array deleted and the page crashed reading its length. Admins were
// unaffected. Renamed to byServiceType; commission stays admin-only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8913-lg-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8913-lg.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: 'test-' + role, name: 'Test ' + role + ' (Demo)', role };
      next();
    }
  })
};
require('express-async-errors');
const app = express();
app.use(express.json());
app.use('/api/analytics', require('../routes/analytics'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server; let baseUrl;
const today = new Date().toISOString().slice(0, 10);
const weekAgo = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  const enc = {
    visitId: 'VIS-8913-LG', date: today, service: 'Laboratory', status: 'Waiting',
    amountPaid: 60,
    billing: [{ item: 'Full Blood Count (FBC)', category: 'labTests', amount: 60 }],
    orders: [{ id: 'ORD-8913-LG', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' }]
  };
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run('PAT-8913-LG', 'Demo Logistics (Fictional)', '1990-01-01', 'Female', now, now,
      JSON.stringify({ fullName: 'Demo Logistics (Fictional)', encounters: [enc] }));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run('VIS-8913-LG', 'PAT-8913-LG', today, 'Laboratory', 'Waiting', now, JSON.stringify(enc));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

async function logistics(role, from, to) {
  const res = await fetch(`${baseUrl}/api/analytics/logistics?from=${from}&to=${to}`,
    { headers: { 'x-test-role': role } });
  return { status: res.status, body: await res.json() };
}

test('logistics loads for receptionist: byServiceType present, commission hidden', async () => {
  for (const [from, to] of [[weekAgo, today], [today, today]]) {
    const r = await logistics('receptionist', from, to);
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.byServiceType), 'service breakdown survives money-policy');
    assert.equal(r.body.byService, undefined, 'no strippable byService key');
    assert.equal(r.body.commission, null, 'commission hidden for receptionist');
    for (const k of ['byDay', 'byDoctor', 'byDepartment', 'byLabTest', 'byImagingStudy',
      'byPriority', 'byModality', 'bySpecimenType', 'byReferralSource', 'byDayOfWeek',
      'byAgeGroup', 'bySex', 'byPayerType', 'byPaymentMethod']) {
      assert.ok(Array.isArray(r.body[k]), k + ' is an array');
    }
    assert.equal(r.body.totals.encounters, 1);
  }
  const admin = await logistics('admin', weekAgo, today);
  assert.equal(admin.status, 200);
  assert.ok(Array.isArray(admin.body.byServiceType));
  assert.ok(admin.body.commission, 'admin still sees commission');
});

test('analytics page: one Export, plain logistics error with retry', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'reports.html'), 'utf8');
  const pane = html.slice(html.indexOf('id="pane-logistics"'), html.indexOf('LOGISTICS TAB'));
  assert.ok(!pane.includes('lgExport(event)'), 'no duplicate Export inside Logistics pane');
  assert.equal((html.match(/>Export</g) || []).length, 1, 'exactly one Export button on Analytics');
  assert.ok(!html.includes('Excel (.xlsx)'), 'no old format dropdown');
  assert.ok(html.includes('Could not load logistics for this period'), 'plain error message');
  assert.ok(!html.includes("Could not load logistics: ' + lgEsc(e.message)"),
    'raw JS error never shown to user');
  assert.ok(html.includes('d.byServiceType'), 'frontend reads renamed field');
});
