// scripts/payment-smoke.js
// End-to-end check of the payment rule against a RUNNING server.
//   node labcore-backend/scripts/payment-smoke.js http://localhost:4000
// Needs ADMIN_EMAIL plus ADMIN_PIN (first run) or ADMIN_PASSWORD in the
// environment (same database as the server; DB_PATH if not the default).
// It writes test patients/visits (ids start with SMK-) straight into the database the server uses.
'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const bcrypt = require('bcryptjs');
const db = require('../db');

const BASE = process.argv[2] || 'http://localhost:4000';
const ADMIN = { email: process.env.ADMIN_EMAIL || process.env.BOOTSTRAP_ADMIN_EMAIL,
  password: process.env.ADMIN_PASSWORD || process.env.BOOTSTRAP_ADMIN_PASSWORD || 'Smoke-Admin-Pass-123',
  pin: process.env.ADMIN_PIN };
let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : '')); }
}
async function call(method, p, token, body) {
  const r = await fetch(BASE + '/api' + p, {
    method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}
async function login(email, password) { const r = await call('POST', '/auth/login', null, { email, password }); return r.body && !r.body.setupRequired ? r.body.token : null; }
async function adminLogin() {
  let token = await login(ADMIN.email, ADMIN.password);
  if (token) return token;
  // First run: sign in with the bootstrap PIN, enrol a strong password.
  const r = await call('POST', '/auth/login', null, { email: ADMIN.email, password: ADMIN.pin });
  if (r.body && r.body.setupRequired && r.body.token) {
    const setup = await call('POST', '/auth/security/setup', r.body.token, { password: ADMIN.password });
    // v8.9.23: password set does not log in — sign in fresh.
    if (setup.body && setup.body.signInRequired) return login(ADMIN.email, ADMIN.password);
    return setup.body && setup.body.token;
  }
  return null;
}

async function makeVisit(id, o) {
  const now = new Date().toISOString();
  o = o || {};
  const enc = {
    visitId: id, patientId: 'P-' + id, billing: o.billing || [{ item: 'Test', amount: 100 }],
    amountPaid: o.paid || 0, paymentStatus: o.status || (o.paid >= 100 ? 'paid' : 'unpaid')
  };
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, payment_type, data_json, created_at, updated_at, status) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('P-' + id, 'Smoke ' + id, '1990-01-01', 'F', o.paymentType || 'Self-Pay', JSON.stringify({ id: 'P-' + id, encounters: [enc] }), now, now, 'active');
  await db.prepare(
    'INSERT INTO encounters (visit_id, patient_id, date, service, department, priority, status, location_type, created_at, data_json) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run(id, 'P-' + id, now.slice(0, 10), o.service || 'Laboratory', 'Lab', o.priority || 'Routine', 'Waiting', o.location || 'Outpatient', now, JSON.stringify(enc));
  await db.prepare(
    'INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, ordered_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('O-LAB-' + id, id, 'P-' + id, 'Laboratory', 'FBC', o.priority || 'Routine', 'Pending', now, '{}');
  await db.prepare(
    'INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, ordered_at, data_json) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('O-IMG-' + id, id, 'P-' + id, 'Radiology', 'Chest X-ray', o.priority || 'Routine', 'Pending', now, '{}');
}
async function setFacility(admin, patch) { return call('PUT', '/settings', admin, patch); }
async function setPaid(id, amount) {
  const row = await db.prepare('SELECT data_json FROM encounters WHERE visit_id = ?').get(id);
  const d = JSON.parse(row.data_json); d.amountPaid = amount; d.paymentStatus = amount >= 100 ? 'paid' : 'partial';
  await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?').run(JSON.stringify(d), id);
}
const specBody = id => ({ orders: [{ id: 'O-LAB-' + id, specimenId: 'SP-' + id, specimenReceivedDate: '2026-12-20', specimenReceivedTime: '10:00', container: 'EDTA' }] });
const studyBody = id => ({ patientId: 'P-' + id, visitId: id, modality: 'XR', studyDescription: 'Chest X-ray', orderId: 'O-IMG-' + id });

(async () => {
  await db.ready;
  const run = Date.now().toString(36).toUpperCase();
  const mk = async (n, role) => {
    const email = n + '.' + run.toLowerCase() + '@smoke.test';
    await db.prepare('INSERT INTO staff (id, name, email, role, status, password_hash, pin_hash, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run('SMK-' + n + '-' + run, n, email, role, 'active', bcrypt.hashSync('Smoke-Test-Pass-123', 10), bcrypt.hashSync('123456', 10), new Date().toISOString());
    return login(email, 'Smoke-Test-Pass-123');
  };
  const admin = await adminLogin();
  check('admin can sign in', !!admin);
  if (!admin) process.exit(1);
  const radiographer = await mk('radiographer', 'radiographer');
  const scientist = await mk('scientist', 'scientist');
  const billing = await mk('billingdesk', 'receptionist'); // v8.5 receptionist is billing desk
  const reception = await mk('receptionist', 'receptionist');
  await setFacility(admin, {
    payEnforce: true,
    payRequireBeforeSpecimens: true,
    payRequireBeforeResults: true,
    payRequireBeforeImaging: true,
    payAllowStat: false,
    payAllowEmergency: false,
    payAllowInsured: false,
    payZeroBilledIsPaid: false
  });

  console.log('\n[1] Worklist query works on this database (the original json_extract error)');
  let v = 'SMK-A-' + run; await makeVisit(v, { service: 'Radiographer', paid: 0 });
  let r = await call('GET', '/imaging/pending', radiographer);
  check('GET /imaging/pending returns 200', r.status === 200, JSON.stringify(r.body).slice(0, 200));
  check('pending list contains the new request', Array.isArray(r.body) && r.body.some(x => x.visitId === v));
  const row = Array.isArray(r.body) && r.body.find(x => x.visitId === v);
  check('pending row says Unpaid (paymentOk=false)', row && row.paymentOk === false);

  console.log('\n[2] Unpaid visit is blocked where work STARTS');
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('specimen registration refused with 402', r.status === 402, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  r = await call('POST', '/imaging/studies', radiographer, studyBody(v));
  check('creating an X-ray study refused with 402', r.status === 402, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  r = await call('POST', '/specimens', scientist, [{ specimenId: 'SPX-' + run, visitId: v, patientId: 'P-' + v, tests: ['FBC'] }]);
  check('specimen tracking POST refused with 402', r.status === 402, r.status);

  console.log('\n[3] Admin / billing override (reason required, audit logged)');
  r = await call('POST', '/billing/visits/' + v + '/override', scientist, { reason: 'because this is a long enough reason' });
  check('scientist cannot override (403)', r.status === 403, r.status);
  r = await call('POST', '/billing/visits/' + v + '/override', billing, { reason: 'x' });
  check('override without a real reason is refused (400)', r.status === 400, r.status);
  r = await call('POST', '/billing/visits/' + v + '/override', billing, { reason: 'Patient is being transferred, family will pay later' });
  check('billing desk (receptionist) can record an override', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 120));
  r = await call('POST', '/imaging/studies', radiographer, studyBody(v));
  check('study can now be created', r.status === 201 || r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
  const createdStudy = r.body && (r.body.study || r.body);
  check('X-ray accession is a per-study number, not the visit ID', createdStudy && /^IMG-\d{8}-\d{4}$/.test(createdStudy.accessionNumber || '') && createdStudy.accessionNumber !== v,
    createdStudy ? JSON.stringify(createdStudy).slice(0, 160) : 'no study response');
  const studyId = r.body && ((r.body.study && r.body.study.id) || r.body.id);
  const aud = await call('GET', '/audit?event=bill.payment_override', admin);
  check('override is in the audit log', aud.status === 200 && Array.isArray(aud.body) && aud.body.some(a => a.entityId === v), aud.status);
  r = await call('DELETE', '/billing/visits/' + v + '/override', admin);
  check('override can be removed', r.status === 200, r.status);

  console.log('\n[4] Work already started is NEVER frozen by a later bill change');
  if (studyId) {
    r = await call('PATCH', '/imaging/studies/' + studyId + '/status', radiographer, { status: 'In Progress' });
    check('study can move on although visit is unpaid again', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
    r = await call('PUT', '/imaging/studies/' + studyId + '/safety-checklist', radiographer,
      { pregnancyStatus: 'not_applicable', identityConfirmed: true, examConfirmed: true });
    check('safety checklist recorded', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
    r = await call('PATCH', '/imaging/studies/' + studyId + '/status', radiographer, { status: 'Acquired' });
    check('and on to Acquired', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  } else check('study id available', false);

  console.log('\n[5] Paying unblocks; partial payment still blocks');
  v = 'SMK-B-' + run; await makeVisit(v, { paid: 0 });
  await setPaid(v, 40);
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('partial payment (40 of 100) still blocked', r.status === 402, r.status);
  await setPaid(v, 100);
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('full payment lets the specimen be registered', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
  const lab = { resultStatus: 'Preliminary', status: 'Preliminary', results: { WBC: { value: '6.1' } } };
  r = await call('PUT', '/encounters/' + v + '/orders/O-LAB-' + v, scientist, Object.assign({ id: 'O-LAB-' + v }, lab));
  check('first lab result entry allowed when paid', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
  await setPaid(v, 0);   // bill edited after work started
  r = await call('PUT', '/encounters/' + v + '/orders/O-LAB-' + v, scientist, Object.assign({ id: 'O-LAB-' + v }, lab, { resultStatus: 'Awaiting Validation', status: 'Awaiting Validation' }));
  check('later save is NOT blocked after the bill changes', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 200));

  console.log('\n[6] Lab result entry blocked on first entry when unpaid');
  v = 'SMK-C-' + run; await makeVisit(v, { paid: 0 });
  await db.prepare("UPDATE orders SET specimen_id = ?, status = 'Specimen Received' WHERE id = ?").run('SP-' + v, 'O-LAB-' + v);
  r = await call('PUT', '/encounters/' + v + '/orders/O-LAB-' + v, scientist, Object.assign({ id: 'O-LAB-' + v }, lab));
  check('first result entry refused with 402', r.status === 402, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));

  console.log('\n[7] Settings exceptions');
  v = 'SMK-D-' + run; await makeVisit(v, { priority: 'STAT' });
  r = await call('POST', '/imaging/studies', radiographer, studyBody(v));
  check('STAT unpaid blocked while exception is off', r.status === 402, r.status);
  await setFacility(admin, { payAllowStat: true });
  await new Promise(res => setTimeout(res, 100));
  r = await call('POST', '/imaging/studies', radiographer, studyBody(v));
  check('STAT unpaid allowed once the STAT exception is on', r.status === 201 || r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  await setFacility(admin, { payAllowStat: false });

  v = 'SMK-E-' + run; await makeVisit(v, { location: 'Emergency' });
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('Emergency unpaid blocked while exception is off', r.status === 402, r.status);
  await setFacility(admin, { payAllowEmergency: true });
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('Emergency unpaid allowed once exception is on', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  await setFacility(admin, { payAllowEmergency: false });

  v = 'SMK-F-' + run; await makeVisit(v, { paymentType: 'Insurance' });
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('Insurance patient blocked while exception is off', r.status === 402, r.status);
  await setFacility(admin, { payAllowInsured: true });
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('Insurance patient allowed once exception is on', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  await setFacility(admin, { payAllowInsured: false });

  // "Bill not raised" — the case reported from the lab: no billing lines, or only unpriced (0.00) lines
  v = 'SMK-G-' + run; await makeVisit(v, { billing: [] });
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('NO BILL RAISED is blocked by default (specimen)', r.status === 402, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  r = await call('POST', '/imaging/studies', radiographer, studyBody(v));
  check('NO BILL RAISED is blocked by default (X-ray)', r.status === 402, r.status);
  await db.prepare("UPDATE orders SET specimen_id = ?, status = 'Specimen Received' WHERE id = ?").run('SP-' + v, 'O-LAB-' + v);
  r = await call('PUT', '/encounters/' + v + '/orders/O-LAB-' + v, scientist, Object.assign({ id: 'O-LAB-' + v }, lab));
  check('NO BILL RAISED: typing/saving results is blocked', r.status === 402, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  r = await call('POST', '/billing/visits/payment-status', scientist, { visitIds: [v] });
  // v6: clinical roles get payment status only, never amounts.
  check('screen check says not allowed, no balance shown to scientist', r.body && r.body[v] && r.body[v].ok === false && !('balance' in r.body[v]), JSON.stringify(r.body).slice(0, 160));
  v = 'SMK-G2-' + run; await makeVisit(v, { billing: [{ item: 'FBC', amount: 0, needsPricing: true }], status: 'paid' });
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('only an unpriced 0.00 line (even marked paid) is blocked', r.status === 402, r.status);
  v = 'SMK-H-' + run; await makeVisit(v, { billing: [] });
  await setFacility(admin, { payZeroBilledIsPaid: true });
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('free/waived services start when that setting is turned ON', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  await setFacility(admin, { payZeroBilledIsPaid: false });

  v = 'SMK-I-' + run; await makeVisit(v, {});
  await setFacility(admin, { payEnforce: false });
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('master switch off lets unpaid work start', r.status === 200, r.status);
  await setFacility(admin, { payEnforce: true });

  console.log('\n[7.5] Facility stage-specific payment switches');
  await setFacility(admin, {
    payRequireBeforeSpecimens: false,
    payRequireBeforeResults: false,
    payRequireBeforeImaging: false
  });
  v = 'SMK-J-' + run; await makeVisit(v, { service: 'Radiographer', paid: 0 });
  r = await call('PUT', '/encounters/' + v + '/specimens', scientist, specBody(v));
  check('specimen rule off allows unpaid specimen registration', r.status === 200, r.status);
  r = await call('PUT', '/encounters/' + v + '/orders/O-LAB-' + v, scientist, Object.assign({ id: 'O-LAB-' + v }, lab));
  check('result rule off allows unpaid first lab result entry', r.status === 200, r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  r = await call('POST', '/imaging/studies', radiographer, studyBody(v));
  check('imaging rule off allows unpaid X-ray / scan start', r.status === 201 || r.status === 200, r.status);
  await setFacility(admin, {
    payRequireBeforeSpecimens: true,
    payRequireBeforeResults: true,
    payRequireBeforeImaging: true
  });

  console.log('\n[7.6] Mixed laboratory + imaging billing');
  v = 'SMK-MIX-' + run;
  await makeVisit(v, {
    billing: [
      { item: 'FBC MIX', chargeKey: 'order:' + v + ':lab', amount: 0, needsPricing: true },
      { item: 'Chest X-ray MIX', category: 'Radiology', chargeKey: 'imaging-study:MIX-' + v, amount: 0, needsPricing: true }
    ]
  });
  // v8.9.23: price changes need step-up (and second-admin approval when one exists).
  await call('POST', '/auth/step-up', admin, { password: ADMIN.password });
  r = await call('PUT', '/prices/labTests/FBC MIX', admin, { price: 35 });
  check('lab mixed-service price can be configured', r.status === 200, r.status);
  r = await call('PUT', '/prices/imaging/Chest X-ray MIX', admin, { price: 65 });
  check('imaging mixed-service price can be configured', r.status === 200, r.status);
  r = await call('POST', '/billing/payments', billing, {
    patientId: 'P-' + v,
    visitId: v,
    amount: 100,
    method: 'Cash',
    reference: 'MIX-CASH-' + run
  });
  check('mixed lab + imaging bill resolves prices and accepts payment', r.status === 201, r.status + ' ' + JSON.stringify(r.body).slice(0, 200));

  console.log('\n[8] Diagnostic Requests data');
  r = await call('POST', '/billing/visits/payment-status', admin, { visitIds: ['SMK-A-' + run, 'SMK-B-' + run, 'SMK-C-' + run] });
  check('batch payment-status works', r.status === 200 && r.body && r.body['SMK-C-' + run] && r.body['SMK-C-' + run].ok === false, r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
  r = await call('GET', '/imaging/studies/all?limit=50&from=2000-01-01', admin);
  check('studies/all accepts from + limit', r.status === 200 && Array.isArray(r.body), r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  r = await call('GET', '/imaging/pending?all=1', radiographer);
  check('pending?all=1 works for any role', r.status === 200 && Array.isArray(r.body), r.status);
  r = await call('GET', '/encounters?type=Laboratory&from=2000-01-01&limit=2000', admin);
  check('lab orders list accepts from + limit', r.status === 200 && Array.isArray(r.body), r.status);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  await db.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('Smoke test crashed:', e); process.exit(2); });
