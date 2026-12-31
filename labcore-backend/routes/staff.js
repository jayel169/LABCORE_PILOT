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
const securityFeatures = require('../utils/security-features');
const adminPerms = require('../utils/admin-permissions');
const professionalTitle = require('../utils/professional-title');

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
    // v8.9.34: stored title (null = role default, '' = cleared) plus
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
    adminPermissions: adminPerms.permissionsFor(r),
    delegatedAdmin: r.role === 'admin' && !adminPerms.isOwner(r)
  };
}

// v8.9.6: employee IDs are server-allocated from the monotonic
// id_sequences series (utils/reserved-ids.js) and permanently reserved.
// The old max(existing)+1 reused the number of a hard-deleted staff
// member; now a deleted employee's ID is a tombstone forever. The
// historical floor (first auto ID after EMP-00123) is preserved.
async function nextEmployeeId(ownerRef) {
  const allocated = await reservedIds.allocateId('employee', {
    floor: 123, ownerRef: ownerRef || null, source: 'staff-creation'
  });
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

// v8.9.23 owner protection + delegated grant rules.
function ownerProtected(req, res, row) {
  if (row && adminPerms.isOwner(row) && !adminPerms.isOwner(req.user)) {
    res.status(403).json({ error: 'owner_protected',
      message: 'The owner admin cannot be changed, restricted, deactivated, deleted or password-reset by another admin.' });
    return true;
  }
  return false;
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
  const rows = await db.prepare('SELECT * FROM staff ORDER BY name').all();
  const info = await customRoleInfo();
  res.json(rows.map(r => rowToStaff(r, info.names.get(r.role), info.sidebarByRole.get(r.role))));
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
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;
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
    WHERE status = 'active' AND (role IN ('sonographer', 'radiographer', 'radiologist')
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
  if (!/^\d{6,12}$/.test(String(p.pin))) return res.status(400).json({ error: 'temporary PIN must contain 6-12 digits' });
  const email = String(p.email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'invalid_email' });
  const existing = await db.prepare('SELECT id FROM staff WHERE LOWER(email)=?').get(email);
  if (existing) return res.status(409).json({ error: 'email_taken' });
  const id = uuid();
  let employeeId = String(p.employeeId || '').trim();
  if (employeeId) {
    if (await db.prepare('SELECT id FROM staff WHERE employee_id = ?').get(employeeId)) {
      return res.status(409).json({ error: 'employee_id_taken' });
    }
    // A supplied ID that was issued before (e.g. to a deleted staff
    // member) can never be reused.
    try {
      await reservedIds.reserveOrConflict('employee', employeeId, {
        ownerRef: id, source: 'staff-creation' });
    } catch (e) {
      if (e.status === 409) return res.status(409).json({ error: 'employee_id_taken',
        message: e.message, entityType: 'employee', entityId: employeeId });
      throw e;
    }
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
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;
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
  const existing = await db.prepare('SELECT id FROM staff WHERE LOWER(email)=? AND id!=?').get(email, id);
  if (existing) return res.status(409).json({ error: 'email_taken' });
  if (p.employeeId != null) {
    const employeeId = String(p.employeeId).trim();
    const existingEmployee = await db.prepare(
      'SELECT id FROM staff WHERE employee_id=? AND id!=?'
    ).get(employeeId, id);
    if (!employeeId || existingEmployee) return res.status(409).json({ error: 'employee_id_taken' });
    if (employeeId !== row.employee_id) {
      try {
        await reservedIds.reserveOrConflict('employee', employeeId, {
          ownerRef: id, source: 'staff-update' });
      } catch (e) {
        if (e.status === 409) return res.status(409).json({ error: 'employee_id_taken',
          message: e.message, entityType: 'employee', entityId: employeeId });
        throw e;
      }
    } else {
      await reservedIds.reserveId('employee', employeeId, {
        ownerRef: id, source: 'staff-update' });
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
  if (!/^\d{6,12}$/.test(String(newPin || ''))) {
    return res.status(400).json({ error: 'temporary PIN must contain 6-12 digits' });
  }
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;
  const hash = bcrypt.hashSync(String(newPin), 12);
  if (row.role === 'admin' && row.id !== req.user.id) {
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
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;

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
  if (!row) return res.status(404).json({ error: 'not_found' });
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

router.delete('/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (ownerProtected(req, res, row)) return;
  if (row.id === req.user.id) return res.status(400).json({ error: 'cannot_delete_self' });
  if (row.role === 'admin' && row.status === 'active') {
    const others = await db.prepare(
      "SELECT COUNT(*) AS n FROM staff WHERE role='admin' AND status='active' AND id != ?").get(row.id);
    if (Number(others.n) === 0) return res.status(400).json({ error: 'last_admin' });
  }
  if ((row.login_count || 0) > 0) return res.status(400).json({ error: 'has_history' });
  if (row.role === 'admin') {
    let stepped = false;
    await requireStepUp(req, res, () => { stepped = true; });
    if (!stepped) return;
    if (!await securityFeatures.requireSensitiveApproval(req, res, {
      kind: 'role_change', title: 'Admin deleted: ' + row.name, detail: 'Staff ' + row.id
    })) return;
  }
  // The employee ID stays reserved forever, even though the row goes.
  if (row.employee_id) await reservedIds.reserveId('employee', row.employee_id, {
    ownerRef: row.id, source: 'staff-deletion' });
  await db.prepare('DELETE FROM staff WHERE id = ?').run(req.params.id);
  await writeAudit(req, 'staff.deleted', { entity: 'staff', entityId: req.params.id, note: 'Deleted ' + row.name });
  res.json({ ok: true });
});

// v8.9.23 transfer ownership: owner only, step-up, audit + alert. The
// previous owner becomes a delegated admin with every section ticked.
router.post('/:id/transfer-ownership', requireAuth, requireRole('admin'), requireStepUp, async (req, res) => {
  if (!adminPerms.isOwner(req.user)) {
    return res.status(403).json({ error: 'owner_only',
      message: 'Only the owner admin can transfer ownership.' });
  }
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (row.id === req.user.id) {
    return res.status(400).json({ error: 'already_owner', message: 'You are already the owner.' });
  }
  if (row.role !== 'admin' || row.status !== 'active') {
    return res.status(400).json({ error: 'not_active_admin',
      message: 'Ownership can only move to an active admin.' });
  }
  if (String((req.body || {}).confirm || '') !== 'TRANSFER OWNERSHIP') {
    return res.status(400).json({ error: 'confirm_required',
      message: 'Send { "confirm": "TRANSFER OWNERSHIP" } to proceed.' });
  }
  await db.prepare(
    'UPDATE staff SET is_owner = 0, admin_permissions_json = ? WHERE id = ?'
  ).run(JSON.stringify(adminPerms.KEYS), req.user.id);
  await db.prepare('UPDATE staff SET is_owner = 1 WHERE id = ?').run(row.id);
  await db.prepare('UPDATE sessions SET revoked = 1 WHERE staff_id IN (?, ?)')
    .run(req.user.id, row.id);
  await writeAudit(req, 'staff.ownership_transferred', {
    entity: 'staff', entityId: row.id,
    before: { owner: req.user.name }, after: { owner: row.name },
    note: 'Ownership transferred from ' + req.user.name + ' to ' + row.name
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'privilege_change', includeActor: true,
    title: 'Ownership transferred to ' + row.name,
    body: req.user.name + ' transferred owner-admin ownership to ' + row.name +
      '. Both were signed out and must sign in fresh.',
    dedupeKey: 'security:ownership-transfer:' + row.id + ':' + new Date().toISOString().slice(0, 16)
  });
  res.json({ ok: true, ownerId: row.id, ownerName: row.name });
});

module.exports = router;