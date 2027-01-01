// routes/email.js — Email notifications API (v8.3). Mirrors
// routes/whatsapp.js roles: admin has full access (settings, templates,
// test sends, manual scan); receptionist and billing can view the queue,
// manage patient opt-ins, retry/cancel and queue manual patient mail;
// clinical and all other roles get 403. There is no public webhook:
// provider secrets are env-only and delivery status beyond "sent" is
// not tracked in this version.
//
// Privacy: patient templates always go to the opted-in address on file
// (enforced in utils/email), template variables are whitelisted there,
// and results_ready carries the secure link + PIN instructions only.
'use strict';

const express = require('express');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const customRoles = require('../utils/custom-roles');
const secretStore = require('../utils/secret-store');
const { writeAudit } = require('../utils/audit');
const { requireBuilder, actorIsBuilder } = require('../utils/builder-admin');
const email = require('../utils/email');

const router = express.Router();
const QUEUE_ROLES = ['admin', 'receptionist', 'billing'];

router.use(requireAuth, requireRole(...QUEUE_ROLES));
// v8.9.5: custom roles need the ticked messaging permission (their
// receptionist/billing mapping alone must not open the message queues).
router.use(async (req, res, next) => {
  // v8.9.10: receptionist gets messaging only after channel marked live
  if (req.user.role === 'receptionist') {
    try {
      const cfg = await email.publicConfig(false);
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
  const config = await email.publicConfig(await actorIsBuilder(req));
  const stats = await email.stats();
  res.json({ config, stats, role: req.user.role });
});

router.get('/templates', requireBuilder('email-setup'), async (req, res) => {
  const overrides = await email.getTemplateOverrides();
  const templates = Object.keys(email.TEMPLATES).map(key => {
    const def = email.TEMPLATES[key];
    const override = overrides[key] || {};
    return {
      key,
      label: def.label,
      audience: def.audience,
      description: def.description,
      variables: def.variables,
      defaultSubject: def.defaultSubject,
      defaultBody: def.defaultBody,
      subject: override.subject || def.defaultSubject,
      body: override.body || def.defaultBody,
      customised: !!(override.subject || override.body)
    };
  });
  res.json({ templates });
});

router.put('/templates', requireBuilder('email-setup'), async (req, res) => {
  const body = req.body || {};
  const { templates } = await email.saveSettings(null, body.templates || {});
  await writeAudit(req, 'email.templates.updated', {
    entity: 'email-templates',
    after: { customisedTemplates: Object.keys(templates) },
    note: 'Email templates saved'
  });
  res.json({ ok: true, customisedTemplates: Object.keys(templates) });
});

router.put('/settings', requireBuilder('email-setup'), requireStepUp, async (req, res) => {
  const body = req.body || {};
  if (body.providerMode != null && !['smtp', 'api'].includes(body.providerMode)) {
    return res.status(400).json({ error: 'invalid_provider_mode', message: 'Provider must be Gmail SMTP or API — simulation is off.' });
  }
  if (body.fromAddress != null && !email.validateEmail(body.fromAddress)) {
    return res.status(400).json({ error: 'invalid_email', message: 'Sender email must be a valid address.' });
  }
  if (body.replyTo != null && String(body.replyTo).trim() !== '' && !email.validateEmail(body.replyTo)) {
    return res.status(400).json({ error: 'invalid_email', message: 'Reply-To must be a valid email address.' });
  }
  const before = await email.publicConfig(true);
  const { settings, templates } = await email.saveSettings(
    {
      enabled: body.enabled,
      live: body.live,
      providerMode: body.providerMode,
      fromName: body.fromName,
      replyTo: body.replyTo,
      maxAttempts: body.maxAttempts,
      attachPdfReport: body.attachPdfReport,
      fromAddress: body.fromAddress,
      smtpHost: body.smtpHost,
      smtpPort: body.smtpPort
    },
    body.templates
  );
  let secretChanged = [];
  if (body.appPassword !== undefined || body.apiKey !== undefined) {
    secretChanged = await secretStore.setSecrets({
      gmailAppPassword: body.appPassword, emailApiKey: body.apiKey });
  }
  const config = await email.publicConfig(true);
  await writeAudit(req, 'email.settings.updated', {
    entity: 'email-settings',
    before: { enabled: before.enabled, providerMode: before.providerMode, maxAttempts: before.maxAttempts, attachPdfReport: before.attachPdfReport },
    after: {
      enabled: settings.enabled, live: settings.live, providerMode: settings.providerMode,
      fromName: settings.fromName, replyTo: settings.replyTo, fromAddress: settings.fromAddress,
      maxAttempts: settings.maxAttempts, attachPdfReport: settings.attachPdfReport,
      customisedTemplates: Object.keys(templates)
    },
    note: 'Email settings saved (provider: ' + config.provider + ')' + (secretChanged.length ? '; secret updated: ' + secretChanged.join(', ') : '')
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
      'OR LOWER(COALESCE(p.email, \'\')) LIKE LOWER(?) OR LOWER(COALESCE(o.email, \'\')) LIKE LOWER(?)) ';
    const like = '%' + search + '%';
    params.push(like, like, like, like);
  }
  const rows = await db.prepare(
    'SELECT p.id, p.full_name, p.email AS patient_email, o.email AS optin_email, o.opted_in, o.source, o.updated_by, o.updated_at ' +
    'FROM patients p LEFT JOIN email_optins o ON o.patient_id = p.id ' +
    where +
    'ORDER BY p.full_name ASC LIMIT ?'
  ).all(...params, Math.min(100, Math.max(1, Number(req.query.limit) || 50)));
  res.json({
    patients: rows.map(r => {
      const effective = email.validateEmail(r.optin_email) || email.validateEmail(r.patient_email) || '';
      return {
        patientId: r.id,
        fullName: r.full_name,
        patientEmail: r.patient_email || '',
        email: effective,
        emailValid: !!effective,
        optedIn: !!r.opted_in,
        source: r.source || null,
        updatedBy: r.updated_by || null,
        updatedAt: r.updated_at || null
      };
    })
  });
});

router.put('/optins/:patientId', async (req, res) => {
  const body = req.body || {};
  const before = await email.getOptin(req.params.patientId);
  const result = await email.setOptin({
    patientId: req.params.patientId,
    email: body.email,
    optedIn: !!body.optedIn,
    source: body.source || 'staff',
    updatedBy: req.user.name
  });
  if (!result.ok) {
    const status = result.error === 'patient_not_found' ? 404 : 400;
    return res.status(status).json({ error: result.error, message: result.message || result.error });
  }
  await writeAudit(req, 'email.optin.updated', {
    entity: 'email-optin',
    entityId: req.params.patientId,
    patientId: req.params.patientId,
    before: before ? { optedIn: !!before.opted_in, email: before.email } : null,
    after: { optedIn: !!result.optin.opted_in, email: result.optin.email },
    note: (result.optin.opted_in ? 'Patient opted in to email notifications' : 'Patient opted out of email notifications') +
      (result.cancelled ? ' · ' + result.cancelled + ' queued message(s) cancelled' : '')
  });
  res.json({
    ok: true,
    patientId: req.params.patientId,
    optedIn: !!result.optin.opted_in,
    email: result.optin.email,
    cancelled: result.cancelled
  });
});

/* ---------- outbox ---------- */

router.get('/outbox', async (req, res) => {
  const messages = await email.listOutbox({
    status: req.query.status || null,
    template: req.query.template || null,
    search: req.query.search || null,
    limit: req.query.limit
  });
  res.json({ messages });
});

router.get('/outbox/:id', async (req, res) => {
  const message = await email.getMessage(req.params.id);
  if (!message) return res.status(404).json({ error: 'not_found', message: 'No such email message.' });
  res.json({ message });
});

router.post('/outbox/:id/retry', async (req, res) => {
  const ok = await email.retryMessage(req.params.id);
  if (!ok) return res.status(409).json({ error: 'not_retryable', message: 'Only failed or cancelled messages can be retried.' });
  await writeAudit(req, 'email.message.retried', {
    entity: 'email-message', entityId: req.params.id, note: 'Email message manually retried'
  });
  await email.processOutbox().catch(() => {});
  res.json({ ok: true, message: await email.getMessage(req.params.id) });
});

router.post('/outbox/:id/cancel', async (req, res) => {
  const ok = await email.cancelMessage(req.params.id);
  if (!ok) return res.status(409).json({ error: 'not_cancellable', message: 'Only queued messages can be cancelled.' });
  await writeAudit(req, 'email.message.cancelled', {
    entity: 'email-message', entityId: req.params.id, note: 'Queued email message cancelled by staff'
  });
  res.json({ ok: true, message: await email.getMessage(req.params.id) });
});

/* ---------- manual + test sends ---------- */

function enqueueFailure(res, result) {
  const messages = {
    not_opted_in: 'This patient has not opted in to email notifications.',
    invalid_email: 'A valid email address is required.',
    unknown_template: 'Unknown message template.',
    patient_required: 'A patient is required for this template.',
    disabled: 'Email notifications are switched off in settings.',
    in_progress: 'Email is still in progress — setup is not finished, so messages are not sending yet. An administrator can mark email live in Email settings once connected.'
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

// Manual send. Patient templates still require opt-in and go to the
// address on file; variables are whitelisted in utils/email, so result
// values cannot be smuggled through vars. Links must point at this app.
router.post('/send', async (req, res) => {
  const body = req.body || {};
  const def = email.TEMPLATES[body.template];
  if (!def) return res.status(400).json({ error: 'unknown_template' });
  const vars = Object.assign({}, body.vars || {});
  if (vars.link) {
    const base = String(process.env.PUBLIC_APP_URL || '').replace(/\/+$/, '');
    if (!base || !String(vars.link).startsWith(base + '/')) {
      return res.status(400).json({ error: 'link_not_allowed',
        message: 'Message links must point to this facility app (PUBLIC_APP_URL).' });
    }
  }
  const result = await email.enqueueTemplate({
    template: body.template,
    patientId: body.patientId || null,
    visitId: body.visitId || null,
    deliveryId: body.deliveryId || null,
    // Patient templates always go to the opted-in address on file.
    email: def.audience === 'patient' ? null : (body.email || null),
    vars,
    dedupeKey: body.dedupeKey || (body.deliveryId ? 'email:delivery:' + body.deliveryId : null),
    source: 'manual:' + req.user.role
  });
  if (!result.queued) return enqueueFailure(res, result);
  await writeAudit(req, 'email.message.manual_send', {
    entity: 'email-message', entityId: result.id,
    patientId: body.patientId || '', visitId: body.visitId || '',
    note: 'Manual email queued (' + body.template + ') to ' + result.email
  });
  await email.processOutbox().catch(() => {});
  res.status(201).json({ ok: true, queued: true, message: await email.getMessage(result.id) });
});

// Admin test send: explicit address required (never a patient's address
// by accident), even when email notifications are switched off.
router.post('/test', requireBuilder('email-setup'), async (req, res) => {
  const body = req.body || {};
  const address = email.validateEmail(body.email);
  if (!address) {
    return res.status(400).json({ error: 'invalid_email', message: 'Enter an explicit valid email address for the test send.' });
  }
  const result = await email.enqueueTemplate({
    template: 'test_message',
    email: address,
    vars: {},
    source: 'admin-test'
  });
  if (!result.queued) return enqueueFailure(res, result);
  await writeAudit(req, 'email.message.test_send', {
    entity: 'email-message', entityId: result.id,
    note: 'Email test message queued to ' + result.email
  });
  await email.processOutbox().catch(() => {});
  const config = await email.publicConfig(true);
  res.status(201).json({
    ok: true,
    simulated: config.simulated,
    message: await email.getMessage(result.id)
  });
});

// Admin: run the event scan + queue drain now instead of waiting for
// the worker interval (also the manual backfill lever with { since }).
router.post('/scan', requireBuilder('email-setup'), async (req, res) => {
  const since = req.body && req.body.since ? String(req.body.since) : null;
  if (since && Number.isNaN(Date.parse(since))) {
    return res.status(400).json({ error: 'invalid_since' });
  }
  const scan = await email.scanEvents(since ? { since, force: true } : {});
  const process = await email.processOutbox();
  await writeAudit(req, 'email.scan.manual', {
    entity: 'email-scan',
    note: 'Manual email event scan: ' + JSON.stringify({ scan, process })
  });
  res.json({ ok: true, scan, process });
});

module.exports = router;
