// v8911-sidebar-income.test.js — v8.9.11 backend:
//  1) Receptionist Income Report access: income summary/export allowed
//     for receptionist with NO commission data; commission endpoints
//     stay admin-only.
//  2) Per-user sidebar permission overrides (staff.sidebar_permissions_json,
//     null = role defaults, array = ticked hrefs) + custom-role sidebar
//     pages (custom_roles.sidebar_pages_json), admin catalogue/GET/PUT
//     endpoints (step-up + audit), auth DTO sidebarPages, and server
//     page-access enforcement (unticked page APIs -> 403).
//
// Auth stub replaces ONLY requireAuth: identity from headers, staff row
// loaded from the DB, then the real attachCustomRole resolves
// permissions + effective sidebarPages. requireRole/requireStepUp and
// page-access are the real middleware. Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8911-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8911.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

const db = require('../db');
const customRoles = require('../utils/custom-roles');
const sidebarPagesUtil = require('../utils/sidebar-pages');
const { pageAccess, ruleFor } = require('../middleware/page-access');
const realAuth = require('../middleware/auth');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    async requireAuth(req, _res, next) {
      const id = req.get('x-test-user') || 'staff-admin-8911';
      const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
      req.user = row || {
        id, name: 'Test Admin (Demo)', role: req.get('x-test-role') || 'admin',
        department: ''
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
// Same position as server.js: after auth, before routers. The stub
// requireAuth runs inside each router, so emulate server.js order with
// a pre-pass that attaches the user the same way.
app.use('/api', async (req, _res, next) => {
  const id = req.get('x-test-user') || 'staff-admin-8911';
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  if (row) {
    req.user = row;
    await customRoles.attachCustomRole(db, req.user);
  }
  next();
});
app.use('/api', pageAccess);
app.use('/api/auth', require('../routes/auth'));
app.use('/api/staff', require('../routes/staff'));
app.use('/api/custom-roles', require('../routes/custom-roles'));
app.use('/api/patients', require('../routes/patients'));
app.use('/api/qc', require('../routes/qc'));
app.use('/api/settings', require('../routes/settings'));
app.use('/api', require('../routes/commission')); // income/commission
app.use('/api', require('../routes/misc')); // prices/receipts

let server; let baseUrl;
async function request(method, route, { user = 'staff-admin-8911', body, stepUp } = {}) {
  const headers = { 'x-test-user': user };
  if (stepUp) headers['x-step-up'] = '1';
  let payload;
  if (body != null) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const response = await fetch(baseUrl + route, { method, headers, body: payload });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) {}
  return { status: response.status, body: parsed, text };
}

const ADMIN = { user: 'staff-admin-8911' };
const RECEPTIONIST = { user: 'staff-reception-8911' };
const SCIENTIST = { user: 'staff-scientist-8911' };
const today = new Date().toISOString().slice(0, 10);
let deskRoleId;
let deskStaffId;

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre', currency: 'GHS' }));
  const seed = [
    ['staff-admin-8911', 'Ama Admin (Demo)', 'admin', 'ama.admin.demo@example.com'],
    ['staff-reception-8911', 'Efua Reception (Demo)', 'receptionist', 'efua.reception.demo@example.com'],
    ['staff-scientist-8911', 'Kofi Scientist (Demo)', 'scientist', 'kofi.scientist.demo@example.com']
  ];
  for (const [id, name, role, email] of seed) {
    await db.prepare(`INSERT INTO staff
      (id, name, role, department, email, phone, pin_hash, password_hash, status, created_at)
      VALUES (?,?,?,?,?,'','x','x','active',?)`)
      .run(id, name, role, '', email, now);
  }
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('unit: validate/parse/resolve sidebar pages', () => {
  assert.deepEqual(sidebarPagesUtil.validateSidebarPages(null), { sidebarPages: null });
  assert.deepEqual(sidebarPagesUtil.validateSidebarPages([]), { sidebarPages: [] });
  // De-duplicated, catalogue order regardless of input order.
  assert.deepEqual(
    sidebarPagesUtil.validateSidebarPages(['billing.html', 'dashboard.html', 'billing.html']),
    { sidebarPages: ['dashboard.html', 'billing.html'] });
  assert.equal(sidebarPagesUtil.validateSidebarPages(['nope.html']).error, 'unknown_sidebar_page');
  assert.equal(sidebarPagesUtil.validateSidebarPages('billing.html').error, 'invalid_sidebar_pages');
  assert.equal(sidebarPagesUtil.parseSidebarPages(null), null);
  assert.deepEqual(sidebarPagesUtil.parseSidebarPages('["billing.html","bogus.html"]'), ['billing.html']);
  assert.deepEqual(sidebarPagesUtil.parseSidebarPages('{corrupt'), [], 'corrupt JSON fails closed');
  assert.deepEqual(sidebarPagesUtil.resolveSidebarPages(['a'], ['b']),
    { sidebarPages: ['a'], source: 'user' });
  assert.deepEqual(sidebarPagesUtil.resolveSidebarPages(null, ['b']),
    { sidebarPages: ['b'], source: 'custom-role' });
  assert.deepEqual(sidebarPagesUtil.resolveSidebarPages(null, null),
    { sidebarPages: null, source: 'role-defaults' });
});

test('unit: page-access rules (shared plumbing unmapped)', () => {
  assert.deepEqual(ruleFor('GET', '/income/summary').pages, ['income-report.html']);
  assert.deepEqual(ruleFor('POST', '/income/export').pages, ['income-report.html']);
  assert.equal(ruleFor('GET', '/billing/visits/V1/payment-status'), null, 'status check shared');
  assert.deepEqual(ruleFor('GET', '/billing/payments').pages, ['billing.html', 'income-list.html']);
  assert.equal(ruleFor('GET', '/prices'), null, 'price read shared');
  assert.deepEqual(ruleFor('PUT', '/prices/labTests/X').pages, ['price-management.html']);
  assert.equal(ruleFor('GET', '/settings'), null, 'settings read shared');
  assert.deepEqual(ruleFor('PUT', '/settings').pages, ['settings.html']);
  assert.equal(ruleFor('GET', '/auth/me'), null);
  assert.equal(ruleFor('GET', '/notifications'), null);
  assert.equal(ruleFor('PUT', '/staff/abc/sidebar-permissions'), null, 'recovery endpoint exempt');
  assert.deepEqual(ruleFor('GET', '/stock').pages, ['stock.html', 'stock-requests.html']);
  assert.deepEqual(ruleFor('GET', '/dicom/instances').pages,
    ['dicom-viewer.html', 'radiographer.html', 'radiologist-console.html']);
});

test('catalogue mirrors shared/labcore-nav.js NAV_LINKS exactly', () => {
  const nav = fs.readFileSync(
    path.join(__dirname, '..', '..', 'shared', 'labcore-nav.js'), 'utf8');
  const block = nav.slice(nav.indexOf('window.lcNavLinks'));
  const rows = [...block.matchAll(
    /\['([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*(null|\[[^\]]*\])\]/g)]
    .map(m => ({
      icon: m[1], label: m[2], href: m[3], group: m[4],
      roles: m[5] === 'null' ? null : [...m[5].matchAll(/'([^']+)'/g)].map(x => x[1])
    }));
  assert.ok(rows.length >= 30, 'parsed nav rows: ' + rows.length);
  assert.deepEqual(
    sidebarPagesUtil.SIDEBAR_PAGES.map(({ href, label, group, icon, roles }) =>
      ({ href, label, group, icon, roles })),
    rows);
  const groups = sidebarPagesUtil.catalogueForClient();
  assert.deepEqual(groups.map(g => g.group), ['main', 'lab', 'config', 'admin']);
  assert.deepEqual(groups.map(g => g.groupLabel),
    ['Main', 'Laboratory', 'Configuration', 'Administration']);
  const income = groups[0].pages.find(p => p.href === 'income-report.html');
  assert.equal(income.label, 'Income & Payments');
  assert.ok(income.roles.includes('receptionist'), 'receptionist sees Income Report by default');
});

test('schema: sidebar columns + migration 11', async () => {
  const staffCols = (await db.prepare('PRAGMA table_info(staff)').all()).map(c => c.name);
  assert.ok(staffCols.includes('sidebar_permissions_json'));
  const roleCols = (await db.prepare('PRAGMA table_info(custom_roles)').all()).map(c => c.name);
  assert.ok(roleCols.includes('sidebar_pages_json'));
  const mig = await db.prepare(
    'SELECT version FROM labcore_schema_migrations WHERE version = 11').get();
  assert.ok(mig, 'migration 11 recorded');
});

test('receptionist income summary/export: allowed, zero commission data', async () => {
  let r = await request('GET', `/income/summary?from=${today}&to=${today}`, RECEPTIONIST);
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.commission, null);
  assert.equal(r.body.doctors, undefined, 'no doctor commission rows');
  assert.equal(r.body.rates, undefined, 'no commission rates');
  for (const k of ['lab', 'rad', 'sono', 'other']) {
    assert.equal(r.body.totals[k].commissionAccrued, undefined, k + ' accrued hidden');
    assert.equal(r.body.totals[k].rate, undefined, k + ' rate hidden');
    assert.equal(typeof r.body.totals[k].collected, 'number', k + ' income visible');
  }
  assert.equal(typeof r.body.grandCollected, 'number');

  r = await request('POST', '/income/export', { ...RECEPTIONIST, body: { from: today, to: today } });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.ok(!/COMMISSION/i.test(r.text), 'export has no commission section');

  // Commission itself stays admin-only for receptionist.
  for (const route of ['/commission/summary', '/commission/payouts']) {
    r = await request('GET', route, RECEPTIONIST);
    assert.equal(r.status, 403, route + ' admin-only');
  }
  r = await request('POST', '/commission/export', { ...RECEPTIONIST, body: {} });
  assert.equal(r.status, 403);

  // Clinical roles still get no income at all.
  r = await request('GET', '/income/summary', SCIENTIST);
  assert.equal(r.status, 403);

  // Admin still sees commission in the same payload.
  r = await request('GET', `/income/summary?from=${today}&to=${today}`, ADMIN);
  assert.equal(r.status, 200);
  assert.ok(r.body.commission && typeof r.body.commission === 'object');
  assert.ok(Array.isArray(r.body.doctors));
  assert.ok(r.body.rates && typeof r.body.rates === 'object');
});

test('auth DTO: sidebarPages null (role defaults) by default', async () => {
  const r = await request('GET', '/auth/me', RECEPTIONIST);
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.body.sidebarPages, null);
  assert.equal(r.body.sidebarPagesSource, 'role-defaults');
});

test('sidebar catalogue + user GET endpoints (admin only)', async () => {
  let r = await request('GET', '/staff/sidebar-catalogue', RECEPTIONIST);
  assert.equal(r.status, 403, 'catalogue admin-only');
  r = await request('GET', '/staff/sidebar-catalogue', ADMIN);
  assert.equal(r.status, 200);
  assert.equal(r.body.groups.length, 4);
  assert.equal(r.body.pages.length, sidebarPagesUtil.SIDEBAR_PAGES.length);
  assert.ok(r.body.pages.every(p => p.href && p.label && p.group && p.groupLabel));

  r = await request('GET', '/staff/staff-reception-8911/sidebar-permissions', ADMIN);
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.user.role, 'receptionist');
  assert.equal(r.body.sidebarPages, null);
  assert.equal(r.body.override, null);
  assert.equal(r.body.customRoleSidebarPages, null);
  assert.equal(r.body.sidebarPagesSource, 'role-defaults');
  assert.equal(r.body.catalogue.pages.length, sidebarPagesUtil.SIDEBAR_PAGES.length);

  r = await request('GET', '/staff/no-such-user/sidebar-permissions', ADMIN);
  assert.equal(r.status, 404);
});

test('PUT override gates: admin + step-up + valid pages', async () => {
  const ticked = ['dashboard.html', 'my-account.html', 'patient-registration.html', 'billing.html'];
  let r = await request('PUT', '/staff/staff-reception-8911/sidebar-permissions',
    { ...RECEPTIONIST, stepUp: true, body: { sidebarPages: ticked } });
  assert.equal(r.status, 403, 'non-admin cannot set overrides');
  r = await request('PUT', '/staff/staff-reception-8911/sidebar-permissions',
    { ...ADMIN, body: { sidebarPages: ticked } });
  assert.equal(r.status, 403, 'step-up required');
  assert.equal(r.body.error, 'step_up_required');
  r = await request('PUT', '/staff/staff-reception-8911/sidebar-permissions',
    { ...ADMIN, stepUp: true, body: {} });
  assert.equal(r.status, 400, 'missing sidebarPages rejected (no accidental clear)');
  r = await request('PUT', '/staff/staff-reception-8911/sidebar-permissions',
    { ...ADMIN, stepUp: true, body: { sidebarPages: ['billing.html', 'evil.html'] } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'unknown_sidebar_page');
});

test('untick income-report/billing-area: income API 403, ticked pages work', async () => {
  const ticked = ['dashboard.html', 'my-account.html', 'patient-registration.html', 'billing.html'];
  let r = await request('PUT', '/staff/staff-reception-8911/sidebar-permissions',
    { ...ADMIN, stepUp: true, body: { sidebarPages: ticked } });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.ok, true);
  assert.deepEqual(r.body.sidebarPages, ticked);
  assert.deepEqual(r.body.override, ticked);
  assert.equal(r.body.sidebarPagesSource, 'user');

  // Income Report unticked -> income APIs blocked server-side.
  r = await request('GET', '/income/summary', RECEPTIONIST);
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'page_access_restricted');
  assert.deepEqual(r.body.requiredPages, ['income-report.html']);
  r = await request('POST', '/income/export', { ...RECEPTIONIST, body: {} });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'page_access_restricted');

  // Ticked Billing & Receipts still works; shared reads still work.
  r = await request('GET', '/receipts', RECEPTIONIST);
  assert.equal(r.status, 200, 'receipts via ticked billing.html: ' + r.text.slice(0, 200));
  r = await request('GET', '/patients', RECEPTIONIST);
  assert.equal(r.status, 200, 'patient search via ticked registration');
  r = await request('GET', '/prices', RECEPTIONIST);
  assert.equal(r.status, 200, 'price read is shared plumbing');
  r = await request('GET', '/auth/me', RECEPTIONIST);
  assert.deepEqual(r.body.sidebarPages, ticked, 'auth DTO carries effective ticks');
  assert.equal(r.body.sidebarPagesSource, 'user');

  // Staff list DTO shows the override for the editor.
  r = await request('GET', '/staff', ADMIN);
  const me = r.body.find(s => s.id === 'staff-reception-8911');
  assert.deepEqual(me.sidebarOverride, ticked);
  assert.deepEqual(me.sidebarPages, ticked);
  assert.equal(me.sidebarPagesSource, 'user');
});

test('clear override (null) restores role defaults + income access', async () => {
  let r = await request('PUT', '/staff/staff-reception-8911/sidebar-permissions',
    { ...ADMIN, stepUp: true, body: { sidebarPages: null } });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.body.sidebarPages, null);
  assert.equal(r.body.override, null);
  assert.equal(r.body.sidebarPagesSource, 'role-defaults');
  r = await request('GET', '/income/summary', RECEPTIONIST);
  assert.equal(r.status, 200, 'income back after clear');
  assert.equal(r.body.commission, null, 'still no commission for receptionist');

  const events = (await db.prepare(
    "SELECT event FROM audit_log WHERE event = 'staff.sidebar_permissions_updated'").all());
  assert.ok(events.length >= 2, 'override set + clear audited');
});

test('unticked lab/config pages: QC + price/settings writes 403, reads shared', async () => {
  let r = await request('PUT', '/staff/staff-scientist-8911/sidebar-permissions',
    { ...ADMIN, stepUp: true, body: { sidebarPages: ['dashboard.html', 'result-entry.html'] } });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  r = await request('GET', '/qc/controls', SCIENTIST);
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'page_access_restricted');
  assert.deepEqual(r.body.requiredPages, ['quality-control.html']);
  r = await request('PUT', '/prices/labTests/FBC-DEMO',
    { ...SCIENTIST, body: { price: 10 } });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'page_access_restricted');
  r = await request('PUT', '/settings', { ...SCIENTIST, body: { phonePrimary: 'x' } });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'page_access_restricted');
  r = await request('GET', '/settings', SCIENTIST);
  assert.equal(r.status, 200, 'facility settings read stays shared');
  // Restore defaults so later tests are unaffected.
  r = await request('PUT', '/staff/staff-scientist-8911/sidebar-permissions',
    { ...ADMIN, stepUp: true, body: { sidebarPages: null } });
  assert.equal(r.status, 200);
});

test('custom role sidebarPages: stored, enforced, user override wins', async () => {
  // Catalogue endpoint carries the sidebar catalogue for the role editor.
  let r = await request('GET', '/custom-roles/catalogue', ADMIN);
  assert.equal(r.status, 200);
  assert.equal(r.body.sidebarGroups.length, 4);
  assert.equal(r.body.sidebarPages.length, sidebarPagesUtil.SIDEBAR_PAGES.length);

  r = await request('POST', '/custom-roles', {
    ...ADMIN, stepUp: true,
    body: {
      name: 'Desk Helper 8911',
      permissions: ['patients.view', 'billing.view', 'reports.financial'],
      sidebarPages: ['dashboard.html', 'patient-registration.html']
    }
  });
  assert.equal(r.status, 201, r.text.slice(0, 300));
  deskRoleId = r.body.id;
  assert.deepEqual(r.body.sidebarPages, ['dashboard.html', 'patient-registration.html']);

  r = await request('POST', '/custom-roles', {
    ...ADMIN, stepUp: true,
    body: { name: 'Bad Pages 8911', permissions: [], sidebarPages: ['nope.html'] }
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'unknown_sidebar_page');

  r = await request('POST', '/staff', {
    ...ADMIN,
    body: {
      name: 'Desk Helper Person (Demo)', role: 'custom:desk-helper-8911',
      email: 'desk.helper.demo@example.com', pin: '583941', department: 'Reception'
    }
  });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  deskStaffId = r.body.id;
  assert.deepEqual(r.body.sidebarPages, ['dashboard.html', 'patient-registration.html']);
  assert.equal(r.body.sidebarPagesSource, 'custom-role');
  assert.equal(r.body.sidebarOverride, null);

  const desk = { user: deskStaffId };
  r = await request('GET', '/auth/me', desk);
  assert.deepEqual(r.body.sidebarPages, ['dashboard.html', 'patient-registration.html']);
  assert.equal(r.body.sidebarPagesSource, 'custom-role');
  // Financial permission ticked, but Income Report page unticked -> 403.
  r = await request('GET', '/income/summary', desk);
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'page_access_restricted');
  r = await request('GET', '/patients', desk);
  assert.equal(r.status, 200, 'ticked registration page works');

  // Per-user override beats the custom-role list.
  r = await request('PUT', '/staff/' + deskStaffId + '/sidebar-permissions', {
    ...ADMIN, stepUp: true,
    body: { sidebarPages: ['dashboard.html', 'billing.html', 'income-report.html'] }
  });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.body.sidebarPagesSource, 'user');
  assert.deepEqual(r.body.customRoleSidebarPages, ['dashboard.html', 'patient-registration.html']);
  r = await request('GET', '/income/summary', desk);
  assert.equal(r.status, 200, 'user override ticks income report');
  assert.equal(r.body.commission, null, 'custom role never gets commission');

  // Clearing the user override falls back to the custom-role list.
  r = await request('PUT', '/staff/' + deskStaffId + '/sidebar-permissions',
    { ...ADMIN, stepUp: true, body: { sidebarPages: null } });
  assert.equal(r.body.sidebarPagesSource, 'custom-role');
  r = await request('GET', '/income/summary', desk);
  assert.equal(r.status, 403, 'back to custom-role ticks');

  // Role edit omitting sidebarPages keeps the stored list...
  r = await request('PUT', '/custom-roles/' + deskRoleId, {
    ...ADMIN, stepUp: true,
    body: {
      name: 'Desk Helper 8911',
      description: 'Edited (demo)',
      permissions: ['patients.view', 'billing.view', 'reports.financial']
    }
  });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.deepEqual(r.body.sidebarPages, ['dashboard.html', 'patient-registration.html'],
    'omitted sidebarPages keeps stored list');

  // ...explicit null clears the role list to role defaults.
  r = await request('PUT', '/custom-roles/' + deskRoleId, {
    ...ADMIN, stepUp: true,
    body: {
      name: 'Desk Helper 8911',
      permissions: ['patients.view', 'billing.view', 'reports.financial'],
      sidebarPages: null
    }
  });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.body.sidebarPages, null);
  r = await request('GET', '/income/summary', desk);
  assert.equal(r.status, 200, 'role defaults again (financial permission applies)');
  assert.equal(r.body.commission, null);

  const events = (await db.prepare('SELECT event, after_json FROM audit_log').all());
  assert.ok(events.some(e => e.event === 'custom_role.created' &&
    /sidebarPages/.test(e.after_json || '')), 'role create audit carries sidebarPages');
  assert.ok(events.some(e => e.event === 'custom_role.updated'), 'role update audited');
});
