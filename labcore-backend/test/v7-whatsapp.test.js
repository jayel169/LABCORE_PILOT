// WhatsApp notifications v7 (bundle 2): Ghana phone normalisation,
// opt-in gating, event-scan enqueue + dedupe, simulated lifecycle,
// retry/backoff, webhook status updates + signature, opt-out cancelling
// queued messages, role gates, and the no-result-values guarantee.
// Fictional demo data only; no real provider is contacted.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-whatsapp-'));
process.env.DB_PATH = path.join(tempDir, 'whatsapp.sqlite');
delete process.env.DATABASE_URL;
delete process.env.WHATSAPP_TOKEN;
delete process.env.WHATSAPP_PHONE_NUMBER_ID;
delete process.env.WHATSAPP_USE_TEMPLATE_MESSAGES;
process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'test-verify-token';
process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
process.env.WHATSAPP_RETRY_BASE_MS = '1000';
process.env.PUBLIC_APP_URL = 'https://lab.example.test';
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');

// Same auth stub pattern as money-v6.test.js: role from a test header.
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    JWT_SECRET: 'test-secret',
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: 'test-' + role, name: 'Test ' + role, role };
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

const wa = require('../utils/whatsapp');

const app = express();
app.use(express.json({
  verify: (req, _res, buffer) => {
    if (req.originalUrl === '/api/whatsapp/webhook') req.rawBody = Buffer.from(buffer);
  }
}));
app.use('/api/whatsapp', require('../routes/whatsapp'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server;
let baseUrl;

async function request(method, route, { role = 'admin', body, headers = {} } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: Object.assign(
      { 'content-type': 'application/json', 'x-test-role': role }, headers),
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = { raw: text }; }
  return { status: response.status, body: parsed, raw: text };
}

async function insertPatient(id, fullName, mobile) {
  const now = new Date().toISOString();
  await db.prepare(
    'INSERT INTO patients (id, full_name, mobile, created_at, updated_at) VALUES (?,?,?,?,?)'
  ).run(id, fullName, mobile, now, now);
}

test.before(async () => {
  await db.ready;
  await db.prepare(
    'INSERT OR IGNORE INTO staff (id, name, role, pin_hash, password_hash, status, created_at, is_owner, is_builder_admin) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('test-admin', 'Test admin', 'admin', 'x', 'hash', 'active', new Date().toISOString(), 1, 1);
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?)")
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre' }));
  await insertPatient('PAT-AMA', 'Ama Serwaa (Demo)', '0244123456');
  await insertPatient('PAT-KWAME', 'Kwame Mensah (Demo)', '0555123456');
  await insertPatient('PAT-NOPHONE', 'No Phone (Demo)', '0302123456');
  await wa.saveSettings({ live: true }); // v8.8.2: suite tests live sending; mask covered in v882 test
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api/whatsapp';
});

test.after(async () => {
  wa.stopWorker();
  if (server) await new Promise(resolve => server.close(resolve));
  await db.close();
});

test('phone normalisation: Ghana formats accepted, invalid rejected', () => {
  assert.equal(wa.normalizeGhanaPhone('0244123456'), '233244123456');
  assert.equal(wa.normalizeGhanaPhone('+233 24 412 3456'), '233244123456');
  assert.equal(wa.normalizeGhanaPhone('00233244123456'), '233244123456');
  assert.equal(wa.normalizeGhanaPhone('233244123456'), '233244123456');
  assert.equal(wa.normalizeGhanaPhone('244123456'), '233244123456');
  assert.equal(wa.normalizeGhanaPhone('055-512-3456'), '233555123456');
  assert.equal(wa.normalizeGhanaPhone('0302123456'), null, 'landline rejected');
  assert.equal(wa.normalizeGhanaPhone('024412345'), null, 'too short');
  assert.equal(wa.normalizeGhanaPhone('02441234567'), null, 'too long');
  assert.equal(wa.normalizeGhanaPhone('+14155552671'), null, 'non-Ghana rejected');
  assert.equal(wa.normalizeGhanaPhone('not-a-number'), null);
  assert.equal(wa.normalizeGhanaPhone(''), null);
  assert.equal(wa.normalizeGhanaPhone(null), null);
  assert.equal(wa.formatPhoneDisplay('233244123456'), '+233 24 412 3456');
});

test('template rendering whitelists variables and drops result values / PINs', () => {
  const body = wa.renderTemplate('results_ready', {
    patientFirstName: 'Ama',
    facilityName: 'Demo Diagnostic Centre',
    link: 'https://lab.example.test/report-viewer.html?t=DLV-1',
    expiresAt: '25 Dec 2026, 10:00',
    resultValue: 'Haemoglobin 13.5 g/dL',
    pin: '58394172'
  }, { results_ready: 'Results {{resultValue}} PIN {{pin}} link {{link}}' });
  assert.ok(!body.includes('13.5'), 'result value must never render');
  assert.ok(!body.includes('58394172'), 'PIN must never render');
  assert.ok(body.includes('https://lab.example.test/report-viewer.html?t=DLV-1'));
  const clean = wa.sanitizeVars('critical_alert_staff', {
    patientId: 'PAT-AMA', visitId: 'VIS-1', testName: 'Potassium', resultValue: '6.9'
  });
  assert.deepEqual(Object.keys(clean).sort(), ['patientId', 'testName', 'visitId']);
});

test('opt-in gating: no opt-in, no message; opt-in via API unlocks enqueue', async () => {
  let result = await wa.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-AMA', dedupeKey: 'test:pre-optin'
  });
  assert.equal(result.queued, false);
  assert.equal(result.reason, 'not_opted_in');

  // Invalid phone cannot opt in.
  let r = await request('PUT', '/optins/PAT-NOPHONE', { body: { optedIn: true } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'invalid_phone');

  // Receptionist can manage opt-ins; phone is normalised server-side.
  r = await request('PUT', '/optins/PAT-AMA', {
    role: 'receptionist', body: { optedIn: true, phone: '0244 123 456' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.optedIn, true);
  assert.equal(r.body.phone, '233244123456');

  result = await wa.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-AMA', dedupeKey: 'test:post-optin'
  });
  assert.equal(result.queued, true);
  assert.ok(result.body.includes('Demo Diagnostic Centre'));
  assert.ok(result.body.includes('Ama'));

  // Same dedupe key again: refused as duplicate, same id returned.
  const dup = await wa.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-AMA', dedupeKey: 'test:post-optin'
  });
  assert.equal(dup.queued, false);
  assert.equal(dup.reason, 'duplicate');
  assert.equal(dup.id, result.id);
});

test('event scan: first scan initialises, new rows enqueue once, dedupe on rescan', async () => {
  // Historical row before first scan must NOT be messaged.
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  await db.prepare(
    'INSERT INTO receipts (receipt_number, patient_id, patient_name, visit_id, amount_paid, balance_remaining, payment_method, printed_at, printed_by) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('RCPT-OLD', 'PAT-AMA', 'Ama Serwaa (Demo)', 'VIS-OLD', 50, 0, 'Cash', past, 'Test');

  let scan = await wa.scanEvents();
  assert.equal(scan.reason, 'initialized');
  assert.equal(scan.enqueued, 0);

  // New events: receipt + specimen + delivery for opted-in Ama, and a
  // receipt for Kwame who has NOT opted in.
  const now = new Date(Date.now() + 1000).toISOString();
  await db.prepare(
    'INSERT INTO receipts (receipt_number, patient_id, patient_name, visit_id, amount_paid, balance_remaining, payment_method, printed_at, printed_by) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('RCPT-1', 'PAT-AMA', 'Ama Serwaa (Demo)', 'VIS-1', 120, 30, 'Mobile Money', now, 'Test');
  await db.prepare(
    'INSERT INTO receipts (receipt_number, patient_id, patient_name, visit_id, amount_paid, balance_remaining, payment_method, printed_at, printed_by) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('RCPT-2', 'PAT-KWAME', 'Kwame Mensah (Demo)', 'VIS-2', 60, 0, 'Cash', now, 'Test');
  await db.prepare(
    'INSERT INTO specimens (specimen_id, patient_id, patient_name, visit_id, received_at, received_by) VALUES (?,?,?,?,?,?)'
  ).run('SPC-1', 'PAT-AMA', 'Ama Serwaa (Demo)', 'VIS-1', now, 'Test');
  await db.prepare(
    'INSERT INTO deliveries (id, report_ref, patient_id, visit_id, channel, recipient, pin, created_at, expires_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run('DLV-TEST1', 'RPT-1', 'PAT-AMA', 'VIS-1', 'whatsapp', '0244123456',
    '$2a$10$hashedpinplaceholderhashedpinplaceholderhash', now,
    new Date(Date.now() + 24 * 3600 * 1000).toISOString(), 'Test');

  scan = await wa.scanEvents();
  assert.equal(scan.scanned, true);
  assert.equal(scan.enqueued, 3, 'receipt + specimen + delivery for Ama only');

  // Rescan: overlap window re-sees the rows but dedupe blocks duplicates.
  scan = await wa.scanEvents();
  assert.equal(scan.enqueued, 0);

  const rows = await db.prepare(
    "SELECT * FROM whatsapp_outbox WHERE dedupe_key IN ('receipt:RCPT-1','specimen:SPC-1','delivery:DLV-TEST1','receipt:RCPT-2','receipt:RCPT-OLD')"
  ).all();
  assert.equal(rows.length, 3, 'no message for non-opted-in Kwame or the historical receipt');

  const receiptMsg = rows.find(r => r.template === 'payment_receipt');
  assert.ok(receiptMsg.body.includes('GHS 120.00'));
  assert.ok(receiptMsg.body.includes('GHS 30.00'));
  assert.ok(receiptMsg.body.includes('RCPT-1'));

  const resultsMsg = rows.find(r => r.template === 'results_ready');
  assert.ok(resultsMsg.body.includes('https://lab.example.test/report-viewer.html?t=DLV-TEST1'));
  assert.ok(/8-digit PIN given to you separately/.test(resultsMsg.body), 'PIN instructions present');
  assert.ok(!/PIN( is|:)?\s*\d{8}/.test(resultsMsg.body), 'PIN value itself is never sent');
  assert.ok(!/haemoglobin|potassium|g\/dL|mmol/i.test(resultsMsg.body), 'no result values');
});

test('not connected: sends fail visibly, never simulate', async () => {
  const summary = await wa.processOutbox();
  assert.equal(summary.simulated, 0);
  assert.ok(summary.retrying + summary.failed >= 3, JSON.stringify(summary));
  const r = await request('GET', '/outbox', { role: 'billing' });
  assert.equal(r.status, 200);
  const msg = r.body.messages.find(m => /Not connected/.test(m.lastError || ''));
  assert.ok(msg, 'visible not-connected error');
  assert.notEqual(msg.status, 'simulated');
  const status = await request('GET', '/status', { role: 'receptionist' });
  assert.equal(status.body.config.simulated, false);
  assert.equal(status.body.config.provider, 'not_connected');
  assert.ok(status.body.stats.optIns.optedIn >= 1);
});

test('retry with exponential backoff, then failed at max attempts; manual retry recovers', async () => {
  await wa.saveSettings({ maxAttempts: 2 });
  const enq = await wa.enqueueTemplate({
    template: 'test_message', phone: '0244123456', dedupeKey: 'test:retry'
  });
  assert.equal(enq.queued, true);
  const fail = async () => { throw new Error('provider down (demo)'); };
  const t0 = new Date();

  let summary = await wa.processOutbox({ now: t0, sendImpl: fail });
  assert.ok(summary.retrying >= 1);
  let row = await db.prepare('SELECT * FROM whatsapp_outbox WHERE id = ?').get(enq.id);
  assert.equal(row.status, 'queued');
  assert.equal(row.attempts, 1);
  assert.equal(Date.parse(row.next_attempt_at) - t0.getTime(), 1000, 'first backoff = base');
  assert.ok(row.last_error.includes('provider down'));

  // Not yet due: a drain before next_attempt_at does nothing.
  summary = await wa.processOutbox({ now: t0, sendImpl: fail });
  assert.equal(summary.processed, 0);

  const t1 = new Date(t0.getTime() + 1000);
  summary = await wa.processOutbox({ now: t1, sendImpl: fail });
  assert.ok(summary.failed >= 1, 'second failure hits maxAttempts=2');
  row = await db.prepare('SELECT * FROM whatsapp_outbox WHERE id = ?').get(enq.id);
  assert.equal(row.status, 'failed');
  assert.equal(wa.backoffMs(1), 1000);
  assert.equal(wa.backoffMs(2), 2000);
  assert.equal(wa.backoffMs(3), 4000);

  // Manual retry while not connected stays queued with visible error.
  const r = await request('POST', '/outbox/' + enq.id + '/retry', { role: 'receptionist' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.message.status, 'simulated');
  await wa.saveSettings({ maxAttempts: 5 });
});

test('opt-out cancels queued messages and blocks future sends', async () => {
  await request('PUT', '/optins/PAT-KWAME', { body: { optedIn: true, phone: '0555123456' } });
  const enq = await wa.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-KWAME', dedupeKey: 'test:kwame-1'
  });
  assert.equal(enq.queued, true);

  const r = await request('PUT', '/optins/PAT-KWAME', { body: { optedIn: false } });
  assert.equal(r.status, 200);
  assert.equal(r.body.cancelled, 1);
  const row = await db.prepare('SELECT status FROM whatsapp_outbox WHERE id = ?').get(enq.id);
  assert.equal(row.status, 'cancelled');

  const after = await wa.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-KWAME', dedupeKey: 'test:kwame-2'
  });
  assert.equal(after.queued, false);
  assert.equal(after.reason, 'not_opted_in');
});

test('webhook: verify handshake, signature check, status updates, STOP opt-out', async () => {
  // Handshake
  let r = await request('GET',
    '/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=challenge-123');
  assert.equal(r.status, 200);
  assert.equal(r.raw, 'challenge-123');
  r = await request('GET',
    '/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=challenge-123');
  assert.equal(r.status, 403);

  // A sent message awaiting provider status.
  const enq = await wa.enqueueTemplate({
    template: 'test_message', phone: '0244123456', dedupeKey: 'test:webhook'
  });
  await db.prepare(
    "UPDATE whatsapp_outbox SET status = 'sent', provider = 'meta', provider_message_id = 'wamid.TEST1' WHERE id = ?"
  ).run(enq.id);

  const payload = {
    entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.TEST1', status: 'delivered' }] } }] }]
  };
  const raw = JSON.stringify(payload);
  const signature = 'sha256=' + crypto.createHmac('sha256', 'test-app-secret').update(raw).digest('hex');

  // Bad signature rejected.
  r = await request('POST', '/webhook', {
    body: payload, headers: { 'x-hub-signature-256': 'sha256=deadbeef' }
  });
  assert.equal(r.status, 401);

  r = await request('POST', '/webhook', {
    body: payload, headers: { 'x-hub-signature-256': signature }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.updated, 1);
  let row = await db.prepare('SELECT status FROM whatsapp_outbox WHERE id = ?').get(enq.id);
  assert.equal(row.status, 'delivered');

  // read, then a late delivered must not move it backwards.
  const readPayload = {
    entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.TEST1', status: 'read' }] } }] }]
  };
  const readSig = 'sha256=' + crypto.createHmac('sha256', 'test-app-secret')
    .update(JSON.stringify(readPayload)).digest('hex');
  await request('POST', '/webhook', { body: readPayload, headers: { 'x-hub-signature-256': readSig } });
  await request('POST', '/webhook', { body: payload, headers: { 'x-hub-signature-256': signature } });
  row = await db.prepare('SELECT status FROM whatsapp_outbox WHERE id = ?').get(enq.id);
  assert.equal(row.status, 'read');

  // Inbound STOP opts the patient out.
  const stopPayload = {
    entry: [{ changes: [{ value: { messages: [{ from: '233244123456', text: { body: 'STOP' } }] } }] }]
  };
  const stopSig = 'sha256=' + crypto.createHmac('sha256', 'test-app-secret')
    .update(JSON.stringify(stopPayload)).digest('hex');
  r = await request('POST', '/webhook', { body: stopPayload, headers: { 'x-hub-signature-256': stopSig } });
  assert.equal(r.body.optOuts, 1);
  const optin = await wa.getOptin('PAT-AMA');
  assert.equal(optin.opted_in, 0);
  // Restore for later tests.
  await request('PUT', '/optins/PAT-AMA', { body: { optedIn: true, phone: '0244123456' } });
});

test('role gates: clinical 403, receptionist/billing queue+opt-ins only, admin full', async () => {
  for (const role of ['scientist', 'radiographer', 'radiologist', 'sonographer', 'doctor', 'nurse']) {
    const r = await request('GET', '/outbox', { role });
    assert.equal(r.status, 403, role + ' must not see the queue');
    const s = await request('GET', '/status', { role });
    assert.equal(s.status, 403, role + ' must not see status');
  }
  for (const role of ['receptionist', 'billing']) {
    assert.equal((await request('GET', '/outbox', { role })).status, 200);
    assert.equal((await request('GET', '/optins?search=Ama', { role })).status, 200);
    assert.equal((await request('PUT', '/settings', { role, body: { enabled: false } })).status, 403);
    assert.equal((await request('GET', '/templates', { role })).status, 403);
    assert.equal((await request('POST', '/test', { role, body: { phone: '0244123456' } })).status, 403);
    assert.equal((await request('POST', '/scan', { role, body: {} })).status, 403);
    // Status for non-admins carries no sender/settings detail.
    const status = await request('GET', '/status', { role });
    assert.equal(status.body.config.senderDisplay, undefined);
    assert.equal(status.body.config.providerMode, undefined);
  }
  // Staff-template manual send is admin-only even for queue roles.
  const staffSend = await request('POST', '/send', {
    role: 'receptionist',
    body: { template: 'critical_alert_staff', phone: '0244123456', vars: { patientId: 'PAT-AMA', visitId: 'VIS-1', testName: 'Potassium' } }
  });
  assert.equal(staffSend.status, 403);
});

test('admin settings + template editing, manual send, audit trail', async () => {
  let r = await request('PUT', '/settings', {
    body: {
      providerMode: 'meta',
      senderNumber: '0577016784',
      senderDisplay: '+233 24 000 0000',
      templates: { sample_received: 'Hi {{patientFirstName}}, {{facilityName}} has your sample. (demo wording)' }
    }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.config.provider, 'not_connected');
  assert.equal(r.body.config.senderNumber, '+233577016784');

  r = await request('GET', '/templates');
  const sample = r.body.templates.find(t => t.key === 'sample_received');
  assert.equal(sample.customised, true);
  assert.ok(sample.variables.includes('patientFirstName'));

  // Manual send uses the edited template; result values in vars are dropped.
  r = await request('POST', '/send', {
    role: 'billing',
    body: {
      template: 'sample_received', patientId: 'PAT-AMA',
      vars: { resultValue: 'Haemoglobin 13.5' }
    }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(r.body.message.body.includes('demo wording'));
  assert.ok(!r.body.message.body.includes('13.5'));
  assert.notEqual(r.body.message.status, 'simulated');

  // Test message (admin) + scan endpoint respond.
  r = await request('POST', '/test', { body: { phone: '0244 123 456' } });
  assert.equal(r.status, 201);
  assert.equal(r.body.simulated, false);
  r = await request('POST', '/scan', { body: {} });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);

  // Audit rows exist for settings, opt-in, manual send, retry.
  const events = await db.prepare(
    "SELECT event FROM audit_log WHERE event LIKE 'whatsapp.%'"
  ).all();
  const kinds = new Set(events.map(e => e.event));
  for (const expected of [
    'whatsapp.settings.updated', 'whatsapp.optin.updated',
    'whatsapp.message.manual_send', 'whatsapp.message.test_send',
    'whatsapp.message.retried', 'whatsapp.scan.manual'
  ]) {
    assert.ok(kinds.has(expected), 'audit event ' + expected);
  }
  // No secret ever lands in the audit log or settings.
  const auditDump = JSON.stringify(await db.prepare('SELECT * FROM audit_log').all());
  assert.ok(!auditDump.includes('test-app-secret'));
  assert.ok(!auditDump.includes('test-verify-token'));
});

test('meta adapter shape (fake fetch, no network) and env-only secrets', async () => {
  process.env.WHATSAPP_TOKEN = 'demo-token-not-real';
  process.env.WHATSAPP_PHONE_NUMBER_ID = '1234567890';
  process.env.WHATSAPP_API_VERSION = 'v21.0';
  try {
    let captured = null;
    const fakeFetch = async (url, options) => {
      captured = { url, options };
      return { ok: true, json: async () => ({ messages: [{ id: 'wamid.DEMO' }] }) };
    };
    const result = await wa.sendViaMeta(
      { phone: '233244123456', body: 'Hello (demo)', template: 'test_message', data_json: '{}' },
      fakeFetch
    );
    assert.equal(result.providerMessageId, 'wamid.DEMO');
    assert.equal(captured.url, 'https://graph.facebook.com/v21.0/1234567890/messages');
    assert.equal(captured.options.headers.Authorization, 'Bearer demo-token-not-real');
    const payload = JSON.parse(captured.options.body);
    assert.equal(payload.messaging_product, 'whatsapp');
    assert.equal(payload.to, '233244123456');
    assert.equal(payload.type, 'text');

    // Template-message mode sends registry variables in order.
    process.env.WHATSAPP_USE_TEMPLATE_MESSAGES = 'true';
    await wa.sendViaMeta({
      phone: '233244123456', body: 'ignored', template: 'payment_receipt',
      data_json: JSON.stringify({ vars: { patientFirstName: 'Ama', facilityName: 'Demo', amount: 'GHS 1.00', balance: 'GHS 0.00', receiptNumber: 'R1', paymentMethod: 'Cash' } })
    }, fakeFetch);
    const tplPayload = JSON.parse(captured.options.body);
    assert.equal(tplPayload.type, 'template');
    assert.equal(tplPayload.template.name, 'payment_receipt');
    assert.deepEqual(
      tplPayload.template.components[0].parameters.map(p => p.text),
      ['Ama', 'Demo', 'GHS 1.00', 'GHS 0.00', 'R1', 'Cash']
    );
    delete process.env.WHATSAPP_USE_TEMPLATE_MESSAGES;

    // Config reporting never exposes the token.
    const config = await wa.publicConfig(true);
    assert.ok(!JSON.stringify(config).includes('demo-token-not-real'));
  } finally {
    delete process.env.WHATSAPP_TOKEN;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    delete process.env.WHATSAPP_API_VERSION;
  }
});

test('critical/rejection hooks via enqueueTemplate (other workstreams)', async () => {
  const critical = await wa.enqueueTemplate({
    template: 'critical_alert_staff',
    phone: '0201234567',
    patientId: 'PAT-AMA', visitId: 'VIS-1',
    vars: { patientId: 'PAT-AMA', visitId: 'VIS-1', testName: 'Potassium', resultValue: '6.9 mmol/L' },
    dedupeKey: 'critical:ALERT-1:233201234567',
    source: 'critical-alerts'
  });
  assert.equal(critical.queued, true);
  assert.ok(critical.body.includes('Potassium'));
  assert.ok(!critical.body.includes('6.9'), 'critical alert carries no result value');

  const rejection = await wa.enqueueTemplate({
    template: 'specimen_rejection',
    patientId: 'PAT-AMA', visitId: 'VIS-1',
    vars: { reason: 'sample was haemolysed' },
    dedupeKey: 'specimen-rejection:REJ-1',
    source: 'specimens'
  });
  assert.equal(rejection.queued, true);
  assert.ok(rejection.body.includes('haemolysed'));
});
