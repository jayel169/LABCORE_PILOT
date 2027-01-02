// Money v6 regression: imaging double-billing dedupe, server-side
// doctor commission (collected-only, proportional partial allocation),
// and money access control. Fictional demo data only.
//
// Scenario (rates Lab 10% / Radiography 15% / Sonography 20%):
//   Ama via Dr Kyei: lab 210 + X-ray 100 + ultrasound 200, fully paid
//     -> commission due 21 + 15 + 40 = 76.
//   Kwame via Dr Owusu: mixed bill 360, half paid
//     -> accrued 3 + 7.50 + 20 = 30.50 (proportional).
//   Walk-in lab 60 paid -> income once, no commission.
//   Unpaid referred visit -> accrues nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-money-'));
process.env.DB_PATH = path.join(tempDir, 'money.sqlite');
delete process.env.DATABASE_URL;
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
    },
    requireStepUp(req, _res, next) { next(); }
  }
};
const moneyPolicy = require('../middleware/money-policy');

const app = express();
app.use(express.json());
app.use('/api', moneyPolicy.moneyPolicy);
app.use('/api/patients', require('../routes/patients'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api/analytics', require('../routes/analytics'));
app.use('/api/deletion-requests', require('../routes/deletion-requests'));
app.use('/api', require('../routes/commission'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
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

async function setPrice(category, key, price) {
  await db.prepare(
    'INSERT INTO prices (category, key, data_json) VALUES (?,?,?) ' +
    'ON CONFLICT(category,key) DO UPDATE SET data_json = excluded.data_json'
  ).run(category, key, JSON.stringify({ price }));
}

function encounter(visitId, service, orders, extra = {}) {
  return Object.assign({
    visitId, date: today, service, department: service,
    priority: 'Routine', status: 'Waiting', locationType: 'OPD',
    createdAt: new Date().toISOString(), orders, billing: []
  }, extra);
}
async function savePatient(id, fullName, encounters, role = 'receptionist') {
  const r = await request('POST', '/patients', {
    role, body: { id, fullName, dob: '1990-01-01', sex: 'Female', mobile: '0244000000', encounters }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r;
}
async function getPatient(id, role = 'admin') {
  const r = await request('GET', '/patients/' + id, { role });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
function billingTotal(patient, visitId) {
  const enc = patient.encounters.find(e => e.visitId === visitId);
  assert.ok(enc, 'encounter ' + visitId);
  return (enc.billing || []).filter(l => !l.voided)
    .reduce((s, l) => s + (Number(l.amount) || 0), 0);
}
async function pay(patientId, visitId, amount) {
  const r = await request('POST', '/billing/payments', {
    role: 'billing', body: { patientId, visitId, amount, method: 'Cash' }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r;
}
async function commissionSummary() {
  const r = await request('GET', `/commission/summary?from=${today}&to=${today}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

test('money v6: dedupe, commission, access', async () => {
  await db.ready;
  await setPrice('labTests', 'Full Blood Count (FBC)', 60);
  await setPrice('labTests', 'Liver Function Test', 120);
  await setPrice('labTests', 'Malaria RDT', 30);
  await setPrice('imaging', 'X-Ray Chest PA', 100);
  await setPrice('imaging', 'Abdominopelvic Ultrasound', 200);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';

  try {
    // First-admin-load localStorage import: rates + doctors land once.
    let r = await request('POST', '/commission/import-local', {
      body: {
        rates: { lab: 10, rad: 15, sono: 20 },
        doctors: [
          { id: 'rd-kyei', name: 'Dr. Kyei (Demo)', phone: '0244111111', location: 'Demo Clinic' },
          { id: 'rd-owusu', name: 'Dr. Owusu (Demo)', phone: '0244222222', location: '' }
        ],
        payouts: []
      }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ratesApplied, true);
    assert.equal(r.body.doctorsCreated, 2);
    // Second import must not overwrite rates or duplicate doctors.
    r = await request('POST', '/commission/import-local', {
      body: {
        rates: { lab: 99, rad: 99, sono: 99 },
        doctors: [{ id: 'rd-kyei', name: 'Dr. Kyei (Demo)', phone: '0244111111' }],
        payouts: []
      }
    });
    assert.equal(r.body.ratesApplied, false);
    assert.equal(r.body.doctorsCreated, 0);
    assert.deepEqual(r.body.rates, { lab: 10, rad: 15, sono: 20 });

    // Explicit rate save (audit-logged) at the same values.
    r = await request('PUT', '/commission/rates', { body: { lab: 10, rad: 15, sono: 20 } });
    assert.equal(r.status, 200);

    // Ama: lab 210 + X-ray 100 + ultrasound 200 via Dr Kyei.
    const kyei = { referringDoctorId: 'rd-kyei', referringDoctorName: 'Dr. Kyei (Demo) · 0244111111' };
    await savePatient('PAT-AMA', 'Ama Serwaa (Demo)', [
      encounter('VIS-AMA-LAB', 'Laboratory', [
        { id: 'ORD-A1', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' },
        { id: 'ORD-A2', type: 'Laboratory', item: 'Liver Function Test', status: 'Pending' },
        { id: 'ORD-A3', type: 'Laboratory', item: 'Malaria RDT', status: 'Pending' }
      ], kyei),
      encounter('VIS-AMA-XR', 'Radiographer', [
        { id: 'ORD-A4', type: 'Radiology', item: 'X-Ray Chest PA', status: 'Pending' }
      ], Object.assign({ imagingExam: 'X-Ray Chest PA', imagingModality: 'XR' }, kyei)),
      encounter('VIS-AMA-US', 'Sonographer', [
        { id: 'ORD-A5', type: 'Sonography', item: 'Abdominopelvic Ultrasound', status: 'Pending' }
      ], Object.assign({ imagingExam: 'Abdominopelvic Ultrasound', imagingModality: 'US' }, kyei))
    ]);
    let ama = await getPatient('PAT-AMA');
    assert.equal(billingTotal(ama, 'VIS-AMA-LAB'), 210);
    assert.equal(billingTotal(ama, 'VIS-AMA-XR'), 100, 'X-ray charged once, not 200');
    assert.equal(billingTotal(ama, 'VIS-AMA-US'), 200, 'ultrasound charged once, not 400');

    // Re-save (stale browser copy round-trip) must not re-add charges.
    await savePatient('PAT-AMA', 'Ama Serwaa (Demo)', ama.encounters);
    ama = await getPatient('PAT-AMA');
    assert.equal(billingTotal(ama, 'VIS-AMA-XR'), 100);
    assert.equal(billingTotal(ama, 'VIS-AMA-US'), 200);

    // Consultation flow: imaging order added to a consultation visit.
    await savePatient('PAT-CONS', 'Consult Demo', [
      encounter('VIS-CONS', 'Consultation', [
        { id: 'ORD-C1', type: 'Radiology', item: 'X-Ray Chest PA', status: 'Pending' }
      ], { imagingExam: 'X-Ray Chest PA' })
    ], 'doctor');
    const cons = await getPatient('PAT-CONS');
    assert.equal(billingTotal(cons, 'VIS-CONS'), 100, 'v8.9.52: no hardcoded consultation price (needs-pricing 0) + X-ray 100 once');

    // Legacy encounter-only imaging (no order) still charges once.
    await savePatient('PAT-LEG', 'Legacy Demo', [
      encounter('VIS-LEG', 'Radiographer', [], { imagingExam: 'X-Ray Chest PA', imagingModality: 'XR' })
    ]);
    assert.equal(billingTotal(await getPatient('PAT-LEG'), 'VIS-LEG'), 100);

    // Walk-in paid lab 60; unpaid referred lab 60 (accrues nothing).
    await savePatient('PAT-WALK', 'Walk In Demo', [
      encounter('VIS-WALK', 'Laboratory', [
        { id: 'ORD-W1', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' }
      ])
    ]);
    await savePatient('PAT-UNPAID', 'Unpaid Demo', [
      encounter('VIS-UNPAID', 'Laboratory', [
        { id: 'ORD-U1', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' }
      ], kyei)
    ]);

    await pay('PAT-AMA', 'VIS-AMA-LAB', 210);
    await pay('PAT-AMA', 'VIS-AMA-XR', 100);
    await pay('PAT-AMA', 'VIS-AMA-US', 200);
    await pay('PAT-WALK', 'VIS-WALK', 60);

    let summary = await commissionSummary();
    const kyeiRow = summary.doctors.find(d => d.id === 'rd-kyei');
    assert.ok(kyeiRow, 'Kyei in commission table');
    assert.equal(kyeiRow.collected, 510);
    assert.equal(kyeiRow.accruedInPeriod, 76, '21 + 15 + 40');
    assert.equal(kyeiRow.due, 76);
    assert.equal(kyeiRow.effectiveRate, 14.9);
    assert.equal(summary.walkIn.collected, 60);
    assert.equal(summary.totals.lab.collected, 270, 'walk-in counted once');
    assert.equal(summary.totals.rad.collected, 100);
    assert.equal(summary.totals.sono.collected, 200);
    assert.equal(summary.grandCollected, 570);

    // Kwame via Dr Owusu: mixed bill 360, half paid -> proportional.
    await savePatient('PAT-KWAME', 'Kwame Mensah (Demo)', [
      encounter('VIS-KWAME', 'Mixed', [
        { id: 'ORD-K1', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' },
        { id: 'ORD-K2', type: 'Radiology', item: 'X-Ray Chest PA', status: 'Pending' },
        { id: 'ORD-K3', type: 'Sonography', item: 'Abdominopelvic Ultrasound', status: 'Pending' }
      ], {
        imagingExam: 'X-Ray Chest PA',
        referringDoctorId: 'rd-owusu', referringDoctorName: 'Dr. Owusu (Demo)'
      })
    ]);
    assert.equal(billingTotal(await getPatient('PAT-KWAME'), 'VIS-KWAME'), 360);
    await pay('PAT-KWAME', 'VIS-KWAME', 180);
    summary = await commissionSummary();
    const owusuRow = summary.doctors.find(d => d.id === 'rd-owusu');
    assert.equal(owusuRow.accruedInPeriod, 30.5, 'half of 6 + 15 + 40');
    assert.equal(owusuRow.due, 30.5);

    // Mark paid clears due; duplicate submit + overpayment refused.
    r = await request('POST', '/commission/payouts', {
      body: { doctorId: 'rd-kyei', amount: 76, note: 'Demo payout', clientRequestId: 'test-pay-1' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.due, 0);
    r = await request('POST', '/commission/payouts', {
      body: { doctorId: 'rd-kyei', amount: 76, note: 'Demo payout', clientRequestId: 'test-pay-1' }
    });
    assert.equal(r.body.duplicate, true, 'same clientRequestId does not pay twice');
    r = await request('POST', '/commission/payouts', {
      body: { doctorId: 'rd-kyei', amount: 76, note: 'again', clientRequestId: 'test-pay-2' }
    });
    assert.equal(r.status, 409, 'second full payout is overpayment');
    r = await request('POST', '/commission/payouts', {
      body: { doctorId: 'rd-owusu', amount: 100, clientRequestId: 'test-pay-3' }
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'overpayment');
    summary = await commissionSummary();
    assert.equal(summary.doctors.find(d => d.id === 'rd-kyei').due, 0);
    assert.equal(summary.doctors.find(d => d.id === 'rd-kyei').paid, 76);

    // Imported payout dedupes by content hash.
    const importPayout = {
      rates: {}, doctors: [],
      payouts: [{ id: 'rd-owusu', doctor: 'Dr. Owusu (Demo)', amount: 10.5, note: 'old', at: today + 'T08:00:00.000Z' }]
    };
    r = await request('POST', '/commission/import-local', { body: importPayout });
    assert.equal(r.body.payoutsImported, 1);
    r = await request('POST', '/commission/import-local', { body: importPayout });
    assert.equal(r.body.payoutsImported, 0, 're-import does not duplicate payout');
    summary = await commissionSummary();
    assert.equal(summary.doctors.find(d => d.id === 'rd-owusu').due, 20);

    // Export is audit-logged; audit trail has rate/payout/export events.
    r = await request('POST', '/commission/export', { body: { from: today, to: today } });
    assert.equal(r.status, 200);
    assert.match(r.raw, /Dr\. Kyei/);
    const audit = await db.prepare(
      "SELECT event FROM audit_log WHERE event LIKE 'commission.%'"
    ).all();
    const events = audit.map(a => a.event);
    assert.ok(events.includes('commission.rates_changed'), events.join(','));
    assert.ok(events.includes('commission.payout_recorded'));
    assert.ok(events.includes('commission.exported'));
    assert.ok(events.includes('commission.local_imported'));

    // Pre-v6 duplicate charge repair on re-save (paid history kept).
    await savePatient('PAT-DUP', 'Duplicate Demo', [
      encounter('VIS-DUP', 'Radiographer', [
        { id: 'ORD-D1', type: 'Radiology', item: 'X-Ray Chest PA', status: 'Pending' }
      ], { imagingExam: 'X-Ray Chest PA' })
    ]);
    const dupRow = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get('PAT-DUP');
    const dupPatient = JSON.parse(dupRow.data_json);
    dupPatient.encounters[0].billing.push(
      { item: 'X-Ray Chest PA', chargeKey: 'imaging-encounter:VIS-DUP', amount: 100, unitPrice: 100 });
    dupPatient.encounters[0].amountPaid = 200;
    dupPatient.encounters[0].paymentStatus = 'paid';
    dupPatient.encounters[0].payments = [{ amount: 200, method: 'Cash', at: new Date().toISOString() }];
    await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?')
      .run(JSON.stringify(dupPatient), 'PAT-DUP');
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
      .run(JSON.stringify(dupPatient.encounters[0]), 'VIS-DUP');
    await savePatient('PAT-DUP', 'Duplicate Demo', dupPatient.encounters);
    const repaired = await getPatient('PAT-DUP');
    assert.equal(billingTotal(repaired, 'VIS-DUP'), 100, 'duplicate removed on save');
    const repairedEnc = repaired.encounters.find(e => e.visitId === 'VIS-DUP');
    assert.equal(repairedEnc.overpayment, 100, 'overpayment flagged, not hidden');
    assert.equal(repairedEnc.payments.length, 1, 'paid history untouched');
    assert.ok((repairedEnc.billingAdjustments || []).length >= 1);
    const repairAudit = await db.prepare(
      "SELECT event FROM audit_log WHERE event = 'billing.duplicate_charge_repaired'"
    ).all();
    assert.ok(repairAudit.length >= 1);

    // Approved deletion removes the visit from income (finding 6).
    await savePatient('PAT-DEL', 'Delete Demo', [
      encounter('VIS-DEL', 'Laboratory', [
        { id: 'ORD-DEL1', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' }
      ], kyei)
    ]);
    const before = await commissionSummary();
    r = await request('POST', '/deletion-requests', {
      role: 'receptionist', user: 'rec-1',
      body: {
        entityType: 'encounter', entityId: 'VIS-DEL', visitId: 'VIS-DEL',
        patientId: 'PAT-DEL', requestType: 'Delete encounter',
        reason: 'Duplicate registration entered in error', department: 'Consultation'
      }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const reqRow = await db.prepare('SELECT department FROM deletion_requests WHERE id = ?').get(r.body.id);
    assert.equal(reqRow.department, 'Laboratory', 'department derived from encounter');
    r = await request('POST', `/deletion-requests/${r.body.id}/approve`, {
      user: 'admin-2', body: { note: 'Approved' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const delPatient = await getPatient('PAT-DEL');
    const delEnc = delPatient.encounters.find(e => e.visitId === 'VIS-DEL');
    assert.equal(delEnc.deleted, true);
    assert.equal(delEnc.status, 'Deleted');
    const after = await commissionSummary();
    assert.equal(after.totals.lab.billed, before.totals.lab.billed - 60,
      'deleted visit no longer counted in income');

    // ---- Access control ----
    // Billing: income yes, commission no.
    r = await request('GET', `/income/summary?from=${today}&to=${today}`, { role: 'billing' });
    assert.equal(r.status, 200);
    assert.ok(!r.body.commission, 'no commission data for billing');
    assert.ok(!('doctors' in r.body) && !('rates' in r.body));
    assert.ok(!r.raw.includes('commissionDue') && !r.raw.includes('accrued'));
    for (const [method, route, body] of [
      ['GET', '/commission/summary', null],
      ['PUT', '/commission/rates', { lab: 1, rad: 1, sono: 1 }],
      ['POST', '/commission/payouts', { doctorId: 'rd-kyei', amount: 1 }],
      ['POST', '/commission/export', { from: today, to: today }],
      ['GET', '/commission/payouts', null]
    ]) {
      r = await request(method, route, { role: 'billing', body });
      assert.equal(r.status, 403, `billing ${method} ${route}`);
    }
    // Logistics: billing gets revenue, commission null; admin gets it.
    r = await request('GET', `/analytics/logistics?from=${today}&to=${today}`, { role: 'billing' });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    assert.ok(!r.body.commission, 'logistics commission hidden from billing');
    assert.ok(r.body.totals.labCollected > 0, 'lab collected allocated in logistics');
    r = await request('GET', `/analytics/logistics?from=${today}&to=${today}`);
    assert.equal(r.status, 200);
    assert.ok(r.body.commission && Array.isArray(r.body.commission.doctors));
    assert.equal(
      r.body.commission.doctors.find(d => d.id === 'rd-kyei').accruedInPeriod, 76,
      'logistics commission matches income report');

    // Clinical roles: no amounts, status only.
    for (const role of ['scientist', 'radiographer', 'radiologist', 'sonographer']) {
      r = await request('GET', '/patients/PAT-AMA', { role });
      assert.equal(r.status, 200, role);
      assert.ok(!r.raw.includes('"billing"'), role + ' sees no billing lines');
      assert.ok(!r.raw.includes('amountPaid'), role + ' sees no amountPaid');
      assert.ok(r.raw.includes('paymentStatus'), role + ' still sees payment status');
      for (const route of ['/income/summary', '/commission/summary', '/receipts',
        '/billing/payments?status=successful']) {
        const blocked = await request('GET', route, { role });
        assert.equal(blocked.status, 403, `${role} ${route}`);
      }
      // v8.9.18: own-department Logistics is available to every
      // department, scoped server-side with money stripped.
      const scoped = await request('GET',
        '/analytics/logistics?from=2026-01-01&to=2026-12-31', { role });
      assert.equal(scoped.status, 200, role + ' own-department logistics');
      assert.ok(scoped.body.scope && Array.isArray(scoped.body.scope.departments),
        role + ' logistics carries department scope');
      assert.ok(!scoped.raw.includes('totalBilled'),
        role + ' logistics has no billed money');
      r = await request('GET', '/billing/visits/VIS-AMA-LAB/payment-status', { role });
      assert.equal(r.status, 200, role + ' payment-status');
      assert.equal(r.body.ok, true);
      assert.ok(!('balance' in r.body) && !('billed' in r.body) && !('paid' in r.body),
        role + ' payment-status is status-only');
    }

    // v8.5 receptionist is the billing desk: income/analytics yes, commission no.
    r = await request('GET', '/patients/PAT-AMA', { role: 'receptionist' });
    assert.ok(r.raw.includes('"billing"'));
    r = await request('GET', '/receipts', { role: 'receptionist' });
    assert.equal(r.status, 200);
    for (const route of ['/income/summary', '/analytics/logistics?from=2026-01-01&to=2026-12-31']) {
      const ok = await request('GET', route, { role: 'receptionist' });
      assert.equal(ok.status, 200, 'receptionist billing-desk ' + route);
    }
    r = await request('GET', '/commission/summary', { role: 'receptionist' });
    assert.equal(r.status, 403, 'receptionist commission stays admin-only');

    // Receptionist money-hidden: stripped + blocked, status only.
    await db.prepare(
      "INSERT INTO settings (key, value) VALUES ('facility', ?) " +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(JSON.stringify({ receptionSeesMoney: false }));
    moneyPolicy.resetCache();
    r = await request('GET', '/patients/PAT-AMA', { role: 'receptionist' });
    assert.ok(!r.raw.includes('"billing"') && !r.raw.includes('amountPaid'));
    assert.ok(r.raw.includes('paymentStatus'));
    for (const route of ['/receipts', '/billing/payments', '/income/summary']) {
      const blocked = await request('GET', route, { role: 'receptionist' });
      assert.equal(blocked.status, 403, 'money-hidden receptionist ' + route);
    }
    // v8.2: prices are quotable by ALL staff, even money-hidden receptionist.
    r = await request('GET', '/prices', { role: 'receptionist' });
    assert.equal(r.status, 200, 'prices viewable by all staff');
    r = await request('GET', '/billing/visits/VIS-AMA-LAB/payment-status', { role: 'receptionist' });
    assert.equal(r.status, 200);
    assert.ok(!('balance' in r.body));
    await db.prepare('DELETE FROM settings WHERE key = ?').run('facility');
    moneyPolicy.resetCache();
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
  }
});
