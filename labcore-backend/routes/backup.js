// routes/backup.js — admin-only full database download + factory reset (audit log preserved)
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const sec = require('../utils/security');
const { writeAudit } = require('../utils/audit');
const securityFeatures = require('../utils/security-features');
const patientClear = require('../utils/patient-clear');
const { requireBuilder } = require('../utils/builder-admin');
const offsiteBackup = require('../utils/offsite-backup');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

router.get('/status', (req, res) => {
  res.json({
    engine: process.env.DATABASE_URL ? 'postgresql' : 'sqlite',
    remoteConfigured: ['BACKUP_S3_BUCKET', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']
      .every(k => process.env[k] && String(process.env[k]).trim() !== '')
  });
});

/* v8.9.47 Builder-only Backup & Monitoring. Pastor Ben (Owner) and
   delegated admins get 403 here; operational Download full backup
   below keeps its existing admin + step-up + approval rules. */
router.get('/monitoring', requireBuilder('backup-monitoring'), async (req, res) => {
  try { res.json(await offsiteBackup.monitoringStatus()); }
  catch (e) { res.status(500).json({ error: 'monitoring_failed', message: 'Could not load backup & monitoring status.' }); }
});
router.post('/offsite/run', requireBuilder('backup-monitoring'), requireStepUp, async (req, res) => {
  try {
    const database = await offsiteBackup.runDatabaseBackup(req.user);
    const imaging = await offsiteBackup.runImagingBackup(req.user);
    res.json({ ok: true, database: { key: database.key, bytes: database.bytes, tableCount: database.tableCount, pruned: database.pruned },
      imaging,
      message: 'Encrypted off-site database and imaging backup completed.' });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.code || 'offsite_backup_failed',
      message: offsiteBackup.safeError(e) });
  }
});
router.post('/offsite/restore-test', requireBuilder('backup-monitoring'), requireStepUp, async (req, res) => {
  try { res.json(await offsiteBackup.restoreTestOffsite(req.user)); }
  catch (e) {
    res.status(e.status || 500).json({ error: e.code || 'offsite_restore_test_failed',
      message: offsiteBackup.safeError(e) });
  }
});
router.post('/monitoring/sentry-test', requireBuilder('backup-monitoring'), requireStepUp, async (req, res) => {
  const sentry = require('../utils/sentry');
  if (!sentry.isEnabled()) {
    return res.status(409).json({ error: 'sentry_not_configured',
      message: 'Sentry is not configured yet. Create the Sentry project and enter SENTRY_DSN in Render first (never in chat).' });
  }
  const result = await sentry.captureTestEvent();
  await writeAudit(req, 'monitoring.sentry_test_sent', { entity: 'sentry',
    after: { sent: Boolean(result.sent), status: result.status || null },
    note: 'Builder sent safe Sentry test error (fixed text, no patient data).' }).catch(() => {});
  res.json({ ok: Boolean(result.sent), sent: Boolean(result.sent),
    message: result.sent ? 'Safe test error sent to Sentry. Check Sentry Issues and your email alert.'
      : 'Sentry did not accept the test error. Check the DSN in Render and try again.' });
});

router.get('/download', requireStepUp, async (req, res) => {
  if (!await securityFeatures.requireSensitiveApproval(req, res, {
    kind: 'backup_download', title: 'Backup download',
    detail: 'Full database snapshot download'
  })) return;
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
    await writeAudit(req, 'backup.download_failed', { entity: 'database', note: 'Backup download failed: ' + e.message });
    await securityFeatures.alertAdmins(req, {
      kind: 'backup_failure', includeActor: true,
      title: 'Backup download failed',
      body: 'A backup download by ' + (req.user.name || 'an admin') + ' failed. Check the server logs and backup settings.',
      dedupeKey: 'security:backup-download-failed:' + new Date().toISOString().slice(0, 13)
    });
    res.status(500).json({ error: 'backup_failed', message: 'Backup download failed. Please try again or contact support.' });
  }
});



/* v8.9.35: owner-only clear of patient/test clinical data only.
   Staff accounts (roles, permissions/sidebar ticks, professional
   titles/MLS, password/PIN state, owner/delegated status), panels,
   reference ranges, prices, settings and audit/IDs are preserved;
   stock items/movements/requests ARE cleared (Jacob v8.9.49). */
async function requireOwner(req, res, next) {
  if (!await securityFeatures.isOwnerActor(req)) {
    return res.status(403).json({ error: 'owner_only',
      message: 'Only an Owner Admin can do this. Delegated admins cannot run this.' });
  }
  next();
}
router.get('/clear-patients/preview', requireOwner, async (req, res) => {
  try { res.json(await patientClear.preview()); }
  catch (e) { res.status(500).json({ error: 'preview_failed', message: 'Could not preview the clear. Nothing was deleted.' }); }
});
router.post('/clear-patients', requireOwner, requireStepUp, async (req, res) => {
  if (!req.body || req.body.confirm !== 'CLEAR PATIENT DATA') {
    return res.status(400).json({ error: 'confirmation_required',
      message: 'Type CLEAR PATIENT DATA exactly to confirm. Nothing was deleted.' });
  }
  const golive = require('../utils/golive');
  const imagingStorage = require('../storage/imaging');
  try {
    await writeAudit(req, 'system.patient_clear_started', { entity: 'database',
      note: 'Owner started patient-data-only clear (staff/config preserved)' });
    const result = await patientClear.runClear({
      keepSessionTokenHash: req.tokenHash || null,
      snapshotFn: () => golive.runManualBackup(req.user),
      deleteFileFn: key => imagingStorage.delete(key)
    });
    await writeAudit(req, result.partial ? 'system.patient_clear_partial_files_failed' : 'system.patient_clear_completed', {
      entity: 'database',
      after: { deleted: result.deleted, deletedTotal: result.deletedTotal,
        sessionsRevoked: result.sessionsRevoked, files: result.files,
        snapshot: result.snapshot.filename },
      note: 'Patient/test clinical data and stock cleared; staff accounts, panels, reference ranges, prices, settings, audit log and reserved IDs preserved. Counts only — no patient identifiers.'
    });
    await securityFeatures.alertAdmins(req, { kind: 'patient_clear', includeActor: true,
      title: 'Patient data cleared by owner',
      body: 'Patient/test clinical data and stock were cleared for go-live. Staff accounts, test panels, reference ranges, prices and settings were kept. Other devices were signed out.',
      dedupeKey: 'security:patient-clear:' + Date.now() }).catch(() => {});
    res.json({ ok: true, ...result,
      message: result.partial
        ? 'Patient data cleared, but some imaging files could not be deleted. Check storage and retry file cleanup.'
        : 'Patient data and stock cleared. Staff accounts, panels, reference ranges, prices and settings were kept.' });
  } catch (e) {
    await writeAudit(req, 'system.patient_clear_failed', { entity: 'database',
      note: 'Patient-data clear refused/failed: ' + (e.code || e.message) }).catch(() => {});
    res.status(e.status || 500).json({ error: e.code || 'clear_failed',
      message: e.message || 'Clear failed. Nothing was deleted.' });
  }
});

/**
 * POST /api/backup/factory-reset
 * Body: { confirm: "DELETE ALL DATA" }
 * Wipes clinical + config data. Keeps staff accounts so admins can still
 * sign in, and KEEPS the audit log (unlike the 2026-12-22 test-kit version,
 * which deleted it) so the wipe itself remains accountable. Sessions are
 * revoked (everyone must log in again).
 *
 * v8.9.6 reserved IDs: the reserved_ids tombstone registry and the
 * id_sequences monotonic counters are KEPT by default, so patient /
 * visit / specimen / order / invoice / receipt / payment / refund /
 * imaging accession / delivery / employee numbers issued before the
 * reset are never reissued afterwards (settings, including the legacy
 * idCounter:* values, IS wiped — the sequences table is what carries
 * the counters across). The ONLY way to clear the registry is the
 * explicit wipe option: { wipeReservedIds: true,
 * confirmReservedIdWipe: "DELETE RESERVED IDS" } in the same request.
 * That is intended solely for discarding a demo/test database before
 * first real use; on a live system it would allow old numbers (on
 * printed receipts, labels and reports) to be issued again.
 */
// v8.9.52: factory reset is OWNER-only (typed confirmation + step-up
// below), never a delegated/custom admin power, whatever ticks say.
router.post('/factory-reset', requireOwner, requireStepUp, async (req, res) => {
  const confirm = String((req.body && req.body.confirm) || '');
  if (confirm !== 'DELETE ALL DATA') {
    return res.status(400).json({
      error: 'confirm_required',
      message: 'Send { "confirm": "DELETE ALL DATA" } to proceed.'
    });
  }
  const wipeReservedIds = !!(req.body && req.body.wipeReservedIds);
  if (wipeReservedIds &&
      String((req.body && req.body.confirmReservedIdWipe) || '') !== 'DELETE RESERVED IDS') {
    return res.status(400).json({
      error: 'reserved_id_wipe_confirm_required',
      message: 'Wiping the reserved-ID registry also needs { "confirmReservedIdWipe": "DELETE RESERVED IDS" }. ' +
        'Without it the registry is kept and old numbers are never reissued.'
    });
  }

  const tables = [
    'critical_alerts', 'lab_amendment_responses', 'deletion_requests', 'deliveries', 'notifications',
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
    'specimen_rejections', 'dicom_instances', 'dicom_measurements', 'security_events',
    'auth_throttle', 'report_collections', 'idempotency_keys',
    // v8.9.52: queued messages, pending approvals, per-user notification
    // state and the specimen catalogue must not survive a factory reset
    // and resurrect/send/approve against the fresh install.
    'email_outbox', 'email_optins', 'sensitive_approvals',
    'notification_user_state', 'specimen_catalogue', 'lab_amendment_requests'
    // audit_log deliberately preserved; staff deliberately preserved.
    // reserved_ids + id_sequences deliberately preserved (see above);
    // they are only added when the explicit wipe option is confirmed.
  ];
  if (wipeReservedIds) tables.push('reserved_ids', 'id_sequences');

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
    // Some tables are created lazily (e.g. report_collections); only
    // wipe tables that exist, otherwise the whole reset fails (and on
    // PostgreSQL the transaction would abort).
    const existing = new Set((db.postgres
      ? await db.prepare("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'").all()
      : await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    ).map(row => row.name));
    await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
    for (const table of tables) {
      if (existing.has(table)) await db.prepare('DELETE FROM ' + table).run();
    }
    // Staff accounts are kept so the owner can sign back in. Legacy
    // deleted rows that still hold a real email are anonymised (like
    // staff deletion does) so the email can be reused and can never
    // shadow a fresh account at sign-in. Deleted staff stay deleted;
    // nobody is resurrected, and owner/builder flags are untouched.
    try {
      const deleted = await db.prepare(
        "SELECT id, email FROM staff WHERE deleted_at IS NOT NULL").all();
      for (const row of deleted) {
        if (row.email && !String(row.email).endsWith('@deleted.invalid')) {
          await db.prepare(
            "UPDATE staff SET email = ?, status = 'disabled', is_owner = 0, " +
            'is_builder_admin = 0 WHERE id = ?')
            .run('deleted-' + row.id + '@deleted.invalid', row.id);
        }
      }
    } catch (e) { /* pre-migration staff table: nothing to anonymise */ }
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
      note: 'Admin wiped clinical and configuration data; staff accounts and audit log retained; ' +
        (wipeReservedIds
          ? 'reserved-ID registry EXPLICITLY WIPED (old numbers may be reissued)'
          : 'reserved-ID registry kept (old numbers never reissued)')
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
    reservedIdsKept: !wipeReservedIds,
    message: 'All patient, order, pricing, panel, and related data cleared. Staff accounts and audit log kept. ' +
      (reseeded.length
        ? 'Starter panels, imaging exams and PLACEHOLDER prices were re-seeded - review prices in Price Management. '
        : '') +
      (wipeReservedIds
        ? 'The reserved-ID registry was wiped as explicitly confirmed, so old numbers may be issued again. '
        : 'Issued ID numbers stay reserved and will not be reused. ') +
      'Sign in again on every device.'
  });
});

module.exports = router;
