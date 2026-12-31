// utils/admin-permissions.js — v8.9.23 owner / delegated-admin hierarchy.
//
// Jacob (the first/owner admin) has access to ALL of Admin &
// Management. Other admins he creates are delegated admins: they only
// get the Admin & Management sections/actions ticked for them here.
// The owner is identified by staff.is_owner (earliest-created active
// admin is backfilled as owner when none exists — never a hardcoded
// email). Delegated ticks live in staff.admin_permissions_json; a
// missing/empty list means NO Admin & Management sections (restricted
// by default, never silently full access).
'use strict';

const ADMIN_PERMISSIONS = [
  ['overview', 'Overview'],
  ['admin_reports', 'Admin Reports'],
  ['management_reports', 'Management Reports'],
  ['income', 'Income & Payments'],
  ['commission', 'Doctor commission'],
  ['refunds', 'Refunds'],
  ['staff_roles', 'Staff & Roles'],
  ['settings', 'Settings'],
  ['security', 'Security dashboard'],
  ['readiness', 'Readiness / Go-live'],
  ['backup', 'Backup'],
  ['audit_log', 'Audit Log'],
  ['price_management', 'Price management'],
  ['approvals', 'Sensitive-action approvals'],
  ['deletion_approvals', 'Order corrections & lab amendments'],
  ['exports', 'Exports']
];
const KEYS = ADMIN_PERMISSIONS.map(([key]) => key);
const KEY_SET = new Set(KEYS);
// Sensible limited preset offered in the UI.
const LIMITED_PRESET = ['overview', 'income', 'exports'];

function parseAdminPermissions(value) {
  if (Array.isArray(value)) return value.filter(k => KEY_SET.has(k));
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter(k => KEY_SET.has(k));
    } catch (e) { /* fall through */ }
  }
  return [];
}

/** Validate a requested tick list. Returns { permissions } or { error, message }. */
function validateAdminPermissions(value) {
  if (value === 'all') return { permissions: KEYS.slice(), all: true };
  if (value == null) return { permissions: [], all: false };
  if (!Array.isArray(value)) {
    return { error: 'invalid_admin_permissions',
      message: 'Admin permissions must be a list of ticked sections.' };
  }
  const unknown = value.filter(k => !KEY_SET.has(k));
  if (unknown.length) {
    return { error: 'invalid_admin_permissions',
      message: 'Unknown admin permission: ' + unknown.join(', ') };
  }
  return { permissions: [...new Set(value)], all: value.length === KEYS.length };
}

function isOwner(user) {
  return Boolean(user && (user.is_owner === 1 || user.is_owner === true || user.isOwner === true));
}

/** True when this user is an admin (main or custom admin-power) who is
 *  NOT the owner, so delegated limits apply. */
function isDelegatedAdmin(user) {
  if (!user || isOwner(user)) return false;
  return user.role === 'admin' || user.hasAdminPower === true;
}

function permissionsFor(user) {
  if (isOwner(user)) return KEYS.slice();
  return parseAdminPermissions(user && user.admin_permissions_json);
}

function hasAdminPermission(user, key) {
  if (isOwner(user)) return true;
  if (!isDelegatedAdmin(user)) return false;
  return permissionsFor(user).includes(key);
}

module.exports = {
  ADMIN_PERMISSIONS, KEYS, LIMITED_PRESET,
  parseAdminPermissions, validateAdminPermissions,
  isOwner, isDelegatedAdmin, permissionsFor, hasAdminPermission
};
