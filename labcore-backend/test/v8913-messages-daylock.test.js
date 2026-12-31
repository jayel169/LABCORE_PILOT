// v8913-messages-daylock.test.js — Jacob, 2026-12-27, two reports:
//  1. "The messages are still showing behind the modal box."
//  2. "Also im being told an administrative has to reopen an unpaid
//      bill because it was closed."
// Fictional data only.
//
// (2) exact flow: bill GHS 200 yesterday, part-pay 80, close
// yesterday; collect 40 today, close today; receptionist then
// collects the last 80 AFTER today's sign-off — must succeed with no
// administrator reopen, balance 0, receipt issued, today's closed
// totals unchanged, and the 80 counted in income/commission/day-close
// on the next open day. A voided bill still refuses payment plainly.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8913-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8913.sqlite');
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
app.use('/api/patients', require('../routes/patients'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api/golive', require('../routes/golive'));
app.use('/api', require('../routes/commission'));
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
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
const day = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const yesterday = day(-1), today = day(0), tomorrow = day(1);
const PATIENT = 'PAT-8913-DEMO';
const VISIT = 'VIS-8913-DEMO';

async function income(from, to) {
  const r = await request('GET', `/income/summary?from=${from}&to=${to}`);
  assert.equal(r.status, 200, r.text.slice(0, 300));
  return r.body;
}
function pay(amount, visitId = VISIT, patientId = PATIENT) {
  return request('POST', '/billing/payments',
    { role: 'receptionist', body: { patientId, visitId, amount, method: 'Cash' } });
}

test('message layer: global top layer, versioned assets, no stale CSS', () => {
  const root = path.join(__dirname, '..', '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const messages = read('shared/labcore-messages.js');
  assert.ok(messages.includes('lc-message-layer'), 'global message layer exists');
  assert.ok(messages.includes('2147483000'), 'near-maximum z-index');
  assert.ok(messages.includes('pageAlert'), 'inline banners mirrored above modal');
  assert.ok(messages.includes('toastContainer'), 'page toast containers adopted');
  const polish = read('shared/labcore-polish.css');
  assert.ok(polish.includes('z-index: 2147482990 !important'), 'CSS backstop above modals');
  assert.ok(!polish.includes('body.lc-nav-open .lc-toast-container'),
    'messages no longer hidden when sidebar open');
  const sw = read('service-worker.js');
  assert.ok(sw.includes('labcore-v8.9.31'), 'SW cache bumped');
  assert.ok(sw.includes("cache: 'no-store'"), 'SW bypasses HTTP cache for code');
  const server = read('labcore-backend/server.js');
  assert.ok(server.includes('immutable'), 'versioned assets immutable');
  assert.ok(!server.includes("maxAge: '1h'"), 'blanket 1h shared cache gone');
  const pages = fs.readdirSync(root).filter(f => f.endsWith('.html'));
  assert.ok(pages.length >= 60);
  for (const page of pages) {
    const html = read(page);
    assert.ok(html.includes('shared/labcore-messages.js?v=8.9.31'),
      page + ' loads versioned message layer');
    const refs = html.match(/(?:src|href)="shared\/[^"]+"/g) || [];
    for (const ref of refs) {
      assert.ok(ref.includes('?v=8.9.31'), page + ' unversioned asset ' + ref);
    }
  }
  const billing = read('billing.html');
  assert.ok(billing.includes('Collect balance'), 'collect-balance action labelled');
  assert.ok(billing.includes('no administrator reopen is needed'),
    'plain explanation on unpaid bill');
});

test('unpaid balance collectable after day-close, no admin reopen', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    for (const [category, key, price] of [
      ['labTests', 'Full Blood Count (FBC)', 150],
      ['imaging', 'X-Ray Chest PA', 50]
    ]) {
      await db.prepare(`INSERT INTO prices (category, key, data_json) VALUES (?,?,?)
        ON CONFLICT(category,key) DO UPDATE SET data_json = excluded.data_json`)
        .run(category, key, JSON.stringify({ price }));
    }
    let r = await request('PUT', '/commission/rates', { body: { lab: 10, rad: 20, sono: 0 } });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    r = await request('POST', '/referring-doctors', {
      role: 'receptionist',
      body: { id: 'rd-8913', name: 'Dr. Late (Demo)', phone: '0244000000', location: 'Demo Clinic' }
    });
    assert.ok([200, 201].includes(r.status), r.text.slice(0, 300));

    r = await request('POST', '/patients', {
      role: 'receptionist',
      body: {
        id: PATIENT, fullName: 'Late Payer (Demo)', dob: '1990-01-01',
        sex: 'Female', mobile: '0244000000',
        encounters: [{
          visitId: VISIT, date: yesterday, service: 'Mixed', department: 'Mixed',
          priority: 'Routine', status: 'Waiting', locationType: 'OPD',
          referringDoctorId: 'rd-8913',
          referringDoctorName: 'Dr. Late (Demo) · 0244000000',
          imagingExam: 'X-Ray Chest PA', imagingModality: 'XR',
          orders: [
            { id: 'ORD-8913-1', type: 'Laboratory', item: 'Full Blood Count (FBC)', status: 'Pending' },
            { id: 'ORD-8913-2', type: 'Radiology', item: 'X-Ray Chest PA', status: 'Pending' }
          ],
          billing: []
        }, {
          visitId: 'VIS-8913-VOID', date: yesterday, service: 'Laboratory',
          status: 'Waiting', orders: [],
          billing: [{ item: 'Full Blood Count (FBC)', category: 'labTests', amount: 150, voided: true }]
        }]
      }
    });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    r = await request('POST', `/billing/visits/${VISIT}/draft-invoice`,
      { role: 'receptionist', body: { patientId: PATIENT } });
    assert.equal(r.body.total, 200);
    assert.equal(r.body.balance, 200);

    // Yesterday: part-pay 80, then move it to yesterday (fixture) and
    // close yesterday.
    r = await pay(80);
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.balance, 120);
    const yAt = yesterday + 'T10:00:00.000Z';
    await db.prepare('UPDATE billing_payments SET received_at = ?, created_at = ?, accounting_date = ? WHERE id = ?')
      .run(yAt, yAt, yesterday, r.body.paymentId);
    r = await request('POST', '/golive/day-close', {
      role: 'receptionist',
      body: { date: yesterday, counted: { cash: 80, momo: 0, card: 0, insurance: 0, other: 0 } }
    });
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.status, 'closed');

    // Today (open): collect 40 normally — yesterday being closed
    // never blocks today's collection.
    r = await pay(40);
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.balance, 80);
    assert.equal(r.body.lateAfterClose, false);
    assert.equal(r.body.accountingDate, today);

    // Close today, then the patient arrives with the last 80.
    r = await request('POST', '/golive/day-close', {
      role: 'receptionist',
      body: { date: today, counted: { cash: 40, momo: 0, card: 0, insurance: 0, other: 0 } }
    });
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.status, 'closed');

    r = await pay(80); // receptionist, no admin, no reopen
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(r.body.balance, 0, 'balance cleared');
    assert.equal(r.body.lateAfterClose, true);
    assert.equal(r.body.accountingDate, tomorrow, 'counts on next open day');
    assert.ok(r.body.receipt && r.body.receipt.receiptNumber, 'receipt issued');
    assert.equal(r.body.receipt.balanceRemaining, 0);
    assert.match(r.body.message, /No administrator reopen was needed/);

    // Closed days unchanged.
    r = await request('GET', `/golive/day-close?date=${today}`);
    assert.equal(r.body.totals.expected.cash, 40, 'today closed totals unchanged');
    assert.equal(r.body.totals.paymentCount, 1);
    r = await request('GET', `/golive/day-close?date=${yesterday}`);
    assert.equal(r.body.totals.expected.cash, 80, 'yesterday closed totals unchanged');

    // Next open day: day-close expects the 80; income + commission
    // count it there (lab 60 / rad 20, commission 6 + 4 = 10).
    r = await request('GET', `/golive/day-close?date=${tomorrow}`);
    assert.equal(r.body.totals.expected.cash, 80, 'tomorrow day-close includes late collection');
    const inc = await income(tomorrow, tomorrow);
    assert.equal(inc.grandCollected, 80);
    assert.equal(inc.totals.lab.collected, 60);
    assert.equal(inc.totals.rad.collected, 20);
    const doctor = inc.doctors.find(d => d.id === 'rd-8913');
    assert.equal(doctor.accruedInPeriod, 10, 'commission accrues on accounting day');
    const incToday = await income(today, today);
    assert.equal(incToday.grandCollected, 40, 'today income only the pre-close 40');

    // Audit: late collection recorded, day never reopened.
    const audit = await db.prepare('SELECT event FROM audit_log').all();
    const events = audit.map(a => a.event);
    assert.ok(events.includes('day_close.late_collection'), 'late collection audited');
    assert.ok(!events.includes('day_close.reopened'), 'day was not reopened');

    // Voided bill: still blocked, plain message. (Set the voided
    // state directly, as a completed void request would leave it.)
    for (const table of ['patients', 'encounters']) {
      const row = table === 'patients'
        ? await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(PATIENT)
        : await db.prepare('SELECT data_json FROM encounters WHERE visit_id = ?').get('VIS-8913-VOID');
      if (!row) continue;
      const data = JSON.parse(row.data_json);
      const enc = table === 'patients'
        ? data.encounters.find(e => e.visitId === 'VIS-8913-VOID') : data;
      if (enc) {
        enc.billing = [{ item: 'Full Blood Count (FBC)', category: 'labTests', amount: 150, voided: true }];
        enc.paymentStatus = 'voided';
      }
      if (table === 'patients') {
        await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?').run(JSON.stringify(data), PATIENT);
      } else {
        await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?').run(JSON.stringify(data), 'VIS-8913-VOID');
      }
    }
    r = await pay(10, 'VIS-8913-VOID');
    assert.equal(r.status, 409, r.text.slice(0, 300));
    assert.match(JSON.stringify(r.body), /voided\/cancelled/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
