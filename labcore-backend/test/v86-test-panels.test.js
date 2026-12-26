// v8.6 regression: saved department panels stay accessible on Test Panels.
// Root cause was UI filter losing "All Departments"; categories also were
// browser-only and vanished under the v8.5 storage guard.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v86-'));
process.env.DB_PATH = path.join(tempDir, 'v86.sqlite');
delete process.env.DATABASE_URL;
const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req, _res, next) {
    const role = req.get('x-test-role') || 'admin';
    req.user = { id: 'test-' + role, name: 'Test ' + role, role }; next();
  },
  requireRole(...roles) {
    return (req, res, next) => roles.includes(req.user.role) ? next()
      : res.status(403).json({ error: 'forbidden', message: 'Your role cannot edit laboratory test panels.' });
  },
  requireStepUp(req, _res, next) { next(); }
}};
const app = express();
app.use(express.json());
app.use('/api/config', require('../routes/config'));
let server, base;
async function req(method, route, { role = 'admin', body } = {}) {
  const r = await fetch(base + route, { method,
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: body == null ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) {}
  return { status: r.status, body: parsed, text };
}

test('v8.6 department panels accessible', async (t) => {
  await db.ready;
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => server.close());

  await t.test('scientist saves custom department + panel; admin and scientist see it with department', async () => {
    const cats = await req('GET', '/api/config/categories', { role: 'scientist' });
    assert.equal(cats.status, 200);
    const withCustom = [...cats.body, { id: 'cat-custom', name: 'Special Chemistry', status: 'active' }];
    assert.equal((await req('PUT', '/api/config/categories', { role: 'scientist', body: withCustom })).status, 200);

    const panel = { id: 'pan-v86', name: 'Demo Special Panel', code: 'V86SPEC', categoryId: 'cat-custom',
      status: 'active', resultType: 'quantitative', specimenType: 'Serum', container: 'Plain Tube',
      tests: [{ name: 'Demo Analyte', code: 'V86A', unit: 'mg/dL' }] };
    assert.equal((await req('PUT', '/api/config/panels/pan-v86', { role: 'scientist', body: panel })).status, 200);

    for (const role of ['admin', 'scientist']) {
      const list = await req('GET', '/api/config/panels', { role });
      const found = list.body.find(p => p.id === 'pan-v86');
      assert.ok(found, role + ' sees saved panel');
      assert.equal(found.department, 'Special Chemistry');
      assert.equal(found.categoryId, 'cat-custom');
    }
    const catsAfter = await req('GET', '/api/config/categories', { role: 'admin' });
    assert.ok(catsAfter.body.some(c => c.id === 'cat-custom'), 'custom department server-persisted');
  });

  await t.test('other department roles cannot edit/delete lab panels; scientist can edit own', async () => {
    const panel = { id: 'pan-v86', name: 'Demo Special Panel Edited', code: 'V86SPEC', categoryId: 'cat-custom',
      tests: [{ name: 'Demo Analyte', code: 'V86A' }] };
    assert.equal((await req('PUT', '/api/config/panels/pan-v86', { role: 'radiographer', body: panel })).status, 403);
    assert.equal((await req('DELETE', '/api/config/panels/pan-v86', { role: 'sonographer' })).status, 403);
    assert.equal((await req('PUT', '/api/config/panels/pan-v86', { role: 'scientist', body: panel })).status, 200);
    const list = await req('GET', '/api/config/panels', { role: 'admin' });
    assert.equal(list.body.find(p => p.id === 'pan-v86').name, 'Demo Special Panel Edited');
  });

  await t.test('UI keeps All Departments filter and glass/drag/animation hooks', async () => {
    const root = path.join(__dirname, '..', '..');
    const js = fs.readFileSync(path.join(root, 'shared/pages/test-configuration.js'), 'utf8');
    assert.match(js, /All Departments/);
    assert.match(js, /filterSel\.value = .*'all'/);
    const settings = fs.readFileSync(path.join(root, 'settings.html'), 'utf8');
    assert.match(settings, /value="glass"/);
    const css = fs.readFileSync(path.join(root, 'shared/labcore-polish.css'), 'utf8');
    assert.match(css, /backdrop-filter:blur\(18px\)/);
    assert.match(css, /prefers-reduced-motion/);
    const pill = fs.readFileSync(path.join(root, 'shared/labcore-connectivity.js'), 'utf8');
    // v8.7: drag logic moved to shared helper in labcore-nav.js (bell + pill)
    const nav = fs.readFileSync(path.join(root, 'shared/labcore-nav.js'), 'utf8');
    assert.match(nav, /pointerdown/);
    assert.match(pill, /lcMakeDraggable/);
    assert.match(pill, /lc_pill_pos/);
  });
});
