// utils/offsite-backup.js — v8.9.46 encrypted off-site backup + monitoring.
// Database snapshots and imaging files are encrypted on this server
// (AES-256-GCM, BACKUP_ENCRYPTION_KEY) BEFORE upload to private
// S3-compatible storage (Cloudflare R2 recommended). Plaintext off-site
// backup is refused. Secrets come only from Render environment variables
// entered by Jacob; they are never returned, logged or audited.
'use strict';
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const db = require('../db');
const sec = require('./security');
const { writeAudit } = require('./audit');
const REQUIRED = ['BACKUP_S3_BUCKET', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];
let testClient = null;
let running = false;
function cleanPrefix(v, fallback) { return String(v || fallback || '').replace(/^\/+|\/+$/g, '') || fallback; }
function config(env = process.env) {
  const endpoint = String(env.S3_ENDPOINT || '').trim();
  const missing = REQUIRED.filter(k => !String(env[k] || '').trim());
  let endpointOk = true;
  if (endpoint) {
    try { const u = new URL(endpoint); endpointOk = u.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(u.hostname); }
    catch (_) { endpointOk = false; }
  }
  return {
    configured: missing.length === 0 && endpointOk, missing,
    endpointConfigured: Boolean(endpoint), endpointOk,
    bucket: String(env.BACKUP_S3_BUCKET || '').trim(),
    region: String(env.AWS_REGION || '').trim(), endpoint,
    forcePathStyle: String(env.S3_FORCE_PATH_STYLE || '').toLowerCase() === 'true',
    prefix: cleanPrefix(env.BACKUP_S3_PREFIX, 'labcore-alisona'),
    dailyTime: /^\d{2}:\d{2}$/.test(env.BACKUP_DAILY_TIME || '') ? env.BACKUP_DAILY_TIME : '02:00',
    staleHours: Math.min(720, Math.max(6, Number(env.BACKUP_STALE_HOURS) || 36)),
    tombstoneDays: Math.min(3650, Math.max(7, Number(env.IMAGING_BACKUP_TOMBSTONE_DAYS) || 90)),
    encryptionConfigured: sec.backupEncryptionConfigured(),
    imagingPrimary: String(env.IMAGING_STORAGE || 'disk').toLowerCase(),
    imagingDiskRoot: env.IMAGING_DISK_ROOT ? path.resolve(env.IMAGING_DISK_ROOT)
      : path.join(__dirname, '..', 'storage', 'imaging')
  };
}
function makeClient(cfg = config()) {
  if (testClient) return testClient;
  const { S3Client } = require('@aws-sdk/client-s3');
  const opts = { region: cfg.region || 'auto', maxAttempts: 3,
    credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY } };
  if (cfg.endpoint) { opts.endpoint = cfg.endpoint; opts.forcePathStyle = cfg.forcePathStyle; }
  return new S3Client(opts);
}
function assertReady(cfg) {
  if (!cfg.encryptionConfigured) throw Object.assign(new Error('Off-site backup refused: BACKUP_ENCRYPTION_KEY is not set, so the backup would not be encrypted before upload.'), { code: 'backup_encryption_required', status: 409 });
  if (!cfg.configured) throw Object.assign(new Error('Off-site backup is not configured yet. Builder: create the private R2 bucket and enter the backup variables in Render (see setup guide). Missing: ' + (cfg.missing.join(', ') || 'valid S3_ENDPOINT') + '.'), { code: 'offsite_not_configured', status: 409 });
}
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
function safeError(e) {
  return String((e && e.message) || e || 'unknown error')
    .replace(/(access[_-]?key|secret|token|password|dsn)\s*[:=]\s*\S+/gi, '$1=[redacted]').slice(0, 300);
}
async function withRetry(label, fn, opts = {}) {
  const attempts = opts.attempts || 3;
  const delays = opts.delays || [1000, 5000];
  let last;
  for (let i = 1; i <= attempts; i++) {
    try { return await fn(i); } catch (e) {
      last = e;
      if (i < attempts) await sleep(delays[i - 1] || delays[delays.length - 1] || 1000);
    }
  }
  throw Object.assign(new Error(label + ' failed after ' + attempts + ' attempts: ' + safeError(last)), { cause: last });
}
async function putObject(client, cfg, key, body, contentType, metadata, contentLength) {
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  const input = { Bucket: cfg.bucket, Key: key, Body: body, ContentType: contentType || 'application/octet-stream' };
  if (Buffer.isBuffer(body)) input.ContentLength = body.length;
  if (contentLength != null) input.ContentLength = contentLength;
  if (metadata) input.Metadata = metadata;
  // No AWS SSE header: R2 encrypts at rest itself and some providers
  // reject AWS-specific headers. LabCore AES-256-GCM is the protection.
  return withRetry('Upload backup object', () => client.send(new PutObjectCommand(input)));
}
async function getObjectBuffer(client, cfg, key) {
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  const out = await withRetry('Download backup object', () => client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key })));
  if (Buffer.isBuffer(out.Body)) return out.Body;
  if (out.Body && typeof out.Body.transformToByteArray === 'function') return Buffer.from(await out.Body.transformToByteArray());
  const chunks = [];
  for await (const chunk of out.Body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}
async function listObjects(client, cfg, prefix) {
  const { ListObjectsV2Command } = require('@aws-sdk/client-s3');
  const out = [];
  let token;
  do {
    const page = await withRetry('List backup objects', () => client.send(new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: prefix, ContinuationToken: token })));
    (page.Contents || []).forEach(o => out.push({ key: o.Key, size: Number(o.Size) || 0, lastModified: o.LastModified || null }));
    token = page.IsTruncated ? page.NextContinuationToken : null;
  } while (token);
  return out;
}
async function deleteObject(client, cfg, key) {
  const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
  return withRetry('Delete expired backup object', () => client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key })));
}
async function recordRun(kind, status, fields = {}) {
  const now = new Date().toISOString();
  const id = fields.id || crypto.randomUUID();
  try {
    await db.prepare(
      'INSERT INTO backup_runs (id, kind, status, destination, size_bytes, checksum, detail, started_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?) ' +
      'ON CONFLICT(id) DO UPDATE SET status=excluded.status, destination=excluded.destination, size_bytes=excluded.size_bytes, checksum=excluded.checksum, detail=excluded.detail, finished_at=excluded.finished_at'
    ).run(id, kind, status, fields.destination || '', fields.sizeBytes || 0, fields.checksum || '',
      typeof fields.detail === 'string' ? fields.detail : JSON.stringify(fields.detail || {}),
      fields.startedAt || now, status === 'running' ? null : now);
  } catch (_) {}
  return id;
}
async function alertBuilder(title, body, dedupeKey) {
  try {
    const builders = await db.prepare(
      "SELECT id, name, role FROM staff WHERE role='admin' AND status='active' AND is_builder_admin=1 AND deleted_at IS NULL"
    ).all();
    if (builders.length) await require('./notify').notifyStaff({ user: null }, builders, {
      kind: 'backup_monitoring', type: 'warning', title, body, icon: '💾',
      link: '/backup.html', dedupeKey, includeActor: true,
      auditEvent: 'backup.alert_sent', entity: 'backup', entityId: dedupeKey
    });
  } catch (_) {}
  try { require('./telegram').notify('💾 ' + title + '\n' + body, { category: 'backup', dedupeKey, cooldownMs: 3600000 }); } catch (_) {}
}
function tableCountsFromSnapshotFile(file, payload) {
  try {
    if (/\.json\.gz\.enc$/.test(file)) {
      const snap = JSON.parse(zlib.gunzipSync(sec.decryptBackup(payload), { maxOutputLength: 512 * 1024 * 1024 }).toString('utf8'));
      const counts = {};
      Object.entries(snap.tables || {}).forEach(([t, rows]) => { counts[t] = Array.isArray(rows) ? rows.length : null; });
      return { counts, tableCount: Object.keys(counts).length, engine: 'postgresql' };
    }
    const plain = sec.decryptBackup(payload);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-count-'));
    const tmp = path.join(dir, 'backup.db');
    fs.writeFileSync(tmp, plain, { mode: 0o600 });
    const { DatabaseSync } = require('node:sqlite');
    const copy = new DatabaseSync(tmp, { readOnly: true });
    try {
      const counts = {};
      copy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
        .forEach(({ name }) => { counts[name] = Number(copy.prepare('SELECT COUNT(*) AS n FROM "' + name + '"').get().n) || 0; });
      return { counts, tableCount: Object.keys(counts).length, engine: 'sqlite' };
    } finally { copy.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  } catch (_) { return { counts: {}, tableCount: 0, engine: db.postgres ? 'postgresql' : 'sqlite' }; }
}
function parseBackupDate(key) {
  const m = String(key).match(/(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return Number.isNaN(d.getTime()) ? null : d;
}
function isoWeekKey(d) {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
  return date.getUTCFullYear() + '-W' + String(week).padStart(2, '0');
}
/* Keep daily 30 days, then one/week for 12 weeks, then one/month for
 * 12 months. Never delete the newest backup. */
function retentionPlan(objects, now = new Date()) {
  const backups = objects.filter(o => /\.json\.gz\.enc$|\.db\.enc$/.test(o.key))
    .map(o => ({ ...o, date: parseBackupDate(o.key) })).filter(o => o.date)
    .sort((a, b) => b.date - a.date);
  if (!backups.length) return { keep: [], delete: [] };
  const keep = new Set([backups[0].key]);
  const seenWeek = new Set(), seenMonth = new Set();
  for (const b of backups) {
    const ageDays = (now - b.date) / 86400000;
    const week = isoWeekKey(b.date), month = b.date.toISOString().slice(0, 7);
    if (ageDays <= 30) keep.add(b.key);
    else if (ageDays <= 114 && !seenWeek.has(week)) { keep.add(b.key); seenWeek.add(week); }
    else if (ageDays <= 366 && !seenMonth.has(month)) { keep.add(b.key); seenMonth.add(month); }
    if (ageDays > 30) seenWeek.add(week);
    if (ageDays > 114) seenMonth.add(month);
  }
  const del = [];
  for (const o of objects) {
    const base = o.key.replace(/\.manifest\.json\.enc$/, '').replace(/\.sha256$/, '');
    if (/\.json\.gz\.enc$|\.db\.enc$/.test(base) && !keep.has(base)) del.push(o.key);
  }
  return { keep: [...keep], delete: del };
}
async function runDatabaseBackup(actor, opts = {}) {
  const cfg = opts.config || config();
  assertReady(cfg);
  if (running && !opts.allowConcurrent) throw Object.assign(new Error('A backup is already running. Wait for it to finish.'), { status: 409, code: 'backup_running' });
  running = true;
  const startedAt = new Date().toISOString();
  const kind = opts.kind || 'offsite-database';
  const runId = await recordRun(kind, 'running', { destination: 's3://' + cfg.bucket + '/' + cfg.prefix + '/database', startedAt });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-offsite-'));
  try {
    const golive = require('./golive');
    const file = opts.snapshotFile || await golive.snapshotToFile(tmpDir, { internalTemp: true });
    const payload = fs.readFileSync(file);
    if (!sec.isEncryptedBackup(payload)) throw Object.assign(new Error('Off-site backup refused: snapshot was not encrypted before upload.'), { code: 'backup_not_encrypted', status: 409 });
    const checksum = sha256(payload);
    const now = opts.now || new Date();
    const stamp = now.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
    const ext = /\.json\.gz\.enc$/.test(file) ? 'json.gz.enc' : 'db.enc';
    const key = `${cfg.prefix}/database/${now.toISOString().slice(0, 10)}/${stamp}-labcore.${ext}`;
    const info = tableCountsFromSnapshotFile(file, payload);
    const manifest = { version: 1, type: 'database', createdAt: now.toISOString(), engine: info.engine,
      objectKey: key, bytes: payload.length, sha256: checksum, encrypted: true,
      tableCount: info.tableCount, tableCounts: info.counts, imagingFilesInDatabaseBackup: false,
      note: 'Counts only. Imaging binaries are backed up separately under imaging/.' };
    const client = opts.client || makeClient(cfg);
    await putObject(client, cfg, key, payload, 'application/octet-stream', { sha256: checksum, encrypted: 'aes-256-gcm' });
    await putObject(client, cfg, key + '.manifest.json.enc', sec.encryptBackup(Buffer.from(JSON.stringify(manifest), 'utf8')));
    await putObject(client, cfg, key + '.sha256', Buffer.from(checksum + '\n'), 'text/plain');
    let pruned = 0;
    try {
      const objects = await listObjects(client, cfg, cfg.prefix + '/database/');
      const plan = retentionPlan(objects, now);
      for (const delKey of plan.delete) { await deleteObject(client, cfg, delKey); pruned++; }
    } catch (e) { manifest.pruneWarning = safeError(e); }
    const detail = { key, bytes: payload.length, sha256: checksum, tableCount: info.tableCount, pruned, encrypted: true };
    await recordRun(kind, 'success', { id: runId, destination: 's3://' + cfg.bucket + '/' + key, sizeBytes: payload.length, checksum, detail, startedAt });
    await writeAudit({ user: actor || { id: 'system', name: 'Backup scheduler', role: 'admin' } },
      'backup.offsite_completed', { entity: 'database', after: { key, bytes: payload.length, checksum: checksum.slice(0, 16), pruned }, note: 'Encrypted off-site database backup completed.' }).catch(() => {});
    if (!opts.quiet) await alertBuilder('Off-site database backup completed',
      'Encrypted backup uploaded (' + Math.round(payload.length / 1024) + ' KB, ' + info.tableCount + ' tables). Imaging backup is separate.',
      'backup-offsite-ok:' + now.toISOString().slice(0, 10));
    return { ok: true, ...detail, manifest };
  } catch (e) {
    await recordRun(kind, 'failed', { id: runId, destination: 's3://' + cfg.bucket + '/' + cfg.prefix + '/database', detail: { error: safeError(e) }, startedAt });
    await writeAudit({ user: actor || { id: 'system', name: 'Backup scheduler', role: 'admin' } },
      'backup.offsite_failed', { entity: 'database', note: 'Encrypted off-site database backup failed: ' + safeError(e) }).catch(() => {});
    if (!opts.quiet) await alertBuilder('Off-site database backup FAILED',
      safeError(e) + ' Open Backup → Backup & Monitoring (Builder) and check the R2 setup.',
      'backup-offsite-failed:' + new Date().toISOString().slice(0, 13));
    throw e;
  } finally { running = false; fs.rmSync(tmpDir, { recursive: true, force: true }); }
}
async function walkFiles(root) {
  const out = [];
  async function walk(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (e.name === '.tmp') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const st = await fsp.stat(full);
        out.push({ full, rel: path.relative(root, full).split(path.sep).join('/'), size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  }
  await walk(root);
  return out;
}
function hashFile(full) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(full).on('data', c => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}
async function encryptFileToTemp(src) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = sec.backupKeyForSalt(salt);
  if (!key) throw new Error('BACKUP_ENCRYPTION_KEY is not configured.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-img-enc-'));
  const tmp = path.join(dir, 'file.enc');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const out = fs.createWriteStream(tmp, { mode: 0o600 });
  out.write(Buffer.concat([Buffer.from('LCBF1'), salt, iv]));
  await pipeline(fs.createReadStream(src), cipher, out);
  await fsp.appendFile(tmp, cipher.getAuthTag());
  const st = await fsp.stat(tmp);
  return { tmp, size: st.size, sha256: await hashFile(tmp) };
}
async function decryptFileBuffer(buf) {
  if (!buf.subarray(0, 5).equals(Buffer.from('LCBF1'))) throw new Error('Not an encrypted LabCore imaging backup file.');
  const salt = buf.subarray(5, 21), iv = buf.subarray(21, 33);
  const tag = buf.subarray(buf.length - 16), ct = buf.subarray(33, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', sec.backupKeyForSalt(salt), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}
async function runImagingBackup(actor, opts = {}) {
  const cfg = opts.config || config();
  assertReady(cfg);
  if (cfg.imagingPrimary === 's3' && !opts.force) return { ok: true, skipped: 'primary-imaging-is-s3',
    note: 'Primary imaging storage is already S3-compatible; keep bucket versioning/lifecycle on that bucket. Disk-to-R2 imaging backup skipped.' };
  const startedAt = new Date().toISOString();
  const runId = await recordRun('offsite-imaging', 'running', { destination: 's3://' + cfg.bucket + '/' + cfg.prefix + '/imaging', startedAt });
  const client = opts.client || makeClient(cfg);
  const manifestKey = cfg.prefix + '/imaging/manifest-latest.json.enc';
  try {
    let previous = { entries: {} };
    try { previous = JSON.parse(sec.decryptBackup(await getObjectBuffer(client, cfg, manifestKey)).toString('utf8')); } catch (_) {}
    const root = opts.root || cfg.imagingDiskRoot;
    const files = await walkFiles(root);
    const now = opts.now || new Date();
    const entries = {};
    let uploaded = 0, skipped = 0, bytes = 0, uploadedBytes = 0;
    for (const f of files) {
      const digest = await hashFile(f.full);
      const prev = previous.entries && previous.entries[f.rel];
      if (prev && prev.sha256 === digest && prev.objectKey && !prev.deletedAt) {
        entries[f.rel] = { ...prev, size: f.size, lastSeenAt: now.toISOString() };
        skipped++; bytes += f.size; continue;
      }
      const enc = await encryptFileToTemp(f.full);
      try {
        const objectKey = cfg.prefix + '/imaging/files/' + f.rel + '.' + digest.slice(0, 16) + '.enc';
        await putObject(client, cfg, objectKey, fs.createReadStream(enc.tmp), 'application/octet-stream',
          { sha256: digest, encrypted: 'aes-256-gcm' }, enc.size);
        entries[f.rel] = { objectKey, sha256: digest, encryptedSha256: enc.sha256, size: f.size,
          encryptedSize: enc.size, lastSeenAt: now.toISOString(), deletedAt: null };
        uploaded++; uploadedBytes += f.size; bytes += f.size;
      } finally { fs.rmSync(path.dirname(enc.tmp), { recursive: true, force: true }); }
    }
    let tombstoned = 0, purged = 0;
    for (const [rel, prev] of Object.entries(previous.entries || {})) {
      if (entries[rel]) continue;
      const deletedAt = prev.deletedAt || now.toISOString();
      const ageDays = (now - Date.parse(deletedAt)) / 86400000;
      if (ageDays > cfg.tombstoneDays) {
        if (prev.objectKey) await deleteObject(client, cfg, prev.objectKey).catch(() => {});
        purged++;
      } else { entries[rel] = { ...prev, deletedAt }; if (!prev.deletedAt) tombstoned++; }
    }
    const manifest = { version: 1, type: 'imaging', generatedAt: now.toISOString(), fileCount: files.length,
      totalBytes: bytes, uploaded, skipped, tombstoned, purged, tombstoneDays: cfg.tombstoneDays, entries };
    await putObject(client, cfg, manifestKey, sec.encryptBackup(Buffer.from(JSON.stringify(manifest), 'utf8')));
    const detail = { fileCount: files.length, totalBytes: bytes, uploaded, uploadedBytes, skipped, tombstoned, purged, manifestKey };
    await recordRun('offsite-imaging', 'success', { id: runId, destination: 's3://' + cfg.bucket + '/' + manifestKey, sizeBytes: bytes, detail, startedAt });
    await writeAudit({ user: actor || { id: 'system', name: 'Backup scheduler', role: 'admin' } },
      'backup.imaging_completed', { entity: 'imaging', after: detail, note: 'Encrypted incremental imaging backup completed (counts/bytes only).' }).catch(() => {});
    if (!opts.quiet) await alertBuilder('Imaging backup completed',
      files.length + ' file(s), ' + Math.round(bytes / 1024) + ' KB protected; ' + uploaded + ' new/changed uploaded.',
      'backup-imaging-ok:' + now.toISOString().slice(0, 10));
    return { ok: true, ...detail };
  } catch (e) {
    await recordRun('offsite-imaging', 'failed', { id: runId, destination: 's3://' + cfg.bucket + '/' + cfg.prefix + '/imaging', detail: { error: safeError(e) }, startedAt });
    if (!opts.quiet) await alertBuilder('Imaging backup FAILED', safeError(e), 'backup-imaging-failed:' + new Date().toISOString().slice(0, 13));
    throw e;
  }
}
async function verifyDatabasePayload(fileName, payload, manifest) {
  const checksum = sha256(payload);
  if (manifest && manifest.sha256 && manifest.sha256 !== checksum) throw new Error('Backup checksum does not match its manifest.');
  if (!sec.isEncryptedBackup(payload)) throw new Error('Backup is not encrypted; refusing to treat it as a protected off-site backup.');
  const plain = sec.decryptBackup(payload);
  let counts = {}, integrity = 'unknown', engine = manifest && manifest.engine;
  if (/\.json\.gz\.enc$/.test(fileName) || plain[0] === 0x1f) {
    const snap = JSON.parse(zlib.gunzipSync(plain, { maxOutputLength: 512 * 1024 * 1024 }).toString('utf8'));
    if (!snap.tables || typeof snap.tables !== 'object') throw new Error('Decrypted snapshot has no tables.');
    Object.entries(snap.tables).forEach(([t, rows]) => { counts[t] = Array.isArray(rows) ? rows.length : null; });
    integrity = 'ok (decrypted + parsed in isolation)'; engine = engine || 'postgresql';
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-restore-proof-'));
    const tmp = path.join(dir, 'restored.db');
    try {
      fs.writeFileSync(tmp, plain, { mode: 0o600 });
      const { DatabaseSync } = require('node:sqlite');
      const copy = new DatabaseSync(tmp, { readOnly: true });
      try {
        const rows = copy.prepare('PRAGMA integrity_check').all();
        integrity = rows.length === 1 && rows[0].integrity_check === 'ok' ? 'ok (SQLite integrity_check)' : 'FAILED';
        copy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
          .forEach(({ name }) => { counts[name] = Number(copy.prepare('SELECT COUNT(*) AS n FROM "' + name + '"').get().n) || 0; });
      } finally { copy.close(); }
      engine = engine || 'sqlite';
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const compared = {};
  ['patients', 'encounters', 'orders', 'billing_payments', 'staff', 'audit_log']
    .forEach(t => { compared[t] = counts[t] == null ? null : counts[t]; });
  return { ok: integrity.startsWith('ok'), checksum, integrity, engine, tableCount: Object.keys(counts).length, counts: compared };
}
async function restoreTestOffsite(actor, opts = {}) {
  const cfg = opts.config || config();
  assertReady(cfg);
  const startedAt = new Date().toISOString();
  const runId = await recordRun('restore-test-offsite', 'running', { destination: 's3://' + cfg.bucket + '/' + cfg.prefix + '/database', startedAt });
  try {
    const client = opts.client || makeClient(cfg);
    const objects = await listObjects(client, cfg, cfg.prefix + '/database/');
    const manifests = objects.filter(o => o.key.endsWith('.manifest.json.enc')).sort((a, b) => b.key.localeCompare(a.key));
    if (!manifests.length) throw new Error('No off-site database backup manifest found yet. Run “Run off-site backup now” first.');
    const manifest = JSON.parse(sec.decryptBackup(await getObjectBuffer(client, cfg, manifests[0].key)).toString('utf8'));
    const payload = await getObjectBuffer(client, cfg, manifest.objectKey);
    const proof = await verifyDatabasePayload(manifest.objectKey, payload, manifest);
    let imagingProof = { manifestFound: false, fileCount: 0, sampledFileVerified: false };
    try {
      const im = JSON.parse(sec.decryptBackup(await getObjectBuffer(client, cfg, cfg.prefix + '/imaging/manifest-latest.json.enc')).toString('utf8'));
      imagingProof.manifestFound = true; imagingProof.fileCount = im.fileCount || 0;
      const sample = Object.values(im.entries || {}).find(e => e.objectKey && !e.deletedAt);
      if (sample) {
        const plain = await decryptFileBuffer(await getObjectBuffer(client, cfg, sample.objectKey));
        imagingProof.sampledFileVerified = sha256(plain) === sample.sha256;
        if (!imagingProof.sampledFileVerified) throw new Error('Sampled imaging backup file checksum mismatch.');
      }
    } catch (e) {
      if (/checksum mismatch/.test(e.message)) throw e;
      imagingProof.note = 'No imaging backup manifest yet.';
    }
    const detail = { objectKey: manifest.objectKey, createdAt: manifest.createdAt, ...proof, imagingProof,
      proves: 'Latest off-site backup downloads, checksum matches, decrypts with the server key, and parses/restores in isolation with table counts.',
      doesNotProve: 'It does not replace live data and does not prove every imaging file; one imaging file is sampled when present.' };
    await recordRun('restore-test-offsite', proof.ok ? 'success' : 'failed', {
      id: runId, destination: 's3://' + cfg.bucket + '/' + manifest.objectKey,
      sizeBytes: payload.length, checksum: proof.checksum, detail, startedAt });
    await writeAudit({ user: actor || { id: 'system', name: 'Backup scheduler', role: 'admin' } },
      'backup.restore_test_offsite', { entity: 'database', after: { objectKey: manifest.objectKey, tableCount: proof.tableCount, imagingProof },
        note: 'Isolated off-site restore-test ' + (proof.ok ? 'passed' : 'FAILED') + '; live database untouched.' }).catch(() => {});
    return { ok: proof.ok, source: 'offsite', ...detail };
  } catch (e) {
    await recordRun('restore-test-offsite', 'failed', { id: runId, destination: 's3://' + cfg.bucket + '/' + cfg.prefix + '/database', detail: { error: safeError(e) }, startedAt });
    throw e;
  }
}
function nextRunAt(cfg = config(), now = new Date()) {
  const [h, m] = cfg.dailyTime.split(':').map(Number);
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, m, 0));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}
function parseDetail(v) { try { return JSON.parse(v); } catch (_) { return v ? { note: v } : {}; } }
async function monitoringStatus() {
  const cfg = config();
  let runs = [];
  try { runs = await db.prepare('SELECT * FROM backup_runs ORDER BY started_at DESC LIMIT 60').all(); } catch (_) {}
  const present = r => r ? { kind: r.kind, status: r.status, destination: r.destination || '',
    sizeBytes: Number(r.size_bytes) || 0, checksum: r.checksum || '', detail: parseDetail(r.detail),
    startedAt: r.started_at, finishedAt: r.finished_at } : null;
  const find = (kinds, status) => present(runs.find(r => kinds.includes(r.kind) && (!status || r.status === status)) || null);
  const local = find(['manual', 'scheduled'], 'success');
  const offsite = find(['offsite-database'], 'success');
  const imaging = find(['offsite-imaging'], 'success');
  const restore = find(['restore-test', 'restore-test-offsite']);
  const ageH = r => r && r.finishedAt ? Math.round(((Date.now() - Date.parse(r.finishedAt)) / 3600000) * 10) / 10 : null;
  let disk = null;
  try {
    const st = fs.statfsSync(cfg.imagingDiskRoot);
    disk = { totalBytes: st.blocks * st.bsize, freeBytes: st.bavail * st.bsize, usedBytes: (st.blocks - st.bfree) * st.bsize };
  } catch (_) {}
  let databaseBytes = null;
  try {
    if (db.postgres) {
      const row = await db.prepare('SELECT pg_database_size(current_database()) AS bytes').get();
      databaseBytes = Number(row.bytes) || null;
    }
  } catch (_) {}
  const sentry = require('./sentry');
  const telegram = require('./telegram').status();
  const nextActions = [];
  if (!cfg.configured) nextActions.push('Create private Cloudflare R2 bucket and enter backup variables in Render (setup guide).');
  if (!cfg.encryptionConfigured) nextActions.push('Set BACKUP_ENCRYPTION_KEY in Render and keep a private copy of the key separate from backups.');
  if (cfg.configured && !offsite) nextActions.push('Tap “Run off-site backup now”, then “Restore-test off-site backup”.');
  if (!sentry.isEnabled()) nextActions.push('Create Sentry project and enter SENTRY_DSN in Render, then send the safe test error.');
  nextActions.push('Create UptimeRobot HTTP monitor for https://app.alisonadiagnostics.com/api/health.');
  if (!telegram.enabled) nextActions.push('Finish Telegram bot setup so backup failures reach your phone.');
  return {
    checkedAt: new Date().toISOString(),
    schedule: { dailyTimeAccra: cfg.dailyTime, nextRunAt: nextRunAt(cfg), staleHours: cfg.staleHours },
    databaseBackup: { engine: db.postgres ? 'postgresql' : 'sqlite', databaseBytes,
      encryptionConfigured: cfg.encryptionConfigured, localLastSuccess: local, localAgeHours: ageH(local),
      offsiteConfigured: cfg.configured, offsiteMissing: cfg.missing,
      endpointConfigured: cfg.endpointConfigured, bucketConfigured: Boolean(cfg.bucket), prefix: cfg.prefix,
      offsiteLastSuccess: offsite, offsiteAgeHours: ageH(offsite),
      offsiteStale: !offsite || ageH(offsite) > cfg.staleHours,
      lastFailure: find(['offsite-database', 'offsite-imaging'], 'failed') },
    imagingBackup: { primaryStorage: cfg.imagingPrimary, diskRootConfigured: Boolean(process.env.IMAGING_DISK_ROOT),
      lastSuccess: imaging, ageHours: ageH(imaging),
      stale: cfg.imagingPrimary !== 's3' && (!imaging || ageH(imaging) > cfg.staleHours),
      tombstoneDays: cfg.tombstoneDays, disk },
    restoreTest: { last: restore, ageHours: ageH(restore) },
    monitoring: { healthPath: '/api/health', sentryConfigured: sentry.isEnabled(),
      telegramConfigured: telegram.enabled, telegramAlertsEnabled: telegram.alertsEnabled },
    nextActions, recentRuns: runs.slice(0, 12).map(present)
  };
}
async function checkStaleAndAlert() {
  const status = await monitoringStatus();
  const cfg = config();
  if (cfg.configured && status.databaseBackup.offsiteStale) {
    await alertBuilder('Off-site backup is stale',
      'No successful encrypted off-site database backup in over ' + cfg.staleHours + ' hours. Open Backup → Backup & Monitoring.',
      'backup-stale:' + new Date().toISOString().slice(0, 10));
    return { stale: true };
  }
  return { stale: false };
}
module.exports = { config, makeClient, runDatabaseBackup, runImagingBackup, restoreTestOffsite,
  monitoringStatus, checkStaleAndAlert, nextRunAt, retentionPlan, verifyDatabasePayload,
  decryptFileBuffer, safeError, alertBuilder,
  _test: { setClient(c) { testClient = c; }, walkFiles, hashFile } };
