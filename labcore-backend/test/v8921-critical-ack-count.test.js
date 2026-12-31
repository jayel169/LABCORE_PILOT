// v8.9.21 — Jacob 2026-12-30: "1 critical result not yet acknowledged,
// meanwhile it had been acknowledged". Root cause: Result Entry popup ack
// (order.criticalAcks) never closed the critical_alerts queue row that the
// banner/dashboard/follow-up count, and "officer prompted" still counted as
// unacknowledged. Exact sequence regression below.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8921-'));
process.env.DB_PATH = path.join(tempDir, 'v8921.sqlite');
delete process.env.DATABASE_URL;

const db = require('../db');
const { createCriticalAlert, criticalValuesEqual } = require('../utils/critical-alerts');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'scientist';
      req.user = { id: 'test-' + role, name: 'Test ' + role, role };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'Forbidden' });
    },
    requireStepUp(req, _res, next) { next(); }
  }
};
const app = express();
app.use(express.json());
app.use('/api/critical-alerts', require('../routes/critical-alerts'));
app.use('/api/encounters', require('../routes/encounters'));

let baseUrl, seq = 0;
async function request(method, route, body) {
  const r = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': 'scientist' },
    body: body == null ? undefined : JSON.stringify(body)
  });
  return { status: r.status, body: await r.json() };
}
async function fixture(criticalAcks) {
  seq++;
  const patientId = 'PAT-v8921-' + seq, visitId = 'VIS-v8921-' + seq, orderId = 'ORD-v8921-' + seq;
  const now = new Date().toISOString();
  const encounter = { visitId, date: now.slice(0, 10), service: 'Laboratory', status: 'Waiting', orders: [{ id: orderId, item: 'Electrolytes', criticalAcks: criticalAcks || {} }] };
  await db.prepare('INSERT INTO patients (id, full_name, created_at, updated_at, data_json) VALUES (?,?,?,?,?)')
    .run(patientId, 'Demo Patient ' + seq, now, now, JSON.stringify({ id: patientId, fullName: 'Demo Patient ' + seq, encounters: [encounter] }));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, service, status, created_at, data_json) VALUES (?,?,?,?,?,?)')
    .run(visitId, patientId, 'Laboratory', 'Waiting', now, JSON.stringify(encounter));
  await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, ordered_at, data_json)
    VALUES (?,?,?,'Laboratory','Electrolytes','Routine','Pending',?,?)`)
    // v8.9.29 (A8): ack only for the CURRENT saved critical value, so
    // the fixture order carries the entered result like Result Entry.
    .run(orderId, visitId, patientId, now, JSON.stringify({ id: orderId, item: 'Electrolytes',
      criticalAcks: criticalAcks || {},
      results: { Potassium: { value: '6.5', unit: 'mmol/L', flag: 'HH' } } }));
  return { patientId, visitId, orderId };
}
const actor = { user: { id: 'test-scientist', name: 'Test scientist', role: 'scientist' } };
const opts = (f, value) => ({
  id: f.orderId, patientId: f.patientId, encounterId: f.visitId,
  specimenId: 'SP-' + f.visitId, item: 'Electrolytes',
  results: { Potassium: { value, unit: 'mmol/L', flag: 'HH' } }
});
async function summary() {
  const s = await request('GET', '/api/critical-alerts/summary');
  assert.equal(s.status, 200);
  return s.body.unacknowledged;
}

test('acknowledged critical drops count to 0 everywhere; changed value re-alerts', async (t) => {
  await db.ready;
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = 'http://127.0.0.1:' + server.address().port;
  t.after(() => server.close());

  assert.ok(criticalValuesEqual('6.5', '6.50'));
  assert.ok(criticalValuesEqual('>30', '>30.0'));
  assert.ok(!criticalValuesEqual('>30', '30'));
  assert.ok(!criticalValuesEqual('6.5', '7.1'));

  // Create critical -> unacknowledged 1
  const f = await fixture();
  await createCriticalAlert(actor, opts(f, '6.5'));
  assert.equal(await summary(), 1);

  // Acknowledge in Result Entry (value typed 6.50) -> queue row closed, count 0
  const ack = await request('POST',
    '/api/encounters/' + f.visitId + '/orders/' + f.orderId + '/critical-ack',
    { param: 'Potassium', value: '6.50' });
  assert.equal(ack.status, 200);
  assert.equal(ack.body.alertsAcknowledged, 1);
  assert.equal(await summary(), 0);
  let list = (await request('GET', '/api/critical-alerts')).body;
  let row = list.find(a => a.visitId === f.visitId);
  assert.equal(row.status, 'acknowledged');
  assert.equal(row.acknowledged, true);
  assert.equal(row.acknowledgedBy, 'Test scientist');
  assert.ok(row.acknowledgedAt);
  assert.match(row.acknowledgementNote, /Acknowledged in Result Entry/);
  assert.equal(row.overdue, false);

  // Re-save same value (refresh/login/revalidation) stays acknowledged
  const again = await createCriticalAlert(actor, opts(f, '6.5'));
  assert.equal(again.created, 0);
  assert.equal(await summary(), 0);

  // Changed critical value -> unacknowledged again
  await createCriticalAlert(actor, opts(f, '7.1'));
  assert.equal(await summary(), 1);
  list = (await request('GET', '/api/critical-alerts')).body;
  row = list.find(a => a.visitId === f.visitId && a.value === '7.1');
  assert.ok(['pending','unassigned'].includes(row.status));

  // Officer prompted -> acknowledged for counts, trail kept
  const contact = await request('POST', '/api/critical-alerts/' + row.id + '/contact',
    { method: 'prompted_officer', note: 'Requesting officer: Dr Demo · Method: phone' });
  assert.equal(contact.status, 200);
  assert.equal(await summary(), 0);
  list = (await request('GET', '/api/critical-alerts')).body;
  row = list.find(a => a.id === row.id);
  assert.equal(row.status, 'prompted');
  assert.equal(row.acknowledged, true);
  assert.ok(row.acknowledgedAt && row.acknowledgedBy);
  assert.match(row.acknowledgementNote, /officer prompted/i);

  // Another change re-alerts; acknowledge again -> 0
  await db.prepare('UPDATE orders SET data_json = ? WHERE id = ?').run(
    JSON.stringify({ id: f.orderId, item: 'Electrolytes', criticalAcks: {},
      results: { Potassium: { value: '7.2', unit: 'mmol/L', flag: 'HH' } } }), f.orderId);
  await createCriticalAlert(actor, opts(f, '7.2'));
  assert.equal(await summary(), 1);
  const ack2 = await request('POST',
    '/api/encounters/' + f.visitId + '/orders/' + f.orderId + '/critical-ack',
    { param: 'Potassium', value: '7.2' });
  assert.equal(ack2.body.alertsAcknowledged, 1);
  assert.equal(await summary(), 0);

  // Legacy stuck row: acked in Result Entry before v8.9.21, queue pending.
  const legacy = await fixture();
  await createCriticalAlert(actor, opts(legacy, '6.9'));
  assert.equal(await summary(), 1);
  const data = { id: legacy.orderId, item: 'Electrolytes',
    criticalAcks: { Potassium: { value: '6.9', by: 'Legacy Scientist', at: new Date().toISOString() } } };
  await db.prepare('UPDATE orders SET data_json=? WHERE id=?').run(JSON.stringify(data), legacy.orderId);
  assert.equal(await summary(), 0, 'legacy acknowledged row heals on read');
  list = (await request('GET', '/api/critical-alerts')).body;
  row = list.find(a => a.visitId === legacy.visitId);
  assert.equal(row.status, 'acknowledged');
  assert.equal(row.acknowledgedBy, 'Legacy Scientist');

  // Ack before validation: alert is born acknowledged, never counts.
  const pre = await fixture({ Potassium: { value: '6.8', by: 'Test scientist', at: new Date().toISOString() } });
  await createCriticalAlert(actor, opts(pre, '6.8'));
  assert.equal(await summary(), 0);
  list = (await request('GET', '/api/critical-alerts')).body;
  row = list.find(a => a.visitId === pre.visitId);
  assert.equal(row.status, 'acknowledged');
});

test('every counter excludes acknowledged + prompted', () => {
  assert.match(read('labcore-backend/routes/critical-alerts.js'),
    /status NOT IN \('acknowledged', 'prompted'\)/);
  assert.match(read('labcore-backend/utils/labpower.js'),
    /status NOT IN \('acknowledged', 'prompted'\)/);
  assert.match(read('critical-followup.html'), /a\.status!=='prompted'/);
  assert.match(read('shared/pages/lab-reception.js'), /a\.status !== 'prompted'/);
  assert.match(read('shared/pages/result-entry.js'), /refreshCritBanner\(\)/);
  assert.match(read('dashboard.html'), /summary\.unacknowledged/);
});

test('version bumped to 8.9.32', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.32'));
  assert.match(read('package.json'), /"version": "8\.9\.32"/);
  assert.ok(read('critical-followup.html').includes('?v=8.9.32'));
});
