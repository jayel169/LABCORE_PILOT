// v8.9.51 facility logo as website logo (Jacob): favicon/manifest/login/
// sidebar/mini-login use uploaded logo; fallback initials, never LC.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const express = require('express'); const { once } = require('node:events');
const root = path.join(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8951-'));
process.env.DB_PATH = path.join(tempDir, 'v8951.sqlite'); delete process.env.DATABASE_URL;
const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req, res, next) { const role = req.get('x-test-role');
    if (!role) return res.status(401).json({ error: 'unauthenticated' });
    req.user = { id: 't-' + role, name: 'Test', role }; next(); },
  requireRole: (...r) => (req, res, next) => r.includes(req.user.role) ? next() : res.status(403).json({}),
  requireStepUp(req, _res, next) { next(); } } };
const app = express(); app.use(express.json({ limit: '2mb' }));
app.use('/api/settings', require('../routes/settings'));
let server, base;
async function req(method, route, { role, body } = {}) {
  const headers = { 'content-type': 'application/json' }; if (role) headers['x-test-role'] = role;
  const r = await fetch(base + route, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  let parsed = null; try { parsed = await r.json(); } catch (e) {}
  return { status: r.status, body: parsed, headers: r.headers };
}
// 1x1 transparent PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
test('v8.9.51 facility logo website logo', async (t) => {
  await db.ready; server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port; t.after(() => server.close());
  await t.test('no logo: branding version none, manifest initials not LC', async () => {
    await req('PUT', '/api/settings', { role: 'admin', body: { facilityName: 'Demo Diagnostic Centre', facilityShort: 'DDC', logoDataUrl: '' } });
    const b = await req('GET', '/api/settings/branding');
    assert.equal(b.body.logoVersion, 'none'); assert.match(b.headers.get('cache-control'), /no-store/);
    const m = await req('GET', '/api/settings/manifest.webmanifest');
    assert.equal(m.body.name, 'Demo Diagnostic Centre'); assert.equal(m.body.short_name, 'DDC');
    assert.ok(decodeURIComponent(m.body.icons[0].src).includes('DDC'));
    assert.ok(!JSON.stringify(m.body).includes('LabCore'));
  });
  await t.test('admin uploads logo: branding + manifest icons carry it, version changes', async () => {
    const put = await req('PUT', '/api/settings', { role: 'admin', body: { logoDataUrl: PNG } });
    assert.equal(put.status, 200);
    const b = await req('GET', '/api/settings/branding');
    assert.equal(b.body.logoDataUrl, PNG); assert.match(b.body.logoVersion, /^[0-9a-f]{12}$/);
    const m = await req('GET', '/api/settings/manifest.webmanifest');
    assert.deepEqual(m.body.icons.map(i => i.sizes), ['192x192', '512x512']);
    assert.equal(m.body.icons[0].src, PNG); assert.equal(m.body.icons[0].type, 'image/png');
  });
  await t.test('non-admin cannot change logo; SVG/script data URL refused server-side', async () => {
    assert.equal((await req('PUT', '/api/settings', { role: 'receptionist', body: { logoDataUrl: PNG } })).status, 403);
    const svg = 'data:image/svg+xml;base64,' + Buffer.from('<svg onload=alert(1)>').toString('base64');
    assert.equal((await req('PUT', '/api/settings', { role: 'admin', body: { logoDataUrl: svg } })).status, 400);
  });
  await t.test('remove logo returns to initials', async () => {
    await req('PUT', '/api/settings', { role: 'admin', body: { logoDataUrl: '' } });
    assert.equal((await req('GET', '/api/settings/branding')).body.logoVersion, 'none');
  });
  await t.test('frontend surfaces wired', () => {
    const boot = read('shared/labcore-theme-boot.js');
    for (const s of ["setLink('icon'", "setLink('apple-touch-icon'", 'manifest.webmanifest', '.brand-mark,.lc-brand-mark,[data-facility-logo]', 'lcBranding']) assert.ok(boot.includes(s), s);
    assert.ok(read('shared/labcore-ui.js').includes('data-facility-logo'), 'mini-login logo');
    const settings = read('settings.html');
    assert.ok(settings.includes('image/svg+xml') && settings.includes('Rasterize'), 'svg rasterized on upload');
    assert.ok(settings.includes('website logo'), 'guidance');
    assert.ok(!read('manifest.json').includes('LabCore'), 'static manifest neutral');
    assert.ok(read('shared/labcore-print.js').includes('logo'), 'report print logo');
    assert.ok(read('shared/labcore-receipts.js').includes('logoDataUrl'), 'receipt logo');
    assert.ok(read('report-viewer.html').includes('logoDataUrl'), 'secure page logo');
  });
});
