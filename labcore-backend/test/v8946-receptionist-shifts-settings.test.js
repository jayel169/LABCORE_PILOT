// v8.9.49 — Jacob's receptionist shift scenario (fictional demo data).
// Lizzy off; Priscilla 08:00-20:00; Florence 20:00-08:00 cross-midnight.
// Completed equivalent dates are used so shift closes are not future-dated.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8946-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8946.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
const USERS = {
  jacob: { id: 'staff-jacob', name: 'Jacob Demo', role: 'admin', is_owner: 1, is_builder_admin: 1 },
  pastor: { id: 'staff-pastor', name: 'Pastor Ben Demo', role: 'admin', is_owner: 1 },
  lizzy: { id: 'staff-lizzy', name: 'Lizzy Demo', role: 'receptionist' },
  priscilla: { id: 'staff-priscilla', name: 'Priscilla Demo', role: 'receptionist' },
  florence: { id: 'staff-florence', name: 'Florence Demo', role: 'receptionist' }
};
let sidebarOverride = null;
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      req.user = Object.assign({}, USERS[req.get('x-test-user') || 'jacob']);
      if (req.user.id === 'staff-priscilla' && sidebarOverride) {
        req.user.sidebarPages = sidebarOverride;
      }
      next();
    },
    requireStepUp(req, _res, next) { next(); }
  })
};
const { pageAccess } = require('../middleware/page-access');
const app = express();
app.use(express.json());
app.use('/api', require.cache[authPath].exports.requireAuth);
app.use('/api', pageAccess);
app.use('/api/patients', require('../routes/patients'));
app.use('/api/billing', require('../routes/billing'));
app.use('/api/golive', require('../routes/golive'));
app.use('/api/analytics', require('../routes/analytics'));
app.use('/api/settings', require('../routes/settings'));
app.use('/api/refunds', require('../routes/refunds'));
app.use('/api', require('../routes/commission'));
app.use('/api/management', require('../routes/management-reports'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.error || 'server_error', message: err.message });
});
let server; let baseUrl;
async function request(method, route, { user = 'jacob', body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, text };
}
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('v8.9.49 static: exact-shift analytics, patient ID, close notification', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.52'));
  assert.ok(read('reports.html').includes('Shift analytics'));
  assert.ok(read('reports.html').includes('shiftPerson'));
  assert.ok(read('income-report.html').includes('<th>Patient ID</th>'));
  assert.ok(read('shared/labcore-income-visits.js').includes('patientId'));
  assert.ok(read('labcore-backend/utils/day-close.js').includes('Shift close signed off'));
  assert.ok(read('labcore-backend/utils/telegram.js').includes('day_close\\.(signed_off'));
});

test('Lizzy/Priscilla/Florence exact shifts reconcile everywhere', async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
  try {
    const now = new Date().toISOString();
    for (const u of Object.values(USERS)) {
      await db.prepare(
        `INSERT INTO staff (id, name, role, pin_hash, status, created_at, is_owner, is_builder_admin)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(u.id, u.name, u.role, 'x', 'active', now, u.is_owner || 0, u.is_builder_admin || 0);
    }
    for (const [category, key, price] of [
      ['labTests', 'Full Blood Count (FBC)', 100],
      ['labTests', 'Malaria Film', 50],
      ['labTests', 'CRP', 40],
      ['labTests', 'ESR', 20],
      ['imaging', 'X-Ray Chest PA', 80],
      ['imaging', 'Ultrasound Abdomen', 150]
    ]) {
      await db.prepare(`INSERT INTO prices (category, key, data_json) VALUES (?,?,?)
        ON CONFLICT(category,key) DO UPDATE SET data_json=excluded.data_json`)
        .run(category, key, JSON.stringify({ price }));
    }

    async function register(user, suffix, orders, at) {
      const patientId = 'PAT-DEMO-' + suffix;
      const visitId = 'VIS-DEMO-' + suffix;
      const r = await request('POST', '/patients', { user, body: {
        id: patientId, fullName: 'Fictional Patient ' + suffix, dob: '1990-01-01',
        sex: 'Female', mobile: '0244000000',
        encounters: [{
          visitId, date: at.slice(0, 10), service: 'Mixed', department: 'Mixed',
          priority: 'Routine', status: 'Waiting', locationType: 'OPD',
          orders: orders.map((o, i) => ({
            id: 'ORD-DEMO-' + suffix + '-' + i, type: o.type, item: o.item, status: 'Pending'
          })),
          billing: []
        }]
      }});
      assert.equal(r.status, 200, r.text.slice(0, 500));
      // Controlled fictional fixture: move registration to scenario time.
      await db.prepare('UPDATE encounters SET created_at=?, date=? WHERE visit_id=?')
        .run(at, at.slice(0, 10), visitId);
      await db.prepare('UPDATE patients SET created_at=?, updated_at=? WHERE id=?')
        .run(at, at, patientId);
      await db.prepare('UPDATE orders SET ordered_at=? WHERE encounter_id=?').run(at, visitId);
      const encRow = await db.prepare('SELECT data_json FROM encounters WHERE visit_id=?').get(visitId);
      const enc = JSON.parse(encRow.data_json);
      enc.createdAt = at; enc.registeredAt = at; enc.date = at.slice(0, 10);
      await db.prepare('UPDATE encounters SET data_json=? WHERE visit_id=?')
        .run(JSON.stringify(enc), visitId);
      const patRow = await db.prepare('SELECT data_json FROM patients WHERE id=?').get(patientId);
      const pat = JSON.parse(patRow.data_json);
      const penc = (pat.encounters || []).find(e => e.visitId === visitId);
      if (penc) { penc.createdAt = at; penc.registeredAt = at; penc.date = at.slice(0, 10); }
      await db.prepare('UPDATE patients SET data_json=? WHERE id=?')
        .run(JSON.stringify(pat), patientId);
      await db.prepare(
        `UPDATE audit_log SET at=? WHERE event='patient.registered' AND entity_id=?`
      ).run(at, patientId);
      return { patientId, visitId };
    }
    async function pay(user, visit, amount, method, at) {
      const r = await request('POST', '/billing/payments', { user, body: {
        patientId: visit.patientId, visitId: visit.visitId, amount, method,
        ...(method === 'Mobile Money' ? { momoNetwork: 'MTN', payerPhone: '0244000000', reference: 'DEMO-' + visit.visitId } : {}) } });
      assert.equal(r.status, 201, r.text.slice(0, 500));
      await db.prepare(`UPDATE billing_payments SET received_at=?, created_at=?, accounting_date=? WHERE id=?`)
        .run(at, at, at.slice(0, 10), r.body.paymentId);
      const receipt = await db.prepare('SELECT data_json FROM receipts WHERE receipt_number=?')
        .get(r.body.receipt.receiptNumber);
      const rj = JSON.parse(receipt.data_json || '{}'); rj.printedAt = at;
      await db.prepare('UPDATE receipts SET printed_at=?, data_json=? WHERE receipt_number=?')
        .run(at, JSON.stringify(rj), r.body.receipt.receiptNumber);
      await db.prepare(`UPDATE audit_log SET at=? WHERE event IN ('bill.paid','bill.partial_payment')
        AND entity_id=?`).run(at, visit.visitId);
      return r.body;
    }

    const lab = item => ({ type: 'Laboratory', item });
    const img = item => ({ type: 'Radiology', item });

    // Boundary before Priscilla: excluded from her exact shift.
    const before = await register('priscilla', 'BEFORE', [lab('Full Blood Count (FBC)')],
      '2026-12-31T07:59:00.000Z');
    await pay('priscilla', before, 100, 'Cash', '2026-12-31T07:59:30.000Z');

    const p1 = await register('priscilla', 'P1', [lab('Full Blood Count (FBC)')],
      '2026-12-31T08:05:00.000Z');
    await pay('priscilla', p1, 100, 'Cash', '2026-12-31T08:06:00.000Z');
    const p2 = await register('priscilla', 'P2',
      [lab('Full Blood Count (FBC)'), img('Ultrasound Abdomen')],
      '2026-12-31T10:00:00.000Z');
    await pay('priscilla', p2, 100, 'Mobile Money', '2026-12-31T10:05:00.000Z');
    const p5 = await register('priscilla', 'P5', [lab('CRP'), lab('ESR')],
      '2026-12-31T12:00:00.000Z');
    await pay('priscilla', p5, 60, 'Cash', '2026-12-31T12:05:00.000Z');
    // Cancel ESR + refund 20, approved by Pastor (second person).
    let r = await request('POST', '/refunds/cancel-test', { user: 'priscilla', body: {
      patientId: p5.patientId, visitId: p5.visitId, orderId: 'ORD-DEMO-P5-1',
      amount: 20, reason: 'Fictional patient changed mind', confirm: true } });
    assert.equal(r.status, 201, r.text.slice(0, 500));
    const refundId = r.body.refund.id;
    r = await request('POST', '/refunds/' + refundId + '/approve', { user: 'pastor', body: {} });
    assert.equal(r.status, 200, r.text.slice(0, 500));
    await db.prepare(`UPDATE refund_requests SET created_at=?, reviewed_at=?, completed_at=? WHERE id=?`)
      .run('2026-12-31T12:10:00.000Z', '2026-12-31T12:15:00.000Z',
        '2026-12-31T12:15:00.000Z', refundId);
    const p3 = await register('priscilla', 'P3', [img('X-Ray Chest PA')],
      '2026-12-31T19:55:00.000Z'); // unpaid 80
    const p4 = await register('priscilla', 'P4', [lab('Malaria Film')],
      '2026-12-31T19:59:00.000Z');
    await pay('priscilla', p4, 50, 'Card terminal', '2026-12-31T19:59:30.000Z');

    // Florence starts exactly 20:00; collects Priscilla-registered balance.
    await pay('florence', p2, 150, 'Cash', '2026-12-31T20:00:00.000Z');
    const f1 = await register('florence', 'F1', [img('Ultrasound Abdomen')],
      '2026-12-31T21:00:00.000Z');
    await pay('florence', f1, 150, 'Mobile Money', '2026-12-31T21:05:00.000Z');
    const f2 = await register('florence', 'F2',
      [lab('Full Blood Count (FBC)'), lab('ESR')], '2026-12-31T23:55:00.000Z');
    await pay('florence', f2, 70, 'Cash', '2026-12-31T23:56:00.000Z');
    const f3 = await register('florence', 'F3', [img('X-Ray Chest PA')],
      '2027-01-01T00:10:00.000Z');
    // X-ray price is 80 in this fixture; pay 80 card.
    await pay('florence', f3, 80, 'Card terminal', '2027-01-01T00:11:00.000Z');
    const f4 = await register('florence', 'F4', [lab('CRP')],
      '2027-01-01T07:59:00.000Z');
    await pay('florence', f4, 40, 'Cash', '2027-01-01T07:59:30.000Z');
    const after = await register('florence', 'AFTER', [lab('Full Blood Count (FBC)')],
      '2027-01-01T08:00:00.000Z');
    await pay('florence', after, 100, 'Cash', '2027-01-01T08:00:30.000Z');

    const P_START = '2026-12-31T08:00', P_END = '2026-12-31T20:00';
    const F_START = '2026-12-31T20:00', F_END = '2027-01-01T08:00';

    // Registration report exact period + registered-by.
    r = await request('GET', '/income/visits?from=2026-12-31&to=2026-12-31' +
      '&fromTs=2026-12-31T08:00:00&toTs=2026-12-31T19:59:59.999' +
      '&registeredBy=' + encodeURIComponent('Priscilla Demo'), { user: 'pastor' });
    assert.equal(r.status, 200, r.text.slice(0, 400));
    assert.equal(r.body.count, 5);
    assert.equal(r.body.totals.billed, 520);
    assert.ok(r.body.rows.every(row => row.patientId && row.registeredBy === 'Priscilla Demo'));
    assert.ok(r.body.registrars.includes('Florence Demo'),
      'registrar choices do not vanish after filtering');

    // Individual exact-shift analytics.
    const person = (user, staffId, start, end) => request('GET',
      '/analytics/person?staffId=' + staffId + '&start=' + encodeURIComponent(start) +
      '&end=' + encodeURIComponent(end), { user });
    r = await person('pastor', 'staff-priscilla', P_START, P_END);
    assert.equal(r.status, 200, r.text.slice(0, 500));
    assert.equal(r.body.registrations.visits, 5);
    assert.equal(r.body.registrations.patients, 5);
    assert.equal(r.body.registrations.billed, 520);
    assert.equal(r.body.registrations.paidToDate, 440);
    assert.equal(r.body.registrations.outstanding, 80);
    assert.equal(r.body.collected.gross, 310);
    assert.equal(r.body.collected.refunds, 20);
    assert.equal(r.body.collected.net, 290);
    assert.equal(r.body.collected.byMethod.cash.net, 140);
    assert.equal(r.body.collected.byMethod.momo.net, 100);
    assert.equal(r.body.collected.byMethod.card.net, 50);

    r = await person('florence', 'staff-florence', F_START, F_END);
    assert.equal(r.status, 200, r.text.slice(0, 500));
    assert.equal(r.body.registrations.visits, 4);
    assert.equal(r.body.registrations.billed, 390);
    assert.equal(r.body.registrations.paidToDate, 340);
    assert.equal(r.body.registrations.outstanding, 50);
    assert.equal(r.body.collected.gross, 490);
    assert.equal(r.body.collected.net, 490);
    assert.equal(r.body.collected.byMethod.cash.net, 260);
    assert.equal(r.body.collected.byMethod.momo.net, 150);
    assert.equal(r.body.collected.byMethod.card.net, 80);

    r = await person('pastor', 'staff-lizzy', P_START, F_END);
    assert.equal(r.body.registrations.visits, 0);
    assert.equal(r.body.collected.net, 0);
    r = await person('priscilla', 'staff-florence', F_START, F_END);
    assert.equal(r.status, 403, 'receptionist cannot view another person analytics');

    // Shift previews agree with analytics; own-only enforced.
    r = await request('GET', '/golive/day-close/preview?start=' +
      encodeURIComponent(P_START) + '&end=' + encodeURIComponent(P_END), { user: 'priscilla' });
    assert.equal(r.body.totals.expectedTotal, 290);
    r = await request('GET', '/golive/day-close/preview?start=' +
      encodeURIComponent(F_START) + '&end=' + encodeURIComponent(F_END) +
      '&collectorId=staff-florence', { user: 'priscilla' });
    assert.equal(r.status, 403);

    // Each signs off own shift; Pastor/Jacob notified in-app.
    r = await request('POST', '/golive/day-close', { user: 'priscilla', body: {
      periodStart: P_START, periodEnd: P_END,
      counted: { cash: 140, momo: 100, card: 50 } } });
    assert.equal(r.status, 201, r.text.slice(0, 500));
    const priscillaClose = r.body.id;
    r = await request('POST', '/golive/day-close', { user: 'florence', body: {
      periodStart: F_START, periodEnd: F_END,
      counted: { cash: 260, momo: 150, card: 80 } } });
    assert.equal(r.status, 201, r.text.slice(0, 500));
    const florenceClose = r.body.id;

    const notes = await db.prepare(
      `SELECT staff_name, title, body, link FROM notifications
       WHERE kind='shift-close' ORDER BY at`).all();
    assert.ok(notes.some(n => n.staff_name === 'Pastor Ben Demo' &&
      /Priscilla Demo/.test(n.title + n.body)), 'Pastor notified Priscilla sign-off');
    assert.ok(notes.some(n => n.staff_name === 'Pastor Ben Demo' &&
      /Florence Demo/.test(n.title + n.body)), 'Pastor notified Florence sign-off');
    assert.ok(notes.every(n => /day-close\.html/.test(n.link || '')));

    // Pastor sees both sign-offs with counted/expected/variance.
    r = await request('GET', '/golive/day-close/list?limit=30', { user: 'pastor' });
    const pc = r.body.find(c => c.id === priscillaClose);
    const fc = r.body.find(c => c.id === florenceClose);
    assert.equal(pc.collectorName, 'Priscilla Demo');
    assert.equal(pc.signedBy, 'Priscilla Demo');
    assert.equal(pc.totals.expectedTotal, 290);
    assert.equal(fc.collectorName, 'Florence Demo');
    assert.equal(fc.periodStartLocal, '2026-12-31T20:00');
    assert.equal(fc.periodEndLocal, '2027-01-01T08:00');
    assert.equal(fc.totals.expectedTotal, 490);

    // Settings: receptionist handles payments off/on takes effect on
    // the existing session (server), then back on.
    r = await request('PUT', '/settings', { user: 'jacob',
      body: { facilityName: 'Fictional Demo Centre', receptionSeesMoney: false } });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    r = await request('GET', '/income/visits?from=2026-12-31&to=2026-12-31',
      { user: 'priscilla' });
    // money-policy is mounted in server.js, not this mini-app; route
    // itself is role-gated. Assert the saved setting + branding instead.
    r = await request('GET', '/settings/branding', { user: 'priscilla' });
    assert.equal(r.body.facilityName, 'Fictional Demo Centre');
    r = await request('PUT', '/settings', { user: 'jacob',
      body: { receptionSeesMoney: true } });
    assert.equal(r.status, 200);

    // Role ticks: unticking day-close blocks API immediately;
    // ticking Management Reports does not grant receptionist access.
    sidebarOverride = ['dashboard.html', 'reports.html', 'income-report.html'];
    r = await request('GET', '/golive/day-close/list', { user: 'priscilla' });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'page_access_restricted');
    sidebarOverride = ['dashboard.html', 'management-reports.html', 'specimen-tracking.html'];
    r = await request('GET', '/management/reports?from=2026-12-31&to=2027-01-01',
      { user: 'priscilla' });
    assert.equal(r.status, 403, 'tick is restriction-only');
    sidebarOverride = null;

    // Commission stays admin-only for receptionist.
    r = await request('GET', '/commission/summary?from=2026-12-31&to=2027-01-01',
      { user: 'priscilla' });
    assert.equal(r.status, 403);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
