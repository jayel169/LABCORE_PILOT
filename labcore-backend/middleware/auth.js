// middleware/auth.js
// JWT login sessions that can be revoked (sessions table) + role check.
// Session rows store sha256(token), never the raw bearer token, so a leaked
// database does not leak live sessions.
//
// v8 hardening:
//  - Browser sessions use an HttpOnly, SameSite=Strict cookie (Secure in
//    production / behind HTTPS). The token is no longer stored in
//    localStorage, so XSS cannot exfiltrate it. Bearer tokens remain
//    supported for API clients/tests.
//  - Cookie-authenticated state-changing requests require a CSRF token
//    (double-submit, HMAC-bound to the session). Bearer requests are not
//    ambient credentials and are exempt.
//  - Idle timeout (default 30 min) + absolute expiry; session IP/UA recorded.
//  - No hard-coded JWT secret: production fails closed; development without
//    JWT_SECRET uses an ephemeral per-boot secret (sessions die on restart)
//    instead of a public known secret.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../db');
const customRoles = require('../utils/custom-roles');

const IS_PROD = process.env.NODE_ENV === 'production';
if (IS_PROD && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) {
  throw new Error('Production requires a JWT_SECRET of at least 32 characters.');
}
let JWT_SECRET = process.env.JWT_SECRET || '';
if (!JWT_SECRET || JWT_SECRET.length < 16) {
  JWT_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('[auth] JWT_SECRET not set/short — using an ephemeral per-boot secret. ' +
    'Sessions will not survive restart and MFA secrets cannot be decrypted after restart. ' +
    'Set JWT_SECRET (>=32 chars) in the environment.');
}

const SESSION_COOKIE = 'labcore_session';
const CSRF_COOKIE = 'labcore_csrf';
const IDLE_MS = Math.max(5, Number(process.env.SESSION_IDLE_MINUTES || 30)) * 60 * 1000;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
}

function issueToken(staff) {
  const payload = {
    sub: staff.id,
    role: staff.role,
    name: staff.name,
    jti: crypto.randomUUID()
  };
  return jwt.sign(payload, JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '12h',
    algorithm: 'HS256'
  });
}

function parseCookies(req) {
  const out = {};
  const header = (req.headers && req.headers.cookie) || '';
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function cookieSecure(req) {
  if (IS_PROD) return true;
  if (process.env.COOKIE_SECURE === 'true') return true;
  return Boolean(req && (req.secure || req.headers['x-forwarded-proto'] === 'https'));
}

function csrfTokenFor(token) {
  return crypto.createHmac('sha256', JWT_SECRET).update('csrf:' + hashToken(token)).digest('base64url');
}

/** Set session + CSRF cookies on a response. */
function setSessionCookies(req, res, token, maxAgeMs) {
  const secure = cookieSecure(req);
  const base = `Path=/; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? '; Secure' : ''}`;
  res.append('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; ${base}`);
  res.append('Set-Cookie', `${CSRF_COOKIE}=${csrfTokenFor(token)}; ${base}`);
}
function clearSessionCookies(req, res) {
  const secure = cookieSecure(req);
  const base = `Path=/; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
  res.append('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; ${base}`);
  res.append('Set-Cookie', `${CSRF_COOKIE}=; ${base}`);
}

function extractToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    const candidate = header.slice(7).trim();
    // Only a real JWT counts as bearer auth; placeholder values from
    // older cached pages fall through to the session cookie.
    if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(candidate)) {
      return { token: candidate, via: 'bearer' };
    }
  }
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE]) return { token: cookies[SESSION_COOKIE], via: 'cookie' };
  return { token: null, via: null };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Verifies the session, loads the staff, attaches to req.user. */
async function requireAuth(req, res, next) {
  const { token, via } = extractToken(req);
  if (!token) return res.status(401).json({ error: 'Missing token' });

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch (e) {
    return res.status(401).json({ error: 'Invalid token' });
  }
  if (payload.setup || payload.mfa) return res.status(401).json({ error: 'security_setup_required' });

  const tokenHash = hashToken(token);
  const session = await db.prepare(
    'SELECT revoked, expires_at, last_seen_at, issued_at, step_up_at FROM sessions WHERE token = ?'
  ).get(tokenHash);
  if (!session || session.revoked || Date.parse(session.expires_at) <= Date.now()) {
    return res.status(401).json({ error: 'Session revoked' });
  }
  // Idle timeout: last activity (or issue time for legacy rows).
  const lastSeen = Date.parse(session.last_seen_at || session.issued_at || '') || 0;
  if (lastSeen && Date.now() - lastSeen > IDLE_MS) {
    await db.prepare('UPDATE sessions SET revoked = 1 WHERE token = ?').run(tokenHash).catch(() => {});
    return res.status(401).json({ error: 'session_idle_timeout', message: 'Signed out after inactivity. Please sign in again.' });
  }
  // CSRF: cookie auth is ambient, so state-changing requests must prove
  // they came from our own pages.
  if (via === 'cookie' && !SAFE_METHODS.has(req.method)) {
    const sent = req.headers['x-csrf-token'] || '';
    const expected = csrfTokenFor(token);
    const a = Buffer.from(String(sent));
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).json({ error: 'csrf_failed', message: 'Security token missing or invalid. Reload the page and try again.' });
    }
  }

  const staff = await db.prepare('SELECT * FROM staff WHERE id = ?').get(payload.sub);
  if (!staff || staff.status !== 'active' || staff.deleted_at) {
    return res.status(401).json({ error: 'Account inactive' });
  }
  if (staff.locked_until && Date.parse(staff.locked_until) > Date.now()) {
    return res.status(403).json({
      error: 'account_locked',
      message: 'Account temporarily locked after failed sign-in attempts. Try again later or ask an administrator.'
    });
  }
  if (!staff.password_hash) {
    return res.status(403).json({
      error: 'security_setup_required',
      message: 'Sign-in now requires a strong password setup.'
    });
  }
  // Touch last_seen (throttled to once a minute).
  if (!lastSeen || Date.now() - lastSeen > 60000) {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token = ?')
      .run(new Date().toISOString(), tokenHash).catch(() => {});
  }

  // v8.9.5 custom roles: load ticked permissions + effective base roles
  // fresh from the DB on every request, so editing a role (or removing a
  // permission) applies immediately, not at next login.
  await customRoles.attachCustomRole(db, staff);
  // v8.9.44: either Owner Admin always has full access, whatever tick lists say.
  if (staff.is_owner === 1 || staff.is_owner === true) staff.sidebarPages = null;

  req.user = staff;
  req.token = token;
  req.tokenHash = tokenHash;
  req.authVia = via;
  req.sessionStepUpAt = session.step_up_at || null;
  next();
}

/** Role gate. Usage: requireRole('admin') or requireRole('admin','scientist').
 *  v8.9.5 custom roles: a 'custom:<slug>' user passes when one of their
 *  effective base roles (from ticked permissions) is in the gate list.
 *  Admin-only gates pass a custom role ONLY when the facility toggle
 *  "Custom roles can get admin powers" is Yes AND the role holds an
 *  admin-power permission (that is the only way 'admin' enters
 *  effectiveRoles — see utils/custom-roles.js). DELETE requests cannot
 *  be used by a non-admin custom role to remove records (a few workflow
 *  un-do endpoints are exempt: releasing an order lock, removing own
 *  DICOM measurement, removing a billing override). */
const CUSTOM_DELETE_EXEMPT = [/\/lock\/?$/, /\/measurements\//, /\/override\/?$/];
function requireRole(...roles) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    if (!roles.length || roles.includes(req.user.role)) return next();
    if (customRoles.isCustomRole(req.user.role) ||
        (Array.isArray(req.user.effectiveRoles) && req.user.effectiveRoles.length)) {
      const eff = Array.isArray(req.user.effectiveRoles) ? req.user.effectiveRoles : [];
      const isAdminEffective = eff.includes('admin');
      if (roles.every(r => r === 'admin') && !isAdminEffective) {
        return res.status(403).json({
          error: 'Forbidden',
          message: 'This is administrator-only.'
        });
      }
      if (customRoles.isCustomRole(req.user.role) && !isAdminEffective && req.method === 'DELETE' &&
          !CUSTOM_DELETE_EXEMPT.some(re => re.test(req.path || ''))) {
        return res.status(403).json({
          error: 'custom_role_cannot_delete',
          message: 'Custom roles cannot delete records. Ask an administrator.'
        });
      }
      if (roles.some(r => eff.includes(r))) return next();
    }
    return res.status(403).json({ error: 'Forbidden' });
  };
}

/** Step-up gate for destructive/sensitive actions: the user must have
 *  re-entered their password (or MFA code) within the last 10 minutes
 *  via POST /api/auth/step-up. */
function requireStepUp(req, res, next) {
  const at = req.sessionStepUpAt ? Date.parse(req.sessionStepUpAt) : 0;
  if (!at || Date.now() - at > 10 * 60 * 1000) {
    return res.status(403).json({
      error: 'step_up_required',
      message: 'Please re-enter your password to confirm this sensitive action.'
    });
  }
  next();
}

module.exports = {
  issueToken, requireAuth, requireRole, requireStepUp,
  JWT_SECRET, hashToken,
  setSessionCookies, clearSessionCookies, csrfTokenFor, extractToken, parseCookies,
  SESSION_COOKIE, CSRF_COOKIE
};
