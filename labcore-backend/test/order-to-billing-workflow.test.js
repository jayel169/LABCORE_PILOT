// End-to-end order-to-billing workflow regression (demo data only).
//
// Exercises the full journey on a fresh, catalogue-seeded database with
// payment enforcement ON:
//   register patient + lab/imaging orders -> charges from seeded prices ->
//   unpaid work blocked -> partial payment still blocked -> full payment +
//   receipt -> specimen registration -> result entry -> submit ->
//   QC hold -> QC pass -> four-eyes validation -> imaging study + upload +
//   report release -> delivery link + PIN verify -> bill settled.
//
// Auth is stubbed with x-test-role / x-test-user headers (same pattern as
// workflow-regression.test.js); real login/session behaviour is covered by
// the live smoke runs. Money-policy (receptionist) needs real JWTs and is
// verified against the running server, not here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-e2e-'));
process.env.DB_PATH = path.join(tempDir, 'e2e.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
delete process.env.DATABASE_URL;
delete process.env.DISABLE_DEFAULT_CATALOGUE_SEED;

const db = require('../db');
const { seedDefaultCatalogue } = require('../utils/seed-catalogue');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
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

const app = express();
app.use(express.json());
app.use('/api/patients', require('../routes/patients'));
app.use('/api/encounters', require('../routes/encounters'));
app.use('/api/specimens', require('../routes/specimens'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api/qc', require('../routes/qc'));
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/deliveries', require('../routes/deliveries'));
app.use('/api/config', require('../routes/config'));
app.use('/api/settings', require('../routes/settings'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server;
let baseUrl;

async function request(method, route, { role = 'admin', user, body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-test-role': role,
      'x-test-user': user || 'test-' + role
    },
    body: body == null ? undefined : JSON.stringify(body)
  });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) { /* non-JSON */ }
  return { status: response.status, body: parsed };
}

test('order-to-billing workflow: register, pay, specimen, result, QC, validate, image, deliver', async () => {
  await db.ready;
  const seeded = await seedDefaultCatalogue();
  assert.ok(seeded.seeded.length >= 5, 'starter catalogue seeded: ' + seeded.seeded.join(','));
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(JSON.stringify({
    facilityName: 'Demo Diagnostic Centre', currency: 'GHS',
    payEnforce: true, payRequireBeforeSpecimens: true,
    payRequireBeforeResults: true, payRequireBeforeImaging: true,
    fourEyes: true
  }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';

  try {
    // Seeded catalogue is visible through the API.
    let r = await request('GET', '/config/panels', { role: 'receptionist' });
    assert.equal(r.status, 200);
    assert.ok(r.body.some(p => p.code === 'FBC'), 'FBC panel seeded');
    r = await request('GET', '/imaging/procedures', { role: 'radiographer' });
    assert.equal(r.status, 200);
    assert.ok(JSON.stringify(r.body).includes('X-Ray Chest PA'), 'imaging exams seeded');

    // 1) Register demo patient with lab + imaging orders.
    const patientId = 'PAT-DEMO-1';
    const visitId = 'VIS-DEMO-1';
    const today = new Date().toISOString().slice(0, 10);
    r = await request('POST', '/patients', {
      role: 'receptionist',
      body: {
        id: patientId,
        fullName: 'Demo Patient One',
        dob: '1990-05-04',
        sex: 'Female',
        mobile: '0244000000',
        paymentType: 'Self-Pay',
        encounters: [{
          visitId,
          date: today,
          service: 'Laboratory',
          department: 'Laboratory',
          priority: 'Routine',
          status: 'Waiting',
          locationType: 'Outpatient',
          billing: [],
          orders: [
            { id: 'ORD-DEMO-FBC', type: 'Laboratory', item: 'Full Blood Count (FBC)', priority: 'Routine', status: 'Pending' },
            { id: 'ORD-DEMO-MAL', type: 'Laboratory', item: 'Malaria Panel', priority: 'Routine', status: 'Pending' },
            { id: 'ORD-DEMO-XR', type: 'Radiology', item: 'X-Ray Chest PA', priority: 'Routine', status: 'Pending' }
          ]
        }]
      }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

    // Charges come from seeded placeholder prices: 60 + 40 + 100 = 200.
    r = await request('GET', '/patients/' + patientId, { role: 'billing' });
    assert.equal(r.status, 200);
    const encounter = r.body.encounters.find(e => e.visitId === visitId);
    assert.ok(encounter, 'encounter saved');
    const total = (encounter.billing || []).reduce((s, l) => s + (Number(l.amount) || 0), 0);
    assert.equal(total, 200, 'billing lines: ' + JSON.stringify(encounter.billing));
    assert.ok(encounter.billing.every(l => !l.needsPricing), 'no missing prices');

    // 2) Unpaid: specimen registration and imaging start are blocked.
    const specimenBody = {
      orders: [
        { id: 'ORD-DEMO-FBC', specimenId: 'SP-DEMO-1', specimenReceivedDate: today, specimenReceivedTime: '09:30', container: 'EDTA Tube', specimenType: 'Whole Blood' },
        { id: 'ORD-DEMO-MAL', specimenId: 'SP-DEMO-1', specimenReceivedDate: today, specimenReceivedTime: '09:30', container: 'EDTA Tube', specimenType: 'Whole Blood' }
      ]
    };
    r = await request('PUT', '/encounters/' + visitId + '/specimens', { role: 'scientist', body: specimenBody });
    assert.equal(r.status, 402, 'unpaid specimen blocked: ' + JSON.stringify(r.body));
    r = await request('POST', '/billing/visits/payment-status', {
      role: 'receptionist', body: { visitIds: [visitId] }
    });
    assert.equal(r.status, 200);
    assert.equal(r.body[visitId].ok, false);
    assert.equal(r.body[visitId].balance, 200);

    // 3) Partial payment still blocks; full payment settles with a receipt.
    r = await request('POST', '/billing/payments', {
      role: 'billing',
      body: { patientId, visitId, amount: 100, method: 'Cash', reference: 'DEMO-PAY-1' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.balance, 100);
    assert.ok(r.body.receipt && r.body.receipt.receiptNumber, 'receipt issued for part payment');
    r = await request('PUT', '/encounters/' + visitId + '/specimens', { role: 'scientist', body: specimenBody });
    assert.equal(r.status, 402, 'partial payment still blocked');

    r = await request('POST', '/billing/payments', {
      role: 'billing',
      body: { patientId, visitId, amount: 100, method: 'Card terminal', reference: 'DEMO-PAY-2' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.balance, 0);
    assert.equal(r.body.receipt.balanceRemaining, 0);
    r = await request('POST', '/billing/visits/payment-status', {
      role: 'receptionist', body: { visitIds: [visitId] }
    });
    assert.equal(r.body[visitId].ok, true, 'paid visit may start work');

    // 4) Specimen registration now succeeds.
    r = await request('PUT', '/encounters/' + visitId + '/specimens', { role: 'scientist', body: specimenBody });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

    // 5) Result entry (scientist A), submit for validation.
    const fbcResults = {
      Hemoglobin: { value: '13.2' }, RBC: { value: '4.6' }, 'Hematocrit / PCV': { value: '40.1' },
      MCV: { value: '87' }, MCH: { value: '28.7' }, MCHC: { value: '32.9' },
      'RDW-CV': { value: '13.1' }, WBC: { value: '6.4' }, Neutrophils: { value: '55' },
      Lymphocytes: { value: '34' }, Monocytes: { value: '6' }, Eosinophils: { value: '3' },
      Basophils: { value: '1' }, Platelets: { value: '260' }
    };
    r = await request('PUT', '/encounters/' + visitId + '/orders/ORD-DEMO-FBC', {
      role: 'scientist', user: 'scientist-a',
      body: { id: 'ORD-DEMO-FBC', resultStatus: 'Preliminary', status: 'Preliminary', instrument: 'Demo Analyser', results: fbcResults }
    });
    assert.equal(r.status, 200, 'result entry: ' + JSON.stringify(r.body).slice(0, 300));
    r = await request('PUT', '/encounters/' + visitId + '/orders/ORD-DEMO-FBC', {
      role: 'scientist', user: 'scientist-a',
      body: { id: 'ORD-DEMO-FBC', resultStatus: 'Awaiting Validation', status: 'Awaiting Validation', instrument: 'Demo Analyser', results: fbcResults }
    });
    assert.equal(r.status, 200, 'submit: ' + JSON.stringify(r.body).slice(0, 300));

    // Malaria result too, so the report has both panels.
    const malResults = { 'Malaria RDT': { value: 'Negative' } };
    r = await request('PUT', '/encounters/' + visitId + '/orders/ORD-DEMO-MAL', {
      role: 'scientist', user: 'scientist-a',
      body: { id: 'ORD-DEMO-MAL', resultStatus: 'Preliminary', status: 'Preliminary', results: malResults }
    });
    assert.equal(r.status, 200, 'malaria entry: ' + JSON.stringify(r.body).slice(0, 300));
    r = await request('PUT', '/encounters/' + visitId + '/orders/ORD-DEMO-MAL', {
      role: 'scientist', user: 'scientist-a',
      body: { id: 'ORD-DEMO-MAL', resultStatus: 'Awaiting Validation', status: 'Awaiting Validation', results: malResults }
    });
    assert.equal(r.status, 200, 'malaria submit: ' + JSON.stringify(r.body).slice(0, 300));

    // 6) QC gate: configure a control, validation holds until QC passes today.
    r = await request('POST', '/qc/controls', {
      role: 'scientist', user: 'scientist-a',
      body: {
        panel: 'Full Blood Count (FBC)', test: 'Hemoglobin', instrument: 'Demo Analyser',
        lot: 'DEMO-LOT-1', level: 'Normal', target: 13.0, lowerLimit: 12.0, upperLimit: 14.0, sd: 0.3
      }
    });
    assert.equal(r.status, 201, 'qc control: ' + JSON.stringify(r.body).slice(0, 300));
    const controlId = r.body.id;

    r = await request('PUT', '/encounters/' + visitId + '/orders/ORD-DEMO-FBC', {
      role: 'scientist', user: 'scientist-b',
      body: { id: 'ORD-DEMO-FBC', resultStatus: 'Validated', status: 'Validated' }
    });
    assert.equal(r.status, 409, 'QC hold blocks validation');
    assert.equal(r.body.error, 'qc_hold');

    r = await request('POST', '/qc/runs', {
      role: 'scientist', user: 'scientist-a',
      body: { controlId, value: 13.1, note: 'Demo morning QC' }
    });
    assert.equal(r.status, 201, 'qc run: ' + JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.status, 'Pass');

    // Four-eyes: the scientist who entered cannot validate their own result.
    r = await request('PUT', '/encounters/' + visitId + '/orders/ORD-DEMO-FBC', {
      role: 'scientist', user: 'scientist-a',
      body: { id: 'ORD-DEMO-FBC', resultStatus: 'Validated', status: 'Validated' }
    });
    assert.equal(r.status, 403, 'four-eyes blocks self-validation');
    assert.equal(r.body.error, 'four_eyes_required');

    r = await request('PUT', '/encounters/' + visitId + '/orders/ORD-DEMO-FBC', {
      role: 'scientist', user: 'scientist-b',
      body: { id: 'ORD-DEMO-FBC', resultStatus: 'Validated', status: 'Validated' }
    });
    assert.equal(r.status, 200, 'validation: ' + JSON.stringify(r.body).slice(0, 300));
    r = await request('PUT', '/encounters/' + visitId + '/orders/ORD-DEMO-MAL', {
      role: 'scientist', user: 'scientist-b',
      body: { id: 'ORD-DEMO-MAL', resultStatus: 'Validated', status: 'Validated' }
    });
    assert.equal(r.status, 200, 'malaria validation: ' + JSON.stringify(r.body).slice(0, 300));

    // 7) Imaging leg: study, upload (Multer 2), acquire, report + release.
    r = await request('POST', '/imaging/studies', {
      role: 'radiographer',
      body: {
        patientId, visitId, modality: 'XR', bodyPart: 'Chest',
        studyDescription: 'X-Ray Chest PA', orderId: 'ORD-DEMO-XR',
        clinicalIndication: 'Demo cough'
      }
    });
    assert.equal(r.status, 201, 'study: ' + JSON.stringify(r.body).slice(0, 300));
    const studyId = r.body.id;
    // v6: accession is unique per study, not the visit number.
    assert.match(r.body.accessionNumber, /^IMG-\d{8}-\d{4}$/);
    assert.notEqual(r.body.accessionNumber, visitId);

    // The study must not double-charge an exam already billed via its order.
    r = await request('GET', '/patients/' + patientId, { role: 'billing' });
    const afterStudy = r.body.encounters.find(e => e.visitId === visitId);
    const totalAfter = (afterStudy.billing || []).reduce((s, l) => s + (Number(l.amount) || 0), 0);
    assert.equal(totalAfter, 200, 'no duplicate imaging charge: ' + JSON.stringify(afterStudy.billing));
    assert.equal(afterStudy.paymentStatus, 'paid');

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    );
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'demo-chest.png');
    form.append('category', 'image');
    let upload = await fetch(baseUrl + '/imaging/studies/' + studyId + '/files', {
      method: 'POST',
      headers: { 'x-test-role': 'radiographer', 'x-test-user': 'test-radiographer' },
      body: form
    });
    assert.equal(upload.status, 201, 'upload: ' + (await upload.text()).slice(0, 300));

    // Oversized/wrong-type uploads get clean 4xx, not 500 (Multer 2 errors).
    const badForm = new FormData();
    badForm.append('file', new Blob(['not an image'], { type: 'text/plain' }), 'notes.txt');
    badForm.append('category', 'image');
    upload = await fetch(baseUrl + '/imaging/studies/' + studyId + '/files', {
      method: 'POST',
      headers: { 'x-test-role': 'radiographer', 'x-test-user': 'test-radiographer' },
      body: badForm
    });
    assert.equal(upload.status, 415, 'wrong-type upload refused cleanly');

    // v6: pregnancy/safety checklist before acquisition.
    r = await request('PUT', '/imaging/studies/' + studyId + '/safety-checklist', {
      role: 'radiographer',
      body: { pregnancyStatus: 'not_pregnant', identityConfirmed: true, examConfirmed: true, shieldingUsed: true }
    });
    assert.equal(r.status, 200, 'safety checklist: ' + JSON.stringify(r.body).slice(0, 200));
    for (const status of ['In Progress', 'Acquired', 'With Radiologist']) {
      r = await request('PATCH', '/imaging/studies/' + studyId + '/status', {
        role: 'radiographer', body: { status }
      });
      assert.equal(r.status, 200, 'study -> ' + status + ': ' + JSON.stringify(r.body).slice(0, 200));
    }
    r = await request('POST', '/imaging/studies/' + studyId + '/reports', {
      role: 'radiologist',
      body: {
        clinicalHistory: 'Demo cough, 3 days',
        technique: 'PA chest radiograph',
        findings: 'Lungs clear. No focal consolidation.',
        impression: 'Normal chest radiograph.',
        release: true
      }
    });
    assert.ok([200, 201].includes(r.status), 'report release: ' + JSON.stringify(r.body).slice(0, 300));

    // 8) Report delivery: printed QR link + PIN verification.
    r = await request('POST', '/deliveries', {
      role: 'receptionist',
      body: { channel: 'print', reportRef: visitId, patientId, visitId }
    });
    assert.equal(r.status, 200, 'delivery: ' + JSON.stringify(r.body).slice(0, 300));
    assert.ok(r.body.pin && String(r.body.pin).length === 8, 'delivery PIN is 8 digits');
    const deliveryId = r.body.id;
    const pin = r.body.pin;
    r = await request('POST', '/deliveries/public/' + deliveryId + '/verify', {
      role: 'receptionist', body: { pin: '00000000' }
    });
    assert.notEqual(r.status, 200, 'wrong PIN refused');
    r = await request('POST', '/deliveries/public/' + deliveryId + '/verify', {
      role: 'receptionist', body: { pin }
    });
    assert.equal(r.status, 200, 'PIN verify: ' + JSON.stringify(r.body).slice(0, 300));

    // 9) Final state: bill settled, results validated, receipts recorded.
    r = await request('GET', '/patients/' + patientId, { role: 'billing' });
    const final = r.body.encounters.find(e => e.visitId === visitId);
    assert.equal(final.paymentStatus, 'paid');
    assert.equal(Number(final.amountPaid), 200);
    const receipts = await db.prepare(
      'SELECT COUNT(*) AS n FROM receipts WHERE visit_id = ?'
    ).get(visitId);
    assert.equal(Number(receipts.n), 2, 'two receipts (part + balance)');
    const validated = await db.prepare(
      "SELECT COUNT(*) AS n FROM orders WHERE encounter_id = ? AND result_status = 'Validated'"
    ).get(visitId);
    assert.equal(Number(validated.n), 2, 'both lab panels validated');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
