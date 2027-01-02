'use strict';
const crypto = require('crypto');
const db = require('../db');

const CLEAR_TABLES = [
  'dicom_measurements','dicom_instances','imaging_files','imaging_reports','imaging_studies',
  'lab_amendment_responses','deletion_requests','critical_alerts','specimen_rejections',
  'specimen_events','specimens','orders','pharmacy_dispense_batches','pharmacy_dispenses',
  'referral_tests','analyser_unmatched','analyser_imports','refund_requests','billing_payments',
  'receipts','insurance_claims','commission_payouts','day_closes','deliveries','report_collections',
  'email_outbox','email_optins','whatsapp_outbox','whatsapp_optins','notifications',
  'appointments','admissions','encounters','patients','idempotency_keys',
  'stock_movements','stock_requests','stock_items','notification_user_state'
];
const PRESERVE_TABLES = [
  'staff','custom_roles','password_history','panels','reference_ranges','units','prices',
  'imaging_exams','tat_targets','commission_rates','referring_doctors','analysers',
  'analyser_mappings','qc_controls','qc_runs','reserved_ids','id_sequences','audit_log',
  'security_events','auth_throttle','backup_runs','labcore_schema_migrations',
  'pharmacy_drugs','pharmacy_batches','pharmacy_movements','specimen_catalogue'
];
const SELECTIVE_TABLES = ['settings','sessions','sensitive_approvals'];
const KNOWN_TABLES = new Set([...CLEAR_TABLES, ...PRESERVE_TABLES, ...SELECTIVE_TABLES]);
const PRESERVED_LABELS = [
  'All staff accounts intact — accounts, roles, permissions and sidebar ticks, professional titles/MLS, passwords/PIN state, owner/delegated status (nobody must be recreated)',
  'Test panels, analytes, reference ranges and coded values',
  'Prices, imaging exam catalogue and TAT targets',
  'Facility settings, themes, templates and messaging/backup configuration',
  'Referring doctors and commission rates/settings',
  'Pharmacy catalogue, batches, quantities and ledgers (stock items, quantities, movements and stock requests ARE cleared)',
  'Sample-type and specimen-container catalogue',
  'Analyser configuration/mappings and QC controls/runs',
  'Audit log, security events, backup history, reserved IDs and ID sequences (IDs are never reused)'
];

async function listTables() {
  if (db.engine === 'postgresql' || process.env.DATABASE_URL) {
    const rows = await db.prepare("SELECT tablename AS name FROM pg_tables WHERE schemaname='public'").all();
    return rows.map(r => r.name);
  }
  const rows = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  return rows.map(r => r.name);
}
async function countTable(table) {
  const row = await db.prepare('SELECT COUNT(*) AS c FROM "' + table + '"').get();
  return Number(row && row.c) || 0;
}
async function tableHash(table) {
  const rows = await db.prepare('SELECT * FROM "' + table + '"').all();
  const stable = rows.map(r => JSON.stringify(Object.keys(r).sort().map(k => [k, r[k]]))).sort();
  return crypto.createHash('sha256').update(stable.join('\n')).digest('hex');
}
async function preservedFingerprint(existing) {
  const out = {};
  for (const t of PRESERVE_TABLES) if (existing.has(t)) out[t] = { count: await countTable(t), hash: await tableHash(t) };
  // Settings: fingerprint only preserved keys (patient-linked keys are cleared).
  if (existing.has('settings')) {
    const rows = await db.prepare('SELECT key, value FROM settings').all();
    const kept = rows.filter(r => !/^payoverride:/.test(r.key) && !/^lock:order:/.test(r.key) &&
      r.key !== 'email_scan_state' && r.key !== 'whatsapp_scan_state')
      .map(r => r.key + '=' + r.value).sort();
    out.settings_preserved_keys = { count: kept.length,
      hash: crypto.createHash('sha256').update(kept.join('\n')).digest('hex') };
  }
  return out;
}
async function preview() {
  const tables = await listTables();
  const existing = new Set(tables);
  const unknown = tables.filter(t => !KNOWN_TABLES.has(t));
  const clear = {}; let clearTotal = 0;
  for (const t of CLEAR_TABLES) { clear[t] = existing.has(t) ? await countTable(t) : 0; clearTotal += clear[t]; }
  const preserve = {};
  for (const t of PRESERVE_TABLES) preserve[t] = existing.has(t) ? await countTable(t) : 0;
  let settingsClear = 0, sessionsRevoke = 0, approvalsExpire = 0, fileCount = 0, fileBytes = 0;
  if (existing.has('settings')) {
    const r = await db.prepare("SELECT COUNT(*) AS c FROM settings WHERE key LIKE 'payoverride:%' OR key LIKE 'lock:order:%'").get();
    settingsClear = Number(r.c) || 0;
  }
  if (existing.has('sessions')) sessionsRevoke = await countTable('sessions');
  if (existing.has('sensitive_approvals')) {
    const r = await db.prepare("SELECT COUNT(*) AS c FROM sensitive_approvals WHERE status IN ('pending','approved')").get();
    approvalsExpire = Number(r.c) || 0;
  }
  if (existing.has('imaging_files')) {
    const r = await db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(size_bytes),0) AS b FROM imaging_files').get();
    fileCount += Number(r.c) || 0; fileBytes += Number(r.b) || 0;
  }
  if (existing.has('dicom_instances')) {
    const r = await db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(file_size),0) AS b FROM dicom_instances').get();
    fileCount += Number(r.c) || 0; fileBytes += Number(r.b) || 0;
  }
  return { clear, clearTotal, preserve, preservedLabels: PRESERVED_LABELS,
    selective: { settingsPatientKeys: settingsClear, sessionsToRevoke: sessionsRevoke,
      pendingApprovalsToExpire: approvalsExpire },
    files: { count: fileCount, bytes: fileBytes }, unknownTables: unknown };
}

async function runClear(opts) {
  const o = opts || {};
  const snapshotFn = o.snapshotFn;
  if (typeof snapshotFn !== 'function') throw new Error('Backup snapshot is required before clearing patient data.');
  const before = await preview();
  if (before.unknownTables.length) {
    const e = new Error('Clear refused: unclassified table(s) found (' + before.unknownTables.join(', ') + '). Nothing was deleted.');
    e.status = 409; e.code = 'unknown_tables'; throw e;
  }
  const existing = new Set(await listTables());
  const fingerprintBefore = await preservedFingerprint(existing);
  // Capture file keys before deletion.
  let fileKeys = [];
  if (existing.has('imaging_files')) {
    fileKeys = fileKeys.concat((await db.prepare('SELECT storage_key AS k FROM imaging_files WHERE storage_key IS NOT NULL').all()).map(r => r.k));
  }
  if (existing.has('dicom_instances')) {
    fileKeys = fileKeys.concat((await db.prepare('SELECT file_path AS k FROM dicom_instances WHERE file_path IS NOT NULL').all()).map(r => r.k));
  }
  fileKeys = [...new Set(fileKeys.filter(Boolean))];
  // Mandatory snapshot — refuse unconditionally if it fails.
  let snapshot;
  try { snapshot = await snapshotFn(); }
  catch (err) {
    const e = new Error('Clear refused: the backup snapshot failed, so nothing was deleted. ' + (err.message || ''));
    e.status = 503; e.code = 'snapshot_failed'; throw e;
  }
  if (!snapshot || snapshot.ok === false) {
    const e = new Error('Clear refused: the backup snapshot did not complete, so nothing was deleted.');
    e.status = 503; e.code = 'snapshot_failed'; throw e;
  }
  const deleted = {};
  let sessionsRevoked = 0, approvalsExpired = 0, settingsCleared = 0;
  const isPg = db.engine === 'postgresql' || !!process.env.DATABASE_URL;
  await db.exec(isPg ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    for (const t of CLEAR_TABLES) {
      if (!existing.has(t)) { deleted[t] = 0; continue; }
      deleted[t] = await countTable(t);
      await db.exec('DELETE FROM "' + t + '"');
    }
    if (existing.has('settings')) {
      const r = await db.prepare("SELECT COUNT(*) AS c FROM settings WHERE key LIKE 'payoverride:%' OR key LIKE 'lock:order:%'").get();
      settingsCleared = Number(r.c) || 0;
      await db.exec("DELETE FROM settings WHERE key LIKE 'payoverride:%' OR key LIKE 'lock:order:%'");
      const now = new Date().toISOString();
      for (const key of ['email_scan_state','whatsapp_scan_state']) {
        const cur = await db.prepare('SELECT key FROM settings WHERE key = ?').get(key);
        if (cur) await db.prepare('UPDATE settings SET value = ? WHERE key = ?')
          .run(JSON.stringify({ watermark: now, resetByPatientClear: true }), key);
      }
    }
    if (existing.has('sensitive_approvals')) {
      const r = await db.prepare("SELECT COUNT(*) AS c FROM sensitive_approvals WHERE status IN ('pending','approved')").get();
      approvalsExpired = Number(r.c) || 0;
      await db.exec("UPDATE sensitive_approvals SET status='expired' WHERE status IN ('pending','approved')");
    }
    if (existing.has('sessions')) {
      if (o.keepSessionTokenHash) {
        const r = await db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE token <> ?').get(o.keepSessionTokenHash);
        sessionsRevoked = Number(r.c) || 0;
        await db.prepare('DELETE FROM sessions WHERE token <> ?').run(o.keepSessionTokenHash);
      } else {
        sessionsRevoked = await countTable('sessions');
        await db.exec('DELETE FROM sessions');
      }
    }
    // Verify inside the transaction: cleared tables empty, preserved unchanged.
    for (const t of CLEAR_TABLES) {
      if (existing.has(t) && await countTable(t) !== 0) throw new Error('Verification failed: ' + t + ' is not empty. Rolled back.');
    }
    const fingerprintAfter = await preservedFingerprint(existing);
    for (const k of Object.keys(fingerprintBefore)) {
      // backup_runs gains the snapshot row; audit/security may gain rows after.
      if (['backup_runs','audit_log','security_events'].includes(k)) continue; // append-only, snapshot/audit add rows
      if (!fingerprintAfter[k] || fingerprintAfter[k].hash !== fingerprintBefore[k].hash ||
          fingerprintAfter[k].count !== fingerprintBefore[k].count) {
        throw new Error('Verification failed: preserved data changed (' + k + '). Rolled back.');
      }
    }
    await db.exec('COMMIT');
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    throw err;
  }
  // File cleanup after DB commit, per key (works for disk and S3).
  let filesDeleted = 0; const filesFailed = [];
  if (o.deleteFileFn) {
    for (const key of fileKeys) {
      try { await o.deleteFileFn(key); filesDeleted++; }
      catch (e) { filesFailed.push(key); }
    }
  }
  return { deleted, deletedTotal: Object.values(deleted).reduce((a,b)=>a+b,0),
    settingsCleared, sessionsRevoked, approvalsExpired,
    files: { total: fileKeys.length, deleted: filesDeleted, failed: filesFailed.length },
    snapshot: { filename: snapshot.filename || (snapshot.file ? String(snapshot.file).split(/[\\/]/).pop() : null), sha256: snapshot.sha256 || snapshot.checksum || null,
      destination: snapshot.destination || null },
    preservedLabels: PRESERVED_LABELS, partial: filesFailed.length > 0 };
}

module.exports = { CLEAR_TABLES, PRESERVE_TABLES, SELECTIVE_TABLES, PRESERVED_LABELS, preview, runClear };
