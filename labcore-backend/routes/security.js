// routes/security.js — admin security dashboard API (v8).
'use strict';
const express = require('express');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const { writeAudit, verifyAuditChain } = require('../utils/audit');
const sec = require('../utils/security');
const securityFeatures = require('../utils/security-features');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

function configChecks() {
  const prod = process.env.NODE_ENV === 'production';
  const checks = [];
  const add = (id, label, ok, detail, severity) =>
    checks.push({ id, label, status: ok ? 'ok' : 'fail', detail, severity: severity || 'warning' });
  add('node-env', 'Production mode', prod,
    prod ? 'NODE_ENV=production' : 'NODE_ENV is not production — set it for live deployments.', 'critical');
  add('jwt-secret', 'Strong JWT secret',
    Boolean(process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32),
    process.env.JWT_SECRET ? 'JWT_SECRET set (' + process.env.JWT_SECRET.length + ' chars)' : 'JWT_SECRET not set — ephemeral secret in use.', 'critical');
  add('database', 'PostgreSQL in production', !prod || Boolean(process.env.DATABASE_URL),
    db.postgres ? 'PostgreSQL' : 'SQLite (local/demo only)', 'critical');
  add('https-url', 'Public URL uses HTTPS',
    !process.env.PUBLIC_APP_URL || process.env.PUBLIC_APP_URL.startsWith('https://'),
    process.env.PUBLIC_APP_URL || 'PUBLIC_APP_URL not set', 'warning');
  add('backup-encryption', 'Backup encryption key', sec.backupEncryptionConfigured(),
    sec.backupEncryptionConfigured() ? 'BACKUP_ENCRYPTION_KEY set' : 'Backups are UNENCRYPTED — set BACKUP_ENCRYPTION_KEY.', 'critical');
  add('audit-hmac', 'Audit log HMAC key', Boolean(process.env.AUDIT_HMAC_KEY),
    process.env.AUDIT_HMAC_KEY ? 'Hash chain is HMAC-keyed' : 'Hash chain unkeyed — set AUDIT_HMAC_KEY for tamper authenticity.', 'warning');
  add('mfa-key', 'Dedicated MFA encryption key', Boolean(process.env.MFA_ENCRYPTION_KEY),
    process.env.MFA_ENCRYPTION_KEY ? 'MFA_ENCRYPTION_KEY set' : 'MFA secrets keyed from JWT_SECRET.', 'warning');
  add('cors', 'CORS allowlist restricted',
    !process.env.CORS_ORIGIN || !process.env.CORS_ORIGIN.includes('*'),
    process.env.CORS_ORIGIN || 'Same-origin only (production default)', 'warning');
  add('trust-proxy', 'Trust proxy explicitly configured', !prod || Boolean(process.env.TRUST_PROXY),
    process.env.TRUST_PROXY ? 'TRUST_PROXY=' + process.env.TRUST_PROXY : 'Set TRUST_PROXY=1 only behind a known proxy.', 'warning');
  add('bootstrap-env', 'Bootstrap variables removed',
    !process.env.ADMIN_PIN,
    process.env.ADMIN_PIN ? 'ADMIN_PIN still set — remove ADMIN_* after first sign-in.' : 'No ADMIN_PIN in environment', 'critical');
  const recoveryVars = ['ADMIN_RECOVERY_EMAIL', 'ADMIN_RECOVERY_PIN', 'ADMIN_RECOVERY_CONFIRM']
    .filter(k => String(process.env[k] || '').trim() !== '');
  add('admin-recovery-env', 'Admin recovery variables removed',
    recoveryVars.length === 0,
    recoveryVars.length
      ? 'CRITICAL: ' + recoveryVars.join(', ') + ' still set — every restart re-resets the admin login. Remove them now.'
      : 'No ADMIN_RECOVERY_* variables in environment', 'critical');
  // Authenticator optional is the owner's choice (REQUIRE_ADMIN_MFA=false):
  // shown as a warning, never a blocker.
  const mfaOptional = process.env.REQUIRE_ADMIN_MFA === 'false';
  if (mfaOptional) {
    // Owner's explicit choice: show as OPTIONAL, not as a failure.
    checks.push({
      id: 'admin-mfa', label: 'Admin authenticator (MFA)', status: 'optional',
      severity: 'info',
      detail: 'Optional by owner choice (REQUIRE_ADMIN_MFA=false) — admins may enrol an ' +
        'authenticator app voluntarily in Account Security, but sign-in does not demand one. ' +
        'Set REQUIRE_ADMIN_MFA=true only when the owner decides to require it.'
    });
  } else {
    add('admin-mfa', 'Admin authenticator (MFA)',
      prod || process.env.REQUIRE_ADMIN_MFA === 'true',
      prod ? 'Required for admins in production'
           : 'Set REQUIRE_ADMIN_MFA=true to enforce outside production.', 'warning');
  }
  return checks;
}

router.get('/overview', async (req, res) => {
  const since = new Date(Date.now() - 7 * 86400000).toISOString();
  const counts = {};
  try {
    const rows = await db.prepare(
      'SELECT kind, COUNT(*) AS n FROM security_events WHERE at >= ? GROUP BY kind'
    ).all(since);
    rows.forEach(r => { counts[r.kind] = Number(r.n); });
  } catch (e) { /* table new in v8 */ }
  let events = [];
  try {
    events = await db.prepare(
      'SELECT id, at, kind, severity, by_name, ip, detail FROM security_events ORDER BY at DESC LIMIT 100'
    ).all();
  } catch (e) { events = []; }
  const admins = await db.prepare(
    "SELECT id, name, email, mfa_enabled, last_login_at FROM staff WHERE role='admin' AND status='active'"
  ).all();
  const locked = await db.prepare(
    "SELECT id, name, email, locked_until, failed_login_count FROM staff WHERE locked_until IS NOT NULL AND locked_until > ?"
  ).all(new Date().toISOString());
  const sessions = await db.prepare(
    `SELECT s.token, s.staff_id, s.issued_at, s.expires_at, s.last_seen_at, s.ip, s.user_agent, st.name, st.role
     FROM sessions s JOIN staff st ON st.id = s.staff_id
     WHERE s.revoked = 0 AND s.expires_at > ? ORDER BY s.issued_at DESC LIMIT 100`
  ).all(new Date().toISOString());
  res.json({
    generatedAt: new Date().toISOString(),
    configChecks: configChecks(),
    eventCounts7d: counts,
    recentEvents: events.map(e => ({
      id: e.id, at: e.at, kind: e.kind, severity: e.severity,
      by: e.by_name, ip: e.ip, detail: e.detail
    })),
    mfaPolicy: {
      required: process.env.REQUIRE_ADMIN_MFA !== 'false' &&
        (process.env.NODE_ENV === 'production' || process.env.REQUIRE_ADMIN_MFA === 'true'),
      optionalByOwnerChoice: process.env.REQUIRE_ADMIN_MFA === 'false',
      label: process.env.REQUIRE_ADMIN_MFA === 'false'
        ? 'Optional by owner choice' : 'Required for admins'
    },
    admins: admins.map(a => ({
      id: a.id, name: a.name, email: a.email,
      mfaEnabled: Boolean(a.mfa_enabled), mfaEnrolled: Boolean(a.mfa_enabled),
      lastLoginAt: a.last_login_at
    })),
    lockedAccounts: locked,
    activeSessions: sessions.map(s => ({
      id: s.token.slice(0, 12), staffId: s.staff_id, name: s.name, role: s.role,
      issuedAt: s.issued_at, expiresAt: s.expires_at, lastSeenAt: s.last_seen_at,
      ip: s.ip, userAgent: s.user_agent
    }))
  });
});

router.post('/audit/verify', async (req, res) => {
  const result = await verifyAuditChain();
  await writeAudit(req, 'security.audit_chain_verified', {
    entity: 'audit_log',
    note: result.ok
      ? `Audit chain OK (${result.chained} chained, ${result.legacy} legacy rows)`
      : `AUDIT CHAIN BROKEN at ${result.broken.length} row(s)`
  });
  res.json(result);
});

router.post('/sessions/:staffId/revoke', async (req, res) => {
  const staff = await db.prepare('SELECT id, name FROM staff WHERE id = ?').get(req.params.staffId);
  if (!staff) return res.status(404).json({ error: 'not_found' });
  await db.prepare('UPDATE sessions SET revoked=1 WHERE staff_id=?').run(staff.id);
  await writeAudit(req, 'security.sessions_revoked', {
    entity: 'staff', entityId: staff.id, note: 'All sessions revoked for ' + staff.name
  });
  res.json({ ok: true });
});

router.post('/accounts/:staffId/unlock', async (req, res) => {
  const staff = await db.prepare('SELECT id, name FROM staff WHERE id = ?').get(req.params.staffId);
  if (!staff) return res.status(404).json({ error: 'not_found' });
  await db.prepare('UPDATE staff SET failed_login_count=0, locked_until=NULL WHERE id=?').run(staff.id);
  await writeAudit(req, 'security.account_unlocked', {
    entity: 'staff', entityId: staff.id, note: 'Account unlocked for ' + staff.name
  });
  res.json({ ok: true });
});

/* ---------- v8.9.23 sensitive-action approvals ---------- */
router.get('/approvals', async (req, res) => {
  // Auto-expire stale pending requests so the list never shows a
  // request nobody can act on.
  await db.prepare(
    "UPDATE sensitive_approvals SET status='expired' WHERE status='pending' AND expires_at <= ?"
  ).run(new Date().toISOString()).catch(() => {});
  const rows = await db.prepare(
    'SELECT * FROM sensitive_approvals ORDER BY created_at DESC LIMIT 100').all().catch(() => []);
  const admins = await securityFeatures.activeAdmins();
  const actorIsOwner = await securityFeatures.isOwnerActor(req);
  const ownerIds = new Set(admins.filter(a => a.is_owner === 1 || a.is_owner === true)
    .map(a => String(a.id)));
  res.json({
    activeAdmins: admins.length,
    soleAdmin: admins.length < 2,
    actorIsOwner,
    approvals: rows.map(r => {
      const mine = String(r.requested_by) === String(req.user.id);
      const ownerRequested = ownerIds.has(String(r.requested_by));
      return {
        id: r.id, kind: r.kind, title: r.title, detail: r.detail,
        requestedBy: r.requested_by, requestedByName: r.requested_by_name,
        status: r.status, approvedByName: r.approved_by_name, approvedAt: r.approved_at,
        rejectedByName: r.rejected_by_name, rejectedAt: r.rejected_at,
        executedAt: r.executed_at, createdAt: r.created_at, expiresAt: r.expires_at,
        mine, ownerRequested,
        // Owner can complete/cancel their own legacy request; a
        // delegated admin can never approve their own.
        canApprove: r.status === 'pending' && (!mine || actorIsOwner),
        canCancel: r.status === 'pending' && (mine || actorIsOwner)
      };
    })
  });
});

router.post('/approvals/:id/approve', requireStepUp, async (req, res) => {
  const row = await db.prepare('SELECT * FROM sensitive_approvals WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found', message: 'Approval request not found.' });
  if (row.status !== 'pending') {
    return res.status(409).json({ error: 'not_pending', message: 'This request is no longer pending.' });
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    await db.prepare("UPDATE sensitive_approvals SET status='expired' WHERE id=?").run(row.id);
    return res.status(409).json({ error: 'expired', message: 'This request has expired. Ask the user to do the action again.' });
  }
  const admins = await securityFeatures.activeAdmins();
  // v8.9.25: the owner may complete their own legacy pending request;
  // delegated admins can never approve their own.
  if (String(row.requested_by) === String(req.user.id) && admins.length >= 2 &&
      !(await securityFeatures.isOwnerActor(req))) {
    return res.status(403).json({ error: 'self_approval',
      message: 'You cannot approve your own request — the owner or another admin with approval access must approve it.' });
  }
  await db.prepare(
    "UPDATE sensitive_approvals SET status='approved', approved_by=?, approved_by_name=?, approved_at=? WHERE id=?"
  ).run(req.user.id, req.user.name || '', new Date().toISOString(), row.id);
  await writeAudit(req, 'security.approval_approved', {
    entity: 'sensitive_approval', entityId: row.id,
    note: 'Approved: ' + row.title + ' (requested by ' + (row.requested_by_name || '') + ')'
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'approval_approved', includeActor: false,
    title: 'Approved: ' + row.title,
    body: (req.user.name || 'An admin') + ' approved: ' + row.title +
      '. The requester can now repeat the action to complete it.',
    dedupeKey: 'security:approval-approved:' + row.id
  });
  res.json({ ok: true });
});

router.post('/approvals/:id/reject', requireStepUp, async (req, res) => {
  const row = await db.prepare('SELECT * FROM sensitive_approvals WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found', message: 'Approval request not found.' });
  if (row.status !== 'pending') {
    return res.status(409).json({ error: 'not_pending', message: 'This request is no longer pending.' });
  }
  await db.prepare(
    "UPDATE sensitive_approvals SET status='rejected', rejected_by_name=?, rejected_at=? WHERE id=?"
  ).run(req.user.name || '', new Date().toISOString(), row.id);
  await writeAudit(req, 'security.approval_rejected', {
    entity: 'sensitive_approval', entityId: row.id, note: 'Rejected: ' + row.title
  });
  res.json({ ok: true });
});

// Cancel a pending request: the requester, or the owner clearing a
// legacy request. Step-up + audit, like approve/reject.
router.post('/approvals/:id/cancel', requireStepUp, async (req, res) => {
  const row = await db.prepare('SELECT * FROM sensitive_approvals WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found', message: 'Approval request not found.' });
  if (row.status !== 'pending') {
    return res.status(409).json({ error: 'not_pending', message: 'This request is no longer pending.' });
  }
  const mine = String(row.requested_by) === String(req.user.id);
  if (!mine && !(await securityFeatures.isOwnerActor(req))) {
    return res.status(403).json({ error: 'not_yours',
      message: 'Only the requester or the owner admin can cancel this request.' });
  }
  await db.prepare(
    "UPDATE sensitive_approvals SET status='cancelled', rejected_by_name=?, rejected_at=? WHERE id=? AND status='pending'"
  ).run(req.user.name || '', new Date().toISOString(), row.id);
  await writeAudit(req, 'security.approval_cancelled', {
    entity: 'sensitive_approval', entityId: row.id, note: 'Cancelled: ' + row.title
  });
  res.json({ ok: true });
});

/* ---------- v8.9.23 large-export threshold setting ---------- */
router.get('/export-threshold', async (req, res) => {
  res.json({ thresholdRows: await securityFeatures.largeExportThreshold(),
    defaultRows: securityFeatures.DEFAULT_LARGE_EXPORT_ROWS });
});

router.put('/export-threshold', requireStepUp, async (req, res) => {
  const n = Number(req.body && req.body.thresholdRows);
  if (!Number.isFinite(n) || n < 10 || n > 100000) {
    return res.status(400).json({ error: 'invalid_threshold',
      message: 'Enter a whole number of rows between 10 and 100,000.' });
  }
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
  let settings = {};
  if (row) { try { settings = JSON.parse(row.value) || {}; } catch (e) {} }
  settings.largeExportThresholdRows = Math.floor(n);
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(JSON.stringify(settings));
  await writeAudit(req, 'security.export_threshold_changed', {
    entity: 'settings', note: 'Large-export threshold set to ' + Math.floor(n) + ' rows'
  });
  res.json({ ok: true, thresholdRows: Math.floor(n) });
});

/* ---------- v8.9.23 backup readiness (honest status, no credentials) ---------- */
router.get('/backup-readiness', async (req, res) => {
  const remoteVars = ['BACKUP_S3_BUCKET', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];
  const remoteConfigured = remoteVars.every(k => String(process.env[k] || '').trim() !== '');
  let lastRuns = [];
  try {
    lastRuns = await db.prepare(
      'SELECT kind, status, destination, size_bytes, started_at, finished_at, detail ' +
      'FROM backup_runs ORDER BY started_at DESC LIMIT 10').all();
  } catch (e) { lastRuns = []; }
  let restoreTest = null;
  try {
    const row = await db.prepare(
      "SELECT value FROM settings WHERE key = 'backup_restore_test'").get();
    if (row) restoreTest = JSON.parse(row.value);
  } catch (e) { restoreTest = null; }
  const lastRestoreRun = lastRuns.find(r => r.kind === 'restore-test') || null;
  res.json({
    engine: process.env.DATABASE_URL ? 'postgresql' : 'sqlite',
    encryptionConfigured: sec.backupEncryptionConfigured(),
    offsiteConfigured: remoteConfigured,
    offsiteDetail: remoteConfigured
      ? 'Offsite (S3-compatible) backup variables are present on the server.'
      : 'No offsite backup destination is configured yet. Backups stay on this server / ' +
        'downloaded files only until BACKUP_S3_BUCKET, AWS_REGION, AWS_ACCESS_KEY_ID and ' +
        'AWS_SECRET_ACCESS_KEY are set on the server (never enter them in this app).',
    immutableDetail: 'Immutable / object-lock storage is NOT configured by this app. ' +
      'Enable versioning + object lock on the storage bucket itself when offsite backup is set up.',
    lastRuns: lastRuns.map(r => ({
      kind: r.kind, status: r.status, destination: r.destination,
      sizeBytes: r.size_bytes, startedAt: r.started_at, finishedAt: r.finished_at,
      detail: r.detail
    })),
    restoreTestRecord: restoreTest,
    lastRestoreTestRun: lastRestoreRun ? {
      status: lastRestoreRun.status, startedAt: lastRestoreRun.started_at,
      finishedAt: lastRestoreRun.finished_at, detail: lastRestoreRun.detail
    } : null,
    checklist: [
      { label: 'Backup encryption key set', done: sec.backupEncryptionConfigured() },
      { label: 'Offsite backup destination configured', done: remoteConfigured },
      { label: 'Immutable / object-lock storage enabled', done: false },
      { label: 'A backup has run successfully',
        done: lastRuns.some(r => r.status === 'success' || r.status === 'ok' || r.status === 'completed') },
      { label: 'Restore test recorded', done: Boolean(restoreTest || lastRestoreRun) },
      { label: 'Second admin exists for approvals',
        done: (await securityFeatures.activeAdmins()).length >= 2 }
    ]
  });
});

router.post('/backup-readiness/restore-test-record', requireStepUp, async (req, res) => {
  const note = String((req.body && req.body.note) || '').slice(0, 500);
  const record = {
    recordedAt: new Date().toISOString(),
    recordedBy: req.user.name || '',
    note: note || 'Restore test done and verified by admin.'
  };
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES ('backup_restore_test', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(JSON.stringify(record));
  await writeAudit(req, 'backup.restore_test_recorded', {
    entity: 'backup', note: record.note
  });
  res.json({ ok: true, restoreTestRecord: record });
});

/* ---------- v8.9.23 per-patient access timeline (admin only) ---------- */
function timelineCategory(event) {
  const e = String(event || '');
  if (/viewed|opened|accessed/.test(e)) return 'Viewed';
  if (/print/.test(e)) return 'Printed';
  if (/export/.test(e)) return 'Exported';
  if (/deliver|sent|send/.test(e)) return 'Sent / delivered';
  if (/amend/.test(e)) return 'Amended';
  if (/delet/.test(e)) return 'Deleted';
  if (/validat|signed|submitted/.test(e)) return 'Validated / signed';
  if (/created|registered/.test(e)) return 'Created';
  if (/updated|edited|changed/.test(e)) return 'Updated';
  return 'Other';
}

router.get('/patient-timeline/:patientId', async (req, res) => {
  const patientId = String(req.params.patientId || '').slice(0, 128);
  const patient = await db.prepare(
    'SELECT id, full_name FROM patients WHERE id = ?').get(patientId).catch(() => null);
  const rows = await db.prepare(
    'SELECT event, at, by_name, role, entity, entity_id, visit_id, note, ip FROM audit_log ' +
    'WHERE patient_id = ? OR entity_id = ? ORDER BY at DESC, id DESC LIMIT 500'
  ).all(patientId, patientId).catch(() => []);
  await writeAudit(req, 'security.patient_timeline_viewed', {
    entity: 'patient', entityId: patientId, patientId,
    patientName: patient ? patient.full_name : '',
    note: 'Admin viewed the per-patient access timeline'
  });
  res.json({
    patientId,
    patientName: patient ? patient.full_name : null,
    entries: rows.map(r => ({
      at: r.at, event: r.event, category: timelineCategory(r.event),
      by: r.by_name, role: r.role, entity: r.entity, entityId: r.entity_id,
      visitId: r.visit_id, note: r.note, ip: r.ip
    }))
  });
});

module.exports = router;
