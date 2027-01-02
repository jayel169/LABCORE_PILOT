// utils/custom-roles.js — v8.9.5 custom roles (Jacob).
// Admin creates a named role in Settings and ticks permissions; staff get
// role = 'custom:<slug>'. Each permission maps to effective BASE roles
// (never 'admin'), and requireRole() lets a custom user through a gate
// when their effective roles intersect the gate's roles. Admin-only gates
// NEVER pass a custom role, whatever is ticked.
//
// Admin powers (Jacob's correction): the facility setting
// customRolesAdminPowers (default OFF) decides whether admin-power
// permissions exist at all. OFF: they are hidden in the editor, the
// server rejects granting them, and any previously granted ones are
// dormant (effective roles never contain 'admin'). ON (admin sets it
// with step-up + audit + warning): the editor shows them, and a role
// with ANY admin-power permission gets 'admin' in its effective roles —
// i.e. every admin gate passes. That is full administrator power, not
// a slice of it; the UI warns in plain words before saving.
//
// Granularity limit (by design, stated in the Settings UI): permissions
// work through the nearest standard role, so e.g. any Lab permission
// opens Lab-Scientist-gated API areas. A few dangerous surfaces check the
// permission itself instead of the base role: money visibility
// (money-policy), imaging upload vs report, price editing, refunds and
// limited settings. The catalogue deliberately contains no admin,
// security, backup, factory-reset or delete permission, and the server
// rejects any permission id outside this catalogue.
'use strict';

const sidebarPagesUtil = require('./sidebar-pages');

const CUSTOM_PREFIX = 'custom:';

// id, group, label, description, effective base roles (never admin).
// Empty roles = permission enforced directly where it applies
// (prices are viewable by all staff; price editing / limited settings
// check the permission in their handlers).
const PERMISSION_CATALOGUE = [
  // Patients
  { id: 'patients.view', group: 'Patients', label: 'View patients & visits',
    description: 'Search and open patient records and visits.', roles: ['receptionist'] },
  { id: 'patients.register', group: 'Patients', label: 'Register patients & visits',
    description: 'Create patient records and new visits/orders at reception.', roles: ['receptionist'] },
  { id: 'patients.appointments', group: 'Patients', label: 'Appointments / bookings',
    description: 'Book, move and update appointments.', roles: ['receptionist'] },
  { id: 'patients.messaging', group: 'Patients', label: 'Email & WhatsApp messages',
    description: 'Use the email/WhatsApp message queues (sending settings stay admin-only).', roles: ['receptionist', 'billing'] },
  // Laboratory
  { id: 'lab.view', group: 'Laboratory', label: 'View lab work & results',
    description: 'Lab reception, workload, turnaround and validated results.', roles: ['scientist'] },
  { id: 'lab.results', group: 'Laboratory', label: 'Enter & validate results',
    description: 'Result entry, validation/amendment and critical values.', roles: ['scientist'] },
  { id: 'lab.specimens', group: 'Laboratory', label: 'Specimens & sample tracking',
    description: 'Register specimens, custody/rejection and tracking.', roles: ['scientist'] },
  { id: 'lab.qc', group: 'Laboratory', label: 'Quality control & analyser',
    description: 'QC runs/controls and analyser integration areas.', roles: ['scientist'] },
  // v8.9.32: reviewing post-72-hour amendment requests is checked
  // directly (roles: []) so ticking it does not silently grant the
  // whole Lab Scientist area.
  { id: 'lab.amendments.review', group: 'Laboratory', label: 'Review lab amendment requests',
    description: 'Approve/reject/respond to amendment requests for results validated over 72 hours ago. Does not by itself grant result entry or money access.', roles: [] },
  // Imaging
  { id: 'imaging.view', group: 'Imaging', label: 'View imaging studies & DICOM',
    description: 'View-only: studies and DICOM viewer. No upload, no reporting.', roles: ['radiologist'] },
  { id: 'imaging.upload', group: 'Imaging', label: 'Acquire & upload images',
    description: 'Create/acquire studies and upload images. The DICOM viewer also needs "View imaging studies & DICOM".', roles: ['radiographer', 'sonographer'] },
  { id: 'imaging.report', group: 'Imaging', label: 'Write & sign imaging reports',
    description: 'Draft, sign/release and amend imaging reports (incl. ultrasound).', roles: ['radiologist', 'sonographer'] },
  // Billing
  // v8.9.29 (C1): billing.view maps to the billing base role ONLY.
  // Mapping it to receptionist let a view-only custom role pass
  // receptionist write gates (patient save, price edit, order
  // change). Money writes additionally check the ticked permission
  // itself (customWriteGate below).
  { id: 'billing.view', group: 'Billing', label: 'View billing & receipts',
    description: 'See bills, payment status, receipts and income lists. Amounts become visible. View only — taking payments needs "Take payments".', roles: ['billing'] },
  { id: 'billing.payments', group: 'Billing', label: 'Take payments',
    description: 'Record/reconcile payments and issue receipts at the billing desk.', roles: ['receptionist', 'billing'] },
  { id: 'billing.refunds', group: 'Billing', label: 'Request refunds / voids',
    description: 'Raise refund/void requests. Approving stays admin-only.', roles: ['receptionist', 'billing'] },
  // Prices
  { id: 'prices.view', group: 'Prices', label: 'View prices',
    description: 'Price Management in view mode (all staff can already quote prices).', roles: [] },
  // v8.9.8: prices.edit no longer grants price writing (only admin +
  // receptionist edit prices). Kept in the catalogue so existing roles
  // holding it stay valid; it now has no effect beyond prices.view.
  { id: 'prices.edit', group: 'Prices', label: 'Edit prices (no longer used)',
    description: 'Prices are read-only except for administrators and receptionists, so this no longer changes prices.', roles: [] },
  // Stock
  { id: 'stock.view', group: 'Stock', label: 'View stock',
    description: 'See stock levels for their department (set the staff department to Laboratory, Radiography or Sonography).', roles: ['radiologist'] },
  { id: 'stock.request', group: 'Stock', label: 'Request stock',
    description: 'Raise stock requests for their department. Approval stays admin-only.', roles: ['radiologist'] },
  { id: 'stock.manage', group: 'Stock', label: 'Manage stock movements',
    description: 'Add/receive/issue/adjust stock for their department. Removing items/import stays admin-only.', roles: ['radiographer'] },
  // Reports
  { id: 'reports.operational', group: 'Reports', label: 'Operational reports',
    description: 'Activity, turnaround/TAT and workload reports (no money).', roles: ['receptionist'] },
  { id: 'reports.financial', group: 'Reports', label: 'Financial reports',
    description: 'Income report, analytics revenue and management reports. Doctor commission is never included.', roles: ['billing'] },
  // Settings (limited)
  { id: 'settings.view', group: 'Settings (limited)', label: 'View facility settings',
    description: 'Open Settings read-only. Security, backup, staff and role management stay admin-only.', roles: [] },
  { id: 'settings.edit_limited', group: 'Settings (limited)', label: 'Edit contact details only',
    description: 'Update phone/email/website/address/opening hours and receipt/report footers only.', roles: [] },
  // Admin powers — ONLY visible/grantable/effective while the facility
  // toggle customRolesAdminPowers is ON. Any ONE of these makes the role
  // a full administrator at every admin gate (see header).
  { id: 'admin.settings', group: 'Admin powers', label: 'Admin: facility settings & go-live',
    description: 'Full administrator power (see warning). Intended for settings/go-live.', roles: ['admin'], adminPower: true },
  { id: 'admin.staff', group: 'Admin powers', label: 'Admin: staff accounts & roles',
    description: 'Full administrator power (see warning). Intended for staff/role management.', roles: ['admin'], adminPower: true },
  { id: 'admin.security', group: 'Admin powers', label: 'Admin: security & audit log',
    description: 'Full administrator power (see warning). Intended for security/audit.', roles: ['admin'], adminPower: true },
  { id: 'admin.backup', group: 'Admin powers', label: 'Admin: backup & restore',
    description: 'Full administrator power (see warning). Intended for backup/restore.', roles: ['admin'], adminPower: true },
  { id: 'admin.approvals', group: 'Admin powers', label: 'Admin: approvals, commission & deletions',
    description: 'Full administrator power (see warning). Intended for deletion/refund approvals and commission.', roles: ['admin'], adminPower: true },
  { id: 'admin.factory', group: 'Admin powers', label: 'Admin: factory reset & clear data',
    description: 'Full administrator power (see warning). Intended for factory reset / clearing catalogues.', roles: ['admin'], adminPower: true }
];

const PERMISSION_BY_ID = new Map(PERMISSION_CATALOGUE.map(p => [p.id, p]));

// Base-role display labels (mirrors shared/labcore-auth.js ROLES).
const BASE_ROLE_LABELS = {
  admin: 'Administrator', receptionist: 'Receptionist', scientist: 'Lab Scientist', lab_manager: 'Lab Manager',
  radiographer: 'Radiographer', radiologist: 'Radiologist', sonographer: 'Sonographer',
  billing: 'Billing', doctor: 'Doctor', nurse: 'Nurse', pharmacist: 'Pharmacist'
};

function isCustomRole(role) {
  return typeof role === 'string' && role.startsWith(CUSTOM_PREFIX) &&
    role.length > CUSTOM_PREFIX.length;
}
function customSlug(role) {
  return isCustomRole(role) ? role.slice(CUSTOM_PREFIX.length) : null;
}

/** 'Front Desk Assistant!' -> 'front-desk-assistant' ('' if unusable). */
function slugify(name) {
  return String(name || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
}

/**
 * Validate a permission list from the client. Returns {permissions} with
 * duplicates removed (catalogue order), or {error, message}. Unknown ids
 * — including anything admin/security/backup/delete flavoured — reject
 * the whole save, so a tampered request can never smuggle extra powers.
 */
function validatePermissions(input, opts) {
  const allowAdminPowers = Boolean(opts && opts.allowAdminPowers);
  if (input == null) return { permissions: [] };
  if (!Array.isArray(input)) {
    return { error: 'invalid_permissions', message: 'Permissions must be a list.' };
  }
  const wanted = new Set();
  for (const raw of input) {
    const id = String(raw || '').trim();
    const perm = PERMISSION_BY_ID.get(id);
    if (!perm) {
      return {
        error: 'unknown_permission',
        message: 'Unknown permission "' + id.slice(0, 60) + '".'
      };
    }
    if (perm.adminPower && !allowAdminPowers) {
      return {
        error: 'admin_powers_disabled',
        message: 'Admin powers for custom roles are switched OFF in Settings ' +
          '("Custom roles can get admin powers: No"), so "' + perm.label +
          '" cannot be granted. An administrator can switch it to Yes first.'
      };
    }
    wanted.add(id);
  }
  return { permissions: PERMISSION_CATALOGUE.filter(p => wanted.has(p.id)).map(p => p.id) };
}

function hasAdminPowerPermission(permissions) {
  return parsePermissions(permissions).some(id => PERMISSION_BY_ID.get(id).adminPower);
}

function parsePermissions(json) {
  let list = [];
  try { list = Array.isArray(json) ? json : JSON.parse(json || '[]'); } catch (e) { list = []; }
  if (!Array.isArray(list)) return [];
  // Defence in depth: even a hand-edited DB row can only yield catalogue
  // permissions, so effective roles can never contain 'admin'.
  return validatePermissions(list, { allowAdminPowers: true }).permissions || [];
}

/**
 * Effective base roles for a permission list. Contains 'admin' ONLY when
 * opts.adminPowersEnabled is true AND the role holds an admin-power
 * permission; otherwise admin is stripped even if such a permission is
 * stored (dormant grant while the toggle is off).
 */
function effectiveRolesFor(permissions, opts) {
  const adminOn = Boolean(opts && opts.adminPowersEnabled);
  const out = [];
  for (const id of parsePermissions(permissions)) {
    const perm = PERMISSION_BY_ID.get(id);
    if (perm.adminPower && !adminOn) continue;
    for (const role of perm.roles) {
      if (role === 'admin' && !adminOn) continue;
      if (!out.includes(role)) out.push(role);
    }
  }
  return out;
}

function hasPermission(user, permission) {
  return Boolean(user && Array.isArray(user.permissions) &&
    user.permissions.includes(permission));
}
function hasAnyPermission(user, permissions) {
  return Boolean(user && Array.isArray(user.permissions) &&
    permissions.some(p => user.permissions.includes(p)));
}

/** True when the user acts as one of `roles`: literally, or (custom only)
 *  through an effective base role. 'admin' is effective only when the
 *  admin-powers toggle is on and the role holds an admin-power
 *  permission (attachCustomRole is the only place effectiveRoles is set
 *  from the DB, and it enforces that). */
function hasEffectiveRole(user, ...roles) {
  if (!user) return false;
  if (roles.includes(user.role)) return true;
  // v8.9.32: effective roles also carry built-in inheritance
  // (Lab Manager acts as Lab Scientist for laboratory work).
  const eff = Array.isArray(user.effectiveRoles) ? user.effectiveRoles : [];
  return roles.some(r => eff.includes(r));
}

/** v8.9.29 (C1): write gate for custom roles. A custom user may only
 *  perform this write when their role actually ticks `permission`
 *  (or holds admin power). Non-custom roles pass (their own role
 *  gates already applied). */
function customWriteGate(permission) {
  return (req, res, next) => {
    const user = req.user;
    if (!user || !isCustomRole(user.role) || user.hasAdminPower) return next();
    if (hasPermission(user, permission)) return next();
    return res.status(403).json({
      error: 'custom_permission_required',
      permission,
      message: 'Your role can view billing but cannot do this. ' +
        'Ask an administrator to tick "' + permission + '" for your role.'
    });
  };
}

function roleLabelFor(role, customRoleName) {
  if (isCustomRole(role)) return customRoleName || customSlug(role);
  return BASE_ROLE_LABELS[role] || role || '';
}

/** Public catalogue shape for the Settings UI (grouped, in order).
 *  Admin-power permissions are omitted entirely while the toggle is off. */
function catalogueForClient(opts) {
  const adminOn = Boolean(opts && opts.adminPowersEnabled);
  const groups = [];
  for (const p of PERMISSION_CATALOGUE) {
    if (p.adminPower && !adminOn) continue;
    let g = groups.find(x => x.group === p.group);
    if (!g) { g = { group: p.group, permissions: [] }; groups.push(g); }
    g.permissions.push({
      id: p.id, label: p.label, description: p.description,
      roles: p.roles.slice(), adminPower: Boolean(p.adminPower)
    });
  }
  return groups;
}

/** Facility toggle: may custom roles hold admin powers? Default No. */
async function getAdminPowersEnabled(db) {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
    if (!row || !row.value) return false;
    return JSON.parse(row.value).customRolesAdminPowers === true;
  } catch (e) { return false; }
}

/** Persist the toggle inside the facility settings JSON (other keys kept). */
async function setAdminPowersEnabled(db, enabled) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
  let settings = {};
  if (row && row.value) { try { settings = JSON.parse(row.value) || {}; } catch (e) {} }
  settings.customRolesAdminPowers = Boolean(enabled);
  await db.prepare(`
    INSERT INTO settings (key, value) VALUES ('facility', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(JSON.stringify(settings));
  return settings.customRolesAdminPowers;
}

/** Load a custom role row by slug (or null). Table may not exist yet on a
 *  database that has not run the v8.9.5 migration — fail closed. */
async function loadCustomRole(db, slug) {
  if (!slug) return null;
  try {
    return await db.prepare('SELECT * FROM custom_roles WHERE slug = ?').get(slug) || null;
  } catch (e) { return null; }
}

/** Attach permissions/effectiveRoles/customRoleName/roleLabel to a staff
 *  row (mutates and returns it). Non-custom rows get empty lists + label.
 *  v8.9.11: also attaches the effective sidebar tick list —
 *  staff.sidebarOverride (per-user, null = none), staff.customRoleSidebarPages
 *  (custom role's list, null = none), staff.sidebarPages (effective:
 *  user override, else custom-role list, else null = role defaults) and
 *  staff.sidebarPagesSource ('user' | 'custom-role' | 'role-defaults'). */
async function attachCustomRole(db, staff) {
  if (!staff) return staff;
  staff.permissions = [];
  staff.effectiveRoles = [];
  staff.customRoleName = null;
  staff.adminPowersEnabled = false;
  staff.hasAdminPower = false;
  staff.customRoleSidebarPages = null;
  if (staff.role === 'lab_manager') {
    // Lab Manager: full laboratory (scientist) work plus
    // reviewing post-72-hour amendment requests. No money, admin,
    // imaging/DICOM or deletion powers come with it.
    staff.effectiveRoles = ['scientist'];
    staff.permissions = ['lab.amendments.review'];
  }
  if (isCustomRole(staff.role)) {
    const row = await loadCustomRole(db, customSlug(staff.role));
    if (row) {
      staff.customRoleName = row.name;
      staff.permissions = parsePermissions(row.permissions_json);
      staff.customRoleSidebarPages =
        sidebarPagesUtil.parseSidebarPages(row.sidebar_pages_json);
      staff.adminPowersEnabled = await getAdminPowersEnabled(db);
      staff.effectiveRoles = effectiveRolesFor(staff.permissions, {
        adminPowersEnabled: staff.adminPowersEnabled
      });
      staff.hasAdminPower = staff.effectiveRoles.includes('admin');
    }
  }
  staff.sidebarOverride =
    sidebarPagesUtil.parseSidebarPages(staff.sidebar_permissions_json);
  const resolved = sidebarPagesUtil.resolveSidebarPages(
    staff.sidebarOverride, staff.customRoleSidebarPages);
  staff.sidebarPages = resolved.sidebarPages;
  staff.sidebarPagesSource = resolved.source;
  staff.roleLabel = roleLabelFor(staff.role, staff.customRoleName);
  return staff;
}

/** v8.9.50: patient/encounter record reads are requireAuth-only at
 *  several routes (shared plumbing), and page-access is a no-op when
 *  a custom role has no sidebar tick list — so a custom role ticked
 *  only e.g. prices.view/settings.view (no effective base role) could
 *  read every patient record. Custom users need at least one
 *  effective base role (or admin power) for clinical record reads.
 *  Literal roles are unchanged. */
function customClinicalReadGate(req, res, next) {
  const user = req.user;
  if (!user || !isCustomRole(user.role) || user.hasAdminPower) return next();
  if (Array.isArray(user.effectiveRoles) && user.effectiveRoles.length) return next();
  return res.status(403).json({
    error: 'custom_permission_required',
    message: 'Your role does not include viewing patient records. ' +
      'Ask an administrator to tick a patient, laboratory, imaging or billing permission for your role.'
  });
}

module.exports = {
  CUSTOM_PREFIX, PERMISSION_CATALOGUE, PERMISSION_BY_ID, BASE_ROLE_LABELS,
  isCustomRole, customSlug, slugify, validatePermissions, parsePermissions,
  customWriteGate, customClinicalReadGate,
  effectiveRolesFor, hasPermission, hasAnyPermission, hasEffectiveRole,
  roleLabelFor, catalogueForClient, loadCustomRole, attachCustomRole,
  hasAdminPowerPermission, getAdminPowersEnabled, setAdminPowersEnabled
};
