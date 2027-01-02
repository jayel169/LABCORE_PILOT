// labcore-backend/backup.js — v8.9.46 manual off-site backup CLI.
// Runs ONE encrypted database + imaging backup and exits with a truthful
// status. Requiring this file starts no timers (the old version only set
// timers, which let a spawned child exit 0 before backing up).
// Scheduling lives in utils/backup-scheduler.js.
'use strict';
const offsite = require('./utils/offsite-backup');
function isConfigured() { return offsite.config().configured; }
async function runBackup() {
  const actor = { id: 'system', name: 'Backup CLI', role: 'admin' };
  const database = await offsite.runDatabaseBackup(actor);
  const imaging = await offsite.runImagingBackup(actor);
  return { ok: true, database, imaging };
}
async function runWithRetries() { return runBackup(); }
if (require.main === module) {
  runBackup()
    .then(r => { console.log('[backup] encrypted off-site backup completed:', r.database.key); })
    .catch(e => { console.error('[backup] FAILED:', offsite.safeError(e)); process.exitCode = 1; })
    .finally(() => { try { require('./db').close(); } catch (_) {} });
}
module.exports = { runBackup, runWithRetries, isConfigured };
