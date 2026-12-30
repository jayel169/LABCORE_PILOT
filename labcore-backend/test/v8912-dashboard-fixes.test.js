// v8.9.12 Jacob screenshot fixes: billed-by-department must bucket each
// billing line (lab/scan), not the whole encounter under Other; receptionist
// dashboard shortcut must not offer Specimen Tracking; toasts above modals.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8912-dash-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8912-dash.sqlite');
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
const app = express();
app.use(express.json());
app.use('/api/activity', require('../routes/activity'));
let server; let baseUrl;
const today = new Date().toISOString().slice(0, 10);

test.before(async () => {
  await db.ready;
  const enc = {
    visitId: 'VIS-8912-DASH', date: today, service: 'Diagnostic Centre',
    amountPaid: 675,
    billing: [
      { item: 'Full Blood Count (FBC)', category: 'labTests', amount: 475 },
      { item: 'Chest X-Ray', category: 'Radiology', amount: 200 }
    ]
  };
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run('PAT-8912-DASH', 'Demo Patient (Fictional)', '1990-01-01', 'Female',
      new Date().toISOString(), new Date().toISOString(),
      JSON.stringify({ fullName: 'Demo Patient (Fictional)', encounters: [enc] }));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('billed breakdown categorises lab and scan lines, not Other', async () => {
  const res = await fetch(baseUrl + '/api/activity/money?period=today', { headers: { 'x-test-role': 'receptionist' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.billed.total, 675);
  assert.equal(body.billed.lab, 475);
  assert.equal(body.billed.scan, 200);
  assert.equal(body.billed.other, 0);
});

test('receptionist dashboard shortcuts: Referrals, no Specimen Tracking', () => {
  const dash = fs.readFileSync(path.join(__dirname, '..', '..', 'dashboard.html'), 'utf8');
  // v8.9.18: shortcuts are scope-based; front-desk scope gets
  // Referrals and never a Specimen Tracking shortcut.
  const m = dash.match(/if \(scope\.frontdesk\) \{([\s\S]*?)\n    \}/);
  assert.ok(m, 'front-desk shortcuts found');
  assert.ok(!m[1].includes('specimen-tracking'), 'no specimen tracking shortcut');
  assert.ok(m[1].includes('referral-tracking.html'), 'referrals shortcut present');
  assert.ok(!dash.includes('specimen-tracking.html'), 'no specimen tracking link anywhere on dashboard');
});

test('toast z-index above modal overlays', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', '..', 'shared', 'labcore-polish.css'), 'utf8');
  assert.ok(css.includes('#lc-notif-toasts') && css.includes('z-index: 2147482990 !important'));
  assert.ok(!/\.lc-toast-container[^{]*\{\s*z-index: 90/.test(css), 'old z-90 toast rule gone');
});
