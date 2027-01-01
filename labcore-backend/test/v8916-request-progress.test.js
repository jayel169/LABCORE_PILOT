// v8916-request-progress.test.js — Jacob, 2026-12-29 point 6:
// "In diagnostic request, can we have that progress bar like we do
// have for the result entry." Static regression tests: the pure step
// logic is extracted from patient-registration.js and unit-tested;
// markup, CSS and wiring hooks are asserted in source (live phone
// behaviour is proven in the browser verification). Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const html = fs.readFileSync(path.join(root, 'patient-registration.html'), 'utf8');
const js = fs.readFileSync(
  path.join(root, 'shared/pages/patient-registration.js'), 'utf8');
const css = fs.readFileSync(
  path.join(root, 'shared/pages/patient-registration.css'), 'utf8');

/* Extract and run the pure step logic exactly as shipped. */
const pureMatch = js.match(
  /\/\* rq-progress-pure:start[\s\S]*?\*\/([\s\S]*?)\/\* rq-progress-pure:end \*\//);
assert.ok(pureMatch, 'pure step-logic block present with markers');
const sandbox = {};
vm.runInNewContext(pureMatch[1], sandbox);
assert.equal(typeof sandbox.computeRequestProgress, 'function');
/* JSON round-trip: vm-realm objects fail deepStrictEqual on prototype. */
const compute = input =>
  JSON.parse(JSON.stringify(sandbox.computeRequestProgress(input)));

function np(overrides) {
  return compute(Object.assign({
    existingPatient: false,
    patientMissing: ['full name', 'age / date of birth', 'sex', 'mobile number'],
    patientDoneCount: 0, patientTotal: 4,
    testsCount: 0,
    visitMissing: [], visitDoneCount: 0, visitTotal: 0,
    saveLabel: 'Create Patient & Open Encounter'
  }, overrides || {}));
}
function enc(overrides) {
  return compute(Object.assign({
    existingPatient: true,
    patientMissing: [], patientDoneCount: 0, patientTotal: 0,
    testsCount: 0,
    visitMissing: [], visitDoneCount: 0, visitTotal: 0,
    saveLabel: 'Create Encounter'
  }, overrides || {}));
}

test('new patient: blank form starts on Patient at 0%', () => {
  const s = np();
  assert.deepEqual(s.steps,
    { patient: 'now', tests: 'upcoming', visit: 'upcoming', save: 'upcoming' },
    'visit must not tick done on a blank form');
  assert.equal(s.percent, 0);
  assert.equal(s.ready, false);
  assert.match(s.hint, /Step 1 of 4 — Patient: still needed: full name/);
});

test('new patient: progress fills per required detail', () => {
  let s = np({ patientMissing: ['sex', 'mobile number'], patientDoneCount: 2 });
  assert.equal(s.steps.patient, 'now');
  assert.equal(s.percent, 40, '2 of 5 required details');

  s = np({ patientMissing: [], patientDoneCount: 4 });
  assert.deepEqual(s.steps,
    { patient: 'done', tests: 'now', visit: 'upcoming', save: 'upcoming' });
  assert.equal(s.percent, 80);
  assert.match(s.hint, /Step 2 of 4 — add at least one test or exam/);

  s = np({ patientMissing: [], patientDoneCount: 4, testsCount: 2 });
  assert.deepEqual(s.steps,
    { patient: 'done', tests: 'done', visit: 'done', save: 'now' },
    'optional visit details tick once nothing required is missing');
  assert.equal(s.percent, 100);
  assert.equal(s.ready, true);
  assert.match(s.hint, /Ready — check the tests and total, then Create Patient/);
});

test('tests added before patient details (invoice flow) still tick', () => {
  const s = np({
    patientMissing: ['age / date of birth', 'sex', 'mobile number'],
    patientDoneCount: 1, testsCount: 1
  });
  assert.deepEqual(s.steps,
    { patient: 'now', tests: 'done', visit: 'upcoming', save: 'upcoming' });
  assert.equal(s.percent, 40);
  assert.equal(s.ready, false);
});

test('conditional visit requirements block ready (Emergency triage)', () => {
  const s = np({
    patientMissing: [], patientDoneCount: 4, testsCount: 1,
    visitMissing: ['triage level'], visitDoneCount: 0, visitTotal: 1
  });
  assert.deepEqual(s.steps,
    { patient: 'done', tests: 'done', visit: 'now', save: 'upcoming' });
  assert.equal(s.percent, 83, '5 of 6 required details');
  assert.equal(s.ready, false);
  assert.match(s.hint, /Step 3 of 4 — Visit details: still needed: triage level/);

  const ward = np({
    patientMissing: [], patientDoneCount: 4, testsCount: 1,
    visitMissing: ['bed number'], visitDoneCount: 1, visitTotal: 2
  });
  assert.equal(ward.steps.visit, 'now');
  assert.equal(ward.percent, 86, '6 of 7 required details');
});

test('existing patient: Patient step starts done, Tests current', () => {
  let s = enc();
  assert.deepEqual(s.steps,
    { patient: 'done', tests: 'now', visit: 'upcoming', save: 'upcoming' });
  assert.equal(s.percent, 0);
  assert.match(s.hint, /Step 2 of 4/);

  s = enc({ testsCount: 1 });
  assert.deepEqual(s.steps,
    { patient: 'done', tests: 'done', visit: 'done', save: 'now' });
  assert.equal(s.percent, 100);
  assert.equal(s.ready, true);
  assert.match(s.hint, /then Create Encounter/);
});

test('both request modals carry the 4-step stepper markup', () => {
  for (const prefix of ['np', 'enc']) {
    assert.match(html, new RegExp('id="' + prefix + '_requestProgress"'));
    assert.match(html, new RegExp('id="' + prefix + '_requestBar" role="progressbar"'));
    assert.match(html, new RegExp('id="' + prefix + '_requestBarFill"'));
    assert.match(html, new RegExp('id="' + prefix + '_requestHint" aria-live="polite"'));
    for (const step of ['patient', 'tests', 'visit', 'save']) {
      assert.match(html, new RegExp(
        'data-rq-step="' + step + '" onclick="jumpToRequestStep\\(\'' +
        prefix + '\',\'' + step + '\'\\)"'),
        prefix + ' ' + step + ' step is a jump button');
      const anchor = prefix + '_step' + step[0].toUpperCase() + step.slice(1);
      assert.match(html, new RegExp('id="' + anchor + '"'),
        anchor + ' scroll target exists');
    }
    assert.match(html, new RegExp('id="' + prefix + '_saveBtn"'));
  }
  assert.equal((html.match(/class="rq-step /g) || []).length, 8,
    'four steps in each of the two modals');
  assert.match(html, /Tests \/ Exams/);
  assert.match(html, /Visit details/);
  assert.match(html, /Review &amp; save/);
  /* Phone short labels ride alongside the full labels. */
  assert.match(html, /rq-label-short" aria-hidden="true">Tests</);
  assert.match(html, /rq-label-short" aria-hidden="true">Visit</);
  assert.match(html, /rq-label-short" aria-hidden="true">Save</);
  /* Stepper sits in the sticky head of both modals. */
  assert.equal((html.match(/class="modal-head rq-head"/g) || []).length, 2);
});

test('stepper mirrors Result Entry styling and fits a phone', () => {
  assert.match(css, /\.modal-head\.rq-head \{ flex-wrap: wrap; \}/);
  assert.match(css, /\.rq-step\.now i \{[^}]*background: #0E6B61/,
    'teal current circle, as in result-entry.css');
  assert.match(css, /box-shadow: 0 0 0 4px rgba\(14, 107, 97, \.16\)/,
    'current-step halo, as in result-entry.css');
  assert.match(css, /\.rq-step\.done i \{ background: #2B7A4B/,
    'green done circle, as in result-entry.css');
  assert.match(css, /\.rq-step-sep\.done \{ background: #2B7A4B; \}/,
    'connector fills green when its step completes');
  assert.match(css, /\.rq-bar > span \{[^}]*transition: width/);
  assert.match(css, /\.rq-bar\.ready > span \{ background: #2B7A4B; \}/);
  assert.match(css, /scroll-margin-top: 150px/,
    'jump targets clear the sticky head + stepper');
  const phone = css.slice(css.indexOf('@media (max-width: 600px) {\n  .rq-progress'));
  assert.match(phone, /\.rq-step \.rq-label \{ display: none; \}/,
    'full labels hide on phone');
  assert.match(phone, /\.rq-step \.rq-label-short \{ display: inline; \}/,
    'short labels show on phone');
  assert.match(phone, /\.rq-steps \{ gap: 4px; \}/);
  assert.match(css, /\.rq-steps \{[^}]*flex-wrap: nowrap/,
    'one row, never sideways-scrolling');
  assert.match(css, /\.rq-progress \{[^}]*max-width: 100%/);
});

test('live wiring: typing, chips, scroll, jump and reset hooks', () => {
  /* Delegated live updates from either modal. */
  assert.match(js, /\['input', 'change', 'click'\]\.forEach/);
  assert.match(js, /t\.closest\('#newPatientModal'\)/);
  assert.match(js, /t\.closest\('#encounterModal'\)/);
  /* Chip add/remove updates immediately. */
  assert.match(js,
    /if \(prefix === 'np' \|\| prefix === 'enc'\) updateRequestProgress\(prefix\);/);
  /* Reset on open for new and existing patient alike. */
  assert.match(js, /onLocationChange\('np'\);\s*\n\s*resetRequestProgress\('np'\);/);
  assert.match(js, /resetRequestProgress\('enc'\);/);
  assert.match(js, /function resetRequestProgress\(prefix\) \{[^}]*modal\.scrollTop = 0;/s);
  /* Fresh registration does not inherit age / search text. */
  assert.match(js, /ageMode\.value = "age"; toggleAgeMode\("np"\)/);
  /* Scrollspy underlines the section in view; steps jump + focus. */
  assert.match(js, /document\.addEventListener\('scroll'/);
  assert.match(js, /rqViewing\[prefix\] = viewing;/);
  assert.match(js, /function jumpToRequestStep\(prefix, step\)/);
  assert.match(js, /scrollIntoView\(\{ behavior: behavior, block: 'start' \}\)/);
  assert.match(js, /prefers-reduced-motion/);
  /* Snapshot mirrors save validation, incl. conditional location. */
  assert.match(js, /function requestProgressSnapshot\(prefix\)/);
  assert.match(js, /loc === 'Emergency'/);
  assert.match(js, /\['Ward', 'ICU', 'HDU', 'Theatre', 'DayCase'\]/);
  assert.match(js, /a valid email for notifications/);
  /* Progress bar + aria state are kept in sync. */
  assert.match(js, /bar\.setAttribute\('aria-valuenow', String\(state\.percent\)\)/);
  assert.match(js, /btn\.setAttribute\('aria-current', 'step'\)/);
});

test('existing behaviour untouched: save, duplicate warning, versions', () => {
  assert.match(js, /async function saveNewPatient\(\)/);
  assert.match(js, /\/patients\/duplicate-check/);
  assert.match(js, /function showDuplicateWarning\(matches, newName\)/);
  assert.match(js, /function saveNewPatientConfirmed\(\)/);
  assert.match(js, /function createEncounter\(\)/);
  assert.match(html, /onclick="saveNewPatient\(\)"/);
  assert.match(html, /onclick="createEncounter\(\)"/);
  /* Global version bump applied. */
  assert.match(html, /patient-registration\.js\?v=8\.9\.37/);
  assert.match(html, /patient-registration\.css\?v=8\.9\.37/);
  assert.ok(!/\?v=8\.9\.16/.test(html), 'no stale v8.9.16 asset versions');
  /* The stepper module stores nothing in the browser. */
  const moduleBlock = js.slice(js.indexOf('DIAGNOSTIC-REQUEST PROGRESS STEPPER'));
  assert.ok(!/localStorage|sessionStorage/.test(moduleBlock),
    'no sensitive data in browser storage');
});
