// v8.9.10 — Jacob: receptionist analytics + end-of-day access;
// no management/messaging (until live)/specimen-tracking for
// receptionist; referrals yes; no horizontal scroll on phone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8910-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8910.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req, _res, next) {
    const role = req.get('x-test-role') || 'admin';
    req.user = { id: 'test-' + role, name: 'Test ' + role, role };
    next();
  },
  requireRole(...roles) {
    return (req, res, next) => roles.includes(req.user.role)
      ? next() : res.status(403).json({ error: 'Forbidden' });
  },
  requireStepUp(req, _res, next) { next(); }
}};
const app = express();
app.use(express.json());
app.use('/api/analytics', require('../routes/analytics'));
app.use('/api/management', require('../routes/management-reports'));
app.use('/api/whatsapp', require('../routes/whatsapp'));
app.use('/api/email', require('../routes/email'));
app.use('/api/specimens', require('../routes/specimens'));
app.use('/api/referrals', require('../routes/referrals'));
app.use('/api/golive', require('../routes/golive'));
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
let server, baseUrl;
async function req(route, role) {
  const r = await fetch(baseUrl + route, { headers: { 'x-test-role': role } });
  let body = null; try { body = await r.json(); } catch (e) {}
  return { status: r.status, body };
}
const today = new Date().toISOString().slice(0, 10);
test.before(async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('receptionist analytics logistics + end-of-day allowed, commission hidden', async () => {
  const a = await req(`/analytics/logistics?from=${today}&to=${today}`, 'receptionist');
  assert.notEqual(a.status, 403, 'receptionist analytics allowed');
  if (a.status === 200) assert.equal(a.body.commission, null, 'commission admin-only');
  const d = await req(`/golive/day-close?date=${today}`, 'receptionist');
  assert.notEqual(d.status, 403, 'receptionist end-of-day allowed');
  const sci = await req(`/analytics/logistics?from=${today}&to=${today}`, 'scientist');
  assert.equal(sci.status, 200, 'v8.9.18 scientist own-department logistics');
  assert.deepEqual(sci.body.scope.departments, ['Laboratory']);
  assert.equal(JSON.stringify(sci.body).includes('totalBilled'), false, 'no revenue for scientist');
});

test('receptionist blocked: management, messaging until live, specimen tracking', async () => {
  assert.equal((await req('/management/summary', 'receptionist')).status, 403);
  assert.equal((await req('/whatsapp/status', 'receptionist')).status, 403, 'whatsapp in-progress hidden');
  assert.equal((await req('/email/status', 'receptionist')).status, 403, 'email in-progress hidden');
  assert.equal((await req('/specimens', 'receptionist')).status, 403);
  assert.notEqual((await req('/management/summary', 'admin')).status, 403);
  assert.notEqual((await req('/whatsapp/status', 'admin')).status, 403, 'admin sets up messaging');
  assert.notEqual((await req('/specimens', 'scientist')).status, 403);
});

test('receptionist referrals allowed', async () => {
  assert.notEqual((await req('/referrals', 'receptionist')).status, 403);
});

test('nav/page matrix + no-horizontal-scroll layer', () => {
  const root = path.join(__dirname, '..', '..');
  const nav = fs.readFileSync(path.join(root, 'shared', 'labcore-nav.js'), 'utf8');
  assert.ok(nav.includes("'referral-tracking.html',      'lab',  ['scientist', 'lab_manager', 'receptionist', 'admin']"));
  assert.ok(nav.includes("'specimen-tracking.html',      'lab',  ['scientist', 'lab_manager', 'nurse', 'admin']"));
  assert.ok(nav.includes("'admin-management.html', 'admin', ['admin', 'billing']"));
  assert.ok(nav.includes('data-messaging-link'), 'messaging nav gated on live');
  const reports = fs.readFileSync(path.join(root, 'reports.html'), 'utf8');
  assert.ok(reports.includes("receptionist: ['mine', 'logistics']"));
  const day = fs.readFileSync(path.join(root, 'day-close.html'), 'utf8');
  assert.ok(day.includes("['admin','billing','receptionist']"));
  const polish = fs.readFileSync(path.join(root, 'shared', 'labcore-polish.css'), 'utf8');
  assert.ok(polish.includes('v8.9.10 — no horizontal scrolling'));
  assert.ok(polish.includes('td::before'));
});
