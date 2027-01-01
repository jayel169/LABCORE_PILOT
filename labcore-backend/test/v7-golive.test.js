// v7 go-live essentials: refund/void lifecycle + over-refund prevention,
// commission reversal, end-of-day close lock/reopen, go-live checklist,
// CSV price/range import preview/apply/rollback, backup + restore-test.
// Fictional demo data only; isolated temp database.
//
// Maths: Ama via Dr Kyei (demo), lab 210 + X-ray 100 + ultrasound 200
// = 510 paid cash, rates 10/15/20 -> commission due 76.00.
// Refund 102 (20%) -> collected 408, accrued 60.80, balance 102.
// Pay doctor 60.80, refund another 102 -> accrued 45.60, overpaid 15.20.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');
const jwt = require('jsonwebtoken');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v7-golive-'));
process.env.DB_PATH = path.join(tempDir, 'golive.sqlite');
delete process.env.DATABASE_URL;
delete process.env.ADMIN_PIN;
delete process.env.ADMIN_EMAIL;
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    JWT_SECRET: 'test-secret',
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: req.get('x-test-user') || 'test-' + role, name: 'Test ' + role, role };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next()
        : res.status(403).json({ error: 'Forbidden' });
    }
  }
};
const moneyPolicy = require('../middleware/money-policy');

const app = express();
app.use(express.json());
app.use('/api', moneyPolicy.moneyPolicy);
app.use('/api/billing', require('../routes/billing'));
app.use('/api', require('../routes/commission'));
app.use('/api/refunds', require('../routes/refunds'));
app.use('/api/golive', require('../routes/golive'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.error || 'server_error', message: err.message });
});

let server;
let baseUrl;
const today = new Date().toISOString().slice(0, 10);

async function request(method, route, { role = 'admin', user, body } = {}) {
  const token = jwt.sign({ sub: user || 'test-' + role, role }, 'test-secret');
  const response = await fetch(baseUrl + route, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-test-role': role,
      'x-test-user': user || 'test-' + role,
      authorization: 'Bearer ' + token
    },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, raw: text };
}

async function seedVisit(patientId, name, visitId, billing, extra = {}) {
  const now = new Date().toISOString();
  const encounter = Object.assign({
    visitId, date: today, service: 'Laboratory', department: 'Laboratory',
    priority: 'Routine', status: 'Waiting', locationType: 'OPD',
    createdAt: now, orders: [], billing, amountPaid: 0, paymentStatus: 'unpaid'
  }, extra);
  const patient = {
    id: patientId, fullName: name, dob: '1990-01-01', sex: 'Female',
    mobile: '0244000000', encounters: [encounter]
  };
  await db.prepare(
    'INSERT INTO patients (id, full_name, sex, mobile, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?,?)'
  ).run(patientId, name, 'Female', '0244000000', 'active', now, now, JSON.stringify(patient));
  await db.prepare(
    'INSERT INTO encounters (visit_id, patient_id, date, service, status, created_at, data_json) VALUES (?,?,?,?,?,?,?)'
  ).run(visitId, patientId, today, encounter.service, 'Waiting', now, JSON.stringify(encounter));
  return encounter;
}
async function pay(patientId, visitId, amount, role = 'billing', extra = {}) {
  return request('POST', '/billing/payments', {
    role, body: Object.assign({ patientId, visitId, amount, method: 'Cash' }, extra)
  });
}
async function commission() {
  const r = await request('GET', `/commission/summary?from=${today}&to=${today}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
async function visitMoney(patientId, visitId) {
  const r = await request('GET', `/refunds/visit/${patientId}/${visitId}`, { role: 'billing' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

test('v7 golive: refunds, commission reversal, day close, checklist, CSV, backup', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';

  try {
    // --- seed: rates, doctor, placeholder price, panel, staff ---
    for (const [service, rate] of [['lab', 10], ['rad', 15], ['sono', 20]]) {
      await db.prepare('INSERT INTO commission_rates (service, rate) VALUES (?,?)').run(service, rate);
    }
    const now = new Date().toISOString();
    await db.prepare(
      'INSERT INTO referring_doctors (id, name, phone, active, created_at, updated_at) VALUES (?,?,?,?,?,?)'
    ).run('rd-kyei', 'Dr. Kyei (Demo)', '0244111111', 1, now, now);
    await db.prepare('INSERT INTO prices (category, key, data_json) VALUES (?,?,?)')
      .run('labTests', 'Full Blood Count (FBC)',
        JSON.stringify({ price: 60, name: 'Full Blood Count (FBC)', placeholder: true }));
    await db.prepare('INSERT INTO panels (id, name, code, data_json) VALUES (?,?,?,?)')
      .run('pan-demo', 'Demo Panel', 'DEMO', JSON.stringify({
        id: 'pan-demo', name: 'Demo Panel', code: 'DEMO', status: 'active',
        resultType: 'quantitative',
        tests: [{ name: 'Hemoglobin', unit: 'g/dL' }, { name: 'WBC', unit: 'x10^9/L' }]
      }));
    await db.prepare(
      'INSERT INTO staff (id, name, role, pin_hash, password_hash, status, created_at, is_owner, is_builder_admin) VALUES (?,?,?,?,?,?,?,?,?)'
    ).run('staff-admin1', 'Admin One (Demo)', 'admin', 'x', 'hash', 'active', now, 1, 1);
    await db.prepare(
      'INSERT INTO staff (id, name, role, pin_hash, password_hash, status, created_at) VALUES (?,?,?,?,?,?,?)'
    ).run('staff-sci1', 'Scientist (Demo)', 'scientist', 'x', null, 'active', now);

    // --- Ama: 510 paid, commission 76 ---
    await seedVisit('pat-ama', 'Ama Demo', 'VIS-AMA-1', [
      { item: 'Full Blood Count (FBC)', amount: 210, category: 'labTests' },
      { item: 'X-Ray Chest PA', amount: 100, category: 'imaging' },
      { item: 'Abdominopelvic Ultrasound', amount: 200, category: 'imaging' }
    ], { referringDoctorId: 'rd-kyei', referringDoctorName: 'Dr. Kyei (Demo)' });
    let r = await pay('pat-ama', 'VIS-AMA-1', 510);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    let data = await commission();
    let doc = data.doctors.find(d => d.id === 'rd-kyei');
    assert.equal(doc.due, 76, 'commission due before refund');

    // Clinical roles: 403, no amounts.
    r = await request('GET', '/refunds', { role: 'scientist' });
    assert.equal(r.status, 403);
    assert.ok(!/510|"amount"/.test(r.raw), 'no amounts leaked to scientist');
    r = await request('POST', '/refunds', {
      role: 'radiographer',
      body: { patientId: 'pat-ama', visitId: 'VIS-AMA-1', amount: 1, reason: 'trying it on' }
    });
    assert.equal(r.status, 403);

    // --- refund request + reservation prevents over-refund ---
    r = await request('POST', '/refunds', {
      role: 'receptionist', user: 'staff-rec1',
      body: { patientId: 'pat-ama', visitId: 'VIS-AMA-1', kind: 'refund', amount: 102, reason: 'Duplicate charge agreed with patient' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const refund1 = r.body.id;
    assert.equal(r.body.method, 'Cash', 'refund by original method');
    r = await request('POST', '/refunds', {
      role: 'billing',
      body: { patientId: 'pat-ama', visitId: 'VIS-AMA-1', kind: 'refund', amount: 500, reason: 'Too much on purpose' }
    });
    assert.equal(r.status, 409, 'pending reservation blocks over-refund: ' + JSON.stringify(r.body));
    r = await request('POST', '/refunds', {
      role: 'billing',
      body: { patientId: 'pat-ama', visitId: 'VIS-AMA-1', kind: 'refund', amount: 10, reason: 'no' }
    });
    assert.equal(r.status, 400, 'reason required');

    // Billing cannot approve; admin completes it.
    r = await request('POST', `/refunds/${refund1}/approve`, { role: 'billing', body: {} });
    assert.equal(r.status, 403);
    r = await request('POST', `/refunds/${refund1}/approve`, { user: 'staff-admin1', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.creditNoteNumber, /^CN-\d{8}-\d{4}$/);
    assert.equal(r.body.visit.paid, 408);
    assert.equal(r.body.visit.balance, 102);
    assert.equal(r.body.commissionEffect.dueBefore, 76);
    assert.equal(r.body.commissionEffect.dueAfter, 60.8);
    let money = await visitMoney('pat-ama', 'VIS-AMA-1');
    assert.equal(money.paymentStatus, 'partial');
    assert.equal(money.payments[0].refundedAmount, 102);
    assert.equal(money.refundable, 408);
    data = await commission();
    doc = data.doctors.find(d => d.id === 'rd-kyei');
    assert.equal(doc.due, 60.8, 'refunded money stops accruing');
    assert.equal(data.refunds.total, 102);
    assert.equal(data.grandCollected, 408, 'income collected net of refund');

    // --- pay doctor out, refund again: overpaid liability shows ---
    await db.prepare(
      'INSERT INTO commission_payouts (id, doctor_id, doctor_name, amount, paid_at, source) VALUES (?,?,?,?,?,?)'
    ).run('payout-1', 'rd-kyei', 'Dr. Kyei (Demo)', 60.8, now, 'server');
    r = await request('POST', '/refunds', {
      role: 'billing',
      body: { patientId: 'pat-ama', visitId: 'VIS-AMA-1', kind: 'refund', amount: 102, reason: 'Test cancelled by doctor' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    r = await request('POST', `/refunds/${r.body.id}/approve`, { user: 'staff-admin1', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.commissionEffect.dueAfter, 0);
    assert.equal(r.body.commissionEffect.overpaidAfter, 15.2, 'already-paid commission shows as overpaid');

    // --- void settled payment (walk-in) ---
    await seedVisit('pat-kwame', 'Kwame Demo', 'VIS-KW-1', [
      { item: 'Malaria RDT', amount: 60, category: 'labTests' }
    ]);
    r = await pay('pat-kwame', 'VIS-KW-1', 60);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    money = await visitMoney('pat-kwame', 'VIS-KW-1');
    const kwPayment = money.payments[0].id;
    r = await request('POST', '/refunds', {
      role: 'billing',
      body: { patientId: 'pat-kwame', visitId: 'VIS-KW-1', paymentId: kwPayment, kind: 'void', reason: 'Wrong patient billed' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.amount, 60, 'settled void takes full remaining amount');
    r = await request('POST', `/refunds/${r.body.id}/approve`, { user: 'staff-admin1', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    money = await visitMoney('pat-kwame', 'VIS-KW-1');
    assert.equal(money.paid, 0);
    assert.equal(money.payments[0].status, 'voided');
    assert.ok(money.payments[0].voidedAt);

    // --- void unpaid bill ---
    await seedVisit('pat-esi', 'Esi Demo', 'VIS-ESI-1', [
      { item: 'Malaria RDT', amount: 60, category: 'labTests' }
    ]);
    r = await request('POST', '/refunds', {
      role: 'receptionist', user: 'staff-rec1',
      body: { patientId: 'pat-esi', visitId: 'VIS-ESI-1', kind: 'void', reason: 'Patient left before paying' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    r = await request('POST', `/refunds/${r.body.id}/approve`, { user: 'staff-admin1', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    money = await visitMoney('pat-esi', 'VIS-ESI-1');
    assert.equal(money.billed, 0, 'unpaid bill lines voided');
    assert.equal(money.paid, 0);

    // --- void pending bank transfer ---
    await seedVisit('pat-yaw', 'Yaw Demo', 'VIS-YAW-1', [
      { item: 'Malaria RDT', amount: 60, category: 'labTests' }
    ]);
    r = await request('POST', '/billing/payments/bank-transfer', {
      role: 'billing',
      body: { patientId: 'pat-yaw', visitId: 'VIS-YAW-1', amount: 60, reference: 'DEMO-BANK-1' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    money = await visitMoney('pat-yaw', 'VIS-YAW-1');
    r = await request('POST', '/refunds', {
      role: 'billing',
      body: { patientId: 'pat-yaw', visitId: 'VIS-YAW-1', paymentId: money.payments[0].id, kind: 'void', reason: 'Transfer never arrived' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    r = await request('POST', `/refunds/${r.body.id}/approve`, { user: 'staff-admin1', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    money = await visitMoney('pat-yaw', 'VIS-YAW-1');
    assert.equal(money.payments[0].status, 'cancelled', 'voided pending payment is cancelled, never income');
    assert.equal(money.paid, 0);

    // --- reject releases reservation; second-person rule ---
    await db.prepare('INSERT INTO settings (key, value) VALUES (?,?)')
      .run('facility', JSON.stringify({ delSecondPerson: true, delBlockPaid: true, delValidated: 'never' }));
    r = await request('POST', '/refunds', {
      user: 'staff-admin1',
      body: { patientId: 'pat-ama', visitId: 'VIS-AMA-1', kind: 'refund', amount: 10, reason: 'Goodwill adjustment' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const refundSecond = r.body.id;
    r = await request('POST', `/refunds/${refundSecond}/approve`, { user: 'staff-admin1', body: {} });
    assert.equal(r.status, 403, 'second-person rule blocks self-approval');
    r = await request('POST', `/refunds/${refundSecond}/approve`, { user: 'staff-admin2', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));

    r = await request('POST', '/refunds', {
      role: 'billing',
      body: { patientId: 'pat-ama', visitId: 'VIS-AMA-1', kind: 'refund', amount: 5, reason: 'Will be rejected' }
    });
    const refundReject = r.body.id;
    r = await request('POST', `/refunds/${refundReject}/reject`, { user: 'staff-admin1', body: { note: 'Not agreed' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'rejected');

    // --- checklist detection + go-live mode gate ---
    r = await request('GET', '/golive/checklist', { role: 'billing' });
    assert.equal(r.status, 403, 'checklist is admin-only');
    r = await request('GET', '/golive/checklist', { user: 'staff-admin1' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const byId = Object.fromEntries(r.body.items.map(i => [i.id, i]));
    assert.equal(byId.prices.status, 'fail');
    assert.equal(byId.prices.count, 1);
    assert.equal(byId.ranges.status, 'fail');
    assert.equal(byId['admin-passwords'].status, 'fail');
    assert.equal(byId['two-admins'].status, 'fail');
    assert.equal(byId.backup.status, 'fail', 'no successful backup yet');
    assert.equal(byId.deletion.status, 'ok', 'strict deletion settings on');
    assert.equal(byId.commission.status, 'ok');
    assert.equal(r.body.ready, false);
    r = await request('POST', '/golive/mode', { user: 'staff-admin1', body: { live: true } });
    assert.equal(r.status, 409, 'go-live blocked by critical items');
    r = await request('POST', '/golive/mode', {
      user: 'staff-admin1',
      body: { live: true, overrideReason: 'Owner accepted demo go-live' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.live, true);
    assert.ok(r.body.criticalFailuresAtOverride.includes('prices'));
    r = await request('POST', '/golive/mode', { user: 'staff-admin1', body: { live: false } });
    assert.equal(r.body.live, false);

    // --- CSV prices: preview, invalid apply rolls back, valid apply ---
    const badPrices = 'category,key,price\nlabTests,Full Blood Count (FBC),75\nlabTests,Broken Row,not-a-number\n';
    r = await request('POST', '/golive/import/prices/preview', { user: 'staff-admin1', body: { csv: badPrices } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.valid, false);
    assert.equal(r.body.errors.length, 1);
    r = await request('POST', '/golive/import/prices/apply', { user: 'staff-admin1', body: { csv: badPrices } });
    assert.equal(r.status, 400, 'invalid CSV applies nothing');
    let priceRow = await db.prepare("SELECT data_json FROM prices WHERE key = 'Full Blood Count (FBC)'").get();
    assert.equal(JSON.parse(priceRow.data_json).price, 60, 'rollback: placeholder price untouched');
    const goodPrices = 'category,key,price\nlabTests,Full Blood Count (FBC),75\n';
    r = await request('POST', '/golive/import/prices/preview', { user: 'staff-admin1', body: { csv: goodPrices } });
    assert.equal(r.body.changes[0].oldPrice, 60);
    assert.equal(r.body.changes[0].wasPlaceholder, true);
    r = await request('POST', '/golive/import/prices/apply', { user: 'staff-admin1', body: { csv: goodPrices } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    priceRow = await db.prepare("SELECT data_json FROM prices WHERE key = 'Full Blood Count (FBC)'").get();
    const priceData = JSON.parse(priceRow.data_json);
    assert.equal(priceData.price, 75);
    assert.equal(priceData.placeholder, false);

    // --- CSV ranges: invalid rolls back, valid applies ---
    const badRanges = 'panel,analyte,ageGroup,sex,min,max,unit\nDemo Panel,Hemoglobin,adult,all,20,10,g/dL\n';
    r = await request('POST', '/golive/import/ranges/apply', { user: 'staff-admin1', body: { csv: badRanges } });
    assert.equal(r.status, 400, 'min > max rejected');
    let rangeRow = await db.prepare("SELECT data_json FROM reference_ranges WHERE panel_id = 'pan-demo'").get();
    assert.equal(rangeRow, undefined, 'rollback: no ranges written');
    // Fictional demo values supplied as the centre's own CSV in this test.
    const goodRanges = [
      'panel,analyte,ageGroup,sex,min,max,unit,criticalLow,criticalHigh',
      'Demo Panel,Hemoglobin,adult,all,12,16,g/dL,7,20',
      'Demo Panel,WBC,adult,all,4,11,x10^9/L,,'
    ].join('\n');
    r = await request('POST', '/golive/import/ranges/preview', { user: 'staff-admin1', body: { csv: goodRanges } });
    assert.equal(r.body.valid, true, JSON.stringify(r.body));
    assert.equal(r.body.changes.length, 2);
    r = await request('POST', '/golive/import/ranges/apply', { user: 'staff-admin1', body: { csv: goodRanges } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    rangeRow = await db.prepare("SELECT data_json FROM reference_ranges WHERE panel_id = 'pan-demo'").get();
    assert.equal(JSON.parse(rangeRow.data_json).adult.all.Hemoglobin.min, 12);
    r = await request('GET', '/golive/checklist', { user: 'staff-admin1' });
    const after = Object.fromEntries(r.body.items.map(i => [i.id, i]));
    assert.equal(after.prices.status, 'ok');
    assert.equal(after.ranges.status, 'ok');

    // --- backup config, manual run, restore-test ---
    const backupDir = path.join(tempDir, 'backups');
    r = await request('PUT', '/golive/backup/config', {
      user: 'staff-admin1',
      body: { enabled: true, timeUtc: '02:00', retentionDays: 30, destination: backupDir }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await request('POST', '/golive/backup/run', { user: 'staff-admin1', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.sizeBytes > 0);
    assert.ok(fs.existsSync(r.body.file));
    r = await request('POST', '/golive/backup/restore-test', { user: 'staff-admin1', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.match(r.body.integrity, /^ok/);
    assert.equal(r.body.counts.patients.backup, r.body.counts.patients.live);
    r = await request('GET', '/golive/backup/status', { role: 'billing' });
    assert.equal(r.status, 200);
    assert.ok(r.body.lastSuccess, 'last success recorded');
    assert.equal(r.body.alert, false);
    const runs = await db.prepare('SELECT kind, status FROM backup_runs ORDER BY started_at').all();
    assert.ok(runs.some(x => x.kind === 'manual' && x.status === 'success'));
    assert.ok(runs.some(x => x.kind === 'restore-test' && x.status === 'success'));

    // --- connectivity ---
    r = await request('GET', '/golive/connectivity', { role: 'scientist' });
    assert.equal(r.status, 403, 'money-hidden roles are blocked from /golive by money-policy');
    r = await request('GET', '/golive/connectivity', { role: 'doctor' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.equal(r.body.pendingRefunds, undefined, 'refund count hidden from non-money roles');

    // --- end-of-day close: totals, discrepancy, lock, reopen ---
    // Gross cash today: 510 (Ama) + 60 (Kwame, later voided) = 570.
    // Money-moving refunds: 102 + 102 + 60 void + 10 = 274. Expected 296.
    r = await request('GET', `/golive/day-close?date=${today}`, { role: 'billing' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.totals.gross.cash, 570);
    assert.equal(r.body.totals.refunds.cash, 274);
    assert.equal(r.body.totals.expected.cash, 296);
    assert.equal(r.body.commission, undefined, 'commission liability hidden from billing');
    r = await request('GET', `/golive/day-close?date=${today}`, { user: 'staff-admin1' });
    assert.ok(r.body.commission, 'admin sees commission liability');
    assert.equal(r.body.commission.totalOverpaid, 16.69, 'overpaid after 10 goodwill refund too');

    r = await request('POST', '/golive/day-close', {
      role: 'billing',
      body: { date: today, counted: { cash: 290, momo: 0, card: 0, insurance: 0, other: 0 } }
    });
    assert.equal(r.status, 400, 'discrepancy needs explanation');
    r = await request('POST', '/golive/day-close', {
      role: 'billing',
      body: {
        date: today, counted: { cash: 290, momo: 0, card: 0, insurance: 0, other: 0 },
        explanation: 'GHS 6 short, under investigation'
      }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.status, 'closed');
    assert.equal(r.body.discrepancies.cash, -6);

    // v8.9.13: collecting a balance is never blocked by the locked
    // day — it counts on the next open day, closed totals unchanged,
    // no administrator reopen needed. Admin override may still record
    // into the closed day itself. Refund approval stays blocked.
    r = await pay('pat-ama', 'VIS-AMA-1', 10);
    assert.equal(r.status, 201, 'late collection succeeds: ' + JSON.stringify(r.body));
    assert.equal(r.body.lateAfterClose, true, 'flagged as late collection');
    assert.ok(r.body.accountingDate > today, 'counts on next open day: ' + r.body.accountingDate);
    r = await request('GET', `/golive/day-close?date=${today}`, { role: 'billing' });
    assert.equal(r.body.totals.gross.cash, 570, 'closed day totals unchanged by late collection');
    r = await pay('pat-ama', 'VIS-AMA-1', 10, 'admin', { dayLockOverrideReason: 'Late MoMo confirmed by owner' });
    assert.equal(r.status, 201, 'admin override records payment: ' + JSON.stringify(r.body));
    assert.equal(r.body.accountingDate, today, 'override records into the closed day');

    r = await request('POST', '/refunds', {
      role: 'billing',
      body: { patientId: 'pat-ama', visitId: 'VIS-AMA-1', kind: 'refund', amount: 5, reason: 'Small correction' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const lockedRefund = r.body.id;
    r = await request('POST', `/refunds/${lockedRefund}/approve`, { user: 'staff-admin2', body: {} });
    assert.equal(r.status, 409, 'refund completion blocked on locked day');

    // v8.9.40: billing closed their OWN shift, so billing may reopen
    // it; another person's shift stays admin-only (v8940 test).
    r = await request('POST', '/golive/day-close/reopen', {
      user: 'staff-admin1', body: { date: today, reason: '' }
    });
    assert.equal(r.status, 400, 'reopen needs a reason');
    r = await request('POST', '/golive/day-close/reopen', {
      role: 'billing', body: { date: today, reason: 'Late correction to record' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'reopened');
    r = await request('POST', `/refunds/${lockedRefund}/approve`, { user: 'staff-admin2', body: {} });
    assert.equal(r.status, 200, 'refund completes after reopen');

    // Audit trail covers the lifecycle.
    const audit = await db.prepare('SELECT event FROM audit_log').all();
    const events = new Set(audit.map(a => a.event));
    for (const expected of [
      'refund.requested', 'refund.completed', 'refund.voided', 'refund.rejected',
      'day_close.signed_off', 'day_close.reopened', 'day_close.late_collection', // v8.9.40: admin payment lands in admin's own open shift, no lock override needed
      'golive.prices_imported', 'golive.ranges_imported', 'golive.mode_on',
      'backup.manual_completed', 'backup.restore_test'
    ]) {
      assert.ok(events.has(expected), 'audit event ' + expected);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
