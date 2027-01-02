// v8.7.1 regression: Jacob live bugs 2026-12-26 —
// "I click on the sidebar to set it, but it doesnt change also the full
// name of the facility doesnt show after setting it"
// Root causes: (1) on phones the sidebar preview happened off-canvas
// (menu closed), and a stale lc_sidebar_style preview overrode the saved
// style on other browsers; (2) nav/login read a legacy storage key nothing
// writes, the brand name never refreshed after settings sync, and
// lcSettings.get('facilityName') returned the whole object.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
const root = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v871-'));
process.env.DB_PATH = path.join(tempDir, 'v871.sqlite');
delete process.env.DATABASE_URL;
const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req, res, next) {
    const role = req.get('x-test-role');
    if (!role) return res.status(401).json({ error: 'unauthenticated' });
    req.user = { id: 'test-' + role, name: 'Test ' + role, role }; next();
  },
  requireRole(...roles) {
    return (req, res, next) => roles.includes(req.user.role) ? next()
      : res.status(403).json({ error: 'forbidden' });
  },
  requireStepUp(req, _res, next) { next(); }
}};
const app = express();
app.use(express.json());
app.use('/api/settings', require('../routes/settings'));
let server, base;
async function req(method, route, { role, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (role) headers['x-test-role'] = role;
  const r = await fetch(base + route, { method, headers,
    body: body == null ? undefined : JSON.stringify(body) });
  let parsed = null;
  try { parsed = await r.json(); } catch (e) {}
  return { status: r.status, body: parsed };
}

test('v8.7.1 sidebar picker + facility name', async (t) => {
  await db.ready;
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => server.close());

  const LONG_NAME = 'Akoma Diagnostic Laboratory and Imaging Centre';

  await t.test('admin saves facility name + sidebar style; both persist', async () => {
    const put = await req('PUT', '/api/settings', { role: 'admin',
      body: { facilityName: LONG_NAME, facilityShort: 'ADLIC', sidebarStyle: 'glassy-light' } });
    assert.equal(put.status, 200);
    assert.equal(put.body.settings.facilityName, LONG_NAME);
    assert.equal(put.body.settings.sidebarStyle, 'glassy-light');
    const get = await req('GET', '/api/settings', { role: 'scientist' });
    assert.equal(get.body.facilityName, LONG_NAME, 'non-admin sees facility name');
    assert.equal(get.body.sidebarStyle, 'glassy-light', 'non-admin sees saved sidebar style');
  });

  await t.test('login branding is public and name/short/logo only', async () => {
    const b = await req('GET', '/api/settings/branding'); // no auth header
    assert.equal(b.status, 200);
    assert.equal(b.body.facilityName, LONG_NAME);
    assert.equal(b.body.facilityShort, 'ADLIC');
    assert.deepEqual(Object.keys(b.body).sort(), ['facilityName', 'facilityShort', 'logoDataUrl', 'logoVersion', 'sidebarStyle']);
    const denied = await req('GET', '/api/settings'); // full settings stay authenticated
    assert.equal(denied.status, 401);
  });

  await t.test('picker preview is visible on phones + save affordance in Theme card', () => {
    const settings = read('settings.html');
    assert.ok(settings.includes('lcSetSidebarOpen(true)'), 'preview opens real menu on small screens');
    assert.ok(settings.includes('sidebarStyleStatus'), 'preview/saved status line');
    assert.ok(settings.includes('Save theme'), 'save button inside Theme card');
    const nav = read('shared/labcore-nav.js');
    assert.ok(nav.includes('window.lcSetSidebarOpen = setSidebarOpen'), 'nav exposes open helper');
  });

  await t.test('facility name display surfaces read the live settings', () => {
    const nav = read('shared/labcore-nav.js');
    assert.ok(!nav.includes("getItem('labcore_settings')"), 'nav legacy key gone');
    assert.ok(nav.includes('lc-settings-updated\', refreshBrand'), 'brand name refreshes on settings update');
    assert.ok(nav.includes('lcSettings.ready.then'), 'brand refreshes after server sync');
    const login = read('login.html');
    assert.ok(login.includes('/api/settings/branding'), 'login fetches branding');
    assert.ok(!login.includes("getItem('labcore_settings')"), 'login legacy key gone');
    const receipts = read('shared/labcore-receipts.js');
    assert.ok(!receipts.includes("getItem('labcore_settings')"), 'receipts legacy key gone');
    const settingsJs = read('shared/labcore-settings.js');
    assert.ok(settingsJs.includes("typeof key === 'string'"), "lcSettings.get(key) returns the value");
    assert.ok(settingsJs.includes("localStorage.setItem('lc_sidebar_style', merged.sidebarStyle)"),
      'server style wins over stale preview pref');
    const guard = read('shared/labcore-storage-guard.js');
    assert.ok(guard.includes('lc_facility_name: 1'), 'branding pref allowed (non-sensitive)');
    assert.ok(read('service-worker.js').includes('labcore-v8.9'), 'SW cache bumped');
    assert.ok(read('labcore-backend/server.js').includes("req.path === '/settings/branding'"),
      'default-deny gate lets GET branding through');
  });
});
