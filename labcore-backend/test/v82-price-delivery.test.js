// Price policy, updated v8.9.44: all view; admin + receptionist edit
// every price; Lab Scientist/Lab Manager add/update Laboratory only
// (audit) + delivery PIN reissue.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v82-'));
process.env.DB_PATH = path.join(tempDir, 'v82.sqlite');
delete process.env.DATABASE_URL;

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
        ? next()
        : res.status(403).json({ error: 'Forbidden' });
    },
    requireStepUp(req, _res, next) { next(); }
  }
};

const app = express();
app.use(express.json());
app.use('/api', require('../routes/misc'));
app.use('/api/patients', require('../routes/patients'));
app.use('/api/deliveries', require('../routes/deliveries'));
app.use('/api/imaging', require('../routes/imaging'));

let server, baseUrl;
async function request(method, route, { role = 'admin', body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role, 'x-test-user': 'test-' + role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch (e) {}
  return { status: response.status, body: parsed, text };
}
const putPrice = (role, category, key, body) =>
  request('PUT', '/api/prices/' + category + '/' + encodeURIComponent(key), { role, body });

test('price policy (v8.9.44 scientist lab prices) + delivery PIN reissue', async (t) => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = 'http://127.0.0.1:' + server.address().port;
  t.after(() => server.close());

  await t.test('scientist creates lab test + price, registers patient, bill is correct', async () => {
    const panel = await request('PUT', '/api/panels/PANEL-V82', {
      role: 'scientist',
      body: { id: 'PANEL-V82', name: 'Demo Vitamin Panel', code: 'VIT', tests: [{ name: 'Vitamin D', code: 'VITD' }] }
    });
    assert.equal(panel.status, 200, panel.text);
    // v8.9.44: scientist CAN add the Laboratory price; receptionist
    // then updates it to the centre price.
    assert.equal((await putPrice('scientist', 'labTests', 'Demo Vitamin Panel',
      { name: 'Demo Vitamin Panel', price: 1 })).status, 200);
    const price = await putPrice('receptionist', 'labTests', 'Demo Vitamin Panel',
      { name: 'Demo Vitamin Panel', code: 'VIT', category: 'Laboratory', price: 85 });
    assert.equal(price.status, 200, price.text);
    assert.equal(price.body.department, 'Laboratory');

    const patient = {
      id: 'PAT-V82-1', fullName: 'Demo Patient (fictional)', mobile: '+233200000001',
      encounters: [{
        visitId: 'VIS-V82-1', service: 'Laboratory', status: 'Waiting',
        orders: [{ id: 'ORD-V82-1', type: 'Laboratory', item: 'Demo Vitamin Panel', status: 'Pending' }],
        billing: [{ item: 'Demo Vitamin Panel', amount: 1 }]
      }]
    };
    const saved = await request('POST', '/api/patients', { role: 'scientist', body: patient });
    assert.equal(saved.status, 200, saved.text);
    const stored = JSON.parse((await db.prepare('SELECT data_json FROM patients WHERE id=?').get('PAT-V82-1')).data_json);
    const line = stored.encounters[0].billing.find(l => l.item === 'Demo Vitamin Panel');
    assert.ok(line, 'billing line exists');
    assert.equal(line.amount, 85, 'server price applied, client amount ignored');
  });

  await t.test('admin/receptionist edit matrix + read-only roles + clear messages', async () => {
    // Receptionist edits every category; department roles are read-only.
    assert.equal((await putPrice('receptionist', 'imaging', 'X-Ray Demo', { name: 'X-Ray Demo', code: 'XR-DEMO', category: 'XR', price: 100 })).status, 200);
    assert.equal((await putPrice('receptionist', 'imaging', 'Demo Ultrasound', { name: 'Demo Ultrasound', code: 'US-DEMO', category: 'US', price: 200 })).status, 200);
    for (const role of ['scientist', 'lab_manager', 'radiographer', 'radiologist', 'sonographer']) {
      const cross = await putPrice(role, 'imaging', 'X-Ray Demo', { name: 'X-Ray Demo', code: 'XR-DEMO', category: 'XR', price: 1 });
      assert.equal(cross.status, 403, role + ' cannot edit imaging prices');
    }
    // Scientist/manager lab add+update works; delete/clear blocked.
    assert.equal((await putPrice('lab_manager', 'labTests', 'Demo Vitamin Panel',
      { name: 'Demo Vitamin Panel', code: 'VIT', category: 'Laboratory', price: 85 })).status, 200);
    assert.equal((await request('DELETE', '/api/prices/labTests/' +
      encodeURIComponent('Demo Vitamin Panel'), { role: 'scientist' })).status, 403);
    assert.equal((await request('POST', '/api/prices/clear-all',
      { role: 'scientist', body: { confirm: 'CLEAR PRICES' } })).status, 403);
    // View-only roles: can view all, cannot write/delete
    for (const role of ['billing', 'doctor', 'nurse', 'pharmacist']) {
      const view = await request('GET', '/api/prices', { role });
      assert.equal(view.status, 200, role + ' views prices');
      assert.equal(view.body.labTests['Demo Vitamin Panel'].price, 85);
      const write = await putPrice(role, 'labTests', 'Demo Vitamin Panel', { price: 1 });
      assert.equal(write.status, 403, role + ' cannot write');
      assert.match(write.body.message, /can view prices but cannot change/);
      assert.equal((await request('DELETE', '/api/prices/labTests/' + encodeURIComponent('Demo Vitamin Panel'), { role })).status, 403);
    }
    // Services/pharmacy: admin + receptionist only
    assert.equal((await putPrice('scientist', 'services', 'OPD', { price: 1 })).status, 403);
    assert.equal((await putPrice('pharmacist', 'pharmacy', 'Demo Drug', { price: 5 })).status, 403);
    assert.equal((await putPrice('admin', 'services', 'OPD', { name: 'OPD Consultation', price: 30 })).status, 200);
    assert.equal((await putPrice('receptionist', 'pharmacy', 'Demo Drug', { name: 'Demo Drug', price: 5 })).status, 200);
    // Sync: scientist inserts Laboratory only; imaging skipped.
    const sync = await request('POST', '/api/prices/sync', {
      role: 'scientist',
      body: { labTests: { 'Sync Sneak': { name: 'Sync Sneak', price: 9 } },
              imaging: { 'Sync X-Ray': { name: 'Sync X-Ray', price: 9 } } }
    });
    assert.equal(sync.status, 200);
    assert.equal(sync.body.inserted, 1);
    assert.equal(sync.body.skipped, 1);
    const syncOk = await request('POST', '/api/prices/sync', {
      role: 'receptionist',
      body: { imaging: { 'Sync X-Ray': { name: 'Sync X-Ray', price: 9 } } }
    });
    assert.equal(syncOk.body.inserted, 1);
  });

  await t.test('price history records who, old and new', async () => {
    await putPrice('receptionist', 'labTests', 'Demo Vitamin Panel',
      { name: 'Demo Vitamin Panel', code: 'VIT', category: 'Laboratory', price: 90 });
    const history = await request('GET', '/api/prices/history', { role: 'receptionist' });
    assert.equal(history.status, 200);
    const row = history.body.find(r => r.item === 'Demo Vitamin Panel' && r.newValue === 90);
    assert.ok(row, 'history row present');
    assert.equal(row.oldValue, 85);
    assert.equal(row.by, 'Test receptionist');
    assert.equal(row.role, 'receptionist');
    assert.equal(row.department, 'Laboratory');
    const audit = await db.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE event='price.changed' AND entity_id='labTests:Demo Vitamin Panel'"
    ).get();
    assert.ok(Number(audit.n) >= 2, 'audit log entries written');
  });

  await t.test('imaging procedure creation is department-scoped', async () => {
    assert.equal((await request('POST', '/api/imaging/procedures', {
      role: 'sonographer', body: { name: 'Demo Pelvic Scan V82', modality: 'US', code: 'US-V82' }
    })).status, 201);
    const blocked = await request('POST', '/api/imaging/procedures', {
      role: 'sonographer', body: { name: 'Demo Xray V82', modality: 'XR', code: 'XR-V82' }
    });
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.message, /only add Sonography/);
    assert.equal((await request('POST', '/api/imaging/procedures', {
      role: 'radiographer', body: { name: 'Demo Pelvic Scan V82b', modality: 'US', code: 'US-V82B' }
    })).status, 403);
  });

  await t.test('delivery PIN shown once; reissue revokes old, new PIN works, audited', async () => {
    const now = new Date().toISOString();
    await db.prepare(
      'INSERT INTO encounters (visit_id, patient_id, service, status, created_at, data_json) VALUES (?,?,?,?,?,?)'
    ).run('VIS-V82-1', 'PAT-V82-1', 'Laboratory', 'Completed', now, '{}')
      .catch(() => {});
    await db.prepare(
      "INSERT INTO orders (id, encounter_id, patient_id, type, item, status, result_status, ordered_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)"
    ).run('ORD-V82-VAL', 'VIS-V82-1', 'PAT-V82-1', 'Laboratory', 'Demo Vitamin Panel', 'Validated', 'Validated', now, '{}');

    const created = await request('POST', '/api/deliveries', {
      role: 'scientist',
      body: {
        channel: 'whatsapp', recipient: '+233200000001', recipientName: 'Demo Patient',
        reportRef: 'LAB-VIS-V82-1', patientId: 'PAT-V82-1', visitId: 'VIS-V82-1', ttlHours: 24
      }
    });
    assert.equal(created.status, 200, created.text);
    assert.match(created.body.pin, /^\d{8}$/, 'PIN returned once at creation');
    const storedPin = (await db.prepare('SELECT pin FROM deliveries WHERE id=?').get(created.body.id)).pin;
    assert.notEqual(storedPin, created.body.pin, 'plaintext PIN is not stored');
    assert.ok(storedPin.startsWith('$2'), 'PIN stored as bcrypt hash');

    // List never exposes PIN, includes visit/recipient/expiry/opens/status fields
    const list = await request('GET', '/api/deliveries/patient/PAT-V82-1', { role: 'scientist' });
    assert.equal(list.status, 200);
    assert.equal(JSON.stringify(list.body).includes(created.body.pin), false);
    assert.equal(list.body[0].visitId, 'VIS-V82-1');
    assert.ok('downloads' in list.body[0] && 'expiresAt' in list.body[0] && 'revoked' in list.body[0]);

    // Reissue requires a reason
    assert.equal((await request('POST', '/api/deliveries/' + created.body.id + '/reissue',
      { role: 'scientist', body: { reason: 'lost' } })).status, 400);

    const reissued = await request('POST', '/api/deliveries/' + created.body.id + '/reissue', {
      role: 'scientist', body: { reason: 'Patient lost the PIN' }
    });
    assert.equal(reissued.status, 200, reissued.text);
    assert.match(reissued.body.pin, /^\d{8}$/);
    assert.notEqual(reissued.body.id, created.body.id);

    // Old link revoked; old PIN useless; new PIN verifies
    assert.equal((await request('GET', '/api/deliveries/public/' + created.body.id, { role: 'receptionist' })).status, 403);
    const oldVerify = await request('POST', '/api/deliveries/public/' + created.body.id + '/verify',
      { role: 'receptionist', body: { pin: created.body.pin } });
    assert.equal(oldVerify.status, 403);
    const newVerify = await request('POST', '/api/deliveries/public/' + reissued.body.id + '/verify',
      { role: 'receptionist', body: { pin: reissued.body.pin } });
    assert.equal(newVerify.status, 200, newVerify.text);
    assert.equal(newVerify.body.ok, true);

    const audit = await db.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE event='report.link_reissued' AND entity_id=?"
    ).get(reissued.body.id);
    assert.equal(Number(audit.n), 1, 'reissue audit-logged');
  });

  await t.test('WhatsApp message/template carries link only, never PIN or results', async () => {
    const fs2 = require('node:fs');
    const deliveryJs = fs2.readFileSync(path.join(__dirname, '..', '..', 'shared', 'labcore-delivery.js'), 'utf8');
    const msgFn = deliveryJs.slice(deliveryJs.indexOf('lcDeliveryMessageText'), deliveryJs.indexOf('CHANNEL DELIVERY'));
    assert.ok(!/delivery\.pin|\.pin\b/.test(msgFn), 'manual WhatsApp message has no PIN');
    assert.match(msgFn, /PIN, sent separately/);
    const wa = require('../utils/whatsapp');
    const tpl = wa.TEMPLATES ? wa.TEMPLATES.results_ready : null;
    if (tpl) {
      assert.ok(!/\{pin\}|pin:/i.test(tpl.body || ''), 'automatic template has no PIN placeholder');
    }
  });
});
