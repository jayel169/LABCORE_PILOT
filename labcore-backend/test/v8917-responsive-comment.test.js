// v8917 — responsive overhaul + result comment + request progress.
// Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const panelImport = require('../utils/panel-import');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('panel import carries default_comment, old files without it still plan', () => {
  assert.ok(panelImport.COLUMNS.includes('default_comment'));
  const cats = [{ id: 'cat-1', name: 'Hematology' }];
  const withComment = panelImport.planImport([{
    panel_name: 'Demo Panel', panel_code: 'DEMO', department: 'Hematology',
    parameter_name: 'Haemoglobin', parameter_code: 'HB', result_mode: 'numeric',
    unit: 'g/dL', min: 11, max: 15, default_comment: 'Correlate clinically.'
  }], cats, [], 'create');
  assert.equal(withComment.errors.length, 0, JSON.stringify(withComment.errors));
  assert.equal(withComment.panels[0].defaultComment, 'Correlate clinically.');
  const legacy = panelImport.planImport([{
    panel_name: 'Demo Panel', panel_code: 'DEMO', department: 'Hematology',
    parameter_name: 'Haemoglobin', parameter_code: 'HB', result_mode: 'numeric'
  }], cats, [], 'create');
  assert.equal(legacy.errors.length, 0);
  assert.equal(legacy.panels[0].defaultComment, '');
});

test('comment pre-fills from panel default and blank never prints', () => {
  const entry = read('shared/pages/result-entry.js');
  assert.match(entry, /panelCfg\.defaultComment/);
  assert.match(entry, /panelComment === "-"\) panelComment = ""/);
  assert.match(read('shared/labcore-print.js'), /panelComment[\s\S]{0,120}!== '-'/);
  assert.match(read('report-viewer.html'), /panelComment[\s\S]{0,80}!== '-'/);
  assert.match(read('test-configuration.html'), /id="panelDefaultComment"/);
  const admin = read('labcore-backend/utils/admin-reports.js');
  assert.match(admin, /comment: clip\(String\(orderData\.panelComment/);
  assert.match(read('activity-reports.html'), /key:'comment',label:'Comment'/);
});

test('diagnostic requests list shows per-patient progress', () => {
  const page = read('requests.html');
  assert.match(page, /function progressOf/);
  assert.match(page, /Open patient \(/);
  assert.match(page, /req-bar/);
  assert.match(page, /'final'[\s\S]{0,200}awaiting validation/);
  assert.match(page, /itemStage\(x\)!=='cancelled'/);
});

test('responsive sheet loads last on every page at v8.9.18', () => {
  const pages = fs.readdirSync(root).filter(f => f.endsWith('.html'));
  assert.ok(pages.length >= 60);
  for (const page of pages) {
    const html = read(page);
    const idx = html.indexOf('labcore-responsive.css?v=8.9.49');
    assert.ok(idx > 0, page + ' missing responsive sheet');
    assert.ok(idx > html.indexOf('labcore-polish.css'), page + ' responsive must load after polish');
  }
  const css = read('shared/labcore-responsive.css');
  for (const bp of ['max-width:1024px', 'max-width:820px', 'max-width:700px', 'max-width:640px', 'max-width:480px']) {
    assert.ok(css.includes(bp), 'missing breakpoint ' + bp);
  }
  assert.match(css, /overflow-x:hidden/);
  assert.match(css, /safe-area-inset-bottom/);
});

test('critical acknowledgement persists server-side and dedupes', () => {
  const enc = read('labcore-backend/routes/encounters.js');
  assert.match(enc, /critical-ack/);
  assert.match(enc, /criticalAcks = Object\.assign/);
  assert.match(enc, /seen_by_lab_staff/);
  const entry = read('shared/pages/result-entry.js');
  assert.match(entry, /\/critical-ack/);
  assert.match(entry, /Could not save the acknowledgement/);
  const util = read('labcore-backend/utils/critical-alerts.js');
  assert.match(util, /Assignment-only change/);
  assert.match(read('shared/labcore-critical-poller.js'), /contactedAt/);
});
