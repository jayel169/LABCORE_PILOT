// v8914-ranges-censored-neutral-import.test.js — Jacob, 2026-12-27:
// range editor min/max unusable; >30 flagged as invalid; pregnancy
// Positive/Negative must not need a Normal; remove Load Urinalysis
// defaults; import in test panels; how effective is add age group?
// Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8914-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8914.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: 'test-' + role, name: 'Test ' + role + ' (Demo)', role };
      next();
    }
  })
};
const rv = require('../utils/result-values');
const analyser = require('../utils/analyser');
const panelImport = require('../utils/panel-import');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/config', require('../routes/config'));
app.use('/api/golive', require('../routes/golive'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});
let server; let baseUrl;
async function request(method, route, { role = 'admin', body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, text };
}

test('censored results flag as intervals, never false H/L', () => {
  const cases = [
    // [value, range, expected]
    ['>30', { min: 0, max: 5 }, 'H'],
    ['>30', { min: 0, max: 40 }, ''],          // indeterminate
    ['>=30', { max: 5 }, 'H'],
    ['>=30', { max: 30 }, ''],                 // could be exactly 30
    ['>30', { max: 30 }, 'H'],
    ['≥30', { max: 5 }, 'H'],
    ['> 30', { max: 5, criticalHigh: 20 }, 'HH'],
    ['<5', { min: 10 }, 'L'],
    ['<5', { min: 0 }, ''],                    // indeterminate
    ['<=5', { min: 10 }, 'L'],
    ['<=5', { min: 5 }, ''],
    ['<5', { min: 5 }, 'L'],
    ['≤5', { min: 10 }, 'L'],
    ['<0.5', { min: 1, criticalLow: 0.2 }, 'L'],
    ['<0.1', { min: 1, criticalLow: 0.2 }, 'LL'],
    ['30', { min: 0, max: 5 }, 'H'],
    ['3', { min: 0, max: 5 }, 'N'],
    ['-2', { min: -5, max: 5 }, 'N'],
    ['>30', {}, ''],
    ['abc', { min: 0, max: 5 }, '']
  ];
  cases.forEach(([value, range, expected]) => {
    assert.equal(rv.flagNumeric(value, range).code, expected,
      value + ' vs ' + JSON.stringify(range));
    assert.equal(analyser.flagValue(value, Object.assign({ type: 'quantitative' }, range)),
      expected, 'analyser ' + value);
  });
  assert.equal(rv.parseNumericResult('>30').display, '> 30');
  assert.ok(rv.isNumericResult('<0.5'));
  assert.ok(!rv.isNumericResult('30 units'));
});

test('neutral coded results need no Normal (pregnancy)', () => {
  const pregnancy = [
    { value: 'Positive', role: 'neutral' },
    { value: 'Negative', role: 'neutral' },
    { value: 'Invalid', role: 'ignore' } // legacy maps to neutral
  ];
  assert.equal(rv.flagCoded('Positive', pregnancy).code, '');
  assert.equal(rv.flagCoded('Negative', pregnancy).code, '');
  assert.equal(rv.flagCoded('Invalid', pregnancy).code, '');
  assert.equal(rv.codedRefText(pregnancy, ''), '—');
  assert.equal(rv.codedRefText(pregnancy, 'Positive or Negative'), 'Positive or Negative');
  // Existing normal/abnormal behaviour unchanged.
  const malaria = [
    { value: 'Negative', role: 'normal' },
    { value: 'Positive', role: 'abnormal' },
    { value: 'Invalid', role: 'neutral' }
  ];
  assert.equal(rv.flagCoded('Negative', malaria).code, 'N');
  assert.equal(rv.flagCoded('Positive', malaria).code, 'A');
  assert.equal(rv.flagCoded('Invalid', malaria).code, '');
  // Free text: no expected normal -> no flag; with normals -> N/A.
  assert.equal(rv.flagFreeText('E. coli seen', []).code, '');
  assert.equal(rv.flagFreeText('None seen', ['None seen']).code, 'N');
  assert.equal(rv.flagFreeText('E. coli seen', ['None seen']).code, 'A');
  // Analyser path agrees.
  assert.equal(analyser.flagValue('Positive',
    { type: 'qualitative', allowedValues: pregnancy }), '');
});

test('age groups: structured, boundaries, fallback, legacy names', () => {
  const blob = {
    all: { all: { Hb: { min: 12, max: 16 }, Pregnancy: { type: 'qualitative',
      allowedValues: [{ value: 'Positive', role: 'neutral' }] } },
      Female: { Hb: { min: 12, max: 15.5 } } },
    '1-18 years': { _meta: { name: 'Children', ageFrom: 1, ageTo: 18, ageUnit: 'years' },
      all: { Hb: { min: 11, max: 15 } } },
    '0-12 months': { all: { Hb: { min: 10, max: 14 } } },
    Children: { all: { Hb: { min: 1, max: 2 } } } // legacy free-text: never auto-matches
  };
  const days = y => y * 365.25;
  assert.equal(rv.findAnalyteRange(blob, 'Hb', days(5), 'Female').range.min, 11,
    'child range wins');
  assert.equal(rv.findAnalyteRange(blob, 'Hb', days(18.5), 'Female').range.min, 11,
    '18-year-old still in 1-18 years');
  assert.equal(rv.findAnalyteRange(blob, 'Hb', days(19.1), 'Female').range.max, 15.5,
    'adult female range');
  assert.equal(rv.findAnalyteRange(blob, 'Hb', days(30), 'Male').range.min, 12,
    'adult all-sex fallback');
  assert.equal(rv.findAnalyteRange(blob, 'Hb', null, 'Female').range.max, 15.5,
    'missing DOB falls back to all ages / sex');
  assert.equal(rv.findAnalyteRange(blob, 'Pregnancy', days(5), 'Female').ageKey, 'all',
    'missing analyte in child group falls back to all ages');
  assert.equal(rv.findAnalyteRange(blob, 'Hb', 6 * 30.44, 'Male').range.min, 10,
    'infant months group (narrowest)');
  assert.ok(rv.ageGroupsOverlap(
    { ageFrom: 1, ageTo: 18, ageUnit: 'years', structured: true },
    { ageFrom: 10, ageTo: 20, ageUnit: 'years', structured: true }));
});

test('frontend: card editor, no urinalysis defaults, neutral copy', () => {
  const root = path.join(__dirname, '..', '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const tc = read('shared/pages/test-configuration.js');
  const html = read('test-configuration.html');
  const re = read('shared/pages/result-entry.js');
  assert.ok(!tc.includes('loadUrinalysisDefaults'), 'urinalysis defaults function removed');
  assert.ok(!html.includes('Load Urinalysis defaults'), 'urinalysis defaults button removed');
  assert.ok(tc.includes('range-card'), 'card editor');
  assert.ok(tc.includes('<label>Minimum</label>') && tc.includes('<label>Maximum</label>'),
    'labelled min/max');
  assert.ok(tc.includes('Critical limits (optional)'), 'critical optional');
  assert.ok(!tc.includes('Mark at least one'), 'no normal requirement');
  assert.ok(html.includes('No flag (neutral)'), 'neutral label');
  assert.ok(html.includes('Import panels'), 'import in test panels');
  assert.ok(html.includes('newAgeGroupFrom'), 'structured age group');
  assert.ok(re.includes('e.g. 12.5 or 30,000'), 'large-value placeholder, no >30 cap example');
  assert.ok(re.includes('findAnalyteRange'), 'age/sex fallback in result entry');
  assert.ok(read('service-worker.js').includes('labcore-v8.9.48'), 'SW bumped');
  const pages = fs.readdirSync(root).filter(f => f.endsWith('.html'));
  pages.forEach(page => {
    const refs = read(page).match(/(?:src|href)="shared\/[^"]+"/g) || [];
    refs.forEach(ref => assert.ok(ref.includes('?v=8.9.48'), page + ' ' + ref));
  });
});

test('panel import preview/commit, ranges, neutral, round-trip', async () => {
  await db.ready;
  await db.prepare(
    'INSERT OR IGNORE INTO staff (id, name, role, pin_hash, password_hash, status, created_at, is_owner, is_builder_admin) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('test-admin', 'Test admin', 'admin', 'x', 'hash', 'active', new Date().toISOString(), 1, 1);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    const rows = [
      { panel_name: 'Demo Urinalysis', panel_code: 'DURIN', department: 'Urinalysis',
        parameter_name: 'Pus Cells', parameter_code: 'PUS', result_mode: 'numeric',
        unit: '/HPF', min: 0, max: 5, age_group: 'all', sex: 'all' },
      { panel_name: 'Demo Pregnancy', panel_code: 'DUPT', department: 'Immunology & Serology',
        parameter_name: 'Pregnancy', parameter_code: 'PREG', result_mode: 'coded',
        allowed_values: 'Positive:neutral; Negative:neutral; Invalid:neutral',
        interpretation: 'Positive or Negative', age_group: 'all', sex: 'all' },
      { panel_name: 'Demo FBC', panel_code: 'DFBC', department: 'Hematology',
        parameter_name: 'Haemoglobin', parameter_code: 'HB', result_mode: 'numeric',
        unit: 'g/dL', min: 11, max: 15, age_from: 1, age_to: 18, age_unit: 'years',
        sex: 'all', tat_value: 2, tat_unit: 'hours' },
      { panel_name: 'Demo FBC', panel_code: 'DFBC', department: 'Hematology',
        parameter_name: 'Haemoglobin', parameter_code: 'HB', result_mode: 'numeric',
        unit: 'g/dL', min: 12, max: 16, age_group: 'all', sex: 'all' },
      { panel_name: 'Bad Panel', panel_code: 'BAD', department: 'Nowhere',
        parameter_name: 'X', parameter_code: 'X', result_mode: 'numeric', min: 10, max: 5 }
    ];
    let r = await request('POST', '/config/panels/import/preview',
      { role: 'scientist', body: { rows, mode: 'update' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.summary.errorRows, 1);
    assert.ok(r.body.errors.some(e => /Unknown department/.test(e.message)));
    assert.ok(r.body.errors.some(e => /Minimum/.test(e.message)));

    r = await request('POST', '/config/panels/import',
      { role: 'scientist', body: { rows, mode: 'update' } });
    assert.equal(r.status, 400, 'all-or-nothing without confirmation');

    r = await request('POST', '/config/panels/import',
      { role: 'receptionist', body: { rows: rows.slice(0, 4), mode: 'update' } });
    assert.equal(r.status, 403, 'receptionist cannot import panels');

    r = await request('POST', '/config/panels/import',
      { role: 'scientist', body: { rows, mode: 'update', confirmValidOnly: true } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.applied.filter(a => a.action === 'create').length, 3);

    r = await request('GET', '/config/panels');
    const panels = r.body;
    const preg = panels.find(p => p.code === 'DUPT');
    assert.ok(preg, 'pregnancy panel imported');
    assert.deepEqual(preg.tests[0].allowedValues.map(o => o.role),
      ['neutral', 'neutral', 'neutral']);
    assert.deepEqual(preg.tests[0].normalValues, []);

    r = await request('GET', '/config/reference-ranges');
    const ranges = r.body;
    const urin = panels.find(p => p.code === 'DURIN');
    assert.equal(ranges[urin.id].all.all['Pus Cells'].max, 5, 'Pus Cells 0-5 saved');
    const fbc = panels.find(p => p.code === 'DFBC');
    assert.ok(ranges[fbc.id]['1-18 years'], 'age keys: ' + Object.keys(ranges[fbc.id] || {}).join(',') + ' ' + JSON.stringify(ranges[fbc.id]));
    assert.equal(ranges[fbc.id]['1-18 years']._meta.ageFrom, 1, 'structured age meta');
    assert.equal(ranges[fbc.id]['1-18 years'].all.Haemoglobin.min, 11);
    assert.equal(ranges[fbc.id].all.all.Haemoglobin.min, 12);

    // Range save: all-neutral accepted, min>max rejected plainly.
    r = await request('PUT', '/config/reference-ranges/' + preg.id, {
      role: 'scientist',
      body: { all: { all: { Pregnancy: { type: 'qualitative', resultMode: 'coded',
        allowedValues: preg.tests[0].allowedValues, normalValues: [] } } } }
    });
    assert.equal(r.status, 200, r.text);
    r = await request('PUT', '/config/reference-ranges/' + urin.id, {
      role: 'scientist',
      body: { all: { all: { 'Pus Cells': { type: 'quantitative', min: 9, max: 5 } } } }
    });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /minimum/i);

    // Re-import same rows in skip mode: nothing duplicated.
    r = await request('POST', '/config/panels/import/preview',
      { body: { rows: rows.slice(0, 4), mode: 'skip' } });
    assert.equal(r.body.summary.skip, 3);

    // Template round-trip through the planner.
    const plan = panelImport.planImport(panelImport.TEMPLATE_ROWS,
      [{ id: 'cat-7', name: 'Urinalysis' },
       { id: 'cat-4', name: 'Immunology & Serology' },
       { id: 'cat-1', name: 'Hematology' }], [], 'create');
    assert.equal(plan.errors.length, 0, JSON.stringify(plan.errors));
    assert.equal(plan.summary.panels, 3);

    // Go-live: neutral pregnancy panel is configured, not missing.
    r = await request('GET', '/golive/checklist');
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const rangesItem = (r.body.items || r.body.checklist || [])
      .find(i => i.id === 'ranges');
    if (rangesItem) {
      const missingNames = (rangesItem.panels || [])
        .flatMap(p => p.missing || []);
      assert.ok(!missingNames.includes('Pregnancy'),
        'neutral coded test not missing: ' + JSON.stringify(rangesItem).slice(0, 400));
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
