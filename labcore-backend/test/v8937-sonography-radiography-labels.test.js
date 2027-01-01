// v8.9.39 — Jacob 2027-01-01, live Price Management screenshot:
// "Also it's not imaging/radiology. Its sonography and radiography
// please fix this ASAP, cos im seeing it"
// Summary card said 31 IMAGING / RADIOLOGY while tabs already showed
// Radiography 19 + Sonography 12. Cards must split, Sonography first,
// counts from the same itemDepartment() source as the tabs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('Price Management summary splits Sonography and Radiography, in that order', () => {
  const html = read('price-management.html');
  assert.ok(!/Imaging\s*\/\s*Radiology/i.test(html), 'stale combined label gone');
  assert.ok(!html.includes('id="statImaging"'), 'combined stat removed');
  const sono = html.indexOf('id="statSonography"');
  const radio = html.indexOf('id="statRadiography"');
  assert.ok(sono > -1 && radio > sono, 'Sonography card before Radiography card');
  assert.match(html, /id="statSonography">0<\/div>\s*<div class="label">Sonography<\/div>/);
  assert.match(html, /id="statRadiography">0<\/div>\s*<div class="label">Radiography<\/div>/);
  // Subtitle, tabs and add-price modal use the same wording/order.
  assert.ok(html.includes('Laboratory, Sonography, Radiography, Pharmacy'));
  assert.ok(html.indexOf('data-filter="sonography"') < html.indexOf('data-filter="radiography"'));
  assert.ok(html.includes('>Sonography / Radiography</option>'));
  assert.ok(html.includes('Sonography / Radiography department'));
});

test('summary counts derive from the same department source as the tabs', () => {
  const html = read('price-management.html');
  // One count variable feeds both the card and its tab, so they cannot drift.
  assert.match(html, /var sonographyCount = imaging\.filter\(function\(i\)\{return itemDepartment\(i\)==='Sonography';\}\)\.length;/);
  assert.match(html, /var radiographyCount = imaging\.filter\(function\(i\)\{return itemDepartment\(i\)==='Radiography';\}\)\.length;/);
  assert.ok(html.includes("setText('statSonography', sonographyCount);"));
  assert.ok(html.includes("setText('countSonography', sonographyCount);"));
  assert.ok(html.includes("setText('statRadiography', radiographyCount);"));
  assert.ok(html.includes("setText('countRadiography', radiographyCount);"));
  // Needs-sorting rows stay out of both department counts, as with tabs.
  assert.ok(html.includes("setText('countNeedsSorting'"));
});

test('Test Configuration pricing heading uses Sonography & Radiography', () => {
  const html = read('test-configuration.html');
  assert.ok(!/Imaging\s*\/\s*Radiology/i.test(html));
  assert.ok(html.includes('Sonography &amp; Radiography'));
});

test('version bumped to 8.9.39', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.42'));
  assert.match(read('package.json'), /"version": "8\.9\.42"/);
  assert.ok(read('price-management.html').includes('?v=8.9.42'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.42"));
});
