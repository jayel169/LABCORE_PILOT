// v8913-generic-services.test.js — Jacob: "remove those services from
// the price management list — radiology services, other services etc".
// The 9 generic defaults must not seed, must be archived on upgrade,
// and must not touch real lab/imaging prices, custom services, or
// historical bills.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8913-svc-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8913-svc.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const catalogue = require('../db/default-catalogue');
const { archiveGenericServices, GENERIC_SERVICES } = require('../utils/seed-catalogue');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      req.user = { id: 'test-admin', name: 'Test Admin (Demo)', role: 'admin' };
      next();
    }
  })
};
require('express-async-errors');
const app = express();
app.use(express.json());
app.use('/api', require('../routes/misc'));
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));

let server; let baseUrl;
test.before(async () => {
  await db.ready;
  // Upgraded DB: all 9 generic rows + a renamed custom service + real prices.
  for (const [key, [code, name]] of Object.entries(GENERIC_SERVICES)) {
    await db.prepare('INSERT INTO prices (category, key, data_json) VALUES (?,?,?)')
      .run('services', key, JSON.stringify({ price: 20, code, name, category: 'consultation', currency: 'GHS' }));
  }
  await db.prepare('INSERT INTO prices (category, key, data_json) VALUES (?,?,?)')
    .run('services', 'HomeVisit', JSON.stringify({ price: 150, code: 'SVC-HOME', name: 'Home Visit (custom)', category: 'consultation' }));
  await db.prepare('INSERT INTO prices (category, key, data_json) VALUES (?,?,?)')
    .run('labTests', 'Full Blood Count (FBC)', JSON.stringify({ price: 60, code: 'FBC', name: 'Full Blood Count (FBC)' }));
  await db.prepare('INSERT INTO prices (category, key, data_json) VALUES (?,?,?)')
    .run('imaging', 'Chest X-Ray', JSON.stringify({ price: 120, code: 'CXR', name: 'Chest X-Ray' }));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('generic services removed: no seed defaults, archived on upgrade, custom + real prices kept', async () => {
  assert.deepEqual(catalogue.PRICES.services, {}, 'fresh install seeds no generic services');
  assert.ok(Object.keys(catalogue.PRICES.labTests).length > 0, 'lab prices still seed');

  const first = await archiveGenericServices();
  assert.equal(first.archived, 9, 'all 9 generic rows archived');
  const second = await archiveGenericServices();
  assert.equal(second.archived, 0, 'idempotent');

  const res = await fetch(baseUrl + '/api/prices');
  const prices = await res.json();
  for (const key of Object.keys(GENERIC_SERVICES)) {
    assert.equal(prices.services[key], undefined, key + ' gone from Price Management API');
  }
  assert.equal(prices.services.HomeVisit.price, 150, 'custom service preserved');
  assert.equal(prices.labTests['Full Blood Count (FBC)'].price, 60);
  assert.equal(prices.imaging['Chest X-Ray'].price, 120);

  const audit = await db.prepare(
    "SELECT COUNT(*) AS n FROM audit_log WHERE event = 'price.migrated'").get();
  assert.equal(Number(audit.n), 9, 'archive audited');

  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'price-management.html'), 'utf8');
  assert.ok(!page.includes("'Radiology': { name: 'Radiology Service'"),
    'page injects no generic defaults');
  const pricing = fs.readFileSync(path.join(__dirname, '..', '..', 'shared', 'labcore-pricing.js'), 'utf8');
  assert.ok(pricing.includes('services: {}'), 'shared pricing defaults empty');
  assert.ok(pricing.includes('dropGenericServices'), 'stale browser copies filtered');
});
