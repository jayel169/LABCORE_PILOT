// v8.9.18 — Jacob's 2026-12-30 list: newest first, amendment original,
// delivered status, merged Admin & Management + Income, My Account,
// analytics scoping, consultation removed. Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const sidebar = require('../utils/sidebar-pages');

test('newest first: patients, orders, specimens, payments, receipts, notifications', () => {
  assert.match(read('labcore-backend/routes/patients.js'),
    /ORDER BY created_at DESC, id DESC/);
  assert.match(read('labcore-backend/routes/encounters.js'),
    /ORDER BY COALESCE\(o\.ordered_at, e\.created_at\) DESC, o\.id DESC/);
  assert.match(read('labcore-backend/routes/specimens.js'),
    /ORDER BY s\.received_at DESC, s\.specimen_id DESC/);
  assert.match(read('labcore-backend/routes/billing.js'),
    /ORDER BY COALESCE\(received_at, created_at\) DESC, id DESC/);
  assert.match(read('labcore-backend/routes/misc.js'),
    /ORDER BY printed_at DESC, receipt_number DESC/);
  assert.match(read('results-ready.html'), /rows\.sort\(function \(a, b\)/);
});

test('amendment snapshots the original server-side and prints it', () => {
  const enc = read('labcore-backend/routes/encounters.js');
  assert.match(enc, /originalSnapshot/);
  assert.match(enc, /updated\.previousValidation = originalSnapshot/);
  assert.match(enc, /wasDelivered/);
  assert.match(enc, /pending\.after = \{/);
  const print = read('shared/labcore-print.js');
  assert.match(print, /AMENDED RESULT — copy of the original/);
  assert.match(print, /Original comment/);
  const entry = read('shared/pages/result-entry.js');
  assert.match(entry, /Original validated by/);
});

test('rejected specimen cannot be entered or validated; recollection exists', () => {
  const enc = read('labcore-backend/routes/encounters.js');
  assert.match(enc, /specimen_rejected/);
  assert.match(enc, /recollection specimen instead/);
  const lab = read('labcore-backend/utils/labpower.js');
  assert.match(lab, /specimen_has_validated_result/);
  assert.match(lab, /recollection-requested/);
  assert.match(lab, /notifyRoles\(req, \['receptionist', 'scientist'\]/);
});

test('delivered status: lab + imaging endpoints, print/send hooks', () => {
  const enc = read('labcore-backend/routes/encounters.js');
  assert.match(enc, /orders\/:orderId\/delivered/);
  assert.match(enc, /result\.delivered/);
  assert.match(enc, /use_delivered_endpoint/);
  const imaging = read('labcore-backend/routes/imaging.js');
  assert.match(imaging, /studies\/:id\/delivered/);
  assert.match(imaging, /imaging\.report\.delivered/);
  const centre = read('shared/labcore-report-centre.js');
  assert.match(centre, /markDelivered\('print'\)/);
  assert.match(centre, /Mark delivered/);
  assert.match(read('requests.html'), /'Delivered','ok'/);
  assert.match(read('shared/pages/result-entry.js'), /delivered:.*'Delivered'/);
});

test('acknowledged criticals stop displaying on the dashboard', () => {
  const dash = read('dashboard.html');
  assert.match(dash, /showCritical = Number\(summary\.unacknowledged\) > 0/);
  assert.match(read('shared/labcore-critical-poller.js'), /acknowledgedAt/);
});

test('merged Admin & Management with top tabs; sidebar deduped + migrated', () => {
  const nav = read('shared/labcore-nav.js');
  assert.match(nav, /Admin & Management', 'admin-management\.html'/);
  assert.ok(!nav.includes("'Management Reports',  'management-reports.html',     'admin'"));
  assert.ok(!nav.includes("'Income Report'"));
  assert.match(read('shared/labcore-admin-tabs.js'), /Management Reports/);
  assert.match(read('admin-management.html'), /What is where/);
  const migrated = sidebar.parseSidebarPages(JSON.stringify(
    ['dashboard.html', 'income-list.html', 'settings.html', 'activity-reports.html']));
  assert.ok(migrated.includes('income-report.html'));
  assert.ok(migrated.includes('admin-management.html'));
  const validated = sidebar.validateSidebarPages(['management-reports.html']);
  assert.deepEqual(validated.sidebarPages, ['admin-management.html']);
});

test('merged Income & Payments with visit table and filters', () => {
  const page = read('income-report.html');
  for (const label of ['Visit Income', 'Payments', 'Visit ID', 'Diagnostic request(s)',
    'Total billed', 'Discount', 'Amount paid', 'Billing status', 'Registered by', 'Timestamp']) {
    assert.ok(page.includes(label), 'missing ' + label);
  }
  assert.match(read('income-list.html'), /income-report\.html#tab=payments/);
  const commission = read('labcore-backend/routes/commission.js');
  assert.match(commission, /\/income\/visits/);
  assert.match(commission, /Refund due/);
  assert.match(read('labcore-backend/routes/patients.js'), /enc\.registeredBy = req\.user\.name/);
});

test('My Account: real staff account + full-password email change', () => {
  const page = read('my-account.html');
  assert.ok(!page.includes('lcGetStaff'));
  assert.match(page, /\/auth\/change-email/);
  assert.match(page, /type="password"/);
  const auth = read('labcore-backend/routes/auth.js');
  assert.match(auth, /change-email/);
  assert.match(auth, /account\.email_changed/);
});

test('analytics: My Desk for all, logistics department-scoped', () => {
  const reports = read('reports.html');
  assert.match(reports, /radiologist: \['mine', 'tests', 'logistics'\]/);
  assert.match(reports, /My Desk/);
  const analytics = read('labcore-backend/routes/analytics.js');
  assert.match(analytics, /LOGISTICS_SCOPE/);
  assert.match(analytics, /scopeLogistics/);
  assert.match(analytics, /stripMoney/);
  assert.match(read('shared/labcore-nav.js'), /'radiologist'\]/);
});

test('consultation concept removed; visit wording; history preserved', () => {
  assert.match(read('consultation.html'), /requests\.html/);
  assert.ok(!fs.existsSync(path.join(root, 'shared/pages/consultation.js')));
  assert.ok(!read('shared/labcore-search.js').includes('Consultation Workspace'));
  assert.ok(!read('appointments.html').includes('<option>Consultation</option>'));
  // Historical consultation bills still price via the legacy charge path.
  assert.match(read('labcore-backend/utils/encounter-charges.js'), /'Consultation'/);
  assert.match(read('price-management.html'), /Other Services/);
});
