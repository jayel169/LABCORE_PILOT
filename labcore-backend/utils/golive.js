// utils/golive.js
// Go-live essentials (v7): readiness checklist, CSV import of the
// centre's REAL prices and reference ranges (nothing is invented here —
// placeholder seeded prices and missing ranges are detected, and only
// values the centre supplies are ever written), backup status / manual
// backup / restore-test, connectivity + queue counts, and the go-live
// mode toggle (blocked while critical items fail, unless an admin
// overrides with an audited reason).
//
// Settings keys (existing settings table): facility (existing),
// whatsapp_config (owned by the WhatsApp workstream, read defensively),
// backup_config, golive_mode.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { writeAudit } = require('./audit');
const deletionPolicy = require('./deletion-policy');
const sec = require('./security');

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
function parseJson(s, fallback) {
  try { return JSON.parse(s || ''); } catch (e) { return fallback; }
}
function fail(message, status, error, extra) {
  return Object.assign(new Error(message), { status: status || 400, error: error || 'golive_error' }, extra || {});
}

async function getSetting(key) {
  try {
    const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? parseJson(row.value, null) : null;
  } catch (e) { return null; }
}
async function setSetting(key, value) {
  await db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
}

/* ---------------- checklist pieces ---------------- */

async function placeholderPrices() {
  const rows = await db.prepare('SELECT category, key, data_json FROM prices ORDER BY category, key').all();
  const placeholders = [];
  let zeroOrMissing = 0;
  rows.forEach(r => {
    const data = parseJson(r.data_json, {});
    if (data.archived) return;
    if (data.placeholder === true) {
      placeholders.push({ category: r.category, key: r.key, price: Number(data.price) || 0 });
    }
    if (!Number.isFinite(Number(data.price))) zeroOrMissing++;
  });
  return { total: rows.filter(r => !parseJson(r.data_json, {}).archived).length, placeholders, zeroOrMissing };
}

// Which analytes have no configured reference range / result rules in
// any age/sex group. A coded test whose values are ALL neutral
// (pregnancy Positive/Negative, no normal) IS configured — it must
// not count as missing. Free-text with no expected normal is also
// configured when the parameter itself declares freeText mode.
async function missingRanges() {
  const panelRows = await db.prepare('SELECT id, name, code, data_json FROM panels ORDER BY name').all();
  const rangeRows = await db.prepare('SELECT panel_id, data_json FROM reference_ranges').all();
  const ranges = {};
  rangeRows.forEach(r => { ranges[r.panel_id] = parseJson(r.data_json, {}); });
  const panels = [];
  const rangeConfigured = range => Boolean(range && (
    range.min != null || range.max != null ||
    range.criticalLow != null || range.criticalHigh != null ||
    (range.numericRange && (range.numericRange.min != null || range.numericRange.max != null)) ||
    (Array.isArray(range.allowedValues) && range.allowedValues.length) ||
    (Array.isArray(range.codedOptions) && range.codedOptions.length) ||
    (Array.isArray(range.possibleValues) && range.possibleValues.length) ||
    (Array.isArray(range.normalValues) && range.normalValues.length) ||
    range.resultMode === 'freeText' || range.type === 'freeText' ||
    range.interpretation
  ));
  panelRows.forEach(row => {
    const panel = parseJson(row.data_json, { id: row.id, name: row.name, code: row.code });
    if (panel.status && panel.status !== 'active') return;
    const tests = Array.isArray(panel.tests) ? panel.tests : [];
    if (!tests.length) return;
    const covered = new Set();
    const blob = ranges[row.id] || {};
    Object.entries(blob).forEach(([ageKey, bySex]) => {
      if (ageKey === '_meta' || !bySex || typeof bySex !== 'object') return;
      Object.entries(bySex).forEach(([sexKey, byAnalyte]) => {
        if (sexKey === '_meta' || !byAnalyte || typeof byAnalyte !== 'object') return;
        Object.entries(byAnalyte).forEach(([analyte, range]) => {
          if (rangeConfigured(range)) covered.add(analyte.toLowerCase());
        });
      });
    });
    // Parameter-level configuration also counts (coded/dual/freeText
    // rules live on the parameter when no age/sex range overrides).
    tests.forEach(t => {
      if (!t || !t.name) return;
      const mode = String(t.resultMode || '').toLowerCase();
      if ((Array.isArray(t.allowedValues) && t.allowedValues.length) ||
          (Array.isArray(t.codedOptions) && t.codedOptions.length) ||
          (Array.isArray(t.possibleValues) && t.possibleValues.length) ||
          (Array.isArray(t.normalValues) && t.normalValues.length) ||
          (t.numericRange && (t.numericRange.min != null || t.numericRange.max != null)) ||
          mode === 'freetext') {
        covered.add(String(t.name).toLowerCase());
      }
    });
    const missing = tests.filter(t => t && t.name).map(t => t.name)
      .filter(name => !covered.has(String(name).toLowerCase()));
    if (missing.length) {
      panels.push({ panelId: row.id, panel: panel.name || row.name, code: panel.code || row.code || '', missing });
    }
  });
  return panels;
}

async function staffSetup() {
  const rows = await db.prepare(
    "SELECT id, name, role, status, password_hash, created_by FROM staff WHERE status = 'active'"
  ).all();
  const admins = rows.filter(r => r.role === 'admin');
  const noPassword = rows.filter(r => !r.password_hash)
    .map(r => ({ name: r.name, role: r.role }));
  return {
    activeStaff: rows.length,
    admins: admins.length,
    adminNames: admins.map(a => a.name),
    noPassword,
    bootstrapEnvStillSet: Boolean(process.env.ADMIN_PIN || process.env.ADMIN_EMAIL)
  };
}

function backupEnvConfigured() {
  return ['BACKUP_S3_BUCKET', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']
    .every(k => process.env[k] && String(process.env[k]).trim() !== '');
}

async function backupConfig() {
  const stored = await getSetting('backup_config') || {};
  return {
    enabled: stored.enabled !== false,
    timeUtc: stored.timeUtc || '02:00',
    timeAccra: stored.timeUtc || '02:00',
    timezone: 'Africa/Accra',
    retentionDays: Math.min(3650, Math.max(1, Number(stored.retentionDays) || 30)),
    destination: stored.destination || '',
    remoteConfigured: backupEnvConfigured(),
    engine: db.postgres ? 'postgresql' : 'sqlite'
  };
}

async function backupStatus() {
  const config = await backupConfig();
  let runs = [];
  try {
    runs = await db.prepare(
      'SELECT * FROM backup_runs ORDER BY started_at DESC LIMIT 20'
    ).all();
  } catch (e) { runs = []; }
  const present = r => r ? {
    id: r.id, kind: r.kind, status: r.status, destination: r.destination || '',
    sizeBytes: Number(r.size_bytes) || 0, checksum: r.checksum || '',
    detail: r.detail || '', startedAt: r.started_at, finishedAt: r.finished_at || null
  } : null;
  const lastSuccess = runs.find(r => r.status === 'success' && ['manual','scheduled'].includes(r.kind)) || null;
  const lastRun = runs[0] || null;
  const lastRestoreTest = runs.find(r => ['restore-test','restore-test-offsite'].includes(r.kind)) || null;
  const failures = runs.filter(r => r.status === 'failed').length;
  const ageHours = lastSuccess
    ? round2((Date.now() - Date.parse(lastSuccess.finished_at || lastSuccess.started_at)) / 3600000)
    : null;
  return {
    config,
    configured: config.remoteConfigured || Boolean(config.destination),
    encryptionConfigured: sec.backupEncryptionConfigured(),
    remoteConfigured: config.remoteConfigured,
    lastSuccess: present(lastSuccess),
    lastRun: present(lastRun),
    lastRestoreTest: present(lastRestoreTest),
    recentFailures: failures,
    lastSuccessAgeHours: ageHours,
    stale: !lastSuccess || ageHours > 48,
    alert: Boolean(lastRun && lastRun.status === 'failed') || !lastSuccess || ageHours > 48,
    runs: runs.map(present)
  };
}

async function whatsappStatus() {
  const config = await getSetting('whatsapp_config'); // legacy/defensive
  let queued = null;
  let failed = null;
  try {
    const rows = await db.prepare(
      'SELECT status, COUNT(*) AS n FROM whatsapp_outbox GROUP BY status'
    ).all();
    queued = 0; failed = 0;
    rows.forEach(r => {
      if (['queued', 'sending'].includes(r.status)) queued += Number(r.n) || 0;
      if (r.status === 'failed') failed += Number(r.n) || 0;
    });
  } catch (e) { /* table owned by WhatsApp workstream; absent is fine */ }
  // WS2 stores settings under key 'whatsapp' ({enabled, providerMode,
  // senderDisplay}); live Meta sending also needs env secrets.
  const wa = (await getSetting('whatsapp')) || config || {};
  const envConfigured = Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
  const mode = wa.providerMode || wa.provider || wa.mode || 'auto';
  const configured = Boolean(wa.enabled !== false && envConfigured && mode !== 'simulated');
  return {
    configured,
    simulated: !configured,
    provider: configured ? 'meta' : 'simulated',
    queued, failed
  };
}

async function checklist() {
  const [prices, ranges, staff, backup, whatsapp, policy, facility, mode] = await Promise.all([
    placeholderPrices(), missingRanges(), staffSetup(), backupStatus(),
    whatsappStatus(), deletionPolicy.getPolicy(), getSetting('facility'), getSetting('golive_mode')
  ]);
  let rates = { lab: 0, rad: 0, sono: 0 };
  try {
    const rows = await db.prepare('SELECT service, rate FROM commission_rates').all();
    rows.forEach(r => { if (r.service in rates) rates[r.service] = Number(r.rate) || 0; });
  } catch (e) { /* defaults stand */ }
  const ratesSet = Object.values(rates).some(v => v > 0);
  const strictDeletion = policy.validated === 'never' && policy.secondPerson && policy.blockPaid;

  const items = [
    {
      id: 'prices', label: 'Real prices set (no placeholder prices)',
      critical: true,
      status: prices.placeholders.length ? 'fail' : (prices.total ? 'ok' : 'fail'),
      detail: prices.placeholders.length
        ? prices.placeholders.length + ' of ' + prices.total + ' prices are still seeded placeholders. Import the centre\'s real prices below or edit them in Price Management.'
        : prices.total + ' prices configured, none flagged as placeholder.',
      count: prices.placeholders.length,
      sample: prices.placeholders.slice(0, 20),
      action: 'go-live.html#import-prices'
    },
    {
      id: 'ranges', label: 'Reference ranges / result rules entered for every panel',
      critical: true,
      status: ranges.length ? 'fail' : 'ok',
      detail: ranges.length
        ? ranges.length + ' panel(s) have analytes with no reference range: ' +
          ranges.map(p => p.panel + ' (' + p.missing.length + ' missing)').slice(0, 6).join(', ') +
          (ranges.length > 6 ? '…' : '') + '. Import ranges below or enter them in Test Configuration.'
        : 'Every analyte has a reference range or configured result rules (neutral coded tests count as configured).',
      count: ranges.length,
      panels: ranges,
      action: 'go-live.html#import-ranges'
    },
    {
      id: 'admin-passwords', label: 'Every active account has completed password setup',
      critical: true,
      status: staff.noPassword.length ? 'fail' : 'ok',
      detail: staff.noPassword.length
        ? staff.noPassword.length + ' account(s) have no password set yet (PIN-only / first-run setup incomplete): ' +
          staff.noPassword.map(s => s.name + ' (' + s.role + ')').join(', ') + '.'
        : 'All ' + staff.activeStaff + ' active accounts have passwords.',
      count: staff.noPassword.length,
      action: 'staff-accounts.html'
    },
    {
      id: 'two-admins', label: 'At least two administrator accounts',
      critical: true,
      status: staff.admins >= 2 ? 'ok' : 'fail',
      detail: staff.admins + ' active admin account(s)' +
        (staff.adminNames.length ? ': ' + staff.adminNames.join(', ') : '') +
        '. Two are needed so deletions and refunds can be approved by a second person.',
      count: staff.admins,
      action: 'staff-accounts.html'
    },
    {
      id: 'backup', label: 'Backups configured with a recent successful run',
      critical: true,
      status: !backup.configured ? 'fail'
        : backup.lastSuccess && !backup.stale ? 'ok' : 'fail',
      detail: !backup.configured
        ? 'No backup destination is configured.'
        : !backup.lastSuccess
          ? 'Backups are configured but no successful run is recorded yet. Run a backup below.'
          : 'Last successful backup ' + backup.lastSuccess.finishedAt +
            ' (' + backup.lastSuccess.sizeBytes + ' bytes)' +
            (backup.stale ? ' — more than 48 hours ago.' : '.'),
      count: backup.recentFailures,
      action: 'go-live.html#backups'
    },
    {
      id: 'deletion', label: 'Strict deletion rules signed off',
      critical: false,
      status: strictDeletion ? 'ok' : 'warn',
      detail: 'Validated results: ' + (policy.validated === 'never' ? 'can never be deleted' : 'second-admin deletion allowed') +
        '; second-person approval: ' + (policy.secondPerson ? 'on' : 'OFF') +
        '; paid visits blocked from deletion: ' + (policy.blockPaid ? 'on' : 'OFF') +
        '; minimum reason ' + policy.minReason + ' characters.' +
        (strictDeletion ? '' : ' Turn the strict options on in Settings → Deletion rules if the centre wants them.'),
      action: 'settings.html'
    },
    {
      id: 'commission', label: 'Doctor commission rates set',
      critical: false,
      status: ratesSet ? 'ok' : 'warn',
      detail: ratesSet
        ? 'Lab ' + rates.lab + '% · Radiography ' + rates.rad + '% · Sonography ' + rates.sono + '%.'
        : 'All commission rates are 0%. Set them in the Income Report if referring doctors earn commission.',
      action: 'income-report.html'
    },
    {
      id: 'whatsapp', label: 'WhatsApp messaging configured',
      critical: false,
      status: whatsapp.configured && !whatsapp.simulated ? 'ok' : 'warn',
      detail: !whatsapp.configured
        ? 'WhatsApp is not configured yet (optional).'
        : whatsapp.simulated
          ? 'WhatsApp is in simulated mode — messages are recorded, not sent.'
          : 'WhatsApp provider configured' +
            (whatsapp.queued != null ? '; ' + whatsapp.queued + ' queued, ' + whatsapp.failed + ' failed.' : '.'),
      action: 'settings.html'
    },
    {
      id: 'security-config', label: 'Security configuration (secrets, backup encryption, admin authenticator)',
      critical: true,
      status: (process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32 &&
               sec.backupEncryptionConfigured() && !process.env.ADMIN_PIN &&
               !process.env.ADMIN_RECOVERY_PIN) ? 'ok' : 'fail',
      detail: [
        process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
          ? 'JWT_SECRET strong' : 'JWT_SECRET missing/short',
        sec.backupEncryptionConfigured()
          ? 'backup encryption on' : 'BACKUP_ENCRYPTION_KEY not set (backups unencrypted)',
        process.env.ADMIN_PIN ? 'ADMIN_PIN still in environment' : 'bootstrap variables removed',
        process.env.ADMIN_RECOVERY_PIN
          ? 'ADMIN_RECOVERY_* still in environment — remove immediately'
          : 'no admin recovery variables in environment',
        process.env.REQUIRE_ADMIN_MFA === 'false'
          ? 'admin authenticator optional (owner choice)'
          : (process.env.NODE_ENV === 'production'
              ? 'production mode (admin authenticator required)' : 'NODE_ENV is not production')
      ].join('; ') + '. See the Security Dashboard.',
      action: 'security-dashboard.html'
    },
    {
      id: 'bootstrap-env', label: 'First-admin bootstrap variables removed',
      critical: false,
      status: staff.bootstrapEnvStillSet ? 'warn' : 'ok',
      detail: staff.bootstrapEnvStillSet
        ? 'ADMIN_EMAIL / ADMIN_PIN are still set in the server environment. Remove them after first sign-in.'
        : 'No bootstrap admin variables in the environment.',
      action: 'go-live.html'
    }
  ];
  const criticalFailures = items.filter(i => i.critical && i.status === 'fail');
  return {
    items,
    criticalFailures: criticalFailures.map(i => i.id),
    ready: criticalFailures.length === 0,
    mode: mode && mode.live
      ? { live: true, at: mode.at || null, by: mode.by || '', overrideReason: mode.overrideReason || '' }
      : { live: false },
    facilityName: (facility && (facility.name || facility.facilityName)) || '',
    checkedAt: new Date().toISOString()
  };
}

async function setGoLiveMode({ live, overrideReason, actor }) {
  const now = new Date().toISOString();
  if (!live) {
    await setSetting('golive_mode', { live: false, at: now, by: actor.name });
    await writeAudit({ user: actor }, 'golive.mode_off', {
      entity: 'golive', note: 'Go-live mode switched off'
    });
    return { live: false };
  }
  const check = await checklist();
  const reason = String(overrideReason || '').trim();
  if (!check.ready && reason.length < 5) {
    throw fail('Critical go-live items are not done (' + check.criticalFailures.join(', ') +
      '). Finish them, or give an admin override reason.', 409, 'golive_blocked',
      { criticalFailures: check.criticalFailures });
  }
  const mode = {
    live: true, at: now, by: actor.name,
    overrideReason: check.ready ? '' : reason.slice(0, 300),
    criticalFailuresAtOverride: check.ready ? [] : check.criticalFailures
  };
  await setSetting('golive_mode', mode);
  await writeAudit({ user: actor }, 'golive.mode_on', {
    entity: 'golive',
    after: mode,
    note: check.ready
      ? 'Go-live mode switched on; all critical checklist items passed'
      : 'Go-live mode switched on WITH OVERRIDE despite: ' +
        check.criticalFailures.join(', ') + ' — ' + mode.overrideReason
  });
  return mode;
}

/* ---------------- CSV import ---------------- */

// Small RFC-4180-style parser: quoted fields, embedded commas/newlines.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(c => String(c).trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some(c => String(c).trim() !== '')) rows.push(row);
  return rows;
}
function csvObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return { headers: [], records: [] };
  const headers = rows[0].map(h => String(h).trim().toLowerCase().replace(/[\s_-]+/g, ''));
  const records = rows.slice(1).map((cells, idx) => {
    const obj = { _line: idx + 2 };
    headers.forEach((h, i) => { obj[h] = cells[i] == null ? '' : String(cells[i]).trim(); });
    return obj;
  });
  return { headers, records };
}

const PRICE_CATEGORIES = ['services', 'labTests', 'imaging', 'pharmacy'];
const SAMPLE_PRICES_CSV = [
  'category,key,price',
  'labTests,Full Blood Count (FBC),',
  'imaging,X-Ray Chest PA,',
  'services,Consultation,'
].join('\n');
const SAMPLE_RANGES_CSV = [
  'panel,analyte,ageGroup,sex,min,max,unit,criticalLow,criticalHigh',
  'Full Blood Count (FBC),Hemoglobin,adult,all,,,g/dL,,',
  'Full Blood Count (FBC),WBC,adult,all,,,x10^9/L,,'
].join('\n');

async function previewPrices(csv) {
  const { records } = csvObjects(csv);
  if (!records.length) throw fail('No data rows found. Expected a header row: category,key,price', 400, 'empty_csv');
  const existing = new Map();
  (await db.prepare('SELECT category, key, data_json FROM prices').all())
    .forEach(r => existing.set(r.category + '|' + r.key.toLowerCase(), parseJson(r.data_json, {})));
  const changes = [];
  const errors = [];
  const seen = new Set();
  records.forEach(rec => {
    const category = PRICE_CATEGORIES.find(c => c.toLowerCase() === String(rec.category || '').toLowerCase());
    const key = rec.key || rec.name || rec.item || '';
    const price = Number(rec.price);
    if (!category) { errors.push({ line: rec._line, message: 'Unknown category "' + (rec.category || '') + '" (use services, labTests, imaging or pharmacy)' }); return; }
    if (!key) { errors.push({ line: rec._line, message: 'Missing key (test/exam name)' }); return; }
    if (rec.price === '' || !Number.isFinite(price) || price < 0) {
      errors.push({ line: rec._line, message: 'Price for "' + key + '" must be a number of 0 or more (got "' + (rec.price || '') + '")' });
      return;
    }
    const mapKey = category + '|' + key.toLowerCase();
    if (seen.has(mapKey)) { errors.push({ line: rec._line, message: 'Duplicate row for ' + category + ' / ' + key }); return; }
    seen.add(mapKey);
    const old = existing.get(mapKey);
    changes.push({
      line: rec._line, category, key, price: round2(price),
      oldPrice: old ? Number(old.price) : null,
      wasPlaceholder: Boolean(old && old.placeholder === true),
      isNew: !old,
      unchanged: Boolean(old && Number(old.price) === round2(price) && old.placeholder !== true)
    });
  });
  return { changes, errors, valid: errors.length === 0 };
}

async function applyPrices(csv, actor) {
  const preview = await previewPrices(csv);
  if (!preview.valid) {
    throw fail('Price CSV has ' + preview.errors.length + ' error(s); nothing was applied',
      400, 'csv_invalid', { errors: preview.errors, changes: preview.changes });
  }
  const now = new Date().toISOString();
  await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    for (const change of preview.changes) {
      const row = await db.prepare(
        'SELECT data_json FROM prices WHERE category = ? AND LOWER(key) = LOWER(?)'
      ).get(change.category, change.key);
      const data = Object.assign({}, row ? parseJson(row.data_json, {}) : {}, {
        price: change.price, name: change.key, currency: 'GHS',
        placeholder: false, importedAt: now, importedBy: actor.name
      });
      await db.prepare(
        'INSERT INTO prices (category, key, data_json) VALUES (?,?,?) ' +
        'ON CONFLICT(category,key) DO UPDATE SET data_json = excluded.data_json'
      ).run(change.category, change.key, JSON.stringify(data));
    }
    await db.exec('COMMIT');
  } catch (e) {
    try { await db.exec('ROLLBACK'); } catch (e2) { /* closed */ }
    throw e;
  }
  await writeAudit({ user: actor }, 'golive.prices_imported', {
    entity: 'prices',
    after: { count: preview.changes.length },
    note: 'Imported ' + preview.changes.length + ' real price(s) from CSV: ' +
      preview.changes.slice(0, 10).map(c => c.key + ' GHS ' + c.price.toFixed(2)).join(', ') +
      (preview.changes.length > 10 ? ', …' : '')
  });
  return { applied: preview.changes.length, changes: preview.changes };
}

async function previewRanges(csv) {
  const { records } = csvObjects(csv);
  if (!records.length) {
    throw fail('No data rows found. Expected a header row: panel,analyte,ageGroup,sex,min,max,unit,criticalLow,criticalHigh',
      400, 'empty_csv');
  }
  const panelRows = await db.prepare('SELECT id, name, code, data_json FROM panels').all();
  const panelsByKey = new Map();
  panelRows.forEach(r => {
    const panel = parseJson(r.data_json, {});
    [r.id, r.name, r.code, panel.name, panel.code].forEach(k => {
      if (k) panelsByKey.set(String(k).toLowerCase(), { id: r.id, name: panel.name || r.name, panel });
    });
  });
  const rangeRows = await db.prepare('SELECT panel_id, data_json FROM reference_ranges').all();
  const ranges = {};
  rangeRows.forEach(r => { ranges[r.panel_id] = parseJson(r.data_json, {}); });

  const changes = [];
  const errors = [];
  const warnings = [];
  const num = v => (v === '' || v == null ? null : Number(v));
  records.forEach(rec => {
    const panelRef = rec.panel || rec.panelid || '';
    const analyte = rec.analyte || rec.test || '';
    const found = panelsByKey.get(String(panelRef).toLowerCase());
    if (!found) { errors.push({ line: rec._line, message: 'Unknown panel "' + panelRef + '"' }); return; }
    if (!analyte) { errors.push({ line: rec._line, message: 'Missing analyte name' }); return; }
    const min = num(rec.min);
    const max = num(rec.max);
    const criticalLow = num(rec.criticallow);
    const criticalHigh = num(rec.criticalhigh);
    for (const [label, value] of [['min', min], ['max', max], ['criticalLow', criticalLow], ['criticalHigh', criticalHigh]]) {
      if (value != null && !Number.isFinite(value)) {
        errors.push({ line: rec._line, message: label + ' for ' + analyte + ' is not a number' });
        return;
      }
    }
    if (min == null && max == null) {
      errors.push({ line: rec._line, message: 'Give at least one of min/max for ' + analyte });
      return;
    }
    if (min != null && max != null && min > max) {
      errors.push({ line: rec._line, message: 'min (' + min + ') is greater than max (' + max + ') for ' + analyte });
      return;
    }
    const tests = Array.isArray(found.panel.tests) ? found.panel.tests : [];
    if (tests.length && !tests.some(t => String(t.name).toLowerCase() === analyte.toLowerCase())) {
      warnings.push({ line: rec._line, message: '"' + analyte + '" is not an analyte on panel ' + found.name + ' (it will still be saved)' });
    }
    const ageGroup = rec.agegroup || 'all';
    const sex = (rec.sex || 'all').toLowerCase();
    const old = (((ranges[found.id] || {})[ageGroup] || {})[sex] || {})[analyte] || null;
    changes.push({
      line: rec._line, panelId: found.id, panel: found.name, analyte,
      ageGroup, sex, min, max, unit: rec.unit || '', criticalLow, criticalHigh,
      oldMin: old ? (old.min == null ? null : old.min) : null,
      oldMax: old ? (old.max == null ? null : old.max) : null,
      isNew: !old
    });
  });
  return { changes, errors, warnings, valid: errors.length === 0 };
}

async function applyRanges(csv, actor) {
  const preview = await previewRanges(csv);
  if (!preview.valid) {
    throw fail('Reference-range CSV has ' + preview.errors.length + ' error(s); nothing was applied',
      400, 'csv_invalid', { errors: preview.errors, changes: preview.changes });
  }
  await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const byPanel = new Map();
    preview.changes.forEach(c => {
      if (!byPanel.has(c.panelId)) byPanel.set(c.panelId, []);
      byPanel.get(c.panelId).push(c);
    });
    for (const [panelId, panelChanges] of byPanel) {
      const row = await db.prepare('SELECT data_json FROM reference_ranges WHERE panel_id = ?').get(panelId);
      const blob = row ? parseJson(row.data_json, {}) : {};
      panelChanges.forEach(c => {
        blob[c.ageGroup] = blob[c.ageGroup] || {};
        blob[c.ageGroup][c.sex] = blob[c.ageGroup][c.sex] || {};
        const entry = { type: 'quantitative', min: c.min, max: c.max };
        if (c.unit) entry.unit = c.unit;
        if (c.criticalLow != null) entry.criticalLow = c.criticalLow;
        if (c.criticalHigh != null) entry.criticalHigh = c.criticalHigh;
        blob[c.ageGroup][c.sex][c.analyte] = entry;
      });
      await db.prepare(
        'INSERT INTO reference_ranges (panel_id, data_json) VALUES (?,?) ' +
        'ON CONFLICT(panel_id) DO UPDATE SET data_json = excluded.data_json'
      ).run(panelId, JSON.stringify(blob));
    }
    await db.exec('COMMIT');
  } catch (e) {
    try { await db.exec('ROLLBACK'); } catch (e2) { /* closed */ }
    throw e;
  }
  await writeAudit({ user: actor }, 'golive.ranges_imported', {
    entity: 'reference-ranges',
    after: { count: preview.changes.length },
    note: 'Imported ' + preview.changes.length + ' reference range(s) from CSV'
  });
  return { applied: preview.changes.length, changes: preview.changes, warnings: preview.warnings };
}

/* ---------------- backups ---------------- */

async function recordRun(kind, status, fields) {
  const now = new Date().toISOString();
  const id = fields.id || uuid();
  await db.prepare(
    'INSERT INTO backup_runs (id, kind, status, destination, size_bytes, checksum, detail, started_at, finished_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(id) DO UPDATE SET status = excluded.status, destination = excluded.destination, ' +
    'size_bytes = excluded.size_bytes, checksum = excluded.checksum, detail = excluded.detail, ' +
    'finished_at = excluded.finished_at'
  ).run(id, kind, status, fields.destination || '', fields.sizeBytes || 0,
    fields.checksum || '', fields.detail || '', fields.startedAt || now,
    status === 'running' ? null : now);
  return id;
}

function defaultBackupDir() {
  if (process.env.BACKUP_LOCAL_DIR) return path.resolve(process.env.BACKUP_LOCAL_DIR);
  // On Render the paid persistent disk is mounted at /var/data and
  // IMAGING_DISK_ROOT=/var/data/imaging, so local snapshots belong beside
  // it (/var/data/backups), not in ephemeral app storage.
  if (process.env.IMAGING_DISK_ROOT) return path.join(path.dirname(path.resolve(process.env.IMAGING_DISK_ROOT)), 'backups');
  return path.join(__dirname, '..', 'storage', 'backups');
}

// Backup destination must never be web-served or a system/app code dir:
// a fat-fingered ../shared would publish the full PHI database.
function validateBackupDestination(destinationDir) {
  const resolved = path.resolve(String(destinationDir || ''));
  const frontendRoot = path.resolve(__dirname, '..', '..');
  const backendRoot = path.resolve(__dirname, '..');
  const allowedBackend = path.join(backendRoot, 'storage', 'backups');
  const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);
  if (inside(resolved, frontendRoot) && !inside(resolved, allowedBackend)) {
    throw fail('Backup destination must not be inside the web/app directory. Choose a private folder outside the application (e.g. /var/backups/labcore).', 400, 'backup_destination_unsafe');
  }
  for (const sys of ['/etc', '/usr', '/bin', '/sbin', '/boot', '/proc', '/sys', '/dev']) {
    if (inside(resolved, sys)) throw fail('Backup destination is a system directory.', 400, 'backup_destination_unsafe');
  }
  return resolved;
}

async function imagingManifest() {
  const manifest = { generatedAt: new Date().toISOString(), imagingFiles: [], dicomInstances: [] };
  try {
    manifest.imagingFiles = await db.prepare(
      'SELECT id, study_id, storage_key, sha256, size_bytes FROM imaging_files').all();
  } catch (e) { /* table may not exist on very old DBs */ }
  try {
    manifest.dicomInstances = await db.prepare(
      'SELECT id, study_id, file_path, file_size FROM dicom_instances').all();
  } catch (e) { /* optional */ }
  return manifest;
}

async function snapshotToFile(destinationDir, opts = {}) {
  const dir = opts.internalTemp ? destinationDir : validateBackupDestination(destinationDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  destinationDir = dir;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (db.postgres) {
    await db.exec('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    let snapshot;
    try {
      const tables = await db.prepare(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
      ).all();
      snapshot = { version: 1, engine: 'postgresql', createdAt: new Date().toISOString(), tables: {} };
      for (const { tablename } of tables) {
        snapshot.tables[tablename] = await db.prepare('SELECT * FROM "' + tablename + '"').all();
      }
    } finally { await db.exec('ROLLBACK'); }
    snapshot.imagingManifest = await imagingManifest();
    let payload = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'));
    let file = path.join(destinationDir, 'labcore-backup-' + stamp + '.json.gz');
    if (sec.backupEncryptionConfigured()) {
      payload = sec.encryptBackup(payload);
      file += '.enc';
    }
    fs.writeFileSync(file, payload, { mode: 0o600 });
    return file;
  }
  const plainFile = path.join(destinationDir, 'labcore-backup-' + stamp + '.db');
  await db.exec("VACUUM INTO '" + plainFile.replace(/'/g, "''") + "'");
  fs.chmodSync(plainFile, 0o600);
  // Imaging manifest sidecar (files themselves live in imaging storage;
  // the manifest lets a restore verify/relink them by checksum).
  try {
    const manifest = await imagingManifest();
    let manifestPayload = Buffer.from(JSON.stringify(manifest), 'utf8');
    let manifestFile = plainFile + '.manifest.json';
    if (sec.backupEncryptionConfigured()) {
      manifestPayload = sec.encryptBackup(manifestPayload);
      manifestFile += '.enc';
    }
    fs.writeFileSync(manifestFile, manifestPayload, { mode: 0o600 });
  } catch (e) { /* manifest is best-effort */ }
  if (sec.backupEncryptionConfigured()) {
    const encFile = plainFile + '.enc';
    fs.writeFileSync(encFile, sec.encryptBackup(fs.readFileSync(plainFile)), { mode: 0o600 });
    fs.unlinkSync(plainFile);
    return encFile;
  }
  return plainFile;
}

function pruneBackups(destinationDir, retentionDays) {
  let removed = 0;
  try {
    const cutoff = Date.now() - retentionDays * 86400000;
    fs.readdirSync(destinationDir)
      .filter(name => name.startsWith('labcore-backup-'))
      .forEach(name => {
        const full = path.join(destinationDir, name);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) { fs.unlinkSync(full); removed++; }
        } catch (e) { /* keep */ }
      });
  } catch (e) { /* directory may not exist yet */ }
  return removed;
}

/**
 * Manual backup using the same snapshot approach as routes/backup.js
 * (VACUUM INTO for SQLite, consistent JSON snapshot for PostgreSQL),
 * written to the configured destination and recorded in backup_runs.
 * The scheduled S3 backup (backup.js / backup-scheduler.js) is separate;
 * its runs should also be recorded in backup_runs (coordinator note).
 */
async function runBackupKind(actor, kind) {
  const config = await backupConfig();
  const destinationDir = config.destination || defaultBackupDir();
  const startedAt = new Date().toISOString();
  const runId = await recordRun(kind, 'running', { destination: destinationDir, startedAt });
  try {
    const file = await snapshotToFile(destinationDir);
    const buf = fs.readFileSync(file);
    const checksum = crypto.createHash('sha256').update(buf).digest('hex');
    const pruned = pruneBackups(destinationDir, config.retentionDays);
    await recordRun(kind, 'success', {
      id: runId, destination: file, sizeBytes: buf.length, checksum, startedAt,
      detail: (kind === 'scheduled' ? 'Scheduled backup' : 'Manual backup by ' + actor.name) + (pruned ? '; pruned ' + pruned + ' old backup(s)' : '')
    });
    await writeAudit({ user: actor }, 'backup.' + kind + '_completed', {
      entity: 'database', after: { file, sizeBytes: buf.length, checksum: checksum.slice(0, 16) },
      note: 'Backup written to ' + file
    });
    return { ok: true, file, sizeBytes: buf.length, checksum, pruned };
  } catch (e) {
    await recordRun(kind, 'failed', {
      id: runId, destination: destinationDir, startedAt, detail: e.message
    }).catch(() => {});
    await writeAudit({ user: actor }, 'backup.' + kind + '_failed', {
      entity: 'database', note: 'Backup failed: ' + e.message
    });
    throw fail('Backup failed: ' + e.message, 500, 'backup_failed');
  }
}

async function liveTableCounts() {
  const counts = {};
  for (const table of ['patients', 'encounters', 'orders', 'billing_payments', 'staff', 'audit_log']) {
    try {
      const row = await db.prepare('SELECT COUNT(*) AS n FROM ' + table).get();
      counts[table] = Number(row.n) || 0;
    } catch (e) { counts[table] = null; }
  }
  return counts;
}

/**
 * Restore-test: verify the newest local backup (or a fresh snapshot when
 * none exists) WITHOUT touching live data — integrity check plus table
 * counts from the copy, compared with live counts. Recorded in
 * backup_runs as kind 'restore-test'.
 */
async function restoreTest(actor) {
  const config = await backupConfig();
  const destinationDir = config.destination || defaultBackupDir();
  const startedAt = new Date().toISOString();
  const runId = await recordRun('restore-test', 'running', { destination: destinationDir, startedAt });
  let tempFile = null;
  try {
    let file = null;
    try {
      const candidates = fs.readdirSync(destinationDir)
        .filter(name => name.startsWith('labcore-backup-') && !name.includes('.manifest.'))
        .map(name => ({ name, full: path.join(destinationDir, name) }))
        .sort((a, b) => fs.statSync(b.full).mtimeMs - fs.statSync(a.full).mtimeMs);
      if (candidates.length) file = candidates[0].full;
    } catch (e) { /* no directory yet */ }
    let freshSnapshot = false;
    if (!file) {
      tempFile = await snapshotToFile(fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-restore-')), { internalTemp: true });
      file = tempFile;
      freshSnapshot = true;
    }
    const rawBuf = fs.readFileSync(file);
    const checksum = crypto.createHash('sha256').update(rawBuf).digest('hex');
    let buf = rawBuf;
    let plainTemp = null;
    if (sec.isEncryptedBackup(rawBuf)) {
      buf = sec.decryptBackup(rawBuf);
      if (!/\.json\.gz\.enc$/.test(file)) {
        plainTemp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-restore-')), 'backup.db');
        fs.writeFileSync(plainTemp, buf, { mode: 0o600 });
        file = plainTemp;
      }
    }
    const counts = {};
    let integrity = 'unknown';
    if (/\.json\.gz(\.enc)?$/.test(file) || sec.isEncryptedBackup(rawBuf) && buf[0] === 0x1f) {
      const snapshot = JSON.parse(zlib.gunzipSync(buf, { maxOutputLength: 512 * 1024 * 1024 }).toString('utf8'));
      if (!snapshot.tables || typeof snapshot.tables !== 'object') {
        throw new Error('Backup snapshot has no tables object');
      }
      Object.entries(snapshot.tables).forEach(([table, rows]) => {
        counts[table] = Array.isArray(rows) ? rows.length : null;
      });
      integrity = 'ok (JSON snapshot parsed, ' + Object.keys(counts).length + ' tables)';
    } else {
      const { DatabaseSync } = require('node:sqlite');
      const copy = new DatabaseSync(file, { readOnly: true });
      try {
        const rows = copy.prepare('PRAGMA integrity_check').all();
        integrity = rows.length === 1 && rows[0].integrity_check === 'ok'
          ? 'ok' : rows.map(r => r.integrity_check).join('; ');
        const tables = copy.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        ).all();
        tables.forEach(({ name }) => {
          counts[name] = Number(copy.prepare('SELECT COUNT(*) AS n FROM "' + name + '"').get().n) || 0;
        });
      } finally { copy.close(); }
    }
    const live = await liveTableCounts();
    const compared = {};
    Object.keys(live).forEach(table => {
      compared[table] = { backup: counts[table] == null ? null : counts[table], live: live[table] };
    });
    const ok = integrity.startsWith('ok');
    const detail = 'Restore-test ' + (ok ? 'passed' : 'FAILED') + ' on ' + path.basename(file) +
      (freshSnapshot ? ' (fresh snapshot; no earlier backup file found)' : '') +
      '; integrity: ' + integrity;
    await recordRun('restore-test', ok ? 'success' : 'failed', {
      id: runId, destination: file, sizeBytes: rawBuf.length, checksum, startedAt, detail
    });
    await writeAudit({ user: actor }, 'backup.restore_test', {
      entity: 'database', after: { file, integrity, compared }, note: detail
    });
    return { ok, source: 'local', file: path.basename(file), freshSnapshot, integrity, sizeBytes: rawBuf.length, checksum, counts: compared, tableCount: Object.keys(counts).length,
      proves: freshSnapshot ? 'A fresh snapshot can be created, decrypted (if encrypted) and parsed/restored in isolation. It does not prove an older stored backup.' : 'Newest local backup decrypts (if encrypted) and parses/restores in isolation with table counts; live database untouched.',
      doesNotProve: 'Local restore-test does not prove the off-site R2 copy or imaging binaries. Run Restore-test off-site backup for that.' };
  } catch (e) {
    await recordRun('restore-test', 'failed', {
      id: runId, destination: destinationDir, startedAt, detail: e.message
    }).catch(() => {});
    throw fail('Restore-test failed: ' + e.message, 500, 'restore_test_failed');
  } finally {
    if (tempFile) { try { fs.unlinkSync(tempFile); } catch (e) { /* gone */ } }
  }
}

async function saveBackupConfig({ enabled, timeUtc, retentionDays, destination }, actor) {
  const current = await backupConfig();
  const next = {
    enabled: enabled == null ? current.enabled : Boolean(enabled),
    timeUtc: /^\d{2}:\d{2}$/.test(String(timeUtc || '')) ? timeUtc : current.timeUtc,
    retentionDays: Math.min(3650, Math.max(1, Number(retentionDays) || current.retentionDays)),
    destination: destination == null ? current.destination : String(destination).trim()
  };
  if (next.destination) next.destination = validateBackupDestination(next.destination);
  await setSetting('backup_config', next);
  await writeAudit({ user: actor }, 'backup.config_saved', {
    entity: 'backup', after: next,
    note: 'Backup schedule/retention settings saved (daily ' + next.timeUtc + ' Africa/Accra, keep ' +
      next.retentionDays + ' days' + (next.destination ? ', destination ' + next.destination : '') + ')'
  });
  return backupStatus();
}

/* ---------------- connectivity ---------------- */

async function connectivity() {
  let dbOk = true;
  try { await db.prepare('SELECT 1 AS ok').get(); } catch (e) { dbOk = false; }
  const whatsapp = await whatsappStatus();
  let analyserPending = null;
  try {
    const row = await db.prepare(
      "SELECT COUNT(*) AS n FROM analyser_unmatched WHERE status = 'pending'"
    ).get();
    analyserPending = Number(row.n) || 0;
  } catch (e) { /* analyser tables owned by lab workstream */ }
  let pendingRefunds = null;
  try {
    const row = await db.prepare(
      "SELECT COUNT(*) AS n FROM refund_requests WHERE status = 'pending'"
    ).get();
    pendingRefunds = Number(row.n) || 0;
  } catch (e) { /* absent */ }
  const backup = await backupStatus();
  let dayCloseToday = null;
  try {
    const row = await db.prepare('SELECT status FROM day_closes WHERE close_date = ?')
      .get(new Date().toISOString().slice(0, 10));
    dayCloseToday = row ? row.status : 'open';
  } catch (e) { /* absent */ }
  return {
    ok: dbOk,
    serverTime: new Date().toISOString(),
    database: db.postgres ? 'postgresql' : 'sqlite',
    whatsappQueued: whatsapp.queued,
    whatsappFailed: whatsapp.failed,
    analyserPending,
    pendingRefunds,
    backupAlert: backup.alert,
    lastBackupAt: backup.lastSuccess ? backup.lastSuccess.finishedAt : null,
    dayCloseToday
  };
}

module.exports = {
  checklist, setGoLiveMode,
  previewPrices, applyPrices, previewRanges, applyRanges,
  SAMPLE_PRICES_CSV, SAMPLE_RANGES_CSV,
  backupStatus, saveBackupConfig, runManualBackup, restoreTest,
  connectivity, parseCsv, getSetting, setSetting
};

async function runManualBackup(actor) { return runBackupKind(actor, 'manual'); }
async function runScheduledBackup() {
  const config = await backupConfig();
  if (!config.enabled) return { ok: false, skipped: 'disabled' };
  return runBackupKind({ id: 'system', name: 'Backup scheduler', role: 'admin' }, 'scheduled');
}
module.exports.runManualBackup = runManualBackup;
module.exports.runScheduledBackup = runScheduledBackup;
module.exports.backupConfig = backupConfig;

module.exports.snapshotToFile = snapshotToFile;
module.exports.defaultBackupDir = defaultBackupDir;
