// v895-custom-roles.test.js — v8.9.5 custom roles (Jacob).
// Admin creates a role in Settings, ticks permissions, assigns it to
// staff (staff.role='custom:<slug>'). Permissions map to effective base
// roles; admin gates pass ONLY when the facility toggle "Custom roles
// can get admin powers" is Yes AND the role holds an admin-power
// permission. Turning the toggle No strips admin effectiveness at once,
// keeps grants dormant and revokes custom-role sessions.
//
// The auth stub replaces ONLY requireAuth (identity from headers, then
// the real attachCustomRole loads permissions from the DB). requireRole
// and requireStepUp are the REAL middleware, so gate behaviour under
// test is production behaviour. Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v895-roles-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v895-roles.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

const db = require('../db');
const customRoles = require('../utils/custom-roles');
const realAuth = require('../middleware/auth');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    async requireAuth(req, _res, next) {
      req.user = {
        id: req.get('x-test-user') || 'test-admin',
        name: req.get('x-test-name') || 'Test Admin (Demo)',
        role: req.get('x-test-role') || 'admin',
        department: req.get('x-test-department') || ''
      };
      req.sessionStepUpAt = req.get('x-step-up') === '1'
        ? new Date().toISOString() : null;
      await customRoles.attachCustomRole(db, req.user);
      next();
    }
  })
};

const app = express();
app.use(express.json());
app.use('/api/custom-roles', require('../routes/custom-roles'));
app.use('/api/staff', require('../routes/staff'));
app.use('/api/patients', require('../routes/patients'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api/qc', require('../routes/qc'));
app.use('/api/settings', require('../routes/settings'));
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/dicom', require('../routes/dicom'));
app.use('/api', require('../routes/misc')); // prices

let server; let baseUrl;
async function request(method, route, { role = 'admin', user, name, body, stepUp, department } = {}) {
  const headers = { 'x-test-role': role, 'x-test-user': user || 'test-' + role };
  if (name) headers['x-test-name'] = name;
  if (stepUp) headers['x-step-up'] = '1';
  if (department) headers['x-test-department'] = department;
  let payload;
  if (body != null) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const response = await fetch(baseUrl + route, { method, headers, body: payload });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) {}
  return { status: response.status, body: parsed };
}

const ADMIN = { role: 'admin', user: 'test-admin', name: 'Test Admin (Demo)' };
const FRONT_DESK = {
  role: 'custom:front-desk-assistant',
  user: 'staff-front-desk-895', name: 'Fafa Front Desk (Demo)'
};
let frontDeskRoleId;
let frontDeskStaffId;

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre', currency: 'GHS' }));
  await db.prepare(`INSERT INTO staff (id, name, role, phone, pin_hash, status, created_at)
    VALUES ('test-admin', 'Test Admin (Demo)', 'admin', '', 'x', 'active', ?)`).run(now);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('unit: permission mapping, slug, admin-power validation', () => {
  assert.equal(customRoles.slugify('Front Desk Assistant!'), 'front-desk-assistant');
  assert.deepEqual(
    customRoles.effectiveRolesFor(['patients.view', 'billing.payments']),
    ['receptionist', 'billing']);
  assert.deepEqual(customRoles.effectiveRolesFor(['imaging.view']), ['radiologist']);
  // Admin power is dormant unless the toggle is on.
  assert.deepEqual(customRoles.effectiveRolesFor(['admin.staff', 'patients.view']),
    ['receptionist']);
  assert.deepEqual(
    customRoles.effectiveRolesFor(['admin.staff'], { adminPowersEnabled: true }),
    ['admin']);
  // Unknown + admin permissions rejected while toggle off; allowed when on.
  assert.equal(customRoles.validatePermissions(['admin']).error, 'unknown_permission');
  assert.equal(customRoles.validatePermissions(['security.full']).error, 'unknown_permission');
  assert.equal(customRoles.validatePermissions(['admin.staff']).error, 'admin_powers_disabled');
  assert.deepEqual(
    customRoles.validatePermissions(['admin.staff'], { allowAdminPowers: true }).permissions,
    ['admin.staff']);
  // Catalogue hides admin powers while off, shows them while on.
  const off = JSON.stringify(customRoles.catalogueForClient());
  assert.ok(!off.includes('admin.staff'), 'admin powers hidden when toggle off');
  const on = JSON.stringify(customRoles.catalogueForClient({ adminPowersEnabled: true }));
  assert.ok(on.includes('admin.staff'), 'admin powers shown when toggle on');
});

test('schema: custom_roles table migrated', async () => {
  const cols = (await db.prepare('PRAGMA table_info(custom_roles)').all()).map(c => c.name);
  for (const col of ['id', 'slug', 'name', 'description', 'permissions_json',
    'created_at', 'created_by', 'updated_at', 'updated_by']) {
    assert.ok(cols.includes(col), 'column ' + col);
  }
});

test('CRUD gates: non-admin 403, admin without step-up 403, catalogue hides admin powers', async () => {
  let r = await request('GET', '/custom-roles', { role: 'receptionist' });
  assert.equal(r.status, 403, 'receptionist cannot list custom roles');
  r = await request('POST', '/custom-roles', {
    ...ADMIN, body: { name: 'Front Desk Assistant', permissions: ['patients.view'] }
  });
  assert.equal(r.status, 403, 'create needs step-up');
  assert.equal(r.body.error, 'step_up_required');
  r = await request('GET', '/custom-roles/catalogue', { ...ADMIN });
  assert.equal(r.status, 200);
  assert.equal(r.body.adminPowersEnabled, false, 'toggle defaults to No');
  assert.ok(!JSON.stringify(r.body).includes('admin.staff'));
  const groups = r.body.groups.map(g => g.group);
  for (const g of ['Patients', 'Laboratory', 'Imaging', 'Billing', 'Prices',
    'Stock', 'Reports', 'Settings (limited)']) {
    assert.ok(groups.includes(g), 'catalogue group ' + g);
  }
});

test('create Front Desk Assistant (patients+billing); bad grants rejected', async () => {
  let r = await request('POST', '/custom-roles', {
    ...ADMIN, stepUp: true,
    body: { name: 'Front Desk Assistant', permissions: ['admin.staff'] }
  });
  assert.equal(r.status, 400, 'admin power rejected while toggle off');
  assert.equal(r.body.error, 'admin_powers_disabled');

  r = await request('POST', '/custom-roles', {
    ...ADMIN, stepUp: true,
    body: { name: 'Front Desk Assistant', permissions: ['patients.view', 'delete.everything'] }
  });
  assert.equal(r.status, 400, 'unknown permission rejected');
  assert.equal(r.body.error, 'unknown_permission');

  r = await request('POST', '/custom-roles', {
    ...ADMIN, stepUp: true,
    body: {
      name: 'Front Desk Assistant',
      description: 'Registration and payments desk (demo)',
      permissions: ['patients.view', 'patients.register', 'billing.view', 'billing.payments']
    }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  frontDeskRoleId = r.body.id;
  assert.equal(r.body.slug, 'front-desk-assistant');
  assert.equal(r.body.role, 'custom:front-desk-assistant');
  assert.deepEqual(r.body.effectiveRoles, ['receptionist', 'billing']);
  assert.equal(r.body.assignedCount, 0);

  r = await request('POST', '/custom-roles', {
    ...ADMIN, stepUp: true,
    body: { name: 'Front Desk Assistant', permissions: [] }
  });
  assert.equal(r.status, 409, 'duplicate name/slug blocked');
});

test('assign to staff: roleLabel shown, not legacy', async () => {
  let r = await request('POST', '/staff', {
    ...ADMIN,
    body: {
      name: 'Fafa Front Desk (Demo)', role: 'custom:front-desk-assistant',
      email: 'fafa.demo@example.com', pin: '583941', department: 'Reception'
    }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  frontDeskStaffId = r.body.id;
  assert.equal(r.body.roleLabel, 'Front Desk Assistant');
  assert.equal(r.body.customRoleName, 'Front Desk Assistant');
  assert.equal(r.body.legacyRole, false);

  r = await request('POST', '/staff', {
    ...ADMIN,
    body: {
      name: 'No Role (Demo)', role: 'custom:does-not-exist',
      email: 'norole.demo@example.com', pin: '583941'
    }
  });
  assert.equal(r.status, 400, 'nonexistent custom role refused');

  r = await request('GET', '/staff', { ...ADMIN });
  const me = r.body.find(s => s.id === frontDeskStaffId);
  assert.equal(me.roleLabel, 'Front Desk Assistant');
  assert.equal(me.legacyRole, false);
});

test('gated routes: patients+billing pass, lab 403, admin gate 403', async () => {
  const asFrontDesk = { ...FRONT_DESK, user: frontDeskStaffId };
  let r = await request('GET', '/patients', asFrontDesk);
  assert.equal(r.status, 200, 'patients list passes');
  r = await request('POST', '/patients', {
    ...asFrontDesk,
    body: { id: 'PAT-V895-1', fullName: 'Efua Mensah (Demo)', dob: '1990-05-01', sex: 'Female', encounters: [] }
  });
  assert.ok([200, 201].includes(r.status), 'patient register passes: ' + JSON.stringify(r.body).slice(0, 200));
  r = await request('GET', '/billing/payments', asFrontDesk);
  assert.equal(r.status, 200, 'billing payments passes');
  r = await request('GET', '/qc/controls', asFrontDesk);
  assert.equal(r.status, 403, 'lab QC blocked (no lab permission)');
  r = await request('GET', '/staff', asFrontDesk);
  assert.equal(r.status, 403, 'admin-only staff list blocked');
  r = await request('GET', '/custom-roles', asFrontDesk);
  assert.equal(r.status, 403, 'admin-only custom roles blocked');
  r = await request('DELETE', '/patients/PAT-V895-1', { ...asFrontDesk, body: { reason: 'demo' } });
  assert.equal(r.status, 403, 'custom role cannot delete');
  assert.equal(r.body.error, 'custom_role_cannot_delete');
});

test('delete blocked while staff assigned', async () => {
  const r = await request('DELETE', '/custom-roles/' + frontDeskRoleId,
    { ...ADMIN, stepUp: true });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'role_in_use');
  assert.match(r.body.message, /Reassign them/);
});

test('imaging view-only: cannot upload DICOM or write reports', async () => {
  let r = await request('POST', '/custom-roles', {
    ...ADMIN, stepUp: true,
    body: { name: 'Imaging Viewer', permissions: ['imaging.view'] }
  });
  assert.equal(r.status, 201);
  const viewer = { role: 'custom:imaging-viewer', user: 'staff-viewer-895', name: 'Vera Viewer (Demo)' };
  r = await request('POST', '/dicom/upload', { ...viewer, body: {} });
  assert.equal(r.status, 403, 'view-only DICOM upload blocked');
  r = await request('PUT', '/imaging/studies/IMG-NONE/report-draft',
    { ...viewer, body: { findings: 'x' } });
  assert.equal(r.status, 403, 'view-only report blocked');
  assert.match(r.body.message, /does not include writing imaging reports/);
  r = await request('POST', '/imaging/studies/IMG-NONE/claim', viewer);
  assert.equal(r.status, 403, 'view-only claim blocked');
});

test('prices.edit no longer writes prices (v8.9.8); settings.edit_limited bounded', async () => {
  let r = await request('POST', '/custom-roles', {
    ...ADMIN, stepUp: true,
    body: { name: 'Price And Contact Helper', permissions: ['prices.edit', 'settings.edit_limited'] }
  });
  assert.equal(r.status, 201);
  const helper = { role: 'custom:price-and-contact-helper', user: 'staff-helper-895', name: 'Hana Helper (Demo)' };
  r = await request('PUT', '/prices/labTests/FBC-DEMO', { ...helper, body: { price: 55, name: 'FBC (Demo)' } });
  assert.equal(r.status, 403, 'custom prices.edit superseded — admin/receptionist only');
  r = await request('PUT', '/prices/services/CONSULT-DEMO', { ...helper, body: { price: 99 } });
  assert.equal(r.status, 403, 'service price stays admin/receptionist-only');
  r = await request('DELETE', '/prices/labTests/FBC-DEMO', helper);
  assert.equal(r.status, 403, 'custom role cannot delete prices');

  r = await request('PUT', '/settings', {
    ...helper, body: { phonePrimary: '+233 000 000 000', currency: 'USD', customRolesAdminPowers: true }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.equal(r.body.limited, true);
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
  const settings = JSON.parse(row.value);
  assert.equal(settings.phonePrimary, '+233 000 000 000');
  assert.equal(settings.currency, 'GHS', 'workflow keys not applied for limited role');
  assert.notEqual(settings.customRolesAdminPowers, true, 'toggle not flipped by limited save');
});

test('admin-powers toggle: on allows grant + admin gate; off strips + revokes sessions', async () => {
  // Toggle needs step-up.
  let r = await request('PUT', '/custom-roles/admin-powers',
    { ...ADMIN, body: { enabled: true } });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'step_up_required');

  r = await request('PUT', '/custom-roles/admin-powers',
    { ...ADMIN, stepUp: true, body: { enabled: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.adminPowersEnabled, true);
  assert.match(r.body.warning, /FULL administrator/);

  r = await request('GET', '/custom-roles/catalogue', { ...ADMIN });
  assert.equal(r.body.adminPowersEnabled, true);
  assert.ok(JSON.stringify(r.body).includes('admin.staff'), 'admin powers now shown');

  // Grant an admin power to Front Desk Assistant (edit, step-up).
  r = await request('PUT', '/custom-roles/' + frontDeskRoleId, {
    ...ADMIN, stepUp: true,
    body: {
      name: 'Front Desk Assistant',
      permissions: ['patients.view', 'patients.register', 'billing.view', 'billing.payments', 'admin.staff']
    }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.hasAdminPower, true);
  assert.ok(r.body.effectiveRoles.includes('admin'));

  // Admin gate now passes for the custom user.
  const asFrontDesk = { ...FRONT_DESK, user: frontDeskStaffId };
  r = await request('GET', '/staff', asFrontDesk);
  assert.equal(r.status, 200, 'admin gate passes with toggle Yes + admin power');
  r = await request('GET', '/custom-roles', asFrontDesk);
  assert.equal(r.status, 200);

  // Assigning an admin-power custom role needs step-up, like creating an admin.
  r = await request('POST', '/staff', {
    ...ADMIN,
    body: {
      name: 'Second Desk (Demo)', role: 'custom:front-desk-assistant',
      email: 'second.demo@example.com', pin: '583941'
    }
  });
  assert.equal(r.status, 403, 'assigning admin-power role needs step-up');
  assert.equal(r.body.error, 'step_up_required');

  // Seed a live session for the custom staff, then switch toggle OFF.
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO sessions (token, staff_id, issued_at, expires_at, revoked)
    VALUES ('v895-session-hash', ?, ?, ?, 0)`)
    .run(frontDeskStaffId, now, new Date(Date.now() + 3600000).toISOString());

  r = await request('PUT', '/custom-roles/admin-powers',
    { ...ADMIN, stepUp: true, body: { enabled: false } });
  assert.equal(r.status, 200);
  assert.equal(r.body.adminPowersEnabled, false);
  assert.ok(r.body.revokedSessions >= 1, 'custom sessions revoked on toggle off');
  const session = await db.prepare(
    "SELECT revoked FROM sessions WHERE token = 'v895-session-hash'").get();
  assert.equal(Number(session.revoked), 1);

  // Admin gate blocked again immediately; grant is dormant, not deleted.
  r = await request('GET', '/staff', asFrontDesk);
  assert.equal(r.status, 403, 'admin gate 403 again after toggle off');
  r = await request('GET', '/custom-roles', { ...ADMIN });
  assert.equal(r.body.adminPowersEnabled, false);
  const role = r.body.roles.find(x => x.id === frontDeskRoleId);
  assert.equal(role.hasAdminPower, true);
  assert.equal(role.adminPowersDormant, true);
  assert.ok(!role.effectiveRoles.includes('admin'));
  assert.ok(role.permissions.includes('admin.staff'), 'dormant grant kept');

  // New admin grants rejected again; normal edit preserves dormant grant.
  r = await request('POST', '/custom-roles', {
    ...ADMIN, stepUp: true,
    body: { name: 'Sneaky Admin', permissions: ['admin.backup'] }
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'admin_powers_disabled');
  r = await request('PUT', '/custom-roles/' + frontDeskRoleId, {
    ...ADMIN, stepUp: true,
    body: {
      name: 'Front Desk Assistant',
      description: 'Edited while admin powers off (demo)',
      permissions: ['patients.view', 'patients.register', 'billing.view', 'billing.payments']
    }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.ok(r.body.permissions.includes('admin.staff'), 'dormant grant survives normal edit');
  assert.equal(r.body.adminPowersDormant, true);

  // Audit trail covers toggle + role writes.
  const events = (await db.prepare('SELECT event FROM audit_log').all()).map(x => x.event);
  for (const ev of ['custom_role.created', 'custom_role.updated',
    'custom_roles.admin_powers_toggled']) {
    assert.ok(events.includes(ev), 'audit event ' + ev);
  }
});

test('reassign staff away, then delete role succeeds', async () => {
  let r = await request('PUT', '/staff/' + frontDeskStaffId, {
    ...ADMIN, stepUp: true, body: { role: 'receptionist' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  r = await request('DELETE', '/custom-roles/' + frontDeskRoleId,
    { ...ADMIN, stepUp: true });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  const events = (await db.prepare('SELECT event FROM audit_log').all()).map(x => x.event);
  assert.ok(events.includes('custom_role.deleted'));
});
