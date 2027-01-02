// utils/backup-scheduler.js — v8.9.46 truthful in-process scheduler.
// Old code spawned backup.js, which only set timers and exited 0, so a
// scheduled S3 "success" could be recorded before any upload happened.
// Now local snapshot, encrypted off-site database backup and imaging
// backup run in-process and record their real result.
'use strict';
let started = false;
async function alertBackupFailure(detail) {
  try {
    await require('./security-features').alertAdmins({ user: null }, {
      kind: 'backup_failure', includeActor: true, title: 'Backup failed',
      body: 'A scheduled backup failed: ' + detail +
        '. Open Backup → Backup & Monitoring (Builder) and check the backup destination.',
      dedupeKey: 'security:backup-failed:' + new Date().toISOString().slice(0, 13)
    });
  } catch (e) { /* never break the scheduler */ }
}
function delayUntilNextBackup(now, time = '02:00') {
  const [h, m] = String(time).split(':').map(Number);
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h || 2, m || 0, 0));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}
async function runDailyBackups(reason) {
  const golive = require('./golive');
  const offsite = require('./offsite-backup');
  const config = await golive.backupConfig();
  if (!config.enabled) return { skipped: 'disabled' };
  const actor = { id: 'system', name: 'Backup scheduler', role: 'admin' };
  await golive.runScheduledBackup();
  console.log('[backup] scheduled local backup completed (' + reason + ').');
  const cfg = offsite.config();
  if (!cfg.configured) {
    console.warn('[backup] off-site backup not configured yet; local snapshot only. Missing: ' + cfg.missing.join(', '));
    return { local: true, offsite: 'not-configured' };
  }
  await offsite.runDatabaseBackup(actor);
  await offsite.runImagingBackup(actor);
  console.log('[backup] encrypted off-site database + imaging backup completed.');
  return { local: true, offsite: true };
}
function startBackupScheduler() {
  if (started) return;
  started = true;
  let lastRunDate = '';
  let running = false;
  const tick = async () => {
    if (running) return;
    try {
      const golive = require('./golive');
      const config = await golive.backupConfig();
      if (!config.enabled) return;
      const now = new Date();
      const hhmm = String(now.getUTCHours()).padStart(2, '0') + ':' + String(now.getUTCMinutes()).padStart(2, '0');
      const today = now.toISOString().slice(0, 10);
      // Africa/Accra is UTC+0 year-round: 02:00 Accra == 02:00 UTC.
      if (hhmm === (config.timeUtc || '02:00') && lastRunDate !== today) {
        lastRunDate = today;
        running = true;
        try { await runDailyBackups('daily 02:00 Africa/Accra'); }
        finally { running = false; }
      }
    } catch (e) {
      running = false;
      console.error('[backup] scheduled backup failed:', e.message);
      alertBackupFailure(e.message);
      try { require('./telegram').notifyError('Scheduled backup failed: ' + e.message, 'backup'); } catch (_) {}
    }
  };
  const timer = setInterval(tick, 60 * 1000);
  timer.unref();
  const catchUp = setTimeout(async () => {
    try {
      const offsite = require('./offsite-backup');
      const cfg = offsite.config();
      if (!cfg.configured || running) return;
      const status = await offsite.monitoringStatus();
      if (status.databaseBackup.offsiteStale) {
        running = true;
        try { await runDailyBackups('catch-up: off-site backup stale'); }
        finally { running = false; }
      }
    } catch (e) { running = false; console.error('[backup] catch-up backup failed:', e.message); }
  }, 2 * 60 * 1000);
  catchUp.unref();
  const staleTimer = setInterval(() => {
    require('./offsite-backup').checkStaleAndAlert().catch(() => {});
  }, 60 * 60 * 1000);
  staleTimer.unref();
  console.log('[backup] daily local + encrypted off-site backup scheduled 02:00 Africa/Accra.');
}
module.exports = { startBackupScheduler, delayUntilNextBackup, runDailyBackups };
