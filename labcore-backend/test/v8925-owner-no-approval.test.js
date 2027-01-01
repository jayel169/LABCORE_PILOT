// LabCore Pilot v8.9.25 — owner admin never needs another admin's
// approval (Jacob: staff-account changes as owner demanded a second
// admin). Fictional demo data only. Covers: owner staff create/edit/
// role ticks immediate with a second admin present, delegated admin
// still gated + cannot self-approve, owner approves delegated,
// legacy owner pending approval approve/cancel/retry-close, owner
// backup/large-export immediate, sole-owner flow, and that clinical
// four-eyes + refund/deletion second-person rules remain in code.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const BACKEND = path.join(__dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8925-'));
const PORT = 21000 + Math.floor(Math.random() * 15000);
const BASE = 'http://127.0.0.1:' + PORT;
const DB_PATH = path.join(tempDir, 'v8925.sqlite');
const OWNER_EMAIL = 'owner@demo.local';
const OWNER_PIN = '87654321';
const OWNER_PASSWORD = 'ZebraDemoPass123';
const DELEGATED_EMAIL = 'delegated@demo.local';
const DELEGATED_PIN = '246810';
const DELEGATED_PASSWORD = 'YakDemoPass1234';

const ENV = Object.assign({}, process.env, {
  NODE_ENV: 'development', PORT: String(PORT), DB_PATH,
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

async function setupAndLogin(email, pin, password) {
  const first = await req('POST', '/api/auth/login', { body: { email, pin } });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.setupRequired, true, 'setup required for ' + email);
  const setup = await req('POST', '/api/auth/security-setup', {
    token: first.json.token, body: { password }
  });
  assert.equal(setup.status, 200, setup.text);
  const login = await req('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(login.status, 200, login.text);
  return login.json;
}

async function stepUp(token, password) {
  const r = await req('POST', '/api/auth/step-up', { token, body: { password } });
  assert.equal(r.status, 200, r.text);
}

test('v8.9.25 owner never needs another admin approval', async (t) => {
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
  assert.equal(owner.user.isOwner, true);
  const ownerToken = owner.token;
  const ownerId = owner.user.id;

  let delegatedId;
  await t.test('sole owner creates delegated admin immediately (step-up only)', async () => {
    await stepUp(ownerToken, OWNER_PASSWORD);
    const r = await req('POST', '/api/staff', {
      token: ownerToken,
      body: {
        name: 'Delegated Demo', role: 'admin', email: DELEGATED_EMAIL,
        pin: DELEGATED_PIN, department: 'Administration',
        adminPermissions: ['staff_roles', 'approvals', 'backup', 'exports', 'price_management']
      }
    });
    assert.equal(r.status, 200, r.text);
    delegatedId = r.json.id;
  });

  const delegated = await setupAndLogin(DELEGATED_EMAIL, DELEGATED_PIN, DELEGATED_PASSWORD);
  const delegatedToken = delegated.token;
  assert.equal(delegated.user.isOwner, false);

  // Jacob's exact flow: owner editing staff accounts with a second
  // admin present must NOT be told to get another admin to approve.
  let receptionistId;
  await t.test('owner staff create/edit/role ticks immediate with second admin present', async () => {
    await stepUp(ownerToken, OWNER_PASSWORD);
    const created = await req('POST', '/api/staff', {
      token: ownerToken,
      body: { name: 'Reception Demo', role: 'receptionist',
        email: 'reception@demo.local', pin: '135790', department: 'Front desk' }
    });
    assert.equal(created.status, 200, created.text);
    receptionistId = created.json.id;

    const edited = await req('PUT', '/api/staff/' + receptionistId, {
      token: ownerToken, body: { role: 'scientist', department: 'Laboratory' }
    });
    assert.equal(edited.status, 200, edited.text);
    assert.equal(edited.json.role, 'scientist');

    const ticks = await req('PUT', '/api/staff/' + delegatedId, {
      token: ownerToken,
      body: { adminPermissions: ['staff_roles', 'approvals', 'backup', 'exports', 'price_management', 'income'] }
    });
    assert.equal(ticks.status, 200, ticks.text);
    assert.ok(ticks.json.adminPermissions.includes('income'));

    const sidebar = await req('PUT', '/api/staff/' + receptionistId + '/sidebar-permissions', {
      token: ownerToken, body: { sidebarPages: ['dashboard.html'] }
    });
    assert.equal(sidebar.status, 200, sidebar.text);

    const price = await req('PUT', '/api/prices/labTests/Demo%20Test', {
      token: ownerToken, body: { price: 42, name: 'Demo Test' }
    });
    assert.equal(price.status, 200, price.text);

    const backup = await req('GET', '/api/backup/download', { token: ownerToken });
    assert.equal(backup.status, 200, backup.text.slice(0, 200));
  });

  await t.test('delegated staff change waits, cannot self-approve, owner approves, retry works', async () => {
    await stepUp(delegatedToken, DELEGATED_PASSWORD);
    const first = await req('PUT', '/api/staff/' + receptionistId, {
      token: delegatedToken, body: { role: 'receptionist' }
    });
    assert.equal(first.status, 202, first.text);
    assert.equal(first.json.approvalRequired, true);
    const approvalId = first.json.approvalId;

    const self = await req('POST', '/api/security/approvals/' + approvalId + '/approve', {
      token: delegatedToken, body: {}
    });
    assert.equal(self.status, 403, self.text);

    await stepUp(ownerToken, OWNER_PASSWORD);
    const approve = await req('POST', '/api/security/approvals/' + approvalId + '/approve', {
      token: ownerToken, body: {}
    });
    assert.equal(approve.status, 200, approve.text);

    const retry = await req('PUT', '/api/staff/' + receptionistId, {
      token: delegatedToken, headers: { 'x-approval-id': approvalId },
      body: { role: 'receptionist' }
    });
    assert.equal(retry.status, 200, retry.text);
    assert.equal(retry.json.role, 'receptionist');
  });

  await t.test('delegated cannot grant beyond own ticks', async () => {
    await stepUp(delegatedToken, DELEGATED_PASSWORD);
    const r = await req('PUT', '/api/staff/' + delegatedId, {
      token: delegatedToken, body: { adminPermissions: ['staff_roles', 'security'] }
    });
    assert.equal(r.status, 403, r.text);
  });

  await t.test('legacy owner pending approvals: approve own, cancel own, retry closes', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(DB_PATH);
    const insert = db.prepare(
      'INSERT INTO sensitive_approvals (id, kind, title, detail, requested_by, ' +
      'requested_by_name, status, created_at, expires_at) VALUES (?,?,?,?,?,?,?, ?, ?)');
    const now = new Date();
    const exp = new Date(now.getTime() + 3600 * 1000).toISOString();
    insert.run('APR-LEGACY-1', 'role_change', 'Legacy owner request one', '',
      ownerId, 'Owner Demo', 'pending', now.toISOString(), exp);
    insert.run('APR-LEGACY-2', 'role_change', 'Legacy owner request two', '',
      ownerId, 'Owner Demo', 'pending', now.toISOString(), exp);
    insert.run('APR-LEGACY-3', 'price_change', 'Price change: Legacy to GHS 99.00', '',
      ownerId, 'Owner Demo', 'pending', now.toISOString(), exp);
    db.close();

    await stepUp(ownerToken, OWNER_PASSWORD);
    const list = await req('GET', '/api/security/approvals', { token: ownerToken });
    assert.equal(list.status, 200, list.text);
    assert.equal(list.json.actorIsOwner, true);
    const legacy = list.json.approvals.find(a => a.id === 'APR-LEGACY-1');
    assert.equal(legacy.ownerRequested, true);
    assert.equal(legacy.canApprove, true);
    assert.equal(legacy.canCancel, true);

    const approve = await req('POST', '/api/security/approvals/APR-LEGACY-1/approve', {
      token: ownerToken, body: {}
    });
    assert.equal(approve.status, 200, approve.text);

    const cancel = await req('POST', '/api/security/approvals/APR-LEGACY-2/cancel', {
      token: ownerToken, body: {}
    });
    assert.equal(cancel.status, 200, cancel.text);

    // Repeating the action itself closes the stale pending request.
    const price = await req('PUT', '/api/prices/labTests/Legacy', {
      token: ownerToken, body: { price: 99, name: 'Legacy' }
    });
    assert.equal(price.status, 200, price.text);
    const after = await req('GET', '/api/security/approvals', { token: ownerToken });
    const byId = Object.fromEntries(after.json.approvals.map(a => [a.id, a.status]));
    assert.equal(byId['APR-LEGACY-1'], 'approved');
    assert.equal(byId['APR-LEGACY-2'], 'cancelled');
    assert.equal(byId['APR-LEGACY-3'], 'executed');
  });

  await t.test('clinical/financial four-eyes rules untouched', () => {
    const encounters = fs.readFileSync(path.join(BACKEND, 'routes', 'encounters.js'), 'utf8');
    assert.match(encounters, /four_eyes_required/);
    const refunds = fs.readFileSync(path.join(BACKEND, 'utils', 'refunds.js'), 'utf8');
    assert.match(refunds, /second_admin_required/);
    const deletion = fs.readFileSync(path.join(BACKEND, 'utils', 'deletion-policy.js'), 'utf8');
    assert.match(deletion, /second_admin_required/);
  });

  await t.test('version bumped to 8.9.36', () => {
    const root = path.join(BACKEND, '..');
    assert.ok(fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8')
      .includes('labcore-v8.9.36'));
    assert.ok(fs.readFileSync(path.join(root, 'staff-accounts.html'), 'utf8')
      .includes('?v=8.9.36'));
    assert.ok(fs.readFileSync(path.join(root, 'security-dashboard.html'), 'utf8')
      .includes('owner admin'));
  });
});
