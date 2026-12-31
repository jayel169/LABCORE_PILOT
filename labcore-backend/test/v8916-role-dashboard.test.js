// v8916-role-dashboard.test.js — Jacob point 4 (2026-12-29):
// "Why is radiographer seeing dashboard for lab etc" — dashboards must
// be strictly role-appropriate. Static hooks asserted in dashboard.html
// source (behaviour proven in browser verification): radiographer =
// radiography only, sonographer = sonography only (no DICOM viewer),
// radiologist = reporting queue only, scientist = lab only,
// receptionist = front desk, admin = everything, custom roles derive
// from ticked permissions narrowed by sidebar ticks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const dash = fs.readFileSync(path.join(root, 'dashboard.html'), 'utf8');

function section(id) {
  const start = dash.indexOf('id="' + id + '"');
  assert.ok(start >= 0, id + ' section exists');
  const end = dash.indexOf('</section>', start);
  return dash.slice(start, end);
}

test('role sections exist and are hidden until the scope is known', () => {
  for (const [id, scopeName] of [
    ['labDashboard', 'lab'],
    ['radiographyDashboard', 'radiography'],
    ['sonographyDashboard', 'sonography'],
    ['reportingDashboard', 'reporting'],
    ['frontDesk', 'frontdesk']
  ]) {
    assert.ok(dash.includes('id="' + id + '"'), id + ' present');
    assert.ok(section(id).includes('data-dashboard-scope="' + scopeName + '"'),
      id + ' carries scope ' + scopeName);
    assert.ok(dash.includes(
      'body[data-dashboard-scopes~="' + scopeName + '"] [data-dashboard-scope="' + scopeName + '"]'),
      'CSS reveals ' + scopeName + ' only for that scope');
  }
  assert.ok(dash.includes('[data-dashboard-scope] { display: none !important; }'),
    'sections hidden by default (no lab flash for imaging roles)');
  assert.ok(dash.includes("document.body.setAttribute('data-dashboard-scopes'"),
    'JS publishes the signed-in scope');
});

test('standard roles map to their own work only; admin sees everything', () => {
  assert.ok(dash.includes("scope.radiography = dashRole === 'radiographer'"));
  assert.ok(dash.includes("scope.sonography = dashRole === 'sonographer'"));
  assert.ok(dash.includes("scope.reporting = dashRole === 'radiologist' || dashRole === 'doctor'"));
  assert.ok(dash.includes("scope.lab = ['scientist', 'lab_manager', 'doctor', 'nurse'].indexOf(dashRole) >= 0"));
  assert.ok(dash.includes("scope.frontdesk = dashRole === 'receptionist' || dashRole === 'billing'"));
  assert.ok(dash.includes("effRoles.indexOf('admin') >= 0 || dashUser.hasAdminPower"),
    'admin (incl. custom admin-power) scope');
  assert.ok(dash.includes('admin: true, lab: true, radiography: true, sonography: true'),
    'admin gets every section');
  // Existing auth helpers reused, not reinvented.
  assert.ok(dash.includes('window.lcEffectiveRoles'));
  assert.ok(dash.includes('window.lcIsCustomRole'));
  assert.ok(dash.includes('window.lcUserSidebarPages'));
});

test('custom roles derive from permissions, sidebar ticks only narrow', () => {
  assert.ok(dash.includes("scope.lab = hasPerm('lab.view', 'lab.results', 'lab.specimens')"));
  assert.ok(dash.includes("scope.radiography = hasPerm('imaging.upload')"));
  assert.ok(dash.includes("scope.sonography = hasPerm('imaging.upload', 'imaging.report')"));
  assert.ok(dash.includes("scope.reporting = hasPerm('imaging.view', 'imaging.report')"));
  assert.ok(dash.includes("scope.money = hasPerm('billing.view', 'billing.payments', 'billing.refunds')"));
  // A stock-only custom role (effective radiographer/radiologist via
  // stock permissions) must not inherit an imaging dashboard: scope
  // comes from the permission list above, never from effRoles alone.
  assert.ok(!dash.includes("scope.radiography = effRoles"),
    'radiography scope is not granted by effective role alone');
  for (const page of ['result-entry.html', 'radiographer.html', 'sonographer.html',
    'radiologist-console.html', 'billing.html']) {
    assert.ok(dash.includes("ticked(['" + page) || dash.includes("'" + page + "'"),
      'sidebar tick narrowing mentions ' + page);
  }
  assert.ok(dash.includes("if (scope.radiography && !ticked(['radiographer.html'])) scope.radiography = false"));
  assert.ok(dash.includes("if (scope.sonography && !ticked(['sonographer.html'])) scope.sonography = false"));
  assert.ok(dash.includes("if (scope.reporting && !ticked(['radiologist-console.html'])) scope.reporting = false"));
});

test('radiographer section is radiography only — no lab cards or links', () => {
  const rad = section('radiographyDashboard');
  for (const id of ['radRequested', 'radAcquired', 'radUnassigned',
    'radAwaitingReport', 'radSigned', 'listRadiography']) {
    assert.ok(rad.includes('id="' + id + '"'), 'radiography card ' + id);
  }
  for (const label of ['Requested', 'Acquired / in progress',
    'Awaiting assignment', 'Awaiting report', 'Signed reports']) {
    assert.ok(rad.includes(label), 'radiography label ' + label);
  }
  for (const leak of ['Awaiting specimen', 'Ready to type', 'Pending validation',
    'statAwaiting', 'statReady', 'statPending', 'result-entry.html',
    'lab-reception.html', 'sonographer.html', 'radiologist-console.html']) {
    assert.ok(!rad.includes(leak), 'radiography section has no ' + leak);
  }
  assert.ok(rad.includes('href="radiographer.html"'), 'links to radiographer worklist');
});

test('sonographer section is sonography only — no DICOM viewer, no lab', () => {
  const sono = section('sonographyDashboard');
  for (const id of ['sonoRequested', 'sonoAcquired', 'sonoUnassigned',
    'sonoAwaitingReport', 'sonoSigned', 'listSonography']) {
    assert.ok(sono.includes('id="' + id + '"'), 'sonography card ' + id);
  }
  assert.ok(sono.includes('href="sonographer.html"'));
  for (const leak of ['dicom-viewer', 'Awaiting specimen', 'result-entry.html',
    'lab-reception.html', 'radiographer.html', 'radiologist-console.html']) {
    assert.ok(!sono.includes(leak), 'sonography section has no ' + leak);
  }
  // No DICOM-viewer link anywhere on the dashboard; the only mention
  // is the Needs-attention guard that rewrites such links away.
  assert.ok(!dash.includes('href="dicom-viewer'), 'no DICOM viewer shortcut');
  assert.ok(dash.includes('window.lcIsSonographerOnly'),
    'needs-attention DICOM guard for sonographer-only');
});

test('radiologist section is the reporting queue only', () => {
  const rep = section('reportingDashboard');
  for (const id of ['repUnassigned', 'repAwaiting', 'repReporting',
    'repSigned', 'listReporting']) {
    assert.ok(rep.includes('id="' + id + '"'), 'reporting card ' + id);
  }
  assert.ok(rep.includes('href="radiologist-console.html"'));
  for (const leak of ['Awaiting specimen', 'Ready to type', 'Pending validation',
    'result-entry.html', 'lab-reception.html', 'id="repRequested"']) {
    assert.ok(!rep.includes(leak), 'reporting section has no ' + leak);
  }
  assert.ok(dash.includes("if (kind === 'reporting' && b === 'requested') return false"),
    'reporting list starts once images exist');
});

test('scientist lab section keeps specimen / ready-to-type / validation', () => {
  const lab = section('labDashboard');
  for (const id of ['statAwaiting', 'statReady', 'statPending', 'statDone',
    'listAwaiting', 'listReady', 'listPending']) {
    assert.ok(lab.includes('id="' + id + '"'), 'lab card/list ' + id);
  }
  assert.ok(lab.includes('Awaiting specimen'));
  assert.ok(lab.includes('Ready to type results'));
  assert.ok(lab.includes('Pending validation'));
  assert.ok(!lab.includes('radiographer.html') && !lab.includes('sonographer.html'),
    'lab section has no imaging worklist links');
});

test('data fetching follows scope: imaging roles never fetch the lab queue', () => {
  assert.ok(dash.includes('if (!scope.lab || patientsLoading || !window.lcApiGetPatients) return'),
    'patients/lab queue fetched for lab scope only');
  assert.ok(dash.includes('if (!hasImagingScope() || imagingLoading) return'),
    'imaging fetched for imaging scopes only');
  assert.ok(dash.includes("modality: 'US'"), 'sonography-only fetch is US-only');
  assert.ok(dash.includes("var RADIOGRAPHY_MODALITIES = ['XR', 'CT', 'MRI', 'MG', 'FL']"),
    'radiography modality list matches radiographer.html');
  assert.ok(dash.includes("if (kind === 'radiography') return mod !== 'US'"));
  assert.ok(dash.includes("if (kind === 'sonography') return mod === 'US'"));
  // Critical-alert cards stay lab/clinical only, custom lab included.
  assert.ok(dash.includes('var canCritical = scope.lab'));
  // Live refresh kept for both queues.
  assert.ok(dash.includes('setInterval(refreshPatients, 30000)'));
  assert.ok(dash.includes('setInterval(refreshImaging, 30000)'));
  assert.ok(dash.includes("document.addEventListener('visibilitychange'"));
});

test('shortcuts and role actions follow scope (no lab links for imaging)', () => {
  const qlStart = dash.indexOf('function renderQuickLinks()');
  const ql = dash.slice(qlStart, dash.indexOf('INIT', qlStart));
  assert.ok(ql.includes('if (scope.lab)'), 'lab shortcuts gated');
  assert.ok(ql.includes('if (scope.radiography)'));
  assert.ok(ql.includes('if (scope.sonography)'));
  assert.ok(ql.includes('if (scope.reporting)'));
  assert.ok(!ql.includes('dicom-viewer'), 'no DICOM quick link');
  const raStart = dash.indexOf('function renderRoleActions()');
  const ra = dash.slice(raStart, dash.indexOf('renderRoleActions();', raStart));
  assert.ok(ra.includes("if (scope.radiography) { add('radiographer.html', 'My Worklist'); add('diagnostic-reports.html', 'Reports'); }"),
    'radiographer actions stay in radiography (not radiologist console)');
  assert.ok(ra.includes("if (scope.sonography) { add('sonographer.html', 'My Worklist')"));
  assert.ok(ra.includes("if (scope.lab) { add('result-entry.html'"));
});

test('front desk: pure reception hides the rest, mixed/admin keep sections', () => {
  assert.ok(dash.includes('if (!scope.frontdesk) return'));
  assert.ok(dash.includes('var soleScope = !scope.lab && !scope.radiography && !scope.sonography && !scope.reporting'));
  assert.ok(dash.includes('if (soleScope) {'), 'hide-others only for pure front desk');
  assert.ok(dash.includes('if (!scope.money) {'), 'money section gated by money scope');
  assert.ok(dash.includes('if (scope.money) { loadMoney();'),
    'money totals not fetched without money scope');
});

test('needs attention is scope-filtered on the client too', () => {
  assert.ok(dash.includes("c.key === 'specimen-waiting' || c.key === 'awaiting-validation') return !!scope.lab"));
  assert.ok(dash.includes("c.key === 'unpaid-balance') return !!scope.money"));
  assert.ok(dash.includes("c.key === 'imaging-report') return !!(scope.radiography || scope.sonography || scope.reporting)"));
  assert.ok(dash.includes('id="needsAttention"'), 'needs attention section kept');
});

test("what's-new updated; cache-bust versions bumped", () => {
  assert.ok(dash.includes("What's new in v8.9.33"));
  assert.ok(dash.includes('Newest first everywhere'));
  assert.ok(dash.includes('?v=8.9.33'), 'asset versions bumped to v8.9.18');
  assert.ok(!dash.includes('?v=8.9.16'), 'no stale v8.9.16 asset versions');
  assert.ok(!dash.includes('localStorage.setItem'),
    'dashboard stores nothing (no sensitive data) in localStorage');
});
