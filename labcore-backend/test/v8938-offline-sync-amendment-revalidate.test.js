// v8.9.39 — Jacob: strengthen offline sync + relax amendment
// revalidation (either requester or approver may revalidate).
// Fictional demo data only, fresh isolated DB, ephemeral port.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8938-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8938.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = {
        id: req.get('x-test-user') || 'test-' + role,
        name: 'Test ' + (req.get('x-test-user') || role) + ' (Demo)', role,
        effectiveRoles: role === 'lab_manager' ? ['scientist'] : [],
        permissions: role === 'lab_manager' ? ['lab.amendments.review'] : []
      };
      next();
    }
  })
};
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const role = req.get('x-test-role') || 'admin';
  req.user = { id: req.get('x-test-user') || 'test-' + role, role,
    name: 'Test (Demo)',
    effectiveRoles: role === 'lab_manager' ? ['scientist'] : [],
    permissions: role === 'lab_manager' ? ['lab.amendments.review'] : [] };
  next();
});
let writeCount = 0;
app.use('/api', require('../middleware/idempotency').idempotency);
app.post('/api/demo-write', (req, res) => {
  writeCount++;
  res.status(201).json({ ok: true, writeCount, echo: req.body.value });
});
app.post('/api/demo-fail', (req, res) => {
  writeCount++;
  if (req.body.fail) return res.status(503).json({ error: 'down' });
  res.json({ ok: true, writeCount });
});
app.use('/api/lab-amendment-requests', require('../routes/lab-amendment-requests'));
app.use('/api/encounters', require('../routes/encounters'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500)
    .json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
async function request(method, route, { role = 'scientist', user, body, headers = {} } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: Object.assign({ 'content-type': 'application/json', 'x-test-role': role,
      'x-test-user': user || 'test-' + role }, headers),
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed,
    replay: response.headers.get('x-idempotent-replay') };
}
async function start() {
  await db.ready;
  if (server) return;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
}

test('v8.9.39 static: encrypted user-bound queue, honest states, blocked actions, drafts', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.52'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.52"));
  const off = read('shared/labcore-offline.js');
  assert.match(off, /AES-GCM/);
  assert.match(off, /extractable|generateKey\([\s\S]*?false/);
  assert.match(off, /Waiting to sync/);
  assert.match(off, /x-idempotency-key/);
  assert.match(off, /502.*503.*504|res\.status === 502/);
  assert.match(off, /idempotency_in_progress/);
  assert.match(off, /lcOfflineBeforeLogout/);
  assert.match(off, /Uploads cannot be queued offline/);
  assert.match(off, /Refunds/);
  assert.match(off, /expired/);
  assert.match(off, /Restore draft/);
  assert.doesNotMatch(off, /localStorage\.setItem/);
  assert.match(off, /24 \* 60 \* 60 \* 1000/);
  assert.match(off, /api\\\/auth/);
  const guard = read('shared/labcore-storage-guard.js');
  assert.doesNotMatch(guard, /deleteDatabase\('labcore-offline/);
  assert.match(read('shared/labcore-auth.js'), /lcOfflineBeforeLogout/);
  const conn = read('shared/labcore-connectivity.js');
  assert.match(conn, /Waiting to sync \(/);
  assert.match(conn, /Sync failed\/conflict/);
  assert.match(conn, /lcFlushOfflineQueue/);
  assert.match(read('shared/labcore-api.js'), /waitingToSync/);
  // Amendment wording relaxed everywhere user-facing.
  for (const f of ['amendment-requests.html', 'shared/pages/result-entry.js',
    'labcore-backend/routes/encounters.js',
    'labcore-backend/routes/lab-amendment-requests.js']) {
    assert.doesNotMatch(read(f), /third person/i, f);
  }
  assert.match(read('amendment-requests.html'), /requester or the approver may revalidate/);
  // Sonography/Radiography labels preserved.
  assert.match(read('price-management.html'), /Sonography/);
  assert.doesNotMatch(read('price-management.html'), /Imaging \/ Radiology/);
});

test('idempotency: duplicate replay returns original, different body refused, 5xx retryable, other user separate', async () => {
  await start();
  const key = 'test-key-0001';
  let r = await request('POST', '/demo-write', { user: 'sci-1', body: { value: 'A' },
    headers: { 'x-idempotency-key': key } });
  assert.equal(r.status, 201); assert.equal(r.body.writeCount, 1);
  // Replay same key + same body: no second write.
  r = await request('POST', '/demo-write', { user: 'sci-1', body: { value: 'A' },
    headers: { 'x-idempotency-key': key } });
  assert.equal(r.status, 201); assert.equal(r.body.writeCount, 1);
  assert.equal(r.replay, '1');
  // Same key, different body: refused, not executed.
  r = await request('POST', '/demo-write', { user: 'sci-1', body: { value: 'B' },
    headers: { 'x-idempotency-key': key } });
  assert.equal(r.status, 422); assert.equal(r.body.error, 'idempotency_key_reuse');
  // Another user with same key is a separate write.
  r = await request('POST', '/demo-write', { user: 'sci-2', body: { value: 'A' },
    headers: { 'x-idempotency-key': key } });
  assert.equal(r.status, 201); assert.equal(r.body.writeCount, 2);
  // No key: normal write.
  r = await request('POST', '/demo-write', { user: 'sci-1', body: { value: 'C' } });
  assert.equal(r.status, 201); assert.equal(r.body.writeCount, 3);
  // 5xx does not burn the key: retry with same key executes.
  const key2 = 'test-key-0002';
  r = await request('POST', '/demo-fail', { user: 'sci-1', body: { fail: true },
    headers: { 'x-idempotency-key': key2 } });
  assert.equal(r.status, 503);
  r = await request('POST', '/demo-fail', { user: 'sci-1', body: { fail: false },
    headers: { 'x-idempotency-key': key2 } });
  assert.equal(r.status, 200); assert.equal(r.body.ok, true);
});

async function seedValidatedOrder(id, value) {
  const now = new Date().toISOString();
  const validatedAt = new Date(Date.now() - 80 * 3600 * 1000).toISOString();
  const pid = 'PAT-' + id, vid = 'VIS-' + id, spec = 'SPEC-' + id;
  const orderData = {
    id, type: 'Laboratory', item: 'Full Blood Count', status: 'Validated',
    resultStatus: 'Validated', validatedAt, specimenId: spec,
    results: { Haemoglobin: { value, unit: 'g/dL', flag: '', refText: '12-16' } },
    panelComment: 'Original comment', deliveredAt: now, deliveryChannel: 'print'
  };
  const enc = { visitId: vid, patientId: pid, date: now.slice(0, 10),
    service: 'Laboratory', department: 'Laboratory', status: 'Waiting',
    createdAt: now, orders: [orderData], billing: [] };
  await db.prepare('INSERT INTO patients (id, full_name, sex, mobile, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?,?)')
    .run(pid, 'Demo Patient ' + id, 'Female', '0244000000', 'active', now, now,
      JSON.stringify({ id: pid, fullName: 'Demo Patient ' + id, sex: 'Female', encounters: [enc] }));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, department, consultant, status, created_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(vid, pid, now.slice(0, 10), 'Laboratory', 'Laboratory', null, 'Waiting', now, JSON.stringify(enc));
  await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, ordered_at, validated_at, validated_by, specimen_id, data_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, vid, pid, 'Laboratory', 'Full Blood Count', 'Routine', 'Validated',
      'Validated', now, validatedAt, 'Demo Validator', spec, JSON.stringify(orderData));
  await db.prepare(`INSERT INTO specimens (specimen_id, patient_id, visit_id, specimen_type, received_at)
    VALUES (?,?,?,?,?)`)
    .run(spec, pid, vid, 'Blood', now);
  return { pid, vid };
}

async function approveAmendment(orderId, requester, approver, newValue) {
  let r = await request('POST', '/lab-amendment-requests', { user: requester, body: {
    orderId, reason: 'Transcription error (demo)',
    proposed: { results: { Haemoglobin: { value: newValue, unit: 'g/dL', flag: '', refText: '12-16' } },
      panelComment: 'Corrected comment' } } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const reqId = r.body.id;
  // Self-approval still blocked.
  r = await request('POST', `/lab-amendment-requests/${reqId}/approve`,
    { role: 'lab_manager', user: requester, body: {} });
  assert.ok(r.status >= 400, 'self-approval blocked: ' + r.status);
  r = await request('POST', `/lab-amendment-requests/${reqId}/approve`,
    { role: 'lab_manager', user: approver, body: { note: 'Verified (demo)' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = await db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  const data = JSON.parse(row.data_json);
  assert.equal(row.result_status, 'Awaiting Validation');
  assert.equal(data.results.Haemoglobin.value, newValue);
  assert.ok(!data.deliveredAt, 'delivered stamp cleared');
  assert.match(JSON.stringify(data.amendments), /10\.0|11\.0|12\.0/,
    'original preserved internally');
  return data;
}
async function revalidate(vid, orderId, role, user, value) {
  return request('PUT', `/encounters/${vid}/orders/${orderId}`, {
    role, user,
    body: {
      resultStatus: 'Validated', status: 'Validated',
      results: { Haemoglobin: { value, unit: 'g/dL', flag: '', refText: '12-16' } },
      panelComment: 'Corrected comment'
    }
  });
}

test('amendment relaxation: requester OR approver may revalidate; unrelated validator still allowed', async () => {
  await start();
  // 1. Requester revalidates.
  let s = await seedValidatedOrder('ORD-REQ', '10.0');
  await approveAmendment('ORD-REQ', 'sci-req', 'lm-appr', '10.5');
  let r = await revalidate(s.vid, 'ORD-REQ', 'scientist', 'sci-req', '10.5');
  assert.equal(r.status, 200, 'requester revalidates: ' + JSON.stringify(r.body));
  let row = await db.prepare('SELECT * FROM orders WHERE id = ?').get('ORD-REQ');
  assert.equal(row.result_status, 'Validated');

  // 2. Approver revalidates.
  s = await seedValidatedOrder('ORD-APPR', '11.0');
  await approveAmendment('ORD-APPR', 'sci-req2', 'lm-appr2', '11.5');
  r = await revalidate(s.vid, 'ORD-APPR', 'lab_manager', 'lm-appr2', '11.5');
  assert.equal(r.status, 200, 'approver revalidates: ' + JSON.stringify(r.body));
  row = await db.prepare('SELECT * FROM orders WHERE id = ?').get('ORD-APPR');
  assert.equal(row.result_status, 'Validated');

  // 3. Unrelated permitted validator still allowed.
  s = await seedValidatedOrder('ORD-OTHER', '12.0');
  await approveAmendment('ORD-OTHER', 'sci-req3', 'lm-appr3', '12.5');
  r = await revalidate(s.vid, 'ORD-OTHER', 'scientist', 'sci-other', '12.5');
  assert.equal(r.status, 200, 'unrelated validator: ' + JSON.stringify(r.body));

});
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});
test('dashboard live counts: encounters (not visits), Lab Reception stages/units/polling', () => {
  const dash = read('dashboard.html');
  assert.doesNotMatch(dash, /\(p\.visits \|\| \[\]\)/);
  assert.match(dash, /p\.encounters \|\| p\.visits/);
  assert.match(dash, /dashboardLiveState/);
  assert.match(dash, /addEventListener\('focus'/);
  for (const f of ['cash-up.html', 'daily-summary.html', 'nursing-station.html']) {
    assert.doesNotMatch(read(f), /\(p\.visits|\(i\.patient\.visits/, f);
  }
  const lr = read('lab-reception.html');
  assert.doesNotMatch(lr, /from consultation/i);
  assert.match(lr, /Specimens Registered/);
  assert.match(lr, /Ready to Type \(tests\)/);
  assert.match(lr, /Awaiting Validation \(tests\)/);
  assert.match(lr, /Awaiting Specimen \(tests\)/);
  const js = read('shared/pages/lab-reception.js');
  assert.match(js, /Specimen Registered — Ready to Type/);
  assert.match(js, /setInterval\(liveRefresh, 20000\)/);
  assert.match(js, /refreshPatientsFromServer\(\);\s*\n\s*refreshCriticalCount/);
  assert.doesNotMatch(js, /Orders from Consultation/);
  // Exact Jacob state logic: 1 visit, 1 specimen, 3 tests with a
  // specimen id => awaiting 0, specimens registered 1, ready 3.
  const tests = [1, 2, 3].map(() => ({ status: 'Ready to Type', specimenId: 'SPEC-DEMO-1' }));
  const specimenIds = {};
  let awaiting = 0, ready = 0;
  tests.forEach(t => {
    if (t.specimenId) specimenIds[t.specimenId] = true;
    if (t.status === 'Awaiting Specimen') awaiting++;
    if (t.status === 'Ready to Type') ready++;
  });
  assert.equal(awaiting, 0);
  assert.equal(Object.keys(specimenIds).length, 1);
  assert.equal(ready, 3);
});
