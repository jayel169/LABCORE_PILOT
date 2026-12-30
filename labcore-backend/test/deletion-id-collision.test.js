// Deletion rules + patient/visit/order ID collisions + stale-save protection
// (ported 2026-12-24 from the updated test kit into the real backend).
//
// - Validated results cannot be deleted by default (server-enforced), a
//   minimum reason length applies, second-person/second-admin and
//   paid-visit rules are honoured, and rejecting a patient deletion
//   restores the patient's previous status.
// - If two computers generate the same patient/visit/order number, the
//   server renumbers the newcomer instead of overwriting the original.
// - A stale browser save cannot resurrect deleted records or drop
//   validated work it left out.
// - Personal analytics counts registrations; revenue analytics stay
//   admin/billing only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-delid-'));
process.env.DB_PATH = path.join(tempDir, 'delid.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
delete process.env.DATABASE_URL;
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');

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
        name: req.get('x-test-name') || 'Test ' + role,
        role
      };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next()
        : res.status(403).json({ error: 'Forbidden' });
    }
  }
};

const app = express();
app.use(express.json());
app.use('/api/patients', require('../routes/patients'));
app.use('/api/deletion-requests', require('../routes/deletion-requests'));
app.use('/api/analytics', require('../routes/analytics'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server;
let baseUrl;
async function request(method, route, { role = 'admin', user, name, body } = {}) {
  const headers = { 'content-type': 'application/json', 'x-test-role': role };
  if (user) headers['x-test-user'] = user;
  if (name) headers['x-test-name'] = name;
  const response = await fetch(baseUrl + route, {
    method,
    headers,
    body: body == null ? undefined : JSON.stringify(body)
  });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) { /* non-JSON */ }
  return { status: response.status, body: parsed };
}

const today = new Date().toISOString().slice(0, 10);
function patientPayload(id, fullName, createdAt, visitId, orderId, extra = {}) {
  return Object.assign({
    id, fullName, createdAt, dob: '1990-01-01', sex: 'Female',
    mobile: '0244000000', paymentType: 'Self-Pay', status: 'active',
    encounters: [{
      visitId, createdAt, date: today, service: 'Laboratory', department: 'Laboratory',
      priority: 'Routine', status: 'Waiting', locationType: 'Outpatient', billing: [],
      orders: [{ id: orderId, type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' }]
    }]
  }, extra);
}
async function setFacility(settings) {
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES ('facility', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(JSON.stringify(settings));
}

test('deletion rules, ID collisions, stale saves, analytics roles', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';

  try {
    // ---- ID collisions: same numbers, different person ----
    let r = await request('POST', '/patients', {
      role: 'receptionist', user: 'rec-1', name: 'Reception One',
      body: patientPayload('PAT-1001', 'Alice Demo', '2026-12-24T08:00:00.000Z', 'VIS-1001', 'ORD-1001')
    });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    assert.deepEqual(r.body.renamed, []);

    r = await request('POST', '/patients', {
      role: 'receptionist', user: 'rec-1', name: 'Reception One',
      body: patientPayload('PAT-1001', 'Bob Demo', '2026-12-24T08:05:00.000Z', 'VIS-1001', 'ORD-1001')
    });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    assert.ok(r.body.renamed.some(x => x.type === 'patient' && x.from === 'PAT-1001' && x.to === 'PAT-1002'),
      'patient renumbered: ' + JSON.stringify(r.body.renamed));
    assert.ok(r.body.renamed.some(x => x.type === 'visit' && x.from === 'VIS-1001' && x.to === 'VIS-1002'),
      'visit renumbered: ' + JSON.stringify(r.body.renamed));

    r = await request('GET', '/patients/PAT-1001');
    assert.equal(r.body.fullName, 'Alice Demo', 'original patient not overwritten');
    r = await request('GET', '/patients/PAT-1002');
    assert.equal(r.body.fullName, 'Bob Demo');
    assert.equal(r.body.encounters[0].visitId, 'VIS-1002');
    assert.equal(r.body.encounters[0].orders[0].id, 'ORD-1002', 'order renumbered too');

    // ---- Deletion rules: validated protected by default ----
    await db.prepare(
      "UPDATE orders SET status = 'Validated', result_status = 'Validated', validated_at = ? WHERE id = 'ORD-1001'"
    ).run(new Date().toISOString());

    r = await request('POST', '/deletion-requests', {
      body: { entityType: 'order', entityId: 'ORD-1001', patientId: 'PAT-1001', visitId: 'VIS-1001',
        requestType: 'Delete order', reason: 'Duplicate order entered in error' }
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'validated_result_protected');

    r = await request('DELETE', '/patients/PAT-1001', {
      body: { reason: 'Registered in error, please remove' }
    });
    assert.equal(r.status, 409, 'patient holding validated result protected');
    assert.equal(r.body.error, 'validated_result_protected');

    // Minimum reason length (default 10) on an unvalidated order.
    r = await request('POST', '/deletion-requests', {
      body: { entityType: 'order', entityId: 'ORD-1002', patientId: 'PAT-1002', visitId: 'VIS-1002',
        requestType: 'Delete order', reason: 'oops' }
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'reason_too_short');

    // ---- Paid-visit block + second-admin approval ----
    await setFacility({ delValidated: 'second_admin', delSecondPerson: true, delMinReason: 5, delBlockPaid: true });
    const encRow = await db.prepare("SELECT data_json FROM encounters WHERE visit_id = 'VIS-1001'").get();
    const encData = JSON.parse(encRow.data_json || '{}');
    encData.amountPaid = 60;
    await db.prepare("UPDATE encounters SET data_json = ? WHERE visit_id = 'VIS-1001'")
      .run(JSON.stringify(encData));

    r = await request('POST', '/deletion-requests', {
      body: { entityType: 'encounter', entityId: 'VIS-1001', patientId: 'PAT-1001', visitId: 'VIS-1001',
        requestType: 'Delete visit', reason: 'Wrong visit created' }
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'paid_visit_protected');

    await setFacility({ delValidated: 'second_admin', delSecondPerson: true, delMinReason: 5, delBlockPaid: false });
    r = await request('POST', '/deletion-requests', {
      user: 'admin-1', name: 'Admin One',
      body: { entityType: 'order', entityId: 'ORD-1001', patientId: 'PAT-1001', visitId: 'VIS-1001',
        requestType: 'Delete order', reason: 'Duplicate validated order' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
    const drqId = r.body.id || r.body.requestId;
    assert.ok(drqId, 'deletion request id returned');

    // Listing shows it blocked for the requester (second person required).
    r = await request('GET', '/deletion-requests', { user: 'admin-1', name: 'Admin One' });
    assert.equal(r.status, 200);
    const listed = (r.body.requests || r.body || []).find(x => x.id === drqId);
    assert.ok(listed && listed.blocked, 'blocked reason listed for requester');

    r = await request('POST', '/deletion-requests/' + drqId + '/approve', {
      user: 'admin-1', name: 'Admin One', body: {}
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'second_admin_required');

    r = await request('POST', '/deletion-requests/' + drqId + '/approve', {
      user: 'admin-2', name: 'Admin Two', body: {}
    });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    const deletedOrder = await db.prepare("SELECT status, deleted_at FROM orders WHERE id = 'ORD-1001'").get();
    assert.equal(deletedOrder.status, 'deleted');
    assert.ok(deletedOrder.deleted_at, 'deleted_at stamped');

    // ---- Stale save cannot resurrect the deleted order ----
    r = await request('POST', '/patients', {
      role: 'receptionist', user: 'rec-1', name: 'Reception One',
      body: patientPayload('PAT-1001', 'Alice Demo', '2026-12-24T08:00:00.000Z', 'VIS-1001', 'ORD-1001')
    });
    assert.equal(r.status, 200);
    r = await request('GET', '/patients/PAT-1001');
    const aliceOrder = r.body.encounters[0].orders.find(o => o.id === 'ORD-1001');
    assert.ok(aliceOrder, 'deleted order still present');
    assert.equal(String(aliceOrder.status).toLowerCase(), 'deleted', 'stale save did not resurrect order');

    // ---- Stale save cannot drop validated work it omitted ----
    r = await request('POST', '/patients', {
      role: 'receptionist', user: 'rec-1', name: 'Reception One',
      body: patientPayload('PAT-2001', 'Carol Demo', '2026-12-24T09:00:00.000Z', 'VIS-2001', 'ORD-2001')
    });
    assert.equal(r.status, 200);
    await db.prepare(
      "UPDATE orders SET status = 'Validated', result_status = 'Validated', validated_at = ? WHERE id = 'ORD-2001'"
    ).run(new Date().toISOString());
    const stale = patientPayload('PAT-2001', 'Carol Demo', '2026-12-24T09:00:00.000Z', 'VIS-2001', 'ORD-2001');
    stale.encounters[0].orders = [];
    r = await request('POST', '/patients', { role: 'receptionist', user: 'rec-1', body: stale });
    assert.equal(r.status, 200);
    const kept = await db.prepare("SELECT status FROM orders WHERE id = 'ORD-2001'").get();
    assert.ok(kept && kept.status === 'Validated', 'validated order preserved after stale save');

    // ---- Rejecting a patient deletion restores previous status ----
    r = await request('POST', '/patients', {
      role: 'receptionist', user: 'rec-1', name: 'Reception One',
      body: patientPayload('PAT-3001', 'Dave Demo', '2026-12-24T10:00:00.000Z', 'VIS-3001', 'ORD-3001')
    });
    assert.equal(r.status, 200);
    r = await request('DELETE', '/patients/PAT-3001', {
      role: 'receptionist', user: 'rec-1', body: { reason: 'Duplicate registration' }
    });
    assert.equal(r.status, 202, JSON.stringify(r.body).slice(0, 300));
    let prow = await db.prepare("SELECT status FROM patients WHERE id = 'PAT-3001'").get();
    assert.equal(prow.status, 'pending_deletion');
    const patientDrq = await db.prepare(
      "SELECT id FROM deletion_requests WHERE entity_type = 'patient' AND entity_id = 'PAT-3001' AND status = 'pending'"
    ).get();
    r = await request('POST', '/deletion-requests/' + patientDrq.id + '/reject', {
      user: 'admin-2', name: 'Admin Two', body: { note: 'Keep this record' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    prow = await db.prepare("SELECT status FROM patients WHERE id = 'PAT-3001'").get();
    assert.equal(prow.status, 'active', 'previous status restored on reject');

    // ---- Analytics: registrations counted; revenue admin/billing only ----
    r = await request('GET', '/analytics/me?from=' + today + '&to=' + today, {
      role: 'receptionist', user: 'rec-1', name: 'Reception One'
    });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
    assert.ok(r.body.totals.patientsRegistered >= 3,
      'registrations counted: ' + JSON.stringify(r.body.totals));

    r = await request('GET', '/analytics/logistics?from=' + today + '&to=' + today, {
      role: 'scientist', user: 'sci-1', name: 'Scientist One'
    });
    assert.equal(r.status, 200, 'v8.9.18 scientist sees own-department logistics');
    assert.deepEqual(r.body.scope.departments, ['Laboratory']);
    assert.equal(JSON.stringify(r.body).includes('totalBilled'), false, 'no money for scientist');
    r = await request('GET', '/analytics/logistics?from=' + today + '&to=' + today, {
      role: 'billing', user: 'bill-1', name: 'Billing One'
    });
    assert.notEqual(r.status, 403, 'billing allowed revenue analytics');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
