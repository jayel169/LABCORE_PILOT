// v8.9.43 — Jacob: "malaria density for instance, i should be able
// to type 30,000 and over, but im limited to >30 ... This greater
// than 30 was from urine". Root causes: numeric parser rejected
// thousands commas and "and over" wording (error suggested >30
// style), placeholders used urine >30 as the example, range editor
// rejected 30,000, and a numeric analyte inside a qualitative panel
// could be forced into coded mode. Fictional values only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const rv = require('../../shared/labcore-result-values.js');
const rvBackend = require('../utils/result-values.js');

test('large values parse with commas and wording, display preserved', () => {
  const cases = [
    ['30000', '', 30000, '30000'],
    ['30,000', '', 30000, '30,000'],
    ['29,999', '', 29999, '29,999'],
    ['30,001', '', 30001, '30,001'],
    ['>30,000', '>', 30000, '> 30,000'],
    ['>=30,000', '>=', 30000, '>= 30,000'],
    ['≥30,000', '>=', 30000, '>= 30,000'],
    ['30,000 and over', '>=', 30000, '30,000 and over'],
    ['30,000 or more', '>=', 30000, '30,000 or more'],
    ['over 30,000', '>', 30000, 'over 30,000'],
    ['1,234,567.5', '', 1234567.5, '1,234,567.5'],
    ['>30', '>', 30, '> 30'],
    ['=30,000', '=', 30000, '= 30,000'],
    ['under 30', '<', 30, 'under 30'],
    ['at least 30,000', '>=', 30000, 'at least 30,000'],
    ['at most 30', '<=', 30, 'at most 30'],
    ['30 or under', '<=', 30, '30 or under'],
    ['<0.5', '<', 0.5, '< 0.5']
  ];
  for (const [input, op, value, display] of cases) {
    const p = rv.parseNumericResult(input);
    assert.ok(p, input + ' parses');
    assert.equal(p.operator, op, input);
    assert.equal(p.value, value, input);
    assert.equal(p.display, display, input);
    assert.deepEqual(rvBackend.parseNumericResult(input), p, 'backend copy agrees: ' + input);
  }
  // Bad grouping must not silently truncate to 30.
  assert.equal(rv.parseNumericResult('30,00'), null);
  assert.equal(rv.parseNumericResult('30,0000'), null);
  assert.equal(rv.parseNumericResult('abc'), null);
});

test('flagging against Jacob-set malaria range; urine >30 unchanged', () => {
  // Jacob-set density range example: 0–30,000, critical high 200,000.
  const density = { min: 0, max: 30000, criticalLow: null, criticalHigh: 200000 };
  assert.equal(rv.flagNumeric('29,999', density).code, 'N');
  assert.equal(rv.flagNumeric('30,000', density).code, 'N');
  assert.equal(rv.flagNumeric('30,001', density).code, 'H');
  assert.equal(rv.flagNumeric('>30,000', density).code, 'H');
  assert.equal(rv.flagNumeric('>=30,000', density).code, '', 'could be exactly 30,000');
  assert.equal(rv.flagNumeric('30,000 and over', density).code, '');
  assert.equal(rv.flagNumeric('250,000', density).code, 'HH');
  assert.equal(rv.flagNumeric('>250,000', density).code, 'HH');
  // Urine analyte Jacob configured 0–5: >30 still flags H.
  assert.equal(rv.flagNumeric('>30', { min: 0, max: 5 }).code, 'H');
  assert.equal(rv.flagNumeric('under 5', { min: 0, max: 5 }).code, '');
  assert.equal(rv.flagNumeric('<0', { min: 0, max: 5 }).code, 'L');
  assert.equal(rv.flagNumeric('=30,000', density).code, 'N');
  assert.equal(rv.flagNumeric('3', { min: 0, max: 5 }).code, 'N');
  // No range set: no invented flag, value still accepted.
  assert.equal(rv.flagNumeric('30,000', {}).code, '');
});

test('static: no >30 cap examples, range editor comma-safe, density numeric', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.50'));
  const entry = read('shared/pages/result-entry.js');
  assert.ok(!entry.includes('placeholder="e.g. 12.5 or >30"'));
  assert.ok(entry.includes('placeholder="e.g. 12.5 or 30,000"'));
  assert.ok(entry.includes('commas allowed, e.g. 30,000'));
  const dual = read('shared/labcore-dual-mode-ui.js');
  assert.ok(dual.includes('30,000'));
  const cfg = read('shared/pages/test-configuration.js');
  assert.ok(cfg.includes("replace(/,/g, '')"), 'range editor accepts 30,000');
  assert.ok(cfg.includes('Density in Malaria Panel'),
    'numeric range wins over qualitative panel');
  assert.ok(cfg.includes('placeholder="e.g. 30,000"'));
  const catalogue = read('labcore-backend/db/default-catalogue.js');
  assert.ok(/"Parasite Density",\s*"code": "PDENS",\s*"unit": "parasites\/µL",\s*"resultType": "quantitative"/.test(catalogue));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.50"));
  assert.ok(read('dashboard.html').includes('30,000 and over'));
  // Both parser copies identical logic.
  assert.equal(read('shared/labcore-result-values.js'),
    read('labcore-backend/utils/result-values.js'));
});
