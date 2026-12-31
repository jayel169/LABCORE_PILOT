// routes/custom-roles.js — v8.9.5 custom roles (Jacob).
// Admin creates a role in Settings, ticks permissions, then assigns it to
// staff in Staff Accounts (staff.role = 'custom:<slug>').
//   GET    /api/custom-roles            list (+ assigned staff count)
//   GET    /api/custom-roles/catalogue  permission catalogue for the UI
//                                        (+ sidebar page catalogue)
// v8.9.11: a role may also carry sidebarPages (ticked sidebar hrefs,
// null = role defaults) stored in custom_roles.sidebar_pages_json.
// Members use it unless they have a per-user override
// (PUT /api/staff/:id/sidebar-permissions).
//   PUT    /api/custom-roles/admin-powers  toggle "Custom roles can get
//                                        admin powers" Yes/No (step-up)
//   POST   /api/custom-roles            create   (admin + step-up)
//   PUT    /api/custom-roles/:id        edit     (admin + step-up)
//   DELETE /api/custom-roles/:id        delete   (admin + step-up;
//                                        blocked while staff use it)
// Every write is audited. Slug is derived from the name at creation and
// never changes afterwards (staff rows point at it); renaming only
// changes the display name. Permissions are validated against the
// catalogue; admin-power permissions are grantable only while the
// facility toggle is Yes (default No), and turning it No makes existing
// admin grants dormant immediately + revokes custom-role sessions.
'use strict';

const express = require('express');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const customRoles = require('../utils/custom-roles');
const sidebarPagesUtil = require('../utils/sidebar-pages');
const securityFeatures = require('../utils/security-features');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

function shape(row, assignedCount, adminPowersEnabled) {
  const permissions = customRoles.parsePermissions(row.permissions_json);
  const hasAdminPower = customRoles.hasAdminPowerPermission(permissions);
  return {
    id: row.id,
    slug: row.slug,
    role: customRoles.CUSTOM_PREFIX + row.slug,
    name: row.name,
    description: row.description || '',
    permissions,
    // v8.9.11 ticked sidebar pages for this role (null = role defaults).
    sidebarPages: sidebarPagesUtil.parseSidebarPages(row.sidebar_pages_json),
    hasAdminPower,
    // Granted admin powers that are currently switched off (dormant).
    adminPowersDormant: hasAdminPower && !adminPowersEnabled,
    effectiveRoles: customRoles.effectiveRolesFor(permissions, { adminPowersEnabled }),
    assignedCount: assignedCount == null ? undefined : Number(assignedCount),
    createdAt: row.created_at,
    createdBy: row.created_by || '',
    updatedAt: row.updated_at,
    updatedBy: row.updated_by || ''
  };
}

async function assignedCount(slug) {
  const row = await db.prepare(
    'SELECT COUNT(*) AS n FROM staff WHERE role = ?'
  ).get(customRoles.CUSTOM_PREFIX + slug);
  return Number(row && row.n || 0);
}

function validateNameDescription(body) {
  const name = String((body && body.name) || '').trim().replace(/\s+/g, ' ');
  const description = String((body && body.description) || '').trim();
  if (name.length < 2 || name.length > 60) {
    return { error: 'invalid_name', message: 'Role name must be 2–60 characters.' };
  }
  if (!/[A-Za-z0-9]/.test(name)) {
    return { error: 'invalid_name', message: 'Role name must contain letters or numbers.' };
  }
  // A custom role must not masquerade as a standard/admin role.
  const reserved = ['admin', 'administrator', 'receptionist', 'scientist',
    'lab scientist', 'lab_manager', 'lab manager', 'radiographer', 'radiologist', 'sonographer',
    'billing', 'doctor', 'nurse', 'pharmacist'];
  if (reserved.includes(name.toLowerCase())) {
    return {
      error: 'reserved_name',
      message: '"' + name + '" is a standard role name. Choose a different name, e.g. "' + name + ' Assistant".'
    };
  }
  if (description.length > 300) {
    return { error: 'invalid_description', message: 'Description must be 300 characters or less.' };
  }
  return { name, description };
}

router.get('/catalogue', async (req, res) => {
  const adminPowersEnabled = await customRoles.getAdminPowersEnabled(db);
  res.json({
    adminPowersEnabled,
    groups: customRoles.catalogueForClient({ adminPowersEnabled }),
    // Sidebar tick-box catalogue for the role editor (grouped + flat).
    sidebarGroups: sidebarPagesUtil.catalogueForClient(),
    sidebarPages: sidebarPagesUtil.SIDEBAR_PAGES
  });
});

// Toggle: "Custom roles can get admin powers: Yes/No" (default No).
// Admin-only (router gate) + step-up + audit. Turning it No strips admin
// effectiveness immediately (effective roles are loaded per request),
// keeps existing grants dormant, and revokes custom-role sessions so
// affected staff sign in again under the reduced powers.
router.put('/admin-powers', requireStepUp, async (req, res) => {
  const body = req.body || {};
  if (typeof body.enabled !== 'boolean') {
    return res.status(400).json({
      error: 'invalid_toggle',
      message: 'Send { "enabled": true } for Yes or { "enabled": false } for No.'
    });
  }
  if (!await securityFeatures.requireSensitiveApproval(req, res, {
    kind: 'permission_change', title: 'Custom-role admin powers: ' + (body.enabled ? 'YES' : 'NO')
  })) return;
  const before = await customRoles.getAdminPowersEnabled(db);
  const enabled = await customRoles.setAdminPowersEnabled(db, body.enabled);
  let revokedSessions = 0;
  if (!enabled && before) {
    const result = await db.prepare(`
      UPDATE sessions SET revoked = 1
      WHERE revoked = 0 AND staff_id IN (
        SELECT id FROM staff WHERE role LIKE 'custom:%')
    `).run();
    revokedSessions = Number(result && result.changes || 0);
  }
  await writeAudit(req, 'custom_roles.admin_powers_toggled', {
    entity: 'facility-settings', entityId: 'customRolesAdminPowers',
    before: { customRolesAdminPowers: before },
    after: { customRolesAdminPowers: enabled },
    note: 'Custom roles can get admin powers: ' + (enabled ? 'YES' : 'NO') +
      (enabled
        ? ' — admin-power permissions are now grantable and any role holding one is a full administrator.'
        : ' — admin-power permissions are hidden/blocked, existing grants are dormant, ' +
          revokedSessions + ' custom-role session(s) revoked.')
  });
  res.json({
    ok: true, adminPowersEnabled: enabled, revokedSessions,
    warning: enabled
      ? 'Admin powers are ON for custom roles. Ticking ANY admin power makes that role a FULL administrator at every admin gate.'
      : 'Admin powers are OFF for custom roles. Existing admin grants are dormant and custom-role staff were signed out.'
  });
});

router.get('/', async (req, res) => {
  const rows = await db.prepare(
    'SELECT * FROM custom_roles ORDER BY name ASC'
  ).all();
  const counts = await db.prepare(
    "SELECT role, COUNT(*) AS n FROM staff WHERE role LIKE 'custom:%' GROUP BY role"
  ).all();
  const byRole = new Map(counts.map(c => [c.role, Number(c.n)]));
  const adminPowersEnabled = await customRoles.getAdminPowersEnabled(db);
  res.json({
    adminPowersEnabled,
    roles: rows.map(r => shape(r, byRole.get(customRoles.CUSTOM_PREFIX + r.slug) || 0, adminPowersEnabled))
  });
});

router.post('/', requireStepUp, async (req, res) => {
  const body = req.body || {};
  const valid = validateNameDescription(body);
  if (valid.error) return res.status(400).json(valid);
  const adminPowersEnabled = await customRoles.getAdminPowersEnabled(db);
  const perms = customRoles.validatePermissions(body.permissions,
    { allowAdminPowers: adminPowersEnabled });
  if (perms.error) return res.status(400).json(perms);
  const sidebar = sidebarPagesUtil.validateSidebarPages(
    'sidebarPages' in body ? body.sidebarPages : null);
  if (sidebar.error) return res.status(400).json(sidebar);

  const slug = customRoles.slugify(valid.name);
  if (!slug) {
    return res.status(400).json({
      error: 'invalid_name', message: 'Role name must contain letters or numbers.'
    });
  }
  const clash = await db.prepare(
    'SELECT id, name FROM custom_roles WHERE slug = ? OR LOWER(name) = LOWER(?)'
  ).get(slug, valid.name);
  if (clash) {
    return res.status(409).json({
      error: 'role_exists',
      message: 'A custom role called "' + clash.name + '" already exists. Edit that one instead.'
    });
  }

  if (!await securityFeatures.requireSensitiveApproval(req, res, {
    kind: 'role_change', title: 'Custom role created: ' + valid.name
  })) return;
  const now = new Date().toISOString();
  const id = uuid();
  await db.prepare(`
    INSERT INTO custom_roles (id, slug, name, description, permissions_json,
                              sidebar_pages_json,
                              created_at, created_by, updated_at, updated_by)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(id, slug, valid.name, valid.description, JSON.stringify(perms.permissions),
    sidebar.sidebarPages == null ? null : JSON.stringify(sidebar.sidebarPages),
    now, req.user.name, now, req.user.name);

  await writeAudit(req, 'custom_role.created', {
    entity: 'custom_role', entityId: id,
    after: { name: valid.name, slug, permissions: perms.permissions, sidebarPages: sidebar.sidebarPages },
    note: 'Created custom role "' + valid.name + '" (' +
      perms.permissions.length + ' permission(s): ' +
      (perms.permissions.join(', ') || 'none') + '; sidebar: ' +
      (sidebar.sidebarPages == null ? 'role defaults'
        : sidebar.sidebarPages.length + ' page(s) ticked') + ')'
  });
  await securityFeatures.alertAdmins(req, { kind: 'privilege_change', includeActor: true,
    title: 'Custom role created: ' + valid.name,
    body: (req.user.name || 'An admin') + ' created the custom role "' + valid.name + '".',
    dedupeKey: 'security:custom-role-created:' + id });
  const row = await db.prepare('SELECT * FROM custom_roles WHERE id = ?').get(id);
  res.status(201).json(shape(row, 0, adminPowersEnabled));
});

router.put('/:id', requireStepUp, async (req, res) => {
  const row = await db.prepare(
    'SELECT * FROM custom_roles WHERE id = ? OR slug = ?'
  ).get(req.params.id, req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found', message: 'Custom role not found.' });

  const body = req.body || {};
  const valid = validateNameDescription({
    name: body.name == null ? row.name : body.name,
    description: body.description == null ? row.description : body.description
  });
  if (valid.error) return res.status(400).json(valid);
  const adminPowersEnabled = await customRoles.getAdminPowersEnabled(db);
  const existingPerms = customRoles.parsePermissions(row.permissions_json);
  let requested = body.permissions == null ? existingPerms : body.permissions;
  if (!adminPowersEnabled && Array.isArray(requested)) {
    // Editor hides admin powers while the toggle is No, so a normal edit
    // omits them. Preserve dormant grants instead of silently dropping
    // them; explicitly sending an admin power while off is still rejected
    // by validatePermissions below only when it is a NEW grant... in fact
    // any admin power in the payload is rejected, so strip the ones that
    // are already stored (dormant) before validating, then re-add them.
    const dormant = existingPerms.filter(id =>
      customRoles.PERMISSION_BY_ID.get(id).adminPower);
    const sentAdmin = requested.map(x => String(x || '').trim()).filter(id =>
      customRoles.PERMISSION_BY_ID.has(id) &&
      customRoles.PERMISSION_BY_ID.get(id).adminPower);
    const newAdmin = sentAdmin.filter(id => !dormant.includes(id));
    if (newAdmin.length) {
      const rejected = customRoles.validatePermissions(newAdmin,
        { allowAdminPowers: false });
      return res.status(400).json(rejected);
    }
    requested = requested.filter(id => !sentAdmin.includes(String(id || '').trim()))
      .concat(dormant);
  }
  // New admin grants while off were rejected above; dormant ones already
  // stored are allowed through so they survive a normal edit.
  const perms = customRoles.validatePermissions(requested,
    { allowAdminPowers: true });
  if (perms.error) return res.status(400).json(perms);
  // Sidebar ticks: omitted = keep the stored list; explicit null =
  // clear to role defaults; array = tick exactly those pages.
  const sidebar = 'sidebarPages' in body
    ? sidebarPagesUtil.validateSidebarPages(body.sidebarPages)
    : { sidebarPages: sidebarPagesUtil.parseSidebarPages(row.sidebar_pages_json) };
  if (sidebar.error) return res.status(400).json(sidebar);

  const clash = await db.prepare(
    'SELECT id, name FROM custom_roles WHERE LOWER(name) = LOWER(?) AND id != ?'
  ).get(valid.name, row.id);
  if (clash) {
    return res.status(409).json({
      error: 'role_exists',
      message: 'Another custom role is already called "' + clash.name + '".'
    });
  }

  if (!await securityFeatures.requireSensitiveApproval(req, res, {
    kind: 'role_change', title: 'Custom role updated: ' + valid.name
  })) return;
  const now = new Date().toISOString();
  await db.prepare(`
    UPDATE custom_roles SET name = ?, description = ?, permissions_json = ?,
                            sidebar_pages_json = ?,
                            updated_at = ?, updated_by = ?
    WHERE id = ?
  `).run(valid.name, valid.description, JSON.stringify(perms.permissions),
    sidebar.sidebarPages == null ? null : JSON.stringify(sidebar.sidebarPages),
    now, req.user.name, row.id);

  await writeAudit(req, 'custom_role.updated', {
    entity: 'custom_role', entityId: row.id,
    before: { name: row.name, permissions: customRoles.parsePermissions(row.permissions_json),
      sidebarPages: sidebarPagesUtil.parseSidebarPages(row.sidebar_pages_json) },
    after: { name: valid.name, permissions: perms.permissions, sidebarPages: sidebar.sidebarPages },
    note: 'Updated custom role "' + valid.name + '" (' +
      perms.permissions.length + ' permission(s): ' +
      (perms.permissions.join(', ') || 'none') + '; sidebar: ' +
      (sidebar.sidebarPages == null ? 'role defaults'
        : sidebar.sidebarPages.length + ' page(s) ticked') +
      '). Applies to assigned staff immediately.'
  });
  await securityFeatures.alertAdmins(req, { kind: 'privilege_change', includeActor: true,
    title: 'Custom role updated: ' + valid.name,
    body: (req.user.name || 'An admin') + ' updated the custom role "' + valid.name + '". It applies to assigned staff immediately.',
    dedupeKey: 'security:custom-role-updated:' + row.id + ':' + new Date().toISOString().slice(0, 16) });
  const fresh = await db.prepare('SELECT * FROM custom_roles WHERE id = ?').get(row.id);
  res.json(shape(fresh, await assignedCount(row.slug), adminPowersEnabled));
});

router.delete('/:id', requireStepUp, async (req, res) => {
  const row = await db.prepare(
    'SELECT * FROM custom_roles WHERE id = ? OR slug = ?'
  ).get(req.params.id, req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found', message: 'Custom role not found.' });

  const inUse = await assignedCount(row.slug);
  if (inUse > 0) {
    const names = await db.prepare(
      'SELECT name FROM staff WHERE role = ? ORDER BY name LIMIT 10'
    ).all(customRoles.CUSTOM_PREFIX + row.slug);
    return res.status(409).json({
      error: 'role_in_use',
      message: '"' + row.name + '" is assigned to ' + inUse + ' staff account(s) (' +
        names.map(n => n.name).join(', ') + (inUse > names.length ? ', …' : '') +
        '). Reassign them to another role in Staff Accounts first, then delete this role.',
      assignedCount: inUse
    });
  }

  if (!await securityFeatures.requireSensitiveApproval(req, res, {
    kind: 'role_change', title: 'Custom role deleted: ' + row.name
  })) return;
  await db.prepare('DELETE FROM custom_roles WHERE id = ?').run(row.id);
  await writeAudit(req, 'custom_role.deleted', {
    entity: 'custom_role', entityId: row.id,
    before: { name: row.name, slug: row.slug,
      permissions: customRoles.parsePermissions(row.permissions_json),
      sidebarPages: sidebarPagesUtil.parseSidebarPages(row.sidebar_pages_json) },
    note: 'Deleted custom role "' + row.name + '"'
  });
  await securityFeatures.alertAdmins(req, { kind: 'privilege_change', includeActor: true,
    title: 'Custom role deleted: ' + row.name,
    body: (req.user.name || 'An admin') + ' deleted the custom role "' + row.name + '".',
    dedupeKey: 'security:custom-role-deleted:' + row.id });
  res.json({ ok: true });
});

module.exports = router;
