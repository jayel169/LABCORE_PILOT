// v8.9.33 — Jacob midnight go-live: Save as PDF/Word, Lab Manager
// post-72-hour amendment queue, responsive polish, one-Tab result entry.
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

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8932-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8932.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';
process.env.JWT_SECRET = 'v8932-test-secret';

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
        name: 'Test ' + role + ' (Demo)', role,
        effectiveRoles: role === 'lab_manager' ? ['scientist'] : [],
        permissions: role === 'lab_manager' ? ['lab.amendments.review'] : []
      };
      next();
    }
  })
};
const app = express();
app.use(express.json());
app.use('/api/lab-amendment-requests', require('../routes/lab-amendment-requests'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500)
    .json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
async function request(method, route, { role = 'scientist', user, body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role,
      'x-test-user': user || 'test-' + role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed };
}

async function seedValidatedOrder(id, validatedAt, value) {
  const now = new Date().toISOString();
  const pid = 'PAT-' + id, vid = 'VIS-' + id;
  const orderData = {
    id, type: 'Laboratory', item: 'Full Blood Count', status: 'Validated',
    resultStatus: 'Validated', validatedAt,
    results: { Haemoglobin: { value, unit: 'g/dL', flag: '', refText: '12-16' } },
    panelComment: 'Original comment'
  };
  const enc = { visitId: vid, patientId: pid, date: now.slice(0, 10),
    service: 'Laboratory', department: 'Laboratory', status: 'Waiting',
    createdAt: now, orders: [orderData], billing: [] };
  await db.prepare('INSERT INTO patients (id, full_name, sex, mobile, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?,?)')
    .run(pid, 'Demo Patient ' + id, 'Female', '0244000000', 'active', now, now,
      JSON.stringify({ id: pid, fullName: 'Demo Patient ' + id, sex: 'Female', encounters: [enc] }));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, department, consultant, status, created_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(vid, pid, now.slice(0, 10), 'Laboratory', 'Laboratory', null, 'Waiting', now, JSON.stringify(enc));
  await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, ordered_at, validated_at, validated_by, data_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, vid, pid, 'Laboratory', 'Full Blood Count', 'Routine', 'Validated',
      'Validated', now, validatedAt, 'Demo Validator', JSON.stringify(orderData));
}

test('v8.9.35 static wiring: version, save PDF/Word, Lab Manager, Tab, responsive', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.50'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.50"));
  const save = read('shared/labcore-report-save.js');
  assert.match(save, /savePdf/); assert.match(save, /saveWord/);
  assert.doesNotMatch(save, /localStorage\.setItem|sessionStorage\.setItem/);
  for (const f of ['shared/labcore-print.js', 'shared/labcore-report-centre.js',
    'shared/labcore-print-preview.js', 'settings.html', 'report-viewer.html',
    'scan-results.html', 'patient-registration.html']) {
    assert.match(read(f), /Save as (PDF|Word)|lcPrintSave|saveReportAs|viewerSave|saveScanResult|savePatientReport|savePlain|saveCurrent/, f);
  }
  assert.match(read('shared/labcore-auth.js'), /lab_manager/);
  assert.match(read('shared/labcore-nav.js'), /amendment-requests\.html/);
  assert.match(read('labcore-backend/utils/sidebar-pages.js'), /amendment-requests\.html/);
  assert.ok(fs.existsSync(path.join(root, 'amendment-requests.html')));
  assert.match(read('shared/pages/result-entry.js'), /Shift\+Tab|shiftKey/);
  assert.match(read('result-entry.html'), /Tab moves to the next result/);
  const css = read('shared/labcore-responsive.css');
  assert.match(css, /v8\.9\.32 polish/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /overflow-wrap:anywhere/);
});

test('Amendment queue v8.9.44: every scientist reviews another person; self blocked; approve preserves original; reject unchanged', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    const H = 3600 * 1000;
    await seedValidatedOrder('ORD-OLD', new Date(Date.now() - 73 * H).toISOString(), '10.0');
    await seedValidatedOrder('ORD-NEW', new Date(Date.now() - 1 * H).toISOString(), '11.0');
    await seedValidatedOrder('ORD-REJ', new Date(Date.now() - 80 * H).toISOString(), '9.0');

    // Within 72h: no Lab Manager request needed (direct amendment flow).
    let r = await request('POST', '/lab-amendment-requests', { body: {
      orderId: 'ORD-NEW', reason: 'Typo in value',
      proposed: { results: { Haemoglobin: { value: '11.5' } } } } });
    assert.equal(r.status, 409); assert.equal(r.body.error, 'amendment_window_open');

    // Receptionist cannot request.
    r = await request('POST', '/lab-amendment-requests', { role: 'receptionist', body: {
      orderId: 'ORD-OLD', reason: 'Typo in value',
      proposed: { results: { Haemoglobin: { value: '10.5' } } } } });
    assert.equal(r.status, 403);

    // Scientist requests post-72h with exact proposal.
    r = await request('POST', '/lab-amendment-requests', { user: 'sci-1', body: {
      orderId: 'ORD-OLD', reason: 'Transcription error found on audit',
      proposed: { results: { Haemoglobin: { value: '10.5' } }, panelComment: 'Corrected comment' } } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const reqId = r.body.id;
    assert.equal(r.body.payload.diff.length, 2);

    // Duplicate pending blocked.
    r = await request('POST', '/lab-amendment-requests', { user: 'sci-2', body: {
      orderId: 'ORD-OLD', reason: 'Another correction',
      proposed: { results: { Haemoglobin: { value: '10.6' } } } } });
    assert.equal(r.status, 409); assert.equal(r.body.error, 'already_pending');

    // v8.9.44: every scientist sees the reviewer queue; receptionist
    // and imaging roles do not. Lab Manager/admin still can.
    r = await request('GET', '/lab-amendment-requests?status=pending', { user: 'sci-2' });
    assert.equal(r.status, 200); assert.equal(r.body.requests.length, 1);
    r = await request('GET', '/lab-amendment-requests?status=pending', { role: 'receptionist', user: 'rec-1' });
    assert.equal(r.status, 403);
    r = await request('GET', '/lab-amendment-requests?status=pending', { role: 'radiographer', user: 'rad-1' });
    assert.equal(r.status, 403);
    r = await request('GET', '/lab-amendment-requests?status=pending', { role: 'lab_manager', user: 'lm-1' });
    assert.equal(r.status, 200); assert.equal(r.body.requests.length, 1);

    // Scientist C responds needs-info; status stays pending.
    r = await request('POST', `/lab-amendment-requests/${reqId}/respond`,
      { user: 'sci-3', body: { body: 'Attach audit note please', kind: 'needs_info' } });
    assert.ok([200,201].includes(r.status), JSON.stringify(r.body));

    // Requester cannot approve/reject own request.
    r = await request('POST', `/lab-amendment-requests/${reqId}/approve`,
      { user: 'sci-1', body: {} });
    assert.equal(r.status, 403); assert.equal(r.body.error, 'self_review_forbidden');
    r = await request('POST', `/lab-amendment-requests/${reqId}/reject`,
      { user: 'sci-1', body: { note: 'self' } });
    assert.equal(r.status, 403);

    // Scientist B approves: original preserved, awaiting validation.
    r = await request('POST', `/lab-amendment-requests/${reqId}/approve`,
      { user: 'sci-2', body: { note: 'Verified against analyser printout' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get('ORD-OLD');
    const data = JSON.parse(order.data_json);
    assert.equal(data.results.Haemoglobin.value, '10.5');
    assert.ok(Array.isArray(data.amendments) && data.amendments.length >= 1);
    const before = JSON.stringify(data.amendments[data.amendments.length - 1]);
    assert.match(before, /10\.0/);
    assert.match(String(order.result_status), /Awaiting Validation/i);

    // Reject path leaves result unchanged.
    r = await request('POST', '/lab-amendment-requests', { user: 'sci-1', body: {
      orderId: 'ORD-REJ', reason: 'Suspected typo',
      proposed: { results: { Haemoglobin: { value: '9.9' } } } } });
    assert.equal(r.status, 201);
    const rejId = r.body.id;
    // Scientist C rejects another person's request.
    r = await request('POST', `/lab-amendment-requests/${rejId}/reject`,
      { user: 'sci-3', body: { note: 'Original matches analyser; no change' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const rej = await db.prepare('SELECT * FROM orders WHERE id = ?').get('ORD-REJ');
    assert.equal(JSON.parse(rej.data_json).results.Haemoglobin.value, '9.0');
    assert.equal(rej.result_status, 'Validated');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
  }
});
