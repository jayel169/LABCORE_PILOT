// labcore-backend/utils/email.js
// Email notifications (v8.3). Mirrors utils/whatsapp.js: a background
// worker (startWorker, started by server.js) periodically
//   1. event-scans receipts / specimens / deliveries for new rows since a
//      stored watermark and enqueues mail for OPTED-IN patients only
//      (dedupe_key makes rescans harmless), then
//   2. drains email_outbox through the configured provider with
//      exponential-backoff retries.
//
// Providers: "simulated" is the default and sends nothing anywhere — the
// message is marked simulated so staff can see exactly what would go
// out. Real sending needs environment configuration only (secrets are
// never stored in the DB, never returned by the API, never logged):
//   - SMTP:  SMTP_HOST (+ SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS)
//            and EMAIL_FROM. Implemented directly on node net/tls
//            (EHLO / STARTTLS on 587 / implicit TLS on 465 / AUTH LOGIN)
//            because nodemailer is not a dependency of this project.
//   - API:   EMAIL_API_KEY + EMAIL_FROM, Resend-style
//            POST https://api.resend.com/emails.
//   - EMAIL_PROVIDER=simulated|smtp|api picks the provider when the
//     admin provider mode setting is "auto". Fail-closed: if the chosen
//     provider's env config is incomplete, mail is simulated and
//     publicConfig() carries a warning naming the missing variables.
//
// Privacy rules enforced here, not just by convention:
//   - patient templates require a recorded opt-in (email_optins) and
//     always go to the address on file — a caller-supplied override
//     address is ignored for patient templates (exfiltration guard);
//   - template variables are whitelisted per template, and any variable
//     whose name looks like a result value / PIN / diagnosis is dropped,
//     so results_ready can never carry result values even if an admin
//     edits the template text to ask for {{resultValue}};
//   - the delivery PIN itself is never sent; results_ready carries the
//     secure link plus instructions to use the PIN given separately;
//   - opting out cancels that patient's queued mail, and consent is
//     re-checked at send time.
//
// PDF attachment: settings.attachPdfReport exists (default off) but
// there is no reusable server-side report renderer in this codebase
// (reports are browser print views), so when it is switched on a
// results_ready mail records attachment_status='not_available' and
// publicConfig() warns — the mail still goes out with the secure link.
// Nothing is faked. The SMTP/API senders already accept an
// `attachment: { filename, content (Buffer|base64), contentType }` on
// the message object for when a renderer is integrated.
//
// Hook for other workstreams:
//   const email = require('../utils/email');
//   await email.enqueueTemplate({
//     template: 'results_ready', patientId, visitId, deliveryId,
//     vars: { link, expiresAt },            // NEVER a result value/PIN
//     dedupeKey: 'email:delivery:' + deliveryId, source: 'deliveries'
//   });
// Returns { queued:true, id } or { queued:false, reason, id? } and never
// throws for ordinary refusals (not opted in, bad address, duplicate).
'use strict';

const net = require('net');
const tls = require('tls');
const { v4: uuid } = require('uuid');
const db = require('../db');
const secretStore = require('./secret-store');

/* ---------------- email addresses ---------------- */

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,63}$/;

// Returns the normalised (trimmed, lowercased) address or null.
function validateEmail(input) {
  if (input == null) return null;
  const value = String(input).trim().toLowerCase();
  if (!value || value.length > 254) return null;
  const at = value.lastIndexOf('@');
  if (at < 1 || at > 64) return null; // local part length
  if (value.includes('..') || value.startsWith('.') || value[at - 1] === '.') return null;
  if (!EMAIL_RE.test(value)) return null;
  return value;
}

function isValidEmail(input) { return validateEmail(input) != null; }

// Parse EMAIL_FROM, which may be "addr@example" or "Display Name <addr>".
function parseFromAddress(raw) {
  if (!raw) return null;
  const text = String(raw).trim();
  const angled = text.match(/^(.*?)<\s*([^<>\s]+)\s*>$/);
  if (angled) {
    const address = validateEmail(angled[2]);
    if (!address) return null;
    const name = angled[1].trim().replace(/^"|"$/g, '').replace(/[\r\n]/g, ' ').trim();
    return { address, name };
  }
  const address = validateEmail(text);
  return address ? { address, name: '' } : null;
}

/* ---------------- template registry ---------------- */

const TEMPLATES = {
  payment_receipt: {
    label: 'Payment receipt',
    audience: 'patient',
    description: 'Sent when a payment receipt is created.',
    variables: ['patientFirstName', 'facilityName', 'amount', 'balance', 'receiptNumber', 'paymentMethod'],
    defaultSubject: 'Payment receipt {{receiptNumber}} — {{facilityName}}',
    defaultBody: 'Hello {{patientFirstName}},\n\n' +
      '{{facilityName}} has received your payment of {{amount}}{{paymentMethodSuffix}}.\n' +
      'Receipt number: {{receiptNumber}}\n' +
      'Balance remaining: {{balance}}\n\nThank you.'
  },
  sample_received: {
    label: 'Sample received',
    audience: 'patient',
    description: 'Sent when a specimen is registered as received.',
    variables: ['patientFirstName', 'facilityName'],
    defaultSubject: 'Your sample has been received — {{facilityName}}',
    defaultBody: 'Hello {{patientFirstName}},\n\n' +
      '{{facilityName}} has received your sample and testing has started. ' +
      'We will email you when your results are ready. ' +
      'Please contact the facility directly with any questions.'
  },
  results_ready: {
    label: 'Results ready (secure link)',
    audience: 'patient',
    description: 'Sent when a secure report-delivery link is created. Contains the link and PIN instructions only — never result values, never the PIN itself.',
    variables: ['patientFirstName', 'facilityName', 'link', 'expiresAt'],
    defaultSubject: 'Your results are ready — {{facilityName}}',
    defaultBody: 'Hello {{patientFirstName}},\n\n' +
      'Your results from {{facilityName}} are ready.\n\n' +
      'View them securely here: {{link}}\n\n' +
      'You will be asked for the 8-digit PIN given to you separately by the facility. ' +
      'The link expires {{expiresAt}} and can be opened once. ' +
      'Your results are not included in this email.'
  },
  imaging_ready: {
    label: 'X-ray / scan report ready (secure link)',
    audience: 'patient',
    description: 'Sent when a signed X-ray or ultrasound report delivery link is created. Link + PIN instructions only — never findings, never the PIN.',
    variables: ['patientFirstName', 'facilityName', 'link', 'expiresAt'],
    defaultSubject: 'Your X-ray/scan report is ready — {{facilityName}}',
    defaultBody: 'Hello {{patientFirstName}},\n\n' +
      'Your X-ray/scan report from {{facilityName}} is ready.\n\n' +
      'View it securely here: {{link}}\n\n' +
      'You will be asked for the 8-digit PIN given to you separately by the facility. ' +
      'The link expires {{expiresAt}} and can be opened once. ' +
      'Your report is not included in this email.'
  },
  security_alert: {
    label: 'Security alert (admin)',
    audience: 'staff',
    description: 'Admin security alerts (lockout, password/privilege change, large export, backup failure). Only sent when email is marked live. No patient details or secrets.',
    variables: ['facilityName', 'alertTitle', 'alertBody'],
    defaultSubject: 'Security alert: {{alertTitle}} — {{facilityName}}',
    defaultBody: '{{facilityName}} security alert\n\n{{alertTitle}}\n\n{{alertBody}}\n\n' +
      'Open the Security dashboard in LabCore to review. If this was not expected, ' +
      'change the affected password and revoke sessions from the Security dashboard.'
  },
  test_message: {
    label: 'Test message',
    audience: 'any',
    description: 'Admin test send to verify the provider setup.',
    variables: ['facilityName'],
    defaultSubject: 'Test email — {{facilityName}}',
    defaultBody: 'Hello,\n\nThis is a test email from {{facilityName}}. No action is needed.'
  }
};

// paymentMethodSuffix is derived, not a caller variable.
const DERIVED_VARS = { payment_receipt: ['paymentMethodSuffix'] };
const FORBIDDEN_VAR = /(result|value|pin|diagnos|password|token|secret|hiv)/i;

function sanitizeVars(templateKey, vars) {
  const def = TEMPLATES[templateKey];
  const out = {};
  if (!def || !vars) return out;
  for (const name of def.variables) {
    if (FORBIDDEN_VAR.test(name)) continue;
    const v = vars[name];
    if (v == null || v === '') continue;
    // Strip CR/LF so a variable can never break out of the subject line.
    out[name] = String(v).replace(/[\r\n]+/g, ' ').slice(0, 400);
  }
  return out;
}

function substitute(templateKey, text, clean) {
  const def = TEMPLATES[templateKey];
  // Only whitelisted variables are substituted; anything else an admin
  // typed ({{resultValue}}, {{pin}}, …) renders as empty text.
  return String(text).replace(/\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g, (match, name) => {
    if (FORBIDDEN_VAR.test(name)) return '';
    const allowed = def.variables.concat(DERIVED_VARS[templateKey] || []);
    if (!allowed.includes(name)) return '';
    return clean[name] != null ? clean[name] : '';
  });
}

// overrides: { [templateKey]: { subject, body } } (a plain string is
// treated as a body override). Returns { subject, body }.
function renderTemplate(templateKey, vars, overrides) {
  const def = TEMPLATES[templateKey];
  if (!def) return { subject: '', body: '' };
  const clean = sanitizeVars(templateKey, vars);
  if (templateKey === 'payment_receipt') {
    clean.paymentMethodSuffix = clean.paymentMethod ? ' (' + clean.paymentMethod + ')' : '';
  }
  const override = overrides && overrides[templateKey];
  const subjectText = override && typeof override === 'object' && override.subject
    ? override.subject : def.defaultSubject;
  const bodyText = override && typeof override === 'string' && override.trim()
    ? override
    : (override && typeof override === 'object' && override.body ? override.body : def.defaultBody);
  const subject = substitute(templateKey, subjectText, clean)
    .replace(/[\r\n]+/g, ' ').replace(/[ \t]{2,}/g, ' ').trim().slice(0, 200) || def.label;
  const body = substitute(templateKey, bodyText, clean)
    .replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return { subject, body };
}

/* ---------------- settings ---------------- */

const DEFAULT_SETTINGS = {
  enabled: true,
  live: false, // v8.8.2: in-progress mask until admin marks email live
  providerMode: 'smtp', // smtp (Gmail) | api — v8.8: no simulated mode
  fromName: '',         // display name; falls back to facility name
  fromAddress: 'jantwi508@gmail.com', // Jacob's sender (editable in Settings)
  replyTo: 'jantwi508@gmail.com',
  smtpHost: 'smtp.gmail.com',
  smtpPort: 587,
  maxAttempts: 5,
  attachPdfReport: false
};
const PROVIDER_MODES = ['smtp', 'api'];

async function readSetting(key) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row || !row.value) return null;
  try { return JSON.parse(row.value); } catch (e) { return null; }
}

async function writeSetting(key, value) {
  await db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
}

async function getSettings() {
  const stored = (await readSetting('email')) || {};
  const settings = Object.assign({}, DEFAULT_SETTINGS, stored);
  if (!PROVIDER_MODES.includes(settings.providerMode)) settings.providerMode = 'smtp';
  settings.enabled = !!settings.enabled;
  settings.live = settings.live === true;
  settings.attachPdfReport = !!settings.attachPdfReport;
  settings.fromName = String(settings.fromName || '').replace(/[\r\n]/g, ' ').slice(0, 80);
  settings.replyTo = validateEmail(settings.replyTo) || DEFAULT_SETTINGS.replyTo;
  settings.fromAddress = validateEmail(settings.fromAddress) || DEFAULT_SETTINGS.fromAddress;
  settings.smtpHost = String(settings.smtpHost || DEFAULT_SETTINGS.smtpHost).trim().slice(0, 120);
  settings.smtpPort = Math.min(65535, Math.max(1, Number(settings.smtpPort) || 587));
  settings.maxAttempts = Math.min(10, Math.max(1, Number(settings.maxAttempts) || DEFAULT_SETTINGS.maxAttempts));
  return settings;
}

async function getTemplateOverrides() {
  const stored = (await readSetting('email_templates')) || {};
  const out = {};
  for (const key of Object.keys(TEMPLATES)) {
    const v = stored[key];
    if (typeof v === 'string' && v.trim()) {
      out[key] = { body: v.slice(0, 2000) };
    } else if (v && typeof v === 'object') {
      const entry = {};
      if (typeof v.subject === 'string' && v.subject.trim()) entry.subject = v.subject.replace(/[\r\n]/g, ' ').slice(0, 200);
      if (typeof v.body === 'string' && v.body.trim()) entry.body = v.body.slice(0, 2000);
      if (entry.subject || entry.body) out[key] = entry;
    }
  }
  return out;
}

// partial: settings fields; templateOverrides: { key: {subject,body} | string }.
// Empty/default template text clears the override. An invalid replyTo is
// ignored (the route validates and returns 400 before calling this).
async function saveSettings(partial, templateOverrides) {
  const next = Object.assign({}, await getSettings());
  if (partial) {
    if (partial.enabled != null) next.enabled = !!partial.enabled;
    if (partial.live != null) next.live = !!partial.live;
    if (PROVIDER_MODES.includes(partial.providerMode)) next.providerMode = partial.providerMode;
    if (partial.fromName != null) next.fromName = String(partial.fromName).replace(/[\r\n]/g, ' ').trim().slice(0, 80);
    if (partial.replyTo != null) {
      const replyTo = String(partial.replyTo).trim();
      if (replyTo === '') next.replyTo = '';
      else if (validateEmail(replyTo)) next.replyTo = validateEmail(replyTo);
    }
    if (partial.maxAttempts != null) {
      next.maxAttempts = Math.min(10, Math.max(1, Number(partial.maxAttempts) || DEFAULT_SETTINGS.maxAttempts));
    }
    if (partial.attachPdfReport != null) next.attachPdfReport = !!partial.attachPdfReport;
    if (partial.fromAddress != null && validateEmail(partial.fromAddress)) next.fromAddress = validateEmail(partial.fromAddress);
    if (partial.smtpHost != null) next.smtpHost = String(partial.smtpHost).trim().slice(0, 120) || DEFAULT_SETTINGS.smtpHost;
    if (partial.smtpPort != null) next.smtpPort = Math.min(65535, Math.max(1, Number(partial.smtpPort) || 587));
  }
  await writeSetting('email', next);
  if (templateOverrides) {
    const clean = {};
    for (const key of Object.keys(TEMPLATES)) {
      const v = templateOverrides[key];
      const entry = {};
      const subject = v && typeof v === 'object' ? v.subject : null;
      const body = typeof v === 'string' ? v : (v && typeof v === 'object' ? v.body : null);
      if (typeof subject === 'string' && subject.trim() && subject.trim() !== TEMPLATES[key].defaultSubject) {
        entry.subject = subject.replace(/[\r\n]/g, ' ').trim().slice(0, 200);
      }
      if (typeof body === 'string' && body.trim() && body.trim() !== TEMPLATES[key].defaultBody) {
        entry.body = body.trim().slice(0, 2000);
      }
      if (entry.subject || entry.body) clean[key] = entry;
    }
    await writeSetting('email_templates', clean);
  }
  return { settings: next, templates: await getTemplateOverrides() };
}

async function facilityName() {
  const facility = (await readSetting('facility')) || {};
  return facility.facilityName || facility.facilityShort || 'your diagnostic centre';
}

/* ---------------- provider configuration (env only) ---------------- */

async function smtpConfigEffective() {
  const settings = await getSettings();
  const pass = await secretStore.getSecret('gmailAppPassword', 'SMTP_PASS');
  const port = Number(process.env.SMTP_PORT) || settings.smtpPort || 587;
  const secureEnv = String(process.env.SMTP_SECURE || '').trim().toLowerCase();
  return {
    host: String(process.env.SMTP_HOST || settings.smtpHost || 'smtp.gmail.com').trim(),
    port,
    secure: secureEnv === 'true' || secureEnv === '1' || (secureEnv === '' && port === 465),
    user: process.env.SMTP_USER || settings.fromAddress,
    pass,
    from: parseFromAddress(process.env.EMAIL_FROM) || { address: settings.fromAddress, name: settings.fromName || '' }
  };
}
function smtpConfig() {
  const port = Number(process.env.SMTP_PORT) || 587;
  const secureEnv = String(process.env.SMTP_SECURE || '').trim().toLowerCase();
  const secure = secureEnv === 'true' || secureEnv === '1' || secureEnv === 'tls' ||
    (secureEnv === '' && port === 465);
  return {
    host: String(process.env.SMTP_HOST || '').trim(),
    port,
    secure, // implicit TLS; otherwise STARTTLS is used when offered
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: parseFromAddress(process.env.EMAIL_FROM)
  };
}

function smtpMissing() {
  const cfg = smtpConfig();
  const missing = [];
  if (!cfg.host) missing.push('SMTP_HOST');
  if (!cfg.from) missing.push('EMAIL_FROM');
  if (cfg.user && !cfg.pass) missing.push('SMTP_PASS');
  if (!cfg.user && cfg.pass) missing.push('SMTP_USER');
  return missing;
}
function smtpConfigured() { return smtpMissing().length === 0; }

function apiMissing() {
  const missing = [];
  if (!process.env.EMAIL_API_KEY) missing.push('EMAIL_API_KEY');
  if (!parseFromAddress(process.env.EMAIL_FROM)) missing.push('EMAIL_FROM');
  return missing;
}
function apiConfigured() { return apiMissing().length === 0; }

// Which provider would actually send right now. Fail-closed: a chosen
// provider with incomplete env config degrades to simulated + warning,
// never to a half-configured real send.
async function resolveProvider() {
  const settings = await getSettings();
  const warnings = [];
  const cfg = await smtpConfigEffective();
  const apiKey = await secretStore.getSecret('emailApiKey', 'EMAIL_API_KEY');
  let provider = 'not_connected';
  const envMode = String(process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
  const mode = ['smtp', 'api'].includes(envMode) ? envMode : settings.providerMode;
  if (mode === 'api') {
    if (apiKey && cfg.from) provider = 'api';
    else warnings.push('Not connected — enter the email API key in Email settings (or switch to Gmail SMTP). Messages will fail visibly, never simulate.');
  } else {
    if (cfg.host && cfg.from && cfg.user && cfg.pass) provider = 'smtp';
    else warnings.push('Not connected — enter the Gmail App Password for ' + settings.fromAddress + ' in Email settings. Messages will fail visibly, never simulate.');
  }
  if (settings.attachPdfReport) {
    warnings.push('PDF report attachment is switched on but no server-side report renderer is integrated yet, ' +
      'so results-ready email is sent with the secure link only (attachment_status: not_available).');
  }
  return { provider, wanted: mode, settings, warnings, smtpCfg: cfg, apiKeyConfigured: !!apiKey };
}

// Safe-to-show configuration. Contains no secrets, ever — only whether
// each piece is configured and the names of missing variables.
async function publicConfig(forAdmin) {
  const { provider, wanted, settings, warnings } = await resolveProvider();
  const out = {
    enabled: settings.enabled,
    live: settings.live === true,
    inProgress: settings.live !== true,
    provider,
    simulated: false,
    connected: provider !== 'not_connected',
    smtpConfigured: provider === 'smtp',
    apiConfigured: provider === 'api',
    attachPdfReport: settings.attachPdfReport
  };
  if (warnings.length) {
    out.warnings = warnings;
    out.warning = warnings.join(' ');
  }
  if (forAdmin) {
    const from = parseFromAddress(process.env.EMAIL_FROM);
    out.providerMode = settings.providerMode;
    out.envProvider = ['smtp', 'api'].includes(String(process.env.EMAIL_PROVIDER || '').toLowerCase())
      ? String(process.env.EMAIL_PROVIDER).toLowerCase() : null;
    out.wantedProvider = wanted;
    out.fromName = settings.fromName;
    out.replyTo = settings.replyTo;
    out.maxAttempts = settings.maxAttempts;
    out.fromAddress = settings.fromAddress;
    out.smtpHost = settings.smtpHost;
    out.smtpPort = settings.smtpPort;
    out.smtpSecure = settings.smtpPort === 465;
    const sec = await secretStore.secretStatus({ gmailAppPassword: 'SMTP_PASS', emailApiKey: 'EMAIL_API_KEY' });
    out.appPasswordConfigured = sec.gmailAppPassword;
    out.appPasswordSource = sec.gmailAppPasswordSource;
    out.smtpAuthConfigured = sec.gmailAppPassword;
    out.missingEnv = [];
  }
  return out;
}

/* ---------------- opt-ins ---------------- */

async function getOptin(patientId) {
  return db.prepare('SELECT * FROM email_optins WHERE patient_id = ?').get(patientId);
}

async function getPatient(patientId) {
  return db.prepare('SELECT id, full_name, email FROM patients WHERE id = ?').get(patientId);
}

function firstName(fullName) {
  return String(fullName || '').trim().split(/\s+/)[0] || 'there';
}

// Record opt-in/opt-out. Address resolution: explicit address, else the
// address already on the opt-in record, else patients.email. Opting out
// cancels queued patient mail. Returns { ok, optin, cancelled } or
// { ok:false, error, message }.
async function setOptin({ patientId, email, optedIn, source, updatedBy }) {
  const patient = await getPatient(patientId);
  if (!patient) return { ok: false, error: 'patient_not_found' };
  const existing = await getOptin(patientId);
  let address = null;
  if (email != null && String(email).trim() !== '') {
    address = validateEmail(email);
    if (!address) return { ok: false, error: 'invalid_email', message: 'Enter a valid email address, e.g. patient@example.com.' };
  } else if (existing && existing.email) {
    address = validateEmail(existing.email);
  } else if (patient.email) {
    address = validateEmail(patient.email);
  }
  if (optedIn && !address) {
    return { ok: false, error: 'invalid_email', message: 'A valid email address is needed before opting this patient in.' };
  }
  const now = new Date().toISOString();
  await db.prepare(
    'INSERT INTO email_optins (patient_id, email, opted_in, source, updated_by, updated_at) VALUES (?,?,?,?,?,?) ' +
    'ON CONFLICT(patient_id) DO UPDATE SET email = excluded.email, opted_in = excluded.opted_in, ' +
    'source = excluded.source, updated_by = excluded.updated_by, updated_at = excluded.updated_at'
  ).run(patientId, address, optedIn ? 1 : 0, source || 'staff', updatedBy || '', now);
  let cancelled = 0;
  if (!optedIn) {
    const r = await db.prepare(
      "UPDATE email_outbox SET status = 'cancelled', updated_at = ? " +
      "WHERE patient_id = ? AND status IN ('queued','sending')"
    ).run(now, patientId);
    cancelled = Number(r.changes) || 0;
  }
  return { ok: true, optin: await getOptin(patientId), cancelled };
}

/* ---------------- enqueue ---------------- */

function money(amount) {
  const n = Number(amount);
  return 'GHS ' + (Number.isFinite(n) ? n.toFixed(2) : '0.00');
}

// opts: { template, patientId, visitId, email, vars, dedupeKey, source,
//   deliveryId, requireOptIn (default: patient templates yes, test no) }
async function enqueueTemplate(opts) {
  opts = opts || {};
  const def = TEMPLATES[opts.template];
  if (!def) return { queued: false, reason: 'unknown_template' };
  const settings = await getSettings();
  if (!settings.enabled && opts.template !== 'test_message') {
    return { queued: false, reason: 'disabled' };
  }
  // v8.8.2 in-progress mask: patient/staff sends are not attempted
  // until an admin marks email live. Admin test sends still work so
  // setup can be finished and proven before unmasking.
  if (settings.live !== true && opts.template !== 'test_message') {
    return { queued: false, reason: 'in_progress' };
  }

  const requireOptIn = opts.requireOptIn != null
    ? !!opts.requireOptIn
    : def.audience === 'patient';
  // Patient templates: the address on file always wins; a caller-supplied
  // override is ignored (exfiltration guard). Non-patient templates
  // (test_message) use the explicit address.
  const emailOverride = def.audience === 'patient' ? null : opts.email;
  let address = emailOverride ? validateEmail(emailOverride) : null;
  if (emailOverride && !address) return { queued: false, reason: 'invalid_email' };

  let patient = null;
  if (opts.patientId) patient = await getPatient(opts.patientId);
  if (requireOptIn) {
    if (!opts.patientId) return { queued: false, reason: 'patient_required' };
    const optin = await getOptin(opts.patientId);
    if (!optin || !optin.opted_in) return { queued: false, reason: 'not_opted_in' };
    if (!address) address = validateEmail(optin.email) ||
      (patient ? validateEmail(patient.email) : null);
  } else if (!address && opts.patientId) {
    const optin = await getOptin(opts.patientId);
    address = (optin && validateEmail(optin.email)) ||
      (patient ? validateEmail(patient.email) : null);
  }
  if (!address) return { queued: false, reason: 'invalid_email' };

  const vars = sanitizeVars(opts.template, opts.vars || {});
  if (!vars.facilityName && def.variables.includes('facilityName')) vars.facilityName = await facilityName();
  if (!vars.patientFirstName && def.variables.includes('patientFirstName') && patient) {
    vars.patientFirstName = firstName(patient.full_name);
  }
  const { subject, body } = renderTemplate(opts.template, vars, await getTemplateOverrides());
  const { provider } = await resolveProvider();
  const now = new Date().toISOString();
  const id = 'EM-' + uuid();
  const dedupeKey = opts.dedupeKey ? String(opts.dedupeKey).slice(0, 200) : null;
  // No server-side report renderer exists yet (see header): record the
  // attachment as not_available rather than pretending one was sent.
  const wantsAttachment = settings.attachPdfReport && (opts.template === 'results_ready' || opts.template === 'imaging_ready');
  const attachmentStatus = wantsAttachment ? 'not_available' : 'none';
  const result = await db.prepare(
    'INSERT INTO email_outbox (id, patient_id, visit_id, template, email, subject, body, status, provider, ' +
    'attempts, next_attempt_at, dedupe_key, attachment_name, attachment_status, data_json, created_at, updated_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING'
  ).run(
    id, opts.patientId || null, opts.visitId || null, opts.template, address, subject, body,
    'queued', provider, now, dedupeKey, null, attachmentStatus,
    JSON.stringify({ vars, source: opts.source || 'manual', deliveryId: opts.deliveryId || null }), now, now
  );
  if (!result.changes) {
    const existing = dedupeKey
      ? await db.prepare('SELECT id, status FROM email_outbox WHERE dedupe_key = ?').get(dedupeKey)
      : null;
    return { queued: false, reason: 'duplicate', id: existing ? existing.id : null, status: existing ? existing.status : null };
  }
  return { queued: true, id, status: 'queued', email: address, subject, body, attachmentStatus };
}

/* ---------------- message building ---------------- */

function encodeHeader(value) {
  const text = String(value || '').replace(/[\r\n]+/g, ' ').trim();
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(text)) return text;
  return '=?UTF-8?B?' + Buffer.from(text, 'utf8').toString('base64') + '?=';
}

function formatAddress(address, name) {
  const cleanName = String(name || '').replace(/[\r\n"<>]/g, ' ').trim();
  return cleanName ? encodeHeader(cleanName) + ' <' + address + '>' : address;
}

function base64Lines(buffer) {
  return buffer.toString('base64').replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
}

// message: { id, email, subject, body, fromAddress, fromName, replyTo,
//            attachment?: { filename, content, contentType } }
function buildMimeMessage(message) {
  const fromAddress = message.fromAddress || (parseFromAddress(process.env.EMAIL_FROM) || {}).address || 'labcore@localhost';
  const headers = [
    'From: ' + formatAddress(fromAddress, message.fromName),
    'To: ' + message.email,
    'Subject: ' + encodeHeader(message.subject),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + String(message.id || uuid()).replace(/[^A-Za-z0-9._-]/g, '') + '@labcore>',
    'MIME-Version: 1.0'
  ];
  if (message.replyTo && validateEmail(message.replyTo)) headers.push('Reply-To: ' + validateEmail(message.replyTo));
  const bodyPart = [
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(Buffer.from(String(message.body || ''), 'utf8'))
  ].join('\r\n');
  const attachment = message.attachment;
  if (!attachment || !attachment.content) {
    return headers.concat(bodyPart.split('\r\n')).join('\r\n') + '\r\n';
  }
  const boundary = 'labcore-' + uuid().replace(/-/g, '');
  const filename = String(attachment.filename || 'attachment.pdf').replace(/[\r\n"\\]/g, '_').slice(0, 120);
  const content = Buffer.isBuffer(attachment.content)
    ? attachment.content : Buffer.from(String(attachment.content), 'base64');
  return headers.concat([
    'Content-Type: multipart/mixed; boundary="' + boundary + '"',
    '',
    '--' + boundary,
    bodyPart,
    '--' + boundary,
    'Content-Type: ' + (attachment.contentType || 'application/pdf') + '; name="' + filename + '"',
    'Content-Disposition: attachment; filename="' + filename + '"',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(content),
    '--' + boundary + '--',
    ''
  ]).join('\r\n');
}

// Envelope fields shared by both real providers, resolved at send time
// so a settings change (fromName/replyTo) applies to queued mail too.
async function envelopeFor(message) {
  const settings = await getSettings();
  const from = parseFromAddress(process.env.EMAIL_FROM);
  return Object.assign({}, message, {
    fromAddress: from ? from.address : settings.fromAddress,
    fromName: settings.fromName || (from && from.name) || await facilityName(),
    replyTo: settings.replyTo || settings.fromAddress
  });
}

/* ---------------- providers ---------------- */

async function sendSimulated() {
  // v8.8: no simulation. Until Jacob enters the Gmail App Password,
  // sends fail visibly with this reason and can be retried after setup.
  throw new Error('Not connected — enter the Gmail App Password in Email settings, then retry.');
}

// Test hooks: replace the whole transport, or just fetch for the API
// provider. Pass null to restore. Never used outside tests.
let transportForTests = null;
let fetchForTests = null;
function setTransportForTests(fn) { transportForTests = fn || null; }
function setFetchForTests(fn) { fetchForTests = fn || null; }

// Strip anything credential-shaped from provider error text before it is
// stored in last_error / logs.

// v8.8.1: Node's happy-eyeballs connect surfaces failures as an
// AggregateError whose message is literally "AggregateError" — useless
// to staff. Unwrap sub-errors and map to plain language. Root cause
// seen live: Render FREE web services block outbound SMTP ports
// 25/465/587, so Gmail SMTP connect times out (AggregateError of
// ETIMEDOUTs). Fix for free hosting is the HTTPS email API (port 443).
function unwrapError(error) {
  const subs = error && Array.isArray(error.errors) ? error.errors : [];
  const codes = [];
  const messages = [];
  for (const e of [error, ...subs]) {
    if (!e) continue;
    if (e.code) codes.push(String(e.code));
    if (e.message && e.message !== 'AggregateError') messages.push(String(e.message));
  }
  return { codes: [...new Set(codes)], messages, raw: messages.join('; ') };
}
function friendlyEmailError(error, context) {
  const { codes, raw } = unwrapError(error);
  const text = (raw + ' ' + codes.join(' ')).toLowerCase();
  let msg;
  if (/535|534|auth.*(failed|password)|invalid login|username and password not accepted|badcredentials/.test(text)) {
    msg = 'Gmail rejected the sign-in — check the Gmail App Password in Email settings (16 letters, for the sender Gmail, 2-Step Verification on), then retry.';
  } else if (codes.some(c => ['ETIMEDOUT','ECONNREFUSED','EHOSTUNREACH','ENETUNREACH','ECONNRESET','EPIPE'].includes(c)) || /aggregateerror|connect.*timed out|smtp timeout/.test(text)) {
    msg = 'The server could not reach Gmail SMTP (connection timed out). On free Render hosting, outbound SMTP ports 465/587 are blocked — switch Provider mode to "Email API (HTTPS)" in Email settings, or upgrade hosting. Your App Password may be correct.';
  } else if (codes.includes('ENOTFOUND') || codes.includes('EAI_AGAIN')) {
    msg = 'The server could not look up the email host (DNS failure) — check the SMTP host spelling, then retry.';
  } else if (/certificate|self.signed|tls|ssl/.test(text)) {
    msg = 'Secure connection to the email server failed (TLS/certificate) — check SMTP host/port (587 STARTTLS or 465 SSL), then retry.';
  } else if (/not connected|not configured|app password/.test(text)) {
    msg = raw || 'Not connected — enter the Gmail App Password in Email settings, then retry.';
  } else if (/email api error \(http (401|403)\)/.test(text)) {
    msg = 'The email API rejected the key — check the API key in Email settings, then retry.';
  } else if (/email api error \(http 422\)|domain.*not verified|verify.*domain/.test(text)) {
    msg = 'The email API needs the sender domain verified (or use its test sender) before it will send — check the provider dashboard.';
  } else {
    msg = redactSecrets(raw || String(error || 'Email send failed'));
  }
  const out = new Error(msg);
  out.codes = codes; out.context = context || 'email';
  return out;
}

function redactSecrets(text) {
  let out = String(text || '');
  for (const secret of [process.env.SMTP_PASS, process.env.EMAIL_API_KEY]) {
    if (secret) {
      out = out.split(secret).join('[redacted]');
      out = out.split(Buffer.from(secret).toString('base64')).join('[redacted]');
    }
  }
  return out.slice(0, 500);
}

/* --- SMTP (node net/tls; nodemailer is not a dependency) --- */

// Minimal SMTP client: greeting, EHLO, STARTTLS upgrade when offered on
// a plain connection (port 587), implicit TLS when secure (port 465),
// AUTH LOGIN (PLAIN fallback), MAIL/RCPT/DATA, QUIT. Credentials are
// only ever sent over TLS: if the server offers no STARTTLS on a plain
// connection and auth is configured, sending fails closed.
// opts: { timeoutMs, connectImpl } — connectImpl(cfg) may return a
// socket-like stream for tests; default opens net/tls to cfg.host:port.
async function sendViaSmtp(message, opts) {
  opts = opts || {};
  const cfg = opts.cfg || await smtpConfigEffective();
  if (!cfg.host || !cfg.from) {
    return Promise.reject(new Error('SMTP provider is not configured on the server'));
  }
  const timeoutMs = opts.timeoutMs || 15000;
  const heloName = (() => {
    try { return new URL(process.env.PUBLIC_APP_URL || '').hostname || 'labcore.local'; }
    catch (e) { return 'labcore.local'; }
  })();

  return new Promise((resolve, reject) => {
    let socket = null;
    let buffer = '';
    let waiter = null; // { resolve, reject } for the next complete reply
    let settled = false;
    let upgraded = cfg.secure;

    const timer = setTimeout(() => fail(new Error('SMTP timeout after ' + timeoutMs + 'ms')), timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      if (socket) { try { socket.destroy(); } catch (e) { /* already closed */ } }
    }
    function fail(error) {
      if (settled) return;
      settled = true;
      cleanup();
      const friendly = friendlyEmailError(error, 'smtp'); console.error('[email] SMTP send failed codes=' + (friendly.codes.join(',')||'none')); reject(friendly);
    }
    function done(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    }

    function onData(chunk) {
      buffer += chunk.toString('utf8');
      // A reply is one or more CRLF-terminated lines "<code>-text"
      // ending with "<code> text". Only consume complete lines, so a
      // reply split across TCP chunks is reassembled correctly.
      while (waiter) {
        let consumed = 0;
        let code = null;
        const texts = [];
        let rest = buffer;
        let complete = false;
        while (true) {
          const eol = rest.indexOf('\r\n');
          if (eol < 0) break;
          const m = rest.slice(0, eol).match(/^(\d{3})([ -])(.*)$/);
          if (!m) break;
          consumed += eol + 2;
          rest = rest.slice(eol + 2);
          code = Number(m[1]);
          texts.push(m[3]);
          if (m[2] === ' ') { complete = true; break; }
        }
        if (!complete) break;
        buffer = buffer.slice(consumed);
        const w = waiter;
        waiter = null;
        w.resolve({ code, text: texts.join(' ') });
      }
    }
    function attach(sock) {
      socket = sock;
      socket.on('data', onData);
      socket.on('error', (err) => {
        if (waiter) { const w = waiter; waiter = null; w.reject(err); }
        fail(err);
      });
      socket.on('close', () => {
        if (!settled && waiter) {
          const w = waiter; waiter = null;
          w.reject(new Error('SMTP connection closed unexpectedly'));
        }
      });
    }
    function readReply() {
      return new Promise((res, rej) => { waiter = { resolve: res, reject: rej }; onData(Buffer.alloc(0)); });
    }
    async function command(line, expected, what) {
      socket.write(line + '\r\n');
      const reply = await readReply();
      if (!expected.includes(reply.code)) {
        throw new Error('SMTP ' + what + ' failed (' + reply.code + '): ' + reply.text);
      }
      return reply;
    }
    async function ehlo() {
      const reply = await command('EHLO ' + heloName, [250], 'EHLO');
      return reply.text.toUpperCase();
    }

    (async () => {
      const connect = opts.connectImpl || ((c) => c.secure
        ? tls.connect({ host: c.host, port: c.port, servername: c.host })
        : net.connect({ host: c.host, port: c.port }));
      attach(connect(cfg));
      await new Promise((res, rej) => {
        if (socket.readyState === 'open' || socket.writable) return res();
        socket.once(cfg.secure ? 'secureConnect' : 'connect', res);
        socket.once('error', rej);
      });
      const greeting = await readReply();
      if (greeting.code !== 220) throw new Error('SMTP greeting failed (' + greeting.code + '): ' + greeting.text);

      let extensions = await ehlo();
      if (!cfg.secure && extensions.includes('STARTTLS')) {
        await command('STARTTLS', [220], 'STARTTLS');
        const plain = socket;
        plain.removeAllListeners('data');
        const secureSocket = tls.connect({ socket: plain, servername: cfg.host });
        await new Promise((res, rej) => {
          secureSocket.once('secureConnect', res);
          secureSocket.once('error', rej);
        });
        buffer = '';
        attach(secureSocket);
        upgraded = true;
        extensions = await ehlo();
      }
      if (cfg.user) {
        if (!upgraded) {
          throw new Error('SMTP server did not offer STARTTLS; refusing to send credentials over a plain connection');
        }
        if (extensions.includes('AUTH') && extensions.includes('LOGIN')) {
          await command('AUTH LOGIN', [334], 'AUTH LOGIN');
          await command(Buffer.from(cfg.user).toString('base64'), [334], 'AUTH username');
          await command(Buffer.from(cfg.pass).toString('base64'), [235], 'AUTH password');
        } else if (extensions.includes('AUTH') && extensions.includes('PLAIN')) {
          const token = Buffer.from('\0' + cfg.user + '\0' + cfg.pass).toString('base64');
          await command('AUTH PLAIN ' + token, [235], 'AUTH PLAIN');
        } else {
          throw new Error('SMTP server does not advertise AUTH LOGIN/PLAIN');
        }
      }
      const fromAddress = message.fromAddress || cfg.from.address;
      await command('MAIL FROM:<' + fromAddress + '>', [250], 'MAIL FROM');
      await command('RCPT TO:<' + message.email + '>', [250, 251], 'RCPT TO');
      await command('DATA', [354], 'DATA');
      // Dot-stuff lines starting with '.' and terminate with <CRLF>.<CRLF>.
      const mime = buildMimeMessage(message).replace(/\r\n\./g, '\r\n..');
      socket.write(mime + (mime.endsWith('\r\n') ? '' : '\r\n') + '.\r\n');
      const queued = await readReply();
      if (queued.code !== 250) throw new Error('SMTP message rejected (' + queued.code + '): ' + queued.text);
      try { socket.write('QUIT\r\n'); } catch (e) { /* closing anyway */ }
      const idMatch = queued.text.match(/(?:queued as|id[=:\s]+)\s*([A-Za-z0-9._-]+)/i);
      done({ providerMessageId: idMatch ? idMatch[1] : 'smtp-' + message.id });
    })().catch(fail);
  });
}

/* --- Resend-style HTTP API --- */

// fetchImpl is injectable for tests. The API key is read from the
// environment at call time and never logged or stored.
async function sendViaApi(message, fetchImpl) {
  const apiKey = await secretStore.getSecret('emailApiKey', 'EMAIL_API_KEY');
  const settings = await getSettings();
  const from = parseFromAddress(process.env.EMAIL_FROM) ||
    (settings.fromAddress ? { address: settings.fromAddress, name: settings.fromName || '' } : null);
  if (!apiKey || !from) throw new Error('Email API provider is not configured on the server');
  const payload = {
    from: formatAddress(message.fromAddress || from.address, message.fromName || from.name),
    to: [message.email],
    subject: message.subject,
    text: message.body
  };
  if (message.replyTo && validateEmail(message.replyTo)) payload.reply_to = validateEmail(message.replyTo);
  if (message.attachment && message.attachment.content) {
    payload.attachments = [{
      filename: String(message.attachment.filename || 'attachment.pdf').replace(/[\r\n"\\]/g, '_').slice(0, 120),
      content: Buffer.isBuffer(message.attachment.content)
        ? message.attachment.content.toString('base64')
        : String(message.attachment.content)
    }];
  }
  const doFetch = fetchImpl || fetchForTests || fetch;
  const response = await doFetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey,
      'Idempotency-Key': String(message.id || uuid())
    },
    body: JSON.stringify(payload)
  });
  let data = null;
  try { data = await response.json(); } catch (e) { data = null; }
  if (!response.ok) {
    const detail = data && (data.message || data.name);
    throw friendlyEmailError(new Error('Email API error (HTTP ' + response.status + ')' + (detail ? ': ' + detail : '')), 'api');
  }
  if (!data || !data.id) throw new Error('Email API returned no message id');
  return { providerMessageId: data.id };
}

function backoffMs(attempt) {
  const base = Number(process.env.EMAIL_RETRY_BASE_MS) || 30000;
  return Math.min(base * Math.pow(2, Math.max(0, attempt - 1)), 60 * 60 * 1000);
}

/* ---------------- outbox drain ---------------- */

let processing = false;

// Drain due queued messages. opts: { limit, now (Date),
//   sendImpl(message, provider), fetchImpl } — sendImpl/fetchImpl and
// setTransportForTests() are the test injection points.
async function processOutbox(opts) {
  opts = opts || {};
  if (processing) return { processed: 0, skipped: 'already_running' };
  processing = true;
  const summary = { processed: 0, sent: 0, simulated: 0, failed: 0, retrying: 0, cancelled: 0 };
  try {
    const now = opts.now || new Date();
    const nowIso = now.toISOString();
    const { provider, settings } = await resolveProvider();
    const rows = await db.prepare(
      "SELECT * FROM email_outbox WHERE status = 'queued' " +
      'AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at ASC LIMIT ?'
    ).all(nowIso, Math.min(100, opts.limit || 20));
    for (const row of rows) {
      // v8.8.2: queue paused while in progress (test sends exempt).
      if (settings.live !== true && row.template !== 'test_message') { summary.paused = (summary.paused || 0) + 1; continue; }
      // Re-check consent at send time: an opt-out after enqueue must win.
      const def = TEMPLATES[row.template];
      if (row.patient_id && def && def.audience === 'patient') {
        const optin = await getOptin(row.patient_id);
        if (!optin || !optin.opted_in) {
          await db.prepare(
            "UPDATE email_outbox SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'"
          ).run(nowIso, row.id);
          summary.cancelled += 1;
          continue;
        }
      }
      const claim = await db.prepare(
        "UPDATE email_outbox SET status = 'sending', attempts = attempts + 1, provider = ?, updated_at = ? " +
        "WHERE id = ? AND status = 'queued'"
      ).run(provider, nowIso, row.id);
      if (!claim.changes) continue;
      const attempt = Number(row.attempts) + 1;
      summary.processed += 1;
      try {
        const message = await envelopeFor(Object.assign({}, row, { attempts: attempt }));
        const send = opts.sendImpl || transportForTests ||
          (provider === 'smtp' ? (m) => sendViaSmtp(m)
            : provider === 'api' ? (m) => sendViaApi(m, opts.fetchImpl)
            : sendSimulated);
        const result = await send(message, provider);
        const status = 'sent';
        await db.prepare(
          'UPDATE email_outbox SET status = ?, provider_message_id = ?, sent_at = ?, ' +
          'last_error = NULL, updated_at = ? WHERE id = ?'
        ).run(status, result.providerMessageId || null, nowIso, nowIso, row.id);
        summary.sent += 1;
      } catch (error) {
        const friendly = friendlyEmailError(error, provider); const message = friendly.message; console.error('[email] send failed provider=' + provider + ' codes=' + (friendly.codes.join(',')||'none'));
        if (attempt >= settings.maxAttempts) {
          await db.prepare(
            "UPDATE email_outbox SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?"
          ).run(message, nowIso, row.id);
          summary.failed += 1;
        } else {
          const nextAt = new Date(now.getTime() + backoffMs(attempt)).toISOString();
          await db.prepare(
            "UPDATE email_outbox SET status = 'queued', next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?"
          ).run(nextAt, message, nowIso, row.id);
          summary.retrying += 1;
        }
      }
    }
  } finally {
    processing = false;
  }
  return summary;
}

/* ---------------- event scan ---------------- */

function publicBaseUrl() {
  return (process.env.PUBLIC_APP_URL || ('http://localhost:' + (process.env.PORT || 4000)))
    .replace(/\/+$/, '');
}

// Poll receipts / specimens / deliveries for new rows. The first ever
// scan only sets the watermark to "now" so switching the feature on
// never emails patients about historical events. opts.since (ISO
// string) forces a scan from that point (manual backfill / tests);
// dedupe keys still prevent duplicates. A 10-minute overlap behind the
// watermark catches rows inserted slightly out of timestamp order.
async function scanEvents(opts) {
  opts = opts || {};
  const settings = await getSettings();
  if (!settings.enabled && !opts.force) return { scanned: false, reason: 'disabled' };
  const state = (await readSetting('email_scan_state')) || {};
  const nowIso = new Date().toISOString();
  if (settings.live !== true && !opts.since) {
    // Paused while in progress; watermark advances so going live never
    // emails patients about the in-progress period.
    await writeSetting('email_scan_state', Object.assign({}, state, { watermark: nowIso, lastScanAt: nowIso }));
    return { scanned: false, reason: 'in_progress', watermark: nowIso, enqueued: 0 };
  }
  if (!state.watermark && !opts.since) {
    await writeSetting('email_scan_state', { watermark: nowIso, initializedAt: nowIso });
    return { scanned: false, reason: 'initialized', watermark: nowIso, enqueued: 0 };
  }
  const watermark = opts.since || state.watermark;
  const from = new Date(Date.parse(watermark) - 10 * 60 * 1000).toISOString();
  const facility = await facilityName();
  let enqueued = 0;
  let skipped = 0;
  let maxSeen = watermark;

  async function consider(result, at) {
    if (at && at > maxSeen) maxSeen = at;
    if (result.queued) enqueued += 1; else skipped += 1;
  }

  const receipts = await db.prepare(
    'SELECT * FROM receipts WHERE printed_at > ? AND patient_id IS NOT NULL ORDER BY printed_at ASC LIMIT 200'
  ).all(from);
  for (const r of receipts) {
    await consider(await enqueueTemplate({
      template: 'payment_receipt',
      patientId: r.patient_id,
      visitId: r.visit_id,
      vars: {
        facilityName: facility,
        amount: money(r.amount_paid),
        balance: money(r.balance_remaining),
        receiptNumber: r.receipt_number,
        paymentMethod: r.payment_method || ''
      },
      dedupeKey: 'email:receipt:' + r.receipt_number,
      source: 'event-scan'
    }), r.printed_at);
  }

  const specimens = await db.prepare(
    'SELECT * FROM specimens WHERE received_at > ? AND patient_id IS NOT NULL ORDER BY received_at ASC LIMIT 200'
  ).all(from);
  for (const s of specimens) {
    await consider(await enqueueTemplate({
      template: 'sample_received',
      patientId: s.patient_id,
      visitId: s.visit_id,
      vars: { facilityName: facility },
      dedupeKey: 'email:specimen:' + s.specimen_id,
      source: 'event-scan'
    }), s.received_at);
  }

  const deliveries = await db.prepare(
    'SELECT * FROM deliveries WHERE created_at > ? AND patient_id IS NOT NULL ' +
    'AND (revoked IS NULL OR revoked = 0) ORDER BY created_at ASC LIMIT 200'
  ).all(from);
  for (const d of deliveries) {
    if (d.expires_at && Date.parse(d.expires_at) <= Date.now()) { skipped += 1; continue; }
    const expires = d.expires_at
      ? new Date(d.expires_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
      : 'soon';
    await consider(await enqueueTemplate({
      template: (function(){ try { return JSON.parse(d.meta_json || '{}').reportType === 'imaging' ? 'imaging_ready' : 'results_ready'; } catch (e) { return 'results_ready'; } })(),
      patientId: d.patient_id,
      visitId: d.visit_id,
      deliveryId: d.id,
      vars: {
        facilityName: facility,
        link: publicBaseUrl() + '/report-viewer.html?t=' + encodeURIComponent(d.id),
        expiresAt: expires
      },
      dedupeKey: 'email:delivery:' + d.id,
      source: 'event-scan'
    }), d.created_at);
  }

  if (!opts.since) {
    await writeSetting('email_scan_state', Object.assign({}, state, { watermark: maxSeen, lastScanAt: nowIso }));
  }
  return { scanned: true, enqueued, skipped, watermark: maxSeen };
}

/* ---------------- queue admin ---------------- */

function publicMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    patientId: row.patient_id,
    patientName: row.patient_name || null,
    visitId: row.visit_id,
    template: row.template,
    email: row.email,
    subject: row.subject,
    body: row.body,
    status: row.status,
    provider: row.provider,
    providerMessageId: row.provider_message_id,
    attempts: Number(row.attempts) || 0,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    attachmentName: row.attachment_name || null,
    attachmentStatus: row.attachment_status || 'none',
    createdAt: row.created_at,
    sentAt: row.sent_at,
    updatedAt: row.updated_at
  };
}

async function listOutbox({ status, template, search, limit } = {}) {
  const where = [];
  const params = [];
  if (status) { where.push('o.status = ?'); params.push(status); }
  if (template) { where.push('o.template = ?'); params.push(template); }
  if (search) {
    where.push('(LOWER(o.email) LIKE LOWER(?) OR LOWER(COALESCE(p.full_name, \'\')) LIKE LOWER(?) ' +
      'OR LOWER(COALESCE(o.patient_id, \'\')) LIKE LOWER(?) OR LOWER(o.subject) LIKE LOWER(?))');
    const like = '%' + search + '%';
    params.push(like, like, like, like);
  }
  const rows = await db.prepare(
    'SELECT o.*, p.full_name AS patient_name FROM email_outbox o ' +
    'LEFT JOIN patients p ON p.id = o.patient_id ' +
    (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') +
    'ORDER BY o.created_at DESC LIMIT ?'
  ).all(...params, Math.min(200, Math.max(1, Number(limit) || 50)));
  return rows.map(publicMessage);
}

async function getMessage(id) {
  const row = await db.prepare(
    'SELECT o.*, p.full_name AS patient_name FROM email_outbox o ' +
    'LEFT JOIN patients p ON p.id = o.patient_id WHERE o.id = ?'
  ).get(id);
  return publicMessage(row);
}

async function retryMessage(id) {
  const now = new Date().toISOString();
  const result = await db.prepare(
    "UPDATE email_outbox SET status = 'queued', attempts = 0, next_attempt_at = ?, " +
    "last_error = NULL, updated_at = ? WHERE id = ? AND status IN ('failed','cancelled')"
  ).run(now, now, id);
  return !!result.changes;
}

async function cancelMessage(id) {
  const now = new Date().toISOString();
  const result = await db.prepare(
    "UPDATE email_outbox SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'"
  ).run(now, id);
  return !!result.changes;
}

async function stats() {
  const byStatus = {};
  const rows = await db.prepare(
    'SELECT status, COUNT(*) AS count FROM email_outbox GROUP BY status'
  ).all();
  for (const row of rows) byStatus[row.status] = Number(row.count) || 0;
  const optinRow = await db.prepare(
    'SELECT COUNT(*) AS total, SUM(CASE WHEN opted_in = 1 THEN 1 ELSE 0 END) AS opted_in FROM email_optins'
  ).get();
  const patientRow = await db.prepare('SELECT COUNT(*) AS total FROM patients').get();
  return {
    byStatus,
    queued: byStatus.queued || 0,
    failed: byStatus.failed || 0,
    optIns: {
      optedIn: Number(optinRow && optinRow.opted_in) || 0,
      recorded: Number(optinRow && optinRow.total) || 0,
      patients: Number(patientRow && patientRow.total) || 0
    }
  };
}

/* ---------------- worker ---------------- */

let workerTimer = null;

async function tick() {
  try {
    await scanEvents();
    await processOutbox();
  } catch (error) {
    console.error('[email] worker tick failed:', redactSecrets(error.message));
  }
}

function startWorker() {
  if (workerTimer) return workerTimer;
  if (process.env.EMAIL_WORKER_DISABLED === 'true') return null;
  const intervalMs = Math.max(5000, Number(process.env.EMAIL_SCAN_INTERVAL_MS) || 30000);
  workerTimer = setInterval(tick, intervalMs);
  if (workerTimer.unref) workerTimer.unref();
  // First tick shortly after boot so the watermark initialises (without
  // emailing anyone about history) even if nobody opens the page.
  const first = setTimeout(tick, 3000);
  if (first.unref) first.unref();
  return workerTimer;
}

function stopWorker() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}

module.exports = {
  TEMPLATES,
  DEFAULT_SETTINGS,
  validateEmail,
  isValidEmail,
  parseFromAddress,
  sanitizeVars,
  renderTemplate,
  getSettings,
  getTemplateOverrides,
  saveSettings,
  publicConfig,
  resolveProvider,
  smtpConfigured,
  apiConfigured,
  smtpMissing,
  apiMissing,
  getOptin,
  setOptin,
  enqueueTemplate,
  processOutbox,
  scanEvents,
  backoffMs,
  buildMimeMessage,
  formatAddress,
  encodeHeader,
  sendSimulated,
  sendViaSmtp,
  sendViaApi,
  friendlyEmailError,
  unwrapError,
  setTransportForTests,
  setFetchForTests,
  listOutbox,
  getMessage,
  publicMessage,
  retryMessage,
  cancelMessage,
  stats,
  startWorker,
  stopWorker
};
