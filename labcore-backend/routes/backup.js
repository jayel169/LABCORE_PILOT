// routes/backup.js — admin-only full database download (the thing the Backup page should have been saving)
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

router.get('/status', (req, res) => {
  res.json({
    engine: process.env.DATABASE_URL ? 'postgresql' : 'sqlite',
    remoteConfigured: ['BACKUP_S3_BUCKET', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']
      .every(k => process.env[k] && String(process.env[k]).trim() !== '')
  });
});

router.get('/download', async (req, res) => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    if (process.env.DATABASE_URL) {
      await db.exec('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      let snapshot;
      try {
        const tables = await db.prepare("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename").all();
        snapshot = { version: 1, engine: 'postgresql', createdAt: new Date().toISOString(), tables: {} };
        for (const { tablename } of tables) snapshot.tables[tablename] = await db.prepare('SELECT * FROM "' + tablename + '"').all();
      } finally { await db.exec('ROLLBACK'); }
      await writeAudit(req, 'backup.downloaded', { entity: 'database', note: 'Full snapshot downloaded' });
      res.set({ 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="labcore-backup-' + stamp + '.json"' });
      return res.send(JSON.stringify(snapshot));
    }
    const tmp = path.join(os.tmpdir(), 'labcore-dl-' + Date.now() + '.db');
    await db.exec("VACUUM INTO '" + tmp.replace(/'/g, "''") + "'");
    const buf = fs.readFileSync(tmp);
    fs.unlinkSync(tmp);
    await writeAudit(req, 'backup.downloaded', { entity: 'database', note: 'Full snapshot downloaded' });
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="labcore-backup-' + stamp + '.db"' });
    res.send(buf);
  } catch (e) {
    console.error('[backup] download failed:', e);
    res.status(500).json({ error: 'backup_failed' });
  }
});

module.exports = router;
