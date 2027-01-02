// LabCore Pilot v8.9.48 — encrypted off-site backup + monitoring.
// Fictional demo data + fake in-memory S3 only. No live patient data.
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
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8945-'));
process.env.DB_PATH = path.join(tempDir, 'unit.sqlite');
process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging');
delete process.env.DATABASE_URL;
delete process.env.SENTRY_DSN;

const db = require('../db');
const sec = require('../utils/security');
const offsite = require('../utils/offsite-backup');

class FakeS3 {
  constructor() { this.objects = new Map(); this.failPuts = 0; this.putAttempts = 0; }
  async send(cmd) {
    const name = cmd.constructor.name;
    const input = cmd.input;
    if (name === 'PutObjectCommand') {
      this.putAttempts++;
      if (this.failPuts > 0) { this.failPuts--; throw new Error('fake transient failure'); }
      let body = input.Body;
      if (!Buffer.isBuffer(body)) {
        const chunks = [];
        for await (const c of body) chunks.push(Buffer.from(c));
        body = Buffer.concat(chunks);
      }
      this.objects.set(input.Key, Buffer.from(body));
      return {};
    }
    if (name === 'GetObjectCommand') {
      if (!this.objects.has(input.Key)) { const e = new Error('NoSuchKey'); e.name = 'NoSuchKey'; throw e; }
      return { Body: this.objects.get(input.Key) };
    }
    if (name === 'ListObjectsV2Command') {
      const Contents = [...this.objects.keys()].filter(k => k.startsWith(input.Prefix || ''))
        .map(Key => ({ Key, Size: this.objects.get(Key).length, LastModified: new Date() }));
      return { Contents, IsTruncated: false };
    }
    if (name === 'DeleteObjectCommand') { this.objects.delete(input.Key); return {}; }
    throw new Error('unexpected command ' + name);
  }
}
function cfg(over = {}) {
  return Object.assign(offsite.config({
    BACKUP_S3_BUCKET: 'labcore-alisona-backups', AWS_REGION: 'auto',
    AWS_ACCESS_KEY_ID: 'fake-access', AWS_SECRET_ACCESS_KEY: 'fake-secret',
    S3_ENDPOINT: 'https://fake.r2.example', BACKUP_S3_PREFIX: 'labcore-alisona',
    IMAGING_DISK_ROOT: path.join(tempDir, 'imaging')
  }), over);
}
const actor = { id: 'builder-demo', name: 'Builder Demo', role: 'admin' };

test('v8.9.48 encrypted off-site backup engine (fake S3)', async (t) => {
  await t.test('plaintext / unencrypted off-site backup is refused', async () => {
    await assert.rejects(
      offsite.runDatabaseBackup(actor, { config: cfg({ encryptionConfigured: false }), client: new FakeS3(), quiet: true }),
      /refused.*BACKUP_ENCRYPTION_KEY/);
    await assert.rejects(
      offsite.runDatabaseBackup(actor, { config: cfg({ configured: false, missing: ['BACKUP_S3_BUCKET'] }), client: new FakeS3(), quiet: true }),
      /not configured/);
  });

  await t.test('retention: daily 30, weekly 12, monthly 12, newest never deleted', () => {
    const now = new Date('2027-06-01T02:00:00Z');
    const objects = [];
    for (let d = 0; d < 400; d += 1) {
      const date = new Date(now - d * 86400000);
      const stamp = date.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
      const key = 'labcore-alisona/database/' + date.toISOString().slice(0, 10) + '/' + stamp + '-labcore.db.enc';
      objects.push({ key }, { key: key + '.manifest.json.enc' }, { key: key + '.sha256' });
    }
    const plan = offsite.retentionPlan(objects, now);
    assert.ok(plan.keep.length >= 30 && plan.keep.length <= 60, 'keeps ' + plan.keep.length);
    assert.ok(!plan.delete.includes(plan.keep[0]), 'newest kept');
    assert.ok(plan.delete.length > 300, 'old daily copies pruned');
    assert.ok(plan.delete.every(k => k.startsWith('labcore-alisona/database/')));
  });

  const fake = new FakeS3();
  await t.test('database backup uploads encrypted object + encrypted manifest + checksum, with retry', async () => {
    fake.failPuts = 2; // first upload succeeds on 3rd attempt
    const r = await offsite.runDatabaseBackup(actor, { config: cfg(), client: fake, quiet: true });
    assert.equal(r.ok, true);
    assert.ok(fake.putAttempts >= 5, 'retried transient failures: ' + fake.putAttempts);
    const payload = fake.objects.get(r.key);
    assert.ok(sec.isEncryptedBackup(payload), 'payload encrypted before upload');
    assert.ok(!payload.includes(Buffer.from('patients')), 'no plaintext table data visible');
    const manifest = JSON.parse(sec.decryptBackup(fake.objects.get(r.key + '.manifest.json.enc')).toString('utf8'));
    assert.equal(manifest.sha256, crypto.createHash('sha256').update(payload).digest('hex'));
    assert.equal(manifest.encrypted, true);
    assert.equal(fake.objects.get(r.key + '.sha256').toString().trim(), manifest.sha256);
    assert.ok(manifest.tableCount > 10);
  });

  await t.test('imaging backup incremental + checksum + tombstone + purge', async () => {
    const root = path.join(tempDir, 'imaging');
    fs.mkdirSync(path.join(root, 'study-demo'), { recursive: true });
    fs.writeFileSync(path.join(root, 'study-demo', 'xray-demo.dcm'), 'FICTIONAL DEMO IMAGE BYTES');
    fs.writeFileSync(path.join(root, 'study-demo', 'scan-demo.jpg'), 'FICTIONAL DEMO SCAN');
    const first = await offsite.runImagingBackup(actor, { config: cfg(), client: fake, root, quiet: true });
    assert.equal(first.fileCount, 2); assert.equal(first.uploaded, 2);
    const second = await offsite.runImagingBackup(actor, { config: cfg(), client: fake, root, quiet: true });
    assert.equal(second.uploaded, 0); assert.equal(second.skipped, 2, 'unchanged files skipped');
    const manifest = JSON.parse(sec.decryptBackup(
      fake.objects.get('labcore-alisona/imaging/manifest-latest.json.enc')).toString('utf8'));
    const entry = manifest.entries['study-demo/xray-demo.dcm'];
    assert.ok(entry.objectKey.endsWith('.enc'));
    const plain = await offsite.decryptFileBuffer(fake.objects.get(entry.objectKey));
    assert.equal(plain.toString(), 'FICTIONAL DEMO IMAGE BYTES');
    // Delete locally: backup copy tombstoned, NOT instantly erased.
    fs.unlinkSync(path.join(root, 'study-demo', 'xray-demo.dcm'));
    const third = await offsite.runImagingBackup(actor, { config: cfg(), client: fake, root, quiet: true });
    assert.equal(third.tombstoned, 1);
    assert.ok(fake.objects.has(entry.objectKey), 'tombstoned backup copy retained');
    // After tombstone retention, purged.
    const later = new Date(Date.now() + 100 * 86400000);
    const fourth = await offsite.runImagingBackup(actor, { config: cfg(), client: fake, root, quiet: true, now: later });
    assert.equal(fourth.purged, 1);
    assert.ok(!fake.objects.has(entry.objectKey), 'expired tombstone purged');
  });

  await t.test('isolated off-site restore-test proves copy without touching live DB', async () => {
    const before = await db.prepare('SELECT COUNT(*) AS n FROM staff').get();
    const proof = await offsite.restoreTestOffsite(actor, { config: cfg(), client: fake });
    assert.equal(proof.ok, true, JSON.stringify(proof));
    assert.match(proof.integrity, /ok/);
    assert.ok(proof.tableCount > 10);
    assert.equal(proof.imagingProof.manifestFound, true);
    assert.match(proof.doesNotProve, /does not replace live data/);
    const after = await db.prepare('SELECT COUNT(*) AS n FROM staff').get();
    assert.equal(Number(after.n), Number(before.n), 'live DB untouched');
  });

  await t.test('monitoring status: no secrets, stale + next actions plain', async () => {
    const status = await offsite.monitoringStatus();
    const text = JSON.stringify(status);
    assert.ok(!text.includes('fake-secret') && !text.includes(process.env.BACKUP_ENCRYPTION_KEY));
    assert.equal(status.schedule.dailyTimeAccra, '02:00');
    assert.ok(status.nextActions.some(a => /UptimeRobot/.test(a)));
    assert.equal(status.monitoring.healthPath, '/api/health');
  });

  await t.test('static: Builder card, no live restore button, scheduler truthful', () => {
    const html = read('backup.html');
    assert.ok(html.includes('Backup &amp; Monitoring'));
    assert.ok(html.includes('Run off-site backup now'));
    assert.ok(html.includes('Restore-test off-site backup'));
    assert.ok(html.includes('no live restore button'));
    const scheduler = read('labcore-backend/utils/backup-scheduler.js');
    assert.ok(!scheduler.includes('child_process'), 'no spawned-child false-success path');
    assert.ok(scheduler.includes('Africa/Accra'));
    const cli = read('labcore-backend/backup.js');
    assert.ok(!cli.includes('setTimeout'), 'CLI starts no timers');
    assert.ok(read('render.yaml').includes('BACKUP_S3_BUCKET'));
    assert.ok(read('render.yaml').includes('/var/data/backups'));
  });
});

/* ---- API access: Builder vs Pastor Owner vs delegated ---- */
const PORT = 23000 + Math.floor(Math.random() * 10000);
const BASE = 'http://127.0.0.1:' + PORT;
const OWNER = { email: 'builder@demo.local', pin: '73928146', password: 'CobaltRiverStone123' };
const PASTOR = { email: 'pastor@demo.local', pin: '481739', password: 'AmberHarbourLight123' };
const DELEGATED = { email: 'delegated@demo.local', pin: '592847', password: 'VelvetMountainTrail123' };
async function req(method, route, opts = {}) {
  const headers = {};
  let body;
  if (opts.body != null) { body = JSON.stringify(opts.body); headers['content-type'] = 'application/json'; }
  if (opts.token) headers.authorization = 'Bearer ' + opts.token;
  const res = await fetch(BASE + route, { method, headers, body });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: res.status, json, text };
}
async function setupAndLogin(account) {
  const first = await req('POST', '/api/auth/login', { body: { email: account.email, pin: account.pin } });
  assert.equal(first.status, 200, first.text);
  const setup = await req('POST', '/api/auth/security-setup', {
    token: first.json.token, body: { password: account.password, confirmPassword: account.password } });
  assert.equal(setup.status, 200, setup.text);
  const login = await req('POST', '/api/auth/login', { body: { email: account.email, password: account.password } });
  assert.equal(login.status, 200, login.text);
  return login.json;
}
async function stepUp(token, password) {
  const r = await req('POST', '/api/auth/step-up', { token, body: { password } });
  assert.equal(r.status, 200, r.text);
}

test('v8.9.48 monitoring API access (Builder only)', async (t) => {
  const env = Object.assign({}, process.env, {
    NODE_ENV: 'development', PORT: String(PORT),
    DB_PATH: path.join(tempDir, 'api.sqlite'),
    JWT_SECRET: crypto.randomBytes(24).toString('hex'),
    MFA_ENCRYPTION_KEY: crypto.randomBytes(24).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUDIT_HMAC_KEY: crypto.randomBytes(24).toString('hex'),
    ADMIN_EMAIL: OWNER.email, ADMIN_NAME: 'Builder Demo', ADMIN_PIN: OWNER.pin,
    REQUIRE_ADMIN_MFA: 'false', DISABLE_DEFAULT_CATALOGUE_SEED: 'true',
    IMAGING_DISK_ROOT: path.join(tempDir, 'imaging-api'), CORS_ORIGIN: BASE
  });
  for (const k of ['DATABASE_URL', 'BACKUP_S3_BUCKET', 'AWS_REGION', 'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY', 'S3_ENDPOINT', 'SENTRY_DSN', 'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_ALLOWED_CHAT_IDS', 'TELEGRAM_WEBHOOK_SECRET']) delete env[k];
  const server = spawn(process.execPath, ['--experimental-sqlite', 'server.js'],
    { cwd: BACKEND, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  assert.equal((await req('GET', '/api/health')).json.version, '8.9.48');
  assert.equal((await req('GET', '/api/backup/monitoring')).status, 401, 'unauthenticated blocked');

  const owner = await setupAndLogin(OWNER);
  assert.equal(owner.user.isBuilderAdmin, true);
  async function createAdmin(account, name, perms) {
    await stepUp(owner.token, OWNER.password);
    const r = await req('POST', '/api/staff', { token: owner.token, body: {
      name, role: 'admin', email: account.email, pin: account.pin,
      department: 'Administration', adminPermissions: perms } });
    assert.equal(r.status, 200, r.text);
    return r.json;
  }
  const pastorStaff = await createAdmin(PASTOR, 'Pastor Demo', ['income', 'exports']);
  await createAdmin(DELEGATED, 'Delegated Demo', ['backup', 'income']);
  const pastorLogin0 = await setupAndLogin(PASTOR);
  const delegated = await setupAndLogin(DELEGATED);
  await stepUp(owner.token, OWNER.password);
  const made = await req('POST', '/api/staff/' + pastorStaff.id + '/make-owner',
    { token: owner.token, body: { confirm: 'MAKE OWNER ADMIN' } });
  assert.equal(made.status, 200, made.text);
  const pastorRelogin = await req('POST', '/api/auth/login',
    { body: { email: PASTOR.email, password: PASTOR.password } });
  assert.equal(pastorRelogin.status, 200, pastorRelogin.text);
  const pastor = pastorRelogin.json;
  assert.equal(pastor.user.isOwner, true);
  assert.notEqual(pastor.user.isBuilderAdmin, true);

  await t.test('Builder sees monitoring; Pastor + delegated get 403', async () => {
    const ok = await req('GET', '/api/backup/monitoring', { token: owner.token });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.databaseBackup.offsiteConfigured, false);
    assert.equal(ok.json.monitoring.sentryConfigured, false);
    assert.ok(ok.json.nextActions.length >= 3);
    for (const [label, token] of [['pastor', pastor.token], ['delegated', delegated.token]]) {
      const r = await req('GET', '/api/backup/monitoring', { token });
      assert.equal(r.status, 403, label + ' ' + r.text);
      assert.equal(r.json.error, 'builder_only', label);
    }
  });
  await t.test('actions Builder-only + step-up; unconfigured gives plain next step', async () => {
    for (const route of ['/api/backup/offsite/run', '/api/backup/offsite/restore-test', '/api/backup/monitoring/sentry-test']) {
      const p = await req('POST', route, { token: pastor.token, body: {} });
      assert.equal(p.status, 403, route + ' pastor ' + p.text);
      const fresh = await req('POST', '/api/auth/login', { body: { email: OWNER.email, password: OWNER.password } });
      owner.token = fresh.json.token;
      const noStep = await req('POST', route, { token: owner.token, body: {} });
      assert.equal(noStep.status, 403, route + ' step-up ' + noStep.text);
      assert.equal(noStep.json.error, 'step_up_required', route);
      await stepUp(owner.token, OWNER.password);
      const r = await req('POST', route, { token: owner.token, body: {} });
      assert.equal(r.status, 409, route + ' ' + r.text);
      assert.match(r.json.message, /not configured|R2|Sentry|Render/, route);
    }
    const cfgPut = await req('PUT', '/api/golive/backup/config', { token: pastor.token, body: {} });
    assert.equal(cfgPut.status, 403, 'pastor cannot change backup config');
    const localRestore = await req('POST', '/api/golive/backup/restore-test', { token: pastor.token, body: {} });
    assert.equal(localRestore.status, 403, 'pastor cannot run restore-test');
    const status = await req('GET', '/api/backup/status', { token: pastor.token });
    assert.equal(status.status, 200, 'operational backup status unchanged for Pastor');
  });
});
