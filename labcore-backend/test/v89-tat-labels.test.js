// v8.9 items 2+3 (fictional demo data only):
//  2. Panel TAT value+unit (minutes/hours) saves to tat_targets and is
//     reflected, with breach maths, on the TAT dashboard + turnaround APIs.
//  3. New visit IDs / labels carry the facility short code (neutral DC /
//     Diagnostic Centre fallback); existing IDs are printed unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { once } = require('node:events');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v89-'));
process.env.DB_PATH = path.join(tempDir, 'v89.sqlite');
delete process.env.DATABASE_URL;
const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req, _res, next) {
    const role = req.get('x-test-role') || 'admin';
    req.user = { id: 'test-' + role, name: 'Test ' + role, role }; next();
  },
  requireRole(...roles) {
    return (req, res, next) => roles.includes(req.user.role) ? next()
      : res.status(403).json({ error: 'Forbidden' });
  },
  requireStepUp(req, _res, next) { next(); }
}};
const app = express();
app.use(express.json());
app.use('/api/config', require('../routes/config'));
app.use('/api/turnaround', require('../routes/turnaround'));
app.use('/api/ids', require('../routes/ids'));
let server, base;
async function req(method, route, { role = 'admin', body } = {}) {
  const r = await fetch(base + route, { method,
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: body == null ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) {}
  return { status: r.status, body: parsed, text };
}

function storageStub(seed) {
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k)
  };
}

test('v8.9 panel TAT minutes/hours + label branding', async (t) => {
  await db.ready;
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => server.close());

  await t.test('create/edit form: value and unit are both usable controls', () => {
    const html = read('test-configuration.html');
    assert.match(html, /class="tat-target-row"/);
    assert.match(html, /id="panelTatHours"[^>]*inputmode="decimal"/);
    assert.match(html, /id="panelTatUnit"[^>]*><option value="minutes">minutes<\/option><option value="hours">hours<\/option>/);
    const css = read('shared/pages/test-configuration.css');
    // Regression: generic width:100% rules squeezed the number input.
    assert.match(css, /\.tat-target-row input#panelTatHours\{[^}]*width:auto!important/);
    assert.match(css, /\.tat-target-row select#panelTatUnit\{[^}]*width:112px!important/);
    const js = read('shared/pages/test-configuration.js');
    assert.match(js, /tatValue > 43200/, 'client caps minutes at 720h');
    assert.match(js, /p\.tatUnit === 'minutes' \? 'minutes' : 'hours'/, 'edit restores unit');
    assert.match(js, /serverResult\.tatHours/, 'save adopts server-synced TAT');
  });

  await t.test('90-minute and 4-hour panels sync to tat_targets + dashboards', async () => {
    const rapid = await req('PUT', '/api/config/panels/PAN-90', { role: 'scientist', body: {
      id: 'PAN-90', name: 'Demo Rapid Panel', code: 'RAPID', tatValue: 90, tatUnit: 'minutes',
      tests: [{ name: 'Demo Analyte', code: 'DA' }] } });
    assert.equal(rapid.status, 200, rapid.text);
    assert.equal(rapid.body.tatHours, 1.5);
    const four = await req('PUT', '/api/config/panels/PAN-4H', { role: 'scientist', body: {
      id: 'PAN-4H', name: 'Demo Four Hour Panel', code: 'FOURH', tatValue: 4, tatUnit: 'hours',
      tests: [{ name: 'Demo Analyte', code: 'DA' }] } });
    assert.equal(four.status, 200, four.text);
    assert.equal(four.body.tatHours, 4);

    const targets = await db.prepare(
      'SELECT panel, target_hours FROM tat_targets ORDER BY panel').all();
    assert.deepEqual(targets.map(x => [x.panel, x.target_hours]),
      [['Demo Four Hour Panel', 4], ['Demo Rapid Panel', 1.5]]);

    // Edit form round-trip data: value+unit preserved, not just hours.
    const panels = await req('GET', '/api/config/panels');
    const savedRapid = panels.body.find(p => p.id === 'PAN-90');
    assert.equal(savedRapid.tatValue, 90);
    assert.equal(savedRapid.tatUnit, 'minutes');
    assert.equal(savedRapid.tatHours, 1.5);

    // Invalid values rejected in both units.
    assert.equal((await req('PUT', '/api/config/panels/PAN-BAD', { role: 'scientist',
      body: { name: 'Bad', code: 'BAD', tatValue: 43201, tatUnit: 'minutes', tests: [] } })).status, 400);
    assert.equal((await req('PUT', '/api/config/panels/PAN-BAD', { role: 'scientist',
      body: { name: 'Bad', code: 'BAD', tatValue: 0, tatUnit: 'hours', tests: [] } })).status, 400);

    const now = Date.now();
    const iso = ms => new Date(ms).toISOString();
    await db.prepare(`INSERT INTO patients (id, full_name, data_json, created_at, updated_at)
      VALUES ('PAT-89','Demo Patient (fictional)','{}',?,?)`).run(iso(now), iso(now));
    await db.prepare(`INSERT INTO encounters (visit_id, patient_id, department, data_json)
      VALUES ('SUN-20261226-0001','PAT-89','Laboratory','{}')`).run();
    const ins = `INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status,
      result_status, ordered_at, validated_at, data_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`;
    // Rapid: completed in 2h (breaches 90min), open 2h (overdue).
    await db.prepare(ins).run('ORD-89-R1', 'SUN-20261226-0001', 'PAT-89', 'Laboratory',
      'Demo Rapid Panel', 'Routine', 'Validated', 'Validated', iso(now - 2 * 3600000), iso(now),
      JSON.stringify({ specimenReceivedAt: iso(now - 2 * 3600000) }));
    await db.prepare(ins).run('ORD-89-R2', 'SUN-20261226-0001', 'PAT-89', 'Laboratory',
      'Demo Rapid Panel', 'Routine', 'Pending', 'Pending', iso(now - 2 * 3600000), null,
      JSON.stringify({ specimenReceivedAt: iso(now - 2 * 3600000) }));
    // Four-hour: completed in 3h (within), open 3h (not overdue).
    await db.prepare(ins).run('ORD-89-F1', 'SUN-20261226-0001', 'PAT-89', 'Laboratory',
      'Demo Four Hour Panel', 'Routine', 'Validated', 'Validated', iso(now - 3 * 3600000), iso(now),
      JSON.stringify({ specimenReceivedAt: iso(now - 3 * 3600000) }));
    await db.prepare(ins).run('ORD-89-F2', 'SUN-20261226-0001', 'PAT-89', 'Laboratory',
      'Demo Four Hour Panel', 'Routine', 'Pending', 'Pending', iso(now - 3 * 3600000), null,
      JSON.stringify({ specimenReceivedAt: iso(now - 3 * 3600000) }));

    const { computeTat } = require('../utils/labpower');
    const tat = await computeTat({});
    const byTest = Object.fromEntries(tat.byTest.map(g => [g.name, g]));
    assert.equal(byTest['Demo Rapid Panel'].targetHours, 1.5);
    assert.equal(byTest['Demo Rapid Panel'].withinTargetPercent, 0, '2h breaches 90min');
    assert.equal(byTest['Demo Rapid Panel'].overdue, 1);
    assert.equal(byTest['Demo Four Hour Panel'].targetHours, 4);
    assert.equal(byTest['Demo Four Hour Panel'].withinTargetPercent, 100, '3h within 4h');
    assert.equal(byTest['Demo Four Hour Panel'].overdue, 0);
    assert.deepEqual(Object.fromEntries(tat.targets.map(x => [x.panel, x.targetHours])),
      { 'Demo Rapid Panel': 1.5, 'Demo Four Hour Panel': 4 });

    const turn = await req('GET', '/api/turnaround', { role: 'receptionist' });
    assert.equal(turn.status, 200, turn.text);
    const turnPanels = Object.fromEntries(turn.body.panels.map(p => [p.panel, p]));
    assert.equal(turnPanels['Demo Rapid Panel'].targetHours, 1.5);
    assert.equal(turnPanels['Demo Rapid Panel'].targetSource, 'panel');
    assert.equal(turnPanels['Demo Rapid Panel'].overdue, 1);
    assert.equal(turnPanels['Demo Four Hour Panel'].targetHours, 4);
    assert.equal(turnPanels['Demo Four Hour Panel'].overdue, 0);
    assert.equal(turn.body.open.find(o => o.orderId === 'ORD-89-R2').overdue, true);
    assert.equal(turn.body.open.find(o => o.orderId === 'ORD-89-F2').overdue, false);
  });

  await t.test('configured panel shows on dashboard before first order; rename/delete clean up', async () => {
    await req('PUT', '/api/config/panels/PAN-NEW', { role: 'scientist', body: {
      id: 'PAN-NEW', name: 'Demo New Panel', code: 'NEWP', tatValue: 45, tatUnit: 'minutes', tests: [] } });
    const { computeTat } = require('../utils/labpower');
    let tat = await computeTat({});
    const fresh = tat.byTest.find(g => g.name === 'Demo New Panel');
    assert.ok(fresh, 'panel target visible with no orders yet');
    assert.equal(fresh.targetHours, 0.75);
    assert.equal(fresh.count, 0);

    // Rename: target follows, old name does not linger.
    await req('PUT', '/api/config/panels/PAN-NEW', { role: 'scientist', body: {
      id: 'PAN-NEW', name: 'Demo Renamed Panel', code: 'NEWP', tatValue: 45, tatUnit: 'minutes', tests: [] } });
    assert.equal(await db.prepare(
      "SELECT panel FROM tat_targets WHERE panel='Demo New Panel'").get(), undefined);
    assert.equal((await db.prepare(
      "SELECT target_hours FROM tat_targets WHERE panel='Demo Renamed Panel'").get()).target_hours, 0.75);

    // Delete: target removed.
    assert.equal((await req('DELETE', '/api/config/panels/PAN-NEW', { role: 'scientist' })).status, 200);
    assert.equal(await db.prepare(
      "SELECT panel FROM tat_targets WHERE panel='Demo Renamed Panel'").get(), undefined);
    tat = await computeTat({});
    assert.ok(!tat.byTest.some(g => g.name === 'Demo Renamed Panel'));
  });

  await t.test('new visit IDs carry facility short code, DC fallback', async () => {
    const lcIds = require('../../shared/labcore-ids.js');
    const date = new Date(2026, 11, 26);
    assert.equal(lcIds.render('{facilityShort}-{YYYY}{MM}{DD}-{seq:4}', 7,
      { facilityShort: 'SUN', date }), 'SUN-20261226-0007');
    assert.equal(lcIds.render('{facilityShort}-{YYYY}{MM}{DD}-{seq:4}', 7,
      { date }), 'DC-20261226-0007');
    assert.equal(lcIds.render('{facilityShort}-{YYYY}{MM}{DD}-{seq:4}', 7,
      { facilityShort: '  ', date }), 'DC-20261226-0007');

    // Browser encounter generator (the visit ID printed on labels).
    let short = 'SUN';
    const sandbox = { console, localStorage: storageStub(),
      document: { createElement: () => ({}), addEventListener() {}, getElementById: () => null,
        body: { appendChild() {} } } };
    sandbox.window = sandbox;
    sandbox.window.lcSettings = {
      facilityShort: () => short,
      get: () => ({ idFormats: { visit: lcIds.DEFAULT_FORMATS.visit } })
    };
    vm.createContext(sandbox);
    vm.runInContext(read('shared/labcore-ids.js'), sandbox);
    vm.runInContext(read('shared/labcore-utils.js'), sandbox);
    assert.match(sandbox.window.lcGenerateEncounterId(), /^SUN-\d{8}-\d{4}$/);
    short = '';
    assert.match(sandbox.window.lcGenerateEncounterId(), /^DC-\d{8}-\d{4}$/);

    // Settings ID preview endpoint agrees (settings short, else DC).
    await db.prepare(`INSERT INTO settings (key, value) VALUES ('facility', ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run(JSON.stringify({ facilityShort: 'SUN' }));
    let preview = await req('POST', '/api/ids/preview', { body: {
      type: 'visit', pattern: '{facilityShort}-{YYYY}{MM}{DD}-{seq:4}', reset: 'daily' } });
    assert.match(preview.body.nextId, /^SUN-\d{8}-\d{4}$/);
    await db.prepare("UPDATE settings SET value='{}' WHERE key='facility'").run();
    preview = await req('POST', '/api/ids/preview', { body: {
      type: 'visit', pattern: '{facilityShort}-{YYYY}{MM}{DD}-{seq:4}', reset: 'daily' } });
    assert.match(preview.body.nextId, /^DC-\d{8}-\d{4}$/);
  });

  await t.test('label template/preview/print/ZPL: no LC/LabCore patient-facing', () => {
    let short = '';
    const sandbox = { console, localStorage: storageStub({
      labcore_label_template: JSON.stringify({ headerText: 'LABCORE', showTests: true })
    }) };
    sandbox.window = sandbox;
    sandbox.window.lcSettings = { facilityShort: () => short };
    vm.createContext(sandbox);
    vm.runInContext(read('shared/labcore-labels.js'), sandbox);

    // Stale saved LABCORE header neutralised; facility short wins when set.
    assert.equal(sandbox.window.lcLabelGetTemplate().headerText, 'DIAGNOSTIC CENTRE');
    short = 'SUN';
    assert.equal(sandbox.window.lcLabelGetTemplate().headerText, 'SUN');
    assert.equal(sandbox.window.lcLabelBuildDefaultTemplate().headerText, 'SUN');
    short = '';
    assert.equal(sandbox.window.lcLabelBuildDefaultTemplate().headerText, 'DIAGNOSTIC CENTRE');

    // ZPL: header branded, existing visit/specimen IDs printed unchanged.
    const specimen = {
      specimenId: 'SP-20261226-0107', patientName: 'Demo Patient (fictional)',
      patientId: 'SUN-261226124', visitId: 'LC-20260101-0001',
      tests: ['FBC'], container: 'EDTA Tube', priority: 'Routine',
      receivedAt: '2026-12-26T09:00:00.000Z'
    };
    const tpl = Object.assign(sandbox.window.lcLabelBuildDefaultTemplate(),
      { headerText: 'LABCORE', showVisitId: true });
    const zpl = sandbox.window.lcBuildZPL([specimen], tpl);
    assert.ok(zpl.includes('DIAGNOSTIC CENTRE'), 'neutral header fallback');
    assert.ok(!/LABCORE/i.test(zpl), 'no software name on label');
    assert.ok(zpl.includes('LC-20260101-0001'), 'existing visit ID unchanged');
    assert.ok(zpl.includes('SP-20261226-0107'), 'barcode value is specimen ID');

    const designer = read('label-designer.html');
    assert.doesNotMatch(designer, /\|\| 'LABCORE'|: 'LC'|ENC-\d/, 'no LC/LabCore/ENC label fallbacks');
    assert.match(designer, /function samplePrefix\(\)/);
    assert.match(designer, /visitId: prefix \+ '-20260924-0042'/, 'preview visit ID uses facility prefix');
    assert.match(designer, /lcLabelHeaderText\(tpl\)/, 'print/preview header branded');
    assert.doesNotMatch(read('shared/labcore-utils.js'), /shortCode = "LC"/);
    assert.doesNotMatch(read('labcore-backend/routes/ids.js'), /\|\| 'LC'/);
  });
});
