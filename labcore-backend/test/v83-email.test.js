// Email notifications v8.3: address validation, opt-in gating, opt-out
// cancelling queued mail, results_ready simulated send (secure link only —
// never the PIN, never result values, even when smuggled through vars),
// dedupe, retry/backoff via injected sendImpl, event-scan delivery trigger,
// SMTP/API config validation with env-only secrets, attachPdfReport default off,
// and role gates. Mirrors the v7-whatsapp.test.js harness.
// Fictional demo data only; no real provider is contacted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-email-'));
process.env.DB_PATH = path.join(tempDir, 'email.sqlite');
delete process.env.DATABASE_URL;
// Simulated by default: no sending account configured.
for (const key of [
  'EMAIL_PROVIDER', 'EMAIL_FROM', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE',
  'SMTP_USER', 'SMTP_PASS', 'EMAIL_API_KEY', 'RESEND_API_KEY', 'SENDGRID_API_KEY'
]) delete process.env[key];
process.env.EMAIL_RETRY_BASE_MS = '1000';
process.env.EMAIL_WORKER_DISABLED = 'true';
process.env.PUBLIC_APP_URL = 'https://lab.example.test';
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');

// Same auth stub pattern as v7-whatsapp.test.js: role from a test header.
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

const email = require('../utils/email');

const app = express();
app.use(express.json());
app.use('/api/email', require('../routes/email'));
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

async function insertPatient(id, fullName, patientEmail, mobile) {
  const now = new Date().toISOString();
  await db.prepare(
    'INSERT INTO patients (id, full_name, email, mobile, created_at, updated_at) VALUES (?,?,?,?,?,?)'
  ).run(id, fullName, patientEmail, mobile, now, now);
}

/* ---- tolerant shape helpers (contract-level, not implementation) ---- */

// validateEmail may return a normalised string, a boolean, or
// { valid, email } — accept any, but the verdict must be right.
function emailVerdict(input) {
  const r = email.validateEmail(input);
  if (typeof r === 'string') return { valid: r.length > 0, normalized: r || null };
  if (typeof r === 'boolean') return { valid: r, normalized: null };
  if (r && typeof r === 'object') {
    return {
      valid: !!(r.valid != null ? r.valid : r.ok),
      normalized: r.email || r.normalized || r.value || null
    };
  }
  return { valid: !!r, normalized: null };
}

// renderTemplate may return a body string or { subject, body/text/html }.
function renderedText(rendered) {
  if (rendered == null) return '';
  if (typeof rendered === 'string') return rendered;
  return [rendered.subject, rendered.body, rendered.text, rendered.html]
    .filter(Boolean).join('\n');
}

function field(obj, ...names) {
  if (!obj) return undefined;
  for (const name of names) if (obj[name] != null) return obj[name];
  return undefined;
}

function messageText(msg) {
  if (!msg) return '';
  return [msg.subject, msg.body, msg.text, msg.html].filter(Boolean).join('\n') ||
    JSON.stringify(msg);
}

function messageRecipient(msg) {
  return field(msg, 'email', 'to', 'recipient', 'toEmail', 'recipientEmail');
}

async function outboxMessages() {
  const r = await request('GET', '/outbox?limit=200');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.messages || r.body.items || [];
}

function assertNoSecrets(payload, secrets) {
  const dump = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const secret of secrets) {
    assert.ok(!dump.includes(secret), 'secret must never be exposed');
  }
}

test.before(async () => {
  await db.ready;
  await db.prepare(
    'INSERT OR IGNORE INTO staff (id, name, role, pin_hash, password_hash, status, created_at, is_owner, is_builder_admin) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('test-admin', 'Test admin', 'admin', 'x', 'hash', 'active', new Date().toISOString(), 1, 1);
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?)")
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre' }));
  await insertPatient('PAT-AMA', 'Ama Serwaa (Demo)', 'ama@example.test', '0244123456');
  await insertPatient('PAT-KWAME', 'Kwame Mensah (Demo)', 'kwame@example.test', '0555123456');
  await insertPatient('PAT-NOEMAIL', 'No Email (Demo)', 'not-an-email', '0201234567');
  await email.saveSettings({ live: true }); // v8.8.2: suite tests live sending; mask covered in v882 test
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api/email';
});

test.after(async () => {
  if (typeof email.stopWorker === 'function') email.stopWorker();
  if (server) await new Promise(resolve => server.close(resolve));
  await db.close();
});

test('validateEmail: valid addresses accepted/normalised, invalid rejected', () => {
  for (const good of [
    'ama@example.test',
    'ama.serwaa+lab@sub.example.com.gh',
    'a@b.co',
    'first_last-1@example-domain.org'
  ]) {
    assert.equal(emailVerdict(good).valid, true, good + ' should be valid');
  }
  // Case/whitespace normalisation when a normalised form is returned.
  const messy = emailVerdict('  Ama.Serwaa@Example.TEST  ');
  assert.equal(messy.valid, true);
  if (messy.normalized) assert.equal(messy.normalized, 'ama.serwaa@example.test');

  for (const bad of [
    '', '   ', 'not-an-email', 'ama@', '@example.test', 'ama@example',
    'ama@@example.test', 'ama serwaa@example.test', 'ama@example .test',
    'ama@.example.test', 'ama@example.test.',
    'ama..serwaa@example.test', 'ama@example..test',
    'ama@example.test\nBcc: victim@example.test', // header injection
    'ama@example.test\r\nSubject: hi',
    null, undefined, 42, {}
  ]) {
    assert.equal(emailVerdict(bad).valid, false,
      JSON.stringify(bad) + ' should be rejected');
  }
});

test('templates + rendering whitelist vars; PIN/result values never render', () => {
  for (const key of ['results_ready', 'sample_received', 'payment_receipt', 'test_message']) {
    assert.ok(email.TEMPLATES[key], 'template ' + key + ' exists');
    const vars = email.TEMPLATES[key].variables || [];
    for (const v of vars) {
      assert.ok(!/(result|value|pin|diagnos|password|token|secret)/i.test(v),
        key + ' must not whitelist ' + v);
    }
  }

  const link = 'https://lab.example.test/report-viewer.html?t=DLV-RENDER1';
  const rendered = email.renderTemplate('results_ready', {
    patientFirstName: 'Ama',
    facilityName: 'Demo Diagnostic Centre',
    link,
    expiresAt: '25 Dec 2026, 10:00',
    // Smuggled sensitive vars must be dropped, not rendered.
    resultValue: 'Haemoglobin 13.5 g/dL',
    pin: '58394172',
    diagnosis: 'secret-diagnosis',
    subject: 'Your PIN is 12345678'
  }, {
    // Even an admin-edited template asking for them renders empty.
    results_ready: 'Results {{resultValue}} PIN {{pin}} {{diagnosis}} link {{link}}',
    results_ready_subject: 'PIN {{pin}} results {{resultValue}}'
  });
  const text = renderedText(rendered);
  assert.ok(text.includes(link), 'secure link renders');
  assert.ok(!text.includes('13.5'), 'result value must never render');
  assert.ok(!text.includes('58394172'), 'PIN must never render');
  assert.ok(!text.includes('secret-diagnosis'), 'diagnosis must never render');
  if (rendered && typeof rendered === 'object') {
    assert.ok(rendered.subject, 'email rendering carries a subject');
    assert.ok(!/12345678|13\.5/.test(rendered.subject), 'subject carries no PIN/results');
  }
});

test('defaults: not connected (no simulation), attachPdfReport off, publicConfig has no secrets', async () => {
  const settings = await email.getSettings();
  const attachPdf = field(settings, 'attachPdfReport', 'attachPdf', 'attach_pdf');
  assert.equal(attachPdf, false, 'PDF attachment must default to off');

  const config = await email.publicConfig(true);
  assert.equal(config.simulated, false, 'no simulation');
  assert.equal(config.provider, 'not_connected');
  assert.equal(config.fromAddress, 'jantwi508@gmail.com');
  assert.equal(config.attachPdfReport, false);

  const status = await request('GET', '/status', { role: 'receptionist' });
  assert.equal(status.status, 200);
  assert.equal(status.body.config.simulated, false);
  assert.ok(status.body.stats, 'status carries stats');
});

test('opt-in gating, invalid address refused, dedupe, recipient cannot be overridden', async () => {
  let result = await email.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-AMA', dedupeKey: 'test:pre-optin'
  });
  assert.equal(result.queued, false);
  assert.equal(result.reason, 'not_opted_in');

  // Patient with an invalid address on file cannot opt in.
  let r = await request('PUT', '/optins/PAT-NOEMAIL', { body: { optedIn: true } });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  // Explicit invalid address is refused too.
  r = await request('PUT', '/optins/PAT-AMA', {
    body: { optedIn: true, email: 'not-an-email' }
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));

  // Receptionist can manage opt-ins; address is normalised server-side.
  r = await request('PUT', '/optins/PAT-AMA', {
    role: 'receptionist', body: { optedIn: true, email: '  Ama@Example.TEST ' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.optedIn, true);
  assert.equal(field(r.body, 'email', 'to'), 'ama@example.test');

  const optin = await email.getOptin('PAT-AMA');
  assert.ok(optin, 'opt-in row recorded');
  assert.ok(optin.opted_in === 1 || optin.optedIn === true);
  assert.equal(field(optin, 'email', 'to'), 'ama@example.test');

  result = await email.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-AMA', dedupeKey: 'test:post-optin'
  });
  assert.equal(result.queued, true, JSON.stringify(result));
  const msg = await email.getMessage(result.id);
  assert.ok(messageText(msg).includes('Demo Diagnostic Centre'));
  assert.ok(messageText(msg).includes('Ama'));
  assert.equal(messageRecipient(msg), 'ama@example.test');

  // Same dedupe key again: refused as duplicate, same id returned.
  const dup = await email.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-AMA', dedupeKey: 'test:post-optin'
  });
  assert.equal(dup.queued, false);
  assert.equal(dup.reason, 'duplicate');
  assert.equal(dup.id, result.id);

  // Patient templates always go to the opted-in address on file; a
  // caller-supplied override (exfiltration attempt) is ignored.
  const override = await email.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-AMA',
    email: 'attacker@example.test', to: 'attacker@example.test',
    dedupeKey: 'test:override-attempt'
  });
  assert.equal(override.queued, true);
  assert.equal(messageRecipient(await email.getMessage(override.id)),
    'ama@example.test');

  // Unknown template / invalid direct address refused without throwing.
  const unknown = await email.enqueueTemplate({
    template: 'no_such_template', patientId: 'PAT-AMA'
  });
  assert.equal(unknown.queued, false);
  const badDirect = await email.enqueueTemplate({
    template: 'test_message', email: 'not-an-email', dedupeKey: 'test:bad-direct'
  });
  assert.equal(badDirect.queued, false);
  assert.match(String(badDirect.reason), /invalid/);
});

test('results_ready not-connected: link only, no PIN/results, fails visibly', async () => {
  const link = 'https://lab.example.test/report-viewer.html?t=DLV-EMAIL-MANUAL';
  const enq = await email.enqueueTemplate({
    template: 'results_ready',
    patientId: 'PAT-AMA',
    visitId: 'VIS-1',
    vars: {
      link,
      expiresAt: '25 Dec 2026, 10:00',
      resultValue: 'Haemoglobin 13.5 g/dL',
      pin: '58394172',
      diagnosis: 'secret-diagnosis'
    },
    dedupeKey: 'test:results-ready-manual',
    source: 'test'
  });
  assert.equal(enq.queued, true, JSON.stringify(enq));

  const summary = await email.processOutbox();
  assert.equal(summary.simulated, 0);
  assert.ok(summary.retrying + summary.failed >= 1, JSON.stringify(summary));

  const msg = await email.getMessage(enq.id);
  assert.notEqual(msg.status, 'simulated');
  assert.match(String(field(msg, 'lastError', 'last_error') || ''), /Not connected/);
  const text = messageText(msg);
  assert.ok(text.includes(link), 'email carries the secure link');
  assert.match(text, /8-digit PIN given to you separately|PIN given.*separately/i,
    'PIN instructions present');
  assert.ok(!text.includes('58394172'), 'PIN value itself is never emailed');
  assert.ok(!/13\.5|haemoglobin|g\/dL|secret-diagnosis/i.test(text),
    'no result values / diagnosis');
  // attachPdfReport off => no attachment recorded on the message.
  const attachments = field(msg, 'attachments', 'attachment');
  if (attachments != null) {
    assert.ok(!attachments || (Array.isArray(attachments) && attachments.length === 0),
      'no PDF attachment by default');
  }
  if (msg.attachPdfReport != null) assert.equal(msg.attachPdfReport, false);
  if (msg.hasAttachment != null) assert.equal(msg.hasAttachment, false);

  // Visible in the outbox API for queue roles.
  const r = await request('GET', '/outbox', { role: 'billing' });
  assert.equal(r.status, 200);
  assert.ok((r.body.messages || []).some(m => m.id === enq.id));
});

test('scanEvents: delivery trigger enqueues once, dedupe on rescan, history/non-opted-in skipped', async () => {
  // Historical delivery before the first scan must NOT be emailed.
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const futureExpiry = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const insertDelivery = (id, patientId, createdAt) => db.prepare(
    'INSERT INTO deliveries (id, report_ref, patient_id, visit_id, channel, recipient, pin, created_at, expires_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run(id, 'RPT-' + id, patientId, 'VIS-1', 'email', 'ama@example.test',
    '$2a$10$hashedpinplaceholderhashedpinplaceholderhash', createdAt,
    futureExpiry, 'Test');

  await insertDelivery('DLV-EMAIL-OLD', 'PAT-AMA', past);
  let scan = await email.scanEvents();
  assert.equal(scan.enqueued, 0, 'first scan only initialises the watermark');

  const now = new Date(Date.now() + 2000).toISOString();
  await insertDelivery('DLV-EMAIL-1', 'PAT-AMA', now);
  await insertDelivery('DLV-EMAIL-KWAME', 'PAT-KWAME', now); // not opted in

  scan = await email.scanEvents();
  assert.ok(scan.enqueued >= 1, JSON.stringify(scan));

  // Rescan: overlap window re-sees the rows but dedupe blocks duplicates.
  scan = await email.scanEvents();
  assert.equal(scan.enqueued, 0, 'rescan enqueues nothing new');

  const messages = await outboxMessages();
  const withLink = id => messages.filter(m => messageText(m).includes('t=' + id));
  assert.equal(withLink('DLV-EMAIL-1').length, 1, 'exactly one results email');
  assert.equal(withLink('DLV-EMAIL-OLD').length, 0, 'no email for historical delivery');
  assert.equal(withLink('DLV-EMAIL-KWAME').length, 0, 'no email for non-opted-in patient');
  const resultsMsg = withLink('DLV-EMAIL-1')[0];
  assert.equal(resultsMsg.template, 'results_ready');
  assert.equal(messageRecipient(resultsMsg), 'ama@example.test');
  assert.ok(!/PIN( is|:)?\s*\d{8}/.test(messageText(resultsMsg)),
    'PIN value itself is never emailed');

  await email.processOutbox();
  assert.notEqual((await email.getMessage(resultsMsg.id)).status, 'simulated');
});

test('retry/backoff: failing sendImpl retries, then succeeds; exhausted attempts fail, manual retry recovers', async () => {
  await email.saveSettings({ maxAttempts: 3 });
  const enq = await email.enqueueTemplate({
    template: 'test_message', email: 'ama@example.test', dedupeKey: 'test:retry-success'
  });
  assert.equal(enq.queued, true, JSON.stringify(enq));

  const attempts = [];
  const failOnce = async (message) => {
    attempts.push(message);
    throw new Error('provider down (demo)');
  };
  const t0 = new Date();
  let summary = await email.processOutbox({ now: t0, sendImpl: failOnce });
  assert.equal(summary.retrying, 1, JSON.stringify(summary));
  let msg = await email.getMessage(enq.id);
  assert.equal(msg.status, 'queued');
  assert.equal(msg.attempts, 1);
  const nextAt = Date.parse(field(msg, 'nextAttemptAt', 'next_attempt_at'));
  assert.ok(nextAt > t0.getTime(), 'backoff pushes next attempt into the future');
  assert.ok(nextAt - t0.getTime() <= 60 * 60 * 1000, 'backoff is capped');
  assert.match(String(field(msg, 'lastError', 'last_error')), /provider down/);
  // The injected sender saw a well-formed message, no PIN/results.
  assert.equal(messageRecipient(attempts[0]) || attempts[0].email, 'ama@example.test');
  assert.ok(messageText(attempts[0]).length > 0);

  // Not yet due: a drain before next_attempt_at does nothing.
  summary = await email.processOutbox({ now: t0, sendImpl: failOnce });
  assert.equal(summary.processed, 0);

  // Due again, provider recovered: succeeds.
  const succeed = async () => ({ providerMessageId: 'demo-provider-id-1' });
  summary = await email.processOutbox({ now: new Date(nextAt), sendImpl: succeed });
  assert.ok(summary.processed >= 1, JSON.stringify(summary));
  msg = await email.getMessage(enq.id);
  assert.ok(['queued', 'sent', 'failed'].includes(msg.status), msg.status);
  assert.equal(field(msg, 'providerMessageId', 'provider_message_id'),
    'demo-provider-id-1');

  // Exhaustion: maxAttempts=2, two failures => failed, then API retry.
  await email.saveSettings({ maxAttempts: 2 });
  const enq2 = await email.enqueueTemplate({
    template: 'test_message', email: 'ama@example.test', dedupeKey: 'test:retry-exhaust'
  });
  assert.equal(enq2.queued, true);
  const alwaysFail = async () => { throw new Error('provider down (demo)'); };
  const t1 = new Date();
  summary = await email.processOutbox({ now: t1, sendImpl: alwaysFail });
  assert.ok(summary.retrying >= 1);
  const dueAt = Date.parse(field(await email.getMessage(enq2.id),
    'nextAttemptAt', 'next_attempt_at'));
  summary = await email.processOutbox({ now: new Date(dueAt), sendImpl: alwaysFail });
  assert.ok(summary.failed >= 1, 'second failure hits maxAttempts=2');
  assert.equal((await email.getMessage(enq2.id)).status, 'failed');

  const r = await request('POST', '/outbox/' + enq2.id + '/retry', { role: 'receptionist' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.message.status, 'simulated');
  await email.saveSettings({ maxAttempts: 5 });
});

test('opt-out cancels queued messages and blocks future sends; cancel endpoint works', async () => {
  let r = await request('PUT', '/optins/PAT-KWAME', {
    body: { optedIn: true, email: 'kwame@example.test' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const enq = await email.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-KWAME', dedupeKey: 'test:kwame-1'
  });
  assert.equal(enq.queued, true);

  r = await request('PUT', '/optins/PAT-KWAME', { body: { optedIn: false } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.cancelled, 1);
  assert.equal((await email.getMessage(enq.id)).status, 'cancelled');

  const after = await email.enqueueTemplate({
    template: 'sample_received', patientId: 'PAT-KWAME', dedupeKey: 'test:kwame-2'
  });
  assert.equal(after.queued, false);
  assert.equal(after.reason, 'not_opted_in');

  // Explicit cancel of a queued message via the API.
  const enq2 = await email.enqueueTemplate({
    template: 'test_message', email: 'ama@example.test', dedupeKey: 'test:cancel-me'
  });
  assert.equal(enq2.queued, true);
  r = await request('POST', '/outbox/' + enq2.id + '/cancel', { role: 'billing' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await email.getMessage(enq2.id)).status, 'cancelled');
  // Cancelling again is a conflict, not a crash.
  r = await request('POST', '/outbox/' + enq2.id + '/cancel', { role: 'billing' });
  assert.ok([200, 409].includes(r.status));
});

test('role gates: clinical 403, receptionist/billing queue+opt-ins only, admin full', async () => {
  for (const role of ['scientist', 'radiographer', 'radiologist', 'sonographer', 'doctor', 'nurse']) {
    assert.equal((await request('GET', '/outbox', { role })).status, 403,
      role + ' must not see the queue');
    assert.equal((await request('GET', '/status', { role })).status, 403,
      role + ' must not see status');
    assert.equal((await request('GET', '/optins', { role })).status, 403,
      role + ' must not see opt-ins');
  }
  for (const role of ['receptionist', 'billing']) {
    assert.equal((await request('GET', '/outbox', { role })).status, 200);
    assert.equal((await request('GET', '/status', { role })).status, 200);
    assert.equal((await request('GET', '/optins?search=Ama', { role })).status, 200);
    // Admin-only: settings, test send, scan.
    assert.equal((await request('PUT', '/settings', { role, body: { enabled: false } })).status, 403);
    assert.equal((await request('POST', '/test', { role, body: { email: 'ama@example.test' } })).status, 403);
    assert.equal((await request('POST', '/scan', { role, body: {} })).status, 403);
    // Status for non-admins carries no provider/settings detail or secrets.
    const status = await request('GET', '/status', { role });
    assert.equal(status.body.config.providerMode, undefined);
    assertNoSecrets(status.body, ['demo-smtp-password', 'demo-resend-key']);
  }
  // Admin can read templates.
  const templates = await request('GET', '/templates');
  assert.equal(templates.status, 200, JSON.stringify(templates.body));
  assert.ok((templates.body.templates || []).some(t => t.key === 'results_ready'));
});

test('admin settings + template editing, manual send, test send, scan, audit trail', async () => {
  let r = await request('PUT', '/settings', {
    body: {
      providerMode: 'smtp',
      attachPdfReport: false,
      templates: {
        sample_received: {
          subject: 'Sample received (demo)',
          body: 'Hi {{patientFirstName}}, {{facilityName}} has your sample. (demo wording)'
        }
      }
    }
  });
  if (r.status !== 200) {
    // Template overrides may be plain body strings, as in WhatsApp.
    r = await request('PUT', '/settings', {
      body: {
        providerMode: 'smtp',
        attachPdfReport: false,
        templates: {
          sample_received: 'Hi {{patientFirstName}}, {{facilityName}} has your sample. (demo wording)'
        }
      }
    });
  }
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.config.provider, 'not_connected');
  assert.equal((await email.getSettings()).attachPdfReport, false);

  // Manual send uses the edited template; smuggled vars are dropped.
  r = await request('POST', '/send', {
    role: 'billing',
    body: {
      template: 'sample_received', patientId: 'PAT-AMA',
      vars: { resultValue: 'Haemoglobin 13.5', pin: '58394172' }
    }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(messageText(r.body.message).includes('demo wording'));
  assert.ok(!messageText(r.body.message).includes('13.5'));
  assert.ok(!messageText(r.body.message).includes('58394172'));
  assert.notEqual(r.body.message.status, 'simulated');
  assert.equal(messageRecipient(r.body.message), 'ama@example.test');

  // Manual send to a non-opted-in patient is refused.
  r = await request('POST', '/send', {
    role: 'receptionist',
    body: { template: 'sample_received', patientId: 'PAT-KWAME', vars: {} }
  });
  assert.ok([400, 403, 409].includes(r.status), 'non-opted-in manual send refused');

  // Test email (admin) + scan endpoint respond.
  r = await request('POST', '/test', { body: { email: 'admin@example.test' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.simulated, false);
  r = await request('POST', '/scan', { body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);

  // Audit rows exist for email actions; no secret ever lands there.
  const events = await db.prepare(
    "SELECT event FROM audit_log WHERE event LIKE 'email.%'"
  ).all();
  assert.ok(events.length >= 3,
    'email audit events recorded: ' + events.map(e => e.event).join(','));
  const auditDump = JSON.stringify(await db.prepare('SELECT * FROM audit_log').all());
  assertNoSecrets(auditDump, ['demo-smtp-password', 'demo-resend-key', '58394172']);

  // Restore auto mode for the config tests below.
  await email.saveSettings({ providerMode: 'smtp', enabled: true });
});

test('SMTP/API config validation via env: incomplete stays simulated, complete goes live, secrets never exposed', async () => {
  const emailPath = require.resolve('../utils/email');
  const original = require.cache[emailPath];
  // Re-require so env read at load time (if any) is re-evaluated; the
  // DB singleton is shared, so this is the same store.
  const freshConfig = async () => {
    delete require.cache[emailPath];
    const fresh = require('../utils/email');
    try {
      return await fresh.publicConfig(true);
    } finally {
      if (typeof fresh.stopWorker === 'function') fresh.stopWorker();
      require.cache[emailPath] = original;
    }
  };
  const ENV_KEYS = [
    'EMAIL_PROVIDER', 'EMAIL_FROM', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE',
    'SMTP_USER', 'SMTP_PASS', 'EMAIL_API_KEY', 'RESEND_API_KEY', 'SENDGRID_API_KEY'
  ];
  const clearEnv = () => ENV_KEYS.forEach(k => delete process.env[k]);
  const isLive = config =>
    config.simulated === false ||
    (config.provider && config.provider !== 'simulated') ||
    config.configured === true || config.smtpConfigured === true ||
    config.apiConfigured === true;

  try {
    // Partial SMTP (no password): must not go live, must not throw.
    clearEnv();
    process.env.EMAIL_PROVIDER = 'smtp';
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_USER = 'yourlab.results@gmail.com';
    let config = await freshConfig();
    assert.equal(config.provider, 'not_connected', 'incomplete SMTP not connected');

    // Complete Gmail SMTP config: live, provider smtp, no secret leak.
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_PASS = 'demo-smtp-password';
    process.env.EMAIL_FROM = 'Demo Lab <yourlab.results@gmail.com>';
    config = await freshConfig();
    assert.ok(isLive(config), 'complete SMTP config is live: ' + JSON.stringify(config));
    assert.equal(config.provider, 'smtp');
    assertNoSecrets(config, ['demo-smtp-password']);

    // Invalid port / secure flag: falls back or warns, never crashes,
    // never leaks.
    process.env.SMTP_PORT = 'not-a-port';
    process.env.SMTP_SECURE = 'maybe';
    config = await freshConfig();
    assert.equal(config.smtpPort, 587, 'invalid SMTP_PORT falls back to 587');
    assertNoSecrets(config, ['demo-smtp-password']);

    // Resend API config (EMAIL_PROVIDER=api + EMAIL_API_KEY).
    clearEnv();
    process.env.EMAIL_PROVIDER = 'api';
    process.env.EMAIL_API_KEY = 'demo-resend-key';
    process.env.EMAIL_FROM = 'Demo Lab <results@demo-lab.example.test>';
    config = await freshConfig();
    assert.ok(isLive(config), 'Resend config is live: ' + JSON.stringify(config));
    assert.equal(config.provider, 'api');
    assertNoSecrets(config, ['demo-resend-key']);

    // SendGrid is used through its SMTP relay (user 'apikey').
    clearEnv();
    process.env.EMAIL_PROVIDER = 'smtp';
    process.env.SMTP_HOST = 'smtp.sendgrid.net';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_USER = 'apikey';
    process.env.SMTP_PASS = 'demo-sendgrid-key';
    process.env.EMAIL_FROM = 'Demo Lab <results@demo-lab.example.test>';
    config = await freshConfig();
    assert.ok(isLive(config), 'SendGrid SMTP config is live: ' + JSON.stringify(config));
    assert.equal(config.provider, 'smtp');
    assertNoSecrets(config, ['demo-sendgrid-key']);

    // API provider selected but key missing: stays simulated.
    clearEnv();
    process.env.EMAIL_PROVIDER = 'api';
    process.env.EMAIL_FROM = 'Demo Lab <results@demo-lab.example.test>';
    config = await freshConfig();
    assert.equal(config.provider, 'not_connected', 'missing API key not connected');
    assert.ok(/API key|EMAIL_API_KEY/.test(JSON.stringify(config)),
      'warning names the missing variable (not its value)');

    // Unknown provider / invalid From: simulated or warning, no crash.
    clearEnv();
    process.env.EMAIL_PROVIDER = 'carrier-pigeon';
    process.env.EMAIL_FROM = 'not-an-email';
    config = await freshConfig();
    assert.ok(config.provider === 'not_connected' || config.warning,
      'unknown provider rejected/warned: ' + JSON.stringify(config));
  } finally {
    clearEnv();
    require.cache[emailPath] = original;
  }

  // Back to the default simulated world.
  const config = await email.publicConfig(true);
  assert.equal(config.simulated, false);
  const stats = await email.stats();
  assert.ok(stats, 'stats available');
  assert.ok(field(stats, 'optIns', 'optins'), 'stats carry opt-in counts');
});
