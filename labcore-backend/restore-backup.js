// labcore-backend/restore-backup.js
// Restore a LabCore backup created by v7/v8 (local snapshot, download,
// or S3 file downloaded manually). Supports AES-256-GCM encrypted
// backups (.enc, key from BACKUP_ENCRYPTION_KEY) and gzip.
//
// Usage (stop the server first):
//   node restore-backup.js <backup-file> --confirm
//   BACKUP_ENCRYPTION_KEY=... node restore-backup.js backup.db.gz.enc --confirm
//
// SQLite: replaces DB_PATH after copying the current DB aside.
// PostgreSQL JSON snapshot: requires DATABASE_URL and RESTORE_CONFIRM=YES;
// truncates and reloads every table in the snapshot inside one
// transaction. Test on a copy first — see SECURITY.md restore drill.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const sec = require('./utils/security');

async function main() {
  const file = process.argv[2];
  const confirmed = process.argv.includes('--confirm');
  if (!file || !confirmed) {
    console.error('Usage: node restore-backup.js <backup-file> --confirm');
    console.error('Stop the LabCore server before restoring.');
    process.exit(2);
  }
  let buf = fs.readFileSync(file);
  if (sec.isEncryptedBackup(buf)) {
    if (!sec.backupEncryptionConfigured()) {
      throw new Error('Backup is encrypted: set BACKUP_ENCRYPTION_KEY to restore it.');
    }
    buf = sec.decryptBackup(buf);
    console.log('[restore] decrypted backup (AES-256-GCM)');
  }
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = zlib.gunzipSync(buf, { maxOutputLength: 2 * 1024 * 1024 * 1024 });
    console.log('[restore] decompressed backup');
  }

  const isSqlite = buf.slice(0, 16).toString('utf8').startsWith('SQLite format 3');
  if (isSqlite) {
    if (process.env.DATABASE_URL) {
      throw new Error('This is a SQLite backup but DATABASE_URL is set (PostgreSQL mode).');
    }
    const dbPath = process.env.DB_PATH ||
      path.join(__dirname, 'data', 'labcore.sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(dbPath)) {
      const aside = dbPath + '.pre-restore-' +
        new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(dbPath, aside);
      console.log('[restore] current database copied aside to', aside);
    }
    const tmp = dbPath + '.restore-tmp';
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, dbPath);
    console.log('[restore] SQLite database restored to', dbPath);
    console.log('[restore] Start the server and run the go-live checklist + audit verification.');
    return;
  }

  // PostgreSQL JSON snapshot
  let snapshot;
  try { snapshot = JSON.parse(buf.toString('utf8')); } catch (e) {
    throw new Error('Backup is neither a SQLite database nor a JSON snapshot.');
  }
  if (!snapshot.tables || typeof snapshot.tables !== 'object') {
    throw new Error('JSON snapshot has no tables object.');
  }
  if (!process.env.DATABASE_URL) {
    throw new Error('JSON snapshot restore requires DATABASE_URL (PostgreSQL mode).');
  }
  if (process.env.RESTORE_CONFIRM !== 'YES') {
    throw new Error('Set RESTORE_CONFIRM=YES to restore a PostgreSQL snapshot (destructive).');
  }
  const db = require('./db');
  await db.ready;
  const tables = Object.keys(snapshot.tables)
    .filter(t => /^[a-z][a-z0-9_]*$/.test(t));
  await db.exec('BEGIN');
  try {
    for (const table of tables.slice().reverse()) {
      await db.exec('TRUNCATE TABLE "' + table + '" CASCADE');
    }
    for (const table of tables) {
      const rows = snapshot.tables[table] || [];
      for (const row of rows) {
        const cols = Object.keys(row).filter(c => /^[a-z][a-z0-9_]*$/.test(c));
        if (!cols.length) continue;
        const sql = 'INSERT INTO "' + table + '" (' +
          cols.map(c => '"' + c + '"').join(',') + ') VALUES (' +
          cols.map(() => '?').join(',') + ')';
        await db.prepare(sql).run(...cols.map(c => row[c]));
      }
      console.log('[restore]', table, rows.length, 'rows');
    }
    await db.exec('COMMIT');
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => {});
    throw e;
  }
  console.log('[restore] PostgreSQL snapshot restored.');
}

main().catch(e => {
  console.error('[restore] FAILED:', e.message);
  process.exit(1);
});
