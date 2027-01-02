// routes/settings.js
const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { validateDataUrlsDeep } = require('../utils/security');
const customRoles = require('../utils/custom-roles');
const { actorIsBuilder } = require('../utils/builder-admin');

const router = express.Router();
const crypto = require('crypto');

// v8.7.1: public branding for the login screen (facility name/short/logo
// only — the same identity printed on every receipt). Login is signed-out,
// so it cannot use the authenticated settings route; without this the
// saved facility name never showed there.
async function facilitySettings() {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
  if (!row) return {};
  try { return JSON.parse(row.value) || {}; } catch (e) { return {}; }
}
function logoVersion(settings) {
  if (!settings.logoDataUrl) return 'none';
  return crypto.createHash('sha256').update(settings.logoDataUrl).digest('hex').slice(0, 12);
}
router.get('/branding', async (req, res) => {
  const settings = await facilitySettings();
  res.set('Cache-Control', 'no-store');
  res.json({
    facilityName: settings.facilityName || '',
    facilityShort: settings.facilityShort || '',
    logoDataUrl: settings.logoDataUrl || '',
    logoVersion: logoVersion(settings),
    sidebarStyle: settings.sidebarStyle || 'dark'
  });
});

// v8.9.51: PWA/install manifest carries the FACILITY name + logo (was
// static LabCore/LC). Icons reference the logo data URL at install sizes;
// browsers scale preserving aspect. No logo -> facility initials icon.
router.get('/manifest.webmanifest', async (req, res) => {
  const settings = await facilitySettings();
  const name = settings.facilityName || 'Diagnostic Centre';
  const short = settings.facilityShort || name;
  let icons;
  if (settings.logoDataUrl) {
    const type = (settings.logoDataUrl.match(/^data:([^;]+);/) || [])[1] || 'image/png';
    icons = [192, 512].map(size => ({
      src: settings.logoDataUrl, sizes: size + 'x' + size, type, purpose: 'any maskable'
    }));
  } else {
    const initials = (settings.facilityShort || name.split(/\s+/).map(w => w[0]).join('')).slice(0, 3).toUpperCase();
    icons = [192, 512].map(size => ({
      src: 'data:image/svg+xml,' + encodeURIComponent(
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 192 192'><rect fill='#0E6B61' width='192' height='192' rx='36'/>" +
        "<text x='96' y='118' font-size='72' font-weight='700' text-anchor='middle' fill='#fff' font-family='sans-serif'>" +
        initials.replace(/[<>&]/g, '') + '</text></svg>'),
      sizes: size + 'x' + size, type: 'image/svg+xml', purpose: 'any maskable'
    }));
  }
  res.set('Cache-Control', 'no-cache');
  res.type('application/manifest+json').json({
    name, short_name: short.slice(0, 30),
    description: name + ' — laboratory, radiography and ultrasound reports',
    start_url: '/login.html', display: 'standalone',
    theme_color: '#0E6B61', background_color: '#072925',
    orientation: 'portrait-primary', icons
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
  if (!await actorIsBuilder(req)) {
    // v8.9.44: WhatsApp/Telegram setup keys are Builder-only even
    // for the co-owner. Facility contact email stays operational.
    for (const k of Object.keys(settings)) {
      if (/whatsapp|telegram/i.test(k)) delete settings[k];
    }
  }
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

// v8.9.5 settings-limited custom roles may update ONLY these contact /
// footer keys. Everything else (workflow, payment, deletion, security,
// theme, the admin-powers toggle itself) stays admin-only.
const LIMITED_SETTINGS_KEYS = [
  'phonePrimary', 'phoneSecondary', 'email', 'website',
  'addressLine1', 'addressLine2', 'city', 'region', 'country',
  'openingHours', 'receiptFooter', 'reportFooter',
  'reportValidityNote', 'confidentialityNote'
];

router.put('/', async (req, res, next) => {
  // Admin (incl. custom role with admin powers while toggle is Yes) gets
  // the full save below; a settings.edit_limited custom role gets the
  // allowlisted subset; everyone else is refused.
  const isAdmin = req.user.role === 'admin' || req.user.hasAdminPower === true;
  const isLimited = customRoles.isCustomRole(req.user.role) &&
    customRoles.hasPermission(req.user, 'settings.edit_limited');
  if (!isAdmin && !isLimited) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const existing = await db.prepare(
    "SELECT value FROM settings WHERE key = 'facility'"
  ).get();
  let current = {};
  if (existing && existing.value) {
    try { current = JSON.parse(existing.value) || {}; } catch (e) {}
  }
  if (!isAdmin) {
    const body = req.body || {};
    const applied = {};
    for (const key of LIMITED_SETTINGS_KEYS) {
      if (body[key] != null) applied[key] = String(body[key]).slice(0, 1000);
    }
    if (!Object.keys(applied).length) {
      return res.status(400).json({
        error: 'nothing_to_update',
        message: 'Your role can only update contact details, opening hours and footers.'
      });
    }
    const mergedLimited = Object.assign({}, current, applied);
    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('facility', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(mergedLimited));
    await writeAudit(req, 'settings.updated_limited', {
      entity: 'facility-settings',
      before: Object.fromEntries(Object.keys(applied).map(k => [k, current[k]])),
      after: applied,
      note: 'Limited settings saved by custom role "' +
        (req.user.customRoleName || req.user.role) + '": ' +
        Object.keys(applied).join(', ')
    });
    return res.json({ ok: true, limited: true, appliedKeys: Object.keys(applied) });
  }
  const dataUrlError = validateDataUrlsDeep(req.body || {});
  if (dataUrlError) return res.status(400).json({ error: dataUrlError, message: 'Logo/signature must be a PNG/JPEG/WebP image within size limits.' });
  const merged = normaliseVisitIdFormat(Object.assign({}, current, req.body || {}));
  if (!await actorIsBuilder(req)) {
    // Preserve builder setup keys; a co-owner settings save must not
    // create/change WhatsApp/Telegram configuration as a side effect.
    for (const k of Object.keys(merged)) {
      if (/whatsapp|telegram/i.test(k)) {
        if (current[k] === undefined) delete merged[k];
        else merged[k] = current[k];
      }
    }
  }
  // The admin-powers toggle changes ONLY via PUT /custom-roles/admin-powers
  // (step-up + audit + warning), never as a side effect of a settings save.
  if (current.customRolesAdminPowers == null) delete merged.customRolesAdminPowers;
  else merged.customRolesAdminPowers = current.customRolesAdminPowers;
  // v8.9.23 hardening: security-sensitive keys change only through their
  // own step-up endpoints, never as a settings-save side effect; secret-
  // looking keys are never stored in facility settings.
  if (current.largeExportThresholdRows == null) delete merged.largeExportThresholdRows;
  else merged.largeExportThresholdRows = current.largeExportThresholdRows;
  // v8.9.49: the one-time A5 receipt-default migration marker is server
  // state. Preserve it through every settings save so an admin's later
  // A4/A6/thermal/custom choice is never reset on restart/deploy, and a
  // client cannot forge/remove the marker to retrigger the migration.
  if (current.receiptPaperDefaultVersion == null) delete merged.receiptPaperDefaultVersion;
  else merged.receiptPaperDefaultVersion = current.receiptPaperDefaultVersion;
  if (merged.receiptPaper != null &&
      !['a4', 'a5', 'a6', '58mm', '80mm', 'custom'].includes(merged.receiptPaper)) {
    return res.status(400).json({
      error: 'invalid_receipt_paper',
      message: 'Choose A4, A5, A6, Thermal 58mm, Thermal 80mm or Custom for the default receipt paper.'
    });
  }
  for (const key of Object.keys(merged)) {
    if (/secret|token|password|api[_-]?key/i.test(key)) delete merged[key];
  }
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
  const pick = obj => Object.fromEntries(changedKeys.map(k => [k, /dataurl$/i.test(k) && obj[k] ? '[image ' + Math.round(String(obj[k]).length * 3 / 4096) + ' KB]' : obj[k]]));
  await writeAudit(req, 'settings.updated', {
    entity: 'facility-settings',
    before: pick(current), after: pick(merged),
    note: 'Facility settings saved: ' + changedKeys.join(', ')
  });
  res.json({ ok: true, settings: merged });
});

module.exports = router;