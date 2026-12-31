// v8.9.30 — Jacob: "I want to print results from validated results,
// im seeing visit not found?"
//
// Root cause pinned here: GET /api/encounters (the lab-orders list)
// emitted orders with encounterId but NO visitId, while
// results-ready.html read o.visitId || o.visitId and
// diagnostic-reports.html read o.visitId. The visit therefore arrived
// at the report window as undefined / the string "undefined", its
// strict e.visitId === visitId lookup failed, and a validated result
// could not be printed ("Visit not found."). The undefined visit also
// grouped print siblings across patients.
//
// Fictional demo data only, fresh isolated DB, ephemeral port.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
require('express-async-errors');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8930-print-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8930-print.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';
process.env.JWT_SECRET = 'throwaway-test-secret-v8930-print';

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
        effectiveRoles: []
      };
      next();
    }
  })
};
const app = express();
app.use(express.json());
app.use('/api/encounters', require('../routes/encounters'));
app.use('/api/patients', require('../routes/patients'));
app.use('/api/reports/public', require('../routes/public-reports'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500)
    .json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
const today = new Date().toISOString().slice(0, 10);
const now = new Date().toISOString();

async function request(method, route, { role = 'admin', user, body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: {
      'content-type': 'application/json', 'x-test-role': role,
      ...(user ? { 'x-test-user': user } : {})
    },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, text };
}

// Order snapshot exactly as registration/result-entry save it: no
// visitId field on the order itself (the visit is encounter_id).
function validatedOrder(id, value) {
  return {
    id, type: 'Laboratory', item: 'Full Blood Count (FBC)',
    status: 'Completed', resultStatus: 'Validated',
    specimenId: 'SPC-' + id, enteredAt: now,
    enteredBy: 'Test scientist (Demo)',
    validatedAt: now, validatedBy: 'Test scientist (Demo)',
    results: { Haemoglobin: { value, unit: 'g/dL', flag: 'N' } },
    panelComment: 'Demo comment for ' + id
  };
}

async function seed({ patientId, name, visitId, order, encounterRow = true,
  snapshotEncounter, deleted = false }) {
  const enc = snapshotEncounter || {
    visitId, patientId, date: today, service: 'Laboratory',
    department: 'Laboratory', status: deleted ? 'Deleted' : 'Completed',
    createdAt: now, orders: [order], billing: []
  };
  await db.prepare(
    'INSERT INTO patients (id, full_name, sex, dob, mobile, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(patientId, name, 'Female', '1992-01-01', '0244000000', 'active',
    now, now, JSON.stringify({
      id: patientId, fullName: name, sex: 'Female', dob: '1992-01-01',
      encounters: [enc]
    }));
  if (encounterRow) {
    await db.prepare(
      'INSERT INTO encounters (visit_id, patient_id, date, service, department, consultant, status, created_at, deleted_at, data_json) VALUES (?,?,?,?,?,?,?,?,?,?)'
    ).run(visitId, patientId, today, 'Laboratory', 'Laboratory', null,
      deleted ? 'Deleted' : 'Completed', now, deleted ? now : null,
      JSON.stringify(enc));
  }
  // Legacy/migrated orphan: FK would block this today, so seed it the
  // way an old import could have left it (FK off), then restore.
  if (!encounterRow) await db.prepare('PRAGMA foreign_keys = OFF').run();
  try {
    await db.prepare(
      'INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, specimen_id, ordered_at, entered_at, entered_by, validated_at, validated_by, data_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(order.id, visitId, patientId, order.type, order.item, 'Routine',
      order.status, order.resultStatus, order.specimenId || null, now,
      order.enteredAt || null, order.enteredBy || null,
      order.validatedAt || null, order.validatedBy || null,
      JSON.stringify(order));
  } finally {
    if (!encounterRow) await db.prepare('PRAGMA foreign_keys = ON').run();
  }
}

test.before(async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';

  await seed({
    patientId: 'PAT-DEMO-1', name: 'Ama Demo One',
    visitId: 'VIS-DEMO-1', order: validatedOrder('ORD-DEMO-1', '13.5')
  });
  await seed({
    patientId: 'PAT-DEMO-2', name: 'Kofi Demo Two',
    visitId: 'VIS-DEMO-2', order: validatedOrder('ORD-DEMO-2', '9.1')
  });
  // Legacy/migrated: encounter snapshot keyed by id, no visitId.
  const legacyOrder = validatedOrder('ORD-LEGACY-3', '12.0');
  await seed({
    patientId: 'PAT-DEMO-3', name: 'Esi Demo Three',
    visitId: 'VIS-LEGACY-3', order: legacyOrder,
    snapshotEncounter: {
      id: 'VIS-LEGACY-3', patientId: 'PAT-DEMO-3', date: today,
      service: 'Laboratory', status: 'Completed', createdAt: now,
      orders: [legacyOrder], billing: []
    }
  });
  // Order without an encounters row (snapshot only).
  await seed({
    patientId: 'PAT-DEMO-4', name: 'Yaw Demo Four',
    visitId: 'VIS-ORPHAN-4', order: validatedOrder('ORD-ORPHAN-4', '11.2'),
    encounterRow: false
  });
  // Truly gone: deleted visit.
  await seed({
    patientId: 'PAT-DEMO-5', name: 'Akos Demo Five',
    visitId: 'VIS-DELETED-5', order: validatedOrder('ORD-DELETED-5', '10.0'),
    deleted: true
  });
  // Not validated yet: must never be marked delivered.
  const pending = validatedOrder('ORD-PENDING-1', '8.8');
  pending.status = 'In Progress'; pending.resultStatus = 'Preliminary';
  delete pending.validatedAt; delete pending.validatedBy;
  await db.prepare(
    'INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, specimen_id, ordered_at, data_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
  ).run(pending.id, 'VIS-DEMO-1', 'PAT-DEMO-1', pending.type,
    'Liver Function Test', 'Routine', pending.status,
    pending.resultStatus, pending.specimenId, now, JSON.stringify(pending));
});
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

test('lab-orders list carries visitId (= encounter_id) for every validated order, incl. orphan', async () => {
  const r = await request('GET', '/encounters?type=Laboratory&limit=100',
    { role: 'receptionist' });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  const byId = new Map(r.body.map(o => [o.id, o]));
  for (const [orderId, visitId, patientId] of [
    ['ORD-DEMO-1', 'VIS-DEMO-1', 'PAT-DEMO-1'],
    ['ORD-DEMO-2', 'VIS-DEMO-2', 'PAT-DEMO-2'],
    ['ORD-LEGACY-3', 'VIS-LEGACY-3', 'PAT-DEMO-3'],
    ['ORD-ORPHAN-4', 'VIS-ORPHAN-4', 'PAT-DEMO-4']
  ]) {
    const o = byId.get(orderId);
    assert.ok(o, orderId + ' listed (order without encounter row is not hidden)');
    assert.equal(o.visitId, visitId, orderId + ' visitId');
    assert.equal(o.encounterId, visitId, orderId + ' encounterId');
    assert.equal(o.patientId, patientId, orderId + ' patientId');
    assert.equal(o.resultStatus, 'Validated');
  }
});

test('patient encounters + single visit expose visitId/encounterId and validated orders', async () => {
  const list = await request('GET', '/encounters/patient/PAT-DEMO-1',
    { role: 'receptionist' });
  assert.equal(list.status, 200);
  const enc = list.body.find(e => e.visitId === 'VIS-DEMO-1');
  assert.ok(enc, 'visit found by visitId');
  assert.equal(enc.encounterId, 'VIS-DEMO-1');
  assert.ok(enc.orders.some(o =>
    o.id === 'ORD-DEMO-1' && o.visitId === 'VIS-DEMO-1' &&
    o.resultStatus === 'Validated'));

  const one = await request('GET', '/encounters/VIS-LEGACY-3',
    { role: 'scientist' });
  assert.equal(one.status, 200);
  assert.equal(one.body.visitId, 'VIS-LEGACY-3');
  assert.equal(one.body.encounterId, 'VIS-LEGACY-3');
  assert.ok(one.body.orders.some(o => o.id === 'ORD-LEGACY-3'));

  const gone = await request('GET', '/encounters/VIS-NOPE-404',
    { role: 'receptionist' });
  assert.equal(gone.status, 404);
});

function loadReportCentre() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.document = { addEventListener() {} };
  vm.createContext(sandbox);
  vm.runInContext(read('shared/labcore-report-centre.js'), sandbox);
  return sandbox.window.lcReportCentre;
}

test('report-centre resolver: legacy visit-id shapes resolve, truly missing is plain', async () => {
  const centre = loadReportCentre();
  assert.equal(typeof centre.resolveLabVisit, 'function',
    'resolver exposed for entry points/tests');
  const order = validatedOrder('ORD-DEMO-1', '13.5');
  const patient = {
    id: 'PAT-DEMO-1', fullName: 'Ama Demo One',
    encounters: [{ visitId: 'VIS-DEMO-1', orders: [order] }]
  };
  const encounters = [{
    visitId: 'VIS-DEMO-1', encounterId: 'VIS-DEMO-1',
    patientId: 'PAT-DEMO-1', orders: [order]
  }];

  // The exact Jacob shape: visitId lost ("undefined") but order known.
  let got = await centre.resolveLabVisit({
    patient, encounters, visitId: 'undefined', orderId: 'ORD-DEMO-1'
  });
  assert.equal(got.encounter.visitId, 'VIS-DEMO-1');
  assert.deepEqual(got.orders.map(o => o.id), ['ORD-DEMO-1']);

  // Whitespace / numeric-ish string compare, encounter keyed by id.
  got = await centre.resolveLabVisit({
    patient: { id: 'PAT-DEMO-3', encounters: [] },
    encounters: [{ id: 'VIS-LEGACY-3', patientId: 'PAT-DEMO-3',
      orders: [validatedOrder('ORD-LEGACY-3', '12.0')] }],
    visitId: ' VIS-LEGACY-3 '
  });
  assert.equal(got.encounter.visitId, 'VIS-LEGACY-3');
  assert.equal(got.orders.length, 1);

  // Snapshot-only visit (no encounters row returned).
  got = await centre.resolveLabVisit({
    patient, encounters: [], visitId: 'VIS-DEMO-1'
  });
  assert.equal(got.encounter.visitId, 'VIS-DEMO-1');
  assert.equal(got.orders.length, 1);

  // Direct-visit fallback when the patient list misses the visit.
  got = await centre.resolveLabVisit({
    patient, encounters: [], visitId: 'VIS-ELSEWHERE-9',
    fetchEncounter: async id => ({
      visitId: id, patientId: 'PAT-DEMO-1',
      orders: [Object.assign(validatedOrder('ORD-ELSE-9', '7.7'),
        { patientId: 'PAT-DEMO-1' })]
    })
  });
  assert.equal(got.encounter.visitId, 'VIS-ELSEWHERE-9');

  // Another patient's orders are never printed under this patient.
  await assert.rejects(centre.resolveLabVisit({
    patient, encounters: [], visitId: 'VIS-OTHER-9',
    fetchEncounter: async id => ({
      visitId: id, patientId: 'PAT-DEMO-2',
      orders: [Object.assign(validatedOrder('ORD-OTHER-9', '6.6'),
        { patientId: 'PAT-DEMO-2' })]
    })
  }), /different patient/i);

  // Deleted visit: plain error, no print.
  await assert.rejects(centre.resolveLabVisit({
    patient: { id: 'PAT-DEMO-5', encounters: [] },
    encounters: [{ visitId: 'VIS-DELETED-5', status: 'Deleted',
      deletedAt: now, patientId: 'PAT-DEMO-5',
      orders: [validatedOrder('ORD-DELETED-5', '10.0')] }],
    visitId: 'VIS-DELETED-5'
  }), /deleted/i);

  // Truly missing: plain message (UI adds Open patient recovery).
  await assert.rejects(centre.resolveLabVisit({
    patient, encounters, visitId: 'VIS-NOPE-404',
    fetchEncounter: async () => null
  }), err => {
    assert.match(err.message, /could not be found/i);
    assert.equal(err.code, 'visit_not_found');
    return true;
  });

  // Visit exists but nothing validated yet.
  await assert.rejects(centre.resolveLabVisit({
    patient: { id: 'PAT-DEMO-1', encounters: [] },
    encounters: [{ visitId: 'VIS-DEMO-1', patientId: 'PAT-DEMO-1',
      orders: [{ id: 'ORD-P', type: 'Laboratory', item: 'FBC',
        resultStatus: 'Preliminary', status: 'In Progress' }] }],
    visitId: 'VIS-DEMO-1'
  }), /No validated results/);
});

test('validated result prints A4, one patient only, from legacy caller shapes', () => {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.localStorage = {
    getItem: () => null, setItem() {}, removeItem() {}
  };
  sandbox.window.localStorage = sandbox.localStorage;
  vm.createContext(sandbox);
  vm.runInContext(read('shared/labcore-print.js'), sandbox);

  const patient = {
    id: 'PAT-DEMO-1', fullName: 'Ama Demo One', sex: 'Female',
    dob: '1992-01-01',
    // legacy key + legacy encounter id shape
    visits: [{ id: 'VIS-DEMO-1', date: today, consultant: 'Dr. Demo' }]
  };
  const mine = Object.assign(validatedOrder('ORD-DEMO-1', '13.5'),
    { patientId: 'PAT-DEMO-1', encounterId: 'VIS-DEMO-1' });
  const other = Object.assign(validatedOrder('ORD-DEMO-2', '9.1'),
    { patientId: 'PAT-DEMO-2', encounterId: 'VIS-DEMO-2' });
  // results-ready's old shape: visit: (not encounter:), mixed orders.
  const html = sandbox.window.lcPrintPreviewHTML('standard', {
    patient, visit: { visitId: 'VIS-DEMO-1' }, visitId: 'VIS-DEMO-1',
    orders: [mine, other]
  });
  assert.match(html, /@page \{ size: A4 portrait/);
  assert.ok(html.includes('Ama Demo One'));
  assert.ok(html.includes('VIS-DEMO-1'));
  assert.ok(html.includes('13.5'));
  assert.ok(html.includes('Demo comment for ORD-DEMO-1'));
  assert.ok(!html.includes('9.1'), 'other patient result not printed');
  assert.ok(!html.includes('ORD-DEMO-2'));
  assert.ok(!html.includes('undefined'), 'no undefined visit printed');
});

test('delivered marking: only validated, who/when/channel + log + snapshots + audit', async () => {
  // Preview/opening alone changes nothing.
  let row = await db.prepare(
    'SELECT status, result_status, data_json FROM orders WHERE id = ?'
  ).get('ORD-DEMO-1');
  assert.equal(row.result_status, 'Validated');

  const bad = await request('POST',
    '/encounters/VIS-DEMO-1/orders/ORD-PENDING-1/delivered',
    { role: 'receptionist', body: { channel: 'print' } });
  assert.equal(bad.status, 409, bad.text.slice(0, 300));

  const r = await request('POST',
    '/encounters/VIS-DEMO-1/orders/ORD-DEMO-1/delivered',
    { role: 'receptionist', user: 'recep-demo', body: { channel: 'print' } });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.resultStatus, 'Delivered');
  assert.equal(r.body.visitId, 'VIS-DEMO-1');
  assert.equal(r.body.deliveredBy, 'Test receptionist (Demo)');
  assert.equal(r.body.deliveryChannel, 'print');
  assert.ok(r.body.deliveredAt);
  assert.equal(r.body.deliveryLog.length, 1);
  assert.equal(r.body.deliveryLog[0].channel, 'print');
  assert.equal(r.body.deliveryLog[0].by, 'Test receptionist (Demo)');

  // Reprint appends, stays Delivered.
  const again = await request('POST',
    '/encounters/VIS-DEMO-1/orders/ORD-DEMO-1/delivered',
    { role: 'scientist', body: { channel: 'print' } });
  assert.equal(again.status, 200);
  assert.equal(again.body.deliveryLog.length, 2);

  const pat = JSON.parse((await db.prepare(
    'SELECT data_json FROM patients WHERE id = ?').get('PAT-DEMO-1')).data_json);
  const snapOrder = pat.encounters[0].orders.find(o => o.id === 'ORD-DEMO-1');
  assert.equal(snapOrder.resultStatus, 'Delivered');
  assert.ok(snapOrder.deliveredAt && snapOrder.deliveredBy);

  const audit = await db.prepare(
    "SELECT * FROM audit_log WHERE event = 'result.delivered' AND visit_id = ?"
  ).all('VIS-DEMO-1');
  assert.ok(audit.length >= 2, 'delivery audited');
});

test('every entry point passes a real visit id (no o.visitId-only reads)', () => {
  const ready = read('results-ready.html');
  assert.ok(!ready.includes('o.visitId || o.visitId'),
    'results-ready typo gone');
  assert.match(ready, /visitId: o\.encounterId \|\| o\.visitId/);
  assert.match(ready, /r\.patientId === x\.patientId/,
    'print siblings are one patient only');
  assert.ok(!ready.includes('(fullPatient.visits || [])'),
    'patient encounters key first, visits only as legacy fallback');
  assert.match(ready, /fullPatient\.encounters/);
  assert.match(ready, /encounter: fullVisit/);
  assert.match(ready, /orderId:/, 'Read passes the order id');
  assert.match(ready, /\/delivered/, 'direct print marks delivered');
  assert.match(ready, /if \(printed\)|if \(ok\)|printed !== false/,
    'delivered only after the print window opened');

  const diag = read('diagnostic-reports.html');
  assert.match(diag, /visitId: o\.encounterId \|\| o\.visitId/);
  assert.ok(!diag.includes("viewReport('${r.patientId}', '${r.visitId}'"),
    'no undefined-string visit interpolation');
  assert.match(diag, /orderId/, 'diagnostic View passes the order id');

  const centre = read('shared/labcore-report-centre.js');
  assert.match(centre, /resolveLabVisit/);
  assert.match(centre, /Open patient/, 'plain error has recovery action');
  assert.match(centre, /patient-registration\.html\?profile=/);
  assert.ok(!/encounter = encs\.find\(function \(e\) \{ return e\.visitId === st\.visitId; \}\)/.test(centre),
    'strict single-shape lookup gone');
  assert.match(centre, /ok !== false|ok === false/,
    'delivered only when print actually opened');

  const entry = read('shared/pages/result-entry.js');
  assert.match(entry, /lcApiGetEncounters\(currentCase\.patientId\)/,
    'result-entry print refreshes from server');
  assert.match(entry, /\/delivered/,
    'result-entry print marks delivered after printing');

  const print = read('shared/labcore-print.js');
  assert.match(print, /ctx\.visit\b/, 'print accepts visit alias');

  const scan = read('scan-results.html');
  assert.ok(!scan.includes("'/visits/'"), 'no nonexistent /visits lookup');
  assert.match(scan, /'\/encounters\/'/);
  assert.match(scan, /data\.visit \|\| data\.encounter/);
});

test('legacy scan/report lookup returns the validated visit (and reprints after delivered)', async () => {
  const r = await request('GET',
    '/reports/public/VIS-DEMO-2?p=PAT-DEMO-2', { role: 'receptionist' });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.visit.visitId, 'VIS-DEMO-2');
  assert.equal(r.body.encounter.visitId, 'VIS-DEMO-2');
  assert.equal(r.body.orders.length, 1);
  assert.equal(r.body.orders[0].id, 'ORD-DEMO-2');
  assert.equal(r.body.orders[0].visitId, 'VIS-DEMO-2');
  assert.equal(r.body.orders[0].results.Haemoglobin.value, '9.1');

  // Wrong patient for the visit: nothing leaks.
  const wrong = await request('GET',
    '/reports/public/VIS-DEMO-2?p=PAT-DEMO-1', { role: 'receptionist' });
  assert.equal(wrong.status, 404);

  // Deleted visit: plain gone, no orders.
  const gone = await request('GET',
    '/reports/public/VIS-DELETED-5?p=PAT-DEMO-5', { role: 'receptionist' });
  assert.equal(gone.status, 410);

  // After printing (Delivered), the same lookup still reprints it.
  const delivered = await request('POST',
    '/encounters/VIS-DEMO-2/orders/ORD-DEMO-2/delivered',
    { role: 'receptionist', body: { channel: 'print' } });
  assert.equal(delivered.status, 200);
  const reprint = await request('GET',
    '/reports/public/VIS-DEMO-2?p=PAT-DEMO-2', { role: 'receptionist' });
  assert.equal(reprint.status, 200);
  assert.equal(reprint.body.orders.length, 1,
    'delivered result still printable');
});

