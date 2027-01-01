// utils/builder-admin.js — v8.9.44 Builder / primary technical owner.
//
// Jacob is both an Owner Admin (centre control, shared with Pastor
// Ben as second owner) and the sole Builder: go-live/Readiness,
// WhatsApp setup, email setup and Telegram setup are his alone
// because he/Muse are building those parts. The flag is durable
// (staff.is_builder_admin), migrated to the existing sole owner,
// never hardcoded to a name/email, and cannot be granted or removed
// through Staff Accounts in this version. Promoting a co-owner does
// not grant it; stepping down as owner does not remove it.
'use strict';

const db = require('../db');
const { writeAudit } = require('./audit');

function isBuilder(user) {
  return Boolean(user && (user.is_builder_admin === 1 ||
    user.is_builder_admin === true || user.isBuilderAdmin === true));
}

/** Fresh-from-DB builder check (flag changes apply immediately). */
async function actorIsBuilder(req) {
  if (!req || !req.user || !req.user.id) return false;
  const row = await db.prepare(
    'SELECT role, status, is_builder_admin, deleted_at FROM staff WHERE id = ?')
    .get(req.user.id).catch(() => null);
  return Boolean(row && row.role === 'admin' && row.status === 'active' &&
    !row.deleted_at && isBuilder(row));
}

const BUILDER_MESSAGE =
  'This setup area is builder-only. The Builder (primary technical owner) ' +
  'manages go-live/Readiness, WhatsApp, email, Telegram and backup/monitoring setup. ' +
  'Owner Admin centre access is unchanged.';

/** Express middleware: builder only, plain 403, audited attempt. */
function requireBuilder(area) {
  return async (req, res, next) => {
    if (await actorIsBuilder(req)) return next();
    try {
      await writeAudit(req, 'security.builder_only_access_denied', {
        entity: 'builder-setup', entityId: area || 'builder',
        note: 'Builder-only access denied: ' + (area || 'builder setup') +
          ' (' + req.method + ' ' + (req.originalUrl || req.path || '') + ')'
      });
    } catch (e) {}
    return res.status(403).json({
      error: 'builder_only', message: BUILDER_MESSAGE
    });
  };
}

module.exports = { isBuilder, actorIsBuilder, requireBuilder, BUILDER_MESSAGE };
