// LabCore Pilot v8.5.1 — step-up confirmation for staff saving.
// Jacob's live bug: saving a new staff member showed "Please re-enter your
// password to confirm this sensitive action" with no way to confirm, because
// the staff UI never called the step-up flow. The shared API layer now shows
// a password modal on 403 step_up_required and retries once; this suite pins
// the server contract that flow depends on, with fictional demo data only:
//   - non-admin staff create without step-up
//   - admin create/promote/reset-PIN blocked until step-up, then succeed
//   - wrong step-up password: clear 401, nothing saved
//   - step-up window reused within 10 minutes
//   - backup download still gated by step-up
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const BACKEND = path.join(__dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v851-'));
const PORT = 21000 + Math.floor(Math.random() * 15000);
const BASE = 'http://127.0.0.1:' + PORT;
const EMAIL = 'admin@demo.local';
const BOOT_PIN = '73928146';
const PASSWORD = 'DemoPassphrase123';

const ENV = Object.assign({}, process.env, {
  NODE_ENV: 'development',
  PORT: String(PORT),
  DB_PATH: path.join(tempDir, 'stepup.sqlite'),
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  MFA_ENCRYPTION_KEY: crypto.randomBytes(24).toString('hex'),
  BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  AUDIT_HMAC_KEY: crypto.randomBytes(24).toString('hex'),
  ADMIN_EMAIL: EMAIL,
  ADMIN_NAME: 'Admin Demo',
  ADMIN_PIN: BOOT_PIN,
  REQUIRE_ADMIN_MFA: 'false',
  DISABLE_DEFAULT_CATALOGUE_SEED: 'true',
  IMAGING_DISK_ROOT: path.join(tempDir, 'imaging'),
  CORS_ORIGIN: BASE
});
delete ENV.DATABASE_URL;
delete ENV.ADMIN_RECOVERY_EMAIL;
delete ENV.ADMIN_RECOVERY_PIN;
delete ENV.ADMIN_RECOVERY_CONFIRM;

let server = null;
let serverLog = '';

async function req(method, route, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  let body;
  if (opts.body != null) {
    body = JSON.stringify(opts.body);
    headers['content-type'] = 'application/json';
  }
  if (opts.token) headers.authorization = 'Bearer ' + opts.token;
  const res = await fetch(BASE + route, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* binary/text */ }
  return { status: res.status, json, text };
}

test('v8.5.1 step-up staff flow', async (t) => {
  server = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND, env: ENV, stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', d => { serverLog += d; });
  server.stderr.on('data', d => { serverLog += d; });
  t.after(async () => {
    if (server && server.exitCode == null) {
      const done = new Promise(r => server.once('exit', r));
      server.kill('SIGTERM');
      await Promise.race([done, new Promise(r => setTimeout(r, 5000))]);
      if (server.exitCode == null) server.kill('SIGKILL');
    }
  });
  const deadline = Date.now() + 30000;
  for (;;) {
    if (server.exitCode != null) throw new Error('server exited: ' + serverLog);
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch (e) {}
    if (Date.now() > deadline) throw new Error('server did not start: ' + serverLog);
    await new Promise(r => setTimeout(r, 200));
  }

  const first = await req('POST', '/api/auth/login', { body: { email: EMAIL, pin: BOOT_PIN } });
  assert.equal(first.status, 200, first.text);
  const setup = await req('POST', '/api/auth/security-setup', {
    token: first.json.token, body: { password: PASSWORD }
  });
  assert.equal(setup.status, 200, setup.text);
  // Fresh login = no step-up yet (setup/login do not count as step-up).
  const login = await req('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD } });
  assert.equal(login.status, 200, login.text);
  const token = login.json.token;
  assert.ok(token);

  await t.test('creating a receptionist needs no step-up', async () => {
    const r = await req('POST', '/api/staff', {
      token,
      body: { name: 'Reception Demo', role: 'receptionist', email: 'reception@demo.local', pin: '583941' }
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.role, 'receptionist');
  });

  let admin2Id = null;
  await t.test('creating an admin is blocked until step-up, nothing saved', async () => {
    const r = await req('POST', '/api/staff', {
      token,
      body: { name: 'Admin Two Demo', role: 'admin', email: 'admin2@demo.local', pin: '583941' }
    });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.json.error, 'step_up_required');
    const list = await req('GET', '/api/staff', { token });
    assert.ok(!list.json.some(s => s.email === 'admin2@demo.local'), 'blocked create saved nothing');
  });

  await t.test('wrong step-up password is a clear 401 and saves nothing', async () => {
    const bad = await req('POST', '/api/auth/step-up', { token, body: { password: 'WrongPassphrase999' } });
    assert.equal(bad.status, 401, bad.text);
    assert.match(bad.json.message, /incorrect/i);
    const retry = await req('POST', '/api/staff', {
      token,
      body: { name: 'Admin Two Demo', role: 'admin', email: 'admin2@demo.local', pin: '583941' }
    });
    assert.equal(retry.status, 403, 'still gated after wrong password');
  });

  await t.test('correct step-up then retry saves the admin exactly once', async () => {
    const step = await req('POST', '/api/auth/step-up', { token, body: { password: PASSWORD } });
    assert.equal(step.status, 200, step.text);
    assert.equal(step.json.stepUpValidMinutes, 10);
    const r = await req('POST', '/api/staff', {
      token,
      body: { name: 'Admin Two Demo', role: 'admin', email: 'admin2@demo.local', pin: '583941', adminPermissions: 'all' }
    });
    assert.equal(r.status, 200, r.text);
    admin2Id = r.json.id;
    const list = await req('GET', '/api/staff', { token });
    assert.equal(list.json.filter(s => s.email === 'admin2@demo.local').length, 1);
  });

  // v8.9.23: second admin approves sensitive actions.
  async function admin2Approve(approvalId) {
    const first = await req('POST', '/api/auth/login', {
      body: { email: 'admin2@demo.local', pin: '583941' }
    });
    let admin2Token;
    if (first.json && first.json.setupRequired) {
      await req('POST', '/api/auth/security-setup', {
        token: first.json.token, body: { password: 'DemoSecondPass123' }
      });
      const relogin = await req('POST', '/api/auth/login', {
        body: { email: 'admin2@demo.local', password: 'DemoSecondPass123' }
      });
      admin2Token = relogin.json.token;
    } else {
      const relogin = await req('POST', '/api/auth/login', {
        body: { email: 'admin2@demo.local', password: 'DemoSecondPass123' }
      });
      admin2Token = relogin.json.token;
    }
    await req('POST', '/api/auth/step-up', {
      token: admin2Token, body: { password: 'DemoSecondPass123' }
    });
    const approve = await req('POST',
      '/api/security/approvals/' + approvalId + '/approve',
      { token: admin2Token, body: {} });
    assert.equal(approve.status, 200, approve.text);
  }

  await t.test('step-up window is reused: second admin + backup without re-prompt', async () => {
    const r = await req('POST', '/api/staff', {
      token,
      body: { name: 'Admin Three Demo', role: 'admin', email: 'admin3@demo.local', pin: '583941' }
    });
    assert.equal(r.status, 200, r.text);
    let dl = await req('GET', '/api/backup/download', { token });
    if (dl.status === 202) {
      await admin2Approve(dl.json.approvalId);
      dl = await req('GET', '/api/backup/download', {
        token, headers: { 'x-approval-id': dl.json.approvalId }
      });
    }
    assert.equal(dl.status, 200, 'backup download works inside step-up window');
  });

  await t.test('promoting to admin and resetting an admin PIN need step-up on a fresh session', async () => {
    const fresh = await req('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD } });
    const ft = fresh.json.token;
    const list = await req('GET', '/api/staff', { token: ft });
    const reception = list.json.find(s => s.email === 'reception@demo.local');
    const promote = await req('PUT', '/api/staff/' + reception.id, {
      token: ft, body: { role: 'admin' }
    });
    assert.equal(promote.status, 403, promote.text);
    assert.equal(promote.json.error, 'step_up_required');
    const reset = await req('POST', '/api/staff/' + admin2Id + '/reset-pin', {
      token: ft, body: { newPin: '739281' }
    });
    assert.equal(reset.status, 403, reset.text);
    assert.equal(reset.json.error, 'step_up_required');
    const dl = await req('GET', '/api/backup/download', { token: ft });
    assert.equal(dl.status, 403, 'backup download gated on fresh session');
    // Non-admin edit still fine without step-up.
    const edit = await req('PUT', '/api/staff/' + reception.id, {
      token: ft, body: { phone: '0244000000' }
    });
    assert.equal(edit.status, 200, edit.text);
    // After step-up both sensitive actions succeed.
    const step = await req('POST', '/api/auth/step-up', { token: ft, body: { password: PASSWORD } });
    assert.equal(step.status, 200, step.text);
    let promote2 = await req('PUT', '/api/staff/' + reception.id, {
      token: ft, body: { role: 'admin', adminPermissions: ['income'] }
    });
    if (promote2.status === 202) {
      await admin2Approve(promote2.json.approvalId);
      promote2 = await req('PUT', '/api/staff/' + reception.id, {
        token: ft, headers: { 'x-approval-id': promote2.json.approvalId },
        body: { role: 'admin', adminPermissions: ['income'] }
      });
    }
    assert.equal(promote2.status, 200, promote2.text);
    assert.equal(promote2.json.role, 'admin');
    const reset2 = await req('POST', '/api/staff/' + admin2Id + '/reset-pin', {
      token: ft, body: { newPin: '739281' }
    });
    assert.equal(reset2.status, 200, reset2.text);
  });
});
