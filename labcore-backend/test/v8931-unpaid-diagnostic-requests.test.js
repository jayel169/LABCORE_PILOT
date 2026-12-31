// v8.9.31 — Jacob: "We said if the payment hasn't been made, the
// diagnostic request should show the requests, why now" + "But we had
// this in the previous [version]".
//
// v8.9.29 -> v8.9.30 diff audit: no unpaid filter was added to
// Diagnostic Requests; admin/receptionist saw unpaid lab/X-ray/scan
// in both. The visibility gaps were role-dependent and older:
//   * /imaging/studies/all + /imaging/pending 403 for the lab
//     scientist, so imaging requests vanished for that role;
//   * pending ?all=1 only widened for admin/doctor/receptionist, so
//     radiographer never saw scans and sonographer never saw X-rays;
//   * studies/all hid other-modality and another performer's studies;
//   * page-access mapped /imaging to imaging pages only, so a
//     ticked-sidebar user with only requests.html got 403s;
//   * part-paid visits were labelled "Unpaid", and visits past the
//     payment-status batch cap (200) were labelled "Paid".
// Fix pinned here: status-only GET /encounters/diagnostic-imaging
// for every role, paymentState paid/partial/unpaid, batch cap 500,
// page-access allows requests.html imaging list reads. Payment
// gates on starting work are unchanged.
//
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

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8931-unpaid-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8931-unpaid.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';
process.env.JWT_SECRET = 'test-only-secret-0123456789abcdef0123456789';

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
app.use('/api/billing', require('../routes/billing'));
app.use('/api/imaging', require('../routes/imaging'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500)
    .json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
const today = new Date().toISOString().slice(0, 10);
const now = new Date().toISOString();

async function request(method, route, { role = 'admin', body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, text };
}

async function seedVisit(pid, vid, name, service, orders, billed, paid) {
  const enc = {
    visitId: vid, patientId: pid, date: today, service, department: service,
    status: 'Waiting', createdAt: now, registeredBy: 'Demo Receptionist',
    amountPaid: paid, ledgerManaged: true,
    paymentStatus: paid >= billed ? 'paid' : (paid > 0 ? 'partial' : 'unpaid'),
    orders,
    billing: orders.map(o => ({ item: o.item, amount: billed / orders.length, department: service }))
  };
  await db.prepare('INSERT INTO patients (id, full_name, sex, mobile, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?,?)')
    .run(pid, name, 'Female', '0244000000', 'active', now, now,
      JSON.stringify({ id: pid, fullName: name, sex: 'Female', encounters: [enc] }));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, date, service, department, consultant, status, created_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(vid, pid, today, service, service, null, 'Waiting', now, JSON.stringify(enc));
  for (const o of orders) {
    await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, result_status, ordered_at, data_json) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(o.id, vid, pid, o.type, o.item, 'Routine', o.status || 'Pending',
        'Awaiting Results', now, JSON.stringify(o));
  }
}

test('unpaid/partial diagnostic requests stay visible with clear payment state, every role', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    await seedVisit('PAT-U', 'VIS-U', 'Unpaid Demo Patient', 'Laboratory', [
      { id: 'ORD-U-LAB', type: 'Laboratory', item: 'Full Blood Count', status: 'Pending' },
      { id: 'ORD-U-XR', type: 'Radiology', item: 'Chest X-ray PA', status: 'Pending' },
      { id: 'ORD-U-US', type: 'Sonography', item: 'Abdominal Ultrasound', status: 'Pending' }
    ], 300, 0);
    await seedVisit('PAT-P', 'VIS-P', 'Partial Demo Patient', 'Laboratory', [
      { id: 'ORD-P-LAB', type: 'Laboratory', item: 'Malaria RDT', status: 'Pending' },
      { id: 'ORD-P-US', type: 'Sonography', item: 'Pelvic Ultrasound', status: 'Pending' }
    ], 200, 50);
    await seedVisit('PAT-OK', 'VIS-OK', 'Paid Demo Patient', 'Laboratory', [
      { id: 'ORD-OK-LAB', type: 'Laboratory', item: 'Urinalysis', status: 'Pending' }
    ], 80, 80);

    for (const role of ['admin', 'receptionist', 'scientist', 'radiographer', 'radiologist', 'sonographer']) {
      const lab = await request('GET', '/encounters?type=Laboratory&limit=2000', { role });
      assert.equal(lab.status, 200, role + ' lab list');
      const labNames = lab.body.map(o => o.patientName);
      assert.ok(labNames.includes('Unpaid Demo Patient'), role + ' sees unpaid lab');
      assert.ok(labNames.includes('Partial Demo Patient'), role + ' sees part-paid lab');

      const img = await request('GET', '/encounters/diagnostic-imaging?limit=2000', { role });
      assert.equal(img.status, 200, role + ' imaging summary: ' + img.text.slice(0, 200));
      const items = img.body.map(x => x.item + '|' + x.paymentState);
      assert.ok(items.includes('Chest X-ray PA|unpaid'), role + ' sees unpaid X-ray: ' + items);
      assert.ok(items.includes('Abdominal Ultrasound|unpaid'), role + ' sees unpaid scan: ' + items);
      assert.ok(items.includes('Pelvic Ultrasound|partial'), role + ' sees part-paid scan: ' + items);
      // Status only: no amounts, gallery or report text leak.
      assert.ok(!/balance|amountPaid|gallery|currentReport/.test(img.text),
        role + ' summary is status-only');
    }

    // Payment state is explicit; part-paid is not "unpaid", unpaid not ok.
    const ps = await request('POST', '/billing/visits/payment-status', {
      role: 'scientist', body: { visitIds: ['VIS-U', 'VIS-P', 'VIS-OK'] }
    });
    assert.equal(ps.status, 200, ps.text.slice(0, 200));
    assert.equal(ps.body['VIS-U'].paymentState, 'unpaid');
    assert.equal(ps.body['VIS-U'].ok, false, 'unpaid work still blocked');
    assert.equal(ps.body['VIS-P'].paymentState, 'partial');
    assert.equal(ps.body['VIS-P'].ok, false, 'part-paid work still blocked');
    assert.equal(ps.body['VIS-OK'].paymentState, 'paid');
    assert.equal(ps.body['VIS-OK'].ok, true);

    // Batch cap covers the page chunk (500): visit 250 is not dropped.
    const many = Array.from({ length: 300 }, (_, i) => 'VIS-U');
    const big = await request('POST', '/billing/visits/payment-status', {
      role: 'admin', body: { visitIds: many.concat(['VIS-P']) }
    });
    assert.equal(big.body['VIS-P'].paymentState, 'partial');

    // Pending ?all=1 now widens for radiographer/sonographer too
    // (Diagnostic Requests), while modality worklists stay filtered.
    const radgAll = await request('GET', '/imaging/pending?all=1', { role: 'radiographer' });
    assert.ok(radgAll.body.some(x => x.studyName === 'Abdominal Ultrasound'),
      'radiographer sees scan on Diagnostic Requests');
    assert.ok(radgAll.body.every(x => x.paymentState), 'pending rows carry paymentState');
    const radgWork = await request('GET', '/imaging/pending?modality=XR', { role: 'radiographer' });
    assert.ok(!radgWork.body.some(x => x.studyName === 'Abdominal Ultrasound'),
      'radiographer worklist stays own-modality');

    // Page-access: ticking requests.html allows imaging list reads.
    const { ruleFor } = require('../middleware/page-access');
    const rule = ruleFor('GET', '/imaging/pending');
    assert.ok(rule.pages.includes('requests.html'), 'requests tick opens pending list');
    assert.ok(ruleFor('GET', '/imaging/studies/all').pages.includes('requests.html'));
    assert.ok(!ruleFor('POST', '/imaging/studies').pages.includes('requests.html'),
      'imaging writes stay imaging-page only');

    // Page wiring: summary endpoint + clear pills, no Paid-by-default.
    const page = read('requests.html');
    assert.ok(page.includes('/encounters/diagnostic-imaging'), 'page uses summary');
    assert.ok(page.includes('Part paid — balance due'), 'part-paid pill');
    assert.ok(page.includes('Payment status unknown'), 'unknown pill, never guessed Paid');
    assert.ok(page.includes("payState === 'unpaid'"), 'unpaid pill from state');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
