// routes/settings.js
const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { validateDataUrlsDeep } = require('../utils/security');

const router = express.Router();

// v8.7.1: public branding for the login screen (facility name/short/logo
// only — the same identity printed on every receipt). Login is signed-out,
// so it cannot use the authenticated settings route; without this the
// saved facility name never showed there.
router.get('/branding', async (req, res) => {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
  let settings = {};
  if (row) {
    try { settings = JSON.parse(row.value) || {}; } catch (e) {}
  }
  res.json({
    facilityName: settings.facilityName || '',
    facilityShort: settings.facilityShort || '',
    logoDataUrl: settings.logoDataUrl || '',
    sidebarStyle: settings.sidebarStyle || 'dark'
  });
});

router.use(requireAuth);

// v8.8.2: in-progress mask status for nav badges + send buttons.
// Any signed-in role may read it; it carries no secrets/config.
router.get('/messaging-status', async (req, res) => {
  const email = await require('../utils/email').publicConfig(false);
  const whatsapp = await require('../utils/whatsapp').publicConfig(false);
  res.json({
    email: { live: email.live === true, inProgress: email.live !== true },
    whatsapp: { live: whatsapp.live === true, inProgress: whatsapp.live !== true }
  });
});

function normaliseVisitIdFormat(settings) {
  if (settings.idFormats && settings.idFormats.visit &&
      /ENC/i.test(String(settings.idFormats.visit.pattern || ''))) {
    settings.idFormats.visit.pattern = '{facilityShort}-{YYYY}{MM}{DD}-{seq:4}';
  }
  return settings;
}

router.get('/', async (req, res) => {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
  let settings = {};
  if (row) {
    try { settings = JSON.parse(row.value) || {}; } catch (e) {}
  }
  settings = normaliseVisitIdFormat(settings);
  if (req.user.role !== 'admin') {
    // Non-admins get operational settings only: no escalation contacts,
    // integration secrets/config, or security policy internals.
    for (const k of Object.keys(settings)) {
      if (/secret|token|password|escalation|whatsapp|paystack|commission/i.test(k)) {
        delete settings[k];
      }
    }
    delete settings.criticalEscalation;
  }
  res.json(settings);
});

router.put('/', requireRole('admin'), async (req, res) => {
  const existing = await db.prepare(
    "SELECT value FROM settings WHERE key = 'facility'"
  ).get();
  let current = {};
  if (existing && existing.value) {
    try { current = JSON.parse(existing.value) || {}; } catch (e) {}
  }
  const dataUrlError = validateDataUrlsDeep(req.body || {});
  if (dataUrlError) return res.status(400).json({ error: dataUrlError, message: 'Logo/signature must be a PNG/JPEG/WebP image within size limits.' });
  const merged = normaliseVisitIdFormat(Object.assign({}, current, req.body || {}));
  const SIDEBAR_STYLES = ['glassy-light','glassy-dark','emerald','workspace','midnight','teal-glass','sunset','mono','royal','ocean','forest','dark','glass','solid','light','custom'];
  if (merged.sidebarStyle && !SIDEBAR_STYLES.includes(merged.sidebarStyle)) {
    return res.status(400).json({ error: 'invalid_sidebar_style', message: 'Choose a sidebar style from the list.' });
  }
  if (JSON.stringify(merged).length > 2 * 1024 * 1024) {
    return res.status(413).json({ error: 'settings_too_large' });
  }
  require('../middleware/money-policy').resetCache();
  require('../utils/payment').resetCache();
  const value = JSON.stringify(merged);
  await db.prepare(`
    INSERT INTO settings (key, value) VALUES ('facility', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(value);
  const changedKeys = Object.keys(merged).filter(k =>
    JSON.stringify(merged[k]) !== JSON.stringify(current[k]));
  const pick = obj => Object.fromEntries(changedKeys.map(k => [k, obj[k]]));
  await writeAudit(req, 'settings.updated', {
    entity: 'facility-settings',
    before: pick(current), after: pick(merged),
    note: 'Facility settings saved: ' + changedKeys.join(', ')
  });
  res.json({ ok: true, settings: merged });
});

module.exports = router;