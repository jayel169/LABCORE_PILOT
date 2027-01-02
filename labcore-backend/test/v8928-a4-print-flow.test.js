// v8.9.29 — Jacob 2026-12-30: "Printing results... the context
// gets out of the a4 sheet". Long result/report content must wrap
// and flow across A4 pages, never clip outside the sheet.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('central print engine: A4 portrait, wrapping, fixed tables, page flow', () => {
  const js = read('shared/labcore-print.js');
  assert.match(js, /@page \{ size: A4 portrait; margin: 14mm/);
  assert.match(js, /overflow-wrap: anywhere/);
  assert.match(js, /thead \{ display: table-header-group; \}/);
  assert.match(js, /tr \{ break-inside: avoid;/);
  // Whole panels/sections must be allowed to break across pages.
  assert.match(js, /\.crit-banner, \.notice, \.panel-block \{ break-inside: auto;/);
  assert.match(js, /\.rep-sec \{ margin: 0 0 13px; break-inside: auto;/);
  assert.ok(!/\.panel-block \{ page-break-inside: avoid/.test(js), 'panel not forced onto one page');
  assert.match(js, /\.result-table, \.kv \{ table-layout: fixed; \}/);
  assert.match(js, /\.rep-docx table \{[^}]*table-layout: fixed/);
  assert.match(js, /grid-template-columns: minmax\(0, 1\.15fr\) minmax\(0, 1fr\)/);
  assert.match(js, /img, svg \{ max-width: 100%; \}/);
});

test('secure viewer and scan page print inside A4', () => {
  for (const f of ['report-viewer.html', 'scan-results.html', 'shared/labcore-report.css']) {
    const s = read(f);
    assert.match(s, /@page \{ size: A4 portrait; margin: 12mm; \}/, f);
    assert.match(s, /table-layout: fixed/, f);
    assert.match(s, /overflow-wrap: anywhere/, f);
    assert.match(s, /display: table-header-group/, f);
  }
});

test('diagnostic imaging print routes through central A4 engine', () => {
  const s = read('diagnostic-reports.html');
  assert.match(s, /lcPrintImagingReport\(study, current\)/);
  assert.ok(!/max-width:800px;margin:0 auto;padding:24px/.test(s), 'no inline unpaged print layout');
});

test('version bumped to 8.9.36', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.48'));
  assert.match(read('package.json'), /"version": "8\.9\.48"/);
  assert.ok(read('result-entry.html').includes('?v=8.9.48'));
});
