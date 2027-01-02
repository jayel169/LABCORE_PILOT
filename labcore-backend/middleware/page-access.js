// middleware/page-access.js — v8.9.11 per-user sidebar permission
// enforcement on the server.
//
// When a user has an effective ticked-pages list (per-user override, or
// their custom role's list — see utils/sidebar-pages.js), APIs that
// PRIMARILY belong to unticked sidebar pages answer 403
// page_access_restricted, even if the person's role would normally pass
// the route gate. Hiding the sidebar link alone is not enforcement.
//
// Semantics:
//   sidebarPages == null  -> role defaults; this middleware is a no-op
//                            (existing behaviour/tests unchanged).
//   sidebarPages == [...] -> a mapped API is allowed when ANY of its
//                            pages is ticked (shared APIs serve several
//                            pages: e.g. /billing serves Billing &
//                            Receipts and Income & Payments), blocked
//                            when none of them is.
// Shared plumbing is deliberately NOT mapped, so ticking a workflow
// page keeps working: auth/my-account, notifications, facility
// settings/branding/messaging-status reads, price/panel/config reads
// (quotable/needed by registration & billing), payment-STATUS checks
// (status only, no amounts), ID allocation, patient/encounter search
// reads used across pages, and the admin recovery endpoints that edit
// these very permissions (route gates still require admin there).
// Writes to shared config (prices, panels, settings) ARE mapped to
// their configuration pages.
//
// Mounted in server.js at /api AFTER the default-deny requireAuth, so
// req.user (with sidebarPages attached by requireAuth) is present.
// Public routes have no req.user and pass through untouched. This is
// an additional gate only — it never grants anything a role gate or
// money-policy would block (e.g. ticking dicom-viewer.html does not
// give a sonographer the DICOM viewer; commission stays admin-only).
'use strict';

const db = require('../db');
const customRoles = require('../utils/custom-roles');

// First matching rule wins. `pages` = any-of ticked pages that allow it.
// `methods` omitted = all methods.
const RULES = [
  // Money / income (Income Report page owns income + commission APIs;
  // commission itself stays admin-only via its own gates/money-policy).
  { prefix: '/income', pages: ['income-report.html'] },
  { prefix: '/commission', pages: ['income-report.html'] },
  { pattern: /^\/refunds\/summary$/, methods: ['GET'], pages: ['refunds.html', 'income-report.html'] },
  { prefix: '/refunds', pages: ['refunds.html'] },
  { prefix: '/management', pages: ['management-reports.html'] },
  // v8.9.12 admin retrieval (Admin Reports page; Management Reports
  // tick also opens it). The route itself stays admin-only whatever
  // is ticked.
  { prefix: '/admin-reports', pages: ['activity-reports.html', 'management-reports.html'] },
  { prefix: '/analytics/logistics', pages: ['reports.html', 'income-report.html'] },
  { prefix: '/analytics/person', pages: ['reports.html'] },
  { prefix: '/activity/money', pages: ['billing.html', 'income-list.html', 'income-report.html'] },
  // Payment status (paid/partial/unpaid, no amounts) stays available to
  // clinical workflow even when every billing page is unticked.
  { pattern: /^\/billing\/visits(\/[^/]+)?\/payment-status$/, exempt: true },
  { prefix: '/billing', pages: ['billing.html', 'income-list.html'] },
  { prefix: '/receipts', pages: ['billing.html', 'income-list.html'] },
  { prefix: '/golive/day-close', pages: ['day-close.html'] },
  { prefix: '/golive/backup', pages: ['settings.html', 'go-live.html'] },
  { prefix: '/golive', pages: ['go-live.html'] },
  { prefix: '/referring-doctors', pages: ['patient-registration.html', 'income-report.html', 'referral-tracking.html'] },

  // Patients & encounters: search/read is shared across pages; creating
  // or deleting a patient belongs to Register Patient.
  {
    prefix: '/patients', methods: ['POST', 'DELETE'],
    pages: ['patient-registration.html']
  },
  {
    prefix: '/patients',
    pages: ['patient-registration.html', 'requests.html', 'diagnostic-reports.html',
      'billing.html', 'income-list.html', 'lab-reception.html', 'result-entry.html',
      'radiographer.html', 'sonographer.html', 'radiologist-console.html',
      'referral-tracking.html', 'whatsapp.html', 'email.html']
  },
  {
    prefix: '/encounters', methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    pages: ['patient-registration.html', 'requests.html', 'lab-reception.html',
      'result-entry.html', 'diagnostic-reports.html']
  },
  {
    prefix: '/encounters',
    pages: ['dashboard.html', 'patient-registration.html', 'requests.html',
      'diagnostic-reports.html', 'billing.html', 'lab-reception.html',
      'result-entry.html', 'radiographer.html', 'sonographer.html',
      'radiologist-console.html']
  },
  { prefix: '/appointments', pages: ['patient-registration.html', 'dashboard.html'] },
  { prefix: '/referrals', pages: ['referral-tracking.html', 'patient-registration.html'] },
  { prefix: '/deliveries/public', exempt: true },
  {
    prefix: '/deliveries',
    pages: ['diagnostic-reports.html', 'requests.html', 'result-entry.html',
      'radiographer.html', 'sonographer.html', 'radiologist-console.html']
  },
  { prefix: '/reports/public', pages: ['diagnostic-reports.html', 'requests.html'] },

  // Laboratory.
  { prefix: '/specimens', pages: ['lab-reception.html', 'specimen-tracking.html'] },
  { prefix: '/collections', pages: ['lab-reception.html', 'specimen-tracking.html'] },
  { prefix: '/qc', pages: ['quality-control.html'] },
  { prefix: '/critical-alerts', pages: ['critical-followup.html', 'result-entry.html', 'dashboard.html'] },
  { prefix: '/turnaround', pages: ['turnaround-monitor.html', 'tat-dashboard.html'] },
  { pattern: /^\/labpower\/tat(\.csv)?$/, pages: ['tat-dashboard.html', 'turnaround-monitor.html', 'lab-workload.html', 'reports.html'] },
  {
    pattern: /^\/labpower\/(rejections?|specimens)\b/,
    pages: ['specimen-tracking.html', 'lab-reception.html']
  },
  { prefix: '/labpower', pages: ['analyser.html', 'quality-control.html', 'result-entry.html'] },
  {
    prefix: '/activity',
    pages: ['dashboard.html', 'reports.html', 'diagnostic-reports.html', 'lab-workload.html']
  },

  // Imaging. Procedure catalogue is also used at registration to order
  // a scan; studies/reports/DICOM belong to the imaging pages only.
  {
    prefix: '/imaging/procedures',
    pages: ['patient-registration.html', 'radiographer.html', 'sonographer.html', 'radiologist-console.html']
  },
  // v8.9.31: Diagnostic Requests lists every lab/X-ray/scan request,
  // so ticking requests.html alone must not 403 its imaging reads
  // (unpaid imaging requests vanished for ticked-sidebar users).
  // Writes and study detail stay imaging-page only.
  {
    pattern: /^\/imaging\/(pending|studies\/all|studies)$/, methods: ['GET'],
    pages: ['radiographer.html', 'sonographer.html', 'radiologist-console.html', 'requests.html']
  },
  { prefix: '/imaging', pages: ['radiographer.html', 'sonographer.html', 'radiologist-console.html'] },
  { prefix: '/dicom', pages: ['dicom-viewer.html', 'radiographer.html', 'radiologist-console.html'] },

  // Stock.
  { prefix: '/stock-requests', pages: ['stock-requests.html', 'stock.html'] },
  { prefix: '/stock', pages: ['stock.html', 'stock-requests.html'] },

  // Configuration writes (reads stay shared — see header).
  {
    prefix: '/prices', methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    pages: ['price-management.html']
  },
  {
    prefix: '/config', methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    pages: ['test-configuration.html']
  },
  {
    prefix: '/panels', methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    pages: ['test-configuration.html']
  },
  { pattern: /^\/settings$/, methods: ['PUT', 'PATCH', 'POST', 'DELETE'], pages: ['settings.html'] },

  // Administration. The sidebar-permission editor + custom-role editor
  // are exempt so an admin who unticked Settings/Staff Accounts can
  // still undo it (both are admin-gated at the router).
  { pattern: /^\/staff\/sidebar-catalogue$/, exempt: true },
  { pattern: /^\/staff\/[^/]+\/sidebar-permissions$/, exempt: true },
  { prefix: '/custom-roles', exempt: true },
  { pattern: /^\/staff\/directory$/, exempt: true },
  { prefix: '/staff', pages: ['staff-accounts.html', 'settings.html'] },
  { pattern: /^\/audit$/, methods: ['POST'], exempt: true },
  { prefix: '/audit', pages: ['audit-log.html', 'security-dashboard.html'] },
  { prefix: '/security', pages: ['security-dashboard.html'] },
  { prefix: '/backup', pages: ['settings.html', 'go-live.html'] },
  // Listing/approving deletion requests is admin work; raising one
  // (POST /deletion-requests, GET /mine) stays shared.
  {
    pattern: /^\/deletion-requests$/,
    methods: ['GET'],
    pages: ['admin-orders.html', 'settings.html']
  },
  // v8.9.32 Lab Manager amendment queue: any of these ticks opens
  // it, so a tick list cannot lock a manager out of their core duty.
  {
    prefix: '/lab-amendment-requests',
    pages: ['amendment-requests.html', 'result-entry.html', 'dashboard.html']
  },
  {
    pattern: /^\/deletion-requests\/[^/]+\/(approve|reject)$/,
    methods: ['POST'],
    pages: ['admin-orders.html', 'settings.html']
  },

  // Messaging queues (webhooks are public/signed and have no user).
  { prefix: '/whatsapp/webhook', exempt: true },
  { prefix: '/whatsapp', pages: ['whatsapp.html'] },
  { prefix: '/email', pages: ['email.html'] }
];

// Always-shared prefixes (never page-gated).
const EXEMPT_PREFIXES = ['/auth', '/health', '/notifications',
  '/settings/branding', '/settings/manifest.webmanifest', '/settings/messaging-status', '/analytics/me', '/ids'];

function matches(rule, method, path) {
  if (rule.methods && !rule.methods.includes(method)) return false;
  if (rule.pattern) return rule.pattern.test(path);
  return path === rule.prefix || path.startsWith(rule.prefix + '/');
}

/** Rule that governs (method, path), or null when unmapped/shared. */
function ruleFor(method, path) {
  const p = String(path || '');
  if (EXEMPT_PREFIXES.some(x => p === x || p.startsWith(x + '/'))) return null;
  for (const rule of RULES) {
    if (matches(rule, method, p)) return rule.exempt ? null : rule;
  }
  return null;
}

async function pageAccess(req, res, next) {
  try {
    if (!req.user) return next(); // public route
    // requireAuth normally attaches sidebarPages. If a caller mounted
    // this without it, load the staff row fresh rather than guessing.
    if (req.user.sidebarPages === undefined && req.user.id) {
      const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.user.id);
      if (row) {
        Object.assign(req.user, row);
        await customRoles.attachCustomRole(db, req.user);
      }
    }
    const ticked = req.user.sidebarPages;
    if (ticked == null) return next(); // role defaults — unchanged
    const rule = ruleFor(req.method, req.path);
    if (!rule) return next();
    const set = new Set(Array.isArray(ticked) ? ticked : []);
    // v8.9.18 merged pages: ticking the merged entry covers its tabs.
    if (set.has('admin-management.html')) {
      ['staff-accounts.html', 'settings.html', 'audit-log.html',
       'security-dashboard.html', 'admin-orders.html', 'go-live.html',
       'management-reports.html', 'activity-reports.html']
        .forEach(h => set.add(h));
    }
    if (set.has('income-report.html')) set.add('income-list.html');
    if (rule.pages.some(h => set.has(h))) return next();
    return res.status(403).json({
      error: 'page_access_restricted',
      message: 'This area is not ticked for your account. Ask an administrator ' +
        'to tick it in your sidebar permissions.',
      requiredPages: rule.pages.slice()
    });
  } catch (e) {
    // Never break clinical workflow on a lookup failure; role gates and
    // money-policy still apply downstream.
    return next();
  }
}

module.exports = { pageAccess, ruleFor, RULES };
