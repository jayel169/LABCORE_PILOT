// v8.9.35 — owner-only clear patient data only (staff/config intact)
// + registration age units Days/Weeks/Months/Years. Fictional data only.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
require('express-async-errors');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const age = require('../utils/patient-age');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8935-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8935.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';
process.env.JWT_SECRET = 'v8935-test-secret-not-real';
process.env.AUDIT_HMAC_KEY = 'v8935-test-audit-key-not-real';

const db = require('../db');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    requireAuth(req, _res, next) {
      req.user = { id: req.get('x-test-user') || 'owner-demo', name: 'Demo User',
        role: req.get('x-test-role') || 'admin', effectiveRoles: [], permissions: [] };
      req.tokenHash = 'keep-token';
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'forbidden', message: 'Admin only.' });
    },
    requireStepUp(req, res, next) {
      if (req.get('x-test-stepup') === 'no') {
        return res.status(403).json({ error: 'step_up_required', message: 'Confirm your password.' });
      }
      next();
    }
  })
};
const app = express();
app.use(express.json());
app.use('/api/backup', require('../routes/backup'));
app.use('/api/patients', require('../routes/patients'));
app.use((err, _req, res, _next) => res.status(err.status || 500)
  .json({ error: err.error || 'server_error', message: err.message }));

let server; let baseUrl;
async function request(method, route, { user = 'owner-demo', role = 'admin', stepup, body } = {}) {
  const headers = { 'content-type': 'application/json', 'x-test-user': user, 'x-test-role': role };
  if (stepup) headers['x-test-stepup'] = stepup;
  const response = await fetch(baseUrl + route, {
    method, headers, body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed };
}
const count = async t => Number((await db.prepare('SELECT COUNT(*) AS c FROM "' + t + '"').get()).c);
const hashRows = async t => crypto.createHash('sha256')
  .update(JSON.stringify(await db.prepare('SELECT * FROM "' + t + '" ORDER BY 1,2').all())).digest('hex');

test('v8.9.35 patient clear + age units', async (t) => {
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
  t.after(() => server.close());

  await t.test('age utility: exact days, display, validation', () => {
    const now = new Date('2027-01-01T12:00:00Z');
    assert.equal(age.displayAge('2026-12-29', now), '3 days');
    assert.equal(age.displayAge('2026-12-18', now), '2 weeks');
    assert.equal(age.displayAge('2026-07-01', now), '6 months');
    assert.equal(age.displayAge('2020-01-01', now), '7 years');
    assert.equal(age.ageDays('2026-12-29', now), 3);
    assert.equal(age.ageDays(age.validateAgeInput({ ageValue: 2, ageUnit: 'weeks' }, now).dob, now), 14);
    assert.equal(age.validateAgeInput({ ageValue: 6, ageUnit: 'months' }, now).dob, '2026-07-01');
    assert.ok(age.validateAgeInput({ ageValue: -1, ageUnit: 'days' }, now).error);
    assert.ok(age.validateAgeInput({ ageValue: 999, ageUnit: 'years' }, now).error);
    assert.ok(age.validateAgeInput({ dob: '2027-02-01' }, now).error);
    assert.ok(age.validateAgeInput({ ageValue: 3, ageUnit: 'fortnights' }, now).error);
  });

  await t.test('seed fictional config + patient data', async () => {
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO staff (id,name,role,pin_hash,password_hash,status,created_at,is_owner,admin_permissions_json,sidebar_permissions_json,professional_title)
      VALUES ('owner-demo','Owner Demo','admin','pin-hash','pw-hash','active',?,1,NULL,NULL,NULL)`).run(now);
    await db.prepare(`INSERT INTO staff (id,name,role,pin_hash,password_hash,status,created_at,is_owner,admin_permissions_json,sidebar_permissions_json,professional_title)
      VALUES ('delegated-demo','Delegated Demo','admin','pin2','pw2','active',?,0,'["backup"]','["backup.html"]','')`).run(now);
    await db.prepare(`INSERT INTO staff (id,name,role,pin_hash,password_hash,status,created_at,is_owner,professional_title)
      VALUES ('sci-demo','Sci Demo','scientist','pin3','pw3','active',?,0,'MSc MLS')`).run(now);
    await db.prepare("INSERT INTO panels (id,name,code,data_json) VALUES ('p1','CRP','CRP',?)")
      .run(JSON.stringify({ analytes: [{ name: 'CRP', unit: 'mg/L' }] }));
    await db.prepare("INSERT INTO reference_ranges (panel_id,data_json) VALUES ('p1',?)")
      .run(JSON.stringify({ ranges: [{ minAgeDays: 0, maxAgeDays: 28, low: 0, high: 5 }] }));
    await db.prepare("INSERT INTO prices (category,key,data_json) VALUES ('labTests','CRP',?)")
      .run(JSON.stringify({ price: 50 }));
    await db.prepare("INSERT INTO settings (key,value) VALUES ('facility',?)")
      .run(JSON.stringify({ name: 'Demo Centre', theme: 'teal' }));
    await db.prepare("INSERT INTO settings (key,value) VALUES ('payoverride:V1','{}')").run();
    await db.prepare("INSERT INTO stock_items (id,department,name,name_key,quantity,created_at,updated_at) VALUES ('s1','Laboratory','Gloves','gloves',10,?,?)").run(now, now);
    await db.prepare("INSERT INTO reserved_ids (entity_type,entity_id,issued_at) VALUES ('patient','P-0001',?)").run(now);
    await db.prepare("INSERT INTO sessions (token,staff_id,issued_at,expires_at) VALUES ('keep-token','owner-demo',?,?)").run(now, now);
    await db.prepare("INSERT INTO sessions (token,staff_id,issued_at,expires_at) VALUES ('other-token','sci-demo',?,?)").run(now, now);
    const baby = await request('POST', '/api/patients', { body: {
      id: 'P-1001', fullName: 'Demo Baby', sex: 'Female', ageValue: 3, ageUnit: 'days' } });
    assert.equal(baby.status, 200, JSON.stringify(baby.body));
    const fetched = await request('GET', '/api/patients/P-1001');
    assert.equal(fetched.body.ageDisplay, '3 days', JSON.stringify(fetched.body));
    assert.equal(fetched.body.ageValue, 3);
    assert.equal(fetched.body.ageUnit, 'days');
    await db.prepare(`INSERT INTO encounters (visit_id,patient_id,date,service,status,data_json,created_at)
      VALUES ('V1','P-1001',?,'Laboratory','open','{}',?)`).run(now, now);
    await db.prepare(`INSERT INTO orders (id,encounter_id,patient_id,type,item,status,data_json)
      VALUES ('O1','V1','P-1001','Laboratory','CRP','validated','{}')`).run();
    await db.prepare(`INSERT INTO billing_payments (id,visit_id,patient_id,amount,method,status,created_at,data_json)
      VALUES ('PAY1','V1','P-1001',50,'cash','paid',?,'{}')`).run(now);
    await db.prepare(`INSERT INTO notifications (id,staff_name,kind,title,at)
      VALUES ('N1','Sci Demo','result','Demo Baby result',?)`).run(now);
  });

  await t.test('invalid age rejected, existing patient unchanged', async () => {
    const bad = await request('POST', '/api/patients', { body: {
      id: 'P-BAD', fullName: 'Bad Age', sex: 'Male', ageValue: 500, ageUnit: 'years' } });
    assert.ok(bad.status >= 400);
    const future = await request('POST', '/api/patients', { body: {
      id: 'P-BAD2', fullName: 'Future', sex: 'Male', dob: '2999-01-01' } });
    assert.ok(future.status >= 400);
    assert.equal(await count('patients'), 1);
  });

  await t.test('delegated admin, wrong confirmation and step-up blocked', async () => {
    const prev = await request('GET', '/api/backup/clear-patients/preview', { user: 'delegated-demo' });
    assert.equal(prev.status, 403);
    const del = await request('POST', '/api/backup/clear-patients',
      { user: 'delegated-demo', body: { confirm: 'CLEAR PATIENT DATA' } });
    assert.equal(del.status, 403);
    const wrong = await request('POST', '/api/backup/clear-patients', { body: { confirm: 'yes' } });
    assert.equal(wrong.status, 400);
    const step = await request('POST', '/api/backup/clear-patients',
      { stepup: 'no', body: { confirm: 'CLEAR PATIENT DATA' } });
    assert.equal(step.status, 403);
    assert.equal(step.body.error, 'step_up_required');
    assert.equal(await count('patients'), 1);
  });

  await t.test('backup snapshot failure refuses with no deletion', async () => {
    const patientClear = require('../utils/patient-clear');
    await assert.rejects(
      patientClear.runClear({ snapshotFn: async () => { throw new Error('disk full'); } }),
      /snapshot failed/);
    assert.equal(await count('patients'), 1);
    assert.equal(await count('staff'), 3);
  });

  await t.test('owner preview then clear: config/staff intact, patient data zero', async () => {
    const staffBefore = await hashRows('staff');
    const panelsBefore = await hashRows('panels');
    const rangesBefore = await hashRows('reference_ranges');
    const pricesBefore = await hashRows('prices');
    const prev = await request('GET', '/api/backup/clear-patients/preview');
    assert.equal(prev.status, 200, JSON.stringify(prev.body));
    assert.equal(prev.body.clear.patients, 1);
    assert.equal(prev.body.preserve.staff, 3);
    assert.ok(prev.body.preservedLabels.join(' ').includes('All staff accounts intact'));
    const res = await request('POST', '/api/backup/clear-patients',
      { body: { confirm: 'CLEAR PATIENT DATA' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    for (const table of ['patients','encounters','orders','billing_payments']) {
      assert.equal(await count(table), 0, table + ' cleared');
    }
    assert.equal(await hashRows('staff'), staffBefore, 'staff accounts/titles/permissions/passwords intact');
    assert.equal(await hashRows('panels'), panelsBefore);
    assert.equal(await hashRows('reference_ranges'), rangesBefore);
    assert.equal(await hashRows('prices'), pricesBefore);
    assert.equal((await db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE title LIKE '%Demo Baby%'").get()).c, 0,
      'patient notifications cleared (only completion alerts remain)');
    assert.equal(await count('stock_items'), 0, 'v8.9.49: stock cleared too');
    assert.equal(prev.body.clear.stock_items, 1, 'preview shows stock count');
    assert.ok(await count('reserved_ids') >= 1, 'reserved IDs preserved — never reused');
    assert.ok(await db.prepare("SELECT 1 AS x FROM reserved_ids WHERE entity_id='P-0001'").get());
    const facility = await db.prepare("SELECT value FROM settings WHERE key='facility'").get();
    assert.ok(facility && facility.value.includes('Demo Centre'));
    assert.equal((await db.prepare("SELECT COUNT(*) AS c FROM settings WHERE key LIKE 'payoverride:%'").get()).c, 0);
    const sessions = await db.prepare('SELECT token FROM sessions').all();
    assert.deepEqual(sessions.map(s => s.token), ['keep-token'], 'other sessions revoked, accounts kept');
    const audit = await db.prepare(
      "SELECT note FROM audit_log WHERE event='system.patient_clear_completed'").all();
    assert.ok(audit.length >= 1);
    assert.ok(!audit[0].note.includes('Demo Baby'), 'no patient identifiers in audit note');
  });

  await t.test('UI + version', () => {
    const backup = read('backup.html');
    assert.ok(backup.includes('Clear patient / test clinical data + stock'));
    assert.ok(backup.includes('All staff accounts intact'));
    assert.ok(backup.includes('CLEAR PATIENT DATA'));
    const reg = read('patient-registration.html');
    assert.ok(reg.includes('np_ageUnit') && reg.includes('ep_ageUnit'));
    assert.ok(reg.includes('>Days<') && reg.includes('>Weeks<') &&
      reg.includes('>Months<') && reg.includes('>Years<'));
    assert.ok(read('service-worker.js').includes('labcore-v8.9.51'));
    assert.ok(read('dashboard.html').includes("What's new in v8.9.51"));
    assert.ok(read('shared/labcore-utils.js').includes('lcAgeDays'));
  });
});
