// v8.9.47 — breadcrumb + Back navigation coverage (Jacob, 2027-01-02).
// Home > Register Patients > Bill Patient on every authenticated page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const nav = read('shared/labcore-nav.js');
const css = read('shared/labcore-nav.css');
const section = nav.slice(nav.indexOf('v8.9.47 BREADCRUMBS'));

const EXCLUDED = ['login.html', 'report-viewer.html', 'index.html',
  'clear-browser-data.html', 'security-setup.html', 'consultation.html'];

test('every authenticated page has a breadcrumb route; exclusions documented', () => {
  const pages = fs.readdirSync(root).filter((f) => f.endsWith('.html'));
  assert.ok(pages.length >= 60, 'page inventory present');
  for (const page of pages) {
    const html = read(page);
    if (EXCLUDED.includes(page)) {
      assert.ok(section.includes("'" + page + "'"), page + ' documented as excluded');
      continue;
    }
    assert.ok(html.includes('aside class="sidebar"'), page + ' is authenticated (sidebar)');
    assert.ok(html.includes('labcore-nav.js'), page + ' loads shared nav');
    assert.ok(section.includes("'" + page + "':"), page + ' has a breadcrumb route');
  }
});

test('trails match Jacob examples and parent pages exist', () => {
  assert.ok(section.includes("'patient-registration.html': ['Register Patients', 'dashboard.html']"));
  assert.ok(section.includes("'day-close.html': ['End-of-Day / Shift Close', 'admin-management.html']"));
  assert.ok(section.includes("'reports.html': ['Analytics', 'dashboard.html']"));
  assert.ok(section.includes("'Bill Patient'"), 'contextual Bill Patient crumb');
  assert.ok(section.includes('Shift Analytics'), 'Analytics > My Desk > Shift Analytics');
  // every parent referenced is itself a route
  const parents = [...section.matchAll(/': \['[^']+', '([a-z-]+\.html)'\]/g)].map((m) => m[1]);
  for (const p of parents) assert.ok(section.includes("'" + p + "':"), 'parent route ' + p);
});

test('accessible, clickable ancestors, current marked, safe Back fallback', () => {
  assert.ok(section.includes('aria-label="Breadcrumb"'));
  assert.ok(section.includes('aria-current="page"'));
  assert.ok(section.includes('lc-crumb-link'));
  assert.ok(section.includes('lc-back-btn'));
  assert.ok(section.includes('history.back()'));
  assert.ok(section.includes("parent || 'dashboard.html'"), 'direct-open fallback to parent/Home');
  assert.ok(section.includes('login'), 'Back never targets login');
});

test('role safety: inaccessible ancestors omitted, nothing stored, no patient data', () => {
  assert.ok(section.includes('canOpen'));
  assert.ok(section.includes('sidebarPages'), 'tick lists respected');
  assert.ok(section.includes('effectiveRoles'), 'custom roles respected');
  assert.ok(section.includes('ADMIN_ONLY'));
  assert.ok(section.includes('lcIsSonographerOnly'), 'sonographer DICOM rule kept');
  assert.ok(!/localStorage|sessionStorage/.test(section), 'no browser storage writes');
  assert.ok(!/fullName|patientName/.test(section), 'no patient names in crumbs');
});

test('responsive collapse + print exclusion + hamburger clearance', () => {
  assert.ok(css.includes('.lc-breadcrumb-bar'));
  assert.ok(css.includes('@media (max-width: 560px)'));
  assert.ok(css.includes('.lc-crumb-mid { display: none; }'), 'middle crumbs collapse on phones');
  assert.ok(css.includes('.lc-crumb-ellipsis'));
  assert.ok(/@media print \{\s*\.lc-breadcrumb-bar \{ display: none !important; \}/.test(css),
    'no breadcrumbs in print/PDF');
  assert.ok(!css.includes('margin-left: 52px'), 'v8.9.49: no phantom breadcrumb offset');
  assert.ok(css.includes(':focus-visible'), 'keyboard focus visible');
});

test('version bumped everywhere', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.51'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.51"));
  assert.ok(read('dashboard.html').includes('Breadcrumbs + Back button'));
  assert.equal(JSON.parse(read('package.json')).version, '8.9.51');
});

// ---- v8.9.47 addition: two-column Performed By / Approved By sign-off
const professionalTitle = require('../utils/professional-title');

test('sign-off: performer snapshot, same person both sides, legacy honesty', () => {
  const sci = { id: 's1', name: 'Ama Owusu', role: 'scientist', professional_title: null };
  const snap = professionalTitle.performerSnapshot(sci, '2027-01-02T09:00:00Z');
  assert.equal(snap.performedBy, 'Ama Owusu');
  assert.equal(snap.performedByDisplay, 'Ama Owusu, MLS');
  assert.equal(snap.performedAt, '2027-01-02T09:00:00Z');
  // cleared title -> name only
  const cleared = professionalTitle.performerSnapshot(
    { id: 's2', name: 'Kofi Mensah', role: 'scientist', professional_title: '' });
  assert.equal(cleared.performedByDisplay, 'Kofi Mensah');
  // legacy: submittedBy is performer evidence; validator never guessed
  const legacy = professionalTitle.enrichPerformerTitle(
    { submittedBy: 'Esi Boateng', submittedAt: '2027-01-01T10:00:00Z', validatedBy: 'Ama Owusu' },
    professionalTitle.staffTitleIndex([{ id: 's3', name: 'Esi Boateng', role: 'scientist', professional_title: null }]));
  assert.equal(legacy.performedByDisplay, 'Esi Boateng, MLS');
  const unknown = professionalTitle.enrichPerformerTitle({ validatedBy: 'Ama Owusu' }, null);
  assert.equal(unknown.performedBy || null, null);
});

test('sign-off surfaces: print/PDF/Word renderer + secure viewer two columns', () => {
  const print = read('shared/labcore-print.js');
  assert.ok(print.includes("sigColumn(performers.join('; '), 'Performed By'"));
  assert.ok(print.includes("sigColumn(approvers.join('; '), 'Approved By'"));
  assert.ok(print.includes('Performed By (scanned)'), 'imaging analogous labels');
  const viewer = read('report-viewer.html');
  assert.ok(viewer.includes('Performed By') && viewer.includes('Approved By'));
  const enc = read('labcore-backend/routes/encounters.js');
  assert.ok(enc.includes('performerSnapshot(req.user'), 'stamped at submission');
  assert.ok(read('labcore-backend/routes/public-reports.js').includes('performedByDisplay'));
  assert.ok(read('labcore-backend/routes/deliveries.js').includes('performedByDisplay'));
});

test('staff accounts actions fit: merged columns + sticky actions', () => {
  const staff = read('staff-accounts.html');
  assert.ok(staff.includes('sa-col-actions'));
  assert.ok(staff.includes('Role / Department'));
  assert.ok(staff.includes('Delete Account'));
  assert.ok(css.includes('.lc-actions-table'));
  assert.ok(nav.includes('lc-actions-table'), 'sibling wide tables tagged');
});

test('amendment process wording matches Jacob scenario (24h amend, day-5 request)', () => {
  const re = read('shared/pages/result-entry.js');
  assert.ok(re.includes('Amend…'), 'within-72h direct Amend button');
  assert.ok(re.includes('Request amendment…'), 'after-72h request button');
  assert.ok(re.includes('validated over 72 hours ago'));
  assert.ok(re.includes('does not change until approved and revalidated'));
  assert.ok(re.includes('Amendment History'), 'original preserved internally');
  const ar = read('amendment-requests.html');
  assert.ok(ar.includes('within 72 hours'));
  assert.ok(ar.includes('exact proposed change'));
});
