// routes/staff.js
const express = require('express');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const customRoles = require('../utils/custom-roles');
const sidebarPagesUtil = require('../utils/sidebar-pages');
const reservedIds = require('../utils/reserved-ids');
const employeeIds = require('../utils/employee-ids');
const securityFeatures = require('../utils/security-features');
const adminPerms = require('../utils/admin-permissions');
const professionalTitle = require('../utils/professional-title');
const { validateTemporaryPin } = require('../utils/temporary-pin');

const router = express.Router();
// v8.5: main roles only for new assignments. Legacy accounts keep working
// and are flagged for reassignment; they cannot be newly assigned.
const ALLOWED_ROLES = new Set([
  'admin', 'receptionist', 'scientist', 'lab_manager', 'radiographer', 'radiologist', 'sonographer'
]);

function rowToStaff(r, customRoleName, customRoleSidebarPages) {
  // v8.9.11 sidebar ticks: override (per-user) / custom-role list /
  // effective list (null = role defaults) + where the effective came from.
  const sidebarOverride = sidebarPagesUtil.parseSidebarPages(r.sidebar_permissions_json);
  const resolved = sidebarPagesUtil.resolveSidebarPages(
    sidebarOverride, customRoleSidebarPages == null ? null : customRoleSidebarPages);
  return {
    id: r.id,
    employeeId: r.employee_id,
    name: r.name,
    role: r.role,
    // v8.9.5: custom roles are first-class, never "legacy".
    roleLabel: customRoles.roleLabelFor(r.role, customRoleName),
    customRoleName: customRoles.isCustomRole(r.role) ? (customRoleName || null) : null,
    legacyRole: !ALLOWED_ROLES.has(r.role) && !customRoles.isCustomRole(r.role),
    sidebarOverride,
    customRoleSidebarPages: customRoleSidebarPages == null ? null : customRoleSidebarPages,
    sidebarPages: resolved.sidebarPages,
    sidebarPagesSource: resolved.source,
    department: r.department,
    // v8.9.35: stored title (null = role default, '' = cleared) plus
    // the effective title/display name reports actually show.
    professionalTitle: r.professional_title === undefined ? null : r.professional_title,
    effectiveProfessionalTitle: professionalTitle.effectiveProfessionalTitle(r),
    displayName: professionalTitle.displayNameForStaff(r),
    wardIds: r.ward_ids ? JSON.parse(r.ward_ids) : [],
    email: r.email,
    phone: r.phone,
    status: r.status,
    notes: r.notes,
    createdAt: r.created_at,
    createdBy: r.created_by,
    lastLoginAt: r.last_login_at,
    loginCount: r.login_count,
    isOwner: adminPerms.isOwner(r),
    isBuilderAdmin: r.is_builder_admin === 1 || r.is_builder_admin === true,
    adminPermissions: adminPerms.permissionsFor(r),
    delegatedAdmin: r.role === 'admin' && !adminPerms.isOwner(r),
    // v8.9.44: boolean only — never expose the hash. The Make Owner
    // Admin UI uses this to explain why a temporary-PIN-only admin
    // cannot become an Owner Admin yet.
    passwordSet: Boolean(r.password_hash)
  };
}

// v8.9.52 plain employee IDs (Jacob): 1, 2, 3... A fresh install
// starts at 1; an existing EMP-##### installation is never auto-
// renumbered — the owner deletes unwanted accounts, then uses the
// explicit preview + typed-confirm renumber below. Until that
// renumber, new accounts keep taking the next legacy EMP-#####
// number so they cannot collide/reuse while deletions are pending.
// Once plain, the sequence only moves forward (delete 3 -> next 4).
// See utils/employee-ids.js for the full rules.
async function nextEmployeeId(ownerRef) {
  const allocated = await employeeIds.allocateNextEmployeeId(ownerRef, 'staff-creation');
  return allocated.id;
}

async function customRoleInfo() {
  const names = new Map();
  const sidebarByRole = new Map();
  try {
    const rows = await db.prepare(
      'SELECT slug, name, sidebar_pages_json FROM custom_roles').all();
    rows.forEach(r => {
      names.set(customRoles.CUSTOM_PREFIX + r.slug, r.name);
      sidebarByRole.set(customRoles.CUSTOM_PREFIX + r.slug,
        sidebarPagesUtil.parseSidebarPages(r.sidebar_pages_json));
    });
  } catch (e) { /* table/column not migrated yet */ }
  return { names, sidebarByRole };
}
async function customRoleNames() {
  return (await customRoleInfo()).names;
}
async function staffDto(row) {
  const info = await customRoleInfo();
  return rowToStaff(row, info.names.get(row.role), info.sidebarByRole.get(row.role));
}

/** v8.9.11 sidebar-permission payload for one staff row (admin editor). */
async function sidebarPermissionsPayload(row) {
  const dto = await staffDto(row);
  return {
    user: {
      id: dto.id, name: dto.name, role: dto.role,
      roleLabel: dto.roleLabel, customRoleName: dto.customRoleName,
      status: dto.status
    },
    // Effective ticked list (null = role defaults) — what the sidebar
    // shows and page-access enforces for this person right now.
    sidebarPages: dto.sidebarPages,
    sidebarPagesSource: dto.sidebarPagesSource,
    // The stored per-user override (null = none; saving null clears it).
    override: dto.sidebarOverride,
    // Their custom role's list, when they have one (null otherwise).
    customRoleSidebarPages: dto.customRoleSidebarPages,
    catalogue: {
      groups: sidebarPagesUtil.catalogueForClient(),
      pages: sidebarPagesUtil.SIDEBAR_PAGES
    }
  };
}
/** True when assigning `role` needs step-up: real admin, or a custom role
 *  holding admin powers while the admin-powers toggle is Yes. */
async function roleNeedsStepUp(role) {
  // Lab Manager can approve amendments to old validated results,
  // so granting/removing it needs step-up like admin creation.
  if (role === 'admin' || role === 'lab_manager') return true;
  if (!customRoles.isCustomRole(role)) return false;
  if (!(await customRoles.getAdminPowersEnabled(db))) return false;
  const row = await customRoles.loadCustomRole(db, customRoles.customSlug(role));
  return Boolean(row && customRoles.hasAdminPowerPermission(
    customRoles.parsePermissions(row.permissions_json)));
}
async function roleNeedsSensitiveApproval(role) {
  if (role === 'admin') return true;
  if (!customRoles.isCustomRole(role)) return false;
  if (!(await customRoles.getAdminPowersEnabled(db))) return false;
  const row = await customRoles.loadCustomRole(db, customRoles.customSlug(role));
  return Boolean(row && customRoles.hasAdminPowerPermission(
    customRoles.parsePermissions(row.permissions_json)));
}
async function isAssignableRole(role) {
  if (ALLOWED_ROLES.has(role)) return true;
  if (!customRoles.isCustomRole(role)) return false;
  return Boolean(await customRoles.loadCustomRole(db, customRoles.customSlug(role)));
}

// v8.9.23 owner protection + delegated grant rules, extended in
// v8.9.44 for TWO Owner Administrators: neither owner can change,
// restrict, disable, delete or PIN-reset the OTHER owner, and a
// delegated admin cannot touch either owner. An owner editing their
// own profile is allowed; stepping down is its own guarded flow.
function ownerProtected(req, res, row) {
  if (row && (row.is_builder_admin === 1 || row.is_builder_admin === true) &&
      row.id !== req.user.id) {
    res.status(403).json({ error: 'builder_protected',
      message: 'The Builder (primary technical owner) account cannot be changed, restricted, ' +
        'disabled, deleted or password-reset by anyone else.' });
    return true;
  }
  if (row && adminPerms.isOwner(row) && row.id !== req.user.id) {
    res.status(403).json({ error: 'owner_protected',
      message: 'An Owner Admin cannot be changed, restricted, disabled, deleted or password-reset by anyone else. ' +
        'Only that owner can step down themselves, and only while another Owner Admin remains.' });
    return true;
  }
  return false;
}
function isDeletedStaff(row) { return Boolean(row && row.deleted_at); }
/** Fresh owner check for owner-only staff actions. */
async function actorIsOwner(req) {
  const row = await db.prepare(
    'SELECT role, status, is_owner, deleted_at FROM staff WHERE id = ?')
    .get(req.user.id).catch(() => null);
  return Boolean(row && row.role === 'admin' && row.status === 'active' &&
    !row.deleted_at && adminPerms.isOwner(row));
}
/** Does this account have history that must keep its attribution?
 *  Login/audit/session/approval/clinical/financial references. Any
 *  doubt resolves to history (tombstone), never to orphaning. */
async function staffHistory(row) {
  const reasons = [];
  if ((row.login_count || 0) > 0 || row.last_login_at) reasons.push('sign-in history');
  const refs = [
    ['audit_log', 'staff_id', 'audit history'],
    ['sessions', 'staff_id', 'session history'],
    ['sensitive_approvals', 'requested_by', 'approval history'],
    ['sensitive_approvals', 'approved_by', 'approval history'],
    ['orders', 'requested_by_staff_id', 'clinical request history'],
    ['critical_alerts', 'requesting_staff_id', 'critical-alert history'],
    ['imaging_studies', 'performed_by_id', 'imaging history'],
    ['imaging_studies', 'reported_by_id', 'imaging history'],
    ['imaging_studies', 'verified_by_id', 'imaging history'],
    ['imaging_studies', 'safety_checked_by_id', 'imaging history'],
    ['imaging_studies', 'submitted_by_id', 'imaging history'],
    ['imaging_studies', 'assigned_to_id', 'imaging history'],
    ['billing_payments', 'received_by_id', 'payment history'],
    ['receipts', 'printed_by_id', 'receipt history'],
    ['day_closes', 'collector_id', 'shift-close history']
  ];
  for (const [table, column, label] of refs) {
    try {
      const hit = await db.prepare(
        'SELECT COUNT(*) AS n FROM ' + table + ' WHERE ' + column + ' = ?')
        .get(row.id);
      if (hit && Number(hit.n) > 0 && !reasons.includes(label)) reasons.push(label);
    } catch (e) { /* table/column absent in this deployment */ }
  }
  try {
    const acted = await db.prepare(
      'SELECT COUNT(*) AS n FROM audit_log WHERE LOWER(by_name) = LOWER(?)')
      .get(row.name);
    if (acted && Number(acted.n) > 0 && !reasons.includes('audit history')) {
      reasons.push('audit history');
    }
  } catch (e) {}
  return reasons;
}
function checkGrant(req, res, requested) {
  // Returns validated permissions array, or null after sending an error.
  const valid = adminPerms.validateAdminPermissions(requested);
  if (valid.error) { res.status(400).json(valid); return null; }
  if (!adminPerms.isOwner(req.user)) {
    const mine = adminPerms.permissionsFor(req.user);
    const beyond = valid.permissions.filter(k => !mine.includes(k));
    if (beyond.length) {
      res.status(403).json({ error: 'grant_beyond_own',
        message: 'You cannot grant Admin & Management sections you do not have yourself: ' + beyond.join(', ') });
      return null;
    }
  }
  return valid.permissions;
}

router.get('/admin-permissions-catalogue', requireAuth, requireRole('admin'), async (req, res) => {
  res.json({
    permissions: adminPerms.ADMIN_PERMISSIONS.map(([key, label]) => ({ key, label })),
    limitedPreset: adminPerms.LIMITED_PRESET,
    actorIsOwner: adminPerms.isOwner(req.user),
    actorPermissions: adminPerms.permissionsFor(req.user)
  });
});

router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  const rows = await db.prepare(
    'SELECT * FROM staff WHERE deleted_at IS NULL ORDER BY name').all();
  const info = await customRoleInfo();
  res.json(rows.map(r => rowToStaff(r, info.names.get(r.role), info.sidebarByRole.get(r.role))));
});

// v8.9.52 Renumber Employee IDs (Jacob): Owner Admins only (the
// Builder is an owner). Explicit preview + typed confirmation +
// step-up password; never automatic. Remaining accounts become
// 1..N in account-creation order, the next new account is N+1, and
// deleted numbers are never reused afterwards. Login, roles,
// permissions and historical snapshots are untouched.
router.get('/employee-ids/renumber-preview', requireAuth, requireRole('admin'), async (req, res) => {
  if (!await actorIsOwner(req)) {
    return res.status(403).json({ error: 'owner_only',
      message: 'Only an Owner Admin can renumber employee IDs.' });
  }
  const preview = await employeeIds.renumberPreview();
  res.json(Object.assign({ ok: true }, preview));
});

router.post('/employee-ids/renumber', requireAuth, requireRole('admin'), requireStepUp, async (req, res) => {
  if (String((req.body || {}).confirm || '') !== employeeIds.RENUMBER_CONFIRM) {
    return res.status(400).json({ error: 'confirm_required',
      message: 'Type ' + employeeIds.RENUMBER_CONFIRM + ' exactly to renumber employee IDs. Nothing was changed.' });
  }
  let preview = null;
  let actor = null;
  try {
    await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
    const lock = db.postgres ? ' FOR UPDATE' : '';
    actor = await db.prepare('SELECT * FROM staff WHERE id = ?' + lock).get(req.user.id);
    if (!actor || actor.role !== 'admin' || actor.status !== 'active' ||
        actor.deleted_at || !adminPerms.isOwner(actor)) {
      await db.exec('ROLLBACK');
      return res.status(403).json({ error: 'owner_only',
        message: 'Only an Owner Admin can renumber employee IDs. Nothing was changed.' });
    }
    // Lock the remaining staff rows so a concurrent create/delete
    // cannot slip between the re-read preview and the updates.
    await db.prepare(
      'SELECT id FROM staff WHERE deleted_at IS NULL' + lock).all();
    preview = await employeeIds.applyRenumber();
    await db.exec('COMMIT');
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    if (error && error.status) {
      return res.status(error.status).json({ error: error.error || 'renumber_failed',
        message: error.message, conflicts: error.conflicts || undefined });
    }
    console.error('[staff] employee-ID renumber failed:', error.message);
    return res.status(500).json({ error: 'renumber_failed',
      message: 'Employee IDs were not renumbered. Nothing was changed — please try again.' });
  }
  const mapping = preview.staff.map(s => ({
    id: s.id, name: s.name,
    from: s.currentEmployeeId || null, to: s.newEmployeeId
  }));
  await writeAudit(req, 'staff.employee_ids_renumbered', {
    entity: 'staff', entityId: actor.id,
    before: { employeeIds: mapping.map(m => ({ name: m.name, employeeId: m.from })) },
    after: { employeeIds: mapping.map(m => ({ name: m.name, employeeId: m.to })),
      nextEmployeeId: preview.nextEmployeeId },
    note: 'Renumbered employee IDs to plain numbers in account-creation order: ' +
      mapping.map(m => m.name + ' ' + (m.from || '(none)') + ' -> ' + m.to).join('; ') +
      '. Next new staff account will be ' + preview.nextEmployeeId +
      '. Old IDs stay reserved forever; logins, roles, permissions and ' +
      'historical records were not changed.'
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'privilege_change', includeActor: true,
    title: 'Employee IDs renumbered',
    body: (req.user.name || 'An Owner Admin') + ' renumbered employee IDs to plain numbers: ' +
      mapping.map(m => m.name + ' is now ' + m.to).join('; ') +
      '. The next new staff account will be ' + preview.nextEmployeeId + '.',
    dedupeKey: 'security:employee-ids-renumbered:' + new Date().toISOString().slice(0, 16)
  });
  res.json({
    ok: true,
    staff: mapping,
    nextEmployeeId: preview.nextEmployeeId,
    message: 'Employee IDs are now plain numbers: ' +
      mapping.map(m => m.name + ' is ' + m.to).join('; ') +
      '. The next new staff account will be ' + preview.nextEmployeeId +
      '. Logins and passwords did not change.'
  });
});

// v8.9.11 sidebar tick-box catalogue (admin editor): every sidebar page
// grouped, mirroring shared/labcore-nav.js NAV_LINKS.
router.get('/sidebar-catalogue', requireAuth, requireRole('admin'), async (req, res) => {
  res.json({
    groups: sidebarPagesUtil.catalogueForClient(),
    pages: sidebarPagesUtil.SIDEBAR_PAGES
  });
});

// One user's effective ticks + stored override + catalogue, for the
// per-user editor. sidebarPages null = role defaults.
router.get('/:id/sidebar-permissions', requireAuth, requireRole('admin'), async (req, res) => {
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  res.json(await sidebarPermissionsPayload(row));
});

// Set/clear one user's sidebar override. Admin + step-up + audit.
// Body: { sidebarPages: ['billing.html', ...] } to tick exactly those
// pages, or { sidebarPages: null } to clear back to role defaults
// (custom-role list if they have one, else standard role defaults).
// Applies immediately: auth DTO + page-access read it fresh per request.
router.put('/:id/sidebar-permissions', requireAuth, requireRole('admin'), requireStepUp, async (req, res) => {
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  if (!row || isDeletedStaff(row)) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;
  if (adminPerms.isOwner(row)) {
    return res.status(400).json({ error: 'owner_full_access',
      message: 'An Owner Admin always has the full sidebar and every Admin & Management section. Ticks do not restrict an owner.' });
  }
  const body = req.body || {};
  if (!('sidebarPages' in body) && !('pages' in body)) {
    return res.status(400).json({
      error: 'sidebar_pages_required',
      message: 'Send { "sidebarPages": [...] } with the ticked page hrefs, ' +
        'or { "sidebarPages": null } for role defaults.'
    });
  }
  const valid = sidebarPagesUtil.validateSidebarPages(
    'sidebarPages' in body ? body.sidebarPages : body.pages);
  if (valid.error) return res.status(400).json(valid);
  const before = sidebarPagesUtil.parseSidebarPages(row.sidebar_permissions_json);
  if (!await securityFeatures.requireSensitiveApproval(req, res, {
    kind: 'permission_change',
    title: 'Sidebar permissions change: ' + row.name,
    detail: valid.sidebarPages == null ? 'Clear to role defaults'
      : valid.sidebarPages.length + ' page(s) ticked'
  })) return;
  await db.prepare('UPDATE staff SET sidebar_permissions_json = ? WHERE id = ?')
    .run(valid.sidebarPages == null ? null : JSON.stringify(valid.sidebarPages), row.id);
  await writeAudit(req, 'staff.sidebar_permissions_updated', {
    entity: 'staff', entityId: row.id,
    before: { sidebarPages: before },
    after: { sidebarPages: valid.sidebarPages },
    note: 'Sidebar permissions for ' + row.name + ': ' + (valid.sidebarPages == null
      ? 'cleared to role defaults'
      : valid.sidebarPages.length + ' page(s) ticked (' +
        (valid.sidebarPages.join(', ') || 'none') + ')')
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'privilege_change', includeActor: true,
    title: 'Permissions changed: ' + row.name,
    body: (req.user.name || 'An admin') + ' changed the sidebar permissions for ' + row.name + '.',
    dedupeKey: 'security:sidebar-perms:' + row.id + ':' + new Date().toISOString().slice(0, 16)
  });
  const fresh = await db.prepare('SELECT * FROM staff WHERE id = ?').get(row.id);
  res.json(Object.assign({ ok: true }, await sidebarPermissionsPayload(fresh)));
});

router.get('/directory', requireAuth, async (req, res) => {
  // The directory is used by booking / assignment UIs that only need to
  // identify an active provider. employee_id is PII and not required here,
  // so it is not returned.
  const rows = await db.prepare(`
    SELECT id, name, role, department, professional_title
    FROM staff
    WHERE status = 'active' AND deleted_at IS NULL AND (role IN ('sonographer', 'radiographer', 'radiologist')
      OR role LIKE 'custom:%')
    ORDER BY name
  `).all();
  const names = await customRoleNames();
  const out = [];
  for (const row of rows) {
    if (customRoles.isCustomRole(row.role)) {
      // Only custom staff who can actually do imaging work are providers.
      const cr = await customRoles.loadCustomRole(db, customRoles.customSlug(row.role));
      const perms = cr ? customRoles.parsePermissions(cr.permissions_json) : [];
      if (!perms.some(p => ['imaging.upload', 'imaging.report'].includes(p))) continue;
    }
    out.push({
      id: row.id,
      name: row.name,
      professionalTitle: row.professional_title === undefined ? null : row.professional_title,
      effectiveProfessionalTitle: professionalTitle.effectiveProfessionalTitle(row),
      displayName: professionalTitle.displayNameForStaff(row),
      role: row.role,
      roleLabel: customRoles.roleLabelFor(row.role, names.get(row.role)),
      department: row.department || ''
    });
  }
  res.json(out);
});

router.post('/', requireAuth, requireRole('admin'), async (req, res) => {
  const p = req.body || {};
  if (!p.name || !p.role || !p.pin || !p.email) {
    return res.status(400).json({ error: 'name, role, pin, email required' });
  }
  if (!(await isAssignableRole(p.role))) {
    return res.status(400).json({
      error: 'invalid_role',
      message: customRoles.isCustomRole(p.role)
        ? 'That custom role does not exist. Create it in Settings > Roles first.'
        : 'Choose a main role or a custom role created in Settings > Roles.'
    });
  }
  const titleCheck = professionalTitle.validateProfessionalTitle(p.professionalTitle);
  if (titleCheck.error) return res.status(400).json(titleCheck);
  if (await roleNeedsStepUp(p.role)) {
    // Creating another administrator (or a custom role with admin powers
    // while that toggle is Yes) requires fresh re-authentication.
    let stepped = false;
    await requireStepUp(req, res, () => { stepped = true; });
    if (!stepped) return;
  }
  // v8.9.23 delegated admin ticks: default NONE (restricted) unless the
  // creator ticks sections; nobody can grant beyond their own ticks,
  // and only the owner can grant every section.
  let grantedAdminPerms = [];
  if (p.role === 'admin' || p.adminPermissions != null) {
    grantedAdminPerms = checkGrant(req, res, p.adminPermissions);
    if (grantedAdminPerms === null) return;
  }
  // v8.9.25: creating an admin (or admin-power custom role) is a
  // sensitive action. The owner proceeds immediately after step-up;
  // a delegated admin needs owner/second-admin approval first.
  if (await roleNeedsSensitiveApproval(p.role) &&
      !await securityFeatures.requireSensitiveApproval(req, res, {
    kind: 'role_change',
    title: 'Admin account created: ' + p.name + ' (' + p.role + ')' +
      (p.role === 'admin' ? ' sections:' + (grantedAdminPerms.join(',') || 'none') : ''),
    detail: 'New staff ' + String(p.email || '').trim().toLowerCase()
  })) return;
  const pinProblem = validateTemporaryPin(p.pin);
  if (pinProblem) return res.status(400).json(pinProblem);
  const email = String(p.email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'invalid_email' });
  const existing = await db.prepare('SELECT id FROM staff WHERE LOWER(email)=? AND deleted_at IS NULL').get(email);
  if (existing) return res.status(409).json({ error: 'email_taken' });
  const id = uuid();
  let employeeId = String(p.employeeId || '').trim();
  if (employeeId) {
    // v8.9.52: employee IDs are auto-assigned plain numbers (legacy
    // EMP-##### only until the owner's explicit renumber). A typed ID
    // is refused so the sequence cannot be bypassed — except claiming
    // an ID previously issued by POST /api/ids/allocate, and an ID
    // that was already issued to someone else is always a 409.
    if (await db.prepare('SELECT id FROM staff WHERE employee_id = ?').get(employeeId)) {
      return res.status(409).json({ error: 'employee_id_taken',
        message: 'Employee ID ' + employeeId + ' is already in use. Leave the Employee ID blank and LabCore will assign the next number.' });
    }
    const reservation = await reservedIds.getReservation('employee', employeeId);
    const claimable = reservation && !reservation.owner_ref &&
      String(reservation.source || '').indexOf('ids-allocate') === 0;
    if (reservation && !claimable) {
      return res.status(409).json({ error: 'employee_id_taken',
        message: 'Employee ID ' + employeeId + ' was already issued and can never be reused. Leave the Employee ID blank and LabCore will assign the next number.',
        entityType: 'employee', entityId: employeeId });
    }
    if (!claimable) {
      return res.status(400).json({ error: 'employee_id_auto_assigned',
        message: 'Employee IDs are assigned automatically as plain numbers (1, 2, 3…). Leave the Employee ID blank.' });
    }
    await reservedIds.reserveId('employee', employeeId, {
      ownerRef: id, source: 'staff-creation' });
  } else {
    employeeId = await nextEmployeeId(id);
  }

  const now = new Date().toISOString();
  const hash = bcrypt.hashSync(String(p.pin), 12);

  await db.prepare(`
    INSERT INTO staff (id, employee_id, name, role, department, ward_ids, email, phone,
                       pin_hash, pin_expires_at, status, notes, created_at, created_by,
                       is_owner, admin_permissions_json, professional_title)
    VALUES (?,?,?,?,?,?,?,?,?,?, 'active', ?, ?, ?, 0, ?, ?)
  `).run(id, employeeId, p.name, p.role, p.department || (p.role === 'lab_manager' ? 'Laboratory' : ''), JSON.stringify(p.wardIds || []),
         email, p.phone || '', hash,
         new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
         p.notes || '', now, req.user.name,
         JSON.stringify(grantedAdminPerms), titleCheck.title);

  await writeAudit(req, 'staff.created', { entity: 'staff', entityId: id,
    after: { role: p.role, adminPermissions: grantedAdminPerms,
      professionalTitle: titleCheck.title },
    note: `Created ${p.name} (${employeeId})` +
      (p.role === 'admin' ? ' as delegated admin with sections: ' +
        (grantedAdminPerms.join(', ') || 'none') : '') });
  if (p.role === 'lab_manager') {
    await securityFeatures.alertAdmins(req, {
      kind: 'privilege_change', includeActor: true,
      title: 'Lab Manager created: ' + p.name,
      body: (req.user.name || 'An admin') + ' created Lab Manager ' + p.name +
        '. A Lab Manager can approve amendment requests for results validated over 72 hours ago.',
      dedupeKey: 'security:lab-manager-created:' + id
    });
  }
  if (p.role === 'admin') {
    await securityFeatures.alertAdmins(req, {
      kind: 'privilege_change', includeActor: true,
      title: 'Delegated admin created: ' + p.name,
      body: (req.user.name || 'An admin') + ' created delegated admin ' + p.name +
        ' with Admin & Management sections: ' + (grantedAdminPerms.join(', ') || 'none') + '.',
      dedupeKey: 'security:delegated-admin-created:' + id
    });
  }
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  res.json(await staffDto(row));
});

router.put('/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const id = req.params.id;
  const p = req.body || {};
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  if (!row || isDeletedStaff(row)) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;
  // v8.9.44: an owner cannot demote/disable/restrict themselves
  // through the ordinary editor. Stepping down has its own typed,
  // step-up flow that requires another active owner to remain.
  if (adminPerms.isOwner(row) && row.id === req.user.id &&
      ((p.role && p.role !== row.role) || (p.status && p.status !== row.status) ||
       p.adminPermissions != null)) {
    return res.status(400).json({ error: 'owner_step_down_required',
      message: 'Owner Admin status cannot be removed here. Use “Remove my Owner Admin status” in Staff Accounts — it needs another active Owner Admin to remain.' });
  }
  // Keeping an existing legacy role unchanged is allowed (so other fields can
  // be edited); assigning a legacy role is not.
  if (p.role && p.role !== row.role && !(await isAssignableRole(p.role))) {
    return res.status(400).json({ error: 'invalid_role', message: 'Choose a main role (Admin, Receptionist, Lab Scientist, Lab Manager, Radiographer, Radiologist, Sonographer) or a custom role created in Settings > Roles.' });
  }
  if (p.status && !['active', 'disabled'].includes(p.status)) return res.status(400).json({ error: 'invalid_status' });
  const titleCheck = professionalTitle.validateProfessionalTitle(p.professionalTitle);
  if (titleCheck.error) return res.status(400).json(titleCheck);
  // professionalTitle omitted = keep stored value; null = back to
  // role default; '' = cleared; value = exact title.
  const nextProfessionalTitle = p.professionalTitle === undefined
    ? (row.professional_title === undefined ? null : row.professional_title)
    : titleCheck.title;
  if (((p.role && p.role !== row.role) || (p.status && p.status !== row.status))) {
    // Promoting someone to administrator (or to a custom role with admin
    // powers while that toggle is Yes) requires fresh re-authentication,
    // same as creating an admin (v8.5.1 — this was missing).
    let stepped = false;
    await requireStepUp(req, res, () => { stepped = true; });
    if (!stepped) return;
  }
  // Never demote/disable the last active admin (lockout / takeover guard).
  if (row.role === 'admin' && row.status === 'active' &&
      ((p.role && p.role !== 'admin') || p.status === 'disabled')) {
    const others = await db.prepare(
      "SELECT COUNT(*) AS n FROM staff WHERE role='admin' AND status='active' AND id != ?").get(id);
    if (Number(others.n) === 0) return res.status(400).json({ error: 'last_admin' });
  }
  // Role/status changes revoke sessions so new privileges apply at once.
  const privilegeChanged = (p.role && p.role !== row.role) || (p.status && p.status !== row.status);
  const email = p.email == null ? row.email : String(p.email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'invalid_email' });
  const existing = await db.prepare('SELECT id FROM staff WHERE LOWER(email)=? AND id!=? AND deleted_at IS NULL').get(email, id);
  if (existing) return res.status(409).json({ error: 'email_taken' });
  if (p.employeeId != null) {
    // v8.9.52: an employee ID cannot be typed over. The only way IDs
    // change is the owner's explicit Renumber Employee IDs action,
    // which keeps the reserved-ID registry and history intact.
    const employeeId = String(p.employeeId).trim();
    if (employeeId !== String(row.employee_id || '')) {
      return res.status(400).json({ error: 'employee_id_renumber_only',
        message: 'Employee IDs cannot be edited by hand. They are plain numbers (1, 2, 3…) assigned automatically; an Owner Admin can use Renumber Employee IDs in Staff Accounts. Nothing was changed.' });
    }
    if (employeeId) {
      await reservedIds.reserveId('employee', employeeId, {
        ownerRef: id, source: 'staff-update', trackSequence: false });
    }
  }

  let grantedAdminPerms = null;
  if (p.adminPermissions != null) {
    grantedAdminPerms = checkGrant(req, res, p.adminPermissions);
    if (grantedAdminPerms === null) return;
  }
  const adminPermsChanged = grantedAdminPerms !== null &&
    JSON.stringify(grantedAdminPerms) !==
      JSON.stringify(adminPerms.parseAdminPermissions(row.admin_permissions_json));
  if ((privilegeChanged || adminPermsChanged) &&
      !await securityFeatures.requireSensitiveApproval(req, res, {
    kind: 'role_change',
    title: 'Role/status change: ' + row.name + ' ' + row.role + '/' + row.status +
      ' -> ' + (p.role ?? row.role) + '/' + (p.status ?? row.status) +
      (adminPermsChanged ? ' sections:' + grantedAdminPerms.join(',') : ''),
    detail: 'Staff ' + row.id
  })) return;
  await db.prepare(`
    UPDATE staff SET name=?, role=?, department=?, ward_ids=?, email=?, phone=?,
                     notes=?, employee_id=?, status=?, professional_title=?,
                     admin_permissions_json=COALESCE(?, admin_permissions_json)
    WHERE id=?
  `).run(
    p.name ?? row.name,
    p.role ?? row.role,
    p.department ?? row.department,
    JSON.stringify(p.wardIds ?? (row.ward_ids ? JSON.parse(row.ward_ids) : [])),
    email,
    p.phone ?? row.phone,
    p.notes ?? row.notes,
    p.employeeId ?? row.employee_id,
    p.status ?? row.status,
    nextProfessionalTitle,
    grantedAdminPerms === null ? null : JSON.stringify(grantedAdminPerms),
    id
  );

  if (privilegeChanged) {
    await db.prepare('UPDATE sessions SET revoked=1 WHERE staff_id=?').run(id);
  }
  await writeAudit(req, 'staff.updated', {
    entity: 'staff', entityId: id,
    before: { role: row.role, status: row.status, email: row.email,
      professionalTitle: row.professional_title === undefined ? null : row.professional_title },
    after: { role: p.role ?? row.role, status: p.status ?? row.status, email,
      professionalTitle: nextProfessionalTitle,
      adminPermissions: grantedAdminPerms === null
        ? adminPerms.parseAdminPermissions(row.admin_permissions_json) : grantedAdminPerms },
    note: 'Updated ' + (p.name || row.name) +
      ((p.role && p.role !== row.role) ? ` · role ${row.role} -> ${p.role}` : '')
  });
  if (privilegeChanged || adminPermsChanged) {
    await securityFeatures.alertAdmins(req, {
      kind: 'privilege_change', includeActor: true,
      title: 'Role/status changed: ' + row.name,
      body: (req.user.name || 'An admin') + ' changed ' + row.name + ' from ' +
        row.role + '/' + row.status + ' to ' + (p.role ?? row.role) + '/' + (p.status ?? row.status) +
        '. Their sessions were revoked.',
      dedupeKey: 'security:role-change:' + id + ':' + new Date().toISOString().slice(0, 16)
    });
  }
  res.json(await staffDto(await db.prepare('SELECT * FROM staff WHERE id = ?').get(id)));
});

router.post('/:id/reset-pin', requireAuth, requireRole('admin'), async (req, res) => {
  const id = req.params.id;
  const { newPin } = req.body || {};
  const pinProblem = validateTemporaryPin(newPin);
  if (pinProblem) return res.status(400).json(pinProblem);
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  if (!row || isDeletedStaff(row)) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;
  const hash = bcrypt.hashSync(String(newPin), 12);
  if (adminPerms.isOwner(row) && row.id === req.user.id) {
    // Resetting your own owner credential needs fresh password proof.
    let stepped = false;
    await requireStepUp(req, res, () => { stepped = true; });
    if (!stepped) return;
  } else if (row.role === 'admin' && row.id !== req.user.id) {
    let stepped = false;
    await requireStepUp(req, res, () => { stepped = true; });
    if (!stepped) return;
    if (!await securityFeatures.requireSensitiveApproval(req, res, {
      kind: 'role_change', title: 'Admin PIN reset: ' + row.name,
      detail: 'Staff ' + row.id
    })) return;
  }
  await db.prepare(`
    UPDATE staff SET pin_hash=?, password_hash=NULL, pin_expires_at=?,
      failed_login_count=0, locked_until=NULL WHERE id=?
  `).run(hash, new Date(Date.now() + 72 * 3600 * 1000).toISOString(), id);
  await db.prepare('UPDATE sessions SET revoked=1 WHERE staff_id=?').run(id);
  await writeAudit(req, 'staff.pin_reset', { entity: 'staff', entityId: id, note: 'Reset temporary security setup PIN for ' + row.name + '; revoked existing sessions' });
  await securityFeatures.alertAdmins(req, {
    kind: 'password_reset', includeActor: true,
    title: 'Password reset (temporary PIN): ' + row.name,
    body: (req.user.name || 'An admin') + ' reset the temporary PIN for ' + row.name +
      ' (' + row.role + '). Their sessions were revoked; they must set a new password at next sign-in.',
    dedupeKey: 'security:pin-reset:' + id + ':' + new Date().toISOString().slice(0, 16)
  });
  res.json({ ok: true });
});

router.post('/:id/disable', requireAuth, requireRole('admin'), async (req, res) => {
  const id = req.params.id;
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  if (!row || isDeletedStaff(row)) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;
  if (adminPerms.isOwner(row)) {
    return res.status(400).json({ error: 'owner_step_down_required',
      message: 'An Owner Admin cannot be disabled. Step down as owner first (another Owner Admin must remain), then disable the account.' });
  }

  if (row.role === 'admin') {
    const activeAdmins = await db.prepare("SELECT COUNT(*) as n FROM staff WHERE role='admin' AND status='active' AND id != ?").get(id);
    if (Number(activeAdmins.n) === 0) return res.status(400).json({ error: 'last_admin' });
    let stepped = false;
    await requireStepUp(req, res, () => { stepped = true; });
    if (!stepped) return;
    if (!await securityFeatures.requireSensitiveApproval(req, res, {
      kind: 'role_change', title: 'Admin disabled: ' + row.name, detail: 'Staff ' + row.id
    })) return;
  }

  await db.prepare("UPDATE staff SET status='disabled' WHERE id = ?").run(id);
  await db.prepare("UPDATE sessions SET revoked=1 WHERE staff_id = ?").run(id);  // kick them out
  await writeAudit(req, 'staff.disabled', {
    entity: 'staff', entityId: id,
    note: String(req.body && req.body.reason || '').trim() || ('Disabled ' + row.name)
  });
  res.json({ ok: true });
});

router.post('/:id/enable', requireAuth, requireRole('admin'), async (req, res) => {
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  // v8.9.29 (H6): enabling was the one staff action with no 404 and
  // no step-up/approval — re-enabling a disabled ADMIN bypassed the
  // gates that disabling/resetting/deleting one require.
  if (!row || isDeletedStaff(row)) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;
  if (row.role === 'admin' && row.id !== req.user.id) {
    let stepped = false;
    await requireStepUp(req, res, () => { stepped = true; });
    if (!stepped) return;
    if (!await securityFeatures.requireSensitiveApproval(req, res, {
      kind: 'role_change', title: 'Admin enabled: ' + row.name,
      detail: 'Staff ' + row.id
    })) return;
  }
  await db.prepare("UPDATE staff SET status='active' WHERE id = ?").run(req.params.id);
  await writeAudit(req, 'staff.enabled', {
    entity: 'staff', entityId: req.params.id,
    note: 'Re-enabled ' + row.name + ' (' + row.role + ')'
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'privilege_change', includeActor: true,
    title: 'Staff account enabled: ' + row.name,
    body: req.user.name + ' re-enabled ' + row.name + ' (' + row.role + ').',
    dedupeKey: 'security:staff-enabled:' + row.id + ':' + new Date().toISOString().slice(0, 16)
  });
  res.json({ ok: true });
});

// v8.9.44 Delete Staff Account (Jacob): clearly visible, Owner
// Admins only. Typed confirmation (employee ID, or name when no
// employee ID) + step-up password. No-history accounts are hard-
// deleted with the employee ID reserved forever. Accounts WITH
// login/clinical/financial/audit history are tombstoned: sessions
// revoked, credentials scrubbed, hidden from staff list/selectors,
// sign-in impossible, employee ID/email never reusable, while
// historical records keep their attribution untouched.
async function deletionBlocker(req, row) {
  if (!row || isDeletedStaff(row)) {
    return { status: 404, body: { error: 'not_found',
      message: 'That staff account was not found. Nothing was changed.' } };
  }
  if (row.id === req.user.id) {
    return { status: 400, body: { error: 'cannot_delete_self',
      message: 'You cannot delete your own account. Nothing was changed.' } };
  }
  if (row.is_builder_admin === 1 || row.is_builder_admin === true) {
    return { status: 403, body: { error: 'builder_protected',
      message: row.name + ' is the Builder (primary technical owner) and cannot be deleted. Nothing was changed.' } };
  }
  if (adminPerms.isOwner(row)) {
    return { status: 403, body: { error: 'owner_protected',
      message: row.name + ' is an Owner Admin and cannot be deleted by anyone else. ' +
        'Only they can step down as owner first, while another Owner Admin remains. Nothing was changed.' } };
  }
  if (row.role === 'admin' && row.status === 'active') {
    const others = await db.prepare(
      "SELECT COUNT(*) AS n FROM staff WHERE role='admin' AND status='active' " +
      'AND deleted_at IS NULL AND id != ?').get(row.id);
    if (Number(others.n) === 0) {
      return { status: 400, body: { error: 'last_admin',
        message: 'This is the last active admin account and cannot be deleted. Nothing was changed.' } };
    }
  }
  return null;
}
function deletionConfirmValue(row) {
  return String(row.employee_id || row.name || '').trim();
}

router.get('/:id/deletion-preview', requireAuth, requireRole('admin'), async (req, res) => {
  if (!await actorIsOwner(req)) {
    return res.status(403).json({ error: 'owner_only',
      message: 'Only an Owner Admin can delete a staff account.' });
  }
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  const blocker = await deletionBlocker(req, row);
  if (blocker) return res.status(blocker.status).json(blocker.body);
  const reasons = await staffHistory(row);
  res.json({
    ok: true, id: row.id, name: row.name, employeeId: row.employee_id || '',
    role: row.role, status: row.status,
    mode: reasons.length ? 'history_retained' : 'permanent',
    historyReasons: reasons,
    confirmValue: deletionConfirmValue(row),
    confirmLabel: row.employee_id ? 'employee ID' : 'full name'
  });
});

router.delete('/:id', requireAuth, requireRole('admin'), requireStepUp, async (req, res) => {
  if (!await actorIsOwner(req)) {
    return res.status(403).json({ error: 'owner_only',
      message: 'Only an Owner Admin can delete a staff account. Nothing was changed.' });
  }
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  const blocker = await deletionBlocker(req, row);
  if (blocker) return res.status(blocker.status).json(blocker.body);
  const expected = deletionConfirmValue(row);
  if (String((req.body || {}).confirm || '').trim() !== expected) {
    return res.status(400).json({ error: 'confirm_required',
      message: 'Type ' + (row.employee_id ? 'the employee ID ' : 'the full name ') +
        expected + ' exactly to delete this account. Nothing was changed.' });
  }
  const reasons = await staffHistory(row);
  const mode = reasons.length ? 'history_retained' : 'permanent';
  // The employee ID stays reserved forever, whichever mode applies.
  if (row.employee_id) await reservedIds.reserveId('employee', row.employee_id, {
    ownerRef: row.id, source: 'staff-deletion' });
  await db.prepare('UPDATE sessions SET revoked = 1 WHERE staff_id = ?').run(row.id);
  if (mode === 'permanent') {
    // Inbox rows are keyed by staff_id (v8.9.52): deleting this account
    // must never touch a same-name colleague's notifications. Legacy
    // pre-migration rows (staff_id NULL) are only swept when the name
    // is unique to this account, so they cannot be someone else's.
    await db.prepare(
      'DELETE FROM notification_user_state WHERE user_id = ?').run(row.id)
      .catch(() => {});
    await db.prepare(
      'DELETE FROM notifications WHERE staff_id = ? OR ' +
      '(staff_id IS NULL AND staff_name = ? AND ' +
      '(SELECT COUNT(*) FROM staff WHERE LOWER(name) = LOWER(?)) = 1)')
      .run(row.id, row.name, row.name)
      .catch(() => {});
    await db.prepare('DELETE FROM staff WHERE id = ?').run(row.id);
  } else {
    // Jacob: fresh staff list. Remove/anonymise login, contact and
    // profile details so the email can be reused for a fresh account.
    // Keep only name/employee ID/title tombstone for attribution;
    // employee ID remains reserved forever.
    await db.prepare(
      "UPDATE staff SET status = 'disabled', deleted_at = ?, deleted_by = ?, " +
      'is_owner = 0, is_builder_admin = 0, password_hash = NULL, pin_hash = ?, ' +
      'pin_expires_at = NULL, email = ?, phone = ?, department = ?, ' +
      'ward_ids = ?, notes = ?, sidebar_permissions_json = NULL, ' +
      'admin_permissions_json = NULL, mfa_secret_enc = NULL, mfa_enabled = 0, ' +
      'mfa_recovery_hashes = NULL, locked_until = NULL WHERE id = ?'
    ).run(new Date().toISOString(), req.user.name,
      bcrypt.hashSync(uuid() + uuid(), 12),
      'deleted-' + row.id + '@deleted.invalid', '', '', '[]', '', row.id);
  }
  await writeAudit(req, 'staff.deleted', {
    entity: 'staff', entityId: row.id,
    before: { name: row.name, employeeId: row.employee_id, role: row.role },
    after: { mode, historyReasons: reasons },
    note: 'Deleted staff account ' + row.name + ' (' + (row.employee_id || row.id) + ') — ' +
      (mode === 'permanent'
        ? 'permanent delete, no history; employee ID reserved forever'
        : 'account deleted and removed from Staff Accounts; old records keep name for audit/history (' +
          reasons.join(', ') + '); sign-in disabled, employee ID reserved forever')
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'privilege_change', includeActor: true,
    title: 'Staff account deleted: ' + row.name,
    body: (req.user.name || 'An Owner Admin') + ' deleted the staff account for ' +
      row.name + ' (' + (row.employee_id || row.role) + '). ' +
      (mode === 'permanent'
        ? 'The account had no history and was permanently deleted.'
        : 'The login/profile is gone; historical records keep their attribution for audit.') +
      ' The employee ID can never be reused.',
    dedupeKey: 'security:staff-deleted:' + row.id
  });
  res.json({ ok: true, mode, historyReasons: reasons,
    message: mode === 'permanent'
      ? row.name + '’s account was permanently deleted. Employee ID ' +
        (row.employee_id || '') + ' stays reserved forever.'
      : row.name + '’s account was deleted and removed from Staff Accounts. They can no longer ' +
        'sign in; old records keep their name for audit/history. Their email can be reused ' +
        'for a fresh account. Employee ID ' + (row.employee_id || '') + ' stays reserved forever.' });
});

// v8.9.44 Make Owner Admin (Jacob: two Owner Administrators).
// An existing owner promotes another active admin who has completed
// password enrolment. Jacob stays Owner Admin; the promoted admin
// becomes the second owner with full access regardless of ticks.
// Max two owners, enforced inside one transaction with actor/target
// re-read and re-validated. Target sessions are revoked so their
// next sign-in picks up Owner status; the acting owner stays signed
// in (their own privileges do not change). Temporary-PIN-only
// admins are refused: the acting owner knows that PIN, and nobody
// may PIN-reset an owner if it expires or is lost.
router.post('/:id/make-owner', requireAuth, requireRole('admin'), requireStepUp, async (req, res) => {
  if (!adminPerms.isOwner(req.user)) {
    return res.status(403).json({ error: 'owner_only',
      message: 'Only an Owner Admin can make another admin an Owner Admin.' });
  }
  if (String((req.body || {}).confirm || '') !== 'MAKE OWNER ADMIN') {
    return res.status(400).json({ error: 'confirm_required',
      message: 'Type MAKE OWNER ADMIN exactly to proceed. Nothing was changed.' });
  }
  let target = null;
  let actor = null;
  let ownerCount = 0;
  try {
    await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
    const lock = db.postgres ? ' FOR UPDATE' : '';
    actor = await db.prepare('SELECT * FROM staff WHERE id = ?' + lock).get(req.user.id);
    if (!actor || actor.role !== 'admin' || actor.status !== 'active' ||
        actor.deleted_at || !adminPerms.isOwner(actor)) {
      await db.exec('ROLLBACK');
      return res.status(403).json({ error: 'owner_only',
        message: 'Only an Owner Admin can make another admin an Owner Admin. Nothing was changed.' });
    }
    target = await db.prepare('SELECT * FROM staff WHERE id = ?' + lock).get(req.params.id);
    if (!target || target.deleted_at) {
      await db.exec('ROLLBACK');
      return res.status(404).json({ error: 'not_found',
        message: 'That staff account was not found. Nothing was changed.' });
    }
    if (target.id === actor.id || adminPerms.isOwner(target)) {
      await db.exec('ROLLBACK');
      return res.status(400).json({ error: 'already_owner',
        message: target.name + ' is already an Owner Admin. Nothing was changed.' });
    }
    if (target.role !== 'admin' || target.status !== 'active') {
      await db.exec('ROLLBACK');
      return res.status(400).json({ error: 'not_active_admin',
        message: 'Only an active admin can become an Owner Admin. Nothing was changed.' });
    }
    if (!target.password_hash) {
      await db.exec('ROLLBACK');
      return res.status(400).json({ error: 'password_setup_required',
        message: target.name + ' has not set their own password yet. ' +
          'They must sign in with their temporary PIN, set their password, ' +
          'then sign in again before they can become an Owner Admin. Nothing was changed.' });
    }
    const owners = await db.prepare(
      'SELECT id FROM staff WHERE is_owner = 1 AND status = ? AND deleted_at IS NULL' + lock
    ).all('active');
    ownerCount = owners.length;
    if (ownerCount >= 2) {
      await db.exec('ROLLBACK');
      return res.status(400).json({ error: 'two_owners_max',
        message: 'LabCore already has two Owner Administrators, which is the maximum. ' +
          'One owner must step down themselves before another admin can become an owner. Nothing was changed.' });
    }
    const promote = await db.prepare(
      'UPDATE staff SET is_owner = 1 WHERE id = ? AND role = ? AND status = ? ' +
      'AND deleted_at IS NULL AND password_hash IS NOT NULL AND is_owner = 0'
    ).run(target.id, 'admin', 'active');
    if (!promote || Number(promote.changes) !== 1) {
      throw new Error('target changed during make-owner');
    }
    const after = await db.prepare(
      'SELECT COUNT(*) AS n FROM staff WHERE is_owner = 1 AND status = ? AND deleted_at IS NULL'
    ).get('active');
    if (Number(after.n) !== ownerCount + 1 || Number(after.n) > 2) {
      throw new Error('make-owner would exceed two owners');
    }
    await db.prepare('UPDATE sessions SET revoked = 1 WHERE staff_id = ?').run(target.id);
    await db.exec('COMMIT');
    ownerCount = Number(after.n);
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    console.error('[staff] make-owner failed:', error.message);
    return res.status(500).json({ error: 'make_owner_failed',
      message: 'The admin was not made an Owner Admin. Nothing was changed — please try again.' });
  }
  await writeAudit(req, 'staff.owner_admin_granted', {
    entity: 'staff', entityId: target.id,
    before: { isOwner: false }, after: { isOwner: true, ownerCount },
    note: actor.name + ' made ' + target.name + ' an Owner Admin; both remain ' +
      'Owner Administrators with full access; ' + target.name +
      '’s sessions were revoked so their next sign-in picks up Owner status'
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'privilege_change', includeActor: true,
    title: 'New Owner Admin: ' + target.name,
    body: actor.name + ' made ' + target.name + ' an Owner Admin with complete control. ' +
      actor.name + ' remains an Owner Admin too. ' + target.name +
      ' was signed out and must sign in fresh to pick up Owner status.',
    dedupeKey: 'security:make-owner:' + target.id + ':' + new Date().toISOString().slice(0, 16)
  });
  res.json({
    ok: true, ownerId: target.id, ownerName: target.name, ownerCount,
    targetSignInRequired: true,
    message: target.name + ' is now an Owner Admin with complete control. ' +
      'You remain an Owner Admin too. ' + target.name +
      ' must sign in fresh to pick up Owner status.'
  });
});

// v8.9.44 self step-down: the ONLY way owner status is removed.
// Typed confirmation + step-up, another active owner must remain
// (never zero owners), own sessions revoked, audit + alert. The
// person stays an admin with every section ticked for support.
// There is deliberately no unilateral removal of the other owner.
router.post('/me/step-down-owner', requireAuth, requireRole('admin'), requireStepUp, async (req, res) => {
  if (!adminPerms.isOwner(req.user)) {
    return res.status(403).json({ error: 'owner_only',
      message: 'Only an Owner Admin can step down as owner.' });
  }
  if (String((req.body || {}).confirm || '') !== 'REMOVE MY OWNER ADMIN') {
    return res.status(400).json({ error: 'confirm_required',
      message: 'Type REMOVE MY OWNER ADMIN exactly to proceed. Nothing was changed.' });
  }
  let actor = null;
  try {
    await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
    const lock = db.postgres ? ' FOR UPDATE' : '';
    actor = await db.prepare('SELECT * FROM staff WHERE id = ?' + lock).get(req.user.id);
    if (!actor || actor.role !== 'admin' || actor.status !== 'active' ||
        actor.deleted_at || !adminPerms.isOwner(actor)) {
      await db.exec('ROLLBACK');
      return res.status(403).json({ error: 'owner_only',
        message: 'Only an Owner Admin can step down as owner. Nothing was changed.' });
    }
    const owners = await db.prepare(
      'SELECT id FROM staff WHERE is_owner = 1 AND status = ? AND deleted_at IS NULL' + lock
    ).all('active');
    if (owners.length < 2) {
      await db.exec('ROLLBACK');
      return res.status(400).json({ error: 'last_owner',
        message: 'You are the only Owner Admin, so you cannot step down — LabCore must always ' +
          'have at least one owner. Make another admin an Owner Admin first. Nothing was changed.' });
    }
    const demote = await db.prepare(
      'UPDATE staff SET is_owner = 0, admin_permissions_json = ? WHERE id = ? AND is_owner = 1'
    ).run(JSON.stringify(adminPerms.KEYS), actor.id);
    if (!demote || Number(demote.changes) !== 1) {
      throw new Error('owner changed during step-down');
    }
    await db.prepare('UPDATE sessions SET revoked = 1 WHERE staff_id = ?').run(actor.id);
    await db.exec('COMMIT');
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    console.error('[staff] owner step-down failed:', error.message);
    return res.status(500).json({ error: 'step_down_failed',
      message: 'You were not stepped down as owner. Nothing was changed — please try again.' });
  }
  await writeAudit(req, 'staff.owner_admin_stepped_down', {
    entity: 'staff', entityId: actor.id,
    before: { isOwner: true }, after: { isOwner: false },
    note: actor.name + ' removed their own Owner Admin status; remains an admin ' +
      'with all Admin & Management sections ticked; own sessions revoked'
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'privilege_change', includeActor: true,
    title: 'Owner Admin stepped down: ' + actor.name,
    body: actor.name + ' removed their own Owner Admin status and remains an admin ' +
      'with all Admin & Management sections ticked. They were signed out and must sign in fresh.',
    dedupeKey: 'security:owner-step-down:' + actor.id + ':' + new Date().toISOString().slice(0, 16)
  });
  res.json({
    ok: true, signInRequired: true,
    message: 'You are no longer an Owner Admin. You remain an admin with all ' +
      'Admin & Management sections ticked. Sign in fresh to continue.'
  });
});

// The old one-owner transfer is gone: it demoted the acting owner.
// No hidden path may demote an owner; use Make Owner Admin (second
// owner) or the self step-down above.
router.post('/:id/transfer-ownership', requireAuth, requireRole('admin'), async (req, res) => {
  return res.status(410).json({ error: 'transfer_removed',
    message: 'Ownership transfer has been replaced. Use “Make Owner Admin” to add a ' +
      'second Owner Admin — you remain an Owner Admin too. Nothing was changed.' });
});

module.exports = router;
