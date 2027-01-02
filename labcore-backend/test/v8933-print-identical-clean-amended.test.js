// v8.9.33 — Save as PDF/Word look exactly like printing; patient
// template shows clean final result only (no amended-original box),
// original preserved internally. Fictional/static checks only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('version bumped to 8.9.36', () => {
  assert.match(read('package.json'), /"version": "8\.9\.48"/);
  assert.match(read('dashboard.html'), /What's new in v8\.9\.48/);
  assert.doesNotMatch(read('dashboard.html'), /\?v=8\.9\.33/);
});

test('patient template: no amended-original box, banner or reason', () => {
  const print = read('shared/labcore-print.js');
  assert.doesNotMatch(print, /AMENDED RESULT — copy of the original/);
  assert.doesNotMatch(print, /REVISED RESULT/);
  assert.doesNotMatch(print, /AMENDED REPORT/);
  assert.match(print, /clean\s*\n?\s*final result only/);
});

test('original preserved internally: history, queue, audit paths intact', () => {
  const entry = read('shared/pages/result-entry.js');
  assert.match(entry, /Amendment History/);
  assert.match(entry, /Original validated by/);
  assert.match(read('labcore-backend/routes/lab-amendment-requests.js'),
    /previousValidation: before/);
  assert.match(read('labcore-backend/routes/encounters.js'),
    /updated\.previousValidation = originalSnapshot/);
});

test('secure viewer payload carries final results only', () => {
  const deliveries = read('labcore-backend/routes/deliveries.js');
  const ordersMap = deliveries.slice(deliveries.indexOf('orders: orders.map'));
  assert.doesNotMatch(ordersMap.slice(0, 600), /amendments|previousValidation/);
  assert.doesNotMatch(read('report-viewer.html'), /AMENDED RESULT/);
});

test('save PDF/Word render from print HTML, no upload/localStorage', () => {
  const save = read('shared/labcore-report-save.js');
  assert.match(save, /lc-report-save-holder/);
  assert.match(save, /color-mix/);
  assert.match(save, /pageMargins/);
  assert.doesNotMatch(save, /localStorage\.setItem/);
  assert.doesNotMatch(save, /fetch\(/);
});
