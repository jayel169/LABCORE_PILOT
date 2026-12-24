// test/stock.test.js — v6 server-side stock: items, expiry, movements,
// request -> approve -> fulfil deduction, role gates, legacy import.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');

const stockUtil = require('../utils/stock');

function isoDaysFromToday(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

test('stock logic: expiry status, low stock, FEFO deduction plan', () => {
  const today = '2026-12-24';
  assert.equal(stockUtil.expiryStatus(null, today), 'none');
  assert.equal(stockUtil.expiryStatus('2026-12-23', today), 'expired');
  assert.equal(stockUtil.expiryStatus('2026-12-24', today), 'expiring_soon'); // expires today: still usable
  assert.equal(stockUtil.expiryStatus('2027-01-23', today, 30), 'expiring_soon');
  assert.equal(stockUtil.expiryStatus('2027-01-24', today, 30), 'ok');
  assert.equal(stockUtil.daysToExpiry('2026-12-20', today), -4);
  assert.equal(stockUtil.validDate('2026-02-30'), null);
  assert.equal(stockUtil.validDate('24/12/2026'), null);
  assert.equal(stockUtil.validDate('2026-12-24'), '2026-12-24');
  assert.equal(stockUtil.isLowStock(5, 5), true);
  assert.equal(stockUtil.isLowStock(6, 5), false);
  assert.equal(stockUtil.isLowStock(0, 0), true);

  const batches = [
    { id: 'late', quantity: 10, expiry_date: '2027-06-01' },
    { id: 'early', quantity: 4, expiry_date: '2027-01-01' },
    { id: 'expired', quantity: 100, expiry_date: '2026-01-01' },
    { id: 'noexpiry', quantity: 10, expiry_date: null }
  ];
  const plan = stockUtil.planDeduction(batches, 12, today);
  assert.deepEqual(plan.allocations.map(a => [a.item.id, a.take]),
    [['early', 4], ['late', 8]]); // FEFO, expired skipped, no-expiry last
  assert.equal(plan.available, 24);
  assert.equal(plan.expiredQuantity, 100);
  const short = stockUtil.planDeduction(batches, 25, today);
  assert.equal(short.allocations, null);
  assert.equal(short.available, 24);
});

// ------------------------------------------------------------------ API ----
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-stock-'));
process.env.DATABASE_URL = '';
process.env.DB_PATH = path.join(tempDir, 'stock.sqlite');

const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: req.get('x-test-user') || 'test-' + role, name: 'Test ' + role, role };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'Forbidden' });
    }
  }
};

const app = express();
app.use(express.json());
app.use(db.requestContext);
app.use('/api/stock', require('../routes/stock'));
app.use('/api/stock-requests', require('../routes/stock-requests'));

let server;
let baseUrl;
test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => {
  server.close();
  await db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function request(method, route, { role = 'admin', user, body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role, 'x-test-user': user || 'test-' + role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test('stock items: create with batch/expiry, duplicate blocked, low + expiry flags', async () => {
  const created = await request('POST', '/api/stock', { role: 'scientist', body: {
    department: 'Laboratory', name: 'EDTA tubes', quantity: 100, unit: 'pcs',
    minLevel: 20, batchNumber: 'LOT-A', expiryDate: isoDaysFromToday(10)
  } });
  assert.equal(created.status, 201);
  assert.equal(created.body.expiryStatus, 'expiring_soon');
  assert.equal(created.body.lowStock, false);

  const dupe = await request('POST', '/api/stock', { role: 'scientist', body: {
    department: 'Laboratory', name: 'edta TUBES', quantity: 5, unit: 'pcs', batchNumber: 'lot-a'
  } });
  assert.equal(dupe.status, 409);
  assert.equal(dupe.body.error, 'already_exists');

  const expired = await request('POST', '/api/stock', { body: {
    department: 'Laboratory', name: 'Old reagent', quantity: 3, unit: 'bottles',
    minLevel: 5, expiryDate: isoDaysFromToday(-1)
  } });
  assert.equal(expired.body.expiryStatus, 'expired');
  assert.equal(expired.body.lowStock, true);

  const badDate = await request('POST', '/api/stock', { body: { name: 'X', expiryDate: '2026-13-01' } });
  assert.equal(badDate.status, 400);

  // v8.1: radiologist is scoped to Radiography — Laboratory list is 403,
  // admin still sees it.
  assert.equal((await request('GET', '/api/stock?department=Laboratory', { role: 'radiologist' })).status, 403);
  const list = await request('GET', '/api/stock?department=Laboratory');
  assert.equal(list.status, 200);
  assert.equal(list.body.summary.expired, 1);
  assert.equal(list.body.summary.expiringSoon, 1);
  assert.equal(list.body.summary.low, 1);

  const summary = await request('GET', '/api/stock/summary', { role: 'scientist' });
  assert.equal(summary.body.scopeDepartment, 'Laboratory');
  assert.equal(summary.body.expiredItems[0].name, 'Old reagent');
});

test('stock movements: receive/issue/adjust/expire, never negative, expired not issuable', async () => {
  const item = (await request('POST', '/api/stock', { body: {
    department: 'Radiography', name: 'Film', quantity: 10, unit: 'pcs', minLevel: 2
  } })).body;

  let r = await request('POST', '/api/stock/' + item.id + '/movements', { role: 'radiographer', body: { type: 'receive', quantity: 5 } });
  assert.equal(r.body.quantity, 15);
  r = await request('POST', '/api/stock/' + item.id + '/movements', { role: 'radiographer', body: { type: 'issue', quantity: 4 } });
  assert.equal(r.body.quantity, 11);

  const tooMany = await request('POST', '/api/stock/' + item.id + '/movements', { body: { type: 'issue', quantity: 99 } });
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.error, 'insufficient_stock');
  assert.equal(tooMany.body.available, 11);

  const noReason = await request('POST', '/api/stock/' + item.id + '/movements', { body: { type: 'adjust', quantity: 8 } });
  assert.equal(noReason.status, 400);
  r = await request('POST', '/api/stock/' + item.id + '/movements', { body: { type: 'adjust', quantity: 8, reason: 'Monthly count' } });
  assert.equal(r.body.quantity, 8);

  const expiredItem = (await request('POST', '/api/stock', { body: {
    department: 'Radiography', name: 'Contrast', quantity: 6, unit: 'vials', expiryDate: isoDaysFromToday(-2)
  } })).body;
  const issueExpired = await request('POST', '/api/stock/' + expiredItem.id + '/movements', { body: { type: 'issue', quantity: 1 } });
  assert.equal(issueExpired.status, 409);
  assert.equal(issueExpired.body.error, 'expired_stock');
  r = await request('POST', '/api/stock/' + expiredItem.id + '/movements', { body: { type: 'expire', reason: 'Expired, written off' } });
  assert.equal(r.body.quantity, 0);

  const movements = await request('GET', '/api/stock/movements?department=Radiography');
  const types = movements.body.map(m => m.type);
  for (const t of ['receive', 'issue', 'adjust', 'expire']) assert.ok(types.includes(t), t);
  const audit = await db.prepare("SELECT event FROM audit_log WHERE event LIKE 'stock.%'").all();
  assert.ok(audit.length >= 5);
});

test('stock role gates: view vs manage vs admin-only', async () => {
  assert.equal((await request('GET', '/api/stock', { role: 'receptionist' })).status, 403);
  // v8.1: doctor/nurse have no stock department — no access at all.
  assert.equal((await request('GET', '/api/stock', { role: 'doctor' })).status, 403);
  assert.equal((await request('GET', '/api/stock', { role: 'nurse' })).status, 403);
  assert.equal((await request('GET', '/api/stock', { role: 'billing' })).status, 403);
  // radiologist may view + request Radiography only, not adjust
  assert.equal((await request('POST', '/api/stock', { role: 'radiologist', body: { name: 'Gel' } })).status, 403);
  assert.equal((await request('POST', '/api/stock', { role: 'nurse', body: { name: 'Gel' } })).status, 403);
  const gel = await request('POST', '/api/stock', { role: 'sonographer', body: {
    department: 'Sonography', name: 'Ultrasound gel', quantity: 2, unit: 'bottles', minLevel: 1
  } });
  assert.equal(gel.status, 201);
  // remove + import are admin-only, and removal needs zero stock
  assert.equal((await request('DELETE', '/api/stock/' + gel.body.id, { role: 'sonographer' })).status, 403);
  const blocked = await request('DELETE', '/api/stock/' + gel.body.id);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, 'stock_remaining');
  await request('PATCH', '/api/stock/' + gel.body.id, { body: { quantity: 0, reason: 'Used up' } });
  assert.equal((await request('DELETE', '/api/stock/' + gel.body.id)).status, 200);
  assert.equal((await request('POST', '/api/stock/import', { role: 'scientist', body: { items: [] } })).status, 403);
});

test('request -> approve -> fulfil deducts FEFO; insufficient stays approved; no double deduct', async () => {
  const batchA = (await request('POST', '/api/stock', { body: {
    department: 'Laboratory', name: 'Gloves', quantity: 30, unit: 'boxes', minLevel: 5,
    batchNumber: 'G-EARLY', expiryDate: isoDaysFromToday(60)
  } })).body;
  const batchB = (await request('POST', '/api/stock', { body: {
    department: 'Laboratory', name: 'Gloves', quantity: 50, unit: 'boxes', minLevel: 5,
    batchNumber: 'G-LATE', expiryDate: isoDaysFromToday(300)
  } })).body;
  await request('POST', '/api/stock', { body: {
    department: 'Laboratory', name: 'Gloves', quantity: 999, unit: 'boxes',
    batchNumber: 'G-EXPIRED', expiryDate: isoDaysFromToday(-5)
  } });

  const req1 = await request('POST', '/api/stock-requests', { role: 'scientist', user: 'sci-1', body: { stockItemId: batchB.id, quantity: 40 } });
  assert.equal(req1.status, 201);
  assert.equal(req1.body.itemName, 'Gloves');
  assert.equal(req1.body.unit, 'boxes');

  // cannot fulfil before approval, staff cannot approve
  assert.equal((await request('PATCH', '/api/stock-requests/' + req1.body.id, { body: { status: 'fulfilled' } })).status, 409);
  assert.equal((await request('PATCH', '/api/stock-requests/' + req1.body.id, { role: 'scientist', user: 'sci-1', body: { status: 'approved' } })).status, 403);
  assert.equal((await request('PATCH', '/api/stock-requests/' + req1.body.id, { body: { status: 'approved' } })).body.status, 'approved');

  const done = await request('PATCH', '/api/stock-requests/' + req1.body.id, { body: { status: 'fulfilled' } });
  assert.equal(done.body.status, 'fulfilled');
  const items = (await request('GET', '/api/stock?department=Laboratory')).body.items
    .filter(i => i.name === 'Gloves');
  const byBatch = Object.fromEntries(items.map(i => [i.batchNumber, i.quantity]));
  assert.deepEqual(byBatch, { 'G-EARLY': 0, 'G-LATE': 40, 'G-EXPIRED': 999 }); // FEFO, expired untouched

  // fulfilling again must not deduct again
  const again = await request('PATCH', '/api/stock-requests/' + req1.body.id, { body: { status: 'fulfilled' } });
  assert.equal(again.status, 200);
  const after = (await request('GET', '/api/stock?department=Laboratory')).body.items
    .filter(i => i.name === 'Gloves');
  assert.equal(after.find(i => i.batchNumber === 'G-LATE').quantity, 40);

  const movements = await request('GET', '/api/stock/movements?department=Laboratory');
  const fulfilMoves = movements.body.filter(m => m.referenceId === req1.body.id);
  assert.equal(fulfilMoves.length, 2);
  assert.ok(fulfilMoves.every(m => m.type === 'issue'));

  // insufficient usable stock (expired does not count): stays approved
  const req2 = await request('POST', '/api/stock-requests', { role: 'scientist', user: 'sci-1', body: { itemName: 'Gloves', department: 'Laboratory', quantity: 41, unit: 'boxes' } });
  await request('PATCH', '/api/stock-requests/' + req2.body.id, { body: { status: 'approved' } });
  const short = await request('PATCH', '/api/stock-requests/' + req2.body.id, { body: { status: 'fulfilled' } });
  assert.equal(short.status, 409);
  assert.equal(short.body.error, 'insufficient_stock');
  assert.equal(short.body.available, 40);
  assert.equal(short.body.expiredQuantity, 999);
  const still = (await request('GET', '/api/stock-requests?status=approved')).body;
  assert.ok(still.some(r => r.id === req2.body.id));

  // receive more, then fulfil succeeds
  await request('POST', '/api/stock/' + batchB.id + '/movements', { body: { type: 'receive', quantity: 10 } });
  assert.equal((await request('PATCH', '/api/stock-requests/' + req2.body.id, { body: { status: 'fulfilled' } })).body.status, 'fulfilled');

  // unit mismatch blocks fulfilment with a clear message
  const req3 = await request('POST', '/api/stock-requests', { role: 'scientist', user: 'sci-1', body: { itemName: 'Gloves', department: 'Laboratory', quantity: 1, unit: 'pairs' } });
  await request('PATCH', '/api/stock-requests/' + req3.body.id, { body: { status: 'approved' } });
  const mismatch = await request('PATCH', '/api/stock-requests/' + req3.body.id, { body: { status: 'fulfilled' } });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.error, 'unit_mismatch');
});

test('legacy localStorage import is idempotent and never overwrites server stock', async () => {
  const legacy = [
    { id: 'stk-aaa', department: 'Laboratory', name: 'Plain tubes', quantity: 25, unit: 'pcs', minLevel: 10 },
    { id: 'stk-bbb', department: 'Sonography', name: 'Probe covers', quantity: 12, unit: 'pcs', minLevel: 5 },
    { id: 'stk-ccc', department: 'Laboratory', name: 'EDTA tubes', quantity: 777, unit: 'pcs', minLevel: 20 } // already on server under batch LOT-A: must not double-count
  ];
  const first = await request('POST', '/api/stock/import', { body: { items: legacy } });
  assert.equal(first.body.imported, 2);
  assert.equal(first.body.skipped, 1); // EDTA tubes already on server under a batch

  const second = await request('POST', '/api/stock/import', { body: { items: legacy } });
  assert.equal(second.body.imported, 0);
  assert.equal(second.body.skipped, 3);

  // a different browser with different legacy ids but same items: still no double count
  const otherBrowser = legacy.map(i => ({ ...i, id: i.id + '-other', quantity: 1 }));
  const third = await request('POST', '/api/stock/import', { body: { items: otherBrowser } });
  assert.equal(third.body.imported, 0);
  assert.equal(third.body.skipped, 3);

  const tubes = (await request('GET', '/api/stock?department=Laboratory')).body.items
    .find(i => i.name === 'Plain tubes');
  assert.equal(tubes.quantity, 25);
  const movements = await request('GET', '/api/stock/movements?itemId=' + tubes.id);
  assert.equal(movements.body.length, 1);
  assert.match(movements.body[0].reason, /Imported from browser/);
});

test('v8.1 department scope: role x department matrix, tampering, guessed IDs', async () => {
  // Seed one item per department (admin).
  const lab = (await request('POST', '/api/stock', { body: { department: 'Laboratory', name: 'Scope Lab Item', quantity: 10, unit: 'pcs' } })).body;
  const rad = (await request('POST', '/api/stock', { body: { department: 'Radiography', name: 'Scope Rad Item', quantity: 10, unit: 'pcs' } })).body;
  const son = (await request('POST', '/api/stock', { body: { department: 'Sonography', name: 'Scope Son Item', quantity: 10, unit: 'pcs' } })).body;
  const roles = { scientist: 'Laboratory', radiographer: 'Radiography', radiologist: 'Radiography', sonographer: 'Sonography' };
  const items = { Laboratory: lab, Radiography: rad, Sonography: son };

  for (const [role, dept] of Object.entries(roles)) {
    // list: only own department, even with no filter
    const list = await request('GET', '/api/stock', { role });
    assert.equal(list.status, 200, role);
    assert.equal(list.body.scopeDepartment, dept, role);
    assert.ok(list.body.items.every(i => i.department === dept), role + ' list scoped');
    assert.ok(list.body.items.some(i => i.id === items[dept].id), role + ' sees own');
    // explicit other-department filter: 403
    for (const other of Object.keys(items).filter(d => d !== dept)) {
      assert.equal((await request('GET', '/api/stock?department=' + other, { role })).status, 403, role + ' list ' + other);
      assert.equal((await request('GET', '/api/stock/summary?department=' + other, { role })).status, 403, role + ' summary ' + other);
      assert.equal((await request('GET', '/api/stock/movements?department=' + other, { role })).status, 403, role + ' movements ' + other);
      assert.equal((await request('GET', '/api/stock/movements?itemId=' + items[other].id, { role })).status, 403, role + ' guessed item movements');
      // tampered department on create / request
      assert.equal((await request('POST', '/api/stock', { role, body: { department: other, name: 'Tamper ' + role, quantity: 1 } })).status,
        role === 'radiologist' ? 403 : 403, role + ' create tamper');
      assert.equal((await request('POST', '/api/stock-requests', { role, body: { department: other, itemName: 'Tamper', quantity: 1 } })).status, 403, role + ' request tamper');
      assert.equal((await request('POST', '/api/stock-requests', { role, body: { stockItemId: items[other].id, quantity: 1 } })).status, 403, role + ' request guessed item');
      assert.equal((await request('GET', '/api/stock-requests?department=' + other, { role })).status, 403, role + ' requests list ' + other);
    }
    // summary scoped
    const summary = await request('GET', '/api/stock/summary', { role });
    assert.equal(summary.body.scopeDepartment, dept, role);
    assert.ok([...summary.body.lowItems, ...summary.body.expiredItems, ...summary.body.expiringSoonItems]
      .every(i => i.department === dept), role + ' summary scoped');
    // movements scoped
    const moves = await request('GET', '/api/stock/movements', { role });
    assert.ok(moves.body.every(m => m.department === dept), role + ' movements scoped');
    // requests list scoped (department-wide)
    const reqs = await request('GET', '/api/stock-requests', { role });
    assert.ok(reqs.body.every(r => r.department === dept), role + ' requests scoped');
  }

  // manage: own department works, other department guessed ID 403
  assert.equal((await request('POST', '/api/stock/' + lab.id + '/movements', { role: 'scientist', body: { type: 'receive', quantity: 1 } })).status, 201);
  assert.equal((await request('POST', '/api/stock/' + rad.id + '/movements', { role: 'scientist', body: { type: 'receive', quantity: 1 } })).status, 403);
  assert.equal((await request('PATCH', '/api/stock/' + rad.id, { role: 'scientist', body: { minLevel: 1 } })).status, 403);
  assert.equal((await request('PATCH', '/api/stock/' + lab.id, { role: 'scientist', body: { department: 'Radiography' } })).status, 403);
  assert.equal((await request('POST', '/api/stock/' + son.id + '/movements', { role: 'radiographer', body: { type: 'issue', quantity: 1 } })).status, 403);
  // radiologist: view/request Radiography, cannot manage
  assert.equal((await request('POST', '/api/stock/' + rad.id + '/movements', { role: 'radiologist', body: { type: 'receive', quantity: 1 } })).status, 403);
  const radReq = await request('POST', '/api/stock-requests', { role: 'radiologist', user: 'rad-1', body: { stockItemId: rad.id, quantity: 2 } });
  assert.equal(radReq.status, 201);
  assert.equal(radReq.body.department, 'Radiography');
  // department-wide: radiographer sees radiologist's Radiography request
  const radList = await request('GET', '/api/stock-requests', { role: 'radiographer' });
  assert.ok(radList.body.some(r => r.id === radReq.body.id));
  // scientist does not
  const labList = await request('GET', '/api/stock-requests', { role: 'scientist' });
  assert.ok(!labList.body.some(r => r.id === radReq.body.id));

  // no-department roles: no view/request/manage
  for (const role of ['doctor', 'nurse', 'receptionist', 'billing', 'pharmacist']) {
    assert.equal((await request('GET', '/api/stock', { role })).status, 403, role);
    assert.equal((await request('GET', '/api/stock/summary', { role })).status, 403, role);
    assert.equal((await request('GET', '/api/stock/movements', { role })).status, 403, role);
    assert.equal((await request('GET', '/api/stock-requests', { role })).status, 403, role);
    assert.equal((await request('POST', '/api/stock-requests', { role, body: { itemName: 'X', quantity: 1 } })).status, 403, role);
    assert.equal((await request('POST', '/api/stock', { role, body: { name: 'X', quantity: 1 } })).status, 403, role);
  }

  // Pharmacy is not a department
  assert.equal((await request('POST', '/api/stock', { body: { department: 'Pharmacy', name: 'Nope', quantity: 1 } })).status, 400);
  assert.equal((await request('POST', '/api/stock-requests', { body: { department: 'Pharmacy', itemName: 'Nope', quantity: 1 } })).status, 400);

  // admin sees/manages all; fulfilment deducts correct department
  const all = await request('GET', '/api/stock');
  assert.equal(all.body.scopeDepartment, null);
  for (const item of [lab, rad, son]) assert.ok(all.body.items.some(i => i.id === item.id));
  assert.equal((await request('PATCH', '/api/stock-requests/' + radReq.body.id, { body: { status: 'approved' } })).status, 200);
  assert.equal((await request('PATCH', '/api/stock-requests/' + radReq.body.id, { body: { status: 'fulfilled' } })).status, 200);
  const radAfter = (await request('GET', '/api/stock?department=Radiography')).body.items.find(i => i.id === rad.id);
  assert.equal(radAfter.quantity, 8);
  const labAfter = (await request('GET', '/api/stock?department=Laboratory')).body.items.find(i => i.id === lab.id);
  assert.equal(labAfter.quantity, 11); // untouched by Radiography fulfilment
});
