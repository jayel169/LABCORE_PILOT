// v8.5: main roles only + panel TAT drives TAT monitoring.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v85-'));
process.env.DB_PATH = path.join(tempDir, 'v85.sqlite');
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
app.use('/api/staff', require('../routes/staff'));
app.use('/api/config', require('../routes/config'));
app.use('/api/turnaround', require('../routes/turnaround'));
app.use('/api/commission', require('../routes/commission'));
let server, base;
async function req(method, route, { role = 'admin', body } = {}) {
  const r = await fetch(base + route, { method,
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: body == null ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) {}
  return { status: r.status, body: parsed, text };
}
test('v8.5 main roles + panel TAT', async (t) => {
  await db.ready;
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => server.close());

  await t.test('six main roles creatable, legacy roles rejected', async () => {
    const main = ['admin', 'receptionist', 'scientist', 'radiographer', 'radiologist', 'sonographer'];
    for (const role of main) {
      const r = await req('POST', '/api/staff', { body: {
        name: 'Demo ' + role, role, pin: '123456', email: role + '@demo.local' } });
      assert.equal(r.status, 200, role + ' ' + r.text);
      assert.equal(r.body.legacyRole, false);
    }
    for (const role of ['doctor', 'nurse', 'pharmacist', 'billing']) {
      const r = await req('POST', '/api/staff', { body: {
        name: 'Demo ' + role, role, pin: '123456', email: role + '2@demo.local' } });
      assert.equal(r.status, 400, role + ' rejected');
    }
  });

  await t.test('legacy account flagged, editable, reassignable, not re-assignable', async () => {
    await db.prepare(`INSERT INTO staff (id, employee_id, name, role, department, email, pin_hash, status, created_at)
      VALUES ('legacy-1','EMP-90001','Demo Legacy Nurse','nurse','Nursing','legacy@demo.local','x','active',?)`)
      .run(new Date().toISOString());
    const list = await req('GET', '/api/staff');
    const legacy = list.body.find(s => s.id === 'legacy-1');
    assert.equal(legacy.legacyRole, true);
    // edit other field keeping legacy role
    assert.equal((await req('PUT', '/api/staff/legacy-1', { body: { phone: '0200000000' } })).status, 200);
    // cannot assign another legacy role
    assert.equal((await req('PUT', '/api/staff/legacy-1', { body: { role: 'doctor' } })).status, 400);
    // reassign to main role
    const re = await req('PUT', '/api/staff/legacy-1', { body: { role: 'receptionist' } });
    assert.equal(re.status, 200, re.text);
    assert.equal(re.body.legacyRole, false);
  });

  await t.test('receptionist reaches income summary (billing desk), scientist does not', async () => {
    assert.equal((await req('GET', '/api/commission/income/summary', { role: 'receptionist' })).status, 200);
    assert.equal((await req('GET', '/api/commission/income/summary', { role: 'scientist' })).status, 403);
  });

  await t.test('panel TAT 2h drives monitoring breach/within; edit + fallback', async () => {
    const panel = await req('PUT', '/api/config/panels/PAN-TAT', { role: 'scientist', body: {
      id: 'PAN-TAT', name: 'Demo TAT Panel', code: 'TATP', tatValue: 120, tatUnit: 'minutes',
      tests: [{ name: 'Demo Analyte', code: 'DA' }] } });
    assert.equal(panel.status, 200, panel.text);
    assert.equal(panel.body.tatHours, 2);
    const target = await db.prepare('SELECT target_hours FROM tat_targets WHERE panel=?').get('Demo TAT Panel');
    assert.equal(target.target_hours, 2);
    // invalid TAT rejected
    assert.equal((await req('PUT', '/api/config/panels/PAN-BAD', { role: 'scientist',
      body: { name: 'Bad', code: 'BAD', tatValue: -1, tatUnit: 'hours', tests: [] } })).status, 400);

    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    await db.prepare(`INSERT INTO patients (id, full_name, data_json, created_at, updated_at) VALUES ('PAT-TAT','Demo Patient (fictional)','{}',?,?)`).run(iso(now), iso(now));
    await db.prepare(`INSERT INTO encounters (visit_id, patient_id, department, data_json)
      VALUES ('VIS-TAT','PAT-TAT','Laboratory','{}')`).run();
    // completed in 3h -> breached 2h target; open 5h -> overdue; no-target panel -> global 24h
    const ins = `INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status,
      result_status, ordered_at, validated_at, data_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`;
    await db.prepare(ins).run('ORD-T1', 'VIS-TAT', 'PAT-TAT', 'Laboratory', 'Demo TAT Panel',
      'Routine', 'Validated', 'Validated', iso(now - 3 * 3600000), iso(now), '{}');
    await db.prepare(ins).run('ORD-T2', 'VIS-TAT', 'PAT-TAT', 'Laboratory', 'Demo TAT Panel',
      'Routine', 'Pending', 'Pending', iso(now - 5 * 3600000), null, '{}');
    await db.prepare(ins).run('ORD-T3', 'VIS-TAT', 'PAT-TAT', 'Laboratory', 'Demo NoTarget Panel',
      'Routine', 'Pending', 'Pending', iso(now - 5 * 3600000), null, '{}');

    const { computeTat } = require('../utils/labpower');
    let tat = await computeTat({});
    let byTest = Object.fromEntries(tat.byTest.map(g => [g.name, g]));
    assert.equal(byTest['Demo TAT Panel'].targetHours, 2);
    assert.equal(byTest['Demo TAT Panel'].withinTargetPercent, 0);
    assert.equal(byTest['Demo TAT Panel'].overdue, 1);
    assert.equal(byTest['Demo NoTarget Panel'].targetHours, 24, 'global fallback');
    assert.equal(byTest['Demo NoTarget Panel'].overdue, 0);
    const openItem = tat.openList.find(i => i.orderId === 'ORD-T2');
    assert.equal(openItem.targetSource, 'panel');
    assert.ok(openItem.dueAt);

    // edit target to 6h -> monitoring follows
    await req('PUT', '/api/config/panels/PAN-TAT', { role: 'scientist', body: {
      id: 'PAN-TAT', name: 'Demo TAT Panel', code: 'TATP', tatValue: 6, tatUnit: 'hours',
      tests: [{ name: 'Demo Analyte', code: 'DA' }] } });
    tat = await computeTat({});
    byTest = Object.fromEntries(tat.byTest.map(g => [g.name, g]));
    assert.equal(byTest['Demo TAT Panel'].targetHours, 6);
    assert.equal(byTest['Demo TAT Panel'].withinTargetPercent, 100);
    assert.equal(byTest['Demo TAT Panel'].overdue, 0);

    // turnaround endpoint agrees
    const turn = await req('GET', '/api/turnaround', { role: 'receptionist' });
    assert.equal(turn.status, 200, turn.text);
    const p = turn.body.panels.find(x => x.panel === 'Demo TAT Panel');
    assert.equal(p.targetHours, 6);
    // audit recorded
    const audit = await db.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE event='tat.target.updated'").get();
    assert.ok(Number(audit.n) >= 2, 'TAT changes audit-logged');
  });
});
