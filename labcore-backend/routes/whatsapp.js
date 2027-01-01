// routes/whatsapp.js — WhatsApp notifications API (v7 bundle 2).
//
// Roles: admin has full access (settings, templates, test sends);
// receptionist and billing can view the queue and manage patient opt-ins;
// clinical and all other roles get 403. The Meta webhook endpoints are
// public but guarded by the verify token (GET handshake) and, when
// WHATSAPP_APP_SECRET is set, the X-Hub-Signature-256 HMAC.
//
// Integration note for server.js: the signature check needs the raw
// request body. Capture it the same way as the Paystack webhook:
//   verify: (req, res, buffer) => {
//     if (req.originalUrl === '/api/whatsapp/webhook') req.rawBody = Buffer.from(buffer);
//   }
// Without that, this route falls back to re-serialising the parsed JSON,
// which Meta's signature may not match byte-for-byte.
'use strict';

const express = require('express');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const customRoles = require('../utils/custom-roles');
const secretStore = require('../utils/secret-store');
const { writeAudit } = require('../utils/audit');
const { requireBuilder, actorIsBuilder } = require('../utils/builder-admin');
const wa = require('../utils/whatsapp');

const router = express.Router();
const QUEUE_ROLES = ['admin', 'receptionist', 'billing'];

/* ---------------- Meta webhook (public) ---------------- */

router.get('/webhook', async (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = await secretStore.getSecret('whatsappVerifyToken', 'WHATSAPP_WEBHOOK_VERIFY_TOKEN');
  const { timingSafeEqualStr } = require('../utils/security');
  if (mode === 'subscribe' && expected && timingSafeEqualStr(String(token || ''), expected)) {
    return res.status(200).type('text/plain').send(String(challenge || ''));
  }
  return res.status(403).json({ error: 'webhook_verification_failed' });
});

router.post('/webhook', async (req, res) => {
  const secret = await secretStore.getSecret('whatsappAppSecret', 'WHATSAPP_APP_SECRET');
  if (!secret) {
    // Fail closed: without the app secret anyone could forge STOP
    // opt-outs and delivery statuses.
    return res.status(503).json({ error: 'whatsapp_webhook_not_configured' });
  }
  if (secret) {
    const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    const signature = req.get('x-hub-signature-256');
    if (!wa.verifyWebhookSignature(raw, signature, secret)) {
      return res.status(401).json({ error: 'invalid_signature' });
    }
  }
  try {
    const result = await wa.handleWebhookPayload(req.body || {});
    return res.json({ ok: true, updated: result.updated, optOuts: result.optOuts });
  } catch (error) {
    console.error('[whatsapp] webhook handling failed:', error.message);
    // Still 200: Meta retries aggressively on non-200 and the payload
    // cannot be fixed by retrying; the failure is in the server log.
    return res.json({ ok: false });
  }
});

/* ---------------- staff API ---------------- */

router.use(requireAuth, requireRole(...QUEUE_ROLES));
// v8.9.5: custom roles need the ticked messaging permission (their
// receptionist/billing mapping alone must not open the message queues).
router.use(async (req, res, next) => {
  // v8.9.10: receptionist gets messaging only after channel marked live
  if (req.user.role === 'receptionist') {
    try {
      const cfg = await wa.publicConfig(false);
      if (!cfg.live) return res.status(403).json({ error: 'forbidden',
        message: 'Messaging is still in progress. It will appear for reception once an administrator marks it live.' });
    } catch (e) { return res.status(403).json({ error: 'forbidden', message: 'Messaging is still in progress.' }); }
  }
  if (customRoles.isCustomRole(req.user.role) && !req.user.hasAdminPower &&
      !customRoles.hasPermission(req.user, 'patients.messaging')) {
    return res.status(403).json({
      error: 'forbidden',
      message: 'Your custom role does not include email/WhatsApp messages.'
    });
  }
  return next();
});

function isAdmin(req) { return req.user.role === 'admin'; }
// v8.9.44: setup config details are Builder-only; operational
// status (live/in-progress + queue stats) stays available.

router.get('/status', async (req, res) => {
  const config = await wa.publicConfig(await actorIsBuilder(req));
  const stats = await wa.stats();
  res.json({ config, stats, role: req.user.role });
});

router.get('/templates', requireBuilder('whatsapp-setup'), async (req, res) => {
  const overrides = await wa.getTemplateOverrides();
  const templates = Object.keys(wa.TEMPLATES).map(key => {
    const def = wa.TEMPLATES[key];
    return {
      key,
      label: def.label,
      audience: def.audience,
      description: def.description,
      variables: def.variables,
      defaultText: def.defaultText,
      text: overrides[key] || def.defaultText,
      customised: !!overrides[key]
    };
  });
  res.json({ templates });
});

router.put('/settings', requireBuilder('whatsapp-setup'), requireStepUp, async (req, res) => {
  const body = req.body || {};
  const before = await wa.publicConfig(true);
  const { settings, templates } = await wa.saveSettings(
    {
      enabled: body.enabled,
      live: body.live,
      providerMode: body.providerMode,
      senderDisplay: body.senderDisplay,
      senderNumber: body.senderNumber,
      maxAttempts: body.maxAttempts
    },
    body.templates
  );
  let secretChanged = [];
  if (body.token !== undefined || body.phoneNumberId !== undefined ||
      body.appSecret !== undefined || body.verifyToken !== undefined) {
    secretChanged = await secretStore.setSecrets({
      whatsappToken: body.token, whatsappPhoneNumberId: body.phoneNumberId,
      whatsappAppSecret: body.appSecret, whatsappVerifyToken: body.verifyToken });
  }
  const config = await wa.publicConfig(true);
  await writeAudit(req, 'whatsapp.settings.updated', {
    entity: 'whatsapp-settings',
    before: { enabled: before.enabled, providerMode: before.providerMode, maxAttempts: before.maxAttempts },
    after: {
      enabled: settings.enabled, live: settings.live, providerMode: settings.providerMode,
      senderDisplay: settings.senderDisplay, senderNumber: settings.senderNumber, maxAttempts: settings.maxAttempts,
      customisedTemplates: Object.keys(templates)
    },
    note: 'WhatsApp settings saved (provider: ' + config.provider + ')' + (secretChanged.length ? '; secret updated: ' + secretChanged.join(', ') : '')
  });
  res.json({ ok: true, config });
});

/* ---------- opt-ins ---------- */

router.get('/optins', async (req, res) => {
  const search = String(req.query.search || '').trim();
  const params = [];
  let where = '';
  if (search) {
    where = 'WHERE (LOWER(p.full_name) LIKE LOWER(?) OR LOWER(p.id) LIKE LOWER(?) ' +
      'OR LOWER(COALESCE(p.mobile, \'\')) LIKE LOWER(?) OR LOWER(COALESCE(o.phone, \'\')) LIKE LOWER(?)) ';
    const like = '%' + search + '%';
    params.push(like, like, like, like);
  }
  const rows = await db.prepare(
    'SELECT p.id, p.full_name, p.mobile, o.phone AS optin_phone, o.opted_in, o.source, o.updated_by, o.updated_at ' +
    'FROM patients p LEFT JOIN whatsapp_optins o ON o.patient_id = p.id ' +
    where +
    'ORDER BY p.full_name ASC LIMIT ?'
  ).all(...params, Math.min(100, Math.max(1, Number(req.query.limit) || 50)));
  res.json({
    patients: rows.map(r => ({
      patientId: r.id,
      fullName: r.full_name,
      mobile: r.mobile || '',
      phone: r.optin_phone || wa.normalizeGhanaPhone(r.mobile) || '',
      phoneDisplay: wa.formatPhoneDisplay(r.optin_phone || wa.normalizeGhanaPhone(r.mobile)),
      phoneValid: !!wa.normalizeGhanaPhone(r.optin_phone || r.mobile),
      optedIn: !!r.opted_in,
      source: r.source || null,
      updatedBy: r.updated_by || null,
      updatedAt: r.updated_at || null
    }))
  });
});

router.put('/optins/:patientId', async (req, res) => {
  const body = req.body || {};
  const before = await wa.getOptin(req.params.patientId);
  const result = await wa.setOptin({
    patientId: req.params.patientId,
    phone: body.phone,
    optedIn: !!body.optedIn,
    source: body.source || 'staff',
    updatedBy: req.user.name
  });
  if (!result.ok) {
    const status = result.error === 'patient_not_found' ? 404 : 400;
    return res.status(status).json({ error: result.error, message: result.message || result.error });
  }
  await writeAudit(req, 'whatsapp.optin.updated', {
    entity: 'whatsapp-optin',
    entityId: req.params.patientId,
    patientId: req.params.patientId,
    before: before ? { optedIn: !!before.opted_in, phone: before.phone } : null,
    after: { optedIn: !!result.optin.opted_in, phone: result.optin.phone },
    note: (result.optin.opted_in ? 'Patient opted in to WhatsApp notifications' : 'Patient opted out of WhatsApp notifications') +
      (result.cancelled ? ' · ' + result.cancelled + ' queued message(s) cancelled' : '')
  });
  res.json({
    ok: true,
    patientId: req.params.patientId,
    optedIn: !!result.optin.opted_in,
    phone: result.optin.phone,
    phoneDisplay: wa.formatPhoneDisplay(result.optin.phone),
    cancelled: result.cancelled
  });
});

/* ---------- outbox ---------- */

router.get('/outbox', async (req, res) => {
  const messages = await wa.listOutbox({
    status: req.query.status || null,
    template: req.query.template || null,
    search: req.query.search || null,
    limit: req.query.limit
  });
  res.json({ messages });
});

router.post('/outbox/:id/retry', async (req, res) => {
  const ok = await wa.retryMessage(req.params.id);
  if (!ok) return res.status(409).json({ error: 'not_retryable', message: 'Only failed or cancelled messages can be retried.' });
  await writeAudit(req, 'whatsapp.message.retried', {
    entity: 'whatsapp-message', entityId: req.params.id, note: 'WhatsApp message manually retried'
  });
  await wa.processOutbox().catch(() => {});
  res.json({ ok: true, message: await wa.getMessage(req.params.id) });
});

router.post('/outbox/:id/cancel', async (req, res) => {
  const ok = await wa.cancelMessage(req.params.id);
  if (!ok) return res.status(409).json({ error: 'not_cancellable', message: 'Only queued messages can be cancelled.' });
  await writeAudit(req, 'whatsapp.message.cancelled', {
    entity: 'whatsapp-message', entityId: req.params.id, note: 'Queued WhatsApp message cancelled by staff'
  });
  res.json({ ok: true, message: await wa.getMessage(req.params.id) });
});

/* ---------- manual + test sends ---------- */

function enqueueFailure(res, result) {
  const messages = {
    not_opted_in: 'This patient has not opted in to WhatsApp notifications.',
    invalid_phone: 'A valid Ghana mobile number is required.',
    unknown_template: 'Unknown message template.',
    patient_required: 'A patient is required for this template.',
    disabled: 'WhatsApp notifications are switched off in settings.',
    in_progress: 'WhatsApp is still in progress — setup is not finished, so messages are not sending yet. An administrator can mark WhatsApp live in WhatsApp settings once connected.'
  };
  const status = result.reason === 'duplicate' ? 200 : 400;
  return res.status(status).json({
    ok: result.reason === 'duplicate',
    queued: false,
    reason: result.reason,
    id: result.id || null,
    message: messages[result.reason] || result.reason
  });
}

// Manual send. Patient templates still require opt-in; staff templates
// (critical_alert_staff) are admin-only here. Variables are whitelisted
// in utils/whatsapp, so result values cannot be smuggled through vars.
router.post('/send', async (req, res) => {
  const body = req.body || {};
  const def = wa.TEMPLATES[body.template];
  if (!def) return res.status(400).json({ error: 'unknown_template' });
  if (def.audience === 'staff' && !isAdmin(req)) {
    return res.status(403).json({ error: 'Forbidden', message: 'Staff alert messages are admin-only.' });
  }
  const vars = Object.assign({}, body.vars || {});
  if (vars.link) {
    const base = String(process.env.PUBLIC_APP_URL || '').replace(/\/+$/, '');
    if (!base || !String(vars.link).startsWith(base + '/')) {
      return res.status(400).json({ error: 'link_not_allowed',
        message: 'Message links must point to this facility app (PUBLIC_APP_URL).' });
    }
  }
  const result = await wa.enqueueTemplate({
    template: body.template,
    patientId: body.patientId || null,
    visitId: body.visitId || null,
    // Patient templates always go to the opted-in number on file.
    phone: def.audience === 'patient' ? null : (body.phone || null),
    vars,
    dedupeKey: body.dedupeKey || null,
    source: 'manual:' + req.user.role
  });
  if (!result.queued) return enqueueFailure(res, result);
  await writeAudit(req, 'whatsapp.message.manual_send', {
    entity: 'whatsapp-message', entityId: result.id,
    patientId: body.patientId || '', visitId: body.visitId || '',
    note: 'Manual WhatsApp message queued (' + body.template + ') to ' + wa.formatPhoneDisplay(result.phone)
  });
  await wa.processOutbox().catch(() => {});
  res.status(201).json({ ok: true, queued: true, message: await wa.getMessage(result.id) });
});

router.post('/test', requireBuilder('whatsapp-setup'), async (req, res) => {
  const body = req.body || {};
  const result = await wa.enqueueTemplate({
    template: 'test_message',
    patientId: body.patientId || null,
    phone: body.phone || null,
    vars: {},
    source: 'admin-test'
  });
  if (!result.queued) return enqueueFailure(res, result);
  await writeAudit(req, 'whatsapp.message.test_send', {
    entity: 'whatsapp-message', entityId: result.id,
    note: 'WhatsApp test message queued to ' + wa.formatPhoneDisplay(result.phone)
  });
  await wa.processOutbox().catch(() => {});
  const config = await wa.publicConfig(true);
  res.status(201).json({
    ok: true,
    simulated: config.simulated,
    message: await wa.getMessage(result.id)
  });
});

// Admin: run the event scan + queue drain now instead of waiting for the
// worker interval (also the manual backfill lever with { since }).
router.post('/scan', requireBuilder('whatsapp-setup'), async (req, res) => {
  const since = req.body && req.body.since ? String(req.body.since) : null;
  if (since && Number.isNaN(Date.parse(since))) {
    return res.status(400).json({ error: 'invalid_since' });
  }
  const scan = await wa.scanEvents(since ? { since, force: true } : {});
  const process = await wa.processOutbox();
  await writeAudit(req, 'whatsapp.scan.manual', {
    entity: 'whatsapp-scan',
    note: 'Manual WhatsApp event scan: ' + JSON.stringify({ scan, process })
  });
  res.json({ ok: true, scan, process });
});

module.exports = router;
