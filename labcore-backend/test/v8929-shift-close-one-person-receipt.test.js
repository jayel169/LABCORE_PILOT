// v8.9.29 — Jacob: end-of-day must allow a custom start/end
// date+time (night shift crossing midnight, not login/morning),
// and normal receipt printing is for one person only. The explicit
// two-different-patients-on-one-A4 option remains.
// Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
require('express-async-errors');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8929-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8929.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: 'test-' + role, name: 'Test ' + role + ' (Demo)', role };
      next();
    }
  })
};
const app = express();
app.use(express.json());
app.use('/api/golive', require('../routes/golive'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.error || 'server_error', message: err.message });
});
let server; let baseUrl;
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
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const dayOffset = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

test('version bumped to 8.9.36 and shift-close UI is explicit', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.49'));
  assert.ok(read('day-close.html').includes('?v=8.9.49'));
  const page = read('day-close.html');
  assert.ok(page.includes('does <strong>not</strong> use your login time'));
  assert.ok(page.includes('id="periodStart"'));
  assert.ok(page.includes('id="periodEnd"'));
  assert.ok(page.includes('Africa/Accra'));
  assert.ok(page.includes('Preview totals'));
  assert.ok(page.includes('Optional: print two patients on one A4') === false);
  assert.ok(read('billing.html').includes('Optional: print two patients on one A4'));
  assert.ok(read('billing.html').includes('Print one-person receipt'));
});

test('night shift preview/close: exact period, breakdowns, overlap/gap, defaults', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    const d0 = dayOffset(-3); // shift starts 18:00
    const d1 = dayOffset(-2); // ends 06:00 next morning
    const start = d0 + 'T18:00';
    const end = d1 + 'T06:00';
    const now = new Date().toISOString();
    await db.prepare(
      'INSERT INTO patients (id, full_name, sex, mobile, status, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?,?)'
    ).run('PAT-8929-DEMO', 'Night Shift Patient (Demo)', 'Female', '0244000000', 'active', now, now, '{}');
    const enc = {
      visitId: 'VIS-8929-DEMO', patientId: 'PAT-8929-DEMO', date: d0,
      service: 'Mixed', billing: [
        { item: 'Full Blood Count (FBC)', amount: 100, category: 'labTests', department: 'Laboratory' },
        { item: 'Pelvic Ultrasound', amount: 50, category: 'sonography', department: 'Sonography' }
      ]
    };
    await db.prepare(
      'INSERT INTO encounters (visit_id, patient_id, date, service, department, status, created_at, data_json) VALUES (?,?,?,?,?,?,?,?)'
    ).run(enc.visitId, enc.patientId, d0, 'Mixed', 'Mixed', 'Completed', now, JSON.stringify(enc));

    const payments = [
      ['pay-before', 999, 'Cash', d0 + 'T17:59:00.000Z', 'Early User (Demo)'],
      ['pay-start', 100, 'Cash', d0 + 'T18:00:00.000Z', 'Test receptionist (Demo)'],
      ['pay-late', 50, 'Mobile Money', d0 + 'T23:30:00.000Z', 'Test receptionist (Demo)'],
      ['pay-after-midnight', 30, 'Cash', d1 + 'T00:30:00.000Z', 'Test receptionist (Demo)'],
      ['pay-at-end', 70, 'Cash', d1 + 'T06:00:00.000Z', 'Test receptionist (Demo)']
    ];
    for (const [id, amount, method, at, by] of payments) {
      await db.prepare(
        'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, reference, received_at, received_by, received_by_id, created_at, data_json, accounting_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
      ).run(id, enc.patientId, enc.visitId, amount, method, 'successful', id, at, by,
        by === 'Test receptionist (Demo)' ? 'test-receptionist' : null, at, '{}', at.slice(0, 10));
    }
    await db.prepare(
      'INSERT INTO refund_requests (id, patient_id, visit_id, kind, amount, method, reason, status, reviewed_by_id, reviewed_by_name, data_json, created_at, completed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run('ref-night', enc.patientId, enc.visitId, 'refund', 20, 'Cash',
      'Demo refund', 'completed', 'test-receptionist', 'Test receptionist (Demo)', '{}',
      d1 + 'T05:00:00.000Z', d1 + 'T05:00:00.000Z');
    for (const [no, amount, at, by] of [
      ['RCP-8929-BEFORE', 999, d0 + 'T17:59:00.000Z', 'Early User (Demo)'],
      ['RCP-8929-NIGHT', 130, d1 + 'T01:00:00.000Z', 'Test receptionist (Demo)'],
      ['RCP-8929-END', 70, d1 + 'T06:00:00.000Z', 'Test receptionist (Demo)']
    ]) {
      await db.prepare(
        'INSERT INTO receipts (receipt_number, patient_id, patient_name, visit_id, amount_paid, balance_remaining, payment_method, printed_at, printed_by, printed_by_id, data_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
      ).run(no, enc.patientId, 'Night Shift Patient (Demo)', enc.visitId,
        amount, 0, 'Cash', at, by,
        by === 'Test receptionist (Demo)' ? 'test-receptionist' : null, '{}');
    }

    let r = await request('GET',
      '/golive/day-close/preview?start=' + encodeURIComponent(start) +
      '&end=' + encodeURIComponent(end), { role: 'receptionist' });
    assert.equal(r.status, 200, r.text.slice(0, 400));
    assert.equal(r.body.period.timezone, 'Africa/Accra');
    assert.equal(r.body.period.startLocal, start);
    assert.equal(r.body.period.endLocal, end);
    assert.equal(r.body.totals.grossTotal, 180, 'before/end-exact payments excluded');
    assert.equal(r.body.totals.refundsTotal, 20);
    assert.equal(r.body.totals.expectedTotal, 160);
    assert.equal(r.body.totals.expected.cash, 110);
    assert.equal(r.body.totals.expected.momo, 50);
    assert.equal(r.body.totals.paymentCount, 3);
    assert.equal(r.body.totals.refundCount, 1);
    assert.equal(r.body.totals.receiptCount, 1);
    assert.equal(r.body.totals.receiptRows[0].receiptNumber, 'RCP-8929-NIGHT');
    const dept = Object.fromEntries(r.body.totals.byDepartment.map(d => [d.department, d]));
    assert.equal(dept.Laboratory.net, 106.67);
    assert.equal(dept.Sonography.net, 53.33);
    const users = Object.fromEntries(r.body.totals.byUser.map(u => [u.name, u]));
    // v8.9.40: all in-period money was collected by the receptionist.
    assert.equal(users['Test receptionist (Demo)'].gross, 180);
    assert.equal(users['Test receptionist (Demo)'].receiptCount, 1);
    assert.equal(users['Test receptionist (Demo)'].refunds, 20);
    assert.equal(users['Test receptionist (Demo)'].net, 160);
    assert.equal(r.body.canClose, true);

    // Invalid periods are plain 400s.
    r = await request('GET', '/golive/day-close/preview?start=' + end + '&end=' + start);
    assert.equal(r.status, 400);
    assert.match(r.body.message, /end date\/time must be after/);
    const future = new Date(Date.now() + 86400000).toISOString().slice(0, 16);
    r = await request('GET', '/golive/day-close/preview?start=' + start + '&end=' + future);
    assert.equal(r.status, 400);
    assert.match(r.body.message, /future/);

    // Close the night shift.
    r = await request('POST', '/golive/day-close', {
      role: 'receptionist',
      body: { periodStart: start, periodEnd: end, counted: { cash: 110, momo: 50 } }
    });
    assert.equal(r.status, 201, r.text.slice(0, 400));
    assert.equal(r.body.periodStartLocal, start);
    assert.equal(r.body.periodEndLocal, end);
    assert.equal(r.body.timezone, 'Africa/Accra');
    assert.equal(r.body.signedBy, 'Test receptionist (Demo)');
    assert.ok(r.body.signedAt);
    assert.equal(r.body.nextPeriodStartLocal, end);
    const firstCloseId = r.body.id;

    // Default preview now starts at last close end.
    r = await request('GET', '/golive/day-close/preview', { role: 'receptionist' });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.body.defaults.source, 'last_close_end');
    assert.equal(r.body.period.startLocal, end);
    assert.ok(r.body.totals.payments.some(p => p.id === 'pay-at-end'),
      'payment at exact end belongs to next period');

    // Overlap: preview warns; receptionist and admin-without-reason refused.
    r = await request('GET',
      '/golive/day-close/preview?start=' + encodeURIComponent(d0 + 'T20:00') +
      '&end=' + encodeURIComponent(d1 + 'T07:00'), { role: 'receptionist' });
    assert.equal(r.body.canClose, false);
    assert.ok(r.body.warnings.some(w => w.type === 'overlap'));
    r = await request('POST', '/golive/day-close', {
      role: 'receptionist',
      body: { periodStart: d0 + 'T20:00', periodEnd: d1 + 'T07:00',
        counted: { cash: 80, momo: 50 } }
    });
    assert.equal(r.status, 409);
    assert.match(r.body.message, /double-count/);
    r = await request('POST', '/golive/day-close', {
      role: 'admin',
      body: { periodStart: d0 + 'T20:00', periodEnd: d1 + 'T07:00',
        collectorId: 'test-receptionist',
        onBehalfReason: 'Receptionist already left',
        counted: { cash: 80, momo: 50 } }
    });
    assert.equal(r.status, 409, 'admin still needs override reason');
    r = await request('POST', '/golive/day-close', {
      role: 'admin',
      body: { periodStart: d0 + 'T20:00', periodEnd: d1 + 'T07:00',
        collectorId: 'test-receptionist',
        onBehalfReason: 'Receptionist already left',
        counted: { cash: 80, momo: 50 },
        overrideReason: 'Demo correction approved by owner' }
    });
    assert.equal(r.status, 201, r.text.slice(0, 400));
    assert.equal(r.body.override.reason, 'Demo correction approved by owner');
    const overrideId = r.body.id;
    const audit = await db.prepare(
      "SELECT event FROM audit_log WHERE event = 'day_close.overlap_override'").all();
    assert.ok(audit.length >= 1, 'overlap override audited');

    // Reopen by id (admin route), then gap warning after first close.
    r = await request('POST', '/golive/day-close/reopen', {
      role: 'admin', body: { id: overrideId, reason: 'Demo reopen correction' }
    });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(r.body.status, 'reopened');
    r = await request('GET',
      '/golive/day-close/preview?start=' + encodeURIComponent(d1 + 'T08:00') +
      '&end=' + encodeURIComponent(d1 + 'T09:00'), { role: 'receptionist' });
    assert.ok(r.body.warnings.some(w => w.type === 'gap'), 'gap warned');

    // History carries period + closed by/at.
    r = await request('GET', '/golive/day-close/list?limit=10');
    const first = r.body.find(c => c.id === firstCloseId);
    assert.ok(first);
    assert.equal(first.periodLabel.includes('Africa/Accra'), true);
    assert.equal(first.closedBy, 'Test receptionist (Demo)');
    assert.ok(first.closedAt);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
  }
});

function loadReceiptEngine(store, settings) {
  const sandbox = {
    console,
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; }
    },
    document: {
      getElementById: () => null,
      querySelectorAll: () => [],
      head: { appendChild() {} },
      createElement: () => ({ style: {}, setAttribute() {} })
    },
    addEventListener() {}
  };
  sandbox.window = sandbox;
  sandbox.window.lcSettings = {
    get: () => Object.assign({
      facilityName: 'Demo Diagnostic Centre', phonePrimary: '0244000000'
    }, settings || {})
  };
  vm.createContext(sandbox);
  vm.runInContext(read('shared/labcore-receipts.js'), sandbox);
  return sandbox;
}
const DEMO = {
  receiptNumber: 'RCP-8929-1', patientId: 'PAT-8929-1',
  patientName: 'One Person (Demo)', visitId: 'VIS-8929-1',
  printedAt: '2026-12-30T10:00:00.000Z', printedBy: 'Demo Cashier',
  items: [{ item: 'Full Blood Count (FBC)', amount: 100 }],
  totalCharged: 100, amountPaid: 100, balanceRemaining: 0,
  paymentMethod: 'Cash'
};

test('normal receipt is one person; explicit two-patient A4 still works', () => {
  // No preference/settings: A5 one person (v8.9.49 facility default).
  let sandbox = loadReceiptEngine({});
  assert.equal(sandbox.lcReceiptPaperPref().paper, 'a5');
  let html = sandbox.lcBuildReceiptHTML(DEMO);
  assert.ok(html.includes('One Person (Demo)'));
  assert.ok(!html.includes('COPY'));
  assert.ok(!html.includes('lc-a4-sheet'), 'not a two-patient sheet');
  assert.equal(sandbox.lcSaveReceiptPaperPref({ paper: 'a4-2up' }), false,
    'two-up never saved as normal preference');

  // Stored/settings two-up from before v8.9.29 is neutralised.
  sandbox = loadReceiptEngine(
    { printPaperPreference: JSON.stringify({ paper: 'a4-2up' }) },
    { receiptPaper: 'a5-2up' });
  assert.equal(sandbox.lcReceiptPaperPref().paper, 'a5');
  sandbox = loadReceiptEngine({}, { receiptPaper: 'a5-2up' });
  assert.equal(sandbox.lcReceiptPaperPref().paper, 'a5');

  // Normal controls offer one-person sizes only.
  const controls = sandbox.lcReceiptPaperControlsHTML('x');
  assert.ok(controls.includes('value="a4"'));
  assert.ok(!controls.includes('value="a4-2up"'));
  assert.ok(!controls.includes('value="a5-2up"'));

  // Explicit two different patients still renders both + cut line.
  const second = Object.assign({}, DEMO, {
    receiptNumber: 'RCP-8929-2', patientId: 'PAT-8929-2',
    patientName: 'Second Person (Demo)'
  });
  html = sandbox.lcBuildReceiptHTML(
    Object.assign({}, DEMO, { secondReceipt: second }), 'a4-2up');
  assert.ok(html.includes('One Person (Demo)'));
  assert.ok(html.includes('Second Person (Demo)'));
  assert.ok(html.includes('Cut here'));

  // Same patient/receipt is refused for the two-patient print.
  let toast = '';
  sandbox.lcToast = msg => { toast = msg; };
  assert.equal(sandbox.lcPrintTwoReceipts(DEMO, DEMO), false);
  assert.match(toast, /two different patients/);

  // Print engine downgrades stored two-up and never duplicates COPY.
  const print = read('shared/labcore-print.js');
  assert.ok(print.includes("spec.layout === 'a4-2up'")); assert.ok(print.includes("return receiptPaperSpec('a5')"));
  assert.ok(!print.includes('r-copy">COPY'));
  const preview = read('shared/labcore-print-preview.js');
  assert.ok(preview.includes("querySelector('#lcPpCopiesOpt').checked = false"));
});
