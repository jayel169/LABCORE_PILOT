const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-workflows-'));
const databasePath = path.join(tempDir, 'workflows.sqlite');
process.env.DATABASE_URL = '';
process.env.DB_PATH = databasePath;
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

const db = require('../db');
const { createCriticalAlert } = require('../utils/critical-alerts');
const { writeAudit } = require('../utils/audit');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = {
        id: req.get('x-test-user') || 'test-' + role,
        name: 'Test ' + role,
        role
      };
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
app.use('/api/deliveries', require('../routes/deliveries'));
app.use('/api/pharmacy', require('../routes/pharmacy'));
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/critical-alerts', require('../routes/critical-alerts'));
app.use('/api/patients', require('../routes/patients'));
app.use('/api/encounters', require('../routes/encounters'));
app.use('/api/deletion-requests', require('../routes/deletion-requests'));
app.use('/api/lab-amendment-requests', require('../routes/lab-amendment-requests'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api/stock-requests', require('../routes/stock-requests'));
app.use('/api/staff', require('../routes/staff'));
app.use('/api/settings', require('../routes/settings'));
app.use('/api/analytics', require('../routes/analytics'));
app.use('/api', require('../routes/misc'));

let server;
let baseUrl;
let idSequence = 0;

function nextId(prefix) {
  idSequence += 1;
  return prefix + '-test-' + idSequence;
}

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
  return { status: response.status, body: await response.json() };
}

async function uploadRequest(route, { role = 'radiologist', user = 'test-' + role, filename, content, mimeType }) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: mimeType }), filename);
  const response = await fetch(baseUrl + route, {
    method: 'POST',
    headers: { 'x-test-role': role, 'x-test-user': user },
    body: form
  });
  return { status: response.status, body: await response.json() };
}

async function createPatientEncounter(service, status = 'Waiting') {
  const patientId = nextId('PAT');
  const visitId = nextId('VIS');
  const now = new Date().toISOString();
  const encounter = { visitId, date: now.slice(0, 10), service, status, billing: [], orders: [] };
  const patient = { id: patientId, fullName: 'Test patient ' + patientId, encounters: [encounter] };
  await db.prepare(`
    INSERT INTO patients (id, full_name, created_at, updated_at, data_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(patientId, patient.fullName, now, now, JSON.stringify(patient));
  await db.prepare(`
    INSERT INTO encounters (visit_id, patient_id, service, status, created_at, data_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(visitId, patientId, service, status, now, JSON.stringify(encounter));
  return { patientId, visitId };
}

async function createOrder({ patientId, visitId, type, item, status = 'Pending', specimenId = null, resultStatus = null, validatedAt = null, validatedBy = null, dataJson = '{}' }) {
  const id = nextId('ORD');
  await db.prepare(`
    INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, specimen_id, ordered_at, validated_at, validated_by, data_json)
    VALUES (?, ?, ?, ?, ?, 'Routine', ?, ?, ?, ?, ?, ?, ?)
  `).run(id, visitId, patientId, type, item, status, resultStatus, specimenId, new Date().toISOString(), validatedAt, validatedBy, dataJson);
  return id;
}

async function createDrug(name, strength) {
  const id = nextId('DRUG');
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO pharmacy_drugs (id, name, strength, created_at, created_by, updated_at)
    VALUES (?, ?, ?, ?, 'test', ?)
  `).run(id, name, strength, now, now);
  const priceKey = [name, strength].filter(Boolean).join(' ');
  await db.prepare(`
    INSERT INTO prices (category, key, data_json) VALUES ('pharmacy', ?, ?)
    ON CONFLICT(category,key) DO UPDATE SET data_json = excluded.data_json
  `).run(priceKey, JSON.stringify({ price: 5, name: priceKey }));
  return id;
}

async function createStaff(role, name) {
  const id = nextId('STAFF');
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO staff (id, name, role, pin_hash, status, created_at)
    VALUES (?, ?, ?, 'test-pin', 'active', ?)
  `).run(id, name, role, now);
  return id;
}

async function createBatch(drugId, quantity) {
  const id = nextId('BATCH');
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO pharmacy_batches (id, drug_id, batch_number, quantity, received_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, drugId, nextId('LOT'), quantity, now);
  return id;
}

test('pharmacy and imaging workflow regressions', async (t) => {
  await db.ready;
  // These workflow regressions use unpaid fixture visits; the payment rule
  // itself is covered end-to-end by scripts/payment-smoke.js. Switch
  // enforcement off here so the workflows under test can start.
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(JSON.stringify({ payEnforce: false }));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = 'http://127.0.0.1:' + server.address().port;

  await t.test('personal analytics use authenticated staff identity and omit patient details', async () => {
    const owner = { id: 'analytics-owner', name: 'Test scientist', role: 'scientist' };
    const other = { id: 'analytics-other', name: 'Test scientist', role: 'scientist' };
    const today = new Date().toISOString().slice(0, 10);
    await writeAudit({ user: owner }, 'lab.result.preliminary', {
      entity: 'order', entityId: 'ORDER-1', patientName: 'Private patient', panel: 'CBC'
    });
    await writeAudit({ user: owner }, 'lab.result.validated', {
      entity: 'order', entityId: 'ORDER-1', patientName: 'Private patient', panel: 'CBC'
    });
    await writeAudit({ user: owner }, 'report.printed', {
      entity: 'encounter', entityId: 'VISIT-1', patientName: 'Private patient'
    });
    await writeAudit({ user: other }, 'report.printed', { entity: 'encounter', entityId: 'VISIT-2' });

    const response = await request('GET',
      '/api/analytics/me?from=' + today + '&to=' + today,
      { role: 'scientist', user: owner.id });
    assert.equal(response.status, 200);
    assert.equal(response.body.profile.id, owner.id);
    // Fixture updated 2026-12-24: role-aware analytics adds the extra
    // zero-valued metric keys (registrations, receipts, payments, claims,
    // imaging) to every personal totals object.
    assert.deepEqual(response.body.totals, {
      actions: 3, testsEntered: 1, resultsValidated: 1, amendments: 0,
      reportsPrinted: 1, patientsRegistered: 0, receiptsPrinted: 0,
      paymentsTaken: 0, claimsProcessed: 0, studiesAcquired: 0, studiesReported: 0
    });
    assert.deepEqual(response.body.panels, [{ panel: 'CBC', entered: 1, validated: 1 }]);
    assert.equal(JSON.stringify(response.body).includes('Private patient'), false);

    const invalidRange = await request('GET', '/api/analytics/me?from=2026-02-31&to=2026-03-01', {
      role: 'scientist', user: owner.id
    });
    assert.equal(invalidRange.status, 400);
  });

  await t.test('laboratory results follow server-enforced draft, review, validation and release stages', async () => {
    const visit = await createPatientEncounter('Laboratory');
    const orderId = await createOrder({
      ...visit,
      type: 'Laboratory',
      item: 'Complete Blood Count',
      status: 'Specimen Received',
      specimenId: 'SP-' + nextId('SPEC')
    });
    const route = '/api/encounters/' + encodeURIComponent(visit.visitId) +
      '/orders/' + encodeURIComponent(orderId);
    const results = { Hemoglobin: { value: '12.1', unit: 'g/dL', flag: 'N', refText: '12-16' } };

    const draft = await request('PUT', route, {
      role: 'scientist',
      user: 'scientist-entry',
      body: { resultStatus: 'Draft', status: 'Draft', results }
    });
    assert.equal(draft.status, 200);
    assert.equal(draft.body.resultStatus, 'Draft');
    assert.equal(draft.body.enteredBy, 'Test scientist');
    assert.deepEqual(draft.body.results, results);

    const unauthorized = await request('PUT', route, {
      role: 'doctor',
      body: { resultStatus: 'Preliminary', status: 'Preliminary', results }
    });
    assert.equal(unauthorized.status, 403);

    const preliminary = await request('PUT', route, {
      role: 'scientist',
      user: 'scientist-entry',
      body: { resultStatus: 'Preliminary', status: 'Preliminary', results, panelComment: 'Reviewed by operator' }
    });
    assert.equal(preliminary.status, 200);

    const submitted = await request('PUT', route, {
      role: 'scientist',
      user: 'scientist-entry',
      body: { resultStatus: 'Awaiting Validation', status: 'Awaiting Validation', results }
    });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.submittedBy, 'Test scientist');
    assert.ok(submitted.body.submittedAt);

    const blockedEdit = await request('PUT', route, {
      role: 'scientist',
      user: 'scientist-entry',
      body: {
        resultStatus: 'Preliminary',
        status: 'Preliminary',
        results: { Hemoglobin: { value: '99', unit: 'g/dL' } }
      }
    });
    assert.equal(blockedEdit.status, 409);
    assert.equal(blockedEdit.body.error, 'result_locked_for_validation');

    const patient = await request('GET', '/api/patients/' + encodeURIComponent(visit.patientId));
    const encounter = patient.body.encounters.find(item => item.visitId === visit.visitId);
    encounter.orders = [{
      id: orderId,
      type: 'Radiology',
      item: 'Changed type and item',
      status: 'Validated',
      resultStatus: 'Validated',
      results: { Hemoglobin: { value: '99' } }
    }, {
      id: nextId('ORD'),
      type: 'Laboratory',
      item: 'Forged result',
      status: 'Validated',
      resultStatus: 'Validated',
      specimenId: 'SP-FORGED',
      results: { Result: { value: 'positive' } },
      validatedBy: 'Forged validator'
    }];
    const forgedOrderId = encounter.orders[1].id;
    const bulkBypass = await request('POST', '/api/patients', {
      role: 'scientist',
      body: patient.body
    });
    assert.equal(bulkBypass.status, 200);
    const afterBulkSave = await db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    assert.equal(afterBulkSave.type, 'Laboratory');
    assert.equal(afterBulkSave.result_status, 'Awaiting Validation');
    assert.equal(JSON.parse(afterBulkSave.data_json).results.Hemoglobin.value, '12.1');
    const newlyForged = await db.prepare('SELECT * FROM orders WHERE id = ?').get(forgedOrderId);
    assert.equal(newlyForged.result_status, null);
    assert.equal(newlyForged.status, 'Pending');
    assert.equal(newlyForged.specimen_id, null);
    assert.equal(JSON.parse(newlyForged.data_json).results, undefined);

    const omittedOrdersPatient = JSON.parse(JSON.stringify(patient.body));
    omittedOrdersPatient.encounters.find(item => item.visitId === visit.visitId).orders = [];
    const omissionBypass = await request('POST', '/api/patients', {
      role: 'scientist',
      body: omittedOrdersPatient
    });
    assert.equal(omissionBypass.status, 200);
    const afterOmission = await db.prepare('SELECT result_status, data_json FROM orders WHERE id = ?').get(orderId);
    assert.equal(afterOmission.result_status, 'Awaiting Validation');
    assert.equal(JSON.parse(afterOmission.data_json).results.Hemoglobin.value, '12.1');

    const approved = await request('PUT', route, {
      role: 'scientist',
      user: 'scientist-validator', // four-eyes default on in v8
      body: {
        resultStatus: 'Validated',
        status: 'Validated',
        validatedBy: 'Forged validator',
        results: { Hemoglobin: { value: '99' } }
      }
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.validatedBy, 'Test scientist');
    assert.ok(approved.body.validatedAt);
    assert.equal(approved.body.results.Hemoglobin.value, '12.1');

    const attemptedEdit = await request('PUT', route, {
      role: 'admin',
      body: {
        resultStatus: 'Preliminary',
        status: 'Preliminary',
        amendmentReason: 'Correction',
        results: { Hemoglobin: { value: '10' } }
      }
    });
    assert.equal(attemptedEdit.status, 200);
    assert.equal(attemptedEdit.body.resultStatus, 'Preliminary');

    const rejectedVisit = await createPatientEncounter('Laboratory');
    const rejectedOrderId = await createOrder({
      ...rejectedVisit,
      type: 'Laboratory',
      item: 'Urinalysis',
      status: 'Specimen Received',
      specimenId: 'SP-' + nextId('SPEC')
    });
    const rejectedRoute = '/api/encounters/' + encodeURIComponent(rejectedVisit.visitId) +
      '/orders/' + encodeURIComponent(rejectedOrderId);
    for (const stage of ['Draft', 'Preliminary', 'Awaiting Validation']) {
      const saved = await request('PUT', rejectedRoute, {
        role: 'scientist',
        body: { resultStatus: stage, status: stage, results }
      });
      assert.equal(saved.status, 200);
    }
    const missingReason = await request('PUT', rejectedRoute, {
      role: 'scientist',
      body: { resultStatus: 'Rejected', status: 'Rejected' }
    });
    assert.equal(missingReason.status, 400);
    assert.equal(missingReason.body.error, 'rejection_reason_required');

    const rejected = await request('PUT', rejectedRoute, {
      role: 'scientist',
      user: 'scientist-review',
      body: {
        resultStatus: 'Rejected',
        status: 'Rejected',
        rejectReason: 'Please repeat the sample.',
        results: { Hemoglobin: { value: '999' } }
      }
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.rejectedBy, 'Test scientist');
    assert.equal(rejected.body.rejectedSnapshot.results.Hemoglobin.value, '12.1');

    const reopened = await request('PUT', rejectedRoute, {
      role: 'scientist',
      body: { resultStatus: 'Draft', status: 'Draft', results }
    });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.body.resultStatus, 'Draft');

    const noSpecimenVisit = await createPatientEncounter('Laboratory');
    const noSpecimenOrderId = await createOrder({
      ...noSpecimenVisit,
      type: 'Laboratory',
      item: 'Glucose'
    });
    const noSpecimen = await request('PUT',
      '/api/encounters/' + encodeURIComponent(noSpecimenVisit.visitId) +
      '/orders/' + encodeURIComponent(noSpecimenOrderId), {
        role: 'scientist',
        body: { resultStatus: 'Draft', status: 'Draft', results }
      });
    assert.equal(noSpecimen.status, 409);
    assert.equal(noSpecimen.body.error, 'specimen_required');

    const specimenRegistration = await request('PUT',
      '/api/encounters/' + encodeURIComponent(noSpecimenVisit.visitId) + '/specimens', {
        role: 'scientist',
        body: {
          orders: [{
            id: noSpecimenOrderId,
            specimenId: 'SP-' + nextId('SPEC'),
            specimenReceivedDate: new Date().toISOString().slice(0, 10),
            specimenReceivedTime: '10:00',
            container: 'EDTA'
          }]
        }
      });
    assert.equal(specimenRegistration.status, 200);
    const afterCollection = await request('PUT',
      '/api/encounters/' + encodeURIComponent(noSpecimenVisit.visitId) +
      '/orders/' + encodeURIComponent(noSpecimenOrderId), {
        role: 'scientist',
        body: { resultStatus: 'Draft', status: 'Draft', results }
      });
    assert.equal(afterCollection.status, 200);

    const recentVisit = await createPatientEncounter('Laboratory');
    const recentValidatedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const recentOrderId = await createOrder({
      ...recentVisit,
      type: 'Laboratory',
      item: 'Recent validated test',
      status: 'Validated',
      resultStatus: 'Validated',
      validatedAt: recentValidatedAt,
      validatedBy: 'Test scientist',
      specimenId: 'SP-' + nextId('SPEC'),
      dataJson: JSON.stringify({
        resultStatus: 'Validated',
        status: 'Validated',
        results,
        validatedAt: recentValidatedAt,
        validatedBy: 'Test scientist'
      })
    });
    const recentAmendment = await request('PUT',
      '/api/encounters/' + encodeURIComponent(recentVisit.visitId) +
      '/orders/' + encodeURIComponent(recentOrderId), {
        role: 'scientist',
        user: 'scientist-entry',
        body: {
          resultStatus: 'Preliminary',
          status: 'Preliminary',
          amendmentReason: 'Correct transcription.',
          results: { Hemoglobin: { value: '12.3' } }
        }
      });
    assert.equal(recentAmendment.status, 200);
    assert.equal(recentAmendment.body.resultStatus, 'Preliminary');
    assert.equal(recentAmendment.body.validatedBy, null);

    const oldVisit = await createPatientEncounter('Laboratory');
    // Outside the 72-hour amendment window (was 10 minutes before the 2026-12-22 update).
    const oldValidatedAt = new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString();
    const oldOrderId = await createOrder({
      ...oldVisit,
      type: 'Laboratory',
      item: 'Older validated test',
      status: 'Validated',
      resultStatus: 'Validated',
      validatedAt: oldValidatedAt,
      validatedBy: 'Test scientist',
      specimenId: 'SP-' + nextId('SPEC'),
      dataJson: JSON.stringify({
        resultStatus: 'Validated',
        status: 'Validated',
        results,
        validatedAt: oldValidatedAt,
        validatedBy: 'Test scientist'
      })
    });
    const oldRoute = '/api/encounters/' + encodeURIComponent(oldVisit.visitId) +
      '/orders/' + encodeURIComponent(oldOrderId);
    const expiredEdit = await request('PUT', oldRoute, {
      role: 'scientist',
      body: {
        resultStatus: 'Preliminary',
        status: 'Preliminary',
        amendmentReason: 'Late correction.',
        results: { Hemoglobin: { value: '11' } }
      }
    });
    assert.equal(expiredEdit.status, 409);
    assert.equal(expiredEdit.body.error, 'amendment_window_expired');
    assert.equal((await db.prepare('SELECT result_status FROM orders WHERE id = ?').get(oldOrderId)).result_status, 'Validated');

    // v8.9.33: old deletion-request surface is closed for result changes.
    const legacyChange = await request('POST', '/api/deletion-requests', {
      role: 'scientist', user: 'scientist-entry',
      body: { entityType: 'result', entityId: oldOrderId,
        requestType: 'Change validated result',
        reason: 'Correct the transcribed value.',
        payload: { validatedAt: oldValidatedAt } }
    });
    assert.equal(legacyChange.status, 410);

    const changeRequest = await request('POST', '/api/lab-amendment-requests', {
      role: 'scientist', user: 'scientist-entry',
      body: { orderId: oldOrderId, reason: 'Correct the transcribed value.',
        proposed: { results: { Hemoglobin: { value: '11' } } } }
    });
    assert.equal(changeRequest.status, 201, JSON.stringify(changeRequest.body));
    assert.equal(changeRequest.body.requestType, 'Change validated result');

    const approvedChange = await request('POST',
      '/api/lab-amendment-requests/' + encodeURIComponent(changeRequest.body.id) + '/approve', {
        role: 'lab_manager', user: 'lab-manager-1',
        body: { note: 'Correction approved.' }
      });
    assert.equal(approvedChange.status, 200, JSON.stringify(approvedChange.body));
    const reopenedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(oldOrderId);
    assert.match(reopenedOrder.result_status, /Awaiting Validation/i);
    assert.equal(reopenedOrder.validated_at, null);
    assert.equal(JSON.parse(reopenedOrder.data_json).results.Hemoglobin.value, '11');
    assert.match(JSON.stringify(JSON.parse(reopenedOrder.data_json).amendments), /12\.1|before/i);

    // Approval already applied the exact proposal; it now waits for
    // revalidation by a third person (covered in v8932 test).

    const adminVisit = await createPatientEncounter('Laboratory');
    const adminValidatedAt = new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString(); // outside 72h window: admin approval path
    const adminOrderId = await createOrder({
      ...adminVisit,
      type: 'Laboratory',
      item: 'Admin correction test',
      status: 'Validated',
      resultStatus: 'Validated',
      validatedAt: adminValidatedAt,
      validatedBy: 'Test scientist',
      specimenId: 'SP-' + nextId('SPEC'),
      dataJson: JSON.stringify({
        resultStatus: 'Validated',
        status: 'Validated',
        results,
        validatedAt: adminValidatedAt,
        validatedBy: 'Test scientist'
      })
    });
    const adminAmendment = await request('PUT',
      '/api/encounters/' + encodeURIComponent(adminVisit.visitId) +
      '/orders/' + encodeURIComponent(adminOrderId), {
        role: 'admin',
        user: 'admin-1',
        body: {
          resultStatus: 'Preliminary',
          status: 'Preliminary',
          amendmentReason: 'Administrator-approved correction.',
          results: { Hemoglobin: { value: '12.5' } }
        }
      });
    // v8.9.33: nobody, admin included, amends post-72h directly.
    assert.equal(adminAmendment.status, 409);
    assert.equal(adminAmendment.body.error, 'amendment_window_expired');
  });

  await t.test('administrator can provision an individual radiologist account', async () => {
    const created = await request('POST', '/api/staff', {
      role: 'admin',
      body: {
        name: 'Test reporting radiologist',
        role: 'radiologist',
        pin: '583941',
        email: 'radiologist-' + nextId('STAFF').toLowerCase() + '@example.test'
      }
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.role, 'radiologist');
  });

  await t.test('server pricing creates idempotent service and lab charges and preserves payments', async () => {
    await db.prepare(`
      INSERT INTO prices (category, key, data_json) VALUES ('labTests', 'Urinalysis', ?)
      ON CONFLICT(category,key) DO UPDATE SET data_json = excluded.data_json
    `).run(JSON.stringify({ price: 45, name: 'Urinalysis' }));

    const patientId = nextId('PAT');
    const visitId = nextId('VIS');
    const encounter = {
      visitId,
      date: new Date().toISOString().slice(0, 10),
      service: 'Consultation',
      status: 'Waiting',
      orders: [
        { type: 'Laboratory', item: 'Urinalysis', status: 'Pending' },
        { type: 'Laboratory', item: 'Urinalysis', status: 'Pending' }
      ],
      billing: [{ item: 'Urinalysis', amount: 999 }]
    };
    const patient = { id: patientId, fullName: 'Pricing test patient', encounters: [encounter] };
    const saved = await request('POST', '/api/patients', { body: patient });
    assert.equal(saved.status, 200);

    const stored = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(patientId);
    const savedPatient = JSON.parse(stored.data_json);
    const savedEncounter = savedPatient.encounters[0];
    // v8.9.50: no hardcoded default service price — the unconfigured
    // Consultation service is a needs-pricing line at 0, never GH₵80
    // resurrected from code.
    assert.deepEqual(
      savedEncounter.billing.map(line => line.amount).sort((a, b) => a - b),
      [0, 45, 45]
    );
    const serviceLine = savedEncounter.billing.find(line => line.item === 'Consultation');
    assert.equal(serviceLine.needsPricing, true);
    assert.equal(savedEncounter.billing.some(line => line.amount === 999), false);
    assert.equal(new Set(savedEncounter.orders.map(order => order.id)).size, 2);

    savedEncounter.amountPaid = 25;
    savedEncounter.payments = [{ paymentId: 'payment-existing', amount: 25 }];
    await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?')
      .run(JSON.stringify(savedPatient), patientId);
    const staleSave = await request('POST', '/api/patients', { body: patient });
    assert.equal(staleSave.status, 200);
    const reloaded = JSON.parse((await db.prepare(
      'SELECT data_json FROM patients WHERE id = ?'
    ).get(patientId)).data_json).encounters[0];
    assert.equal(reloaded.billing.length, 3);
    assert.equal(reloaded.amountPaid, 25);
    assert.equal(reloaded.payments[0].paymentId, 'payment-existing');
  });

  await t.test('scientist adds Laboratory price; other roles blocked (v8.9.44)', async () => {
    const key = nextId('Price');
    const path = '/api/prices/labTests/' + encodeURIComponent(key);
    const scientistAttempt = await request('PUT', path, {
      role: 'scientist',
      body: { name: key, code: key, price: 12.5 }
    });
    assert.equal(scientistAttempt.status, 200, 'scientist adds lab price');
    const saved = await request('PUT', path, {
      role: 'admin',
      body: { name: key, code: key, price: 12.5 }
    });
    assert.equal(saved.status, 200);

    const forbiddenUpdate = await request('PUT', path, {
      role: 'pharmacist',
      body: { name: key, code: key, price: 99 }
    });
    assert.equal(forbiddenUpdate.status, 403);

    const forbiddenDelete = await request('DELETE', path, { role: 'pharmacist' });
    assert.equal(forbiddenDelete.status, 403);

    const viewOnlySync = await request('POST', '/api/prices/sync', {
      role: 'pharmacist',
      body: { labTests: { [key + '-sync']: { name: key, price: 12.5 } } }
    });
    assert.equal(viewOnlySync.status, 200, 'sync loads for view-only roles');
    assert.equal(viewOnlySync.body.inserted, 0, 'out-of-scope sync entries are skipped, never written');
    await request('DELETE', path, { role: 'admin' });
  });

  await t.test('billing rejects collection while an ordered item has no configured price', async () => {
    const patientId = nextId('PAT');
    const visitId = nextId('VIS');
    const patient = {
      id: patientId,
      fullName: 'Unpriced test patient',
      encounters: [{
        visitId,
        service: 'Laboratory',
        status: 'Waiting',
        orders: [{ id: nextId('ORD'), type: 'Laboratory', item: 'Unpriced panel', status: 'Pending' }],
        billing: []
      }]
    };
    assert.equal((await request('POST', '/api/patients', { body: patient })).status, 200);
    const payment = await request('POST', '/api/billing/payments', {
      body: { patientId, visitId, amount: 1, method: 'Cash' }
    });
    assert.equal(payment.status, 409);
    assert.match(payment.body.error, /missing configured prices/i);
  });

  await t.test('printed report QR links require PIN and allow repeat access for seven days', async () => {
    const facilitySettings = {
      facilityName: 'Northstar Diagnostics',
      facilityShort: 'ND',
      phonePrimary: '+233 20 000 0000',
      directorName: 'Private configuration field'
    };
    const savedSettings = await request('PUT', '/api/settings', {
      role: 'admin',
      body: facilitySettings
    });
    assert.equal(savedSettings.status, 200);
    const facilityRead = await request('GET', '/api/settings', { role: 'scientist' });
    assert.equal(facilityRead.body.facilityName, 'Northstar Diagnostics');
    const visit = await createPatientEncounter('Laboratory');
    await createOrder({
      ...visit,
      type: 'Laboratory',
      item: 'Urinalysis',
      status: 'Validated',
      dataJson: JSON.stringify({ panelComment: 'Clinical comment', results: { pH: { value: '6.0' } } })
    });

    const created = await request('POST', '/api/deliveries', {
      body: {
        channel: 'print',
        reportRef: 'LAB-' + visit.visitId,
        patientId: visit.patientId,
        visitId: visit.visitId,
        ttlHours: 168
      }
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.channel, 'print');
    assert.equal(created.body.downloadLimit, 10);
    assert.ok(created.body.pin);
    assert.ok(Math.abs((new Date(created.body.expiresAt) - new Date(created.body.createdAt)) - 7 * 24 * 60 * 60 * 1000) < 5000);

    const listed = await request('GET', '/api/deliveries/patient/' + encodeURIComponent(visit.patientId));
    const listedQr = listed.body.find(delivery => delivery.id === created.body.id);
    assert.equal(listedQr.downloadLimit, 10);
    assert.equal(listedQr.channel, 'print');

    const metadata = await request('GET', '/api/deliveries/public/' + encodeURIComponent(created.body.id));
    assert.equal(metadata.status, 200);
    // v8: pre-PIN metadata is minimal — no channel/recipient/report refs.
    assert.equal(metadata.body.channel, undefined);
    assert.equal(metadata.body.recipientName, undefined);

    const wrongPin = await request('POST', '/api/deliveries/public/' + encodeURIComponent(created.body.id) + '/verify', {
      body: { pin: 'invalid' }
    });
    assert.equal(wrongPin.status, 401);

    const firstView = await request('POST', '/api/deliveries/public/' + encodeURIComponent(created.body.id) + '/verify', {
      body: { pin: created.body.pin }
    });
    const secondView = await request('POST', '/api/deliveries/public/' + encodeURIComponent(created.body.id) + '/verify', {
      body: { pin: created.body.pin }
    });
    assert.equal(firstView.status, 200);
    assert.equal(secondView.status, 200);
    assert.equal(firstView.body.report.orders[0].panelComment, 'Clinical comment');
    assert.equal(firstView.body.report.facility.name, 'Northstar Diagnostics');
    assert.equal(firstView.body.report.facility.phonePrimary, '+233 20 000 0000');
    assert.equal(firstView.body.report.facility.directorName, undefined);

    const stored = await db.prepare('SELECT downloads, download_limit FROM deliveries WHERE id = ?').get(created.body.id);
    assert.equal(stored.downloads, 2);
    assert.equal(stored.download_limit, 10);

    const revoked = await request('POST', '/api/deliveries/' + encodeURIComponent(created.body.id) + '/revoke', {
      body: { reason: 'Test revocation' }
    });
    assert.equal(revoked.status, 200);
    const blockedAfterRevoke = await request('POST', '/api/deliveries/public/' + encodeURIComponent(created.body.id) + '/verify', {
      body: { pin: created.body.pin }
    });
    assert.equal(blockedAfterRevoke.status, 403);

    const singleUse = await request('POST', '/api/deliveries', {
      body: {
        channel: 'email',
        recipient: 'recipient@example.test',
        reportRef: 'LAB-' + visit.visitId,
        patientId: visit.patientId,
        visitId: visit.visitId,
        ttlHours: 24
      }
    });
    assert.equal(singleUse.status, 200);
    const deliveryAudit = await db.prepare(
      'SELECT event FROM audit_log WHERE entity_id = ? ORDER BY at DESC LIMIT 1'
    ).get(singleUse.body.id);
    assert.equal(deliveryAudit.event, 'report.delivery_link_created');
    const firstSingleUse = await request('POST', '/api/deliveries/public/' + encodeURIComponent(singleUse.body.id) + '/verify', {
      body: { pin: singleUse.body.pin }
    });
    const secondSingleUse = await request('POST', '/api/deliveries/public/' + encodeURIComponent(singleUse.body.id) + '/verify', {
      body: { pin: singleUse.body.pin }
    });
    assert.equal(firstSingleUse.status, 200);
    assert.equal(secondSingleUse.status, 410);
  });

  await t.test('pending prescriptions resolve only a unique normalized catalogue match', async () => {
    const visit = await createPatientEncounter('Consultation');
    const drugId = await createDrug('Acetyl Salicylic Acid', '100 mg');
    const orderId = await createOrder({
      ...visit,
      type: 'Pharmacy',
      item: 'Acetyl-Salicylic Acid',
      dataJson: JSON.stringify({ dose: '1 tablet daily', qty: 1 })
    });

    const exact = await request('GET', '/api/pharmacy/pending');
    const matched = exact.body.find((item) => item.orderId === orderId);
    assert.equal(matched.drugId, drugId);
    assert.equal(matched.drugMatchRequired, false);

    const ambiguousVisit = await createPatientEncounter('Consultation');
    await createDrug('Test Ambiguous Medicine', '10 mg');
    await createDrug('Test Ambiguous Medicine', '20 mg');
    const ambiguousOrderId = await createOrder({
      ...ambiguousVisit,
      type: 'Pharmacy',
      item: 'Test Ambiguous Medicine'
    });
    const ambiguous = await request('GET', '/api/pharmacy/pending');
    const unresolved = ambiguous.body.find((item) => item.orderId === ambiguousOrderId);
    assert.equal(unresolved.drugId, null);
    assert.equal(unresolved.drugMatchRequired, true);

    const manualDrugId = await db.prepare(
      'SELECT id FROM pharmacy_drugs WHERE name = ? ORDER BY strength LIMIT 1'
    ).get('Test Ambiguous Medicine');
    await createBatch(manualDrugId.id, 2);
    const manuallyMatched = await request('POST', '/api/pharmacy/dispenses', {
      body: {
        ...ambiguousVisit,
        orderId: ambiguousOrderId,
        drugId: manualDrugId.id,
        quantity: 1
      }
    });
    assert.equal(manuallyMatched.status, 201);
  });

  await t.test('dispensing completes a linked order and a pharmacy encounter, not stock receipt', async () => {
    const visit = await createPatientEncounter('Pharmacy');
    const drugId = await createDrug('Dispense Test Drug', '5 mg');
    const batchId = await createBatch(drugId, 8);
    const orderId = await createOrder({
      ...visit,
      type: 'Pharmacy',
      item: 'Dispense Test Drug'
    });
    const wrongDrugId = await createDrug('Different Test Drug', '5 mg');
    const mismatch = await request('POST', '/api/pharmacy/dispenses', {
      body: {
        ...visit,
        orderId,
        drugId: wrongDrugId,
        quantity: 1
      }
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.error, 'dispense_mismatch');
    assert.equal((await db.prepare('SELECT quantity FROM pharmacy_batches WHERE id = ?').get(batchId)).quantity, 8);

    const result = await request('POST', '/api/pharmacy/dispenses', {
      body: {
        ...visit,
        orderId,
        drugId,
        quantity: 2
      }
    });
    assert.equal(result.status, 201);
    assert.equal((await db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId)).status, 'Dispensed');
    assert.equal((await db.prepare('SELECT status FROM encounters WHERE visit_id = ?').get(visit.visitId)).status, 'Completed');
    assert.equal((await db.prepare('SELECT quantity FROM pharmacy_batches WHERE id = ?').get(batchId)).quantity, 6);
    const billedPatient = JSON.parse((await db.prepare(
      'SELECT data_json FROM patients WHERE id = ?'
    ).get(visit.patientId)).data_json);
    const dispenseCharge = billedPatient.encounters[0].billing.find(line =>
      line.chargeKey && line.chargeKey.startsWith('dispense:')
    );
    assert.equal(dispenseCharge.amount, 10);
    assert.equal(dispenseCharge.quantity, 2);

    const receiptVisit = await createPatientEncounter('Pharmacy');
    const receiptDrug = await createDrug('Receipt Test Drug', '1 mg');
    const receiptOrderId = await createOrder({
      ...receiptVisit,
      type: 'Pharmacy',
      item: 'Receipt Test Drug'
    });
    const receipt = await request('POST', '/api/pharmacy/batches', {
      body: {
        drugId: receiptDrug,
        batchNumber: nextId('RECEIPT'),
        quantity: 3,
        orderId: receiptOrderId,
        visitId: receiptVisit.visitId
      }
    });
    assert.equal(receipt.status, 201);
    assert.equal((await db.prepare('SELECT status FROM orders WHERE id = ?').get(receiptOrderId)).status, 'Pending');
    assert.equal((await db.prepare('SELECT status FROM encounters WHERE visit_id = ?').get(receiptVisit.visitId)).status, 'Waiting');
  });

  await t.test('imaging transitions reject skips and synchronize order and encounter status', async () => {
    const visit = await createPatientEncounter('Radiology');
    const orderId = await createOrder({ ...visit, type: 'Radiology', item: 'CT Head' });
    const wrongModality = await request('POST', '/api/imaging/studies', {
      role: 'sonographer',
      body: {
        ...visit,
        modality: 'XR',
        studyDescription: 'X-Ray Chest'
      }
    });
    assert.equal(wrongModality.status, 403);
    const created = await request('POST', '/api/imaging/studies', {
      role: 'radiographer',
      user: 'rad-1',
      body: {
        ...visit,
        orderId,
        modality: 'CT',
        studyDescription: 'CT Head'
      }
    });
    assert.equal(created.status, 201);
    const studyId = created.body.id;
    assert.equal((await db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId)).status, 'In Progress');
    assert.equal((await db.prepare('SELECT status FROM encounters WHERE visit_id = ?').get(visit.visitId)).status, 'In Progress');

    const skipped = await request('PATCH', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/status', {
      role: 'radiographer',
      user: 'rad-1',
      body: { status: 'Reported' }
    });
    assert.equal(skipped.status, 409);
    assert.equal(skipped.body.error, 'invalid_transition');

    const forbidden = await request('PATCH', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/status', {
      role: 'doctor',
      body: { status: 'In Progress' }
    });
    assert.equal(forbidden.status, 403);

    // v6: acquisition is blocked until the safety checklist is recorded.
    const noChecklist = await request('PATCH', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/status', {
      role: 'radiographer', user: 'rad-1', body: { status: 'In Progress' }
    });
    assert.equal(noChecklist.status, 200);
    const blockedAcquire = await request('PATCH', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/status', {
      role: 'radiographer', user: 'rad-1', body: { status: 'Acquired' }
    });
    assert.equal(blockedAcquire.status, 409);
    assert.equal(blockedAcquire.body.error, 'safety_checklist_required');
    const checklist = await request('PUT', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/safety-checklist', {
      role: 'radiographer', user: 'rad-1',
      body: { pregnancyStatus: 'not_applicable', identityConfirmed: true, examConfirmed: true }
    });
    assert.equal(checklist.status, 200);
    const acquired = await request('PATCH', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/status', {
      role: 'radiographer', user: 'rad-1', body: { status: 'Acquired' }
    });
    assert.equal(acquired.status, 200);
    // v8.9.2 (Jacob): radiographers assign, they do not type reports.
    const radiographerReport = await request('POST', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/reports', {
      role: 'radiographer',
      user: 'rad-1',
      body: { findings: 'No acute findings.', impression: 'Normal study.' }
    });
    assert.equal(radiographerReport.status, 403);
    const report = await request('POST', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/reports', {
      role: 'radiologist',
      user: 'radiologist-1',
      body: { clinicalHistory: 'Demo history.', technique: 'PA chest radiograph.',
        findings: 'No acute findings.', impression: 'Normal study.' }
    });
    assert.equal(report.status, 201);
    // v8.9.29 (A6): an unsigned draft report does not complete the
    // order or the visit; signing (Reported) does.
    assert.notEqual((await db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId)).status, 'Completed');
    assert.equal((await db.prepare('SELECT status FROM encounters WHERE visit_id = ?').get(visit.visitId)).status, 'In Progress');
    const signed = await request('PATCH', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/status', {
      role: 'radiologist',
      user: 'radiologist-1',
      body: { status: 'Reported' }
    });
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    assert.equal((await db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId)).status, 'Completed');

    const verified = await request('PATCH', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/status', {
      role: 'doctor',
      body: { status: 'Verified' }
    });
    assert.equal(verified.status, 200);
    assert.equal((await db.prepare('SELECT status FROM encounters WHERE visit_id = ?').get(visit.visitId)).status, 'Completed');

    const cancelledVisit = await createPatientEncounter('Radiology');
    const cancelledOrder = await createOrder({
      ...cancelledVisit,
      type: 'Radiology',
      item: 'X-Ray Chest'
    });
    const cancelledStudy = await request('POST', '/api/imaging/studies', {
      role: 'radiographer',
      user: 'rad-2',
      body: {
        ...cancelledVisit,
        orderId: cancelledOrder,
        modality: 'XR',
        studyDescription: 'X-Ray Chest'
      }
    });
    const cancelled = await request('PATCH', '/api/imaging/studies/' +
      encodeURIComponent(cancelledStudy.body.id) + '/status', {
      role: 'doctor',
      body: { status: 'Cancelled', reason: 'Duplicate request' }
    });
    assert.equal(cancelled.status, 200);
    assert.equal((await db.prepare('SELECT status FROM orders WHERE id = ?').get(cancelledOrder)).status, 'Cancelled');
    assert.equal((await db.prepare('SELECT status FROM encounters WHERE visit_id = ?').get(cancelledVisit.visitId)).status, 'Completed');
  });

  await t.test('imaging pending queues enforce worker modality boundaries server-side', async () => {
    const xrVisit = await createPatientEncounter('Radiology');
    const usVisit = await createPatientEncounter('Sonographer');
    const usStudyVisit = await createPatientEncounter('Sonographer');
    const ctVisit = await createPatientEncounter('Imaging');
    await db.prepare(`
      UPDATE encounters SET data_json = ? WHERE visit_id = ?
    `).run(JSON.stringify({ imagingExam: 'X-Ray Chest', imagingModality: 'XR' }), xrVisit.visitId);
    await db.prepare(`
      UPDATE encounters SET data_json = ? WHERE visit_id = ?
    `).run(JSON.stringify({ imagingExam: 'Abdominal Ultrasound', imagingModality: 'US' }), usVisit.visitId);
    await db.prepare(`
      UPDATE encounters SET data_json = ? WHERE visit_id = ?
    `).run(JSON.stringify({ imagingExam: 'CT Head', imagingModality: 'CT' }), ctVisit.visitId);
    const usStudyId = nextId('IMG');
    const now = new Date().toISOString();
    await db.prepare(`
      INSERT INTO imaging_studies (
        id, patient_id, visit_id, modality, study_description, status, created_at, updated_at
      ) VALUES (?, ?, ?, 'US', 'Abdominal Ultrasound', 'Requested', ?, ?)
    `).run(usStudyId, usStudyVisit.patientId, usStudyVisit.visitId, now, now);

    const radiographer = await request('GET', '/api/imaging/pending?modality=US,CT,XR', {
      role: 'radiographer',
      user: 'rad-queue'
    });
    assert.deepEqual(radiographer.body.map((item) => item.modality).sort(), ['CT', 'XR']);

    const sonographer = await request('GET', '/api/imaging/pending?modality=CT,US', {
      role: 'sonographer',
      user: 'sono-queue'
    });
    assert.deepEqual(sonographer.body.map((item) => item.modality), ['US']);

    const studies = await request('GET', '/api/imaging/studies', {
      role: 'sonographer',
      user: 'sono-queue'
    });
    assert.deepEqual(studies.body.map((item) => item.id), [usStudyId]);
  });

  await t.test('radiologist reports require structured sections and release with authenticated signature attribution', async () => {
    const visit = await createPatientEncounter('Radiology');
    const studyId = nextId('IMG');
    const now = new Date().toISOString();
    await db.prepare(`
      INSERT INTO imaging_studies (
        id, patient_id, visit_id, modality, study_description, status, created_at, updated_at
      ) VALUES (?, ?, ?, 'XR', 'Chest X-ray 2-view', 'Acquired', ?, ?)
    `).run(studyId, visit.patientId, visit.visitId, now, now);

    const upload = await uploadRequest('/api/imaging/studies/' + encodeURIComponent(studyId) + '/files', {
      role: 'radiographer', user: 'radiographer-1',
      filename: 'chest.png',
      content: Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.from('image test bytes')]),
      mimeType: 'image/png'
    });
    assert.equal(upload.status, 201);
    assert.equal(upload.body.filename, 'chest.png');

    const missingSections = await request('POST', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/reports', {
      role: 'radiologist',
      user: 'radiologist-1',
      body: { findings: 'No acute finding.', impression: 'Normal chest.' }
    });
    assert.equal(missingSections.status, 400);
    assert.equal(missingSections.body.error, 'report_sections_required');

    const released = await request('POST', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/reports', {
      role: 'radiologist',
      user: 'radiologist-1',
      body: {
        clinicalHistory: 'Cough for three days.',
        technique: 'PA and lateral chest radiographs.',
        findings: 'Lungs are clear. Cardiomediastinal silhouette is within normal limits.',
        impression: 'No acute cardiopulmonary abnormality.',
        release: true
      }
    });
    assert.equal(released.status, 201);
    assert.equal(released.body.signedById, 'radiologist-1');
    assert.equal(released.body.signedByName, 'Test radiologist');
    assert.ok(released.body.signedAt);
    assert.equal(released.body.clinicalHistory, 'Cough for three days.');
    assert.equal((await db.prepare('SELECT status FROM imaging_studies WHERE id = ?').get(studyId)).status, 'Released');
    assert.equal((await db.prepare('SELECT status FROM encounters WHERE visit_id = ?').get(visit.visitId)).status, 'Completed');

    const detail = await request('GET', '/api/imaging/studies/' + encodeURIComponent(studyId), {
      role: 'radiologist',
      user: 'radiologist-1'
    });
    assert.equal(detail.body.study.patientName, 'Test patient ' + visit.patientId);
    assert.equal(detail.body.reports[0].signedByName, 'Test radiologist');
    assert.equal(detail.body.files[0].filename, 'chest.png');

    const lockedUpload = await uploadRequest('/api/imaging/studies/' + encodeURIComponent(studyId) + '/files', {
      user: 'radiologist-1',
      filename: 'after-release.png',
      content: 'not allowed after release',
      mimeType: 'image/png'
    });
    assert.equal(lockedUpload.status, 409);

    const lockedAmendment = await request('POST', '/api/imaging/studies/' + encodeURIComponent(studyId) + '/reports', {
      role: 'radiologist',
      user: 'radiologist-1',
      body: {
        clinicalHistory: 'Cough.',
        technique: 'PA and lateral.',
        findings: 'Updated finding.',
        impression: 'Updated impression.',
        amendedReason: 'Correction'
      }
    });
    assert.equal(lockedAmendment.status, 409);
  });

  await t.test('overdue critical alerts notify assigned clinicians and lab staff once', async () => {
    const doctorId = await createStaff('doctor', 'Escalation Doctor');
    await createStaff('scientist', 'Escalation Scientist');
    await createStaff('admin', 'Escalation Admin');
    const visit = await createPatientEncounter('Laboratory');
    const alertId = nextId('CRIT');
    const createdAt = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    await db.prepare(`
      INSERT INTO critical_alerts (
        id, order_id, patient_id, patient_name, visit_id, panel, test,
        result_value, result_unit, result_flag, requesting_staff_id,
        requesting_name, created_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(
      alertId, nextId('ORD'), visit.patientId, 'Escalation patient', visit.visitId,
      'Electrolytes', 'Potassium', '6.8', 'mmol/L', 'HH',
      doctorId, 'Escalation Doctor', createdAt
    );

    const firstRead = await request('GET', '/api/critical-alerts', { role: 'scientist' });
    const escalated = firstRead.body.find((alert) => alert.id === alertId);
    assert.ok(escalated.escalationNotifiedAt);
    assert.equal(escalated.overdue, true);

    const notifications = await db.prepare(`
      SELECT staff_name, title
      FROM notifications
      WHERE kind = 'critical_alert_escalation' AND meta_json LIKE ?
    `).all('%' + alertId + '%');
    assert.deepEqual(notifications.map((item) => item.staff_name).sort(), [
      'Escalation Admin',
      'Escalation Doctor',
      'Escalation Scientist'
    ]);

    await request('GET', '/api/critical-alerts', { role: 'scientist' });
    const repeatedNotifications = await db.prepare(`
      SELECT id FROM notifications
      WHERE kind = 'critical_alert_escalation' AND meta_json LIKE ?
    `).all('%' + alertId + '%');
    assert.equal(repeatedNotifications.length, 3);
  });

  await t.test('critical alert actions and changed results refresh the follow-up workflow', async () => {
    const doctorId = await createStaff('doctor', 'Critical Follow-up Doctor');
    const alternateDoctorId = await createStaff('doctor', 'Critical Follow-up Alternate');
    const visit = await createPatientEncounter('Laboratory');
    const opts = {
      id: nextId('ORD'),
      patientId: visit.patientId,
      encounterId: visit.visitId,
      specimenId: 'SP-' + visit.visitId,
      item: 'Electrolytes',
      results: {
        Potassium: {
          value: '6.5', unit: 'mmol/L', flag: 'HH', manualCritical: true,
          manualCriticalReason: 'Patient symptomatic'
        }
      }
    };
    const actor = { user: { id: 'test-scientist', name: 'Test scientist', role: 'scientist' } };

    await createCriticalAlert(actor, opts);
    let rows = await db.prepare('SELECT * FROM critical_alerts WHERE order_id=?').all(opts.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'pending');
    assert.ok([doctorId, alternateDoctorId].includes(rows[0].requesting_staff_id));
    assert.equal(rows[0].critical_reason, 'Patient symptomatic');

    const initialDoctorId = rows[0].requesting_staff_id;
    const reassignmentId = initialDoctorId === doctorId ? alternateDoctorId : doctorId;
    const assigned = await request('POST', '/api/critical-alerts/' + rows[0].id + '/assign', {
      role: 'scientist',
      body: { staffId: reassignmentId }
    });
    assert.equal(assigned.status, 200);
    const duplicateAssignment = await request('POST', '/api/critical-alerts/' + rows[0].id + '/assign', {
      role: 'scientist',
      body: { staffId: reassignmentId }
    });
    assert.equal(duplicateAssignment.status, 409);

    const contacted = await request('POST', '/api/critical-alerts/' + rows[0].id + '/contact', {
      role: 'scientist',
      body: { method: 'phone', note: 'Spoke with the requesting clinician and read back the result.' }
    });
    assert.equal(contacted.status, 200);

    const missingNote = await request('POST', '/api/critical-alerts/' + rows[0].id + '/acknowledge', {
      role: 'doctor',
      user: reassignmentId,
      body: { note: '  ' }
    });
    assert.equal(missingNote.status, 400);
    const acknowledged = await request('POST', '/api/critical-alerts/' + rows[0].id + '/acknowledge', {
      role: 'doctor',
      user: reassignmentId,
      body: { note: 'Reviewed; patient assessed and treatment initiated.' }
    });
    assert.equal(acknowledged.status, 200);
    const acknowledgedRow = await db.prepare('SELECT * FROM critical_alerts WHERE id=?').get(rows[0].id);
    assert.equal(acknowledgedRow.acknowledgement_note, 'Reviewed; patient assessed and treatment initiated.');

    const doctorSummary = await request('GET', '/api/critical-alerts/summary', {
      role: 'doctor',
      user: reassignmentId
    });
    assert.equal(doctorSummary.body.unacknowledged, 0);

    const repeated = await createCriticalAlert(actor, opts);
    assert.equal(repeated.skipped, 1);
    assert.equal(repeated.created, 0);

    const changedOpts = {
      ...opts,
      requestedByStaffId: doctorId,
      results: {
        Potassium: {
          value: '7.1', unit: 'mmol/L', flag: 'HH', manualCritical: true,
          manualCriticalReason: 'Patient symptomatic'
        }
      }
    };
    const newAlert = await createCriticalAlert(actor, changedOpts);
    assert.equal(newAlert.created, 1);
    rows = await db.prepare('SELECT * FROM critical_alerts WHERE order_id=? ORDER BY created_at').all(opts.id);
    assert.equal(rows.length, 2);
    const changedAlert = rows.find(row => row.result_value === '7.1');
    assert.ok(changedAlert);
    assert.equal(changedAlert.status, 'pending');
    assert.equal(changedAlert.requesting_staff_id, doctorId);
    const doctorPendingSummary = await request('GET', '/api/critical-alerts/summary', {
      role: 'doctor',
      user: reassignmentId
    });
    assert.equal(doctorPendingSummary.body.unacknowledged, 1);

    await db.prepare(`
      UPDATE critical_alerts SET escalation_notified_at=?, contacted_at=?, contact_note=?
      WHERE id=?
    `).run(new Date().toISOString(), new Date().toISOString(), 'Old value called in', changedAlert.id);
    const refreshed = await createCriticalAlert(actor, {
      ...changedOpts,
      results: {
        Potassium: {
          value: '7.2', unit: 'mmol/L', flag: 'HH', manualCritical: true,
          manualCriticalReason: 'Patient symptomatic'
        }
      }
    });
    assert.equal(refreshed.updated, 1);
    const latest = await db.prepare('SELECT * FROM critical_alerts WHERE id=?').get(changedAlert.id);
    assert.equal(latest.result_value, '7.2');
    assert.equal(latest.escalation_notified_at, null);
    assert.equal(latest.contacted_at, null);
    assert.equal(latest.contact_note, null);
    assert.equal(latest.critical_reason, 'Patient symptomatic');

    const corrected = await createCriticalAlert(actor, {
      ...changedOpts,
      results: { Potassium: { value: '5.2', unit: 'mmol/L', flag: 'H' } }
    });
    assert.equal(corrected.superseded, 1);
    const correctedAlert = await db.prepare('SELECT * FROM critical_alerts WHERE id=?').get(changedAlert.id);
    assert.equal(correctedAlert.is_active, 0);
    const rejectedSupersededAction = await request('POST', '/api/critical-alerts/' + changedAlert.id + '/acknowledge', {
      role: 'doctor',
      user: doctorId,
      body: { note: 'This alert was superseded.' }
    });
    assert.equal(rejectedSupersededAction.status, 409);
    const finalDoctorSummary = await request('GET', '/api/critical-alerts/summary', {
      role: 'doctor',
      user: doctorId
    });
    assert.equal(finalDoctorSummary.body.unacknowledged, 0);

    await db.prepare("UPDATE staff SET status='inactive' WHERE role='doctor'").run();
    try {
      const noDoctorOpts = { ...opts, id: nextId('ORD') };
      await createCriticalAlert(actor, noDoctorOpts);
      const unassigned = await db.prepare(
        'SELECT status, requesting_staff_id FROM critical_alerts WHERE order_id=?'
      ).get(noDoctorOpts.id);
      assert.equal(unassigned.status, 'unassigned');
      assert.equal(unassigned.requesting_staff_id, null);
    } finally {
      await db.prepare("UPDATE staff SET status='active' WHERE role='doctor'").run();
    }
  });

  await t.test('pharmacist role can access the pharmacy API and page configuration', async () => {
    const pending = await request('GET', '/api/pharmacy/pending', { role: 'pharmacist' });
    assert.equal(pending.status, 200);
    assert.ok(Array.isArray(pending.body));

    const authConfig = fs.readFileSync(path.join(__dirname, '..', '..', 'shared', 'labcore-auth.js'), 'utf8');
    const pharmacyPage = fs.readFileSync(path.join(__dirname, '..', '..', 'pharmacy.html'), 'utf8');
    const staffRoute = fs.readFileSync(path.join(__dirname, '..', 'routes', 'staff.js'), 'utf8');
    assert.match(authConfig, /pharmacist:\s*\{[\s\S]*?'pharmacy\.html'/);
    assert.match(pharmacyPage, /ALLOWED_ROLES\s*=\s*\[[^\]]*'pharmacist'/);
    // v8.5: pharmacist is legacy-only, flagged for reassignment, not assignable
    assert.doesNotMatch(staffRoute, /ALLOWED_ROLES[\s\S]{0,200}'pharmacist'/);
    assert.match(staffRoute, /legacyRole/);
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
  await db.close();
  for (const suffix of ['', '-shm', '-wal']) {
    const file = databasePath + suffix;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  if (fs.existsSync(process.env.IMAGING_DISK_ROOT)) {
    fs.rmSync(process.env.IMAGING_DISK_ROOT, { recursive: true, force: true });
  }
  fs.rmdirSync(tempDir);
});


test('stock requests: staff raise them, only the admin sees all and decides', async () => {
  const mine = await request('POST', '/api/stock-requests', { role: 'scientist', user: 'sci-1', body: { itemName: 'EDTA tubes', quantity: 200, unit: 'pcs', note: 'running low' } });
  assert.equal(mine.status, 201);
  assert.equal(mine.body.department, 'Laboratory');
  assert.equal(mine.body.status, 'pending');
  const other = await request('POST', '/api/stock-requests', { role: 'sonographer', user: 'son-1', body: { itemName: 'Ultrasound gel', quantity: 5, urgency: 'urgent' } });
  assert.equal(other.status, 201);
  assert.equal(other.body.department, 'Sonography');

  const bad = await request('POST', '/api/stock-requests', { role: 'scientist', user: 'sci-1', body: { itemName: '', quantity: 1 } });
  assert.equal(bad.status, 400);
  const zero = await request('POST', '/api/stock-requests', { role: 'scientist', user: 'sci-1', body: { itemName: 'Gloves', quantity: 0 } });
  assert.equal(zero.status, 400);

  const scientistView = await request('GET', '/api/stock-requests', { role: 'scientist', user: 'sci-1' });
  assert.equal(scientistView.status, 200);
  assert.ok(scientistView.body.every(r => r.department === 'Laboratory')); // v8.1 department-wide, own dept only
  assert.ok(!scientistView.body.some(r => r.itemName === 'Ultrasound gel'));
  const adminView = await request('GET', '/api/stock-requests', { role: 'admin' });
  assert.ok(adminView.body.some(r => r.itemName === 'EDTA tubes') && adminView.body.some(r => r.itemName === 'Ultrasound gel'));
  assert.ok((await request('GET', '/api/stock-requests/summary', { role: 'admin' })).body.pending >= 2);

  assert.equal((await request('PATCH', '/api/stock-requests/' + mine.body.id, { role: 'scientist', user: 'sci-1', body: { status: 'approved' } })).status, 403);
  assert.equal((await request('PATCH', '/api/stock-requests/' + mine.body.id, { role: 'admin', body: { status: 'fulfilled' } })).status, 409);
  const approved = await request('PATCH', '/api/stock-requests/' + mine.body.id, { role: 'admin', body: { status: 'approved' } });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, 'approved');
  // v6: fulfilling deducts server-side stock, so seed enough EDTA tubes first
  // (and check the insufficient-stock block before seeding).
  const short = await request('PATCH', '/api/stock-requests/' + mine.body.id, { role: 'admin', body: { status: 'fulfilled' } });
  assert.equal(short.status, 409);
  assert.equal(short.body.error, 'insufficient_stock');
  const nowIso = new Date().toISOString();
  await db.prepare(`INSERT INTO stock_items
    (id, department, name, name_key, batch_number, batch_key, expiry_date, quantity, unit, min_level, active, created_at, updated_at)
    VALUES ('STK-TEST-EDTA', 'Laboratory', 'EDTA tubes', 'edta tubes', NULL, '', NULL, 250, 'pcs', 20, 1, ?, ?)`)
    .run(nowIso, nowIso);
  const done = await request('PATCH', '/api/stock-requests/' + mine.body.id, { role: 'admin', body: { status: 'fulfilled' } });
  assert.equal(done.body.status, 'fulfilled');
  const remaining = await db.prepare("SELECT quantity FROM stock_items WHERE id = 'STK-TEST-EDTA'").get();
  assert.equal(Number(remaining.quantity), 50);
  assert.equal((await request('GET', '/api/stock-requests', { role: 'receptionist' })).status, 403);
});
