const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');


async function alertBackupFailure(detail) {
  try {
    await require('./security-features').alertAdmins({ user: null }, {
      kind: 'backup_failure', includeActor: true,
      title: 'Backup failed',
      body: 'A scheduled backup failed: ' + detail +
        '. Open Backup / Security dashboard and check the backup destination.',
      dedupeKey: 'security:backup-failed:' + new Date().toISOString().slice(0, 13)
    });
  } catch (e) { /* never break the scheduler */ }
}

function delayUntilNextBackup(now) {
  const next = new Date(now);
  next.setUTCHours(2, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

function startLocalSchedule() {
  let lastRunDate = '';
  const tick = async () => {
    try {
      const golive = require('./golive');
      const config = await golive.backupConfig();
      if (!config.enabled) return;
      const now = new Date();
      const hhmm = String(now.getUTCHours()).padStart(2, '0') + ':' + String(now.getUTCMinutes()).padStart(2, '0');
      const today = now.toISOString().slice(0, 10);
      if (hhmm === (config.timeUtc || '02:00') && lastRunDate !== today) {
        lastRunDate = today;
        await golive.runScheduledBackup();
        console.log('[backup] scheduled local backup completed.');
        try { require('./telegram').notify('💾 LabCore scheduled backup completed.', { category: 'backup', dedupeKey: 'backup-ok:' + today, cooldownMs: 3600000 }); } catch (_) {}
      }
    } catch (e) { console.error('[backup] scheduled local backup failed:', e.message); alertBackupFailure(e.message);
      try { require('./telegram').notifyError('Scheduled backup failed: ' + e.message, 'backup'); } catch (_) {} }
  };
  const timer = setInterval(tick, 60 * 1000);
  timer.unref();
}

function startBackupScheduler() {
  startLocalSchedule();
  const bucket = process.env.BACKUP_S3_BUCKET;
  const region = process.env.AWS_REGION;
  if (!bucket && !region) {
    console.warn('[backup] remote S3 backup is not configured; local scheduled backups still run per Go-Live settings.');
    return;
  }
  if (!bucket || !region) {
    throw new Error('Configure both BACKUP_S3_BUCKET and AWS_REGION to enable remote backups.');
  }

  const backupScript = path.join(__dirname, '..', 'backup.js');
  let retryCount = 0;
  let running = false;

  async function recordRun(status, detail, startedAt) {
    try {
      const db = require('../db');
      const now = new Date().toISOString();
      await db.prepare(
        'INSERT INTO backup_runs (id, kind, status, destination, size_bytes, checksum, detail, started_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?)'
      ).run(crypto.randomUUID(), 'scheduled', status, 's3://' + bucket, 0, '', detail, startedAt, now);
    } catch (e) { console.error('[backup] could not record run:', e.message); }
  }

  function runBackup() {
    if (running) return;
    running = true;
    const startedAt = new Date().toISOString();
    const child = spawn(process.execPath, [backupScript], {
      env: process.env,
      stdio: 'inherit'
    });
    let failedToStart = false;
    child.once('error', error => {
      failedToStart = true;
      running = false;
      console.error('[backup] could not start backup process:', error);
      scheduleRetry();
    });
    child.once('close', code => {
      if (failedToStart) return;
      running = false;
      if (code === 0) {
        retryCount = 0;
        console.log('[backup] run completed successfully.');
        recordRun('success', 'Scheduled S3 backup completed', startedAt);
        try { require('./telegram').notify('💾 LabCore off-site backup completed.', { category: 'backup', dedupeKey: 'backup-s3-ok', cooldownMs: 3600000 }); } catch (_) {}
      } else {
        console.error('[backup] process exited with code', code);
        recordRun('failed', 'Scheduled S3 backup exited with code ' + code, startedAt);
        alertBackupFailure('offsite (S3) backup exited with code ' + code);
        try { require('./telegram').notifyError('Off-site backup failed (exit code ' + code + ')', 'backup'); } catch (_) {}
        scheduleRetry();
      }
    });
  }

  function scheduleRetry() {
    if (retryCount >= 3) {
      console.error('[backup] automatic retries exhausted; investigate before the next scheduled run.');
      return;
    }
    retryCount++;
    const delay = retryCount * 5 * 60 * 1000;
    console.error('[backup] retry', retryCount, 'scheduled in', delay / 60000, 'minutes.');
    setTimeout(runBackup, delay);
  }

  setTimeout(runBackup, 15000);
  function scheduleDaily() {
    setTimeout(() => {
      runBackup();
      scheduleDaily();
    }, delayUntilNextBackup(new Date()));
  }
  scheduleDaily();
  console.log('[backup] remote daily backups enabled; initial snapshot in 15 seconds, then 02:00 UTC.');
}

module.exports = { startBackupScheduler, delayUntilNextBackup };
