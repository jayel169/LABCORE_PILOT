// LabCore Pilot v8.9.23 — ATIPO feedback: "you shouldn't log them in
// straight after setting the password. Take them back to the log in page."
// Fictional demo data only. Pins the exact flows:
//   temp PIN -> set password -> signed out -> PIN dead -> fresh sign-in
//   failed/cancelled setup does not break the account
//   My Account change password -> signed out everywhere -> fresh sign-in
//   admin resets a staff PIN -> admin stays signed in, staff not logged in
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const BACKEND = path.join(__dirname, '..');
const ROOT = path.join(BACKEND, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8923-'));
const PORT = 21000 + Math.floor(Math.random() * 15000);
const BASE = 'http://127.0.0.1:' + PORT;
const ADMIN_EMAIL = 'admin@demo.local';
const BOOT_PIN = '87654321';
const ADMIN_PASSWORD = 'DemoPassphrase123';
const STAFF_EMAIL = 'reception@demo.local';
const STAFF_PIN = '135790';
const STAFF_PASSWORD = 'DemoStaffPass123';
const STAFF_PASSWORD_2 = 'DemoStaffPass456';
const STAFF_PASSWORD_3 = 'DemoStaffPass789';

const ENV = Object.assign({}, process.env, {
  NODE_ENV: 'development',
  PORT: String(PORT),
  DB_PATH: path.join(tempDir, 'v8923.sqlite'),
  JWT_SECRET: crypto.randomBytes(24).toString('hex'),
  MFA_ENCRYPTION_KEY: crypto.randomBytes(24).toString('hex'),
  BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  AUDIT_HMAC_KEY: crypto.randomBytes(24).toString('hex'),
  ADMIN_EMAIL,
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
  const headers = {};
  let body;
  if (opts.body != null) {
    body = JSON.stringify(opts.body);
    headers['content-type'] = 'application/json';
  }
  if (opts.token) headers.authorization = 'Bearer ' + opts.token;
  const res = await fetch(BASE + route, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* text */ }
  const setCookie = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie().join('\n')
    : (res.headers.get('set-cookie') || '');
  return { status: res.status, json, text, setCookie };
}

function assertSignedOut(r, label) {
  assert.equal(r.status, 200, label + ': ' + r.text);
  assert.equal(r.json.signInRequired, true, label + ': signInRequired');
  assert.match(r.json.message, /Sign in with your new password\./, label + ': plain message');
  assert.ok(!r.json.token, label + ': no session token issued');
  assert.match(r.setCookie, /labcore_session=;/, label + ': session cookie cleared');
}

test('v8.9.23 password set returns to login, never straight in', async (t) => {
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
    if (server.exitCode != null) throw new Error('server exited: ');
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch (e) {}
    if (Date.now() > deadline) throw new Error('server did not start: ');
    await new Promise(r => setTimeout(r, 200));
  }

  // 1) First sign-in with temporary PIN -> set password -> signed out.
  const first = await req('POST', '/api/auth/login', { body: { email: ADMIN_EMAIL, pin: BOOT_PIN } });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.setupRequired, true);
  const challenge = first.json.token;

  // Failed setup (weak password) must not destroy the challenge.
  const weak = await req('POST', '/api/auth/security-setup', {
    token: challenge, body: { password: 'weak' }
  });
  assert.equal(weak.status, 400, weak.text);

  const setup = await req('POST', '/api/auth/security-setup', {
    token: challenge, body: { password: ADMIN_PASSWORD }
  });
  assertSignedOut(setup, 'admin first password setup');

  const meChallenge = await req('GET', '/api/auth/me', { token: challenge });
  assert.equal(meChallenge.status, 401, 'setup challenge session revoked');

  const pinAgain = await req('POST', '/api/auth/login', { body: { email: ADMIN_EMAIL, pin: BOOT_PIN } });
  assert.equal(pinAgain.status, 401, 'temporary PIN no longer works');

  const adminLogin = await req('POST', '/api/auth/login',
    { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  assert.equal(adminLogin.status, 200, adminLogin.text);
  assert.ok(adminLogin.json.token, 'fresh sign-in with new password works');
  const adminToken = adminLogin.json.token;

  // 2) Staff activation: cancel keeps the PIN usable; setting the
  //    password signs out and kills the PIN.
  const created = await req('POST', '/api/staff', {
    token: adminToken,
    body: { name: 'Reception Demo', role: 'receptionist', email: STAFF_EMAIL, pin: STAFF_PIN }
  });
  assert.equal(created.status, 200, created.text);
  const staffId = created.json.id;

  const staffFirst = await req('POST', '/api/auth/login', { body: { email: STAFF_EMAIL, pin: STAFF_PIN } });
  assert.equal(staffFirst.json.setupRequired, true);
  const cancel = await req('POST', '/api/auth/security-setup/cancel', { token: staffFirst.json.token, body: {} });
  assert.equal(cancel.status, 200, cancel.text);
  const cancelledMe = await req('GET', '/api/auth/me', { token: staffFirst.json.token });
  assert.equal(cancelledMe.status, 401, 'cancelled challenge session revoked');

  const staffRetry = await req('POST', '/api/auth/login', { body: { email: STAFF_EMAIL, pin: STAFF_PIN } });
  assert.equal(staffRetry.status, 200, 'temporary PIN still works after cancel: ' + staffRetry.text);
  assert.equal(staffRetry.json.setupRequired, true);
  const staffSetup = await req('POST', '/api/auth/security-setup', {
    token: staffRetry.json.token, body: { password: STAFF_PASSWORD }
  });
  assertSignedOut(staffSetup, 'staff first password setup');

  const staffPinDead = await req('POST', '/api/auth/login', { body: { email: STAFF_EMAIL, pin: STAFF_PIN } });
  assert.equal(staffPinDead.status, 401, 'staff temporary PIN dead after setup');
  const staffLogin = await req('POST', '/api/auth/login',
    { body: { email: STAFF_EMAIL, password: STAFF_PASSWORD } });
  assert.equal(staffLogin.status, 200, staffLogin.text);
  const staffToken = staffLogin.json.token;

  // 3) My Account change password: wrong current keeps the session;
  //    correct change signs out everywhere.
  const wrongChange = await req('POST', '/api/auth/change-password', {
    token: staffToken,
    body: { currentPassword: 'WrongPassphrase999', newPassword: STAFF_PASSWORD_2 }
  });
  assert.equal(wrongChange.status, 401, wrongChange.text);
  const stillIn = await req('GET', '/api/auth/me', { token: staffToken });
  assert.equal(stillIn.status, 200, 'failed password change does not sign out');

  const changed = await req('POST', '/api/auth/change-password', {
    token: staffToken,
    body: { currentPassword: STAFF_PASSWORD, newPassword: STAFF_PASSWORD_2 }
  });
  assertSignedOut(changed, 'change password');
  const oldSession = await req('GET', '/api/auth/me', { token: staffToken });
  assert.equal(oldSession.status, 401, 'current session revoked after password change');
  const oldPassword = await req('POST', '/api/auth/login',
    { body: { email: STAFF_EMAIL, password: STAFF_PASSWORD } });
  assert.equal(oldPassword.status, 401, 'old password rejected');
  const newLogin = await req('POST', '/api/auth/login',
    { body: { email: STAFF_EMAIL, password: STAFF_PASSWORD_2 } });
  assert.equal(newLogin.status, 200, newLogin.text);
  const staffToken2 = newLogin.json.token;

  // 4) Admin resets the staff PIN: admin stays signed in, staff is
  //    signed out and must set a password then sign in fresh.
  const reset = await req('POST', '/api/staff/' + staffId + '/reset-pin', {
    token: adminToken, body: { newPin: '246810' }
  });
  assert.equal(reset.status, 200, reset.text);
  const adminStillIn = await req('GET', '/api/auth/me', { token: adminToken });
  assert.equal(adminStillIn.status, 200, 'admin remains signed in after resetting staff PIN');
  const staffKicked = await req('GET', '/api/auth/me', { token: staffToken2 });
  assert.equal(staffKicked.status, 401, 'staff sessions revoked by PIN reset');

  const resetLogin = await req('POST', '/api/auth/login', { body: { email: STAFF_EMAIL, pin: '246810' } });
  assert.equal(resetLogin.status, 200, resetLogin.text);
  assert.equal(resetLogin.json.setupRequired, true, 'reset PIN forces password setup, not straight in');
  const resetSetup = await req('POST', '/api/auth/security-setup', {
    token: resetLogin.json.token, body: { password: STAFF_PASSWORD_3 }
  });
  assertSignedOut(resetSetup, 'password setup after admin PIN reset');
  const finalLogin = await req('POST', '/api/auth/login',
    { body: { email: STAFF_EMAIL, password: STAFF_PASSWORD_3 } });
  assert.equal(finalLogin.status, 200, finalLogin.text);
  assert.ok(finalLogin.json.token);
});

test('v8.9.23 pages return to the login page after password set', () => {
  const login = fs.readFileSync(path.join(ROOT, 'login.html'), 'utf8');
  assert.match(login, /Password set\. Sign in with your new password\./);
  assert.match(login, /passwordSet=1/);
  const setup = fs.readFileSync(path.join(ROOT, 'security-setup.html'), 'utf8');
  assert.match(setup, /login\.html\?passwordSet=1/);
  assert.match(setup, /taken back to the login page/);
  const security = fs.readFileSync(path.join(ROOT, 'security.html'), 'utf8');
  assert.match(security, /login\.html\?passwordSet=1/);
  assert.match(security, /takes you back to the login page/);
});
