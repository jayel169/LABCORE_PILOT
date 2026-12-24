// One-time administrator recovery (v8.4.1).
//
// For a locked-out admin on a host with no shell (Render free tier).
// The operator sets three environment variables and restarts:
//   ADMIN_RECOVERY_EMAIL=<admin email>
//   ADMIN_RECOVERY_PIN=<temporary PIN, 8+ digits>
//   ADMIN_RECOVERY_CONFIRM=RESET
// On startup, if all three are present and valid and an ACTIVE admin
// with that email exists, that admin is reset to temporary-PIN login:
// password cleared (forced setup on next sign-in), authenticator/MFA
// secret + recovery codes cleared, sessions revoked, lockout cleared.
// The reset is audit-logged (never the PIN value).
//
// SECURITY: while these variables remain set, every restart re-applies
// the reset. Remove all three variables immediately after signing in
// and setting the new password. The security dashboard shows a
// critical warning while any of them is present.
'use strict';
const bcrypt = require('bcryptjs');
const db = require('../db');
const { writeAudit } = require('./audit');

const RECOVERY_VARS = ['ADMIN_RECOVERY_EMAIL', 'ADMIN_RECOVERY_PIN', 'ADMIN_RECOVERY_CONFIRM'];

function recoveryVarsPresent(env) {
  env = env || process.env;
  return RECOVERY_VARS.filter(k => String(env[k] || '').trim() !== '');
}

async function recoverAdminFromEnv() {
  const present = recoveryVarsPresent();
  if (!present.length) return { applied: false, reason: 'not_configured' };

  const email = String(process.env.ADMIN_RECOVERY_EMAIL || '').trim().toLowerCase();
  const pin = String(process.env.ADMIN_RECOVERY_PIN || '').trim();
  const confirm = String(process.env.ADMIN_RECOVERY_CONFIRM || '').trim();

  const problems = [];
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) problems.push('ADMIN_RECOVERY_EMAIL must be a valid email address');
  if (!/^\d{8,}$/.test(pin)) problems.push('ADMIN_RECOVERY_PIN must be at least 8 digits');
  if (confirm !== 'RESET') problems.push('ADMIN_RECOVERY_CONFIRM must be exactly RESET');
  if (problems.length) {
    console.warn('[admin-recovery] Recovery variables are incomplete/invalid (' +
      problems.join('; ') + '). No account was changed.');
    return { applied: false, reason: 'invalid_config' };
  }

  const staff = await db.prepare(
    "SELECT * FROM staff WHERE LOWER(email) = ? AND role = 'admin' AND status = 'active'"
  ).get(email);
  if (!staff) {
    console.warn('[admin-recovery] No active admin account matches ADMIN_RECOVERY_EMAIL. No account was changed.');
    return { applied: false, reason: 'no_matching_admin' };
  }

  // Already in the recovered state (restart before the admin signed
  // in): do not revoke sessions or write duplicate audit rows again.
  if (!staff.password_hash && !staff.mfa_enabled && staff.pin_hash &&
      bcrypt.compareSync(pin, staff.pin_hash)) {
    console.warn('[admin-recovery] WARNING: recovery variables are still set and the admin ' +
      'is waiting to sign in with the temporary PIN. Remove ADMIN_RECOVERY_* immediately after sign-in.');
    return { applied: false, reason: 'already_recovered' };
  }

  await db.prepare(
    'UPDATE staff SET pin_hash = ?, pin_expires_at = ?, password_hash = NULL, ' +
    'password_changed_at = NULL, mfa_enabled = 0, mfa_secret_enc = NULL, ' +
    'mfa_recovery_hashes = NULL, mfa_last_step = NULL, ' +
    'failed_login_count = 0, locked_until = NULL WHERE id = ?'
  ).run(bcrypt.hashSync(pin, 12),
    new Date(Date.now() + 72 * 3600 * 1000).toISOString(), staff.id);
  await db.prepare('UPDATE sessions SET revoked = 1 WHERE staff_id = ?').run(staff.id);
  await db.prepare('DELETE FROM auth_throttle WHERE throttle_key = ?')
    .run('mfa:' + staff.id).catch(() => {});

  await writeAudit({ user: staff, ip: null }, 'security.admin_recovery_reset', {
    entity: 'staff', entityId: staff.id,
    note: 'Admin login reset via one-time recovery variables: temporary PIN issued, ' +
      'password and authenticator cleared, sessions revoked, account unlocked. ' +
      'Recovery variables must now be removed from the server environment.'
  });
  console.warn('[admin-recovery] WARNING: admin login for ' + email + ' was reset via ' +
    'recovery variables. Sign in with the temporary PIN, set a new password, then ' +
    'REMOVE ADMIN_RECOVERY_EMAIL, ADMIN_RECOVERY_PIN and ADMIN_RECOVERY_CONFIRM ' +
    'from the server environment immediately — while they remain set, every restart ' +
    're-applies this reset.');
  return { applied: true, staffId: staff.id };
}

module.exports = { recoverAdminFromEnv, recoveryVarsPresent, RECOVERY_VARS };
