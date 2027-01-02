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
  { prefix: '/analytics/logistics', key: 'income' },
  // v8.9.52: admin-only surfaces that were not mapped, so a delegated
  // admin with no ticks could use them through their admin role gate.
  // Panel catalogue writes are Settings work (like /config writes);
  // carrying a price additionally needs the price tick.
  { prefix: '/panels', methods: WRITE, key: 'settings', priceBody: true },
  // Imaging procedure catalogue: creating/saving an exam is catalogue
  // (Settings) or price work; deleting one is admin/Settings only.
  { pattern: /^\/imaging\/procedures(\/|$)/, methods: ['DELETE'], key: 'settings' },
  { pattern: /^\/imaging\/procedures(\/|$)/, methods: WRITE,
    keys: ['settings', 'price_management'] },
  { prefix: '/referring-doctors', methods: WRITE, key: 'commission' },
  { pattern: /^\/stock-requests\/summary$/, key: 'settings' },
  { prefix: '/stock-requests', methods: ['PATCH'], key: 'settings' },
  { pattern: /^\/stock\/import$/, methods: WRITE, key: 'settings' },
  { prefix: '/stock', methods: ['DELETE'], key: 'settings' },
  { pattern: /^\/pharmacy\/dispenses\/[^/]+\/return$/, methods: WRITE, key: 'refunds' },
  { pattern: /^\/pharmacy\/batches\/[^/]+\/writeoff$/, methods: WRITE, key: 'settings' },
  { pattern: /^\/qc\/controls\/[^/]+\/deactivate$/, methods: WRITE, key: 'settings' },
  { pattern: /^\/labpower\/config$/, methods: WRITE, key: 'settings' },
  { pattern: /^\/labpower\/analysers\/[^/]+$/, methods: ['DELETE'], key: 'settings' },
  { prefix: '/turnaround/targets', methods: WRITE, key: 'settings' },
  { pattern: /^\/dicom\/demo$/, methods: WRITE, key: 'settings' },
  { prefix: '/encounters/admin', key: 'deletion_approvals' },
  { pattern: /^\/ids\/preview$/, methods: WRITE, key: 'settings' },
  { pattern: /^\/activity\/(overview|results)$/, key: 'admin_reports' },
  // Viewing ANOTHER person's shift analytics (money) needs Income;
  // own analytics stays available to every delegated admin.
  { pattern: /^\/analytics\/person$/, key: 'income', otherPerson: true },
  // Broadcasting a notification (or notifying someone else) is admin
  // work; creating a notification for yourself stays shared.
  { pattern: /^\/notifications$/, methods: ['POST'], key: 'overview', broadcast: true }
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
    // Method not covered by this rule: keep looking — a later rule
    // for the same path may cover it (returning next() here let
    // e.g. POST /imaging/procedures slip past its DELETE rule).
    if (rule.methods && !rule.methods.includes(req.method)) continue;
    if (rule.exempt) return next();
    if (rule.otherPerson) {
      const staffId = req.query && req.query.staffId;
      if (!staffId || String(staffId) === String(user.id)) return next();
    }
    if (rule.broadcast) {
      const staffName = req.body && req.body.staffName;
      if (staffName && staffName === user.name) return next();
    }
    const keys = rule.keys || [rule.key];
    if (keys.some(k => adminPerms.hasAdminPermission(user, k))) {
      // A panel save carrying a price is also a price change.
      if (rule.priceBody && req.body && req.body.price != null &&
          req.body.price !== '' &&
          !adminPerms.hasAdminPermission(user, 'price_management')) {
        return res.status(403).json({
          error: 'admin_permission_required',
          permission: 'price_management',
          message: 'An Owner Admin has not given you access to this Admin & Management section. ' +
            'Ask an Owner Admin to tick it for you in Staff & Roles.'
        });
      }
      return next();
    }
    return res.status(403).json({
      error: 'admin_permission_required',
      permission: keys[0],
      message: 'An Owner Admin has not given you access to this Admin & Management section. ' +
        'Ask an Owner Admin to tick it for you in Staff & Roles.'
    });
  }
  return next();
}

module.exports = { delegatedAdminGate, RULES };
