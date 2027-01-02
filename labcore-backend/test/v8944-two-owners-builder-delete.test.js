// LabCore Pilot v8.9.44 — two Owner Administrators, Builder-only
// setup, visible Delete Account. Fictional demo accounts only.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const BACKEND = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8944-owner-'));
const PORT = 22000 + Math.floor(Math.random() * 12000);
const BASE = 'http://127.0.0.1:' + PORT;

const OWNER = { email: 'owner@demo.local', pin: '73928146', password: 'CobaltRiverStone123' };
const READY = { email: 'ready-admin@demo.local', pin: '481739', password: 'AmberHarbourLight123' };
const TEMP = { email: 'temp-admin@demo.local', pin: '592847' };
const INACTIVE = { email: 'inactive-admin@demo.local', pin: '739184', password: 'VelvetMountainTrail123' };
const SCIENTIST = { email: 'scientist@demo.local', pin: '628491', password: 'CopperGardenBridge123' };
const THIRD = { email: 'third-admin@demo.local', pin: '491837', password: 'SilverWillowMeadow123' };
const RECEPTION = { email: 'reception@demo.local', pin: '481592', password: 'GoldenMeadowStream123' };
const NOHIST = { email: 'nohist@demo.local', pin: '592817' };

const ENV = Object.assign({}, process.env, {
  NODE_ENV: 'development', PORT: String(PORT),
  DB_PATH: path.join(tempDir, 'v8944-owner.sqlite'),
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  MFA_ENCRYPTION_KEY: crypto.randomBytes(24).toString('hex'),
  BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  AUDIT_HMAC_KEY: crypto.randomBytes(24).toString('hex'),
  ADMIN_EMAIL: OWNER.email, ADMIN_NAME: 'Owner Demo', ADMIN_PIN: OWNER.pin,
  REQUIRE_ADMIN_MFA: 'false',
  DISABLE_DEFAULT_CATALOGUE_SEED: 'true',
  IMAGING_DISK_ROOT: path.join(tempDir, 'imaging'),
  CORS_ORIGIN: BASE
});
delete ENV.DATABASE_URL;
delete ENV.ADMIN_RECOVERY_EMAIL;
delete ENV.ADMIN_RECOVERY_PIN;
delete ENV.ADMIN_RECOVERY_CONFIRM;
delete ENV.TELEGRAM_BOT_TOKEN;
delete ENV.TELEGRAM_ALLOWED_CHAT_IDS;
delete ENV.TELEGRAM_WEBHOOK_SECRET;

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

async function setupAndLogin(account) {
  const first = await req('POST', '/api/auth/login', {
    body: { email: account.email, pin: account.pin }
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.setupRequired, true, 'setup required for ' + account.email);
  const setup = await req('POST', '/api/auth/security-setup', {
    token: first.json.token, body: { password: account.password }
  });
  assert.equal(setup.status, 200, setup.text);
  assert.equal(setup.json.signInRequired, true);
  return login(account);
}

async function login(account) {
  const r = await req('POST', '/api/auth/login', {
    body: { email: account.email, password: account.password }
  });
  assert.equal(r.status, 200, r.text);
  return r.json;
}

async function stepUp(token, password) {
  const r = await req('POST', '/api/auth/step-up', { token, body: { password } });
  assert.equal(r.status, 200, r.text);
}

async function createStaff(ownerToken, body) {
  await stepUp(ownerToken, OWNER.password);
  const r = await req('POST', '/api/staff', { token: ownerToken, body });
  assert.equal(r.status, 200, r.text);
  return r.json;
}

async function staffList(token) {
  const r = await req('GET', '/api/staff', { token });
  assert.equal(r.status, 200, r.text);
  return Array.isArray(r.json) ? r.json : (r.json.staff || []);
}


function ownersOf(list) { return list.filter(s => s.isOwner); }

test('v8.9.44 two owners + builder + delete account API', async (t) => {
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
  assert.equal((await req('GET', '/api/health')).json.version, '8.9.46');

  const ownerLogin = await setupAndLogin(OWNER);
  assert.equal(ownerLogin.user.isOwner, true);
  assert.equal(ownerLogin.user.isBuilderAdmin, true, 'sole owner migrated to Builder');
  const ownerId = ownerLogin.user.id;
  let ownerToken = ownerLogin.token;

  const ready = await createStaff(ownerToken, {
    name: 'Pastor Demo', role: 'admin', email: READY.email, pin: READY.pin,
    department: 'Administration', adminPermissions: ['income', 'exports', 'staff_roles']
  });
  const temp = await createStaff(ownerToken, {
    name: 'Temp Admin Demo', role: 'admin', email: TEMP.email, pin: TEMP.pin,
    department: 'Administration', adminPermissions: []
  });
  const inactive = await createStaff(ownerToken, {
    name: 'Inactive Admin Demo', role: 'admin', email: INACTIVE.email,
    pin: INACTIVE.pin, department: 'Administration', adminPermissions: []
  });
  const third = await createStaff(ownerToken, {
    name: 'Third Admin Demo', role: 'admin', email: THIRD.email, pin: THIRD.pin,
    department: 'Administration', adminPermissions: ['staff_roles', 'settings', 'readiness', 'backup']
  });
  const scientist = await createStaff(ownerToken, {
    name: 'Scientist Demo', role: 'scientist', email: SCIENTIST.email,
    pin: SCIENTIST.pin, department: 'Laboratory'
  });
  const reception = await createStaff(ownerToken, {
    name: 'Reception Demo', role: 'receptionist', email: RECEPTION.email,
    pin: RECEPTION.pin, department: 'Reception'
  });
  const nohist = await createStaff(ownerToken, {
    name: 'No History Demo', role: 'scientist', email: NOHIST.email,
    pin: NOHIST.pin, department: 'Laboratory'
  });

  const readyLogin = await setupAndLogin(READY);
  let readyToken = readyLogin.token;
  assert.equal(readyLogin.user.isOwner, false);
  assert.equal(readyLogin.user.isBuilderAdmin, false);
  await setupAndLogin(INACTIVE);
  const thirdLogin = await setupAndLogin(THIRD);
  const scientistLogin = await setupAndLogin(SCIENTIST);
  const receptionLogin = await setupAndLogin(RECEPTION);

  await stepUp(ownerToken, OWNER.password);
  assert.equal((await req('POST', '/api/staff/' + inactive.id + '/disable',
    { token: ownerToken, body: {} })).status, 200);

  await t.test('DTO: passwordSet + builder flags, exactly one builder', async () => {
    const list = await staffList(ownerToken);
    const byId = Object.fromEntries(list.map(s => [s.id, s]));
    assert.equal(byId[ownerId].isBuilderAdmin, true);
    assert.equal(byId[ready.id].isBuilderAdmin, false);
    assert.equal(list.filter(s => s.isBuilderAdmin).length, 1);
    assert.equal(byId[temp.id].passwordSet, false);
    assert.equal(byId[ready.id].passwordSet, true);
    assert.ok(!JSON.stringify(list).includes('password_hash'));
    assert.equal(ownersOf(list).length, 1);
  });

  await t.test('builder gates before promotion: delegated/receptionist blocked, builder allowed', async () => {
    for (const [label, token] of [['delegated', thirdLogin.token], ['receptionist', receptionLogin.token]]) {
      for (const route of ['/api/golive/checklist', '/api/golive/import/samples',
        '/api/whatsapp/templates', '/api/email/templates', '/api/telegram/status']) {
        const r = await req('GET', route, { token });
        assert.equal(r.status, 403, label + ' ' + route + ' ' + r.text);
      }
      const waSet = await req('PUT', '/api/whatsapp/settings', { token, body: { live: true } });
      assert.equal(waSet.status, 403, label + ' whatsapp settings');
      const emSet = await req('PUT', '/api/email/settings', { token, body: { live: true } });
      assert.equal(emSet.status, 403, label + ' email settings');
    }
    assert.equal((await req('GET', '/api/golive/checklist', { token: ownerToken })).status, 200);
    assert.equal((await req('GET', '/api/whatsapp/templates', { token: ownerToken })).status, 200);
    assert.equal((await req('GET', '/api/email/templates', { token: ownerToken })).status, 200);
    const tg = await req('GET', '/api/telegram/status', { token: ownerToken });
    assert.equal(tg.status, 200, tg.text);
    assert.equal(tg.json.token, undefined); assert.equal(tg.json.webhookSecret, undefined); assert.equal(tg.json.allowedChatIds, undefined);
    // Operational status minimal for non-builder admin.
    const st = await req('GET', '/api/whatsapp/status', { token: thirdLogin.token });
    assert.equal(st.status, 200, st.text);
    assert.equal(st.json.config.tokenConfigured, undefined);
    assert.equal(st.json.config.senderNumber, undefined);
  });

  await t.test('make-owner blocked cases change nothing; old transfer removed', async () => {
    await stepUp(thirdLogin.token, THIRD.password);
    const delegated = await req('POST', '/api/staff/' + ready.id + '/make-owner',
      { token: thirdLogin.token, body: { confirm: 'MAKE OWNER ADMIN' } });
    assert.equal(delegated.status, 403); assert.equal(delegated.json.error, 'owner_only');
    const nonAdmin = await req('POST', '/api/staff/' + ready.id + '/make-owner',
      { token: scientistLogin.token, body: { confirm: 'MAKE OWNER ADMIN' } });
    assert.equal(nonAdmin.status, 403);

    const freshOwner = await login(OWNER); ownerToken = freshOwner.token;
    const noStep = await req('POST', '/api/staff/' + ready.id + '/make-owner',
      { token: ownerToken, body: { confirm: 'MAKE OWNER ADMIN' } });
    assert.equal(noStep.status, 403); assert.equal(noStep.json.error, 'step_up_required');
    const wrongPw = await req('POST', '/api/auth/step-up',
      { token: ownerToken, body: { password: 'WrongPassword123' } });
    assert.equal(wrongPw.status, 401);

    await stepUp(ownerToken, OWNER.password);
    const cases = [
      [ready.id, { confirm: 'make owner admin' }, 400, 'confirm_required'],
      [ownerId, { confirm: 'MAKE OWNER ADMIN' }, 400, 'already_owner'],
      ['missing-id', { confirm: 'MAKE OWNER ADMIN' }, 404, 'not_found'],
      [scientist.id, { confirm: 'MAKE OWNER ADMIN' }, 400, 'not_active_admin'],
      [inactive.id, { confirm: 'MAKE OWNER ADMIN' }, 400, 'not_active_admin'],
      [temp.id, { confirm: 'MAKE OWNER ADMIN' }, 400, 'password_setup_required']
    ];
    for (const [id, body, status, error] of cases) {
      const r = await req('POST', '/api/staff/' + id + '/make-owner', { token: ownerToken, body });
      assert.equal(r.status, status, id + ' ' + r.text);
      assert.equal(r.json.error, error, id);
      assert.match(r.json.message, /Nothing was changed/);
    }
    const old = await req('POST', '/api/staff/' + ready.id + '/transfer-ownership',
      { token: ownerToken, body: { confirm: 'TRANSFER OWNERSHIP' } });
    assert.equal(old.status, 410); assert.equal(old.json.error, 'transfer_removed');
    assert.equal(ownersOf(await staffList(ownerToken)).length, 1);
  });

  await t.test('step-down blocked while sole owner', async () => {
    await stepUp(ownerToken, OWNER.password);
    const r = await req('POST', '/api/staff/me/step-down-owner',
      { token: ownerToken, body: { confirm: 'REMOVE MY OWNER ADMIN' } });
    assert.equal(r.status, 400); assert.equal(r.json.error, 'last_owner');
  });

  let pastorToken;
  await t.test('make second owner: Jacob stays owner+builder, Pastor owner not builder, target session revoked', async () => {
    await stepUp(ownerToken, OWNER.password);
    const made = await req('POST', '/api/staff/' + ready.id + '/make-owner',
      { token: ownerToken, body: { confirm: 'MAKE OWNER ADMIN' } });
    assert.equal(made.status, 200, made.text);
    assert.equal(made.json.ownerCount, 2);
    assert.match(made.json.message, /remain an Owner Admin too/);
    // Acting owner session still valid.
    assert.equal((await req('GET', '/api/auth/me', { token: ownerToken })).status, 200);
    // Target old session revoked.
    assert.equal((await req('GET', '/api/auth/me', { token: readyToken })).status, 401);
    const pastor = await login(READY); pastorToken = pastor.token;
    assert.equal(pastor.user.isOwner, true);
    assert.equal(pastor.user.isBuilderAdmin, false);
    assert.equal(pastor.user.adminPermissions.length, 16);
    const list = await staffList(ownerToken);
    assert.equal(ownersOf(list).length, 2);
    assert.equal(list.filter(s => s.isBuilderAdmin).length, 1);
    const audit = await req('GET', '/api/audit?event=staff.owner_admin_granted&limit=5',
      { token: ownerToken });
    assert.equal(audit.json.length, 1);
    const notes = await req('GET', '/api/notifications', { token: pastorToken });
    assert.ok(notes.json.some(n => n.title === 'New Owner Admin: Pastor Demo'));
  });

  await t.test('third owner blocked plainly', async () => {
    await stepUp(ownerToken, OWNER.password);
    const r = await req('POST', '/api/staff/' + third.id + '/make-owner',
      { token: ownerToken, body: { confirm: 'MAKE OWNER ADMIN' } });
    assert.equal(r.status, 400); assert.equal(r.json.error, 'two_owners_max');
    assert.match(r.json.message, /two Owner Administrators/);
  });

  await t.test('co-owner cannot touch other owner/builder; normal owner surfaces work; builder setup 403', async () => {
    // Normal owner/admin surface.
    assert.equal((await req('GET', '/api/staff', { token: pastorToken })).status, 200);
    assert.equal((await req('GET', '/api/golive/backup/status', { token: pastorToken })).status, 200);
    // Builder setup blocked for Pastor.
    for (const route of ['/api/golive/checklist', '/api/golive/import/samples',
      '/api/whatsapp/templates', '/api/email/templates', '/api/telegram/status']) {
      const r = await req('GET', route, { token: pastorToken });
      assert.equal(r.status, 403, route + ' ' + r.text);
      assert.equal(r.json.error, 'builder_only', route);
    }
    for (const [method, route, body] of [
      ['POST', '/api/golive/mode', { live: true }],
      ['PUT', '/api/whatsapp/settings', { live: true }],
      ['POST', '/api/whatsapp/test', { phone: '0240000000' }],
      ['PUT', '/api/email/settings', { live: true }],
      ['PUT', '/api/email/templates', { templates: {} }],
      ['POST', '/api/email/test', { email: 'x@demo.local' }]
    ]) {
      const r = await req(method, route, { token: pastorToken, body });
      assert.equal(r.status, 403, method + ' ' + route + ' ' + r.text);
    }
    // Operational messaging status/outbox still reachable (not live => admin queue allowed).
    assert.equal((await req('GET', '/api/whatsapp/status', { token: pastorToken })).status, 200);
    assert.equal((await req('GET', '/api/email/status', { token: pastorToken })).status, 200);
    assert.equal((await req('GET', '/api/whatsapp/outbox', { token: pastorToken })).status, 200);
    assert.equal((await req('GET', '/api/email/outbox', { token: pastorToken })).status, 200);
    // Cannot alter Jacob.
    await stepUp(pastorToken, READY.password);
    const attempts = [
      ['PUT', '/api/staff/' + ownerId, { role: 'receptionist' }],
      ['PUT', '/api/staff/' + ownerId, { adminPermissions: [] }],
      ['PUT', '/api/staff/' + ownerId + '/sidebar-permissions', { sidebarPages: [] }],
      ['POST', '/api/staff/' + ownerId + '/disable', {}],
      ['POST', '/api/staff/' + ownerId + '/reset-pin', { newPin: '739281' }],
      ['DELETE', '/api/staff/' + ownerId, { confirm: 'EMP-00001' }]
    ];
    for (const [method, route, body] of attempts) {
      const r = await req(method, route, { token: pastorToken, body });
      assert.equal(r.status, 403, method + ' ' + route + ' ' + r.text);
    }
    // Jacob cannot alter Pastor either.
    await stepUp(ownerToken, OWNER.password);
    for (const [method, route, body] of [
      ['PUT', '/api/staff/' + ready.id, { role: 'receptionist' }],
      ['POST', '/api/staff/' + ready.id + '/disable', {}],
      ['POST', '/api/staff/' + ready.id + '/reset-pin', { newPin: '739281' }],
      ['DELETE', '/api/staff/' + ready.id, { confirm: 'x' }]
    ]) {
      const r = await req(method, route, { token: ownerToken, body });
      assert.equal(r.status, 403, method + ' ' + route + ' ' + r.text);
    }
    const list = await staffList(ownerToken);
    assert.equal(ownersOf(list).length, 2);
    assert.equal(list.find(s => s.id === ownerId).isBuilderAdmin, true);
  });

  await t.test('delete account: delegated blocked, preview modes, typed+step-up, history tombstone, ID reserved', async () => {
    const delegatedPreview = await req('GET',
      '/api/staff/' + scientist.id + '/deletion-preview', { token: thirdLogin.token });
    assert.equal(delegatedPreview.status, 403);
    assert.equal(delegatedPreview.json.error, 'owner_only');

    const nohistPreview = await req('GET',
      '/api/staff/' + nohist.id + '/deletion-preview', { token: ownerToken });
    assert.equal(nohistPreview.status, 200, nohistPreview.text);
    assert.equal(nohistPreview.json.mode, 'permanent');
    const sciPreview = await req('GET',
      '/api/staff/' + scientist.id + '/deletion-preview', { token: pastorToken });
    assert.equal(sciPreview.status, 200, sciPreview.text);
    assert.equal(sciPreview.json.mode, 'history_retained');
    assert.ok(sciPreview.json.historyReasons.length >= 1);

    // Self / owner previews blocked.
    assert.equal((await req('GET', '/api/staff/' + ownerId + '/deletion-preview',
      { token: ownerToken })).status, 400);
    assert.equal((await req('GET', '/api/staff/' + ready.id + '/deletion-preview',
      { token: ownerToken })).status, 403);

    // Wrong typed confirmation changes nothing.
    await stepUp(ownerToken, OWNER.password);
    const wrong = await req('DELETE', '/api/staff/' + nohist.id,
      { token: ownerToken, body: { confirm: 'WRONG' } });
    assert.equal(wrong.status, 400); assert.equal(wrong.json.error, 'confirm_required');
    assert.ok((await staffList(ownerToken)).some(s => s.id === nohist.id));

    // Hard delete no-history.
    const del = await req('DELETE', '/api/staff/' + nohist.id,
      { token: ownerToken, body: { confirm: nohistPreview.json.confirmValue } });
    assert.equal(del.status, 200, del.text);
    assert.equal(del.json.mode, 'permanent');
    assert.ok(!(await staffList(ownerToken)).some(s => s.id === nohist.id));
    // Employee ID cannot be reused.
    await stepUp(ownerToken, OWNER.password);
    const reuse = await req('POST', '/api/staff', { token: ownerToken, body: {
      name: 'Reuse Demo', role: 'scientist', email: 'reuse@demo.local',
      pin: '817394', employeeId: nohistPreview.json.confirmValue, department: 'Laboratory'
    } });
    assert.equal(reuse.status, 409, reuse.text);

    // History account: Pastor (co-owner) may delete; tombstone.
    const sciEmp = sciPreview.json.confirmValue;
    await stepUp(pastorToken, READY.password);
    const delSci = await req('DELETE', '/api/staff/' + scientist.id,
      { token: pastorToken, body: { confirm: sciEmp } });
    assert.equal(delSci.status, 200, delSci.text);
    assert.equal(delSci.json.mode, 'history_retained');
    assert.ok(!(await staffList(ownerToken)).some(s => s.id === scientist.id),
      'deleted disappears from staff list');
    // Cannot sign in; old session revoked.
    assert.equal((await req('GET', '/api/auth/me', { token: scientistLogin.token })).status, 401);
    const relogin = await req('POST', '/api/auth/login',
      { body: { email: SCIENTIST.email, password: SCIENTIST.password } });
    assert.equal(relogin.status, 401);
    // Historical audit attribution retained.
    const audit = await req('GET', '/api/audit?event=staff.deleted&limit=10',
      { token: ownerToken });
    assert.ok(audit.json.some(a => /Scientist Demo/.test(a.note || '')));
    // Employee ID reuse blocked, but email reusable for fresh account.
    await stepUp(ownerToken, OWNER.password);
    const reuse2 = await req('POST', '/api/staff', { token: ownerToken, body: {
      name: 'Reuse Two Demo', role: 'scientist', email: 'reuse2@demo.local',
      pin: '394817', employeeId: sciEmp, department: 'Laboratory'
    } });
    assert.equal(reuse2.status, 409, reuse2.text);
    await stepUp(ownerToken, OWNER.password);
    const fresh = await req('POST', '/api/staff', { token: ownerToken, body: {
      name: 'Fresh Scientist Demo', role: 'scientist', email: SCIENTIST.email,
      pin: '817493', department: 'Laboratory'
    } });
    assert.equal(fresh.status, 200, fresh.text);
    assert.notEqual(fresh.json.employeeId, sciEmp);
  });

  await t.test('self-service name + password change (any role)', async () => {
    const wrong = await req('POST', '/api/auth/change-name', {
      token: receptionLogin.token,
      body: { name: 'Reception Renamed Demo', currentPassword: 'WrongPassword123' } });
    assert.equal(wrong.status, 401);
    const changed = await req('POST', '/api/auth/change-name', {
      token: receptionLogin.token,
      body: { name: '  Reception   Renamed Demo ', currentPassword: RECEPTION.password } });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.json.user.name, 'Reception Renamed Demo');
    assert.equal(changed.json.user.role, 'receptionist');
    const list = await staffList(ownerToken);
    assert.equal(list.find(x => x.id === reception.id).name, 'Reception Renamed Demo');
    const audit = await req('GET', '/api/audit?event=account.name_changed&limit=5',
      { token: ownerToken });
    assert.ok(audit.json.some(a => /Reception Demo/.test(a.note) && /Renamed/.test(a.note)));
    // Password: wrong current, reuse, then success -> signed out.
    const badPw = await req('POST', '/api/auth/change-password', {
      token: receptionLogin.token,
      body: { currentPassword: 'WrongPassword123', newPassword: 'NewMeadowRiver456' } });
    assert.equal(badPw.status, 401);
    const reusePw = await req('POST', '/api/auth/change-password', {
      token: receptionLogin.token,
      body: { currentPassword: RECEPTION.password, newPassword: RECEPTION.password } });
    assert.equal(reusePw.status, 400);
    const okPw = await req('POST', '/api/auth/change-password', {
      token: receptionLogin.token,
      body: { currentPassword: RECEPTION.password, newPassword: 'NewMeadowRiver456' } });
    assert.equal(okPw.status, 200, okPw.text);
    assert.equal((await req('GET', '/api/auth/me', { token: receptionLogin.token })).status, 401);
    const relogin = await req('POST', '/api/auth/login',
      { body: { email: RECEPTION.email, password: 'NewMeadowRiver456' } });
    assert.equal(relogin.status, 200, relogin.text);
    assert.equal(relogin.json.user.name, 'Reception Renamed Demo');
  });

  await t.test('self step-down: Pastor steps down, Jacob remains owner+builder; then Jacob sole-owner blocked', async () => {
    await stepUp(pastorToken, READY.password);
    const wrong = await req('POST', '/api/staff/me/step-down-owner',
      { token: pastorToken, body: { confirm: 'REMOVE OWNER' } });
    assert.equal(wrong.status, 400);
    const down = await req('POST', '/api/staff/me/step-down-owner',
      { token: pastorToken, body: { confirm: 'REMOVE MY OWNER ADMIN' } });
    assert.equal(down.status, 200, down.text);
    assert.equal((await req('GET', '/api/auth/me', { token: pastorToken })).status, 401);
    const pastorAgain = await login(READY);
    assert.equal(pastorAgain.user.isOwner, false);
    assert.equal(pastorAgain.user.delegatedAdmin, true);
    assert.equal(pastorAgain.user.adminPermissions.length, 16);
    const list = await staffList(ownerToken);
    assert.equal(ownersOf(list).length, 1);
    assert.equal(ownersOf(list)[0].id, ownerId);
    await stepUp(ownerToken, OWNER.password);
    const blocked = await req('POST', '/api/staff/me/step-down-owner',
      { token: ownerToken, body: { confirm: 'REMOVE MY OWNER ADMIN' } });
    assert.equal(blocked.status, 400); assert.equal(blocked.json.error, 'last_owner');
  });
});

test('v8.9.44 two-owner builder delete UI wiring', () => {
  const staff = read('staff-accounts.html');
  assert.match(staff, /Make Owner Admin/);
  assert.match(staff, /MAKE OWNER ADMIN/);
  assert.match(staff, /\/make-owner/);
  assert.doesNotMatch(staff, /Transfer Owner Admin|TRANSFER OWNERSHIP/);
  assert.match(staff, /Owner · Builder/);
  assert.match(staff, /Delete Account/);
  assert.match(staff, /deletion-preview/);
  assert.match(staff, /Old records keep their name for audit\/history/);
  assert.match(staff, /Remove my Owner Admin status/);
  assert.match(staff, /REMOVE MY OWNER ADMIN/);
  assert.match(staff, /step-down-owner/);
  assert.match(staff, /Builder-only go-live\/Readiness, WhatsApp, email and Telegram setup/);
  const acct = read('my-account.html');
  assert.match(acct, /Change name/);
  assert.match(acct, /change-name/);
  assert.match(acct, /Manage account security/);
  assert.match(staff, /passwordSet === true/);
  assert.match(staff, /has not set their own password yet/);
  const tabs = read('shared/labcore-admin-tabs.js');
  assert.match(tabs, /builder-only/);
  assert.match(tabs, /isBuilderAdmin/);
  for (const page of ['whatsapp.html', 'email.html']) {
    const html = read(page);
    assert.match(html, /builder-only/, page);
    assert.match(html, /isBuilder\(\)/, page);
  }
  const route = read('labcore-backend/routes/staff.js');
  assert.match(route, /two_owners_max/);
  assert.match(route, /transfer_removed/);
  assert.match(route, /history_retained/);
  assert.match(route, /BEGIN IMMEDIATE/);
  const db = read('labcore-backend/db/index.js');
  assert.match(db, /is_builder_admin/);
  assert.match(db, /idx_staff_single_builder/);
  assert.match(db, /DROP INDEX IF EXISTS idx_staff_single_owner/);
  assert.equal(JSON.parse(read('package.json')).version, '8.9.46');
  assert.ok(read('service-worker.js').includes('labcore-v8.9.46'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.46"));
});
