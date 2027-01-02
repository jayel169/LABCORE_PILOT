// LabCore Pilot v8.4.1 — one-time admin recovery + optional authenticator.
// Boots the REAL server against an isolated temporary SQLite database
// with fictional demo data only, across several restarts:
//   1. REQUIRE_ADMIN_MFA=false: no forced enrolment, enrolled admin is
//      not challenged for a code, disable needs password only, and
//      voluntary re-enable works.
//   2. Incomplete recovery variables change nothing.
//   3. Full recovery variables reset a locked, MFA-enrolled admin:
//      old password/session dead, temporary PIN forces password setup,
//      authenticator cleared, audit row written, PIN never logged.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const BACKEND = path.join(__dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v841-'));
const dbPath = path.join(tempDir, 'recovery.sqlite');
const PORT = 21000 + Math.floor(Math.random() * 15000);
const BASE = 'http://127.0.0.1:' + PORT;
const EMAIL = 'admin@demo.local';
const BOOT_PIN = '73928146';
const RECOVERY_PIN = '11223344';
const PASSWORD = 'DemoPassphrase123';
const NEW_PASSWORD = 'NewDemoPassphrase567';

const BASE_ENV = Object.assign({}, process.env, {
  NODE_ENV: 'development',
  PORT: String(PORT),
  DB_PATH: dbPath,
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
delete BASE_ENV.DATABASE_URL;
delete BASE_ENV.ADMIN_RECOVERY_EMAIL;
delete BASE_ENV.ADMIN_RECOVERY_PIN;
delete BASE_ENV.ADMIN_RECOVERY_CONFIRM;

let server = null;
let serverLog = '';

function startServer(extraEnv) {
  serverLog = '';
  server = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND,
    env: Object.assign({}, BASE_ENV, extraEnv || {}),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', d => { serverLog += d; });
  server.stderr.on('data', d => { serverLog += d; });
  return server;
}
async function waitHealthy() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (server.exitCode != null) throw new Error('server exited: ' + serverLog);
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return;
    } catch (e) { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not start: ' + serverLog);
}
async function stopServer() {
  if (!server || server.exitCode != null) return;
  const done = new Promise(r => server.once('exit', r));
  server.kill('SIGTERM');
  await Promise.race([done, new Promise(r => setTimeout(r, 5000))]);
  if (server.exitCode == null) server.kill('SIGKILL');
  server = null;
}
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
  return { status: res.status, json, text };
}
function totpCode(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0;
  const bytes = [];
  for (const ch of secret.toUpperCase().replace(/=+$/, '')) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1000000).padStart(6, '0');
}
async function enrollMfa(token) {
  const start = await req('POST', '/api/auth/mfa/enroll/start', { token, body: { password: PASSWORD } }); // v8.9.50 full session re-proves password
  assert.equal(start.status, 200, start.text);
  const confirm = await req('POST', '/api/auth/mfa/enroll/confirm', {
    token, body: { code: totpCode(start.json.secret) }
  });
  assert.equal(confirm.status, 200, confirm.text);
  assert.equal(confirm.json.mfaEnabled, true);
  assert.ok(Array.isArray(confirm.json.recoveryCodes) && confirm.json.recoveryCodes.length === 8);
  return confirm.json.recoveryCodes;
}

test('v8.4.1 admin recovery + optional authenticator', async (t) => {
  t.after(async () => { await stopServer(); });

  /* ---- 1. authenticator optional ---- */
  startServer();
  await waitHealthy();
  const first = await req('POST', '/api/auth/login', { body: { email: EMAIL, pin: BOOT_PIN } });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.setupRequired, true);
  const setup = await req('POST', '/api/auth/security-setup', {
    token: first.json.token, body: { password: PASSWORD }
  });
  assert.equal(setup.status, 200, setup.text);
  // v8.9.23: password set -> back to login, no session issued.
  assert.equal(setup.json.signInRequired, true, 'setup sends user back to login');
  assert.ok(!setup.json.token, 'no session issued by password setup');
  assert.notEqual(setup.json.mfaEnrolmentRequired, true, 'no forced authenticator enrolment');
  const setupLogin = await req('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD } });
  assert.equal(setupLogin.status, 200, setupLogin.text);
  let token = setupLogin.json.token;

  await enrollMfa(token);
  // Enrolled, but optional: password-only sign-in, no code demand.
  const relogin = await req('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD } });
  assert.equal(relogin.status, 200, relogin.text);
  assert.notEqual(relogin.json.mfaRequired, true, 'no authenticator challenge when optional');
  assert.ok(relogin.json.token);
  token = relogin.json.token;

  // Disable: wrong password refused, correct password alone suffices.
  const badDisable = await req('POST', '/api/auth/mfa/disable', {
    token, body: { password: 'WrongPassphrase999' }
  });
  assert.equal(badDisable.status, 401, badDisable.text);
  const disable = await req('POST', '/api/auth/mfa/disable', { token, body: { password: PASSWORD } });
  assert.equal(disable.status, 200, disable.text);
  assert.equal(disable.json.mfaEnabled, false);
  let me = await req('GET', '/api/auth/me', { token });
  assert.equal(me.json.mfaEnabled, false);
  assert.equal(me.json.authenticatorOptional, true);

  // Voluntary re-enable still works.
  await enrollMfa(token);
  me = await req('GET', '/api/auth/me', { token });
  assert.equal(me.json.mfaEnabled, true);

  // Lock the account with failed attempts.
  let locked = null;
  for (let i = 0; i < 6; i++) {
    locked = await req('POST', '/api/auth/login', { body: { email: EMAIL, password: 'WrongPassphrase999' } });
  }
  assert.equal(locked.status, 429, locked.text);
  await stopServer();

  /* ---- 2. incomplete recovery variables: no change ---- */
  startServer({ ADMIN_RECOVERY_EMAIL: EMAIL, ADMIN_RECOVERY_PIN: RECOVERY_PIN });
  await waitHealthy();
  assert.match(serverLog, /incomplete\/invalid/);
  assert.ok(!serverLog.includes(RECOVERY_PIN), 'recovery PIN never logged');
  const stillLocked = await req('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD } });
  assert.equal(stillLocked.status, 429, 'account unchanged by incomplete recovery config');
  const sessionAlive = await req('GET', '/api/auth/me', { token });
  // Locked accounts get 403 on existing sessions; 401 would mean revoked.
  assert.equal(sessionAlive.status, 403, 'sessions not revoked by incomplete recovery config');
  assert.equal(sessionAlive.json.error, 'account_locked');
  await stopServer();

  /* ---- 3. full recovery resets locked MFA admin ---- */
  startServer({
    ADMIN_RECOVERY_EMAIL: EMAIL,
    ADMIN_RECOVERY_PIN: RECOVERY_PIN,
    ADMIN_RECOVERY_CONFIRM: 'RESET'
  });
  await waitHealthy();
  assert.match(serverLog, /admin login for .* was reset via recovery variables/);
  assert.ok(!serverLog.includes(RECOVERY_PIN), 'recovery PIN never logged');

  const oldSession = await req('GET', '/api/auth/me', { token });
  assert.equal(oldSession.status, 401, 'old sessions revoked');
  const oldPassword = await req('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD } });
  assert.equal(oldPassword.status, 401, 'old password rejected (account unlocked, credential cleared)');

  const pinLogin = await req('POST', '/api/auth/login', { body: { email: EMAIL, pin: RECOVERY_PIN } });
  assert.equal(pinLogin.status, 200, pinLogin.text);
  assert.equal(pinLogin.json.setupRequired, true, 'temporary PIN forces password setup');
  assert.notEqual(pinLogin.json.mfaRequired, true, 'authenticator cleared by recovery');

  const newSetup = await req('POST', '/api/auth/security-setup', {
    token: pinLogin.json.token, body: { password: NEW_PASSWORD }
  });
  assert.equal(newSetup.status, 200, newSetup.text);
  assert.equal(newSetup.json.signInRequired, true, 'recovery password set sends user back to login');
  assert.ok(!newSetup.json.token, 'no session issued by password setup');
  assert.notEqual(newSetup.json.mfaEnrolmentRequired, true, 'no authenticator demand after recovery');
  const newLogin = await req('POST', '/api/auth/login', { body: { email: EMAIL, password: NEW_PASSWORD } });
  assert.equal(newLogin.status, 200, newLogin.text);
  token = newLogin.json.token;

  me = await req('GET', '/api/auth/me', { token });
  assert.equal(me.json.mfaEnabled, false, 'authenticator off after recovery');
  assert.equal(me.json.authenticatorOptional, true);

  // Security dashboard: recovery vars critical, MFA optional by owner choice (not a failure).
  const overview = await req('GET', '/api/security/overview', { token });
  assert.equal(overview.status, 200, overview.text);
  const checks = Object.fromEntries(overview.json.configChecks.map(c => [c.id, c]));
  assert.equal(checks['admin-recovery-env'].status, 'fail');
  assert.equal(checks['admin-recovery-env'].severity, 'critical');
  assert.equal(checks['admin-mfa'].status, 'optional');
  assert.equal(checks['admin-mfa'].severity, 'info');
  assert.match(checks['admin-mfa'].detail, /Optional/);
  await stopServer();

  // Audit row present, PIN absent; staff row fully cleared.
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(dbPath, { readOnly: true });
  const audit = sqlite.prepare(
    "SELECT event, note FROM audit_log WHERE event = 'security.admin_recovery_reset'"
  ).all();
  assert.equal(audit.length, 1, 'exactly one recovery audit row');
  assert.ok(!JSON.stringify(audit).includes(RECOVERY_PIN), 'PIN not in audit log');
  const staff = sqlite.prepare('SELECT * FROM staff WHERE LOWER(email) = ?').get(EMAIL);
  assert.ok(staff.password_hash, 'new password stored');
  assert.equal(staff.mfa_enabled, 0);
  assert.equal(staff.mfa_secret_enc, null);
  assert.equal(staff.mfa_recovery_hashes, null);
  assert.equal(staff.locked_until, null);
  sqlite.close();

  /* ---- 4. variables removed: normal password-only sign-in ---- */
  startServer();
  await waitHealthy();
  const finalLogin = await req('POST', '/api/auth/login', { body: { email: EMAIL, password: NEW_PASSWORD } });
  assert.equal(finalLogin.status, 200, finalLogin.text);
  assert.ok(finalLogin.json.token);
  assert.notEqual(finalLogin.json.mfaRequired, true);
  const overview2 = await req('GET', '/api/security/overview', { token: finalLogin.json.token });
  const checks2 = Object.fromEntries(overview2.json.configChecks.map(c => [c.id, c]));
  assert.equal(checks2['admin-recovery-env'].status, 'ok');
  await stopServer();
});
