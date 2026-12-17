// labcore-backend/verify-backup.js
// Downloads the LATEST backup from S3, verifies its hash, and checks that every
// required table is present in the snapshot.
//
// This does NOT restore — it only confirms the backup is readable.
// Never point this at a live database; it only reads from S3.
'use strict';

const zlib = require('zlib');
const crypto = require('crypto');
const db = require('./db');

const REQUIRED_TABLES = [
  'staff', 'patients', 'encounters', 'orders', 'specimens', 'specimen_events',
  'qc_controls', 'qc_runs', 'critical_alerts', 'audit_log', 'settings',
  'billing_payments', 'insurance_claims'
];

async function main() {
  const { S3Client, ListObjectsV2Command, GetObjectCommand } = require('@aws-sdk/client-s3');
  const bucket = process.env.BACKUP_S3_BUCKET;
  if (!bucket) throw new Error('BACKUP_S3_BUCKET is not set');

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
  const s3 = new S3Client(opts);

  const prefix = (process.env.BACKUP_S3_PREFIX || 'labcore').replace(/\/+$/, '') + '/';
  const list = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
  const backups = (list.Contents || [])
    .filter(o => /\.(json|db)\.gz$/.test(o.Key))
    .sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified));

  if (!backups.length) throw new Error('No backups found in bucket');
  const latest = backups[0];
  console.log('[verify] latest backup:', latest.Key, '(' + latest.Size + ' bytes, uploaded ' + latest.LastModified.toISOString() + ')');

  const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: latest.Key }));
  const chunks = [];
  for await (const chunk of obj.Body) chunks.push(chunk);
  const compressed = Buffer.concat(chunks);

  const sha = crypto.createHash('sha256').update(compressed).digest('hex');
  console.log('[verify] sha256:', sha);

  // Compare against the .sha256 companion file if present.
  try {
    const shaObj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: latest.Key + '.sha256' }));
    const shaChunks = [];
    for await (const c of shaObj.Body) shaChunks.push(c);
    const expected = Buffer.concat(shaChunks).toString('utf8').trim();
    if (expected !== sha) throw new Error('Hash mismatch — backup may be corrupted');
    console.log('[verify] hash matches companion .sha256 file ✓');
  } catch (error) {
    if (error.name === 'NoSuchKey') {
      console.warn('[verify] no .sha256 companion file — cannot verify hash against a trusted record');
    } else {
      throw error;
    }
  }

  const raw = zlib.gunzipSync(compressed);

  if (latest.Key.endsWith('.json.gz')) {
    const snapshot = JSON.parse(raw.toString('utf8'));
    if (!snapshot.tables) throw new Error('Snapshot has no tables object');
    console.log('[verify] engine:', snapshot.engine, 'created:', snapshot.createdAt);
    console.log('');
    console.log('Table                          Rows');
    console.log('----------------------------- -----');
    for (const name of REQUIRED_TABLES) {
      const rows = snapshot.tables[name];
      if (!rows) { console.log(name.padEnd(30), 'MISSING'); throw new Error('Required table missing: ' + name); }
      console.log(name.padEnd(30), String(rows.length).padStart(5));
    }
    console.log('');
    console.log('✓ Backup verification passed');
  } else {
    // SQLite — integrity check only.
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const tmp = path.join(os.tmpdir(), 'labcore-verify-' + Date.now() + '.db');
    fs.writeFileSync(tmp, raw);
    const { DatabaseSync } = require('node:sqlite');
    const copy = new DatabaseSync(tmp);
    try {
      const ok = copy.prepare('PRAGMA integrity_check').all();
      if (!(ok.length === 1 && ok[0].integrity_check === 'ok')) throw new Error('Integrity check failed');
      const tables = new Set(copy.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
      for (const name of REQUIRED_TABLES) {
        if (!tables.has(name)) throw new Error('Required table missing: ' + name);
      }
      console.log('✓ SQLite backup verification passed (' + tables.size + ' tables present)');
    } finally {
      copy.close();
      fs.unlinkSync(tmp);
    }
  }
}

main()
  .catch((error) => { console.error('[verify] FAILED:', error.message); process.exitCode = 1; })
  .finally(() => db.close());