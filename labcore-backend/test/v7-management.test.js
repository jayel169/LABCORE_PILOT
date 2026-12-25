// Management reports v7 (bundle 4). Fictional demo data only.
//
// Scenario (rates Lab 10% / Radiography 15% / Sonography 20%,
// period = last 90 days to today):
//   V1 today  Dr A, Laboratory dept: FBC 100 + X-ray 100 = 200 billed,
//             paid Cash 150 + Mobile Money 50, refund Cash 20 completed
//             -> net 180 (lab 90 / rad 90), balance reopens to 20.
//   V2 -2d    walk-in lab 60, paid Cash 60.
//   V3 -3d    Dr B sono 200, paid Cash 50 -> balance 150 (ageing 0-7).
//   V4 -15d   Dr A lab 80 unpaid -> ageing 8-30.
//   V5 -45d   walk-in lab 40 unpaid -> ageing 31-60.
//   V6 -75d   Dr B rad 120, paid Cash 20 -> balance 100 (ageing 60+).
//   V7 today  Dr B sono 300, paid Mobile Money 300.
// Totals: billed 1000, gross collected 630, refunds 20, net 610.
// Ageing: 170 / 80 / 40 / 100 = 390. Commission due: Dr A 22.50
// (refund claws back: net lab 90 x 10% + net rad 90 x 15%),
// Dr B 73 accrued - 30 payout = 43; liability 65.50.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-mgmt-'));
process.env.DB_PATH = path.join(tempDir, 'mgmt.sqlite');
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
      req.user = { id: 'test-' + role, name: 'Test ' + role, role };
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
app.use('/api/management', require('../routes/management-reports'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server;
let baseUrl;
const today = new Date().toISOString().slice(0, 10);
const daysAgo = n => {
  const d = new Date(today + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};
const hoursAgo = n => new Date(Date.now() - n * 3600000).toISOString();
const FROM = daysAgo(90);

async function request(method, route, { role = 'admin', body } = {}) {
  const token = jwt.sign({ sub: 'test-' + role, role }, 'test-secret');
  const response = await fetch(baseUrl + route, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-test-role': role,
      authorization: 'Bearer ' + token
    },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, raw: text, headers: response.headers };
}
const report = (qs, role) =>
  request('GET', '/management/reports?from=' + FROM + '&to=' + today + (qs || ''), { role });

async function seed() {
  const now = new Date().toISOString();
  for (const [service, rate] of [['lab', 10], ['rad', 15], ['sono', 20]]) {
    await db.prepare('INSERT INTO commission_rates (service, rate, updated_at, updated_by) VALUES (?,?,?,?)')
      .run(service, rate, now, 'Demo');
  }
  for (const [id, name] of [['rd-a', 'Dr. A (Demo)'], ['rd-b', 'Dr. B (Demo)']]) {
    await db.prepare(
      'INSERT INTO referring_doctors (id, name, phone, location, active, created_at, updated_at) VALUES (?,?,?,?,1,?,?)'
    ).run(id, name, '0244000000', 'Demo Clinic', now, now);
  }

  const visits = [
    // visit, patient, daysAgo, dept, doctor, lines [item, category, amount, orderId], paid
    ['V1', 'PAT-1', 0, 'Laboratory', 'rd-a',
      [['Full Blood Count (FBC)', 'Laboratory', 100, 'O1'], ['X-Ray Chest PA', 'Radiology', 100, 'O2']], 200],
    ['V2', 'PAT-2', 2, 'Laboratory', null,
      [['Full Blood Count (FBC)', 'Laboratory', 60, 'O9']], 60],
    ['V3', 'PAT-3', 3, 'Sonography', 'rd-b',
      [['Abdominopelvic Ultrasound', 'Sonography', 200, 'O3']], 50],
    ['V4', 'PAT-4', 15, 'Laboratory', 'rd-a',
      [['Liver Function Test', 'Laboratory', 80, 'O4']], 0],
    ['V5', 'PAT-5', 45, 'Laboratory', null,
      [['Malaria RDT', 'Laboratory', 40, 'O5']], 0],
    ['V6', 'PAT-6', 75, 'Radiography', 'rd-b',
      [['X-Ray Chest PA', 'Radiology', 120, 'O6']], 20],
    ['V7', 'PAT-7', 0, 'Sonography', 'rd-b',
      [['Abdominopelvic Ultrasound', 'Sonography', 300, 'O7']], 300]
  ];
  for (const [visitId, patientId, ago, dept, doctorId, lines, paid] of visits) {
    const day = daysAgo(ago);
    await db.prepare(
      'INSERT INTO patients (id, full_name, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?)'
    ).run(patientId, 'Demo Patient ' + patientId, 'active', day + 'T08:00:00.000Z', now, '{}');
    const enc = {
      visitId, date: day, service: dept, department: dept, status: 'Waiting',
      createdAt: day + 'T08:00:00.000Z',
      referringDoctorId: doctorId || undefined,
      referringDoctorName: doctorId === 'rd-a' ? 'Dr. A (Demo) · 0244000000'
        : doctorId === 'rd-b' ? 'Dr. B (Demo)' : undefined,
      billing: lines.map(([item, category, amount, orderId]) => ({
        item, category, amount, chargeKey: 'order:' + orderId
      })),
      amountPaid: paid,
      paymentStatus: paid >= lines.reduce((s, l) => s + l[2], 0) ? 'paid' : paid > 0 ? 'partial' : 'unpaid'
    };
    await db.prepare(
      'INSERT INTO encounters (visit_id, patient_id, date, service, department, status, created_at, data_json) VALUES (?,?,?,?,?,?,?,?)'
    ).run(visitId, patientId, day, dept, dept, 'Waiting', day + 'T08:00:00.000Z', JSON.stringify(enc));
    for (const [item, category, , orderId] of lines) {
      await db.prepare(
        'INSERT INTO orders (id, encounter_id, patient_id, type, item, status, result_status, ordered_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)'
      ).run(orderId, visitId, patientId, category, item, 'Pending', 'Pending',
        day + 'T09:00:00.000Z', '{}');
    }
  }
  // Productivity / TAT timestamps on lab orders.
  await db.prepare(
    "UPDATE orders SET ordered_at=?, entered_at=?, entered_by='Sci Ama (Demo)', " +
    "validated_at=?, validated_by='Sci Kojo (Demo)', status='Validated', result_status='Validated' WHERE id='O1'"
  ).run(hoursAgo(2), hoursAgo(1), hoursAgo(0));
  await db.prepare(
    "UPDATE orders SET ordered_at=?, entered_at=?, entered_by='Sci Ama (Demo)', " +
    "validated_at=?, validated_by='Sci Kojo (Demo)', status='Validated', result_status='Validated' WHERE id='O9'"
  ).run(hoursAgo(5), hoursAgo(4), hoursAgo(2));

  const payments = [
    ['PAY-1', 'PAT-1', 'V1', 150, 'Cash', 0],
    ['PAY-2', 'PAT-1', 'V1', 50, 'Mobile Money', 0],
    ['PAY-3', 'PAT-2', 'V2', 60, 'Cash', 2],
    ['PAY-4', 'PAT-3', 'V3', 50, 'Cash', 3],
    ['PAY-5', 'PAT-6', 'V6', 20, 'Cash', 70],
    ['PAY-6', 'PAT-7', 'V7', 300, 'Mobile Money', 0]
  ];
  for (const [id, patientId, visitId, amount, method, ago] of payments) {
    await db.prepare(
      'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, received_at, created_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)'
    ).run(id, patientId, visitId, amount, method, 'successful',
      daysAgo(ago) + 'T10:00:00.000Z', daysAgo(ago) + 'T10:00:00.000Z', '{}');
  }

  await db.prepare(
    `INSERT INTO refund_requests (id, patient_id, visit_id, payment_id, kind, amount, method,
       reason, status, requested_by_name, credit_note_number, created_at, completed_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run('RF-1', 'PAT-1', 'V1', 'PAY-1', 'refund', 20, 'Cash', 'Duplicate charge (Demo)',
    'completed', 'Test billing', 'CN-DEMO-1', now, now);
  // A pending refund must NOT be deducted.
  await db.prepare(
    `INSERT INTO refund_requests (id, patient_id, visit_id, kind, amount, method, reason, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run('RF-2', 'PAT-7', 'V7', 'refund', 999, 'Cash', 'Pending demo', 'pending', now);

  await db.prepare(
    `INSERT INTO commission_payouts (id, doctor_id, doctor_name, amount, note, paid_at, paid_by_name, source)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run('CPO-1', 'rd-b', 'Dr. B (Demo)', 30, 'Demo payout', now, 'Test admin', 'server');

  await db.prepare(
    `INSERT INTO day_closes (id, close_date, status, totals_json, commission_liability, signed_by_name, signed_at, created_at)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run('DC-1', today, 'closed', JSON.stringify({ cash: 260 }), 65.5, 'Test admin', now, now);

  // Registrations in the audit log.
  for (const [name, ago] of [['Regina (Demo)', 0], ['Regina (Demo)', 0], ['Kojo (Demo)', 1]]) {
    await db.prepare(
      'INSERT INTO audit_log (audit_id, event, at, by_name, role, entity, entity_id) VALUES (?,?,?,?,?,?,?)'
    ).run('AUD-' + Math.random(), 'patient.registered', daysAgo(ago) + 'T08:30:00.000Z',
      name, 'receptionist', 'patient', 'PAT-X');
  }

  // Imaging studies: both acquired by Efua, one reported.
  await db.prepare(
    `INSERT INTO imaging_studies (id, patient_id, visit_id, modality, study_description, status,
       performed_by_name, performed_at, reported_by_name, reported_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run('S1', 'PAT-1', 'V1', 'XR', 'Chest X-Ray', 'Reported', 'Rad Efua (Demo)', hoursAgo(2),
    'Dr Report (Demo)', hoursAgo(0), hoursAgo(3), now);
  await db.prepare(
    `INSERT INTO imaging_studies (id, patient_id, visit_id, modality, study_description, status,
       performed_by_name, performed_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run('S2', 'PAT-7', 'V7', 'US', 'Abdominopelvic Ultrasound', 'Acquired',
    'Rad Efua (Demo)', hoursAgo(1), hoursAgo(1), now);

  // Stock: no cost price on stock_items; pharmacy batch is costed.
  const stock = [
    ['ST-1', 'Laboratory', 'Reagent (Demo)', daysAgo(-10), 10, 5],
    ['ST-2', 'Laboratory', 'Expired Kit (Demo)', daysAgo(1), 5, 5],
    ['ST-3', 'Radiography', 'Film (Demo)', daysAgo(-90), 20, 5]
  ];
  for (const [id, dept, name, expiry, qty, min] of stock) {
    await db.prepare(
      `INSERT INTO stock_items (id, department, name, name_key, batch_key, expiry_date,
         quantity, unit, min_level, active, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,1,?,?)`
    ).run(id, dept, name, name.toLowerCase(), '', expiry, qty, 'pcs', min, now, now);
  }
  await db.prepare(
    'INSERT INTO pharmacy_drugs (id, name, created_at, created_by, updated_at) VALUES (?,?,?,?,?)'
  ).run('DRUG-1', 'Paracetamol (Demo)', now, 'Demo', now);
  await db.prepare(
    `INSERT INTO pharmacy_batches (id, drug_id, batch_number, expiry_date, quantity, unit_cost, received_at)
     VALUES (?,?,?,?,?,?,?)`
  ).run('PB-1', 'DRUG-1', 'B1', daysAgo(-5), 100, 2, now);
}

test('management reports v7: revenue, ageing, liability, roles, exports', async () => {
  await db.ready;
  await seed();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';

  try {
    // ---- admin full report ----
    let r = await report();
    assert.equal(r.status, 200, r.raw.slice(0, 400));
    const d = r.body;
    assert.equal(d.access, 'admin-full');
    assert.deepEqual(
      [d.revenue.totals.billed, d.revenue.totals.grossCollected,
       d.revenue.totals.refunds, d.revenue.totals.netCollected],
      [1000, 630, 20, 610], 'billed / gross / refunds / net');
    assert.equal(d.revenue.totals.encounters, 7);
    assert.equal(d.revenue.totals.payments, 6);

    const byService = Object.fromEntries(d.revenue.byServiceCategory.map(x => [x.service, x]));
    assert.equal(byService.lab.netCollected, 150);
    assert.equal(byService.rad.netCollected, 110);
    assert.equal(byService.sono.netCollected, 350);
    assert.equal(byService.lab.billed, 280);

    const byDoctor = Object.fromEntries(d.revenue.byDoctor.map(x => [x.doctorId, x]));
    assert.equal(byDoctor['rd-a'].netCollected, 180);
    assert.equal(byDoctor['rd-a'].billed, 280);
    assert.equal(byDoctor['rd-b'].netCollected, 370);
    assert.equal(byDoctor['walk-in'].netCollected, 60);

    const byMethod = Object.fromEntries(d.revenue.byPaymentMethod.map(x => [x.method, x]));
    assert.equal(byMethod.Cash.netCollected, 260);
    assert.equal(byMethod['Mobile Money'].netCollected, 350);

    const byDept = Object.fromEntries(d.revenue.byDepartment.map(x => [x.department, x]));
    assert.equal(byDept.Laboratory.netCollected, 240);
    assert.equal(byDept.Sonography.netCollected, 350);
    assert.equal(byDept.Radiography.netCollected, 20);
    assert.ok(d.revenue.byDay.length >= 5);
    assert.ok(d.revenue.byServiceItem.some(x => x.item.includes('Full Blood Count')));

    // Ageing buckets + drill-down.
    assert.deepEqual(d.ageing.buckets.map(b => b.amount), [170, 80, 40, 100]);
    assert.equal(d.ageing.totalAmount, 390);
    const v6 = d.ageing.rows.find(x => x.visitId === 'V6');
    assert.equal(v6.bucket, '60+');
    assert.equal(v6.ageDays, 75);
    assert.equal(v6.balance, 100);
    assert.equal(d.ageing.rows.find(x => x.visitId === 'V1').balance, 20,
      'completed refund reopens the balance');

    // Refunds summary (pending refund excluded).
    assert.equal(d.refunds.count, 1);
    assert.equal(d.refunds.totalAmount, 20);
    assert.equal(d.refunds.byMethod[0].method, 'Cash');
    assert.match(d.refunds.byReason[0].reason, /Duplicate charge/);

    // Commission liability from the commission util.
    const liab = d.commissionLiability;
    assert.equal(liab.totalDue, 65.5);
    assert.equal(liab.paidInPeriod, 30);
    const liabA = liab.doctors.find(x => x.doctorId === 'rd-a');
    const liabB = liab.doctors.find(x => x.doctorId === 'rd-b');
    assert.equal(liabA.due, 22.5, 'net lab 90x10% + net rad 90x15% after refund clawback');
    assert.equal(liabB.accruedTotal, 73, 'sono 10 + rad 3 + sono 60');
    assert.equal(liabB.due, 43);
    assert.equal(liab.payoutsInPeriod.length, 1);

    // Reconciliation ties to the income report exactly.
    assert.equal(d.reconciliation.ok, true, JSON.stringify(d.reconciliation.checks));
    assert.equal(d.reconciliation.incomeGrandCollected, 610, 'income collected is net of refunds');
    assert.equal(d.reconciliation.incomeGrandBilled, 1000);
    d.reconciliation.checks.forEach(c => assert.equal(c.difference, 0, c.name));
    assert.equal(d.dayCloses.length, 1);
    assert.equal(d.dayCloses[0].commissionLiability, 65.5);

    // Productivity / volume / stock.
    const prod = Object.fromEntries(d.productivity.rows.map(x => [x.staff, x]));
    assert.equal(prod['Regina (Demo)'].registrations, 2);
    assert.equal(prod['Sci Ama (Demo)'].resultsEntered, 2);
    assert.equal(prod['Sci Kojo (Demo)'].validations, 2);
    assert.equal(prod['Rad Efua (Demo)'].imagingAcquired, 2);
    assert.equal(prod['Dr Report (Demo)'].imagingReported, 1);
    const fbc = d.volumeTat.lab.find(x => x.item.includes('Full Blood Count'));
    assert.equal(fbc.count, 2);
    assert.equal(fbc.validated, 2);
    assert.equal(fbc.medianTatHours, 2.5);
    const cxr = d.volumeTat.imaging.find(x => x.item === 'Chest X-Ray');
    assert.equal(cxr.reported, 1);
    assert.ok(Math.abs(cxr.medianTatHours - 3) < 0.2, 'imaging median TAT ~3h');
    const stockByDept = Object.fromEntries(d.stock.byDepartment.map(x => [x.department, x]));
    assert.equal(stockByDept.Laboratory.value, null, 'no cost price -> quantity only');
    assert.equal(stockByDept.Laboratory.expiredBatches, 1);
    assert.equal(stockByDept.Laboratory.expiringSoonBatches, 1);
    assert.equal(stockByDept.Pharmacy.value, 200);
    assert.equal(stockByDept.Pharmacy.expiringSoonValue, 200);
    assert.equal(d.stock.totalValue, 200);

    // ---- filters ----
    r = await report('&doctorId=rd-a');
    assert.equal(r.body.revenue.totals.billed, 280);
    assert.equal(r.body.revenue.totals.netCollected, 180);
    assert.equal(r.body.commissionLiability.doctors.length, 1);
    r = await report('&method=Cash');
    assert.equal(r.body.revenue.totals.grossCollected, 280);
    assert.equal(r.body.revenue.totals.netCollected, 260);
    assert.equal(r.body.revenue.totals.billed, 1000, 'billed ignores method filter');
    assert.equal(r.body.reconciliation.ok, true);
    r = await report('&service=lab');
    assert.equal(r.body.revenue.totals.billed, 280);
    assert.equal(r.body.revenue.totals.netCollected, 150);
    r = await report('&department=Sonography');
    assert.equal(r.body.revenue.totals.netCollected, 350);
    r = await request('GET', '/management/reports?preset=today');
    assert.equal(r.body.revenue.totals.billed, 500);
    assert.equal(r.body.revenue.totals.netCollected, 480);
    r = await request('GET', '/management/filters');
    assert.equal(r.status, 200);
    assert.ok(r.body.doctors.some(x => x.id === 'rd-a'));
    assert.ok(r.body.departments.includes('Laboratory'));
    assert.ok(r.body.methods.includes('Cash'));

    // Invalid input.
    r = await request('GET', '/management/reports?from=' + today + '&to=' + FROM);
    assert.equal(r.status, 400);
    r = await report('&service=bogus');
    assert.equal(r.status, 400);

    // ---- billing: revenue/ageing/refunds, NO commission ----
    r = await report('', 'billing');
    assert.equal(r.status, 200, r.raw.slice(0, 300));
    assert.equal(r.body.access, 'billing-limited');
    assert.equal(r.body.revenue.totals.netCollected, 610);
    assert.equal(r.body.ageing.totalAmount, 390);
    assert.equal(r.body.refunds.totalAmount, 20);
    assert.ok(!('commissionLiability' in r.body));
    assert.ok(!('productivity' in r.body) && !('stock' in r.body));
    assert.ok(!r.raw.toLowerCase().includes('commission'),
      'no commission data anywhere in the billing payload');
    assert.ok(!('commissionLiability' in (r.body.dayCloses[0] || {})));

    // ---- other roles: 403 everywhere ----
    // v8.5 receptionist = billing desk, no longer denied
    for (const role of ['scientist', 'doctor', 'radiographer', 'nurse']) {
      r = await report('', role);
      assert.equal(r.status, 403, role + ' reports');
      r = await request('GET', '/management/filters', { role });
      assert.equal(r.status, 403, role + ' filters');
      r = await request('POST', '/management/export',
        { role, body: { from: FROM, to: today, format: 'csv' } });
      assert.equal(r.status, 403, role + ' export');
    }

    // ---- exports (server-generated, audit-logged) ----
    r = await request('POST', '/management/export',
      { body: { from: FROM, to: today, format: 'csv' } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/csv/);
    assert.match(r.raw, /Management report/);
    assert.match(r.raw, /610\.00/);
    assert.match(r.raw, /Commission liability/);
    assert.match(r.raw, /Dr\. B \(Demo\)/);

    r = await request('POST', '/management/export',
      { role: 'billing', body: { from: FROM, to: today, format: 'csv' } });
    assert.equal(r.status, 200);
    assert.match(r.raw, /Net collected/);
    assert.ok(!r.raw.toLowerCase().includes('commission'),
      'billing export carries no commission section');

    for (const [format, typeRe, marker] of [
      ['xls', /ms-excel/, /<table/],
      ['doc', /msword/, /<table/],
      ['pdf', /text\/html/, /window\.print/]
    ]) {
      r = await request('POST', '/management/export',
        { body: { from: FROM, to: today, format } });
      assert.equal(r.status, 200, format);
      assert.match(r.headers.get('content-type'), typeRe, format);
      assert.match(r.raw, marker, format);
      assert.match(r.raw, /610\.00/, format + ' carries the same figures');
    }
    r = await request('POST', '/management/export',
      { body: { from: FROM, to: today, format: 'bogus' } });
    assert.equal(r.status, 400);

    const audit = await db.prepare(
      "SELECT event FROM audit_log WHERE event = 'management.exported'").all();
    assert.equal(audit.length, 5, 'every successful export audit-logged');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
  }
});
