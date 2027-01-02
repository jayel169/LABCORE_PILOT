// v8.9.52 AREA 2B — clear-prices resurrection, delegated/custom/DICOM
// bypasses, MFA enrolment, factory reset. Fictional demo data only,
// fresh isolated DB, real auth + page-access + delegated-admin gates,
// ephemeral port. NOT deployed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
require('express-async-errors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8950b-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8950b.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const auth = require('../middleware/auth');
const totp = require('../utils/totp');
const dicomUtil = require('../utils/dicom');
const { getConfiguredPrice } = require('../utils/pricing');

const PASSWORD = 'DemoPassphrase123';
const PW_HASH = bcrypt.hashSync(PASSWORD, 4);
const NOW = () => new Date().toISOString();

const app = express();
app.use(express.json());
app.use('/api', (req, res, next) => {
  if (/^\/auth\/(login|mfa\/enroll\/(start|confirm)|security-setup)/.test(req.path)) return next();
  return auth.requireAuth(req, res, next);
});
app.use('/api', require('../middleware/page-access').pageAccess);
app.use('/api', require('../middleware/delegated-admin').delegatedAdminGate);
app.use('/api/auth', require('../routes/auth'));
app.use('/api/patients', require('../routes/patients'));
app.use('/api/encounters', require('../routes/encounters'));
app.use('/api/specimens', require('../routes/specimens'));
app.use('/api/staff', require('../routes/staff'));
app.use('/api/backup', require('../routes/backup'));
app.use('/api/config', require('../routes/config'));
app.use('/api/dicom', require('../routes/dicom'));
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/stock-requests', require('../routes/stock-requests'));
app.use('/api/analytics', require('../routes/analytics'));
app.use('/api', require('../routes/commission'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
const tokens = {};
async function addStaff(id, role, extra = {}) {
  const now = NOW();
  await db.prepare(`INSERT INTO staff (id, name, role, department, email, pin_hash,
    password_hash, status, is_owner, admin_permissions_json, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, extra.name || ('Demo ' + id), role, extra.department || '',
      id + '@demo.local', PW_HASH, PW_HASH, 'active',
      extra.owner ? 1 : 0, JSON.stringify(extra.ticks || []), now);
  const staff = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  const token = auth.issueToken(staff);
  await db.prepare(`INSERT INTO sessions (token, staff_id, issued_at, expires_at,
    last_seen_at, step_up_at) VALUES (?,?,?,?,?,?)`)
    .run(auth.hashToken(token), id, now,
      new Date(Date.now() + 3600e3).toISOString(), now,
      extra.stepUp === false ? null : now);
  tokens[id] = token;
  return staff;
}
async function request(method, route, { user = 'owner', body, form, token } = {}) {
  const headers = {};
  const bearer = token || tokens[user];
  if (bearer) headers.authorization = 'Bearer ' + bearer;
  let payload;
  if (form) payload = form;
  else if (body != null) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(baseUrl + route, { method, headers, body: payload });
  let parsed = null;
  try { parsed = await res.json(); } catch (e) {}
  return { status: res.status, body: parsed };
}
function dicomForm(fields) {
  const form = new FormData();
  const buf = dicomUtil.buildSyntheticDicom({ rows: 16, columns: 16, modality: 'CR',
    studyDescription: 'Chest X-Ray (Demo)',
    sopInstanceUID: '1.2.3.' + crypto.randomUUID().replace(/-/g, '') });
  form.append('file', new Blob([buf]), 'demo.dcm');
  for (const [k, v] of Object.entries(fields || {})) form.append(k, v);
  return form;
}
function totpCode(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0;
  const bytes = [];
  for (const ch of secret.toUpperCase().replace(/=+$/, '')) {
    value = (value << 5) | alphabet.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const binary = digest.readUInt32BE(digest[19] & 15) & 0x7fffffff;
  return String(binary % 1000000).padStart(6, '0');
}

test.before(async () => {
  await db.ready;
  await addStaff('owner', 'admin', { owner: true, name: 'Owner Demo' });
  await addStaff('delegated', 'admin', { ticks: [] });
  await addStaff('delegated-backup', 'admin', { ticks: ['backup'] });
  await addStaff('delegated-settings', 'admin', { ticks: ['settings'] });
  await addStaff('receptionist', 'receptionist');
  await addStaff('scientist', 'scientist');
  await addStaff('radiographer', 'radiographer');
  await addStaff('radiologist', 'radiologist');
  await addStaff('radiologist2', 'radiologist');
  await addStaff('sonographer', 'sonographer');
  // Custom roles: prices-only (no effective base role), DICOM view-only.
  const now = NOW();
  for (const [slug, perms] of [['prices-only', ['prices.view']],
      ['dicom-viewer', ['imaging.view']]]) {
    await db.prepare(`INSERT INTO custom_roles (id, slug, name, permissions_json,
      created_at, updated_at) VALUES (?,?,?,?,?,?)`)
      .run('role-' + slug, slug, slug, JSON.stringify(perms), now, now);
  }
  await addStaff('custom-prices', 'custom:prices-only');
  await addStaff('custom-viewer', 'custom:dicom-viewer');
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

/* ---------- 1. clear-prices resurrection ---------- */
test('1: deleted price does not resurrect via sync, panel save, seed or defaults', async () => {
  const now = NOW();
  await db.prepare('INSERT INTO panels (id, name, code, data_json) VALUES (?,?,?,?)')
    .run('PANEL-DEMO', 'Demo Panel', 'DEMO',
      JSON.stringify({ id: 'PANEL-DEMO', name: 'Demo Panel', code: 'DEMO', price: 55, tests: [] }));
  await db.prepare('INSERT INTO prices (category, key, data_json) VALUES (?,?,?)')
    .run('labTests', 'Demo Panel', JSON.stringify({ price: 55, name: 'Demo Panel', code: 'DEMO' }));

  let r = await request('DELETE', '/prices/labTests/Demo%20Panel', { user: 'owner' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await getConfiguredPrice('labTests', 'Demo Panel'), null);
  // Price-needed tag/notification returns.
  const notes = await db.prepare(
    "SELECT id FROM notifications WHERE kind = 'price_needed'").all();
  assert.ok(notes.length >= 1, 'price-needed notification returned after delete');
  // Mirrored panel price stripped.
  const panel = JSON.parse((await db.prepare(
    "SELECT data_json FROM panels WHERE id = 'PANEL-DEMO'").get()).data_json);
  assert.equal(panel.price, undefined);

  // Stale browser sync cannot re-import it.
  r = await request('POST', '/prices/sync', { user: 'owner',
    body: { labTests: { 'Demo Panel': { price: 55, name: 'Demo Panel' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.inserted, 0);
  assert.equal(await getConfiguredPrice('labTests', 'Demo Panel'), null);

  // Stale panel save carrying the exact old amount cannot resurrect it.
  r = await request('PUT', '/panels/PANEL-DEMO', { user: 'owner',
    body: { id: 'PANEL-DEMO', name: 'Demo Panel', code: 'DEMO', price: 55, tests: [] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.needsPricing, true);
  assert.equal(await getConfiguredPrice('labTests', 'Demo Panel'), null);

  // Restart seeding into a configured centre does not resurrect prices.
  delete process.env.DISABLE_DEFAULT_CATALOGUE_SEED;
  const seeded = await require('../utils/seed-catalogue').seedDefaultCatalogue();
  process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';
  assert.ok(!seeded.seeded.some(x => x.startsWith('prices.')), seeded.seeded.join(','));
  assert.equal(await getConfiguredPrice('labTests', 'Demo Panel'), null);
  assert.equal(await getConfiguredPrice('labTests', 'Full Blood Count (FBC)'), null,
    'placeholder prices not seeded into configured centre');

  // No hardcoded default service price at billing.
  assert.equal(await getConfiguredPrice('services', 'OPD'), null);

  // Explicit re-price is the way back.
  r = await request('PUT', '/prices/labTests/Demo%20Panel', { user: 'owner',
    body: { price: 60, name: 'Demo Panel' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await getConfiguredPrice('labTests', 'Demo Panel'), 60);
});

test('1b: clear-all prices tombstones everything; sync stays blocked', async () => {
  let r = await request('POST', '/prices/clear-all', { user: 'owner',
    body: { confirm: 'CLEAR PRICES' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await getConfiguredPrice('labTests', 'Demo Panel'), null);
  r = await request('POST', '/prices/sync', { user: 'owner',
    body: { labTests: { 'Demo Panel': { price: 60, name: 'Demo Panel' } } } });
  assert.equal(r.body.inserted, 0);
  const prices = await request('GET', '/prices', { user: 'scientist' });
  assert.deepEqual(prices.body.labTests, {});
});

/* ---------- 2. delegated / custom bypasses ---------- */
test('2: delegated admin with no ticks cannot use unmapped admin surfaces', async () => {
  const cases = [
    ['PUT', '/panels/PANEL-DEMO', { name: 'Demo Panel', tests: [] }],
    ['POST', '/imaging/procedures', { name: 'Demo XR', modality: 'XR', price: 10 }],
    ['DELETE', '/referring-doctors/DOC-1', null],
    ['PATCH', '/stock-requests/REQ-1', { status: 'approved' }],
    ['POST', '/dicom/demo', {}],
    ['POST', '/notifications', { title: 'Broadcast demo' }],
    ['GET', '/analytics/person?staffId=owner', null]
  ];
  for (const [method, route, body] of cases) {
    const r = await request(method, route, { user: 'delegated', body });
    assert.equal(r.status, 403, method + ' ' + route + ' -> ' + JSON.stringify(r.body));
    assert.equal(r.body.error, 'admin_permission_required', method + ' ' + route);
  }
  // Own analytics / own notification stay shared.
  let r = await request('GET', '/analytics/person?staffId=delegated', { user: 'delegated' });
  assert.notEqual(r.body && r.body.error, 'admin_permission_required');
  r = await request('POST', '/notifications',
    { user: 'delegated', body: { title: 'Mine', staffName: 'Demo delegated' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // Settings tick alone cannot carry a price on a panel save.
  r = await request('PUT', '/panels/PANEL-DEMO', { user: 'delegated-settings',
    body: { name: 'Demo Panel', code: 'DEMO', price: 99, tests: [] } });
  assert.equal(r.status, 403);
  assert.equal(r.body.permission, 'price_management');
  r = await request('PUT', '/panels/PANEL-DEMO', { user: 'delegated-settings',
    body: { name: 'Demo Panel', code: 'DEMO', tests: [] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('2b: custom role without admin/clinical powers cannot reach admin or patient APIs', async () => {
  for (const route of ['/patients', '/encounters', '/staff', '/backup/status',
      '/specimens/SPEC-1/events']) {
    const r = await request('GET', route, { user: 'custom-prices' });
    assert.equal(r.status, 403, route + ' -> ' + r.status);
  }
  const prices = await request('GET', '/prices', { user: 'custom-prices' });
  assert.equal(prices.status, 200, 'prices stay viewable by all staff');
});

/* ---------- 2c. DICOM rules ---------- */
test('2c: sonographer no DICOM; radiologist/custom-viewer cannot upload', async () => {
  let r = await request('GET', '/dicom/patient/PAT-1/context', { user: 'sonographer' });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'sonographer_no_dicom');
  r = await request('POST', '/dicom/upload', { user: 'radiologist', form: dicomForm() });
  assert.equal(r.status, 403);
  r = await request('POST', '/dicom/upload', { user: 'custom-viewer', form: dicomForm() });
  assert.equal(r.status, 403);
});

test('2d: DICOM upload payment gate + locked study + measurement assignment', async () => {
  const now = NOW();
  await db.prepare(`INSERT INTO patients (id, full_name, data_json, created_at, updated_at)
    VALUES (?,?,?,?,?)`).run('PAT-DEMO', 'Demo Patient',
    JSON.stringify({ id: 'PAT-DEMO', encounters: [] }), now, now);
  await db.prepare(`INSERT INTO encounters (visit_id, patient_id, date, service,
    status, created_at, data_json) VALUES (?,?,?,?,?,?,?)`)
    .run('VIS-DEMO', 'PAT-DEMO', now.slice(0, 10), 'Radiology', 'Waiting', now,
      JSON.stringify({ billing: [{ item: 'Chest X-Ray (Demo)', amount: 100 }],
        amountPaid: 0, paymentStatus: 'unpaid' }));
  await db.prepare(`INSERT INTO imaging_studies (id, patient_id, visit_id, modality,
    study_description, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run('IMG-DEMO', 'PAT-DEMO', 'VIS-DEMO', 'XR', 'Chest X-Ray (Demo)',
      'Requested', now, now);

  // Upload onto unpaid Requested study: work cannot start.
  let r = await request('POST', '/dicom/upload', { user: 'radiographer',
    form: dicomForm({ studyId: 'IMG-DEMO' }) });
  assert.equal(r.status, 402, JSON.stringify(r.body));
  assert.equal(r.body.error, 'payment_required');
  // Patient-first auto-create cannot bypass either, and creates nothing.
  const before = (await db.prepare('SELECT COUNT(*) AS n FROM imaging_studies').get()).n;
  r = await request('POST', '/dicom/patient/PAT-DEMO/upload',
    { user: 'radiographer', form: dicomForm({ studyId: '__new' }) });
  assert.equal(r.status, 402, JSON.stringify(r.body));
  const after = (await db.prepare('SELECT COUNT(*) AS n FROM imaging_studies').get()).n;
  assert.equal(after, before);

  // Pay the visit: upload works.
  await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
    .run(JSON.stringify({ billing: [{ item: 'Chest X-Ray (Demo)', amount: 100 }],
      amountPaid: 100, paymentStatus: 'paid' }), 'VIS-DEMO');
  r = await request('POST', '/dicom/upload', { user: 'radiographer',
    form: dicomForm({ studyId: 'IMG-DEMO' }) });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  const instanceId = r.body.id;

  // Locked (verified) study refuses further uploads.
  await db.prepare("UPDATE imaging_studies SET status = 'Verified' WHERE id = 'IMG-DEMO'").run();
  r = await request('POST', '/dicom/upload', { user: 'radiographer',
    form: dicomForm({ studyId: 'IMG-DEMO' }) });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error, 'study_locked');

  // Measurement assignment lock + view-only custom role.
  await db.prepare(`UPDATE imaging_studies SET status = 'With Radiologist',
    assigned_to_id = 'radiologist2', assigned_to_name = 'Demo radiologist2'
    WHERE id = 'IMG-DEMO'`).run();
  const measure = { kind: 'length', points: [{ x: 1, y: 1 }, { x: 5, y: 5 }], value: 10 };
  r = await request('POST', '/dicom/instances/' + instanceId + '/measurements',
    { user: 'radiologist', body: measure });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error, 'assigned_to_other');
  r = await request('POST', '/dicom/instances/' + instanceId + '/measurements',
    { user: 'custom-viewer', body: measure });
  assert.equal(r.status, 403, 'view-only custom role writes no measurements');
  r = await request('POST', '/dicom/instances/' + instanceId + '/measurements',
    { user: 'radiologist2', body: measure });
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

/* ---------- 3. MFA enrolment ---------- */
test('3: MFA re-enrolment needs password and never silently disables MFA', async () => {
  // Session WITHOUT a recent step-up: password must be re-proved.
  await addStaff('scientist-mfa', 'scientist', { stepUp: false });
  const oldSecret = totp.generateSecret();
  await db.prepare('UPDATE staff SET mfa_enabled = 1, mfa_secret_enc = ? WHERE id = ?')
    .run(totp.encryptSecret(oldSecret), 'scientist-mfa');

  let r = await request('POST', '/auth/mfa/enroll/start',
    { user: 'scientist-mfa', body: {} });
  assert.equal(r.status, 401);
  assert.equal(r.body.error, 'mfa_password_required');
  r = await request('POST', '/auth/mfa/enroll/start',
    { user: 'scientist-mfa', body: { password: 'wrong-password' } });
  assert.equal(r.status, 401);
  let staff = await db.prepare('SELECT * FROM staff WHERE id = ?').get('scientist-mfa');
  assert.equal(staff.mfa_enabled, 1, 'MFA still on after failed starts');
  assert.equal(totp.decryptSecret(staff.mfa_secret_enc), oldSecret);

  r = await request('POST', '/auth/mfa/enroll/start',
    { user: 'scientist-mfa', body: { password: PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const newSecret = r.body.secret;
  staff = await db.prepare('SELECT * FROM staff WHERE id = ?').get('scientist-mfa');
  assert.equal(staff.mfa_enabled, 1, 'MFA stays on until new code confirmed');
  assert.equal(totp.decryptSecret(staff.mfa_secret_enc), oldSecret,
    'active secret untouched by start');

  r = await request('POST', '/auth/mfa/enroll/confirm',
    { user: 'scientist-mfa', body: { code: '000000' } });
  assert.equal(r.status, 401);
  staff = await db.prepare('SELECT * FROM staff WHERE id = ?').get('scientist-mfa');
  assert.equal(staff.mfa_enabled, 1);

  r = await request('POST', '/auth/mfa/enroll/confirm',
    { user: 'scientist-mfa', body: { code: totpCode(newSecret) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  staff = await db.prepare('SELECT * FROM staff WHERE id = ?').get('scientist-mfa');
  assert.equal(staff.mfa_enabled, 1);
  assert.equal(totp.decryptSecret(staff.mfa_secret_enc), newSecret);
  assert.match(read('security.html'), /mfa_password_required|Enter your current password/);
});

test('3b: setup-challenge enrolment still works without password', async () => {
  const now = NOW();
  const token = jwt.sign({ sub: 'receptionist', setup: true, jti: crypto.randomUUID() },
    auth.JWT_SECRET, { expiresIn: '10m', algorithm: 'HS256' });
  await db.prepare(`INSERT INTO sessions (token, staff_id, issued_at, expires_at,
    last_seen_at) VALUES (?,?,?,?,?)`)
    .run(auth.hashToken(token), 'receptionist', now,
      new Date(Date.now() + 600e3).toISOString(), now);
  let r = await request('POST', '/auth/mfa/enroll/start', { token, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await request('POST', '/auth/mfa/enroll/confirm',
    { token, body: { code: totpCode(r.body.secret) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.mfaEnabled, true);
});

/* ---------- 4. factory reset (last: wipes data) ---------- */
test('4: factory reset owner-only, typed confirm + step-up, no resurrection/lockout', async () => {
  // Delegated admin WITH backup tick still cannot factory-reset.
  let r = await request('POST', '/backup/factory-reset',
    { user: 'delegated-backup', body: { confirm: 'DELETE ALL DATA' } });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'owner_only');
  // Owner without step-up cannot either.
  await addStaff('owner2', 'admin', { owner: true, stepUp: false });
  r = await request('POST', '/backup/factory-reset',
    { user: 'owner2', body: { confirm: 'DELETE ALL DATA' } });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'step_up_required');
  // Owner with wrong phrase: nothing wiped.
  r = await request('POST', '/backup/factory-reset',
    { user: 'owner', body: { confirm: 'delete all data' } });
  assert.equal(r.status, 400);

  // Rows that must not survive/resurrect + legacy deleted staff email.
  const now = NOW();
  await db.prepare(`INSERT INTO email_outbox (id, template, email, subject, body, created_at)
    VALUES ('MAIL-1', 'demo', 'demo@demo.local', 'Demo', 'Demo', ?)`).run(now);
  await db.prepare(`INSERT INTO specimen_catalogue (id, kind, name, name_key)
    VALUES ('CAT-1', 'sample_type', 'Demo Type', 'demo type')`).run();
  await db.prepare(`INSERT INTO notification_user_state (user_id, notification_id)
    VALUES ('owner', 'NOTIF-1')`).run();
  const approvals = await db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sensitive_approvals'").get();
  if (approvals) {
    const cols = await db.prepare('PRAGMA table_info(sensitive_approvals)').all();
    const names = cols.map(c => c.name);
    const vals = names.map(n => n === 'id' ? 'APPR-1' : n === 'status' ? 'approved' : 'demo');
    await db.prepare('INSERT INTO sensitive_approvals (' + names.join(',') +
      ') VALUES (' + names.map(() => '?').join(',') + ')').run(...vals);
  }
  await db.prepare(`INSERT INTO staff (id, name, role, email, pin_hash, status,
    deleted_at, created_at) VALUES ('deleted-demo', 'Deleted Demo', 'receptionist',
    'reuse@demo.local', 'x', 'disabled', ?, ?)`).run(now, now);
  const staffBefore = (await db.prepare('SELECT COUNT(*) AS n FROM staff').get()).n;

  r = await request('POST', '/backup/factory-reset',
    { user: 'owner', body: { confirm: 'DELETE ALL DATA' } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));

  for (const table of ['patients', 'prices', 'panels', 'email_outbox',
      'specimen_catalogue', 'notification_user_state', 'dicom_measurements',
      'sensitive_approvals', 'sessions']) {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM ' + table).get();
    assert.equal(row.n, 0, table + ' wiped');
  }
  const staffAfter = (await db.prepare('SELECT COUNT(*) AS n FROM staff').get()).n;
  assert.equal(staffAfter, staffBefore, 'staff accounts kept, nobody resurrected/removed');
  const owner = await db.prepare("SELECT * FROM staff WHERE id = 'owner'").get();
  assert.equal(owner.is_owner, 1);
  assert.ok(owner.password_hash, 'owner password kept');
  const deleted = await db.prepare("SELECT * FROM staff WHERE id = 'deleted-demo'").get();
  assert.ok(deleted.deleted_at, 'deleted staff stays deleted');
  assert.ok(deleted.email.endsWith('@deleted.invalid'),
    'legacy deleted email anonymised for reuse: ' + deleted.email);

  // Owner can sign back in (not locked out) and reuse the freed email.
  r = await request('POST', '/auth/login', { token: '',
    body: { email: 'owner@demo.local', password: PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const ownerToken = r.body.token;
  assert.ok(ownerToken);
  r = await request('POST', '/staff', { token: ownerToken,
    body: { name: 'Fresh Demo', role: 'receptionist', email: 'reuse@demo.local',
      pin: '739284' } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
});
