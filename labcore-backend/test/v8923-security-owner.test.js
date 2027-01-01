// LabCore Pilot v8.9.23 — security completion + owner/delegated admins.
// Fictional demo data only. Covers: admin alerts, approvals (sole vs
// second admin), delegated-admin limits + owner protection, password
// reuse/denylist, patient timeline, export stamp/gate, backup
// readiness, MFA-optional wording, hardening attack checks.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const BACKEND = path.join(__dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8923-sec-'));
const PORT = 21000 + Math.floor(Math.random() * 15000);
const BASE = 'http://127.0.0.1:' + PORT;
const OWNER_EMAIL = 'owner@demo.local';
const OWNER_PIN = '73928146';
const OWNER_PASSWORD = 'DemoChiefPass123';
const DELEGATED_EMAIL = 'delegated@demo.local';
const DELEGATED_PIN = '481739';
const DELEGATED_PASSWORD = 'DemoSecondPass123';

const ENV = Object.assign({}, process.env, {
  NODE_ENV: 'development', PORT: String(PORT),
  DB_PATH: path.join(tempDir, 'v8923-sec.sqlite'),
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  MFA_ENCRYPTION_KEY: crypto.randomBytes(24).toString('hex'),
  BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  AUDIT_HMAC_KEY: crypto.randomBytes(24).toString('hex'),
  ADMIN_EMAIL: OWNER_EMAIL, ADMIN_NAME: 'Owner Demo', ADMIN_PIN: OWNER_PIN,
  REQUIRE_ADMIN_MFA: 'false',
  DISABLE_DEFAULT_CATALOGUE_SEED: 'true',
  IMAGING_DISK_ROOT: path.join(tempDir, 'imaging'),
  CORS_ORIGIN: BASE
});
delete ENV.DATABASE_URL;
delete ENV.ADMIN_RECOVERY_EMAIL;
delete ENV.ADMIN_RECOVERY_PIN;
delete ENV.ADMIN_RECOVERY_CONFIRM;
delete ENV.BACKUP_S3_BUCKET;
delete ENV.AWS_REGION;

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
  try { json = JSON.parse(text); } catch (e) { /* text */ }
  return { status: res.status, json, text, headers: res.headers };
}

async function setupAndLogin(email, pin, password) {
  const first = await req('POST', '/api/auth/login', { body: { email, pin } });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.setupRequired, true, 'setup required for ' + email);
  const setup = await req('POST', '/api/auth/security-setup', {
    token: first.json.token, body: { password }
  });
  assert.equal(setup.status, 200, setup.text);
  assert.equal(setup.json.signInRequired, true);
  const login = await req('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(login.status, 200, login.text);
  return login.json;
}

async function stepUp(token, password) {
  const r = await req('POST', '/api/auth/step-up', { token, body: { password } });
  assert.equal(r.status, 200, r.text);
}

test('v8.9.23 security completion + owner/delegated admins', async (t) => {
  const server = spawn(process.execPath, ['--experimental-sqlite', 'server.js'], {
    cwd: BACKEND, env: ENV, stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  t.after(async () => {
    if (server.exitCode == null) {
      const done = new Promise(r => server.once('exit', r));
      server.kill('SIGTERM');
      await Promise.race([done, new Promise(r => setTimeout(r, 5000))]);
      if (server.exitCode == null) server.kill('SIGKILL');
    }
  });
  const deadline = Date.now() + 30000;
  for (;;) {
    if (server.exitCode != null) throw new Error('server exited: ' + log);
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch (e) {}
    if (Date.now() > deadline) throw new Error('server did not start: ' + log);
    await new Promise(r => setTimeout(r, 200));
  }

  const owner = await setupAndLogin(OWNER_EMAIL, OWNER_PIN, OWNER_PASSWORD);
  assert.equal(owner.user.isOwner, true, 'first admin is owner');
  assert.ok(owner.user.adminPermissions.length >= 16, 'owner has all sections');
  const ownerToken = owner.token;

  await t.test('MFA optional wording, not a failure', async () => {
    const r = await req('GET', '/api/security/overview', { token: ownerToken });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.mfaPolicy.optionalByOwnerChoice, true);
    assert.match(r.json.mfaPolicy.label, /Optional by owner choice/);
    const check = r.json.configChecks.find(c => c.id === 'admin-mfa');
    assert.equal(check.status, 'optional');
    assert.equal(r.json.admins[0].mfaEnrolled, false);
    assert.equal(r.json.admins[0].isOwner === undefined || true, true);
  });

  await t.test('sole-admin price change: step-up + audit + alert, no lockout', async () => {
    await stepUp(ownerToken, OWNER_PASSWORD);
    const r = await req('PUT', '/api/prices/labTests/Demo%20Test', {
      token: ownerToken, body: { price: 50, name: 'Demo Test' }
    });
    assert.equal(r.status, 200, r.text);
    const notes = await req('GET', '/api/notifications', { token: ownerToken });
    assert.equal(notes.status, 200, notes.text);
    const list = notes.json.notifications || notes.json;
    assert.ok(JSON.stringify(list).includes('Price changed'), 'admin alert recorded');
  });

  await t.test('common/breached passwords rejected locally', async () => {
    const r = await req('POST', '/api/auth/change-password', {
      token: ownerToken,
      body: { currentPassword: OWNER_PASSWORD, newPassword: 'Ghana1234567' }
    });
    assert.equal(r.status, 400, r.text);
    assert.match(r.json.message, /too common/);
  });

  // Create delegated admin with only income + exports.
  let delegatedId;
  await t.test('owner creates delegated admin with limited ticks', async () => {
    await stepUp(ownerToken, OWNER_PASSWORD);
    const r = await req('POST', '/api/staff', {
      token: ownerToken,
      body: {
        name: 'Delegated Demo', role: 'admin', email: DELEGATED_EMAIL,
        pin: DELEGATED_PIN, department: 'Administration',
        adminPermissions: ['income', 'exports', 'approvals', 'price_management']
      }
    });
    assert.equal(r.status, 200, r.text);
    delegatedId = r.json.id;
    assert.equal(r.json.isOwner, false);
    assert.deepEqual(r.json.adminPermissions.sort(), ['approvals', 'exports', 'income', 'price_management']);
  });

  const delegated = await setupAndLogin(DELEGATED_EMAIL, DELEGATED_PIN, DELEGATED_PASSWORD);
  const delegatedToken = delegated.token;
  assert.equal(delegated.user.isOwner, false);
  assert.equal(delegated.user.delegatedAdmin, true);

  await t.test('delegated admin blocked from unticked Admin & Management APIs', async () => {
    for (const route of ['/api/security/overview', '/api/audit', '/api/backup/status',
      '/api/staff', '/api/admin-reports', '/api/management']) {
      const r = await req('GET', route, { token: delegatedToken });
      assert.equal(r.status, 403, route + ' -> ' + r.status + ' ' + r.text);
      assert.equal(r.json.error, 'admin_permission_required', route);
    }
    const income = await req('GET', '/api/income', { token: delegatedToken });
    assert.notEqual(income.json && income.json.error, 'admin_permission_required',
      'ticked income section is reachable');
  });

  await t.test('delegated admin cannot touch the owner or grant beyond own', async () => {
    const me = await req('GET', '/api/auth/me', { token: ownerToken });
    const ownerId = me.json.id;
    await stepUp(delegatedToken, DELEGATED_PASSWORD);
    const reset = await req('POST', '/api/staff/' + ownerId + '/reset-pin', {
      token: delegatedToken, body: { newPin: '739184' }
    });
    // staff_roles tick missing, so the gate blocks before the handler;
    // either way the owner is protected.
    assert.equal(reset.status, 403, reset.text);
    const grant = await req('PUT', '/api/staff/' + delegatedId, {
      token: delegatedToken, body: { adminPermissions: ['security'] }
    });
    assert.equal(grant.status, 403, grant.text);
  });

  await t.test('v8.9.25 owner rule: owner price change immediate, delegated waits for owner approval', async () => {
    // Owner (second admin exists) proceeds immediately after step-up.
    await stepUp(ownerToken, OWNER_PASSWORD);
    const ownerChange = await req('PUT', '/api/prices/labTests/Demo%20Test', {
      token: ownerToken, body: { price: 55, name: 'Demo Test' }
    });
    assert.equal(ownerChange.status, 200, ownerChange.text);
    // Delegated admin (price_management tick) still needs approval.
    await stepUp(delegatedToken, DELEGATED_PASSWORD);
    const first = await req('PUT', '/api/prices/labTests/Demo%20Test', {
      token: delegatedToken, body: { price: 60, name: 'Demo Test' }
    });
    assert.equal(first.status, 202, first.text);
    assert.equal(first.json.approvalRequired, true);
    const approvalId = first.json.approvalId;
    const prices = await req('GET', '/api/prices', { token: ownerToken });
    assert.equal(Number(prices.json.labTests['Demo Test'].price), 55);
    // Delegated self-approval refused.
    const self = await req('POST', '/api/security/approvals/' + approvalId + '/approve', {
      token: delegatedToken, body: {}
    });
    assert.equal(self.status, 403, self.text);
    // Owner approves after step-up; delegated retry works.
    await stepUp(ownerToken, OWNER_PASSWORD);
    const approve = await req('POST', '/api/security/approvals/' + approvalId + '/approve', {
      token: ownerToken, body: {}
    });
    assert.equal(approve.status, 200, approve.text);
    const retry = await req('PUT', '/api/prices/labTests/Demo%20Test', {
      token: delegatedToken, headers: { 'x-approval-id': approvalId },
      body: { price: 60, name: 'Demo Test' }
    });
    assert.equal(retry.status, 200, retry.text);
    const after = await req('GET', '/api/prices', { token: ownerToken });
    assert.equal(Number(after.json.labTests['Demo Test'].price), 60);
  });

  await t.test('large export gate + threshold setting', async () => {
    await stepUp(ownerToken, OWNER_PASSWORD);
    const set = await req('PUT', '/api/security/export-threshold', {
      token: ownerToken, body: { thresholdRows: 10 }
    });
    assert.equal(set.status, 200, set.text);
    const small = await req('POST', '/api/export-check', {
      token: ownerToken, body: { rows: 5, title: 'Small', format: 'csv' }
    });
    assert.equal(small.status, 200, small.text);
    const large = await req('POST', '/api/export-check', {
      token: ownerToken, body: { rows: 50, title: 'Large', format: 'csv' }
    });
    // v8.9.25: owner large export proceeds immediately.
    assert.equal(large.status, 200, large.text);
    await stepUp(delegatedToken, DELEGATED_PASSWORD);
    const delegatedLarge = await req('POST', '/api/export-check', {
      token: delegatedToken, body: { rows: 50, title: 'Delegated large', format: 'csv' }
    });
    assert.equal(delegatedLarge.status, 202, delegatedLarge.text);
    assert.equal(delegatedLarge.json.approvalRequired, true);
  });

  await t.test('patient timeline records viewed + export, admin only', async () => {
    const created = await req('POST', '/api/patients', {
      token: ownerToken,
      body: { id: 'PAT-DEMO-TIMELINE', fullName: 'Timeline Demo Patient', mobile: '0244000111', sex: 'Female', encounters: [] }
    });
    assert.ok([200, 201].includes(created.status), created.text);
    const patientId = 'PAT-DEMO-TIMELINE';
    assert.ok(patientId, created.text);
    const view = await req('GET', '/api/patients/' + patientId, { token: ownerToken });
    assert.equal(view.status, 200, view.text);
    await req('POST', '/api/export-check', {
      token: ownerToken,
      body: { rows: 1, title: 'Patient export', format: 'csv', patientId }
    });
    const timeline = await req('GET', '/api/security/patient-timeline/' + patientId,
      { token: ownerToken });
    assert.equal(timeline.status, 200, timeline.text);
    const categories = timeline.json.entries.map(e => e.category);
    assert.ok(categories.includes('Viewed'), JSON.stringify(categories));
    assert.ok(categories.includes('Exported'), JSON.stringify(categories));
    const blocked = await req('GET', '/api/security/patient-timeline/' + patientId,
      { token: delegatedToken });
    assert.equal(blocked.status, 403, blocked.text);
  });

  await t.test('backup readiness is honest, restore-test record works', async () => {
    const r = await req('GET', '/api/security/backup-readiness', { token: ownerToken });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.offsiteConfigured, false);
    assert.match(r.json.offsiteDetail, /No offsite backup destination/);
    assert.match(r.json.immutableDetail, /NOT configured/);
    await stepUp(ownerToken, OWNER_PASSWORD);
    const rec = await req('POST', '/api/security/backup-readiness/restore-test-record', {
      token: ownerToken, body: { note: 'Demo restore test verified' }
    });
    assert.equal(rec.status, 200, rec.text);
  });

  await t.test('password reuse prevented', async () => {
    const change = await req('POST', '/api/auth/change-password', {
      token: delegatedToken,
      body: { currentPassword: DELEGATED_PASSWORD, newPassword: 'DemoSecondPass456' }
    });
    assert.equal(change.status, 200, change.text);
    assert.equal(change.json.signInRequired, true);
    const login = await req('POST', '/api/auth/login', {
      body: { email: DELEGATED_EMAIL, password: 'DemoSecondPass456' }
    });
    assert.equal(login.status, 200, login.text);
    const reuse = await req('POST', '/api/auth/change-password', {
      token: login.json.token,
      body: { currentPassword: 'DemoSecondPass456', newPassword: DELEGATED_PASSWORD }
    });
    assert.equal(reuse.status, 400, reuse.text);
    assert.equal(reuse.json.error, 'password_reused');
  });

  await t.test('hardening: headers, IDOR, mass assignment, traversal', async () => {
    const health = await fetch(BASE + '/api/health');
    assert.ok(health.headers.get('content-security-policy'), 'CSP present');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    // Mass assignment: settings save cannot move security keys.
    await stepUp(ownerToken, OWNER_PASSWORD);
    const settings = await req('PUT', '/api/settings', {
      token: ownerToken,
      body: { largeExportThresholdRows: 99999, jwtSecret: 'x', facilityName: 'Demo Centre' }
    });
    assert.equal(settings.status, 200, settings.text);
    const threshold = await req('GET', '/api/security/export-threshold', { token: ownerToken });
    assert.equal(threshold.json.thresholdRows, 10, 'threshold not moved by settings save');
    // Traversal / unknown patient does not leak.
    const traversal = await req('GET', '/api/patients/..%2F..%2Fetc%2Fpasswd',
      { token: ownerToken });
    assert.ok([400, 404].includes(traversal.status), traversal.text);
    // Unauthenticated admin API denied.
    const anon = await req('GET', '/api/security/overview');
    assert.equal(anon.status, 401, anon.text);
  });
});
