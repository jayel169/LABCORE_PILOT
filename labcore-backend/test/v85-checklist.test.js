// v8.5 hacker + design checklist regressions (static guards; live attack
// scenarios remain in security-v8.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('checklist: no secrets or AI endpoint shipped to browser', () => {
  const shared = fs.readdirSync(path.join(ROOT, 'shared'))
    .filter(f => f.endsWith('.js'))
    .map(f => read('shared/' + f)).join('\n');
  assert.doesNotMatch(shared, /JWT_SECRET|SMTP_PASS|ADMIN_PIN|sk-[A-Za-z0-9]{20,}/);
  const server = read('labcore-backend/server.js');
  assert.doesNotMatch(server, /\/api\/(ai|chat|llm|openai)/i, 'no AI endpoint to prompt-inject');
  assert.match(read('.gitignore'), /^\.env$/m);
  assert.match(read('.gitignore'), /node_modules/);
});

test('checklist: design polish present', () => {
  for (const page of ['login.html', 'index.html', 'report-viewer.html']) {
    assert.match(read(page), /og:title/, page + ' og title');
    assert.match(read(page), /og:image/, page + ' og image');
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'og-image.png')));
  const css = read('shared/labcore-polish.css');
  assert.match(css, /:focus-visible/);
  assert.match(css, /white-space:nowrap/);
  assert.match(css, /slashed-zero/);
  assert.match(css, /overflow-x:hidden/);
});

test('checklist: negative TAT rejected, roles are six', () => {
  process.env.DB_PATH = process.env.DB_PATH || ':memory:';
  const { parsePanelTat } = require('../utils/tat-target');
  assert.ok(parsePanelTat({ tatValue: -5, tatUnit: 'hours' }).error);
  assert.ok(parsePanelTat({ tatValue: 0, tatUnit: 'minutes' }).error);
  assert.equal(parsePanelTat({ tatValue: 90, tatUnit: 'minutes' }).hours, 1.5);
  const staff = read('labcore-backend/routes/staff.js');
  for (const role of ['admin', 'receptionist', 'scientist', 'radiographer', 'radiologist', 'sonographer']) {
    assert.match(staff, new RegExp("'" + role + "'"), role + ' assignable');
  }
});

test('v8.5 storage guard: no sensitive localStorage persistence', () => {
  const guard = fs.readFileSync(path.join(ROOT, 'shared/labcore-storage-guard.js'), 'utf8');
  assert.match(guard, /lcPurgeSensitiveStorage/);
  assert.match(guard, /labcore_current_user/); // sessionStorage minimal profile
  const pages = fs.readdirSync(ROOT).filter(f => f.endsWith('.html'));
  for (const pg of pages) {
    const html = fs.readFileSync(path.join(ROOT, pg), 'utf8');
    assert.ok(html.includes('labcore-storage-guard.js'), pg + ' loads storage guard');
  }
  const offline = fs.readFileSync(path.join(ROOT, 'shared/labcore-offline.js'), 'utf8');
  assert.match(offline, /24 \* 60 \* 60 \* 1000/); // 24h expiry
  assert.match(offline, /api\\\/auth/); // auth writes never queued
});
