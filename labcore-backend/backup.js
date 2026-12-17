// labcore-backend/backup.js
// Nightly snapshot to S3-compatible storage (AWS S3, Backblaze B2, Wasabi, MinIO…).
// In production this file is required by server.js at startup and starts
// the daily scheduler. In development it does nothing unless S3 is configured.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const db = require('./db');

const REQUIRED = ['BACKUP_S3_BUCKET', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];
function isConfigured() {
  return REQUIRED.every(k => process.env[k] && String(process.env[k]).trim() !== '');
}

function makeS3Client() {
  const { S3Client } = require('@aws-sdk/client-s3');
  const opts = {
    region: process.env.AWS_REGION,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
  };
  if (process.env.S3_ENDPOINT) {
    opts.endpoint = process.env.S3_ENDPOINT;
    opts.forcePathStyle = String(process.env.S3_FORCE_PATH_STYLE).toLowerCase() === 'true';
  }
  return new S3Client(opts);
}

async function snapshotPostgres() {
  // Read-only, repeatable-read transaction → consistent across all tables.
  await db.exec('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const tables = await db.prepare(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
    ).all();
    const snapshot = {
      version: 1,
      engine: 'postgresql',
      createdAt: new Date().toISOString(),
      tables: {}
    };
    for (const { tablename } of tables) {
      snapshot.tables[tablename] = await db.prepare('SELECT * FROM "' + tablename + '"').all();
    }
    return Buffer.from(JSON.stringify(snapshot), 'utf8');
  } finally {
    await db.exec('ROLLBACK');
  }
}

async function snapshotSqlite() {
  // Use VACUUM INTO for a consistent, atomic copy of the current database file.
  const tmp = path.join(os.tmpdir(), 'labcore-backup-' + Date.now() + '.db');
  await db.exec("VACUUM INTO '" + tmp.replace(/'/g, "''") + "'");
  // Integrity check on the copy.
  const { DatabaseSync } = require('node:sqlite');
  const copy = new DatabaseSync(tmp);
  try {
    const rows = copy.prepare('PRAGMA integrity_check').all();
    const ok = rows.length === 1 && rows[0].integrity_check === 'ok';
    if (!ok) throw new Error('SQLite integrity check failed on backup copy');
  } finally {
    copy.close();
  }
  const buf = fs.readFileSync(tmp);
  fs.unlinkSync(tmp);
  return buf;
}

async function runBackup() {
  if (!isConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Backup is required in production but BACKUP_S3_BUCKET / AWS credentials are not configured.');
    }
    return { skipped: true };
  }

  const raw = db.postgres ? await snapshotPostgres() : await snapshotSqlite();
  const compressed = zlib.gzipSync(raw);
  const sha = crypto.createHash('sha256').update(compressed).digest('hex');

  const now = new Date();
  const dateKey = now.toISOString().slice(0, 10);
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const ext = db.postgres ? 'json.gz' : 'db.gz';
  const prefix = (process.env.BACKUP_S3_PREFIX || 'labcore').replace(/\/+$/, '');
  const key = `${prefix}/${dateKey}/${stamp}-${db.postgres ? 'pg' : 'sqlite'}.${ext}`;
  const shaKey = key + '.sha256';

  const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
  const s3 = makeS3Client();
  const bucket = process.env.BACKUP_S3_BUCKET;

  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: compressed,
    ContentType: 'application/gzip',
    ServerSideEncryption: 'AES256'
  }));
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: shaKey,
    Body: sha + '\n',
    ContentType: 'text/plain',
    ServerSideEncryption: 'AES256'
  }));

  console.log(`[backup] verified and uploaded ${bucket}/${key} (${compressed.length} bytes, sha256 ${sha.slice(0, 12)}…)`);
  return { key, bytes: compressed.length, sha256: sha };
}

async function runWithRetries(attempt = 1) {
  try {
    return await runBackup();
  } catch (error) {
    console.error(`[backup] attempt ${attempt} failed: ${error.message}`);
    if (attempt >= 3) return { failed: true };
    const delay = attempt * 30_000;
    await new Promise(r => setTimeout(r, delay));
    return runWithRetries(attempt + 1);
  }
}

// -------- Scheduler --------
function msUntilNext0200UTC() {
  const now = new Date();
  const next = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(),
    2, 0, 0, 0
  ));
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

function scheduleNext() {
  const delay = msUntilNext0200UTC();
  setTimeout(async () => {
    await runWithRetries();
    scheduleNext();
  }, delay).unref();
}

// Kick off after startup, then schedule the daily 02:00 UTC run.
(async () => {
  // Initial run 60s after start (unless the file was loaded in tests).
  setTimeout(async () => {
    await runWithRetries();
    scheduleNext();
  }, 60_000).unref();
})();

module.exports = { runBackup, runWithRetries, isConfigured };