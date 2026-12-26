// v8.7 regression: sidebar variations choosable in Theme Settings and the
// notification bell + connectivity pill are draggable by touch/mouse.
// Jacob: "The notification icon can't be moved anywhere. Also these are
// the variations of the sidebar I want to be choosing from in themes."
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('v8.7 sidebar variations + draggable bell/pill', async (t) => {
  const polish = read('shared/labcore-polish.css');
  const nav = read('shared/labcore-nav.js');
  const notif = read('shared/labcore-notifications.js');
  const conn = read('shared/labcore-connectivity.js');
  const settings = read('settings.html');
  const guard = read('shared/labcore-storage-guard.js');
  const sw = read('service-worker.js');

  await t.test('four reference sidebar variations exist with readable styles', () => {
    for (const id of ['glassy-light', 'glassy-dark', 'emerald', 'workspace']) {
      assert.ok(polish.includes(`html[data-sidebar="${id}"] .sidebar`), id + ' css');
      assert.ok(settings.includes(`value="${id}"`), id + ' option');
      assert.ok(settings.includes(`id:'${id}'`), id + ' picker card');
    }
    // existing styles kept
    for (const id of ['dark', 'glass', 'solid', 'light', 'custom']) {
      assert.ok(settings.includes(`value="${id}"`), id + ' kept');
    }
    assert.ok(polish.includes('backdrop-filter:blur(20px)'), 'glass blur');
    assert.ok(polish.includes('html.lc-nav-rail'), 'icon rail mode');
    assert.ok(nav.includes('lc-nav-search') && nav.includes('lc-account-head'), 'search + account header');
    assert.ok(settings.includes('sidebarStylePicker') && settings.includes('pickSidebarStyle'), 'visual picker');
  });

  await t.test('bell and pill draggable: touch-action, threshold, snap, persist, reset', () => {
    assert.ok(nav.includes('window.lcMakeDraggable'), 'shared drag helper');
    assert.ok(nav.includes('lcJustDragged'), 'tap vs drag threshold guard');
    assert.ok(nav.includes('setPointerCapture'), 'pointer capture');
    assert.ok(polish.includes('.lc-draggable{touch-action:none!important'), 'touch-action none (Android drag fix)');
    assert.ok(notif.includes("lcMakeDraggable(bell, { key: 'lc_bell_pos' })"), 'bell draggable + persisted');
    assert.ok(notif.includes('lc-drag-grip'), 'bell grab affordance');
    assert.ok(conn.includes("lcMakeDraggable(el, { key: 'lc_pill_pos' })"), 'pill draggable + persisted');
    assert.ok(guard.includes('lc_bell_pos: 1') && guard.includes('lc_nav_rail: 1'), 'UI prefs allowed, nothing sensitive');
    assert.ok(settings.includes('lcResetFloatingWidgets'), 'settings reset both');
    assert.ok(sw.includes('labcore-v8.7'), 'service worker cache bumped so phones get new code');
  });

  await t.test('logout never covered: widgets hide when mobile menu open', () => {
    assert.ok(polish.includes('body.lc-nav-open .lc-notif-bell--float'), 'bell hidden with menu open');
    assert.ok(polish.includes('@media print{.lc-notif-bell--float'), 'hidden in print');
  });
});
