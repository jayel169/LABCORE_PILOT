// utils/security-features.js — v8.9.23 security completion.
//
// 1. Active admin security alerts: in-app notifications to every active
//    admin (lockout, repeated failed login, new device/IP, password
//    change/reset, privilege change, large export, backup failure).
//    Email/WhatsApp copies are queued ONLY through the existing
//    channels and ONLY when an admin has marked that channel live —
//    never simulated.
// 2. Sensitive-action approvals (v8.9.25 owner rule): the OWNER admin
//    is the highest authority and NEVER needs another admin's approval
//    for staff/role/permission/price/backup/export actions — step-up
//    password confirmation (enforced by the routes) + audit + alert,
//    then the action proceeds immediately, even when other admins
//    exist. Delegated admins still need a second admin/owner to
//    approve (approval-then-retry) and can never approve their own
//    request or exceed their ticked sections. With a sole admin (or no
//    eligible approver) the action proceeds after step-up with audit +
//    alert — nobody is deadlocked waiting for an approver who cannot
//    exist. Clinical four-eyes result validation and the refund/
//    deletion second-person rules are separate policies, untouched.
// 3. Password reuse prevention: recent password hashes are kept and a
//    new password matching any of them is rejected.
'use strict';

const crypto = require('crypto');
const db = require('../db');
const { writeAudit } = require('./audit');
const notify = require('./notify');
const adminPerms = require('./admin-permissions');

const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_HISTORY_KEEP = 5;
const DEFAULT_LARGE_EXPORT_ROWS = 500;

async function activeAdmins() {
  try {
    return await db.prepare(
      "SELECT id, name, email, phone, role, is_owner, admin_permissions_json FROM staff WHERE role = 'admin' AND status = 'active'"
    ).all();
  } catch (e) { return []; }
}

/* ---------------- admin security alerts ---------------- */

// Queue email/WhatsApp copies to admins, only when the channel is
// marked live. Best-effort; returns what actually happened so callers
// and tests can see nothing was simulated.
async function externalAlertCopies(admins, title, body, dedupeKey) {
  const out = { email: 'not_live', whatsapp: 'not_live' };
  try {
    const email = require('./email');
    const settings = await email.getSettings();
    if (settings && settings.live === true && settings.enabled !== false) {
      out.email = 'queued';
      for (const admin of admins) {
        if (!admin.email) continue;
        await email.enqueueTemplate({
          template: 'security_alert', email: admin.email, requireOptIn: false,
          vars: { alertTitle: title, alertBody: body },
          dedupeKey: 'security-alert-email:' + dedupeKey + ':' + admin.id,
          source: 'security_alert'
        }).catch(() => {});
      }
    }
  } catch (e) { out.email = 'error'; }
  try {
    const whatsapp = require('./whatsapp');
    const settings = await whatsapp.getSettings();
    if (settings && settings.live === true && settings.enabled !== false) {
      out.whatsapp = 'queued';
      for (const admin of admins) {
        if (!admin.phone) continue;
        await whatsapp.enqueueTemplate({
          template: 'security_alert', phone: admin.phone, requireOptIn: false,
          vars: { alertTitle: title, alertBody: body },
          dedupeKey: 'security-alert-whatsapp:' + dedupeKey + ':' + admin.id,
          source: 'security_alert'
        }).catch(() => {});
      }
    }
  } catch (e) { out.whatsapp = 'error'; }
  return out;
}

/**
 * alertAdmins(req, { kind, title, body, dedupeKey, includeActor })
 * In-app notification to every active admin except the actor (unless
 * includeActor). Never throws.
 */
async function alertAdmins(req, alert) {
  try {
    const a = alert || {};
    const admins = await activeAdmins();
    if (!admins.length) return { sent: 0, external: { email: 'no_admins', whatsapp: 'no_admins' } };
    const dedupeKey = a.dedupeKey ||
      ('security:' + (a.kind || 'alert') + ':' + crypto.randomUUID().slice(0, 12));
    const result = await notify.notifyStaff(req, admins, {
      kind: 'security_alert',
      type: 'warning',
      title: String(a.title || 'Security alert').slice(0, 200),
      body: String(a.body || '').slice(0, 1000),
      icon: '🛡️',
      link: '/security-dashboard.html',
      dedupeKey,
      includeActor: a.includeActor === true,
      auditEvent: 'security.alert_sent',
      entity: 'security',
      entityId: dedupeKey,
      meta: { event: 'security_alert', alertKind: a.kind || 'alert' }
    });
    const recipients = a.includeActor === true ? admins
      : admins.filter(admin => !req || !req.user || admin.id !== req.user.id);
    const external = await externalAlertCopies(
      recipients, String(a.title || 'Security alert'), String(a.body || ''), dedupeKey);
    return { sent: result.sent, external };
  } catch (e) {
    console.warn('[security-alert] failed:', e.message);
    return { sent: 0, external: { email: 'error', whatsapp: 'error' } };
  }
}

/* ---------------- sensitive-action approvals ---------------- */

// v8.9.29 (B3): an approval is bound to the EXACT action it was
// granted for — kind + target + payload — via a SHA-256 hash. The
// payload is the caller's opts.payload/target when given, else the
// request method/path/params/body. Only the hash is stored (bodies
// may carry PINs/passwords); volatile auth fields are excluded so
// the approved retry of the same action still matches.
const HASH_EXCLUDED_KEYS = new Set([
  'approvalId', 'stepUpPassword', 'stepupPassword', 'currentPassword'
]);
function stableStringify(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).filter(k => !HASH_EXCLUDED_KEYS.has(k)).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}
function approvalPayloadHash(req, opts) {
  const o = opts || {};
  const payload = o.payload !== undefined ? o.payload
    : { body: (req && req.body) || {}, query: (req && req.query) || {} };
  const target = o.target !== undefined ? String(o.target)
    : String((req && req.method) || '') + ' ' +
      String((req && (req.originalUrl || req.path)) || '').split('?')[0] +
      ' ' + stableStringify((req && req.params) || {});
  return crypto.createHash('sha256')
    .update(String(o.kind || '') + '\n' + target + '\n' + stableStringify(payload))
    .digest('hex');
}

async function createApproval(req, kind, title, detail, payloadHash) {
  const now = new Date();
  const id = 'APR-' + crypto.randomUUID().slice(0, 12);
  await db.prepare(`
    INSERT INTO sensitive_approvals
      (id, kind, title, detail, requested_by, requested_by_name, status, created_at, expires_at, payload_hash)
    VALUES (?,?,?,?,?,?, 'pending', ?, ?, ?)
  `).run(id, kind, String(title).slice(0, 300), String(detail || '').slice(0, 1000),
    req.user.id, req.user.name || '', now.toISOString(),
    new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(), payloadHash || null);
  await writeAudit(req, 'security.approval_requested', {
    entity: 'sensitive_approval', entityId: id,
    note: 'Approval requested: ' + title
  });
  await alertAdmins(req, {
    kind: 'approval_requested',
    title: 'Approval needed: ' + title,
    body: (req.user.name || 'A user') + ' requested approval for: ' + title +
      '. Open the Security dashboard to approve or reject. It expires in 24 hours.',
    dedupeKey: 'security:approval-requested:' + id
  });
  return id;
}

/** True when the actor is an Owner Admin (up to two), verified fresh from the
 *  database (a stale/forged token claim is never enough). */
async function isOwnerActor(req) {
  if (!req || !req.user || !req.user.id) return false;
  try {
    const row = await db.prepare(
      'SELECT role, status, is_owner, deleted_at FROM staff WHERE id = ?').get(req.user.id);
    return Boolean(row && row.role === 'admin' && row.status === 'active' &&
      !row.deleted_at && (row.is_owner === 1 || row.is_owner === true));
  } catch (e) {
    // Pre-migration database without is_owner: fall back to the
    // server-loaded user record (never to client-supplied data).
    return adminPerms.isOwner(req.user);
  }
}

/**
 * Gate a sensitive action. Returns true when the action may proceed.
 * When it returns false it has already sent a 202 response explaining
 * that a second admin must approve, and the actor should repeat the
 * action afterwards (the shared API layer re-attaches the approval id).
 *
 * Owner rule (v8.9.25): an Owner Admin never waits for another
 * admin's approval. Routes still enforce step-up password
 * confirmation; the override is audited and other admins are alerted.
 * Any stale pending approval the owner created before this rule (or
 * under the old gate) is closed out so it cannot linger.
 *
 * Sole-admin / no-eligible-approver rule: when nobody else can
 * approve, the action proceeds (routes still enforce step-up) and
 * the override is audited + alerted — no deadlock.
 */
async function requireSensitiveApproval(req, res, opts) {
  const kind = opts.kind;
  const title = opts.title;
  const admins = await activeAdmins();
  const approvalId = String(
    (req.headers && req.headers['x-approval-id']) ||
    (req.body && req.body.approvalId) ||
    (req.query && req.query.approvalId) || '').trim();

  if (await isOwnerActor(req)) {
    // Close out any pending/approved request of the owner's for this
    // exact action (e.g. created before v8.9.25): the owner repeating
    // the action completes it, no second admin involved.
    await db.prepare(
      "UPDATE sensitive_approvals SET status = 'executed', executed_at = ? " +
      "WHERE requested_by = ? AND kind = ? AND title = ? AND status IN ('pending', 'approved')"
    ).run(new Date().toISOString(), req.user.id, kind,
      String(title).slice(0, 300)).catch(() => {});
    if (approvalId) {
      await db.prepare(
        "UPDATE sensitive_approvals SET status = 'executed', executed_at = ? " +
        "WHERE id = ? AND requested_by = ? AND status IN ('pending', 'approved')"
      ).run(new Date().toISOString(), approvalId, req.user.id).catch(() => {});
    }
    await writeAudit(req, 'security.owner_override', {
      entity: 'sensitive_action', entityId: kind,
      note: 'Owner admin proceeded without second-admin approval ' +
        '(owner is highest authority; step-up enforced by route): ' + title
    });
    await alertAdmins(req, {
      kind: 'owner_override',
      title: 'Owner admin action: ' + title,
      body: (req.user.name || 'An Owner Admin') + ' did: ' + title +
        '. As an Owner Admin no second-admin approval is required; ' +
        'password re-entry, audit and this alert still apply.',
      dedupeKey: 'security:owner-override:' + kind + ':' + req.user.id + ':' +
        new Date().toISOString().slice(0, 13)
    });
    return true;
  }

  const payloadHash = approvalPayloadHash(req, opts);
  if (approvalId) {
    const row = await db.prepare(
      'SELECT * FROM sensitive_approvals WHERE id = ?').get(approvalId).catch(() => null);
    // v8.9.29 (B3): kind + requester are not enough — the approved
    // payload hash must match this exact action, and consumption is
    // compare-and-swap so one approval can never execute twice
    // (concurrent retries included). Legacy approvals without a hash
    // no longer authorise anything; a fresh request is created below.
    if (row && row.kind === kind && row.requested_by === req.user.id &&
        row.status === 'approved' && Date.parse(row.expires_at) > Date.now() &&
        row.payload_hash && row.payload_hash === payloadHash) {
      const consumed = await db.prepare(
        "UPDATE sensitive_approvals SET status = 'executed', executed_at = ? " +
        "WHERE id = ? AND status = 'approved' AND payload_hash = ?"
      ).run(new Date().toISOString(), approvalId, payloadHash);
      if (consumed.changes === 1) {
        await writeAudit(req, 'security.approval_executed', {
          entity: 'sensitive_approval', entityId: approvalId,
          note: 'Approved action executed: ' + title +
            ' (approved by ' + (row.approved_by_name || 'another admin') + ')'
        });
        return true;
      }
    }
    // Stale/invalid/mismatched approval id: fall through to a fresh
    // request below rather than failing obscurely.
  }

  // Eligible approvers: another active admin who is an owner or holds
  // the approvals tick. If none exists the request could never be
  // approved, so proceeding (with audit + alert) beats deadlock.
  const eligibleApprovers = admins.filter(a =>
    String(a.id) !== String(req.user.id) &&
    (adminPerms.isOwner(a) ||
      adminPerms.parseAdminPermissions(a.admin_permissions_json).includes('approvals')));
  if (admins.length < 2 || eligibleApprovers.length === 0) {
    await writeAudit(req, 'security.sole_admin_override', {
      entity: 'sensitive_action', entityId: kind,
      note: 'No eligible approver override: ' + title
    });
    await alertAdmins(req, {
      kind: 'sole_admin_override',
      title: 'Sensitive action done without second-admin approval',
      body: (req.user.name || 'The admin') + ' did: ' + title +
        '. No other active admin with approval access exists, so no ' +
        'second-admin approval was possible.',
      dedupeKey: 'security:sole-admin:' + kind + ':' + req.user.id + ':' +
        new Date().toISOString().slice(0, 13)
    });
    return true;
  }

  // Reuse an existing pending request for the same actor+kind+title so
  // repeated clicks do not spam approvals.
  const existing = await db.prepare(
    "SELECT id FROM sensitive_approvals WHERE kind = ? AND requested_by = ? AND title = ? " +
    "AND payload_hash = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 1"
  ).get(kind, req.user.id, String(title).slice(0, 300), payloadHash,
    new Date().toISOString()).catch(() => null);
  const id = existing ? existing.id
    : await createApproval(req, kind, title, opts.detail, payloadHash);
  res.status(202).json({
    ok: false,
    approvalRequired: true,
    approvalId: id,
    error: 'approval_required',
    message: 'This needs an Owner Admin or another admin with approval access to approve it first. ' +
      'The request has been sent — after they approve it on the ' +
      'Security dashboard, do this action again and it will go through.'
  });
  return false;
}

/* ---------------- large-export threshold ---------------- */

async function largeExportThreshold() {
  try {
    const row = await db.prepare(
      "SELECT value FROM settings WHERE key = 'facility'").get();
    if (row) {
      const settings = JSON.parse(row.value) || {};
      const n = Number(settings.largeExportThresholdRows);
      if (Number.isFinite(n) && n >= 10 && n <= 100000) return Math.floor(n);
    }
  } catch (e) { /* default below */ }
  return DEFAULT_LARGE_EXPORT_ROWS;
}

/**
 * Check an export of `rows` rows. Small exports always pass. Large
 * exports are audited + alerted and go through the approval gate.
 * Returns true when the export may proceed; false after sending 202.
 */
async function requireLargeExportApproval(req, res, rows, title) {
  const threshold = await largeExportThreshold();
  if (!(rows > threshold)) return true;
  await writeAudit(req, 'export.large', {
    entity: 'export', entityId: String(title || 'export').slice(0, 200),
    note: 'Large export: ' + rows + ' rows (threshold ' + threshold + ') — ' + (title || '')
  });
  await alertAdmins(req, {
    kind: 'large_export',
    title: 'Large export: ' + (title || 'export'),
    body: (req.user.name || 'A user') + ' is exporting ' + rows + ' rows (' +
      (title || 'export') + '), above the ' + threshold + '-row threshold.',
    dedupeKey: 'security:large-export:' + req.user.id + ':' +
      crypto.createHash('sha256').update(String(title) + rows).digest('hex').slice(0, 12) +
      ':' + new Date().toISOString().slice(0, 13)
  });
  return requireSensitiveApproval(req, res, {
    kind: 'large_export',
    title: 'Large export (' + rows + ' rows): ' + (title || 'export'),
    detail: rows + ' rows, threshold ' + threshold
  });
}

/* ---------------- password reuse history ---------------- */

async function recordPasswordHistory(staffId, passwordHash) {
  try {
    await db.prepare(
      'INSERT INTO password_history (id, staff_id, password_hash, created_at) VALUES (?,?,?,?)'
    ).run('PWH-' + crypto.randomUUID().slice(0, 12), staffId, passwordHash,
      new Date().toISOString());
    const rows = await db.prepare(
      'SELECT id FROM password_history WHERE staff_id = ? ORDER BY created_at DESC, id DESC'
    ).all(staffId);
    for (const row of rows.slice(PASSWORD_HISTORY_KEEP)) {
      await db.prepare('DELETE FROM password_history WHERE id = ?').run(row.id);
    }
  } catch (e) { console.warn('[password-history] record failed:', e.message); }
}

/** True when `password` matches the current or a recent password hash. */
async function passwordReused(staff, password, compare) {
  try {
    const hashes = [];
    if (staff && staff.password_hash) hashes.push(staff.password_hash);
    const rows = await db.prepare(
      'SELECT password_hash FROM password_history WHERE staff_id = ? ORDER BY created_at DESC LIMIT ?'
    ).all(staff.id, PASSWORD_HISTORY_KEEP).catch(() => []);
    for (const row of rows) hashes.push(row.password_hash);
    for (const hash of hashes) {
      if (hash && await compare(password, hash)) return true;
    }
  } catch (e) { /* never block on history lookup failure */ }
  return false;
}

/** Header stamp for server-generated exports: facility, user, date/time, filters. */
async function exportStampLines(req, title, filters) {
  let facility = '';
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
    if (row) facility = (JSON.parse(row.value) || {}).facilityName || '';
  } catch (e) {}
  const clean = v => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').slice(0, 300);
  return [
    '# ' + clean(title || 'Export'),
    '# Facility: ' + clean(facility || 'Diagnostic centre'),
    '# Exported by: ' + clean(req.user && req.user.name) + ' (' + clean(req.user && req.user.role) + ')',
    '# Exported at: ' + new Date().toISOString(),
    '# Filters: ' + clean(filters || 'none')
  ];
}

module.exports = {
  activeAdmins, alertAdmins, createApproval, requireSensitiveApproval, isOwnerActor,
  approvalPayloadHash,
  largeExportThreshold, requireLargeExportApproval,
  recordPasswordHistory, passwordReused, exportStampLines,
  DEFAULT_LARGE_EXPORT_ROWS, PASSWORD_HISTORY_KEEP
};
