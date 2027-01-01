// v8.9.21 — Jacob 2026-12-30: "Theres a discomfort button in register
// patient, pls take it off" (discomfort = DICOM). No DICOM button/link
// on the Register Patient page/flow; DICOM stays in the sidebar and on
// radiographer/radiologist pages; sonographer still never sees DICOM.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('Register Patient page has no DICOM button or link', () => {
  const html = read('patient-registration.html');
  assert.ok(!/dicom-viewer\.html/.test(html), 'no DICOM viewer link in page');
  assert.ok(!/profileDicomBtn/.test(html), 'profile DICOM button removed');
  assert.ok(!/>DICOM/.test(html), 'no DICOM-labelled button');
  const js = read('shared/pages/patient-registration.js');
  assert.ok(!/dicom-viewer\.html/.test(js), 'no DICOM viewer link built by page script');
  assert.ok(!/profileDicomBtn/.test(js), 'no dead profile DICOM handler');
  assert.ok(!/dicomLink/.test(js), 'no per-study DICOM link on this page');
});

test('registration flow and Bill patient now still present', () => {
  const html = read('patient-registration.html');
  assert.match(html, /Register New Patient/);
  assert.match(html, /id="profileBillBtn"/);
  const js = read('shared/pages/patient-registration.js');
  assert.match(js, /Bill patient now/);
  assert.match(js, /function saveNewPatient/);
});

test('DICOM access kept where it belongs; sonographer excluded', () => {
  const nav = read('shared/labcore-nav.js');
  assert.match(nav, /'DICOM Viewer',\s+'dicom-viewer\.html',\s+'lab',\s+\['radiographer', 'radiologist', 'admin'\]/);
  assert.match(read('radiographer.html'), /btnOpenDicom/);
  assert.match(read('radiologist-console.html'), /dicom/i);
  assert.ok(!/dicom-viewer\.html/.test(read('sonographer.html')), 'sonographer page has no DICOM viewer link');
});

test('version bumped to 8.9.36', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.40'));
  assert.match(read('package.json'), /"version": "8\.9\.40"/);
  assert.ok(read('patient-registration.html').includes('?v=8.9.40'));
  assert.ok(!read('patient-registration.html').includes('?v=8.9.18'));
});
