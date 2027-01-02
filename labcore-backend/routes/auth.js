// routes/auth.js — v8 hardened authentication.
// Password + optional TOTP MFA (required for admins in production),
// per-account + per-IP throttling, HttpOnly cookie sessions, step-up
// re-authentication, session listing/revocation.
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../db');
const {
  issueToken, requireAuth, JWT_SECRET, hashToken,
  setSessionCookies, clearSessionCookies, extractToken
} = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const totp = require('../utils/totp');
const { passwordProblem, clientIp } = require('../utils/security');
const customRoles = require('../utils/custom-roles');
const securityFeatures = require('../utils/security-features');
const adminPerms = require('../utils/admin-permissions');
const professionalTitle = require('../utils/professional-title');

const router = express.Router();
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const IS_PROD = process.env.NODE_ENV === 'production';
// Dummy hash so unknown-email logins take the same bcrypt time as real
// ones (no username-enumeration timing oracle).
const DUMMY_HASH = bcrypt.hashSync('labcore-dummy-credential-for-timing', 12);

function sessionExpiry() { return new Date(Date.now() + SESSION_MS).toISOString(); }
function adminMfaRequired(staff) {
  // A custom role with admin powers (toggle Yes) is a full administrator,
  // so the same authenticator policy applies to it.
  const isAdmin = staff.role === 'admin' || staff.hasAdminPower === true;
  if (!isAdmin || staff.mfa_enabled) return false;
  if (process.env.REQUIRE_ADMIN_MFA === 'true') return true;
  if (process.env.REQUIRE_ADMIN_MFA === 'false') return false;
  return IS_PROD;
}
// Authenticator fully optional for admins (owner's choice, v8.4.1):
// REQUIRE_ADMIN_MFA=false means no forced enrolment AND no code demand
// at sign-in, even if the admin enrolled previously. The admin can
// still disable/re-enable MFA voluntarily in Account Security.
function adminAuthenticatorOptional(staff) {
  return (staff.role === 'admin' || staff.hasAdminPower === true) &&
    process.env.REQUIRE_ADMIN_MFA === 'false';
}

async function createSession(req, staff, token) {
  const tokenHash = hashToken(token);
  const now = new Date().toISOString();
  // Single active session per staff.
  await db.prepare('UPDATE sessions SET revoked = 1 WHERE staff_id = ? AND revoked = 0').run(staff.id);
  await db.prepare(
    'INSERT INTO sessions (token, staff_id, issued_at, expires_at, last_seen_at, ip, user_agent) VALUES (?,?,?,?,?,?,?)'
  ).run(tokenHash, staff.id, now, sessionExpiry(), now,
    clientIp(req), String(req.headers['user-agent'] || '').slice(0, 256));
  return tokenHash;
}

async function userDto(staff) {
  // v8.9.5 custom roles: permissions/effectiveRoles/customRoleName/
  // roleLabel ride along on login + /me so the sidebar and page gates
  // can show exactly what this person may open.
  if (!Array.isArray(staff.permissions) || staff.sidebarPages === undefined) {
    await customRoles.attachCustomRole(db, staff);
  }
  return {
    id: staff.id, name: staff.name, role: staff.role, email: staff.email,
    professionalTitle: staff.professional_title === undefined ? null : staff.professional_title,
    effectiveProfessionalTitle: professionalTitle.effectiveProfessionalTitle(staff),
    displayName: professionalTitle.displayNameForStaff(staff),
    roleLabel: staff.roleLabel || customRoles.roleLabelFor(staff.role, staff.customRoleName),
    customRoleName: staff.customRoleName || null,
    permissions: staff.permissions || [],
    effectiveRoles: staff.effectiveRoles || [],
    // v8.9.11 sidebar ticks: null = role defaults (show by role as
    // before); array = only these sidebar hrefs show / are API-allowed.
    sidebarPages: staff.sidebarPages == null ? null : staff.sidebarPages.slice(),
    sidebarPagesSource: staff.sidebarPagesSource || 'role-defaults',
    adminPowersEnabled: Boolean(staff.adminPowersEnabled),
    hasAdminPower: Boolean(staff.hasAdminPower),
    isOwner: adminPerms.isOwner(staff),
    isBuilderAdmin: staff.is_builder_admin === 1 || staff.is_builder_admin === true,
    adminPermissions: adminPerms.permissionsFor(staff),
    delegatedAdmin: adminPerms.isDelegatedAdmin(staff),
    department: staff.department, employeeId: staff.employee_id,
    status: staff.status || 'active', createdAt: staff.created_at || null,
    lastLoginAt: staff.last_login_at || null, accountType: 'staff',
    wardIds: staff.ward_ids ? JSON.parse(staff.ward_ids) : [],
    mfaEnabled: Boolean(staff.mfa_enabled),
    authenticatorOptional: adminAuthenticatorOptional(staff),
    mfaRequired: adminMfaRequired({ ...staff, mfa_enabled: 0 })
  };
}

async function finishLogin(req, res, staff, note) {
  // v8.9.23: new device/IP alert. If this account has signed in before
  // but never from this IP + browser combination, tell the admins.
  try {
    const ip = clientIp(req);
    const ua = String(req.headers['user-agent'] || '').slice(0, 256);
    const prior = await db.prepare(
      'SELECT ip, user_agent FROM sessions WHERE staff_id = ? ORDER BY issued_at DESC LIMIT 50'
    ).all(staff.id).catch(() => []);
    if (prior.length && !prior.some(r => r.ip === ip && r.user_agent === ua)) {
      await securityFeatures.alertAdmins({ user: null, ip }, {
        kind: 'new_device',
        title: 'New device/IP sign-in: ' + staff.name,
        body: staff.name + ' (' + staff.role + ') signed in from a new device or IP address (' +
          (ip || 'unknown IP') + '). If this was not them, revoke their sessions and reset their password.',
        dedupeKey: 'security:new-device:' + staff.id + ':' +
          crypto.createHash('sha256').update(ip + '|' + ua).digest('hex').slice(0, 16)
      });
    }
  } catch (e) { /* alerting never blocks sign-in */ }
  await clearFailedLogin(staff.id);
  const token = issueToken(staff);
  await createSession(req, staff, token);
  const now = new Date().toISOString();
  await db.prepare('UPDATE staff SET last_login_at=?, login_count=COALESCE(login_count,0)+1 WHERE id=?')
    .run(now, staff.id);
  await writeAudit({ user: staff, ip: clientIp(req) }, 'session.login',
    { entity: 'staff', entityId: staff.id, note: note || 'Password login' });
  setSessionCookies(req, res, token, SESSION_MS);
  // Token is also returned for API clients; the web UI must not store it
  // (cookie session). See shared/labcore-api.js.
  return res.json({ ok: true, token, expiresAt: sessionExpiry(), user: await userDto(staff) });
}

/* ---------- throttling ---------- */
async function throttleState(key) {
  const row = await db.prepare('SELECT * FROM auth_throttle WHERE throttle_key = ?').get(key).catch(() => null);
  if (!row) return { count: 0, lockedUntil: 0 };
  const windowAge = Date.now() - Date.parse(row.window_start);
  if (windowAge > 15 * 60 * 1000 && (!row.locked_until || Date.parse(row.locked_until) <= Date.now())) {
    return { count: 0, lockedUntil: 0 };
  }
  return { count: row.fail_count || 0, lockedUntil: row.locked_until ? Date.parse(row.locked_until) : 0 };
}
async function throttleFail(key, max, lockMs) {
  const now = new Date();
  const state = await throttleState(key);
  const count = state.count + 1;
  const lockedUntil = count >= max ? new Date(Date.now() + lockMs).toISOString() : null;
  await db.prepare(`
    INSERT INTO auth_throttle (throttle_key, window_start, fail_count, locked_until, updated_at)
    VALUES (?,?,?,?,?)
    ON CONFLICT(throttle_key) DO UPDATE SET
      window_start = excluded.window_start, fail_count = excluded.fail_count,
      locked_until = excluded.locked_until, updated_at = excluded.updated_at
  `).run(key, state.count === 0 ? now.toISOString() : (await db.prepare(
    'SELECT window_start FROM auth_throttle WHERE throttle_key = ?').get(key)).window_start,
    count, lockedUntil, now.toISOString()).catch(() => {});
  return lockedUntil ? Date.parse(lockedUntil) : 0;
}
async function throttleClear(key) {
  await db.prepare('DELETE FROM auth_throttle WHERE throttle_key = ?').run(key).catch(() => {});
}

async function recordFailedLogin(staff) {
  // Atomic increment (no read-modify-write race) with lock decay: once a
  // lock has expired the counter restarts instead of re-locking on 1 typo.
  const nowIso = new Date().toISOString();
  const lockIso = new Date(Date.now() + LOCKOUT_MS).toISOString();
  await db.prepare(
    'UPDATE staff SET ' +
    'failed_login_count = CASE WHEN locked_until IS NOT NULL AND locked_until <= ? THEN 1 ' +
    'ELSE COALESCE(failed_login_count, 0) + 1 END, ' +
    'locked_until = CASE WHEN (CASE WHEN locked_until IS NOT NULL AND locked_until <= ? THEN 1 ' +
    'ELSE COALESCE(failed_login_count, 0) + 1 END) >= ? THEN ? ELSE locked_until END ' +
    'WHERE id = ?'
  ).run(nowIso, nowIso, MAX_FAILED_ATTEMPTS, lockIso, staff.id).catch(() => {});
  const row = await db.prepare('SELECT locked_until FROM staff WHERE id = ?').get(staff.id).catch(() => null);
  return row && row.locked_until ? Date.parse(row.locked_until) : 0;
}
async function clearFailedLogin(staffId) {
  await db.prepare('UPDATE staff SET failed_login_count = 0, locked_until = NULL WHERE id = ?')
    .run(staffId).catch(() => {});
}

function genericFail(res) {
  return res.status(401).json({ error: 'invalid_credentials', message: 'Email or password is incorrect.' });
}
function lockedFail(res, until) {
  const mins = Math.max(1, Math.ceil((until - Date.now()) / 60000));
  return res.status(429).json({
    error: 'account_locked',
    message: 'Too many failed attempts. Try again in about ' + mins + ' minute(s).'
  });
}

/* ---------- challenge sessions (setup / MFA) ---------- */
async function issueChallenge(req, res, staff, kind) {
  // jti: two challenges in the same second must not mint identical
  // tokens (sessions.token is unique — v8.9.25 fix).
  const payload = { sub: staff.id, jti: crypto.randomUUID() };
  payload[kind] = true; // setup:true or mfa:true
  const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '10m', algorithm: 'HS256' });
  await createSession(req, staff, token);
  setSessionCookies(req, res, token, 10 * 60 * 1000);
  return token;
}

function verifyChallenge(kind) {
  return async (req, res, next) => {
    const { token } = extractToken(req);
    if (!token) return res.status(401).json({ error: 'Missing session' });
    let payload;
    try { payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }); }
    catch (e) { return res.status(401).json({ error: 'Invalid session' }); }
    if (!payload[kind] || !payload.sub) return res.status(401).json({ error: 'Invalid session' });
    const session = await db.prepare(
      'SELECT revoked, expires_at FROM sessions WHERE token=? AND staff_id=?'
    ).get(hashToken(token), payload.sub);
    const staff = await db.prepare('SELECT * FROM staff WHERE id=? AND status=? AND deleted_at IS NULL').get(payload.sub, 'active');
    if (!session || session.revoked || Date.parse(session.expires_at) <= Date.now() || !staff) {
      return res.status(401).json({ error: 'Session expired' });
    }
    req.challengeToken = token;
    req.user = staff;
    next();
  };
}

/* ---------- login ---------- */
router.post('/login', async (req, res) => {
  const { email, password, pin } = req.body || {};
  const credential = String(password || pin || '');
  if (!email || !credential || credential.length > 256) {
    return res.status(400).json({ error: 'Email and password required' });
  }
  const ip = clientIp(req);
  const ipKey = 'login-ip:' + ip;
  const ipState = await throttleState(ipKey);
  if (ipState.lockedUntil > Date.now()) return lockedFail(res, ipState.lockedUntil);

  const staff = await db.prepare(
    'SELECT * FROM staff WHERE LOWER(email) = ? AND deleted_at IS NULL')
    .get(String(email).trim().toLowerCase());
  if (!staff || staff.status !== 'active' || staff.deleted_at) {
    bcrypt.compareSync(credential, DUMMY_HASH); // equalise timing
    await throttleFail(ipKey, 30, LOCKOUT_MS);
    await writeAudit({ user: { name: 'Unknown', role: '' }, ip }, 'session.login_failed',
      { entity: 'staff', note: 'Invalid credentials (unknown/disabled account)' });
    return genericFail(res);
  }
  if (staff.locked_until && Date.parse(staff.locked_until) > Date.now()) {
    bcrypt.compareSync(credential, DUMMY_HASH);
    await writeAudit({ user: staff, ip }, 'session.login_locked',
      { entity: 'staff', entityId: staff.id, note: 'Attempt while locked' });
    return lockedFail(res, Date.parse(staff.locked_until));
  }

  const hash = staff.password_hash || staff.pin_hash || '';
  const ok = hash ? bcrypt.compareSync(credential, hash) : false;
  if (!ok) {
    const until = await recordFailedLogin(staff);
    await throttleFail(ipKey, 30, LOCKOUT_MS);
    await writeAudit({ user: staff, ip }, 'session.login_failed',
      { entity: 'staff', entityId: staff.id, note: 'Invalid credentials' });
    // v8.9.23: active admin alerts for lockout / repeated failures.
    const failCount = (staff.failed_login_count || 0) + 1;
    if (until > Date.now()) {
      await securityFeatures.alertAdmins({ user: null, ip }, {
        kind: 'account_lockout',
        title: 'Account locked: ' + staff.name,
        body: staff.name + ' (' + staff.email + ') was locked after ' + failCount +
          ' failed sign-in attempts from ' + (ip || 'unknown IP') +
          '. The lock clears automatically, or an admin can unlock it on the Security dashboard.',
        dedupeKey: 'security:lockout:' + staff.id + ':' + new Date(until).toISOString().slice(0, 16)
      });
      return lockedFail(res, until);
    }
    if (failCount >= 3) {
      await securityFeatures.alertAdmins({ user: null, ip }, {
        kind: 'repeated_failed_login',
        title: 'Repeated failed sign-ins: ' + staff.name,
        body: failCount + ' failed sign-in attempts for ' + staff.name + ' (' + staff.email +
          ') from ' + (ip || 'unknown IP') + '. The account locks at ' + MAX_FAILED_ATTEMPTS + '.',
        dedupeKey: 'security:failed-login:' + staff.id + ':' + failCount + ':' +
          new Date().toISOString().slice(0, 10)
      });
    }
    return genericFail(res);
  }

  await customRoles.attachCustomRole(db, staff);

  // First sign-in with temporary PIN: force strong-password setup.
  if (!staff.password_hash) {
    if (staff.pin_expires_at && Date.parse(staff.pin_expires_at) <= Date.now()) {
      await writeAudit({ user: staff, ip }, 'session.setup_pin_expired',
        { entity: 'staff', entityId: staff.id, note: 'Temporary setup PIN expired; admin must reset' });
      return res.status(401).json({
        error: 'setup_pin_expired',
        message: 'This temporary PIN has expired. Ask an administrator to reset it.'
      });
    }
    await clearFailedLogin(staff.id);
    const token = await issueChallenge(req, res, staff, 'setup');
    await writeAudit({ user: staff, ip }, 'session.security_setup_required',
      { entity: 'staff', entityId: staff.id, note: 'Initial one-time credential used' });
    return res.json({ ok: true, setupRequired: true, token, user: await userDto(staff) });
  }

  // MFA step-up (skipped for admins when the authenticator is optional).
  if (staff.mfa_enabled && !adminAuthenticatorOptional(staff)) {
    const token = await issueChallenge(req, res, staff, 'mfa');
    return res.json({ ok: true, mfaRequired: true, token, user: { id: staff.id, name: staff.name, role: staff.role } });
  }
  // Admin without MFA in production: force enrolment before full session.
  if (adminMfaRequired(staff)) {
    const token = await issueChallenge(req, res, staff, 'setup');
    await writeAudit({ user: staff, ip }, 'security.mfa_enrolment_required',
      { entity: 'staff', entityId: staff.id, note: 'Admin MFA required in production' });
    return res.json({
      ok: true, setupRequired: true, mfaEnrolmentRequired: true, token, user: await userDto(staff)
    });
  }
  return finishLogin(req, res, staff, 'Password login');
});

/* ---------- MFA verify (login challenge) ---------- */
async function checkMfaCode(staff, code) {
  const submitted = String(code || '').trim();
  if (/^\d{6}$/.test(submitted) && staff.mfa_secret_enc) {
    let secret;
    try { secret = totp.decryptSecret(staff.mfa_secret_enc); } catch (e) { return false; }
    const step = totp.verifyCode(secret, submitted);
    if (step != null && step > (Number(staff.mfa_last_step) || 0)) {
      await db.prepare('UPDATE staff SET mfa_last_step = ? WHERE id = ?').run(step, staff.id);
      return true;
    }
    return false;
  }
  // Recovery code: single-use, stored hashed.
  if (submitted && staff.mfa_recovery_hashes) {
    let hashes = [];
    try { hashes = JSON.parse(staff.mfa_recovery_hashes); } catch (e) { hashes = []; }
    for (let i = 0; i < hashes.length; i++) {
      if (bcrypt.compareSync(submitted.toUpperCase(), hashes[i])) {
        hashes.splice(i, 1);
        await db.prepare('UPDATE staff SET mfa_recovery_hashes = ? WHERE id = ?')
          .run(JSON.stringify(hashes), staff.id);
        return true;
      }
    }
  }
  return false;
}

router.post('/mfa/verify', verifyChallenge('mfa'), async (req, res) => {
  const ip = clientIp(req);
  const key = 'mfa:' + req.user.id;
  const state = await throttleState(key);
  if (state.lockedUntil > Date.now()) return lockedFail(res, state.lockedUntil);
  const ok = await checkMfaCode(req.user, (req.body || {}).code);
  if (!ok) {
    const until = await throttleFail(key, 5, LOCKOUT_MS);
    await writeAudit({ user: req.user, ip }, 'session.login_failed',
      { entity: 'staff', entityId: req.user.id, note: 'Invalid MFA code' });
    if (until > Date.now()) return lockedFail(res, until);
    return res.status(401).json({ error: 'invalid_mfa_code', message: 'That code is incorrect.' });
  }
  await throttleClear(key);
  const staff = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.user.id);
  return finishLogin(req, res, staff, 'Password + MFA login');
});

// v8.9.23 (ATIPO feedback): setting/changing your own password must NOT
// log you straight into the app. Every session for the account is
// revoked server-side, the auth cookies are cleared, and the user is
// sent back to the login page to sign in fresh with the new password.
async function signOutAfterPasswordSet(req, res, staff, message) {
  await db.prepare('UPDATE sessions SET revoked=1 WHERE staff_id=?').run(staff.id);
  await writeAudit({ user: staff, ip: clientIp(req) }, 'session.signed_out_after_password_set',
    { entity: 'staff', entityId: staff.id, note: 'All sessions revoked after password set; fresh sign-in required' });
  clearSessionCookies(req, res);
  return res.json({ ok: true, passwordSet: true, signInRequired: true, message });
}

/* ---------- security setup (password enrolment) ---------- */
router.post(['/security-setup', '/security/setup'], verifyChallenge('setup'), async (req, res) => {
  const { password } = req.body || {};
  const staff = req.user;
  // Admin MFA enrolment path: password already set, only MFA missing.
  if (staff.password_hash && adminMfaRequired(staff) && !password) {
    return res.json({ ok: true, mfaEnrolmentRequired: true, user: await userDto(staff) });
  }
  const problem = passwordProblem(password, staff);
  if (problem) return res.status(400).json({ error: 'weak_password', message: problem });
  if (await securityFeatures.passwordReused(staff, password,
      async (pw, hash) => bcrypt.compareSync(pw, hash))) {
    return res.status(400).json({ error: 'password_reused',
      message: 'That password was used recently. Choose a password you have not used before.' });
  }
  const newHash = bcrypt.hashSync(password, 12);
  try {
    await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
    // Temporary PIN is destroyed once the password is enrolled.
    await db.prepare('UPDATE staff SET password_hash=?, password_changed_at=?, pin_hash=?, pin_expires_at=NULL WHERE id=?')
      .run(newHash, new Date().toISOString(),
        bcrypt.hashSync(require('crypto').randomBytes(24).toString('hex'), 10), staff.id);
    await db.exec('COMMIT');
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    console.error('[auth] security enrollment failed:', error.message);
    return res.status(500).json({ error: 'security_setup_failed' });
  }
  await writeAudit({ user: staff, ip: clientIp(req) }, 'account.security_enrolled',
    { entity: 'staff', entityId: staff.id, note: 'Strong password enrolled' });
  await securityFeatures.recordPasswordHistory(staff.id, newHash);
  await securityFeatures.alertAdmins({ user: staff, ip: clientIp(req) }, {
    kind: 'password_set', includeActor: true,
    title: 'Password set: ' + staff.name,
    body: staff.name + ' (' + staff.role + ') set their password and was taken back to the login page to sign in fresh.',
    dedupeKey: 'security:password-set:' + staff.id + ':' + new Date().toISOString().slice(0, 16)
  });
  // v8.9.23: do not log them straight in. If admin MFA enrolment is
  // still required, the fresh sign-in will demand it then.
  return signOutAfterPasswordSet(req, res, staff,
    'Password set. Sign in with your new password.');
});

// Cancel an unfinished security setup: revoke the challenge session
// server-side and clear cookies, so "cancel and sign out" really signs
// out (previously only the browser copy was cleared).
router.post('/security-setup/cancel', verifyChallenge('setup'), async (req, res) => {
  await db.prepare('UPDATE sessions SET revoked=1 WHERE staff_id=?').run(req.user.id);
  await writeAudit({ user: req.user, ip: clientIp(req) }, 'session.security_setup_cancelled',
    { entity: 'staff', entityId: req.user.id, note: 'Security setup cancelled; challenge session revoked' });
  clearSessionCookies(req, res);
  return res.json({ ok: true, signInRequired: true });
});

/* ---------- MFA enrolment / management ---------- */
// Allowed with a full session OR a setup challenge (forced admin enrolment).
async function requireAuthOrSetup(req, res, next) {
  const { token } = extractToken(req);
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      if (payload.setup) return verifyChallenge('setup')(req, res, next);
    } catch (e) { /* fall through */ }
  }
  return requireAuth(req, res, next);
}

// v8.9.52: enrolment start must never silently disable MFA. The new
// secret is PENDING (settings, 15-minute expiry) until confirm proves
// possession; the active secret/enabled flag are untouched. A full
// session must re-prove the current password (or a step-up within
// 10 minutes) — a stolen/unattended session alone cannot replace or
// disable the authenticator. The forced setup-challenge path (the
// user just proved password/PIN at sign-in, MFA not yet enabled)
// still works without a second password prompt.
function isSetupChallenge(req) {
  const { token } = extractToken(req);
  try {
    return Boolean(token &&
      jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }).setup);
  } catch (e) { return false; }
}
async function setPendingMfaSecret(staffId, secretEnc) {
  const value = JSON.stringify({
    secretEnc, expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString()
  });
  await db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('mfa_pending:' + staffId, value);
}
async function getPendingMfaSecret(staffId) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?')
    .get('mfa_pending:' + staffId).catch(() => null);
  if (!row || !row.value) return null;
  try {
    const pending = JSON.parse(row.value);
    if (!pending.secretEnc || Date.parse(pending.expiresAt) <= Date.now()) return null;
    return pending.secretEnc;
  } catch (e) { return null; }
}
async function clearPendingMfaSecret(staffId) {
  await db.prepare('DELETE FROM settings WHERE key = ?')
    .run('mfa_pending:' + staffId).catch(() => {});
}

router.post('/mfa/enroll/start', requireAuthOrSetup, async (req, res) => {
  const staff = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.user.id);
  if (!staff) return res.status(401).json({ error: 'Account inactive' });
  const challenge = isSetupChallenge(req);
  if (challenge && staff.mfa_enabled) {
    return res.status(403).json({
      error: 'mfa_already_enabled',
      message: 'The authenticator is already enabled on this account. ' +
        'Sign in with your password and authenticator code; to replace it, ' +
        'use Account Security after signing in.'
    });
  }
  if (!challenge) {
    const stepUpAt = req.sessionStepUpAt ? Date.parse(req.sessionStepUpAt) : 0;
    const steppedUp = stepUpAt && Date.now() - stepUpAt <= 10 * 60 * 1000;
    const password = String((req.body || {}).password ||
      (req.body || {}).currentPassword || '');
    if (!steppedUp) {
      if (!password) {
        return res.status(401).json({
          error: 'mfa_password_required',
          message: 'Enter your current password to set up or replace the authenticator.'
        });
      }
      const key = 'mfa-enroll:' + staff.id;
      const state = await throttleState(key);
      if (state.lockedUntil > Date.now()) return lockedFail(res, state.lockedUntil);
      if (!staff.password_hash || !bcrypt.compareSync(password, staff.password_hash)) {
        await throttleFail(key, 5, LOCKOUT_MS);
        await writeAudit(req, 'security.mfa_enroll_start_failed',
          { entity: 'staff', entityId: staff.id,
            note: 'Wrong current password while starting authenticator enrolment; existing MFA unchanged' });
        return res.status(401).json({
          error: 'invalid_credentials', message: 'Current password is incorrect.'
        });
      }
      await throttleClear(key);
    }
  }
  const secret = totp.generateSecret();
  await setPendingMfaSecret(staff.id, totp.encryptSecret(secret));
  await writeAudit({ user: staff, ip: clientIp(req) }, 'security.mfa_enroll_started',
    { entity: 'staff', entityId: staff.id,
      note: staff.mfa_enabled
        ? 'Authenticator replacement started with password confirmation; existing MFA stays on until the new code is confirmed'
        : 'Authenticator enrolment started; MFA stays off until the code is confirmed' });
  const label = encodeURIComponent('LabCore:' + (staff.email || staff.name));
  res.json({
    ok: true,
    secret,
    mfaEnabled: Boolean(staff.mfa_enabled),
    otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=LabCore&digits=6&period=30`
  });
});

router.post('/mfa/enroll/confirm', requireAuthOrSetup, async (req, res) => {
  const staff = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.user.id);
  // Pending secret first; legacy in-flight enrolment (pre-v8.9.52,
  // secret already in mfa_secret_enc with MFA off) still confirms.
  const pendingEnc = await getPendingMfaSecret(staff.id);
  const secretEnc = pendingEnc ||
    (!staff.mfa_enabled ? staff.mfa_secret_enc : null);
  if (!secretEnc) return res.status(400).json({ error: 'mfa_enrolment_not_started' });
  let secret;
  try { secret = totp.decryptSecret(secretEnc); }
  catch (e) { return res.status(500).json({ error: 'mfa_secret_unreadable', message: 'MFA secret cannot be decrypted (JWT_SECRET changed?). Restart enrolment.' }); }
  const step = totp.verifyCode(secret, String((req.body || {}).code || ''));
  if (step == null) return res.status(401).json({ error: 'invalid_mfa_code', message: 'That code is incorrect.' });
  const recoveryCodes = Array.from({ length: 8 }, () =>
    crypto.randomBytes(5).toString('hex').toUpperCase().replace(/(.{5})/, '$1-'));
  await db.prepare(
    'UPDATE staff SET mfa_secret_enc = ?, mfa_enabled = 1, mfa_last_step = ?, mfa_recovery_hashes = ? WHERE id = ?'
  ).run(secretEnc, step, JSON.stringify(recoveryCodes.map(c => bcrypt.hashSync(c, 10))), staff.id);
  await clearPendingMfaSecret(staff.id);
  await writeAudit({ user: staff, ip: clientIp(req) }, 'security.mfa_enabled',
    { entity: 'staff', entityId: staff.id, note: 'TOTP MFA enabled' });
  const fresh = await db.prepare('SELECT * FROM staff WHERE id = ?').get(staff.id);
  // If this was a forced-enrolment challenge, complete the login now.
  const { token } = extractToken(req);
  let challenge = false;
  try { challenge = Boolean(jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }).setup); } catch (e) {}
  if (challenge) {
    // Complete login but still show the one-time recovery codes.
    const token = issueToken(fresh);
    await createSession(req, fresh, token);
    setSessionCookies(req, res, token, SESSION_MS);
    await writeAudit({ user: fresh, ip: clientIp(req) }, 'session.login',
      { entity: 'staff', entityId: fresh.id, note: 'Login after MFA enrolment' });
    return res.json({ ok: true, mfaEnabled: true, recoveryCodes, token, user: await userDto(fresh) });
  }
  return res.json({ ok: true, mfaEnabled: true, recoveryCodes });
});

router.post('/mfa/disable', requireAuth, async (req, res) => {
  const { password } = req.body || {};
  if (adminMfaRequired({ ...req.user, mfa_enabled: 0 })) {
    return res.status(403).json({
      error: 'mfa_required_for_admin',
      message: 'The authenticator is required for administrators on this server. ' +
        'Set REQUIRE_ADMIN_MFA=false in the server environment to make it optional.'
    });
  }
  // Password step-up only (v8.4.1): an admin who lost the authenticator
  // app must still be able to turn it off while signed in.
  const key = 'mfa-disable:' + req.user.id;
  const state = await throttleState(key);
  if (state.lockedUntil > Date.now()) return lockedFail(res, state.lockedUntil);
  if (!req.user.password_hash ||
      !bcrypt.compareSync(String(password || ''), req.user.password_hash)) {
    await throttleFail(key, 5, LOCKOUT_MS);
    await writeAudit(req, 'security.mfa_disable_failed',
      { entity: 'staff', entityId: req.user.id, note: 'Wrong password while disabling authenticator' });
    return res.status(401).json({ error: 'invalid_credentials', message: 'Current password is incorrect.' });
  }
  await throttleClear(key);
  await db.prepare(
    'UPDATE staff SET mfa_enabled = 0, mfa_secret_enc = NULL, mfa_recovery_hashes = NULL, mfa_last_step = NULL WHERE id = ?'
  ).run(req.user.id);
  await clearPendingMfaSecret(req.user.id);
  await writeAudit(req, 'security.mfa_disabled',
    { entity: 'staff', entityId: req.user.id, note: 'Authenticator (TOTP MFA) disabled with password confirmation' });
  res.json({ ok: true, mfaEnabled: false });
});

/* ---------- session management ---------- */
router.get('/me', requireAuth, async (req, res) => { res.json(await userDto(req.user)); });

router.get('/sessions', requireAuth, async (req, res) => {
  const rows = await db.prepare(
    'SELECT token, issued_at, expires_at, last_seen_at, ip, user_agent, revoked FROM sessions WHERE staff_id = ? ORDER BY issued_at DESC LIMIT 20'
  ).all(req.user.id);
  res.json(rows.map(r => ({
    id: r.token.slice(0, 12),
    current: r.token === req.tokenHash,
    issuedAt: r.issued_at, expiresAt: r.expires_at, lastSeenAt: r.last_seen_at,
    ip: r.ip, userAgent: r.user_agent, revoked: Boolean(r.revoked)
  })));
});

router.post('/sessions/revoke-others', requireAuth, async (req, res) => {
  await db.prepare('UPDATE sessions SET revoked=1 WHERE staff_id=? AND token!=?')
    .run(req.user.id, req.tokenHash);
  await writeAudit(req, 'session.others_revoked', { entity: 'staff', entityId: req.user.id, note: 'Other sessions revoked' });
  res.json({ ok: true });
});

router.post('/step-up', requireAuth, async (req, res) => {
  const { password, code } = req.body || {};
  const ip = clientIp(req);
  const key = 'stepup:' + req.user.id;
  const state = await throttleState(key);
  if (state.lockedUntil > Date.now()) return lockedFail(res, state.lockedUntil);
  const passwordOk = password && bcrypt.compareSync(String(password), req.user.password_hash || '');
  const codeOk = code ? await checkMfaCode(req.user, code) : false;
  if (!passwordOk && !codeOk) {
    await throttleFail(key, 5, LOCKOUT_MS);
    await writeAudit({ user: req.user, ip }, 'security.step_up_failed',
      { entity: 'staff', entityId: req.user.id, note: 'Step-up re-authentication failed' });
    return res.status(401).json({ error: 'invalid_credentials', message: 'Password or code is incorrect.' });
  }
  await throttleClear(key);
  await db.prepare('UPDATE sessions SET step_up_at = ? WHERE token = ?')
    .run(new Date().toISOString(), req.tokenHash);
  await writeAudit(req, 'security.step_up', { entity: 'staff', entityId: req.user.id, note: 'Step-up re-authentication' });
  res.json({ ok: true, stepUpValidMinutes: 10 });
});

router.post('/logout', requireAuth, async (req, res) => {
  await db.prepare('UPDATE sessions SET revoked=1 WHERE token=?').run(req.tokenHash);
  await writeAudit(req, 'session.logout', { entity: 'staff', entityId: req.user.id, note: 'Logout' });
  clearSessionCookies(req, res);
  res.json({ ok: true });
});


// v8.9.18: change own login email. Confirms with the FULL current
// password (not a 4-digit PIN), uniqueness server-side, audit-logged,
// other sessions revoked. My Account previously read a legacy
// localStorage staff registry (purged in v8.5), so every server
// account looked like a "built-in role" with no features.
// v8.9.44: change own display name (Jacob: people can change their
// names themselves). Only the signed-in user's name changes — never
// role/department/employee ID/email/permissions/owner/builder/title.
// Historical validated/signed snapshots and audit attribution stay
// exactly as they were; future work uses the new name.
router.post('/change-name', requireAuth, async (req, res) => {
  const { name, currentPassword } = req.body || {};
  const newName = String(name || '').trim().replace(/\s+/g, ' ');
  if (newName.length < 2 || newName.length > 80 || /[\u0000-\u001f<>]/.test(newName)) {
    return res.status(400).json({ error: 'invalid_name',
      message: 'Enter your full name (2–80 characters). Nothing was changed.' });
  }
  const key = 'changename:' + req.user.id;
  const state = await throttleState(key);
  if (state.lockedUntil > Date.now()) return lockedFail(res, state.lockedUntil);
  if (!bcrypt.compareSync(String(currentPassword || ''), req.user.password_hash || '')) {
    await throttleFail(key, 5, LOCKOUT_MS);
    await writeAudit(req, 'account.name_change_failed',
      { entity: 'staff', entityId: req.user.id, note: 'Wrong current password' });
    return res.status(401).json({ error: 'invalid_credentials',
      message: 'Current password is incorrect. Nothing was changed.' });
  }
  await throttleClear(key);
  const before = req.user.name || '';
  if (newName === before) {
    return res.status(400).json({ error: 'name_unchanged',
      message: 'That is already your current name. Nothing was changed.' });
  }
  await db.prepare('UPDATE staff SET name = ? WHERE id = ?').run(newName, req.user.id);
  await writeAudit(req, 'account.name_changed', {
    entity: 'staff', entityId: req.user.id,
    before: { name: before }, after: { name: newName },
    note: 'User changed own name from ' + before + ' to ' + newName +
      '; historical records keep the name they were signed with'
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'privilege_change', includeActor: true,
    title: 'Name changed: ' + before + ' → ' + newName,
    body: before + ' (' + req.user.role + ') changed their own name to ' + newName +
      '. Future work uses the new name; old signed records keep the old name.',
    dedupeKey: 'security:name-changed:' + req.user.id + ':' + new Date().toISOString().slice(0, 16)
  });
  const fresh = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.user.id);
  res.json({ ok: true, user: await userDto(fresh),
    message: 'Name changed to ' + newName + '. Future work will use your new name; old signed records keep the old name.' });
});

router.post('/change-email', requireAuth, async (req, res) => {
  const newEmail = String((req.body || {}).newEmail || '').trim().toLowerCase();
  const currentPassword = String((req.body || {}).currentPassword || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
    return res.status(400).json({ error: 'invalid_email', message: 'That does not look like a valid email.' });
  }
  if (newEmail === String(req.user.email || '').toLowerCase()) {
    return res.status(400).json({ error: 'same_email', message: 'This is already your current email.' });
  }
  const key = 'changeemail:' + req.user.id;
  const state = await throttleState(key);
  if (state.lockedUntil > Date.now()) return lockedFail(res, state.lockedUntil);
  const passwordOk = currentPassword &&
    bcrypt.compareSync(currentPassword, req.user.password_hash || '');
  const pinOk = currentPassword && req.user.pin_hash &&
    bcrypt.compareSync(currentPassword, req.user.pin_hash || '');
  if (!passwordOk && !pinOk) {
    await throttleFail(key, 5, LOCKOUT_MS);
    await writeAudit(req, 'account.email_change_failed',
      { entity: 'staff', entityId: req.user.id, note: 'Wrong current password' });
    return res.status(401).json({ error: 'invalid_credentials', message: 'Current password is incorrect.' });
  }
  await throttleClear(key);
  const clash = await db.prepare(
    'SELECT id, name FROM staff WHERE lower(email) = ? AND id != ? AND deleted_at IS NULL'
  ).get(newEmail, req.user.id);
  if (clash) {
    return res.status(409).json({ error: 'email_taken',
      message: 'That email is already used by another staff account.' });
  }
  const before = req.user.email || '';
  await db.prepare('UPDATE staff SET email = ? WHERE id = ?').run(newEmail, req.user.id);
  await db.prepare('UPDATE sessions SET revoked=1 WHERE staff_id=? AND token!=?')
    .run(req.user.id, req.tokenHash);
  await writeAudit(req, 'account.email_changed', {
    entity: 'staff', entityId: req.user.id,
    before: { email: before }, after: { email: newEmail },
    note: 'User changed own login email; other sessions revoked'
  });
  const fresh = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.user.id);
  res.json({ ok: true, user: await userDto(fresh) });
});

router.post('/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const key = 'changepw:' + req.user.id;
  const state = await throttleState(key);
  if (state.lockedUntil > Date.now()) return lockedFail(res, state.lockedUntil);
  if (!bcrypt.compareSync(String(currentPassword || ''), req.user.password_hash || '')) {
    await throttleFail(key, 5, LOCKOUT_MS);
    await writeAudit(req, 'account.password_change_failed',
      { entity: 'staff', entityId: req.user.id, note: 'Wrong current password' });
    return res.status(401).json({ error: 'invalid_credentials', message: 'Current password is incorrect.' });
  }
  await throttleClear(key);
  const problem = passwordProblem(newPassword, req.user);
  if (problem) return res.status(400).json({ error: 'weak_password', message: problem });
  if (bcrypt.compareSync(String(newPassword), req.user.password_hash || '')) {
    return res.status(400).json({ error: 'weak_password', message: 'New password must differ from the current one.' });
  }
  if (await securityFeatures.passwordReused(req.user, String(newPassword),
      async (pw, hash) => bcrypt.compareSync(pw, hash))) {
    return res.status(400).json({ error: 'password_reused',
      message: 'That password was used recently. Choose a password you have not used before.' });
  }
  const newHash = bcrypt.hashSync(newPassword, 12);
  await db.prepare('UPDATE staff SET password_hash=?, password_changed_at=? WHERE id=?')
    .run(newHash, new Date().toISOString(), req.user.id);
  await securityFeatures.recordPasswordHistory(req.user.id, newHash);
  await securityFeatures.alertAdmins(req, {
    kind: 'password_changed', includeActor: true,
    title: 'Password changed: ' + req.user.name,
    body: req.user.name + ' (' + req.user.role + ') changed their password. All sessions were signed out; they must sign in fresh.',
    dedupeKey: 'security:password-changed:' + req.user.id + ':' + new Date().toISOString().slice(0, 16)
  });
  await writeAudit(req, 'account.password_changed',
    { entity: 'staff', entityId: req.user.id, note: 'Password changed; all sessions revoked, fresh sign-in required' });
  // v8.9.23: current session ends too — back to the login page.
  return signOutAfterPasswordSet(req, res, req.user,
    'Password changed. Sign in with your new password.');
});

module.exports = router;
