// v8.9.20 — Jacob 2026-12-30: "In test panel configuration, in reference
// ranges tab, during select a panel, i want to make it a search auto
// complete dropdown".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('Reference Ranges panel picker is a searchable combobox', () => {
  const html = read('test-configuration.html');
  assert.match(html, /id="rangePanelSearch"[^>]*role="combobox"/);
  assert.match(html, /aria-controls="rangePanelListbox"/);
  assert.match(html, /aria-autocomplete="list"/);
  assert.match(html, /id="rangePanelListbox"[^>]*role="listbox"/);
  assert.match(html, /id="rangePanelClear"[^>]*aria-label="Clear selected panel"/);
  assert.match(html, /placeholder="Search panel by name, code, department or analyte\.\.\."/);
  // Hidden select remains the source of truth for existing range logic.
  assert.match(html, /<select id="rangePanelSelect" hidden/);
});

test('autocomplete filters by name/code/department/analyte with keyboard + no-results', () => {
  const js = read('shared/pages/test-configuration.js');
  assert.match(js, /function rangePanelSearchText/);
  assert.match(js, /panel\.tests/);
  assert.match(js, /rangePanelDept\(panel\)/);
  assert.match(js, /'ArrowDown'/);
  assert.match(js, /'ArrowUp'/);
  assert.match(js, /'Enter'/);
  assert.match(js, /'Escape'/);
  assert.match(js, /No panels match/);
  assert.match(js, /aria-activedescendant/);
  assert.match(js, /function chooseRangePanel/);
  // Unsaved-changes protection preserved when switching panels.
  assert.match(js, /confirmDiscard\('reference-ranges'\)/);
  // Selecting loads ranges exactly as before.
  assert.match(js, /sel\.value = panelId;[\s\S]{0,200}renderRanges\(\)/);
});

test('dropdown sits above content without clipping; phone tap targets', () => {
  const css = read('shared/pages/test-configuration.css');
  assert.match(css, /\.panel-autocomplete-list \{[^}]*position: absolute/);
  assert.match(css, /z-index: 2147482000/);
  assert.match(css, /max-height: min\(340px, 60vh\)/);
  assert.match(css, /\.panel-autocomplete-option \{[^}]*min-height: 44px/);
});

test('version bumped to 8.9.20', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.20'));
  assert.match(read('package.json'), /"version": "8\.9\.20"/);
  assert.ok(read('test-configuration.html').includes('?v=8.9.20'));
});
