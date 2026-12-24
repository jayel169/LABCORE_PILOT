// routes/security.js — admin security dashboard API (v8).
'use strict';
const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit, verifyAuditChain } = require('../utils/audit');
const sec = require('../utils/security');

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
  add('admin-mfa', 'Admin authenticator (MFA)',
    !mfaOptional && (prod || process.env.REQUIRE_ADMIN_MFA === 'true'),
    mfaOptional
      ? 'Optional (REQUIRE_ADMIN_MFA=false) — admins sign in with password only. ' +
        'Set REQUIRE_ADMIN_MFA=true to require an authenticator app again.'
      : (prod ? 'Required for admins in production'
              : 'Set REQUIRE_ADMIN_MFA=true to enforce outside production.'), 'warning');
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
    admins: admins.map(a => ({
      id: a.id, name: a.name, email: a.email,
      mfaEnabled: Boolean(a.mfa_enabled), lastLoginAt: a.last_login_at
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

module.exports = router;
