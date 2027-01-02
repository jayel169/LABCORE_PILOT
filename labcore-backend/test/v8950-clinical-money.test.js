// v8.9.50 AREA 1 — clinical/money audit fixes. Fictional demo data
// only, fresh isolated DB, ephemeral port. NOT deployed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8950-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8950.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: req.get('x-test-user') || 'test-' + role,
        name: 'Test (Demo)', role, effectiveRoles: [], permissions: [] };
      next();
    }
  })
};
const app = express();
app.use(express.json());
app.use('/api/lab-amendment-requests', require('../routes/lab-amendment-requests'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.error || 'server_error', message: err.message });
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
async function start() {
  await db.ready;
  if (server) return;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
}
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});
const NOW = new Date().toISOString();
const today = NOW.slice(0, 10);

/* 1 — bulk save >100 fake success */
test('1: patient save chunks at 100, saves only changed patient, success after server confirms', () => {
  const api = read('shared/labcore-api.js');
  assert.match(api, /for \(var i = 0; i < list\.length; i \+= 100\)/);
  assert.match(api, /list\.slice\(i, i \+ 100\)/);
  const reg = read('shared/pages/patient-registration.js');
  assert.match(reg, /saveToStorage\(patient\)/);
  assert.match(reg, /saveToStorage\(currentPatientForEncounter\)/);
  assert.match(reg, /saveToStorage\(unsentPatients\)/);
  assert.doesNotMatch(reg, /lcApiSavePatients\(patients\)/);
  // success toast is after the awaited save
  const saveIdx = reg.indexOf('await savedNew');
  const toastIdx = reg.indexOf('created and encounter');
  assert.ok(saveIdx > 0 && toastIdx > saveIdx, 'toast only after server confirms');
  assert.match(reg, /NOT saved on the server/);
  const billing = read('billing.html');
  assert.match(billing, /lcApiSavePatients\(\[patient\]\)/);
  assert.doesNotMatch(billing, /lcApiSavePatients\(billingPatients\)/);
  assert.match(billing, /Payment NOT recorded: the bill could not be saved/);
});

/* 2 — critical popup dead loop */
test('2: critical popup offers save-first deferral and never traps', () => {
  const re = read('shared/pages/result-entry.js');
  assert.match(re, /function deferCriticalAck\(\)/);
  assert.match(re, /critical_value_not_current/);
  assert.match(re, /deferredCriticalAcks/);
  assert.match(re, /pendingAfterAckTransition/);
  // deferred ack is never merged into the order as a real ack
  assert.match(re, /!\(kv\[1\] && kv\[1\]\.deferred\)/);
  assert.match(read('result-entry.html'), /Save result first, acknowledge after/);
});

/* 9 — draft cross-visit injection */
test('9: result draft key includes visit and restore verifies identity', () => {
  const re = read('shared/pages/result-entry.js');
  assert.match(re, /function draftKey\(patientId, visitId, panelName\)/);
  assert.match(re, /d\.visitId !== currentCase\.visitId/);
  assert.doesNotMatch(re, /draftKey\(currentCase\.patientId, currentPanelKey\)/);
});

/* 7 — dashboard/requests buckets */
test('7: Diagnostic Requests stateOf buckets Delivered/Cancelled/rejected correctly', () => {
  const html = read('requests.html');
  const startIdx = html.indexOf('function stateOf(o){');
  const endIdx = html.indexOf('function typeBadge(o){');
  const isImaging = o => o._kind === 'imaging';
  const stateOf = eval('(' + html.slice(startIdx, endIdx)
    .replace('function stateOf', 'function') + ')');
  assert.equal(stateOf({ resultStatus: 'Cancelled', status: 'Pending', specimenId: 'S1' })[0], 'cancelled');
  assert.equal(stateOf({ resultStatus: 'Pending', status: 'Cancelled', specimenId: 'S1' })[0], 'cancelled');
  assert.equal(stateOf({ resultStatus: 'Delivered', status: 'Delivered', specimenId: 'S1' })[0], 'done');
  assert.equal(stateOf({ resultStatus: 'Rejected', status: 'Rejected', specimenId: 'S1' })[0], 'rejected');
  assert.equal(stateOf({ resultStatus: 'Pending', status: 'Specimen Rejected', specimenId: 'S1' })[0], 'rejected');
  assert.equal(stateOf({ _kind: 'imaging', status: 'Delivered' })[0], 'done');
  assert.equal(stateOf({ _kind: 'imaging', status: 'Cancelled' })[0], 'cancelled');
  assert.equal(stateOf({ resultStatus: 'Pending', status: 'Pending', specimenId: 'S1' })[0], 'entry');
  const dash = read('dashboard.html');
  assert.match(dash, /'specimen rejected'/);
  assert.match(dash, /ost === 'delivered'/);
  assert.doesNotMatch(dash, /st === 'draft' \|\| st === 'rejected'/);
});

/* 5 — payment gate mixed bill */
test('5: payment evaluate blocks needs-pricing line in a paid mixed bill', () => {
  const payment = require('../utils/payment');
  const mixed = payment.evaluate({
    ledgerManaged: true, amountPaid: 100, paymentStatus: 'paid',
    billing: [
      { item: 'Full Blood Count', amount: 100, chargeKey: 'order:1' },
      { item: 'New Panel (Demo)', amount: 0, needsPricing: true, chargeKey: 'order:2' }
    ]
  }, {});
  assert.equal(mixed.ok, false);
  assert.deepEqual(mixed.needsPricing, ['New Panel (Demo)']);
  const clean = payment.evaluate({
    ledgerManaged: true, amountPaid: 100,
    billing: [{ item: 'Full Blood Count', amount: 100 }]
  }, {});
  assert.equal(clean.ok, true);
  // voided unpriced line does not block
  const voided = payment.evaluate({
    ledgerManaged: true, amountPaid: 100,
    billing: [
      { item: 'Full Blood Count', amount: 100 },
      { item: 'Removed (Demo)', amount: 0, needsPricing: true, voided: true }
    ]
  }, {});
  assert.equal(voided.ok, true);
});

/* 4 — income after Remove test + refund */
test('4: cancelledLines includes test-removed/test-replaced voided lines', () => {
  const commission = require('../utils/commission');
  const enc = {
    billing: [
      { item: 'Test A (Demo)', amount: 100, chargeKey: 'order:A' },
      { item: 'Test B (Demo)', amount: 100, chargeKey: 'order:B', voided: true,
        voidReason: 'Test removed before validation: demo' },
      { item: 'Test C (Demo)', amount: 50, chargeKey: 'order:C', voided: true,
        voidReason: 'Test replaced with Test D before validation' }
    ],
    billingAdjustments: [
      { type: 'test-removed', orderId: 'B' },
      { type: 'test-replaced', orderId: 'C' }
    ]
  };
  const lines = commission.cancelledLines(enc, new Map());
  assert.deepEqual(lines.map(l => l.item).sort(),
    ['Test B (Demo)', 'Test C (Demo)']);
});

test('4: income survives Remove test + refund (not 0)', async () => {
  await start();
  const pid = 'PAT-INC', vid = 'VIS-INC';
  const enc = {
    visitId: vid, patientId: pid, date: today, service: 'Laboratory',
    status: 'Waiting', createdAt: NOW, amountPaid: 100, paymentStatus: 'paid',
    ledgerManaged: true,
    billing: [
      { item: 'Full Blood Count', category: 'labTests', amount: 100, chargeKey: 'order:ORD-INC-A' },
      { item: 'Malaria Test (Demo)', category: 'labTests', amount: 100,
        chargeKey: 'order:ORD-INC-B', voided: true,
        voidReason: 'Test removed before validation: demo' }
    ],
    billingAdjustments: [{ type: 'test-removed', orderId: 'ORD-INC-B', voidedAmount: 100 }],
    orders: []
  };
  await db.prepare('INSERT INTO patients (id, full_name, sex, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(pid, 'Demo Income (Fictional)', 'Female', 'active', NOW, NOW,
      JSON.stringify({ id: pid, fullName: 'Demo Income (Fictional)', encounters: [enc] }));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(vid, pid, today, 'Laboratory', 'Waiting', NOW, JSON.stringify(enc));
  await db.prepare(`INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, received_at, created_at, data_json, accounting_date)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('PAY-INC', pid, vid, 200, 'Cash', 'successful', NOW, NOW, '{}', today);
  await db.prepare(`INSERT INTO refund_requests (id, patient_id, visit_id, kind, amount, method, reason, status, data_json, created_at, completed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('REF-INC', pid, vid, 'refund', 100, 'Cash', 'Removed test refund (demo)',
      'completed', '{}', NOW, NOW);
  const commission = require('../utils/commission');
  const income = await commission.computeIncome({ from: today, to: today });
  assert.equal(income.grandCollected, 100,
    'surviving test collected stays 100, got ' + income.grandCollected);
  assert.equal(income.totals.lab.collected, 100);
});

/* 3 — post-72h amendment flag recompute */
test('3: approved amendment recomputes critical flag/refText and alerts', async () => {
  await start();
  await db.prepare('INSERT INTO panels (id, name, code, data_json) VALUES (?,?,?,?)')
    .run('PANEL-FBC-DEMO', 'Full Blood Count', 'FBC-DEMO', JSON.stringify({
      id: 'PANEL-FBC-DEMO', name: 'Full Blood Count',
      tests: [{ name: 'Haemoglobin', unit: 'g/dL', resultType: 'quantitative' }]
    }));
  await db.prepare('INSERT INTO reference_ranges (panel_id, data_json) VALUES (?,?)')
    .run('PANEL-FBC-DEMO', JSON.stringify({
      all: { all: { Haemoglobin: { min: 12, max: 16, criticalLow: 7, criticalHigh: 20, unit: 'g/dL' } } }
    }));
  const pid = 'PAT-AMEND', vid = 'VIS-AMEND', oid = 'ORD-AMEND';
  const validatedAt = new Date(Date.now() - 80 * 3600 * 1000).toISOString();
  const orderData = {
    id: oid, type: 'Laboratory', item: 'Full Blood Count', status: 'Validated',
    resultStatus: 'Validated', validatedAt, specimenId: 'SPEC-AMEND',
    results: { Haemoglobin: { value: '13.0', unit: 'g/dL', flag: 'N', refText: '12 – 16 g/dL' } },
    panelComment: ''
  };
  const enc = { visitId: vid, patientId: pid, date: today, service: 'Laboratory',
    status: 'Waiting', createdAt: NOW, orders: [orderData], billing: [] };
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?,?)')
    .run(pid, 'Demo Amend (Fictional)', '1990-01-01', 'Female', 'active', NOW, NOW,
      JSON.stringify({ id: pid, fullName: 'Demo Amend (Fictional)', encounters: [enc] }));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(vid, pid, today, 'Laboratory', 'Waiting', NOW, JSON.stringify(enc));
  await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, ordered_at, validated_at, validated_by, specimen_id, data_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(oid, vid, pid, 'Laboratory', 'Full Blood Count', 'Routine', 'Validated',
      'Validated', NOW, validatedAt, 'Demo Validator', 'SPEC-AMEND', JSON.stringify(orderData));

  // Client sends NO flag for a critical proposed value.
  let r = await request('POST', '/lab-amendment-requests', { user: 'sci-amend', body: {
    orderId: oid, reason: 'Transcription error (demo)',
    proposed: { results: { Haemoglobin: { value: '25.0', unit: 'g/dL', flag: '', refText: '' } },
      panelComment: '' } } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const reqId = r.body.id;
  r = await request('POST', `/lab-amendment-requests/${reqId}/approve`,
    { user: 'sci-approver', body: { note: 'Verified (demo)' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = await db.prepare('SELECT * FROM orders WHERE id = ?').get(oid);
  const data = JSON.parse(row.data_json);
  assert.equal(data.results.Haemoglobin.value, '25.0');
  assert.equal(data.results.Haemoglobin.flag, 'HH',
    'amended critical must be flagged, got ' + JSON.stringify(data.results.Haemoglobin));
  assert.match(data.results.Haemoglobin.refText, /12/);
  assert.match(data.results.Haemoglobin.refText, /16/);
  const alerts = await db.prepare(
    'SELECT * FROM critical_alerts WHERE order_id = ? AND is_active = 1').all(oid);
  assert.ok(alerts.length >= 1, 'critical alert raised for amended value');
});

/* 6 — specimen rejection resurrects cancelled test */
test('6: rejection recollected only live orders, never cancelled/refunded', async () => {
  await start();
  const lab = require('../utils/labpower');
  const req = { user: { id: 'sci-rej', name: 'Test (Demo)', role: 'scientist' } };
  async function seedSpecimen(spec, pid, vid, orders) {
    await db.prepare('INSERT INTO patients (id, full_name, sex, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
      .run(pid, 'Demo Rej (Fictional)', 'Male', 'active', NOW, NOW,
        JSON.stringify({ id: pid, fullName: 'Demo Rej (Fictional)', encounters: [] }));
    await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
      .run(vid, pid, today, 'Laboratory', 'Waiting', NOW,
        JSON.stringify({ visitId: vid, patientId: pid, orders: [], billing: [] }));
    await db.prepare(`INSERT INTO specimens (specimen_id, patient_id, patient_name, visit_id, tests, specimen_type, received_at, received_by)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(spec, pid, 'Demo Rej (Fictional)', vid,
        JSON.stringify(orders.map(o => o.item)), 'Blood', NOW, 'Test (Demo)');
    for (const o of orders) {
      await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, specimen_id, ordered_at, data_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(o.id, vid, pid, 'Laboratory', o.item, 'Routine', o.status,
          o.resultStatus, spec, NOW, JSON.stringify(o));
    }
  }
  // Mixed: one cancelled (refunded), one live.
  await seedSpecimen('SPEC-REJ-1', 'PAT-REJ-1', 'VIS-REJ-1', [
    { id: 'ORD-REJ-CANCELLED', item: 'Malaria Test (Demo)', status: 'Cancelled', resultStatus: 'Cancelled' },
    { id: 'ORD-REJ-LIVE', item: 'Full Blood Count', status: 'Pending', resultStatus: 'Pending' }
  ]);
  const res = await lab.rejectSpecimen(req, 'SPEC-REJ-1', 'Haemolysed (demo)', '', {});
  assert.ok(res.recollectionSpecimenId, 'recollection for live order');
  const recollected = await db.prepare(
    'SELECT * FROM orders WHERE specimen_id = ?').all(res.recollectionSpecimenId);
  assert.equal(recollected.length, 1, 'exactly one recollection order');
  assert.equal(recollected[0].item, 'Full Blood Count');
  const cancelled = await db.prepare('SELECT * FROM orders WHERE id = ?')
    .get('ORD-REJ-CANCELLED');
  assert.equal(cancelled.rejection_id, null, 'cancelled order not stamped');
  assert.equal(cancelled.status, 'Cancelled');

  // All cancelled: no recollection at all.
  await seedSpecimen('SPEC-REJ-2', 'PAT-REJ-2', 'VIS-REJ-2', [
    { id: 'ORD-REJ-ONLY-CANCELLED', item: 'Malaria Test (Demo)', status: 'Cancelled', resultStatus: 'Cancelled' }
  ]);
  const res2 = await lab.rejectSpecimen(req, 'SPEC-REJ-2', 'Haemolysed (demo)', '', {});
  assert.equal(res2.recollectionSpecimenId, null);
  assert.equal(res2.recollectionOrderId, null);
});

/* 8 — specimen tracking backwards */
test('8: Delivered/Cancelled count as final in specimen sync', async () => {
  await start();
  const sync = require('../utils/specimen-sync');
  const req = { user: { id: 'sci-sync', name: 'Test (Demo)', role: 'scientist' } };
  async function seed(spec, pid, vid, orders, eventStatus) {
    await db.prepare('INSERT INTO patients (id, full_name, sex, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
      .run(pid, 'Demo Sync (Fictional)', 'Male', 'active', NOW, NOW,
        JSON.stringify({ id: pid, fullName: 'Demo Sync (Fictional)', encounters: [] }));
    await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
      .run(vid, pid, today, 'Laboratory', 'Waiting', NOW,
        JSON.stringify({ visitId: vid, patientId: pid, orders: [], billing: [] }));
    await db.prepare('INSERT INTO specimens (specimen_id, patient_id, patient_name, visit_id, tests, specimen_type, received_at, received_by) VALUES (?,?,?,?,?,?,?,?)')
      .run(spec, pid, 'Demo Sync (Fictional)', vid, '[]', 'Blood', NOW, 'Test (Demo)');
    await db.prepare('INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note) VALUES (?,?,?,?,?,?)')
      .run('SEV-' + spec, spec, eventStatus, NOW, 'Test (Demo)', 'seed (demo)');
    for (const o of orders) {
      await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, specimen_id, ordered_at, data_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(o.id, vid, pid, 'Laboratory', o.item, 'Routine', o.status,
          o.resultStatus, spec, NOW, JSON.stringify(o));
    }
  }
  async function latestStatus(spec) {
    const e = await db.prepare(
      'SELECT status FROM specimen_events WHERE specimen_id = ? ORDER BY at DESC, id DESC LIMIT 1')
      .get(spec);
    return e && e.status;
  }
  // Completed specimen, one Delivered + one Validated: stays completed.
  await seed('SPEC-SYNC-1', 'PAT-SYNC-1', 'VIS-SYNC-1', [
    { id: 'ORD-SYNC-D', item: 'Test D (Demo)', status: 'Delivered', resultStatus: 'Delivered' },
    { id: 'ORD-SYNC-V', item: 'Test V (Demo)', status: 'Validated', resultStatus: 'Validated' }
  ], 'completed');
  await sync.syncSpecimenFromResults(req, 'SPEC-SYNC-1');
  assert.equal(await latestStatus('SPEC-SYNC-1'), 'completed',
    'delivered test must not drag tracking back to processing');
  // Processing specimen, Delivered + Cancelled: completes.
  await seed('SPEC-SYNC-2', 'PAT-SYNC-2', 'VIS-SYNC-2', [
    { id: 'ORD-SYNC-D2', item: 'Test D (Demo)', status: 'Delivered', resultStatus: 'Delivered' },
    { id: 'ORD-SYNC-C2', item: 'Test C (Demo)', status: 'Cancelled', resultStatus: 'Cancelled' }
  ], 'processing');
  await sync.syncSpecimenFromResults(req, 'SPEC-SYNC-2');
  assert.equal(await latestStatus('SPEC-SYNC-2'), 'completed');
});
