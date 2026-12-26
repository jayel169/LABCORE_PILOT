// v8.8: more sidebar pickers + theme every page, full payment reversals,
// income tab navigation, clear-all panels/prices. Fictional demo data.
// Maths: bill 510 paid cash, commission rates 10/15/20 -> due 76.
// Reverse 102 (20%) -> paid 408, balance 102, income net 408, due 60.80.
// Reverse remaining 408 -> paid 0, balance 510, income 0, due 0.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');
const root = path.join(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v88-'));
process.env.DB_PATH = path.join(tempDir, 'v88.sqlite');
delete process.env.DATABASE_URL;
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';
const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req, _res, next) {
    const role = req.get('x-test-role') || 'admin';
    req.user = { id: req.get('x-test-user') || 'test-' + role, name: 'Test ' + role, role }; next();
  },
  requireRole(...roles) {
    return (req, res, next) => roles.includes(req.user.role) ? next()
      : res.status(403).json({ error: 'forbidden' });
  },
  requireStepUp(req, res, next) {
    if (req.get('x-step-up') !== '1') return res.status(403).json({ error: 'step_up_required' });
    next();
  }
}};
const app = express();
app.use(express.json());
app.use('/api', require('../middleware/money-policy').moneyPolicy);
app.use('/api/billing', require('../routes/billing'));
app.use('/api', require('../routes/commission'));
app.use('/api/refunds', require('../routes/refunds'));
app.use('/api/config', require('../routes/config'));
app.use('/api', require('../routes/misc'));
app.use('/api/management', require('../routes/management-reports'));
app.use('/api/settings', require('../routes/settings'));
app.use('/api/deliveries', require('../routes/deliveries'));
app.use((err, _req, res, _next) => res.status(err.status || 500)
  .json({ error: err.error || 'server_error', message: err.message }));

let server, base;
const today = new Date().toISOString().slice(0, 10);
async function req(method, route, { role = 'admin', user, body, stepUp } = {}) {
  const headers = { 'content-type': 'application/json', 'x-test-role': role,
    'x-test-user': user || 'test-' + role };
  if (stepUp) headers['x-step-up'] = '1';
  const r = await fetch(base + route, { method, headers,
    body: body == null ? undefined : JSON.stringify(body) });
  let parsed = null; try { parsed = await r.json(); } catch (e) {}
  return { status: r.status, body: parsed };
}

test('v8.8 reversals, clear-all, theme, income tabs', async (t) => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port + '/api';
  t.after(() => server.close());
  const now = new Date().toISOString();

  await t.test('theme: 7 new sidebar styles everywhere', async () => {
    const settings = read('settings.html');
    const css = read('shared/labcore-polish.css');
    const boot = read('shared/labcore-theme-boot.js');
    for (const id of ['midnight','teal-glass','sunset','mono','royal','ocean','forest']) {
      assert.ok(settings.includes("value=\"" + id + "\""), id + ' option');
      assert.ok(settings.includes("id:'" + id + "'"), id + ' picker card');
      assert.ok(css.includes('[data-sidebar="' + id + '"]'), id + ' css');
      assert.ok(boot.includes("'" + id + "'"), id + ' boot allowlist');
    }
    const pages = fs.readdirSync(root).filter(f => f.endsWith('.html'));
    assert.ok(pages.length >= 60);
    for (const page of pages) {
      const html = read(page);
      assert.ok(html.includes('labcore-theme-boot.js'), page + ' theme boot');
      assert.ok(html.indexOf('labcore-theme-boot.js') < html.indexOf('</head>'), page + ' boot in head');
      assert.ok(html.includes('labcore-polish.css'), page + ' polish css');
    }
    for (const page of ['income-list.html','security.html','security-dashboard.html','lab-quality.html']) {
      assert.ok(read(page).includes('labcore-settings.js'), page + ' settings sync');
    }
    assert.ok(read('service-worker.js').includes('labcore-v8.9'));
    assert.ok(read('service-worker.js').includes('labcore-theme-boot.js'));
    let r = await req('PUT', '/settings', { body: { sidebarStyle: 'royal' } });
    assert.equal(r.status, 200); assert.equal(r.body.settings.sidebarStyle, 'royal');
    r = await req('GET', '/settings/branding', { role: 'scientist' });
    assert.equal(r.body.sidebarStyle, 'royal', 'login branding carries theme');
    r = await req('PUT', '/settings', { body: { sidebarStyle: 'bogus-style' } });
    assert.equal(r.status, 400, 'invalid sidebar style rejected');
  });

  await t.test('login + searching animations', () => {
    const css = read('shared/labcore-polish.css');
    const js = read('shared/labcore-animations.js');
    const login = read('login.html');
    assert.ok(css.includes('lc-signing') && css.includes('lc-login-success') && css.includes('lcShake'));
    assert.ok(css.includes('lc-search-dots') && css.includes('lc-row-in') && css.includes('lc-no-results'));
    assert.ok(css.includes('prefers-reduced-motion'), 'reduced motion respected');
    assert.ok(js.includes('lcLoginSuccess') && js.includes('lc-searching'));
    assert.ok(login.includes('lcLoginSuccess'), 'login success transition hooked');
    const pages = fs.readdirSync(root).filter(f => f.endsWith('.html'));
    for (const page of pages) assert.ok(read(page).includes('labcore-animations.js'), page + ' animations');
  });

  await t.test('income report tab navigation', () => {
    const html = read('income-report.html');
    for (const tab of ['overview','commission','refunds','daily','cashup']) {
      assert.ok(html.includes('data-tab-btn="' + tab + '"'), tab + ' tab button');
      assert.ok(html.includes('data-income-tab="' + tab + '"'), tab + ' section');
    }
    assert.ok(html.includes('#tab='), 'hash deep-link');
    assert.ok(html.includes('@media print'), 'print shows all');
    assert.ok(html.includes('refundTabBody'), 'refunds/reversals tab body');
  });

  // Seed money scenario
  for (const [service, rate] of [['lab',10],['rad',15],['sono',20]]) {
    await db.prepare('INSERT INTO commission_rates (service, rate) VALUES (?,?)').run(service, rate);
  }
  await db.prepare('INSERT INTO referring_doctors (id,name,phone,active,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('rd-1', 'Dr Demo', '0244', 1, now, now);
  const encounter = { visitId: 'VIS-88', date: today, service: 'Laboratory', department: 'Laboratory',
    status: 'Waiting', createdAt: now, orders: [], referringDoctorId: 'rd-1', referringDoctorName: 'Dr Demo',
    billing: [
      { item: 'Full Blood Count (FBC)', amount: 210, category: 'labTests' },
      { item: 'X-Ray Chest PA', amount: 100, category: 'imaging' },
      { item: 'Abdominopelvic Ultrasound', amount: 200, category: 'imaging' }],
    amountPaid: 0, paymentStatus: 'unpaid' };
  const patient = { id: 'pat-88', fullName: 'Demo Patient', encounters: [encounter] };
  await db.prepare('INSERT INTO patients (id,full_name,sex,mobile,status,created_at,updated_at,data_json) VALUES (?,?,?,?,?,?,?,?)')
    .run('pat-88', 'Demo Patient', 'Female', '0244', 'active', now, now, JSON.stringify(patient));
  await db.prepare('INSERT INTO encounters (visit_id,patient_id,date,service,status,created_at,data_json) VALUES (?,?,?,?,?,?,?)')
    .run('VIS-88', 'pat-88', today, 'Laboratory', 'Waiting', now, JSON.stringify(encounter));
  let r = await req('POST', '/billing/payments', { role: 'billing',
    body: { patientId: 'pat-88', visitId: 'VIS-88', amount: 510, method: 'Cash' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  let money = (await req('GET', '/refunds/visit/pat-88/VIS-88', { role: 'billing' })).body;
  assert.ok(money.payments, JSON.stringify(money)); const paymentId = money.payments[0].id;
  assert.equal(money.paid, 510); assert.equal(money.balance, 0);
  let income = (await req('GET', `/income/summary?from=${today}&to=${today}`)).body;
  assert.equal(income.grandCollected, 510);
  assert.equal(income.doctors.find(d => d.id === 'rd-1').due, 76);

  await t.test('management report tab navigation', () => {
    const html = read('management-reports.html');
    for (const tab of ['overview','revenue','balances','commission','operations','reconciliation']) {
      assert.ok(html.includes('data-mgmt-btn="' + tab + '"'), tab + ' tab button');
    }
    assert.ok(html.includes('SECTION_TABS') && html.includes('#tab='));
    assert.ok(html.includes('@media print') && html.includes('[data-mgmt-tab][hidden]{display:block!important}'));
  });

  await t.test('reversal: partial, idempotent, second-person, maths exact', async () => {
    // scientist cannot
    r = await req('POST', '/refunds', { role: 'scientist', body: {
      patientId: 'pat-88', visitId: 'VIS-88', paymentId, kind: 'reversal', amount: 102,
      reason: 'Wrong amount recorded' } });
    assert.equal(r.status, 403);
    // must choose payment
    r = await req('POST', '/refunds', { role: 'billing', body: {
      patientId: 'pat-88', visitId: 'VIS-88', kind: 'reversal', amount: 102,
      reason: 'Wrong amount recorded' } });
    assert.equal(r.status, 400); assert.equal(r.body.error, 'payment_required');
    // create + idempotent retry
    const body = { patientId: 'pat-88', visitId: 'VIS-88', paymentId, kind: 'reversal',
      amount: 102, reason: 'Wrong amount recorded at desk', idempotencyKey: 'rev-key-1' };
    r = await req('POST', '/refunds', { role: 'receptionist', user: 'staff-rec', body });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const rev1 = r.body.id;
    const retry = await req('POST', '/refunds', { role: 'receptionist', user: 'staff-rec', body });
    assert.equal(retry.body.id, rev1, 'idempotent retry returns original');
    // over-reverse blocked by reservation
    r = await req('POST', '/refunds', { role: 'billing', body: {
      patientId: 'pat-88', visitId: 'VIS-88', paymentId, kind: 'reversal', amount: 500,
      reason: 'Too much on purpose' } });
    assert.equal(r.status, 409);
    // approve by admin (different person)
    r = await req('POST', `/refunds/${rev1}/approve`, { user: 'staff-admin', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.creditNoteNumber, /^RV-\d{8}-0001$/);
    assert.equal(r.body.visit.paid, 408); assert.equal(r.body.visit.balance, 102);
    // double approve blocked
    r = await req('POST', `/refunds/${rev1}/approve`, { user: 'staff-admin2', body: {} });
    assert.equal(r.status, 409);
    money = (await req('GET', '/refunds/visit/pat-88/VIS-88', { role: 'billing' })).body;
    assert.equal(money.payments[0].status, 'partially_reversed');
    assert.equal(money.payments[0].reversedAmount, 102);
    assert.equal(money.payments[0].refundable, 408);
    income = (await req('GET', `/income/summary?from=${today}&to=${today}`)).body;
    assert.equal(income.grandCollected, 408, 'income net of reversal');
    assert.equal(income.refunds.total, 102);
    assert.equal(income.doctors.find(d => d.id === 'rd-1').due, 60.8, 'commission reversed');
    const summary = (await req('GET', `/refunds/summary?from=${today}&to=${today}`, { role: 'billing' })).body;
    assert.equal(summary.byKind.reversal, 102);
    const mgmt = (await req('GET', `/management/reports?from=${today}&to=${today}`)).body;
    assert.equal(mgmt.refunds.totalAmount, 102, 'management deducts reversal');
    // reversal of reversal blocked
    r = await req('POST', '/refunds', { role: 'billing', body: {
      patientId: 'pat-88', visitId: 'VIS-88', paymentId: rev1, kind: 'reversal', amount: 10,
      reason: 'Undo the reversal' } });
    assert.equal(r.status, 409); assert.equal(r.body.error, 'cannot_reverse_reversal');
    const audit = await db.prepare("SELECT event FROM audit_log WHERE event LIKE 'payment.reversal%'").all();
    assert.ok(audit.length >= 2, 'reversal audit events');
  });

  await t.test('reversal: full remaining, then nothing left', async () => {
    r = await req('POST', '/refunds', { role: 'billing', user: 'staff-bill', body: {
      patientId: 'pat-88', visitId: 'VIS-88', paymentId, kind: 'reversal', amount: 408,
      reason: 'Duplicate entry, reverse the rest' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    r = await req('POST', `/refunds/${r.body.id}/approve`, { user: 'staff-admin', body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.body.visit.paid, 0); assert.equal(r.body.visit.balance, 510);
    money = (await req('GET', '/refunds/visit/pat-88/VIS-88', { role: 'billing' })).body;
    assert.equal(money.payments[0].status, 'reversed');
    assert.equal(money.refundable, 0);
    income = (await req('GET', `/income/summary?from=${today}&to=${today}`)).body;
    assert.equal(income.grandCollected, 0);
    assert.equal(income.doctors.find(d => d.id === 'rd-1').due, 0);
    r = await req('POST', '/refunds', { role: 'billing', body: {
      patientId: 'pat-88', visitId: 'VIS-88', paymentId, kind: 'refund', amount: 1,
      reason: 'Nothing left' } });
    assert.equal(r.status, 409, 'fully reversed payment cannot be refunded again');
  });

  await t.test('whatsapp/email imaging reports + sidebar dedupe', async () => {
    const wa = read('labcore-backend/utils/whatsapp.js');
    const em = read('labcore-backend/utils/email.js');
    assert.ok(wa.includes('imaging_ready') && em.includes('imaging_ready'));
    assert.ok(read('whatsapp.html').includes('waSetupChecklist'));
    assert.ok(read('radiologist-console.html').includes('btnSendWhatsApp'));
    assert.ok(read('sonographer.html').includes('sendWhatsAppBtn'));
    assert.ok(read('shared/labcore-polish.css').includes(
      'html[data-sidebar="glassy-dark"] .sidebar .lc-user{display:none!important}'),
      'glassy-dark shows user/role once (header), footer duplicate hidden');
    // signed imaging study delivery end-to-end (fictional)
    await db.prepare("INSERT INTO imaging_studies (id,patient_id,visit_id,modality,study_description,status,accession_number,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run('img-88','pat-88','VIS-88','XR','X-Ray Chest PA','Released','IMG-88',now,now);
    await db.prepare("INSERT INTO imaging_reports (id,study_id,version,findings,impression,written_by_name,written_at,signed_by_name,signed_at,is_current) VALUES (?,?,?,?,?,?,?,?,?,1)")
      .run('rep-88','img-88',1,'Demo findings','Demo impression','Dr Demo',now,'Dr Demo',now);
    const src = read('labcore-backend/routes/deliveries.js');
    assert.ok(src.includes('signedImagingStudies') && src.includes("'radiologist','sonographer'"));
    // patient mobile on file for recipient match
    await db.prepare("UPDATE patients SET mobile='0244123456' WHERE id='pat-88'").run();
    r = await req('POST', '/deliveries', { role: 'radiologist', body: {
      channel: 'whatsapp', reportType: 'imaging', studyId: 'img-88', reportRef: 'IMG-88',
      patientId: 'pat-88', visitId: 'VIS-88', recipient: '0244123456' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.pin, /^\d{8}$/);
    const verify = await req('POST', '/deliveries/public/' + r.body.id + '/verify',
      { role: 'scientist', body: { pin: r.body.pin } });
    assert.equal(verify.status, 200, JSON.stringify(verify.body));
    assert.equal(verify.body.report.imaging.length, 1);
    assert.equal(verify.body.report.imaging[0].impression, 'Demo impression');
    assert.equal(verify.body.report.orders.length, 0, 'imaging-only link carries no lab orders');
    // unsigned study cannot be sent
    await db.prepare("UPDATE imaging_studies SET status='Acquired' WHERE id='img-88'").run();
    r = await req('POST', '/deliveries', { role: 'sonographer', body: {
      channel: 'email', reportType: 'imaging', studyId: 'img-88', reportRef: 'IMG-88',
      patientId: 'pat-88', visitId: 'VIS-88', recipient: 'demo@example.com',
      recipientOverrideReason: 'Patient asked for this email' } });
    assert.equal(r.status, 400, 'unsigned imaging report blocked');
  });

  await t.test('white-label: facility branding on patient-facing outputs', async () => {
    const preg = read('shared/pages/patient-registration.js');
    assert.ok(!preg.includes('LabCore Patient Report') && !preg.includes('LabCore Encounter Report'));
    assert.ok(preg.includes('lcFacilityLetterhead'));
    assert.ok(!read('shared/pages/consultation.js').includes('LABCORE LABORATORY'));
    assert.ok(!read('labcore-backend/routes/billing.js').includes('LABCORE-'));
    assert.ok(read('shared/labcore-settings.js').includes("'Diagnostic Centre'"));
    assert.ok(!read('report-viewer.html').includes('LabCore Pilot'));
    // new receipt carries facility short code
    await req('PUT', '/settings', { body: { facilityName: 'Sunrise Diagnostic Centre (Demo)', facilityShort: 'SUN' } });
    r = await req('POST', '/billing/payments', { role: 'billing',
      body: { patientId: 'pat-88', visitId: 'VIS-88', amount: 10, method: 'Cash' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const receiptNo = (r.body.receipt && r.body.receipt.receiptNumber) || r.body.receiptNumber || '';
    assert.ok(String(receiptNo).startsWith('SUN-'), 'receipt prefix is facility short: ' + receiptNo);
  });

  await t.test('messaging: no simulation, sender defaults, encrypted secrets', async () => {
    const emailHtml = read('email.html'), waHtml = read('whatsapp.html');
    assert.ok(emailHtml.includes('jantwi508@gmail.com') && emailHtml.includes('gmailWizard'));
    assert.ok(waHtml.includes('+233577016784') && waHtml.includes('waSetupChecklist'));
    assert.ok(!emailHtml.includes('Simulated — never send'));
    const secretStore = require('../utils/secret-store');
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-encryption';
    await secretStore.setSecrets({ gmailAppPassword: 'demo-app-password-1234' });
    const raw = await db.prepare("SELECT value FROM settings WHERE key='messaging_secrets_enc'").get();
    assert.ok(raw && !raw.value.includes('demo-app-password'), 'secret stored encrypted, not plain');
    const email = require('../utils/email');
    const cfg = await email.publicConfig(true);
    assert.equal(cfg.fromAddress, 'jantwi508@gmail.com');
    assert.equal(cfg.appPasswordConfigured, true);
    assert.ok(!JSON.stringify(cfg).includes('demo-app-password'), 'secret never returned');
    await secretStore.setSecrets({ gmailAppPassword: '' });
    const cfg2 = await email.publicConfig(true);
    assert.equal(cfg2.provider, 'not_connected');
    assert.equal(cfg2.simulated, false);
  });

  await t.test('clear-all panels/prices: archive referenced, remove rest, no reseed', async () => {
    await db.prepare('INSERT INTO panels (id,name,code,data_json) VALUES (?,?,?,?)').run(
      'pan-fbc', 'Full Blood Count (FBC)', 'FBC',
      JSON.stringify({ id: 'pan-fbc', name: 'Full Blood Count (FBC)', code: 'FBC', status: 'active', tests: [{ name: 'Hb' }] }));
    await db.prepare('INSERT INTO panels (id,name,code,data_json) VALUES (?,?,?,?)').run(
      'pan-unused', 'Unused Panel', 'UNU',
      JSON.stringify({ id: 'pan-unused', name: 'Unused Panel', code: 'UNU', status: 'active', tests: [] }));
    await db.prepare('INSERT INTO orders (id,encounter_id,patient_id,type,item,status,ordered_at,data_json) VALUES (?,?,?,?,?,?,?,?)')
      .run('ord-1', 'VIS-88', 'pat-88', 'lab', 'Full Blood Count (FBC)', 'completed', now, '{}');
    await db.prepare('INSERT INTO prices (category,key,data_json) VALUES (?,?,?)')
      .run('labTests', 'Full Blood Count (FBC)', JSON.stringify({ price: 210, name: 'Full Blood Count (FBC)', placeholder: true }));
    await db.prepare('INSERT INTO prices (category,key,data_json) VALUES (?,?,?)')
      .run('labTests', 'Unused Test', JSON.stringify({ price: 10, name: 'Unused Test', placeholder: true }));

    // gates: scientist 403, admin without step-up 403, wrong confirm 400
    r = await req('POST', '/config/panels/clear-all', { role: 'scientist', stepUp: true, body: { confirm: 'CLEAR PANELS' } });
    assert.equal(r.status, 403);
    r = await req('POST', '/config/panels/clear-all', { body: { confirm: 'CLEAR PANELS' } });
    assert.equal(r.status, 403); assert.equal(r.body.error, 'step_up_required');
    r = await req('POST', '/config/panels/clear-all', { stepUp: true, body: { confirm: 'yes' } });
    assert.equal(r.status, 400);

    r = await req('POST', '/config/panels/clear-all', { stepUp: true, body: { confirm: 'CLEAR PANELS' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.removed, 1); assert.equal(r.body.archived, 1);
    let panels = (await req('GET', '/config/panels')).body;
    assert.equal(panels.length, 0, 'archived panel hidden');
    panels = (await req('GET', '/config/panels?includeArchived=1')).body;
    assert.equal(panels.length, 1); assert.equal(panels[0].status, 'archived');

    r = await req('POST', '/prices/clear-all', { stepUp: true, body: { confirm: 'CLEAR PRICES' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.removed, 1); assert.equal(r.body.archived, 1);
    const prices = (await req('GET', '/prices')).body;
    assert.deepEqual(prices.labTests, {}, 'archived price hidden');

    // restart seeding must not resurrect cleared catalogue
    delete process.env.DISABLE_DEFAULT_CATALOGUE_SEED;
    const { seedDefaultCatalogue } = require('../utils/seed-catalogue');
    await seedDefaultCatalogue();
    panels = (await req('GET', '/config/panels')).body;
    assert.equal(panels.length, 0, 'panels not re-seeded after clear');
    const prices2 = (await req('GET', '/prices')).body;
    assert.deepEqual(prices2.labTests, {}, 'prices not re-seeded after clear');
    const audit = await db.prepare(
      "SELECT event FROM audit_log WHERE event IN ('panels.cleared_all','prices.cleared_all')").all();
    assert.equal(audit.length, 2, 'clear-all audit logged');
    assert.ok(read('test-configuration.html').includes('clearAllPanels'));
    assert.ok(read('price-management.html').includes('clearAllPrices'));
  });
});
