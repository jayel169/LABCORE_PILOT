// utils/sidebar-pages.js — v8.9.11 per-user sidebar permissions.
//
// Canonical backend catalogue of every sidebar item. This MUST mirror
// NAV_LINKS (window.lcNavLinks) in shared/labcore-nav.js — same href,
// label, section/group, icon and default roles, in the same order.
// A test (test/v8911-*.test.js) parses the frontend file and fails if
// the two lists drift apart, so edit both together.
//
// Storage semantics (staff.sidebar_permissions_json and
// custom_roles.sidebar_pages_json):
//   NULL          -> no override; role defaults decide (frontend nav
//                    role lists / custom-role permissions as before).
//   JSON array    -> the ticked sidebar page hrefs for that user/role.
//                    Only ticked pages show, and middleware/page-access
//                    blocks APIs that primarily belong to unticked
//                    pages. An empty array ticks nothing.
// Effective list for a person: per-user override if set, else their
// custom role's list if set, else null (see resolveSidebarPages).
'use strict';

const SIDEBAR_GROUPS = [
  { group: 'main', groupLabel: 'Main' },
  { group: 'lab', groupLabel: 'Laboratory' },
  { group: 'config', groupLabel: 'Configuration' },
  { group: 'admin', groupLabel: 'Administration' }
];
const GROUP_LABELS = Object.fromEntries(SIDEBAR_GROUPS.map(g => [g.group, g.groupLabel]));

// [icon, label, href, group, defaultRoles|null] — mirror of lcNavLinks.
// roles null = visible to everyone by default.
const NAV_ROWS = [
  ['dashboard', 'Dashboard', 'dashboard.html', 'main', null],
  ['account', 'My Account', 'my-account.html', 'main', null],
  ['patients', 'Register Patient', 'patient-registration.html', 'main', ['receptionist', 'admin', 'scientist', 'lab_manager', 'nurse', 'doctor']],
  ['billing', 'Billing & Receipts', 'billing.html', 'main', ['billing', 'receptionist', 'admin']],
  ['billing', 'Income & Payments', 'income-report.html', 'main', ['billing', 'receptionist', 'admin']],
  ['billing', 'Refunds & Voids', 'refunds.html', 'main', ['billing', 'receptionist', 'admin']],
  ['billing', 'End-of-Day / Shift Close', 'day-close.html', 'main', ['billing', 'receptionist', 'admin']],
  ['requests', 'Diagnostic Requests', 'requests.html', 'main', null],
  ['reports', 'Validated Results', 'diagnostic-reports.html', 'main', null],
  ['specimens', 'Sample Registration', 'lab-reception.html', 'lab', ['scientist', 'lab_manager', 'nurse', 'admin']],
  ['results', 'Results Entry', 'result-entry.html', 'lab', ['scientist', 'lab_manager', 'doctor', 'admin']],
  ['results', 'Amendment Requests', 'amendment-requests.html', 'lab', ['scientist', 'lab_manager', 'admin']],
  ['results', 'Quality Control', 'quality-control.html', 'lab', ['scientist', 'lab_manager', 'admin']],
  ['critical', 'Critical Values', 'critical-followup.html', 'lab', ['scientist', 'lab_manager', 'doctor', 'admin']],
  ['specimens', 'Stock', 'stock.html', 'lab', ['scientist', 'lab_manager', 'radiographer', 'sonographer', 'radiologist', 'admin']],
  ['requests', 'Stock Requests', 'stock-requests.html', 'lab', ['scientist', 'lab_manager', 'radiographer', 'sonographer', 'radiologist', 'admin']],
  ['reports', 'Turnaround Time', 'turnaround-monitor.html', 'lab', ['scientist', 'lab_manager', 'admin']],
  ['reports', 'Lab Workload', 'lab-workload.html', 'lab', ['scientist', 'lab_manager', 'admin']],
  ['reports', 'Referral Tracking', 'referral-tracking.html', 'lab', ['scientist', 'lab_manager', 'receptionist', 'admin']],
  ['reports', 'Analytics', 'reports.html', 'lab', ['scientist', 'lab_manager', 'receptionist', 'admin', 'billing', 'radiographer', 'sonographer', 'radiologist']],
  ['results', 'Analyser Integration', 'analyser.html', 'lab', ['scientist', 'lab_manager', 'admin']],
  ['specimens', 'Specimen Tracking', 'specimen-tracking.html', 'lab', ['scientist', 'lab_manager', 'nurse', 'admin']],
  // v8.9.8: sonographer does not see DICOM Viewer (also hard-blocked in
  // the frontend nav and /api/dicom gates, whatever is ticked here).
  ['imaging', 'DICOM Viewer', 'dicom-viewer.html', 'lab', ['radiographer', 'radiologist', 'admin']],
  ['reports', 'TAT Dashboard', 'tat-dashboard.html', 'lab', ['scientist', 'lab_manager', 'admin', 'billing', 'receptionist']],
  ['imaging', 'Radiographer', 'radiographer.html', 'lab', ['radiographer', 'admin']],
  ['imaging', 'Sonographer', 'sonographer.html', 'lab', ['sonographer', 'admin']],
  ['imaging', 'Radiologist', 'radiologist-console.html', 'lab', ['radiologist', 'admin']],
  ['prices', 'Price Management', 'price-management.html', 'config', null],
  ['testPanels', 'Test Panels', 'test-configuration.html', 'config', ['scientist', 'lab_manager', 'admin']],
  ['labels', 'Label Designer', 'label-designer.html', 'config', ['scientist', 'lab_manager', 'admin']],
  ['settings', 'Admin & Management', 'admin-management.html', 'admin', ['admin', 'billing']],
  ['reports', 'WhatsApp Messages', 'whatsapp.html', 'admin', ['admin', 'receptionist', 'billing']],
  ['mail', 'Email Messages', 'email.html', 'admin', ['admin', 'receptionist', 'billing']]
];

const SIDEBAR_PAGES = NAV_ROWS.map(([icon, label, href, group, roles]) => ({
  href,
  label,
  group,
  groupLabel: GROUP_LABELS[group],
  icon,
  roles: roles ? roles.slice() : null
}));

// v8.9.18 merge migration: old tick lists naming the merged-away pages
// map onto the merged entry so nobody loses their sidebar access.
const LEGACY_HREF_MAP = {
  'income-list.html': 'income-report.html',
  'staff-accounts.html': 'admin-management.html',
  'settings.html': 'admin-management.html',
  'audit-log.html': 'admin-management.html',
  'security-dashboard.html': 'admin-management.html',
  'admin-orders.html': 'admin-management.html',
  'go-live.html': 'admin-management.html',
  'management-reports.html': 'admin-management.html',
  'activity-reports.html': 'admin-management.html'
};
function migrateHref(href) { return LEGACY_HREF_MAP[href] || href; }

const PAGE_BY_HREF = new Map(SIDEBAR_PAGES.map(p => [p.href, p]));
const SIDEBAR_HREFS = SIDEBAR_PAGES.map(p => p.href);

/** Grouped catalogue for the tick-box editor UI. */
function catalogueForClient() {
  return SIDEBAR_GROUPS.map(({ group, groupLabel }) => ({
    group,
    groupLabel,
    pages: SIDEBAR_PAGES.filter(p => p.group === group).map(p => ({
      href: p.href,
      label: p.label,
      group: p.group,
      groupLabel: p.groupLabel,
      icon: p.icon,
      roles: p.roles ? p.roles.slice() : null
    }))
  }));
}

/**
 * Validate a ticked-pages list from the client.
 *   null/undefined -> { sidebarPages: null }  (clear override / role defaults)
 *   array          -> { sidebarPages: [...] } de-duplicated, catalogue order
 *   anything else / unknown href -> { error, message } (whole save rejected,
 *   so a tampered request can never store a page outside the catalogue)
 */
function validateSidebarPages(input) {
  if (input == null) return { sidebarPages: null };
  if (!Array.isArray(input)) {
    return {
      error: 'invalid_sidebar_pages',
      message: 'Sidebar pages must be a list of page hrefs, or null for role defaults.'
    };
  }
  const wanted = new Set();
  for (const raw of input) {
    const href = migrateHref(String(raw || '').trim());
    if (!PAGE_BY_HREF.has(href)) {
      return {
        error: 'unknown_sidebar_page',
        message: 'Unknown sidebar page "' + href.slice(0, 80) + '".'
      };
    }
    wanted.add(href);
  }
  return { sidebarPages: SIDEBAR_HREFS.filter(h => wanted.has(h)) };
}

/**
 * Parse a stored JSON value. NULL (or a missing column on an unmigrated
 * row object) -> null = role defaults. A stored array is filtered to
 * catalogue hrefs (defence in depth against hand-edited rows); corrupt
 * JSON fails closed to an empty tick list rather than "everything".
 */
function parseSidebarPages(json) {
  if (json == null) return null;
  let list = json;
  if (typeof json === 'string') {
    if (!json.trim()) return null;
    try { list = JSON.parse(json); } catch (e) { return []; }
  }
  if (list == null) return null;
  if (!Array.isArray(list)) return [];
  const wanted = new Set(list.map(h => migrateHref(String(h || '').trim())));
  return SIDEBAR_HREFS.filter(h => wanted.has(h));
}

/**
 * Effective ticked list for a person.
 * userOverride / customRolePages are already-parsed values (null|array).
 * Returns { sidebarPages: null|array, source: 'user'|'custom-role'|'role-defaults' }.
 */
function resolveSidebarPages(userOverride, customRolePages) {
  if (userOverride != null) return { sidebarPages: userOverride, source: 'user' };
  if (customRolePages != null) return { sidebarPages: customRolePages, source: 'custom-role' };
  return { sidebarPages: null, source: 'role-defaults' };
}

module.exports = {
  SIDEBAR_GROUPS, GROUP_LABELS, SIDEBAR_PAGES, SIDEBAR_HREFS, PAGE_BY_HREF,
  catalogueForClient, validateSidebarPages, parseSidebarPages, resolveSidebarPages, LEGACY_HREF_MAP, migrateHref
};
