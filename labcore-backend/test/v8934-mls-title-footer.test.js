// v8.9.35 — MLS professional title for lab validators + Result
// Entry validated-footer redesign (Jacob screenshots/request).
// Fictional demo data only, fresh isolated DB, ephemeral port.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const title = require('../utils/professional-title');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8934-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8934.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';
process.env.JWT_SECRET = 'v8934-test-secret-not-real';
process.env.AUDIT_HMAC_KEY = 'v8934-test-audit-key-not-real';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = {
        id: req.get('x-test-user') || 'owner-demo',
        name: 'Owner Demo', role,
        isOwner: role === 'admin',
        effectiveRoles: [], permissions: []
      };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next()
        : res.status(403).json({ error: 'forbidden', message: 'Admin only.' });
    },
    requireStepUp(_req, _res, next) { next(); }
  })
};
const app = express();
app.use(express.json());
app.use('/api/staff', require('../routes/staff'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500)
    .json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
async function request(method, route, { role = 'admin', body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, text };
}

test('v8.9.35 MLS title + footer redesign', async (t) => {
  await t.test('utility: defaults, clear, custom, no duplicate MLS', () => {
    assert.equal(title.effectiveProfessionalTitle({ role: 'scientist', professional_title: null }), 'MLS');
    assert.equal(title.effectiveProfessionalTitle({ role: 'lab_manager', professional_title: null }), 'MLS');
    assert.equal(title.effectiveProfessionalTitle({ role: 'receptionist', professional_title: null }), '');
    assert.equal(title.effectiveProfessionalTitle({ role: 'custom:qa', professional_title: null }), '');
    assert.equal(title.effectiveProfessionalTitle({ role: 'scientist', professional_title: '' }), '');
    assert.equal(title.effectiveProfessionalTitle({ role: 'custom:qa', professional_title: 'BSc MLS' }), 'BSc MLS');
    assert.equal(title.formatNameWithTitle('Ama Owusu', 'MLS'), 'Ama Owusu, MLS');
    assert.equal(title.formatNameWithTitle('Ama Owusu, MLS', 'MLS'), 'Ama Owusu, MLS');
    assert.equal(title.formatNameWithTitle('Ama Owusu, M.L.S.', 'MLS'), 'Ama Owusu, MLS');
    assert.equal(title.validateProfessionalTitle('m.l.s.').title, 'MLS');
    assert.ok(title.validateProfessionalTitle('<script>').error);
    assert.ok(title.validateProfessionalTitle('x'.repeat(41)).error);
  });

  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
  t.after(() => new Promise(resolve => server.close(resolve)));

  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO staff
    (id, employee_id, name, role, department, email, pin_hash, status,
     created_at, created_by, is_owner)
    VALUES ('owner-demo','EMP-00001','Owner Demo','admin','Administration',
     'owner@demo.local','x','active',?,'test',1)`).run(now);
  await db.prepare(`INSERT INTO custom_roles
    (id, slug, name, permissions_json, created_at, updated_at)
    VALUES ('cr-qa','qa-officer','QA Officer','[]',?,?)`).run(now, now);

  let scientist;
  await t.test('staff API: scientist/manager default MLS, custom only if set', async () => {
    let r = await request('POST', '/api/staff', { body: {
      name: 'Ama Owusu', role: 'scientist', email: 'ama@demo.local',
      pin: '583941', department: 'Laboratory' } });
    assert.equal(r.status, 200, r.text);
    scientist = r.body;
    assert.equal(scientist.professionalTitle, null);
    assert.equal(scientist.effectiveProfessionalTitle, 'MLS');
    assert.equal(scientist.displayName, 'Ama Owusu, MLS');

    r = await request('POST', '/api/staff', { body: {
      name: 'Kofi Mensah', role: 'lab_manager', email: 'kofi@demo.local',
      pin: '583941', department: 'Laboratory' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.displayName, 'Kofi Mensah, MLS');

    r = await request('POST', '/api/staff', { body: {
      name: 'Esi Quartey', role: 'custom:qa-officer', email: 'esi@demo.local',
      pin: '583941', department: 'Laboratory' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.effectiveProfessionalTitle, '');
    assert.equal(r.body.displayName, 'Esi Quartey');

    r = await request('POST', '/api/staff', { body: {
      name: 'Yaw Darko', role: 'custom:qa-officer', email: 'yaw@demo.local',
      pin: '583941', department: 'Laboratory', professionalTitle: 'BSc' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.displayName, 'Yaw Darko, BSc');
  });

  await t.test('staff API: edit, clear, restore default, invalid, non-admin', async () => {
    let r = await request('PUT', '/api/staff/' + scientist.id, { body: {
      professionalTitle: 'MSc MLS' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.displayName, 'Ama Owusu, MSc MLS');

    r = await request('PUT', '/api/staff/' + scientist.id, { body: {
      professionalTitle: '' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.effectiveProfessionalTitle, '');
    assert.equal(r.body.displayName, 'Ama Owusu');

    r = await request('PUT', '/api/staff/' + scientist.id, { body: {
      professionalTitle: null } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.displayName, 'Ama Owusu, MLS');

    r = await request('PUT', '/api/staff/' + scientist.id, { body: {
      professionalTitle: '<b>MLS</b>' } });
    assert.equal(r.status, 400, r.text);
    assert.match(r.body.message, /Professional title/);

    r = await request('PUT', '/api/staff/' + scientist.id, {
      role: 'scientist', body: { professionalTitle: 'PhD' } });
    assert.equal(r.status, 403, r.text);
  });

  await t.test('snapshot wins; historical resolves current; ambiguous does not guess', async () => {
    const staffRow = await db.prepare('SELECT * FROM staff WHERE id = ?')
      .get(scientist.id);
    const snap = title.validatorSnapshot(staffRow);
    assert.equal(snap.validatedByTitle, 'MLS');
    assert.equal(snap.validatedByDisplay, 'Ama Owusu, MLS');

    // Historical order with only the plain name resolves current title.
    let order = { validatedBy: 'Ama Owusu' };
    title.enrichValidatorTitle(order, await title.loadStaffTitleIndex(db));
    assert.equal(order.validatedByDisplay, 'Ama Owusu, MLS');
    assert.equal(order.validatedBy, 'Ama Owusu', 'plain identity unchanged');

    // Snapshot keeps validation-time title even after staff title changes.
    await db.prepare("UPDATE staff SET professional_title = '' WHERE id = ?")
      .run(scientist.id);
    order = { validatedBy: 'Ama Owusu', ...snap };
    title.enrichValidatorTitle(order, await title.loadStaffTitleIndex(db));
    assert.equal(order.validatedByDisplay, 'Ama Owusu, MLS');
    // Unsnapshotted historical follows the cleared current title.
    order = { validatedBy: 'Ama Owusu' };
    title.enrichValidatorTitle(order, await title.loadStaffTitleIndex(db));
    assert.equal(order.validatedByDisplay, 'Ama Owusu');
    await db.prepare('UPDATE staff SET professional_title = NULL WHERE id = ?')
      .run(scientist.id);

    // Two same-name staff with different titles: do not guess.
    await db.prepare(`INSERT INTO staff
      (id, employee_id, name, role, department, email, pin_hash, status,
       created_at, created_by, is_owner, professional_title)
      VALUES ('dup-1','EMP-00999','Ama Owusu','receptionist','Front desk',
       'ama2@demo.local','x','active',?,'test',0,'')`).run(now);
    order = { validatedBy: 'Ama Owusu' };
    title.enrichValidatorTitle(order, await title.loadStaffTitleIndex(db));
    assert.equal(order.validatedByDisplay, 'Ama Owusu');
  });

  await t.test('static: print/settings/lists/staff UI carry titled display', () => {
    const print = read('shared/labcore-print.js');
    assert.match(print, /function validatorDisplay/);
    assert.match(print, /approvers\.join\('; '\)/);
    assert.match(print, /by ' \+ esc\(validatorDisplay\(order\)\)/);
    assert.doesNotMatch(print, /AMENDED RESULT — copy of the original/);
    assert.match(read('settings.html'), /Sample Scientist, MLS/);
    assert.match(read('staff-accounts.html'), /id="f_professionalTitle"/);
    assert.match(read('staff-accounts.html'), /professionalTitlePayload\(\)/);
    assert.match(read('my-account.html'), /Name on validated reports/);
    for (const f of ['report-viewer.html', 'results-ready.html',
      'diagnostic-reports.html', 'amendment-requests.html',
      'shared/labcore-timeline.js', 'reports.html']) {
      assert.match(read(f), /validatedByDisplay/, f);
    }
    assert.match(read('labcore-backend/db/index.js'),
      /professional_title/);
    assert.match(read('service-worker.js'), /labcore-v8\.9\.51/);
    assert.match(read('dashboard.html'), /What's new in v8\.9\.51/);
  });

  await t.test('static: footer redesign, no squeezed vertical buttons', () => {
    const entry = read('shared/pages/result-entry.js');
    assert.match(entry, /re-report-actions/);
    assert.match(entry, /re-footer-secondary/);
    assert.match(entry, /btn btn-primary re-footer-btn re-print-btn/);
    assert.doesNotMatch(entry, /foot\.style\.justifyContent/);
    const css = read('shared/pages/result-entry.css');
    assert.match(css, /#entryFooter\.re-entry-footer\{[^}]*position:sticky/);
    assert.match(css, /\.re-report-type select\{[^}]*width:210px/);
    assert.match(css, /\.re-footer-btn,\n\.re-picker-footer \.re-footer-btn\{[^}]*white-space:nowrap/);
    assert.match(css, /@media \(max-width:860px\)[\s\S]*re-report-actions\{\s*display:grid/);
    assert.match(css, /@media \(max-width:560px\)/);
    // Sibling bars swept.
    assert.match(read('shared/labcore-print-preview.js'), /lc-pp-btn\{[^}]*white-space:nowrap/);
    assert.match(read('shared/labcore-report-centre.js'), /rc-b\{[^}]*white-space:nowrap/);
    assert.match(read('scan-results.html'), /scan-actions/);
    assert.match(read('report-viewer.html'), /viewer-actions \.btn-viewer \{ white-space: nowrap/);
    assert.doesNotMatch(read('shared/labcore-responsive.css'),
      /button,\.btn,\.lc-btn\{[^}]*overflow-wrap:anywhere/);
  });
});
