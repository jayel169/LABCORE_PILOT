// middleware/delegated-admin.js — v8.9.23 owner/delegated-admin gate.
//
// Either Owner Admin passes everything. A delegated admin (main admin who
// is not an owner, or a custom role with admin powers) may only use
// the Admin & Management APIs ticked for them; everything else in
// Admin & Management answers 403 admin_permission_required. Non-admin
// roles are untouched here (their own role gates still apply), and
// ordinary clinical/operational APIs are not mapped, so a delegated
// admin can still do normal work.
'use strict';

const adminPerms = require('../utils/admin-permissions');

const WRITE = ['POST', 'PUT', 'PATCH', 'DELETE'];
// First match wins. `key` = required delegated tick.
const RULES = [
  { prefix: '/security/approvals', key: 'approvals' },
  { prefix: '/security/patient-timeline', key: 'security' },
  { prefix: '/security', key: 'security' },
  { prefix: '/audit', key: 'audit_log' },
  { prefix: '/backup', key: 'backup' },
  { prefix: '/golive/backup', key: 'backup' },
  // v8.9.29 (C2): day-close is Income & Payments work, not exempt —
  // a delegated admin with no ticks could close the day / take
  // payments. Payment, receipt and day-close writes need 'income'.
  { prefix: '/golive/day-close', key: 'income' },
  { prefix: '/billing', methods: WRITE, key: 'income' },
  { prefix: '/receipts', methods: WRITE, key: 'income' },
  { prefix: '/golive', key: 'readiness' },
  { pattern: /^\/admin-reports\/export/, key: 'exports' },
  { prefix: '/admin-reports', key: 'admin_reports' },
  { prefix: '/management', key: 'management_reports' },
  { pattern: /^\/commission\/export/, key: 'exports' },
  { prefix: '/commission', key: 'commission' },
  { pattern: /^\/income\/export/, key: 'exports' },
  { prefix: '/income', key: 'income' },
  { prefix: '/refunds', key: 'refunds' },
  { prefix: '/staff', key: 'staff_roles' },
  { prefix: '/custom-roles', key: 'staff_roles' },
  { prefix: '/deletion-requests', key: 'deletion_approvals' },
  { prefix: '/lab-amendment-requests', key: 'deletion_approvals' },
  { prefix: '/settings', methods: WRITE, key: 'settings' },
  { pattern: /^\/(email|whatsapp)\/settings/, methods: WRITE, key: 'settings' },
  { prefix: '/prices', methods: WRITE, key: 'price_management' },
  { prefix: '/config', methods: WRITE, key: 'settings' },
  { prefix: '/export-check', key: 'exports' },
  { prefix: '/activity/money', key: 'income' },
  { prefix: '/analytics/logistics', key: 'income' }
];

function delegatedAdminGate(req, res, next) {
  const user = req.user;
  if (!user || !adminPerms.isDelegatedAdmin(user)) return next();
  const path = req.path || '';
  for (const rule of RULES) {
    const matches = rule.prefix
      ? (path === rule.prefix || path.startsWith(rule.prefix + '/'))
      : rule.pattern.test(path);
    if (!matches) continue;
    if (rule.methods && !rule.methods.includes(req.method)) return next();
    if (rule.exempt) return next();
    if (adminPerms.hasAdminPermission(user, rule.key)) return next();
    return res.status(403).json({
      error: 'admin_permission_required',
      permission: rule.key,
      message: 'An Owner Admin has not given you access to this Admin & Management section. ' +
        'Ask an Owner Admin to tick it for you in Staff & Roles.'
    });
  }
  return next();
}

module.exports = { delegatedAdminGate, RULES };
