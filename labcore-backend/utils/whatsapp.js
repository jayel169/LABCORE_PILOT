// labcore-backend/utils/whatsapp.js
// WhatsApp notifications (v7 bundle 2).
//
// Design: no other route is edited to trigger messages. A background
// worker (startWorker, started by server.js) periodically
//   1. event-scans receipts / specimens / deliveries for new rows since a
//      stored watermark and enqueues messages for OPTED-IN patients only
//      (dedupe_key makes rescans harmless), then
//   2. drains whatsapp_outbox through the configured provider with
//      exponential-backoff retries.
//
// Providers: "simulated" is the default and sends nothing anywhere — the
// message is marked simulated/sent so staff can see exactly what would go
// out. The Meta WhatsApp Cloud API adapter is used only when
// WHATSAPP_TOKEN + WHATSAPP_PHONE_NUMBER_ID are set in the environment
// (and the admin provider mode is not forced to simulated). Secrets are
// env-only: never stored in the DB, never returned by the API, never logged.
//
// Privacy rules enforced here, not just by convention:
//   - patient templates require a recorded opt-in (whatsapp_optins);
//   - template variables are whitelisted per template, and any variable
//     whose name looks like a result value / PIN / diagnosis is dropped,
//     so results_ready can never carry result values even if an admin
//     edits the template text to ask for {{resultValue}};
//   - the delivery PIN itself is never sent (it is bcrypt-hashed in the
//     deliveries table and shown once at creation); results_ready carries
//     the secure link plus instructions to use the PIN given separately,
//     matching the existing delivery mechanism;
//   - opting out cancels that patient's queued messages.
//
// Hook for other workstreams (critical alerts, specimen rejection):
//   const wa = require('../utils/whatsapp');
//   await wa.enqueueTemplate({
//     template: 'critical_alert_staff',          // or 'specimen_rejection'
//     phone: staffPhone,                          // staff: explicit number
//     patientId, visitId,                         // rejection: patient, opt-in enforced
//     vars: { patientId, visitId, testName },     // NEVER a result value
//     dedupeKey: 'critical:' + alertId + ':' + phone,
//     source: 'critical-alerts'
//   });
// Returns { queued:true, id } or { queued:false, reason, id? } and never
// throws for ordinary refusals (not opted in, bad phone, duplicate), so
// clinical flows can fire-and-forget with .catch(() => {}).
'use strict';

const crypto = require('crypto');
const { v4: uuid } = require('uuid');
const db = require('../db');
const secretStore = require('./secret-store');

/* ---------------- phone numbers (Ghana) ---------------- */

// Normalise to international digits without '+': 233 + 9-digit subscriber.
// Accepts +233…, 00233…, 233…, 0xx… (10 digits) and bare 9-digit numbers.
// Ghana mobile subscriber numbers start 2 or 5 (020/023/024…/050/053…);
// landlines (030…) and anything else are rejected — WhatsApp needs a mobile.
function normalizeGhanaPhone(input) {
  if (input == null) return null;
  let digits = String(input).replace(/[\s\-().]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (!/^\d+$/.test(digits)) return null;
  if (digits.startsWith('00233')) digits = digits.slice(2);
  let subscriber = null;
  if (/^233\d{9}$/.test(digits)) subscriber = digits.slice(3);
  else if (/^0\d{9}$/.test(digits)) subscriber = digits.slice(1);
  else if (/^\d{9}$/.test(digits)) subscriber = digits;
  else return null;
  if (!/^[25]\d{8}$/.test(subscriber)) return null;
  return '233' + subscriber;
}

function formatPhoneDisplay(normalized) {
  if (!normalized) return '';
  const s = String(normalized);
  return s.startsWith('233') && s.length === 12
    ? '+233 ' + s.slice(3, 5) + ' ' + s.slice(5, 8) + ' ' + s.slice(8)
    : '+' + s;
}

/* ---------------- template registry ---------------- */

const TEMPLATES = {
  payment_receipt: {
    label: 'Payment receipt',
    audience: 'patient',
    description: 'Sent when a payment receipt is created.',
    variables: ['patientFirstName', 'facilityName', 'amount', 'balance', 'receiptNumber', 'paymentMethod'],
    defaultText: 'Hello {{patientFirstName}}, {{facilityName}} has received your payment of {{amount}}' +
      '{{paymentMethodSuffix}}. Receipt {{receiptNumber}}. Balance remaining: {{balance}}. Thank you.'
  },
  sample_received: {
    label: 'Sample received',
    audience: 'patient',
    description: 'Sent when a specimen is registered as received.',
    variables: ['patientFirstName', 'facilityName'],
    defaultText: 'Hello {{patientFirstName}}, {{facilityName}} has received your sample and testing has started. ' +
      'We will message you when your results are ready. Please contact the facility directly with any questions.'
  },
  results_ready: {
    label: 'Results ready (secure link)',
    audience: 'patient',
    description: 'Sent when a secure report-delivery link is created. Contains the link and PIN instructions only — never result values, never the PIN itself.',
    variables: ['patientFirstName', 'facilityName', 'link', 'expiresAt'],
    defaultText: 'Hello {{patientFirstName}}, your results from {{facilityName}} are ready. ' +
      'View them securely here: {{link}} ' +
      'You will be asked for the 8-digit PIN given to you separately by the facility. ' +
      'The link expires {{expiresAt}} and can be opened once. Your results are not included in this message.'
  },
  imaging_ready: {
    label: 'X-ray / scan report ready (secure link)',
    audience: 'patient',
    description: 'Sent when a signed X-ray or ultrasound report delivery link is created. Link + PIN instructions only — never findings, never the PIN.',
    variables: ['patientFirstName', 'facilityName', 'link', 'expiresAt'],
    defaultText: 'Hello {{patientFirstName}}, your X-ray/scan report from {{facilityName}} is ready. ' +
      'View it securely here: {{link}} ' +
      'You will be asked for the 8-digit PIN given to you separately by the facility. ' +
      'The link expires {{expiresAt}} and can be opened once. Your report is not included in this message.'
  },
  critical_alert_staff: {
    label: 'Critical alert (staff)',
    audience: 'staff',
    description: 'For the critical-alerts hook. Identifies the patient/visit/test so staff can act; the result value is never included.',
    variables: ['facilityName', 'patientId', 'visitId', 'testName'],
    defaultText: 'URGENT — {{facilityName}}: a critical result needs review. Patient {{patientId}}, visit {{visitId}}, ' +
      'test {{testName}}. Please open LabCore Critical Values and follow the critical-result procedure. ' +
      'The result value is not included in this message.'
  },
  specimen_rejection: {
    label: 'Specimen rejected — recollection needed',
    audience: 'patient',
    description: 'For the specimen-rejection hook. Asks the patient to return for a new sample.',
    variables: ['patientFirstName', 'facilityName', 'reason'],
    defaultText: 'Hello {{patientFirstName}}, {{facilityName}} could not use your sample ({{reason}}) and needs a new sample. ' +
      'Please return to the facility as soon as you can. We are sorry for the inconvenience.'
  },
  specimen_rejection_staff: {
    label: 'Specimen rejected (staff/doctor)',
    audience: 'staff',
    description: 'Notifies the requesting doctor/staff that a specimen was rejected and recollection is needed.',
    variables: ['facilityName', 'patientId', 'visitId', 'specimenId', 'reason', 'recollectionSpecimenId'],
    defaultText: '{{facilityName}}: specimen {{specimenId}} for patient {{patientId}} (visit {{visitId}}) ' +
      'was rejected: {{reason}}. Please arrange recollection' +
      '{{recollectionSuffix}}. Details are in LabCore Specimen Tracking.'
  },
  security_alert: {
    label: 'Security alert (admin)',
    audience: 'staff',
    description: 'Admin security alerts (lockout, password/privilege change, large export, backup failure). Only sent when WhatsApp is marked live. No patient details or secrets.',
    variables: ['facilityName', 'alertTitle', 'alertBody'],
    defaultText: '{{facilityName}} security alert: {{alertTitle}}. {{alertBody}} ' +
      'Open the Security dashboard in LabCore to review.'
  },
  test_message: {
    label: 'Test message',
    audience: 'any',
    description: 'Admin test send to verify the provider setup.',
    variables: ['facilityName'],
    defaultText: 'Hello, this is a test WhatsApp message from {{facilityName}}. No action is needed.'
  }
};

// paymentMethodSuffix is derived, not a caller variable.
const DERIVED_VARS = { payment_receipt: ['paymentMethodSuffix'], specimen_rejection_staff: ['recollectionSuffix'] };
const FORBIDDEN_VAR = /(result|value|pin|diagnos|password|token|secret|hiv)/i;

function sanitizeVars(templateKey, vars) {
  const def = TEMPLATES[templateKey];
  const out = {};
  if (!def || !vars) return out;
  for (const name of def.variables) {
    if (FORBIDDEN_VAR.test(name)) continue;
    const v = vars[name];
    if (v == null || v === '') continue;
    out[name] = String(v).slice(0, 400);
  }
  return out;
}

function renderTemplate(templateKey, vars, overrides) {
  const def = TEMPLATES[templateKey];
  if (!def) return '';
  const clean = sanitizeVars(templateKey, vars);
  if (templateKey === 'payment_receipt') {
    clean.paymentMethodSuffix = clean.paymentMethod ? ' (' + clean.paymentMethod + ')' : '';
  }
  if (templateKey === 'specimen_rejection_staff') {
    clean.recollectionSuffix = clean.recollectionSpecimenId ? ' (' + clean.recollectionSpecimenId + ')' : '';
  }
  const text = (overrides && typeof overrides[templateKey] === 'string' && overrides[templateKey].trim())
    ? overrides[templateKey] : def.defaultText;
  // Only whitelisted variables are substituted; anything else an admin
  // typed ({{resultValue}}, {{pin}}, …) renders as empty text.
  return text.replace(/\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g, (match, name) => {
    if (FORBIDDEN_VAR.test(name)) return '';
    const allowed = def.variables.concat(DERIVED_VARS[templateKey] || []);
    if (!allowed.includes(name)) return '';
    return clean[name] != null ? clean[name] : '';
  }).replace(/[ \t]{2,}/g, ' ').trim();
}

/* ---------------- settings ---------------- */

const DEFAULT_SETTINGS = {
  enabled: true,
  live: false, // v8.8.2: in-progress mask until admin marks WhatsApp live
  providerMode: 'meta', // meta only — v8.8: no simulated mode
  senderDisplay: '+233 57 701 6784', // Jacob's WhatsApp sender (editable)
  senderNumber: '+233577016784',
  maxAttempts: 5
};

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
  const stored = (await readSetting('whatsapp')) || {};
  const settings = Object.assign({}, DEFAULT_SETTINGS, stored);
  settings.enabled = settings.enabled !== false;
  settings.live = settings.live === true;
  settings.maxAttempts = Math.min(10, Math.max(1, Number(settings.maxAttempts) || DEFAULT_SETTINGS.maxAttempts));
  return settings;
}

async function getTemplateOverrides() {
  const stored = (await readSetting('whatsapp_templates')) || {};
  const out = {};
  for (const key of Object.keys(TEMPLATES)) {
    if (typeof stored[key] === 'string' && stored[key].trim()) out[key] = stored[key].slice(0, 1000);
  }
  return out;
}

async function saveSettings(partial, templateOverrides) {
  const current = await getSettings();
  const next = Object.assign({}, current);
  if (partial) {
    if (partial.enabled != null) next.enabled = !!partial.enabled;
    if (partial.live != null) next.live = !!partial.live;
    if (partial.providerMode === 'meta') next.providerMode = 'meta';
    if (partial.senderDisplay != null) next.senderDisplay = String(partial.senderDisplay).slice(0, 40);
    if (partial.senderNumber != null) {
      const norm = normalizeGhanaPhone(partial.senderNumber);
      if (norm) { next.senderNumber = '+' + norm; next.senderDisplay = formatPhoneDisplay(norm); }
    }
    if (partial.maxAttempts != null) {
      next.maxAttempts = Math.min(10, Math.max(1, Number(partial.maxAttempts) || DEFAULT_SETTINGS.maxAttempts));
    }
  }
  await writeSetting('whatsapp', next);
  if (templateOverrides) {
    const clean = {};
    for (const key of Object.keys(TEMPLATES)) {
      const v = templateOverrides[key];
      // Empty / default text clears the override.
      if (typeof v === 'string' && v.trim() && v.trim() !== TEMPLATES[key].defaultText) {
        clean[key] = v.trim().slice(0, 1000);
      }
    }
    await writeSetting('whatsapp_templates', clean);
  }
  return { settings: next, templates: await getTemplateOverrides() };
}

async function facilityName() {
  const facility = (await readSetting('facility')) || {};
  return facility.facilityName || facility.facilityShort || 'your diagnostic centre';
}

async function metaConfigured() { const c = await metaCredentials(); return !!(c.token && c.phoneNumberId); }
async function metaCredentials() {
  return {
    token: await secretStore.getSecret('whatsappToken', 'WHATSAPP_TOKEN'),
    phoneNumberId: await secretStore.getSecret('whatsappPhoneNumberId', 'WHATSAPP_PHONE_NUMBER_ID')
  };
}
async function resolveProvider() {
  const settings = await getSettings();
  const creds = await metaCredentials();
  const configured = !!(creds.token && creds.phoneNumberId);
  return { provider: configured ? 'meta' : 'not_connected', configured, settings };
}

// Safe-to-show configuration. Contains no secrets, ever.
async function publicConfig(forAdmin) {
  const { provider, configured, settings } = await resolveProvider();
  const out = {
    enabled: settings.enabled,
    live: settings.live === true,
    inProgress: settings.live !== true,
    provider,
    simulated: false,
    connected: configured,
    metaConfigured: configured
  };
  if (forAdmin) {
    out.providerMode = settings.providerMode;
    out.senderDisplay = settings.senderDisplay || '+233 57 701 6784';
    out.senderNumber = settings.senderNumber || '+233577016784';
    const sec = await secretStore.secretStatus({ whatsappToken: 'WHATSAPP_TOKEN', whatsappPhoneNumberId: 'WHATSAPP_PHONE_NUMBER_ID', whatsappAppSecret: 'WHATSAPP_APP_SECRET', whatsappVerifyToken: 'WHATSAPP_WEBHOOK_VERIFY_TOKEN' });
    out.tokenConfigured = sec.whatsappToken; out.tokenSource = sec.whatsappTokenSource;
    out.phoneNumberIdConfigured = sec.whatsappPhoneNumberId; out.phoneNumberIdSource = sec.whatsappPhoneNumberIdSource;
    out.maxAttempts = settings.maxAttempts;
    out.apiVersion = process.env.WHATSAPP_API_VERSION || 'v21.0';
    out.webhookVerifyConfigured = sec.whatsappVerifyToken;
    out.webhookSignatureConfigured = sec.whatsappAppSecret;
    out.templateMessages = process.env.WHATSAPP_USE_TEMPLATE_MESSAGES === 'true';
    if (!configured) {
      out.warning = 'Not connected — enter the WhatsApp Cloud API token and phone-number-id in WhatsApp settings. Messages will fail visibly, never simulate.';
    }
  }
  return out;
}

/* ---------------- opt-ins ---------------- */

async function getOptin(patientId) {
  return db.prepare('SELECT * FROM whatsapp_optins WHERE patient_id = ?').get(patientId);
}

async function getPatient(patientId) {
  return db.prepare('SELECT id, full_name, mobile FROM patients WHERE id = ?').get(patientId);
}

function firstName(fullName) {
  return String(fullName || '').trim().split(/\s+/)[0] || 'there';
}

// Record opt-in/opt-out. Opting out cancels queued patient messages.
// Returns { ok, optin, cancelled } or { ok:false, error }.
async function setOptin({ patientId, phone, optedIn, source, updatedBy }) {
  const patient = await getPatient(patientId);
  if (!patient) return { ok: false, error: 'patient_not_found' };
  const existing = await getOptin(patientId);
  let normalized = null;
  if (phone != null && String(phone).trim() !== '') {
    normalized = normalizeGhanaPhone(phone);
    if (!normalized) return { ok: false, error: 'invalid_phone', message: 'Enter a valid Ghana mobile number, e.g. 024 412 3456.' };
  } else if (existing && existing.phone) {
    normalized = existing.phone;
  } else if (patient.mobile) {
    normalized = normalizeGhanaPhone(patient.mobile);
  }
  if (optedIn && !normalized) {
    return { ok: false, error: 'invalid_phone', message: 'A valid Ghana mobile number is needed before opting this patient in.' };
  }
  const now = new Date().toISOString();
  await db.prepare(
    'INSERT INTO whatsapp_optins (patient_id, phone, opted_in, source, updated_by, updated_at) VALUES (?,?,?,?,?,?) ' +
    'ON CONFLICT(patient_id) DO UPDATE SET phone = excluded.phone, opted_in = excluded.opted_in, ' +
    'source = excluded.source, updated_by = excluded.updated_by, updated_at = excluded.updated_at'
  ).run(patientId, normalized, optedIn ? 1 : 0, source || 'staff', updatedBy || '', now);
  let cancelled = 0;
  if (!optedIn) {
    const r = await db.prepare(
      "UPDATE whatsapp_outbox SET status = 'cancelled', updated_at = ? " +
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

// See the header comment for the contract. opts:
// { template, patientId, visitId, phone, vars, dedupeKey, source,
//   requireOptIn (default: patient templates yes, staff/test no) }
async function enqueueTemplate(opts) {
  opts = opts || {};
  const def = TEMPLATES[opts.template];
  if (!def) return { queued: false, reason: 'unknown_template' };
  const settings = await getSettings();
  if (!settings.enabled && opts.template !== 'test_message') {
    return { queued: false, reason: 'disabled' };
  }
  if (settings.live !== true && opts.template !== 'test_message') {
    return { queued: false, reason: 'in_progress' };
  }

  const requireOptIn = opts.requireOptIn != null
    ? !!opts.requireOptIn
    : def.audience === 'patient';
  // Patient templates: the opted-in number on file always wins; a
  // caller-supplied phone override is ignored (exfiltration guard).
  const phoneOverride = def.audience === 'patient' ? null : opts.phone;
  let phone = phoneOverride ? normalizeGhanaPhone(phoneOverride) : null;
  if (phoneOverride && !phone) return { queued: false, reason: 'invalid_phone' };

  let patient = null;
  if (opts.patientId) patient = await getPatient(opts.patientId);
  if (requireOptIn) {
    if (!opts.patientId) return { queued: false, reason: 'patient_required' };
    const optin = await getOptin(opts.patientId);
    if (!optin || !optin.opted_in) return { queued: false, reason: 'not_opted_in' };
    if (!phone) phone = normalizeGhanaPhone(optin.phone) ||
      (patient ? normalizeGhanaPhone(patient.mobile) : null);
  } else if (!phone && opts.patientId) {
    const optin = await getOptin(opts.patientId);
    phone = (optin && normalizeGhanaPhone(optin.phone)) ||
      (patient ? normalizeGhanaPhone(patient.mobile) : null);
  }
  if (!phone) return { queued: false, reason: 'invalid_phone' };

  const vars = sanitizeVars(opts.template, opts.vars || {});
  if (!vars.facilityName && def.variables.includes('facilityName')) vars.facilityName = await facilityName();
  if (!vars.patientFirstName && def.variables.includes('patientFirstName') && patient) {
    vars.patientFirstName = firstName(patient.full_name);
  }
  const body = renderTemplate(opts.template, vars, await getTemplateOverrides());
  const { provider } = await resolveProvider();
  const now = new Date().toISOString();
  const id = 'WA-' + uuid();
  const dedupeKey = opts.dedupeKey ? String(opts.dedupeKey).slice(0, 200) : null;
  const result = await db.prepare(
    'INSERT INTO whatsapp_outbox (id, patient_id, visit_id, template, phone, body, status, provider, ' +
    'attempts, next_attempt_at, dedupe_key, data_json, created_at, updated_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING'
  ).run(
    id, opts.patientId || null, opts.visitId || null, opts.template, phone, body,
    'queued', provider, now, dedupeKey,
    JSON.stringify({ vars, source: opts.source || 'manual' }), now, now
  );
  if (!result.changes) {
    const existing = dedupeKey
      ? await db.prepare('SELECT id, status FROM whatsapp_outbox WHERE dedupe_key = ?').get(dedupeKey)
      : null;
    return { queued: false, reason: 'duplicate', id: existing ? existing.id : null, status: existing ? existing.status : null };
  }
  return { queued: true, id, status: 'queued', phone, body };
}

/* ---------------- providers ---------------- */

async function sendSimulated() {
  throw new Error('Not connected — enter the WhatsApp Cloud API token and phone-number-id in WhatsApp settings, then retry.');
}

// Meta WhatsApp Cloud API adapter. fetchImpl is injectable for tests.
// The token is read from the environment at call time and never logged.
async function sendViaMeta(message, fetchImpl) {
  const creds = await metaCredentials();
  const token = creds.token;
  const phoneNumberId = creds.phoneNumberId;
  if (!token || !phoneNumberId) throw new Error('WhatsApp Meta provider is not configured on the server');
  const version = /^v\d+\.\d+$/.test(process.env.WHATSAPP_API_VERSION || '')
    ? process.env.WHATSAPP_API_VERSION : 'v21.0';
  const url = 'https://graph.facebook.com/' + version + '/' +
    encodeURIComponent(phoneNumberId) + '/messages';
  let payload;
  if (process.env.WHATSAPP_USE_TEMPLATE_MESSAGES === 'true') {
    // Business-initiated messages outside the 24-hour customer-service
    // window must use a Meta-approved template whose name matches the
    // LabCore template key and whose {{1}}..{{n}} placeholders follow the
    // registry variable order. See WHATSAPP-SETUP.md.
    let vars = {};
    try { vars = (JSON.parse(message.data_json || '{}').vars) || {}; } catch (e) { vars = {}; }
    const def = TEMPLATES[message.template];
    const parameters = (def ? def.variables : [])
      .map(name => ({ type: 'text', text: String(vars[name] == null ? '' : vars[name]) }));
    payload = {
      messaging_product: 'whatsapp',
      to: message.phone,
      type: 'template',
      template: {
        name: message.template,
        language: { code: process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en' },
        components: parameters.length ? [{ type: 'body', parameters }] : []
      }
    };
  } else {
    payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: message.phone,
      type: 'text',
      text: { preview_url: true, body: message.body }
    };
  }
  const doFetch = fetchImpl || fetch;
  const response = await doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(payload)
  });
  let data = null;
  try { data = await response.json(); } catch (e) { data = null; }
  if (!response.ok) {
    const detail = data && data.error && (data.error.message || data.error.code);
    throw new Error('Meta WhatsApp API error (HTTP ' + response.status + ')' + (detail ? ': ' + detail : ''));
  }
  const providerMessageId = data && data.messages && data.messages[0] && data.messages[0].id;
  if (!providerMessageId) throw new Error('Meta WhatsApp API returned no message id');
  return { providerMessageId };
}

function backoffMs(attempt) {
  const base = Number(process.env.WHATSAPP_RETRY_BASE_MS) || 30000;
  return Math.min(base * Math.pow(2, Math.max(0, attempt - 1)), 60 * 60 * 1000);
}

let processing = false;

// Drain due queued messages. opts: { limit, now (Date), sendImpl(message, provider) }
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
      "SELECT * FROM whatsapp_outbox WHERE status = 'queued' " +
      'AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at ASC LIMIT ?'
    ).all(nowIso, Math.min(100, opts.limit || 20));
    for (const row of rows) {
      if (settings.live !== true && row.template !== 'test_message') { summary.paused = (summary.paused || 0) + 1; continue; }
      // Re-check consent at send time: an opt-out after enqueue must win.
      const def = TEMPLATES[row.template];
      if (row.patient_id && def && def.audience === 'patient') {
        const optin = await getOptin(row.patient_id);
        if (!optin || !optin.opted_in) {
          await db.prepare(
            "UPDATE whatsapp_outbox SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'"
          ).run(nowIso, row.id);
          summary.cancelled += 1;
          continue;
        }
      }
      const claim = await db.prepare(
        "UPDATE whatsapp_outbox SET status = 'sending', attempts = attempts + 1, provider = ?, updated_at = ? " +
        "WHERE id = ? AND status = 'queued'"
      ).run(provider, nowIso, row.id);
      if (!claim.changes) continue;
      const attempt = Number(row.attempts) + 1;
      summary.processed += 1;
      try {
        const send = opts.sendImpl ||
          (provider === 'meta' ? (m) => sendViaMeta(m) : sendSimulated);
        const result = await send(Object.assign({}, row, { attempts: attempt }), provider);
        const status = 'sent';
        await db.prepare(
          'UPDATE whatsapp_outbox SET status = ?, provider_message_id = ?, sent_at = ?, ' +
          'last_error = NULL, updated_at = ? WHERE id = ?'
        ).run(status, result.providerMessageId || null, nowIso, nowIso, row.id);
        summary.sent += 1;
      } catch (error) {
        const message = String(error && error.message || error).slice(0, 500);
        if (attempt >= settings.maxAttempts) {
          await db.prepare(
            "UPDATE whatsapp_outbox SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?"
          ).run(message, nowIso, row.id);
          summary.failed += 1;
        } else {
          const nextAt = new Date(now.getTime() + backoffMs(attempt)).toISOString();
          await db.prepare(
            "UPDATE whatsapp_outbox SET status = 'queued', next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?"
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

// Poll receipts / specimens / deliveries for new rows. The first ever scan
// only sets the watermark to "now" so switching the feature on never
// messages patients about historical events. opts.since (ISO string)
// forces a scan from that point (manual backfill / tests); dedupe keys
// still prevent duplicates. A 10-minute overlap behind the watermark
// catches rows inserted slightly out of timestamp order.
async function scanEvents(opts) {
  opts = opts || {};
  const settings = await getSettings();
  if (!settings.enabled && !opts.force) return { scanned: false, reason: 'disabled' };
  const state = (await readSetting('whatsapp_scan_state')) || {};
  const nowIso = new Date().toISOString();
  if (settings.live !== true && !opts.since) {
    await writeSetting('whatsapp_scan_state', Object.assign({}, state, { watermark: nowIso, lastScanAt: nowIso }));
    return { scanned: false, reason: 'in_progress', watermark: nowIso, enqueued: 0 };
  }
  if (!state.watermark && !opts.since) {
    await writeSetting('whatsapp_scan_state', { watermark: nowIso, initializedAt: nowIso });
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
      dedupeKey: 'receipt:' + r.receipt_number,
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
      dedupeKey: 'specimen:' + s.specimen_id,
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
      vars: {
        facilityName: facility,
        link: publicBaseUrl() + '/report-viewer.html?t=' + encodeURIComponent(d.id),
        expiresAt: expires
      },
      dedupeKey: 'delivery:' + d.id,
      source: 'event-scan'
    }), d.created_at);
  }

  if (!opts.since) {
    await writeSetting('whatsapp_scan_state', Object.assign({}, state, { watermark: maxSeen, lastScanAt: nowIso }));
  }
  return { scanned: true, enqueued, skipped, watermark: maxSeen };
}

/* ---------------- webhook ---------------- */

const STATUS_RANK = { queued: 0, sending: 1, simulated: 1, sent: 2, delivered: 3, read: 4, failed: 5, cancelled: 5 };

function verifyWebhookSignature(rawBody, signatureHeader, secret) {
  if (!secret) return false;
  if (!signatureHeader || !String(signatureHeader).startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const given = String(signatureHeader).slice('sha256='.length);
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// Apply a Meta webhook payload: delivery statuses, plus inbound STOP
// opt-outs. Returns { updated, optOuts }.
async function handleWebhookPayload(payload) {
  let updated = 0;
  let optOuts = 0;
  const entries = (payload && payload.entry) || [];
  for (const entry of entries) {
    for (const change of (entry.changes || [])) {
      const value = change.value || {};
      for (const status of (value.statuses || [])) {
        const mapped = { sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed' }[status.status];
        if (!mapped || !status.id) continue;
        const row = await db.prepare(
          'SELECT id, status FROM whatsapp_outbox WHERE provider_message_id = ?'
        ).get(status.id);
        if (!row) continue;
        // Never move a message backwards (read -> delivered) and never
        // resurrect a cancelled one; failed always wins over in-flight.
        if (row.status === 'cancelled') continue;
        if (mapped !== 'failed' && STATUS_RANK[mapped] <= STATUS_RANK[row.status]) continue;
        const errorText = status.errors && status.errors[0]
          ? String(status.errors[0].title || status.errors[0].message || 'delivery failed').slice(0, 500)
          : null;
        await db.prepare(
          'UPDATE whatsapp_outbox SET status = ?, last_error = COALESCE(?, last_error), updated_at = ? WHERE id = ?'
        ).run(mapped, errorText, new Date().toISOString(), row.id);
        updated += 1;
      }
      for (const message of (value.messages || [])) {
        const text = message.text && String(message.text.body || '').trim().toUpperCase();
        if (!['STOP', 'UNSUBSCRIBE', 'OPT OUT', 'OPTOUT'].includes(text)) continue;
        const phone = normalizeGhanaPhone(message.from);
        if (!phone) continue;
        const optins = await db.prepare(
          'SELECT patient_id FROM whatsapp_optins WHERE phone = ? AND opted_in = 1'
        ).all(phone);
        for (const optin of optins) {
          await setOptin({
            patientId: optin.patient_id, phone, optedIn: false,
            source: 'whatsapp-stop', updatedBy: 'patient (STOP)'
          });
          optOuts += 1;
        }
      }
    }
  }
  return { updated, optOuts };
}

/* ---------------- queue admin ---------------- */

async function listOutbox({ status, template, search, limit } = {}) {
  const where = [];
  const params = [];
  if (status) { where.push('o.status = ?'); params.push(status); }
  if (template) { where.push('o.template = ?'); params.push(template); }
  if (search) {
    where.push('(LOWER(o.phone) LIKE LOWER(?) OR LOWER(COALESCE(p.full_name, \'\')) LIKE LOWER(?) ' +
      'OR LOWER(COALESCE(o.patient_id, \'\')) LIKE LOWER(?))');
    const like = '%' + search + '%';
    params.push(like, like, like);
  }
  const rows = await db.prepare(
    'SELECT o.*, p.full_name AS patient_name FROM whatsapp_outbox o ' +
    'LEFT JOIN patients p ON p.id = o.patient_id ' +
    (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') +
    'ORDER BY o.created_at DESC LIMIT ?'
  ).all(...params, Math.min(200, Math.max(1, Number(limit) || 50)));
  return rows.map(publicMessage);
}

function publicMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    patientId: row.patient_id,
    patientName: row.patient_name || null,
    visitId: row.visit_id,
    template: row.template,
    phone: row.phone,
    phoneDisplay: formatPhoneDisplay(row.phone),
    body: row.body,
    status: row.status,
    provider: row.provider,
    providerMessageId: row.provider_message_id,
    attempts: Number(row.attempts) || 0,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    sentAt: row.sent_at,
    updatedAt: row.updated_at
  };
}

async function getMessage(id) {
  const row = await db.prepare(
    'SELECT o.*, p.full_name AS patient_name FROM whatsapp_outbox o ' +
    'LEFT JOIN patients p ON p.id = o.patient_id WHERE o.id = ?'
  ).get(id);
  return publicMessage(row);
}

async function retryMessage(id) {
  const now = new Date().toISOString();
  const result = await db.prepare(
    "UPDATE whatsapp_outbox SET status = 'queued', attempts = 0, next_attempt_at = ?, " +
    "last_error = NULL, updated_at = ? WHERE id = ? AND status IN ('failed','cancelled')"
  ).run(now, now, id);
  return !!result.changes;
}

async function cancelMessage(id) {
  const now = new Date().toISOString();
  const result = await db.prepare(
    "UPDATE whatsapp_outbox SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'"
  ).run(now, id);
  return !!result.changes;
}

async function stats() {
  const byStatus = {};
  const rows = await db.prepare(
    'SELECT status, COUNT(*) AS count FROM whatsapp_outbox GROUP BY status'
  ).all();
  for (const row of rows) byStatus[row.status] = Number(row.count) || 0;
  const optinRow = await db.prepare(
    'SELECT COUNT(*) AS total, SUM(CASE WHEN opted_in = 1 THEN 1 ELSE 0 END) AS opted_in FROM whatsapp_optins'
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
    console.error('[whatsapp] worker tick failed:', error.message);
  }
}

function startWorker() {
  if (workerTimer) return workerTimer;
  if (process.env.WHATSAPP_WORKER_DISABLED === 'true') return null;
  const intervalMs = Math.max(5000, Number(process.env.WHATSAPP_SCAN_INTERVAL_MS) || 30000);
  workerTimer = setInterval(tick, intervalMs);
  if (workerTimer.unref) workerTimer.unref();
  // First tick shortly after boot so the watermark initialises (without
  // messaging anyone about history) even if nobody opens the page.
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
  normalizeGhanaPhone,
  formatPhoneDisplay,
  sanitizeVars,
  renderTemplate,
  getSettings,
  getTemplateOverrides,
  saveSettings,
  publicConfig,
  metaConfigured,
  getOptin,
  setOptin,
  enqueueTemplate,
  processOutbox,
  scanEvents,
  backoffMs,
  sendSimulated,
  sendViaMeta,
  verifyWebhookSignature,
  handleWebhookPayload,
  listOutbox,
  getMessage,
  retryMessage,
  cancelMessage,
  stats,
  startWorker,
  stopWorker
};
