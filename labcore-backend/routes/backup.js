// routes/backup.js — admin-only full database download + factory reset (audit log preserved)
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const sec = require('../utils/security');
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

router.get('/download', requireStepUp, async (req, res) => {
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
      let payload = Buffer.from(JSON.stringify(snapshot), 'utf8');
      let filename = 'diagnostic-centre-backup-' + stamp + '.json';
      if (sec.backupEncryptionConfigured()) { payload = sec.encryptBackup(payload); filename += '.enc'; }
      await writeAudit(req, 'backup.downloaded', { entity: 'database', note: 'Full snapshot downloaded' + (filename.endsWith('.enc') ? ' (encrypted)' : ' (UNENCRYPTED — set BACKUP_ENCRYPTION_KEY)') });
      res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + filename + '"' });
      return res.send(payload);
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-dl-'));
    const tmp = path.join(tmpDir, 'backup.db');
    try {
      await db.exec("VACUUM INTO '" + tmp.replace(/'/g, "''") + "'");
      let buf = fs.readFileSync(tmp);
      let filename = 'diagnostic-centre-backup-' + stamp + '.db';
      if (sec.backupEncryptionConfigured()) { buf = sec.encryptBackup(buf); filename += '.enc'; }
      await writeAudit(req, 'backup.downloaded', { entity: 'database', note: 'Full snapshot downloaded' + (filename.endsWith('.enc') ? ' (encrypted)' : ' (UNENCRYPTED — set BACKUP_ENCRYPTION_KEY)') });
      res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + filename + '"' });
      return res.send(buf);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch (e) {
    console.error('[backup] download failed:', e);
    res.status(500).json({ error: 'backup_failed' });
  }
});


/**
 * POST /api/backup/factory-reset
 * Body: { confirm: "DELETE ALL DATA" }
 * Wipes clinical + config data. Keeps staff accounts so admins can still
 * sign in, and KEEPS the audit log (unlike the 2026-12-22 test-kit version,
 * which deleted it) so the wipe itself remains accountable. Sessions are
 * revoked (everyone must log in again).
 */
router.post('/factory-reset', requireStepUp, async (req, res) => {
  const confirm = String((req.body && req.body.confirm) || '');
  if (confirm !== 'DELETE ALL DATA') {
    return res.status(400).json({
      error: 'confirm_required',
      message: 'Send { "confirm": "DELETE ALL DATA" } to proceed.'
    });
  }

  const tables = [
    'critical_alerts', 'deletion_requests', 'deliveries', 'notifications',
    'specimen_events', 'specimens', 'orders',
    'imaging_files', 'imaging_reports', 'imaging_studies',
    'billing_payments', 'insurance_claims', 'receipts',
    'encounters', 'admissions', 'appointments', 'patients',
    'referral_tests', 'qc_runs', 'qc_controls',
    'pharmacy_dispense_batches', 'pharmacy_dispenses', 'pharmacy_movements',
    'pharmacy_batches', 'pharmacy_drugs', 'stock_movements', 'stock_items', 'stock_requests',
    'panels', 'reference_ranges', 'prices', 'units', 'imaging_exams',
    'tat_targets', 'settings', 'sessions',
    'commission_payouts', 'commission_rates', 'referring_doctors',
    'refund_requests', 'day_closes', 'backup_runs',
    'whatsapp_outbox', 'whatsapp_optins',
    'analyser_unmatched', 'analyser_imports', 'analyser_mappings', 'analysers',
    'specimen_rejections', 'dicom_instances', 'security_events', 'auth_throttle', 'report_collections'
    // audit_log deliberately preserved; staff deliberately preserved.
  ];

  // Automatic pre-reset snapshot + audit intent BEFORE anything is wiped.
  let preResetBackup = null;
  try {
    const golive = require('../utils/golive');
    const snap = await golive.runManualBackup(req.user);
    preResetBackup = snap && snap.file ? require('path').basename(snap.file) : 'created';
  } catch (e) {
    console.error('[factory-reset] pre-reset snapshot failed:', e.message);
    if (process.env.NODE_ENV === 'production') {
      return res.status(500).json({ error: 'pre_reset_backup_failed',
        message: 'Factory reset refused: the automatic pre-reset backup failed.' });
    }
  }
  await writeAudit(req, 'system.factory_reset_started', {
    entity: 'database',
    note: 'Factory reset started by admin; pre-reset backup: ' + String(preResetBackup || 'unavailable (non-production)')
  });
  try {
    await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
    for (const table of tables) {
      await db.prepare('DELETE FROM ' + table).run();
    }
    await db.exec('COMMIT');
  } catch (e) {
    try { await db.exec('ROLLBACK'); } catch (e2) {}
    console.error('[factory-reset]', e);
    return res.status(500).json({ error: 'factory_reset_failed' });
  }

  // Remove stored imaging/DICOM files from disk (rows already wiped).
  try {
    const imagingStorage = require('../storage/imaging');
    if (imagingStorage.clearAllFiles) await imagingStorage.clearAllFiles();
  } catch (e) { console.error('[factory-reset] file cleanup failed:', e.message); }
  try {
    await writeAudit(req, 'system.factory_reset', {
      entity: 'database',
      note: 'Admin wiped clinical and configuration data; staff accounts and audit log retained'
    });
  } catch (e) {}

  // A factory reset is a fresh install: put the starter catalogue back
  // (placeholder prices included) unless seeding is disabled by env.
  let reseeded = [];
  try {
    reseeded = (await require('../utils/seed-catalogue').seedDefaultCatalogue()).seeded;
  } catch (e) {
    console.error('[factory-reset] catalogue reseed failed:', e.message);
  }

  res.json({
    ok: true,
    reseeded,
    message: 'All patient, order, pricing, panel, and related data cleared. Staff accounts and audit log kept. ' +
      (reseeded.length
        ? 'Starter panels, imaging exams and PLACEHOLDER prices were re-seeded - review prices in Price Management. '
        : '') +
      'Sign in again on every device.'
  });
});

module.exports = router;
