// v8.9.52 Area 3 — toast redesign + frontend audit bugs (B1/B2/H1/H2/H4/H5/H7).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('toast stack: types, options, queue, dedupe, pause, a11y, reduced motion', () => {
  const m = read('shared/labcore-messages.js');
  for (const t of ['success', 'info', 'warning', 'error', 'critical']) assert.match(m, new RegExp(t + ':'));
  assert.match(m, /MAX_VISIBLE = 4/);
  assert.match(m, /dedupeKey/);
  assert.match(m, /persistent/);
  assert.match(m, /action\.label/);
  assert.match(m, /lc-toast-progress/);
  assert.match(m, /mouseenter.*touchstart.*focusin/s);
  assert.match(m, /width:44px;height:44px/);
  assert.match(m, /aria-live.*assertive/);
  assert.match(m, /prefers-reduced-motion/);
  assert.match(m, /safe-area-inset-top/);
  assert.match(m, /--lc-z-toast/);
  assert.match(m, /lc-search-clear/);
});

test('notifications + critical poller merge into the one stack', () => {
  const n = read('shared/labcore-notifications.js');
  assert.doesNotMatch(n, /ensureToastHost|lc-notif-toast/);
  assert.match(n, /window\.lcMessage\(body, type/);
  assert.match(n, /persistent: type === 'critical'/);
  const c = read('shared/labcore-critical-poller.js');
  assert.match(c, /'critical', \{/);
  assert.match(c, /persistent: true/);
  assert.match(c, /label: 'View', href: 'critical-followup\.html'/);
  // seen only on dismiss, not on show
  assert.match(c, /onDismiss: function \(\) \{ window\.lcMarkCriticalSeen\(id\); \}/);
});

test('B1 offline-queued result work never reads as success', () => {
  const r = read('shared/pages/result-entry.js');
  assert.match(r, /savedOrder\.waitingToSync/);
  assert.match(r, /return 'waiting';/);
  for (const w of ['This result', 'This validation', 'This rejection', 'This amendment']) {
    assert.match(r, new RegExp("waitingSyncToast\\('" + w + "'\\)"));
  }
  assert.match(r, /'Submitted for validation'/);
  assert.match(r, /title: 'Validated'/);
  assert.match(r, /'Saved · ' \+ time/);
  assert.match(r, /Auto-save failed/);
  assert.match(r, /'critical', \{ title: 'Critical result flagged'/);
  assert.doesNotMatch(r, /flagged as CRITICAL', 'success'/);
});

test('B2 critical queue keeps every alert', () => {
  const r = read('shared/pages/result-entry.js');
  assert.doesNotMatch(r, /pendingCriticalQueue = \[entry\]/);
  assert.match(r, /more critical result/);
  assert.match(r, /displayCritical\(pendingCriticalQueue\[0\]\); \/\/ next critical/);
});

test('H1 one sidebar width variable', () => {
  const nav = read('shared/labcore-nav.css');
  const resp = read('shared/labcore-responsive.css');
  const pol = read('shared/labcore-polish.css');
  assert.match(nav, /--lc-sidebar-gap/);
  assert.doesNotMatch(nav, /width: 244px/);
  assert.doesNotMatch(resp, /--lc-sidebar-w,244px/);
  assert.doesNotMatch(pol, /width:76px/);
  assert.match(pol, /lc-nav-rail\{--lc-sidebar-w:92px\}/);
});

test('H2 mini-login on authenticated pages, opaque, trapped, pill', () => {
  for (const page of ['cash-up.html','daily-summary.html','day-close.html','go-live.html',
    'income-list.html','lab-quality.html','refunds.html','sample-rejection-report.html',
    'scan-results.html','test-volume.html']) {
    assert.match(read(page), /labcore-ui\.js/, page);
  }
  const ui = read('shared/labcore-ui.js');
  assert.match(ui, /rgba\(7,28,24,\.94\)/);
  assert.match(ui, /blur\(16px\)/);
  assert.match(ui, /ev\.key !== 'Tab'/);
  assert.match(read('shared/labcore-connectivity.js'), /lcShowSessionLogin\('expired'\)/);
});

test('H4 receipt print truthfulness', () => {
  const r = read('shared/labcore-receipts.js');
  assert.match(r, /spec\.id === 'custom' && spec\.heightMm/);
  assert.match(r, /doc\.images/);
  assert.match(r, /Receipt may be clipped/);
  assert.match(r, /recordReprintsNow/);
  assert.doesNotMatch(read('receipts.html'), /Sent to print/);
  assert.doesNotMatch(read('income-list.html'), /Sent to print/);
  assert.doesNotMatch(read('billing.html'), /lcRecordReceiptReprint\) window\.lcRecordReceiptReprint\(no\)/);
});

test('H5 labels: full selection, dialog-time audit, clear, focus link', () => {
  const l = read('label-designer.html');
  assert.doesNotMatch(l, /queueCache\.filter/);
  assert.match(l, /lcSpecimenAll\(\)/);
  assert.match(l, /Print dialog opened for/);
  assert.match(l, /queueSearch'\); if \(q\) q\.value = ''/);
  assert.match(l, /__ldParams\.get\('focus'\)/);
});

test('H7 global search role-aware, server-backed, no dead imaging link', () => {
  const s = read('shared/labcore-search.js');
  assert.doesNotMatch(s, /imaging-worklist/);
  assert.match(s, /radiographer\.html/);
  assert.match(s, /sonographer\.html/);
  assert.match(s, /function canAccess\(page\)/);
  assert.match(s, /sidebarPages/);
  assert.match(s, /lcApiSearchPatients/);
  assert.match(s, /lc-cmdk-clear/);
});

test('Audit Trail button is implemented', () => {
  assert.match(read('shared/pages/result-entry.js'), /function showAuditTrailForCase\(\)/);
});
