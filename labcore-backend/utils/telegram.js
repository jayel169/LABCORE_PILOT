'use strict';
/* v8.9.43 — private Telegram tracking bot (Jacob).
 * Env-gated and inactive until Jacob sets secrets himself in Render:
 *   TELEGRAM_BOT_TOKEN          (from BotFather; never in chat/files/logs)
 *   TELEGRAM_ALLOWED_CHAT_IDS   (comma list; only these chats get data)
 *   TELEGRAM_WEBHOOK_SECRET     (secret header Telegram sends back)
 *   TELEGRAM_ALERTS_ENABLED     (false = commands only, no push alerts)
 *   TELEGRAM_DAILY_SUMMARY_TIME (HH:MM Africa/Accra, default 20:00)
 *   TELEGRAM_ALERT_CATEGORIES   (optional comma list to limit categories)
 * Read-only: the bot never changes LabCore data and never sends patient
 * names/IDs/results/phone numbers — aggregate counts, money totals and
 * staff/security event types only. Sending is fire-and-forget with
 * timeout, per-minute cap and dedupe/cooldown, so a Telegram outage can
 * never break or slow LabCore. Token is never logged or echoed.
 */
const crypto = require('crypto');

let pkgVersion = '0.0.0';
try { pkgVersion = require('../../package.json').version || pkgVersion; } catch (_) {}
const startedAt = Date.now();
let fetchImpl = null; // test injection
const recentErrors = []; // {at, label} scrubbed, for /errors
const dedupe = new Map(); // key -> last sent ms
const failCounts = new Map(); // login failure buckets
let sentThisMinute = { minute: 0, count: 0 };
let dailyTimer = null;
let lastDailySent = '';

function config() {
  if (String(process.env.TELEGRAM_ALERTS_ENABLED || '').toLowerCase() === 'off') return null;
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const allowed = new Set(String(process.env.TELEGRAM_ALLOWED_CHAT_IDS || '')
    .split(',').map(s => s.trim()).filter(Boolean));
  return {
    token,
    allowed,
    webhookSecret: String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim(),
    alertsEnabled: String(process.env.TELEGRAM_ALERTS_ENABLED || 'true').toLowerCase() !== 'false',
    dailyTime: /^\d{2}:\d{2}$/.test(process.env.TELEGRAM_DAILY_SUMMARY_TIME || '')
      ? process.env.TELEGRAM_DAILY_SUMMARY_TIME : '20:00',
    categories: String(process.env.TELEGRAM_ALERT_CATEGORIES || '')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  };
}
function isEnabled() { return Boolean(config()); }
function status() {
  const cfg = config();
  return {
    enabled: Boolean(cfg),
    alertsEnabled: cfg ? cfg.alertsEnabled : false,
    allowedChats: cfg ? cfg.allowed.size : 0,
    webhookSecretSet: cfg ? Boolean(cfg.webhookSecret) : false,
    dailySummaryTime: cfg ? cfg.dailyTime : null,
    version: pkgVersion
  };
}
function scrub(value) {
  try { return require('./sentry')._test.scrub(value); }
  catch (_) { return String(value == null ? '' : value).slice(0, 500); }
}
function accraNow() {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Accra', day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(new Date()) + ' (Accra)';
}
function accraDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra' }).format(d);
}
function money(n) { return 'GH₵' + Number(n || 0).toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

async function sendMessage(chatId, text) {
  const cfg = config();
  if (!cfg || !cfg.allowed.has(String(chatId))) return { sent: false, reason: 'not_allowed' };
  const minute = Math.floor(Date.now() / 60000);
  if (sentThisMinute.minute !== minute) sentThisMinute = { minute, count: 0 };
  if (sentThisMinute.count >= 20) return { sent: false, reason: 'rate_cap' };
  sentThisMinute.count++;
  const doFetch = fetchImpl || global.fetch;
  if (!doFetch) return { sent: false, reason: 'no_fetch' };
  try {
    const res = await doFetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: String(chatId), text: String(text).slice(0, 3900), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(5000)
    });
    return { sent: Boolean(res && res.ok), status: res && res.status };
  } catch (_) {
    return { sent: false, reason: 'network' }; // never log token/url
  }
}

/* Push alert to every allowlisted chat. Fire-and-forget. */
function notify(text, opts = {}) {
  const cfg = config();
  if (!cfg || !cfg.alertsEnabled || cfg.allowed.size === 0) return Promise.resolve({ sent: false, reason: 'disabled' });
  const category = String(opts.category || 'general').toLowerCase();
  if (cfg.categories.length && !cfg.categories.includes(category)) {
    return Promise.resolve({ sent: false, reason: 'category_off' });
  }
  const key = opts.dedupeKey || (category + ':' + String(text).slice(0, 120));
  const cooldown = opts.cooldownMs == null ? 10 * 60 * 1000 : opts.cooldownMs;
  const last = dedupe.get(key) || 0;
  if (Date.now() - last < cooldown) return Promise.resolve({ sent: false, reason: 'deduped' });
  dedupe.set(key, Date.now());
  const msg = scrub(text);
  return Promise.all([...cfg.allowed].map(id => sendMessage(id, msg)))
    .then(r => ({ sent: r.some(x => x.sent) }))
    .catch(() => ({ sent: false, reason: 'network' }));
}

function recordError(label) {
  recentErrors.unshift({ at: new Date().toISOString(), label: scrub(label).slice(0, 200) });
  if (recentErrors.length > 20) recentErrors.length = 20;
}
function notifyError(label, category = 'errors') {
  recordError(label);
  return notify(`⚠️ LabCore error\n${scrub(label).slice(0, 300)}\n${accraNow()} · v${pkgVersion}`,
    { category, dedupeKey: 'error:' + scrub(label).slice(0, 80), cooldownMs: 30 * 60 * 1000 });
}

/* Classify an audit row into an alert, or null. Staff display name is
 * included for accountability; patient identifiers never are. */
function classifyAudit(row) {
  const e = String(row.event || '');
  const who = scrub(row.by_name || 'Unknown').slice(0, 60);
  const role = scrub(row.role || '').slice(0, 40);
  const by = who + (role ? ` (${role})` : '');
  if (/^session\.login_locked/.test(e)) return { category: 'security', text: `🔒 LabCore account locked after failed logins\nBy: ${by}\n${accraNow()}` };
  if (/^session\.login_failed/.test(e)) {
    const bucket = String(row.staff_id || row.by_name || row.ip || 'unknown');
    const now = Date.now();
    const rec = (failCounts.get(bucket) || []).filter(t => now - t < 10 * 60 * 1000);
    rec.push(now); failCounts.set(bucket, rec);
    if (rec.length === 5) return { category: 'security', text: `⚠️ Repeated failed LabCore logins (5 in 10 minutes)\nAccount: ${by}\n${accraNow()}` };
    return null;
  }
  if (/^staff\.(created|updated|disabled|enabled|deleted|pin_reset|ownership_transferred|sidebar_permissions_updated)/.test(e) ||
      /^custom_role/.test(e) || /^custom_roles/.test(e)) {
    return { category: 'security', text: `👤 LabCore staff/role change: ${e}\nBy: ${by}\n${accraNow()}` };
  }
  if (/deletion\.request\.approved|system\.patient_clear_completed|system\.factory_reset$/.test(e)) {
    return { category: 'security', text: `🗑️ LabCore deletion approved/completed: ${e}\nBy: ${by}\n${accraNow()}` };
  }
  if (/^refund\.(approved|completed)|cancel_refund/.test(e)) {
    return { category: 'money', text: `↩️ LabCore refund: ${e}\nBy: ${by}\n${accraNow()}` };
  }
  if (/^export\.large/.test(e)) {
    return { category: 'security', text: `📤 Large LabCore export\nBy: ${by}\n${accraNow()}` };
  }
  if (/^backup\.(downloaded|download_failed|restore_test)/.test(e)) {
    return { category: 'backup', text: `💾 LabCore backup event: ${e}\nBy: ${by}\n${accraNow()}` };
  }
  if (/^commission\.payout_recorded/.test(e)) {
    return { category: 'money', text: `💸 Doctor commission payout recorded\nBy: ${by}\n${accraNow()}` };
  }
  if (/^security\.(sessions_revoked|mfa_disabled|owner_override|sole_admin_override)/.test(e)) {
    return { category: 'security', text: `🛡️ LabCore security event: ${e}\nBy: ${by}\n${accraNow()}` };
  }
  if (/^day_close\.(signed_off|overlap_override)$/.test(e)) {
    let after = {};
    try { after = JSON.parse(row.after_json || '{}') || {}; } catch (_) {}
    const sum = obj => Object.values(obj || {}).reduce((s, v) => s + (Number(v) || 0), 0);
    const expected = sum(after.expected), counted = sum(after.counted);
    return { category: 'money', text:
      `🧾 Shift close signed off: ${scrub(after.collectorName || who).slice(0, 60)}\n` +
      `Period: ${String(after.periodStart || '').slice(0, 16).replace('T', ' ')} → ` +
      `${String(after.periodEnd || '').slice(0, 16).replace('T', ' ')} (Africa/Accra)\n` +
      `Expected ${money(expected)} · Counted ${money(counted)} · Variance ${money(counted - expected)}\n` +
      `Signed by: ${by}\n${accraNow()}` };
  }
  if (/^day_close\.reopened/.test(e)) {
    return { category: 'money', text: `🧾 Shift Close reopened\nBy: ${by}\n${accraNow()}` };
  }
  return null;
}
function notifyAuditEvent(row) {
  try {
    const alert = classifyAudit(row || {});
    if (!alert) return Promise.resolve({ sent: false, reason: 'not_alertable' });
    return notify(alert.text, { category: alert.category, dedupeKey: 'audit:' + row.event + ':' + (row.staff_id || row.by_name || ''), cooldownMs: 60 * 1000 });
  } catch (_) { return Promise.resolve({ sent: false, reason: 'error' }); }
}

/* ---------- aggregate summaries (counts/totals only) ---------- */
async function q(sql, params = []) {
  try {
    const db = require('../db');
    const row = await db.prepare(sql).get(...params);
    return row || {};
  } catch (_) { return {}; }
}
async function qAll(sql, params = []) {
  try {
    const db = require('../db');
    return await db.prepare(sql).all(...params) || [];
  } catch (_) { return []; }
}
const num = v => Number(v || 0);

async function todaySummary() {
  const today = accraDate();
  const visits = await q("SELECT COUNT(*) AS n, COUNT(DISTINCT patient_id) AS p FROM encounters WHERE substr(created_at,1,10)=? AND deleted_at IS NULL", [today]);
  const lab = await q("SELECT COUNT(*) AS n FROM orders WHERE type='Laboratory' AND substr(ordered_at,1,10)=?", [today]);
  const xray = await q("SELECT COUNT(*) AS n FROM imaging_studies WHERE modality IN ('XR','CT','MRI','MG','FL') AND substr(created_at,1,10)=?", [today]).catch(() => ({}));
  const scan = await q("SELECT COUNT(*) AS n FROM imaging_studies WHERE modality='US' AND substr(created_at,1,10)=?", [today]).catch(() => ({}));
  const awaitingSpecimen = await q("SELECT COUNT(*) AS n FROM orders WHERE type='Laboratory' AND (specimen_id IS NULL OR specimen_id='') AND COALESCE(result_status,'') NOT IN ('Validated','Delivered','Cancelled') AND substr(ordered_at,1,10)>=?", [accraDate(-7)]);
  const awaitingValidation = await q("SELECT COUNT(*) AS n FROM orders WHERE type='Laboratory' AND entered_at IS NOT NULL AND validated_at IS NULL AND COALESCE(result_status,'') NOT IN ('Validated','Delivered','Cancelled')");
  const validated = await q("SELECT COUNT(*) AS n FROM orders WHERE substr(validated_at,1,10)=?", [today]);
  const pay = await q(`SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS total,
      COALESCE(SUM(refunded_amount),0) AS refunded, COALESCE(SUM(reversed_amount),0) AS reversed
    FROM billing_payments WHERE status='successful' AND substr(COALESCE(received_at,created_at),1,10)=?`, [today]);
  const collectors = await qAll(`SELECT COALESCE(received_by,'Unknown') AS name, COALESCE(SUM(amount),0) AS total
    FROM billing_payments WHERE status='successful' AND substr(COALESCE(received_at,created_at),1,10)=?
    GROUP BY received_by ORDER BY total DESC LIMIT 8`, [today]);
  const refunds = await q("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS total FROM refund_requests WHERE status IN ('approved','completed') AND substr(COALESCE(completed_at,reviewed_at,created_at),1,10)=?", [today]);
  const closes = await q("SELECT COUNT(*) AS n FROM day_closes WHERE substr(created_at,1,10)=? AND status='closed'", [today]);
  const security = await q("SELECT COUNT(*) AS n FROM security_events WHERE substr(at,1,10)=? AND severity IN ('warning','critical')", [today]);
  const backup = await q("SELECT status, kind, finished_at FROM backup_runs ORDER BY started_at DESC LIMIT 1");
  const net = num(pay.total) - num(pay.refunded) - num(pay.reversed);
  const lines = [
    `📊 LabCore today — ${today} (${accraNow()})`,
    `Visits: ${num(visits.n)} · Patients seen: ${num(visits.p)}`,
    `Requests: Lab ${num(lab.n)} · X-ray ${num(xray.n)} · Scan ${num(scan.n)}`,
    `Awaiting specimen (7d): ${num(awaitingSpecimen.n)} · Awaiting validation: ${num(awaitingValidation.n)} · Validated today: ${num(validated.n)}`,
    `Collected: ${money(pay.total)} (${num(pay.n)} payments) · Refunds: ${money(refunds.total)} (${num(refunds.n)}) · Net: ${money(net)}`
  ];
  if (collectors.length) {
    lines.push('Collected by: ' + collectors.map(c => `${scrub(c.name).slice(0, 30)} ${money(c.total)}`).join(' · '));
  }
  lines.push(`Shift closes today: ${num(closes.n)} · Security warnings: ${num(security.n)}`);
  lines.push(backup.status
    ? `Last backup: ${backup.status} (${backup.kind || 'scheduled'}) ${String(backup.finished_at || '').slice(0, 16).replace('T', ' ')}`
    : 'Last backup: none recorded');
  return lines.join('\n');
}

async function commandReply(command) {
  const cmd = String(command || '').trim().split(/\s+/)[0].toLowerCase().replace(/@\w+$/, '');
  if (cmd === '/start' || cmd === '/help') {
    return ['🤖 LabCore tracking bot (read-only)',
      '/status — site, version, database, uptime',
      '/today — today\'s counts and money totals',
      '/security — security warnings today',
      '/backups — last backup runs',
      '/errors — recent server errors (scrubbed)',
      '/users — active sessions by role',
      '/shifts — shift closes today',
      'No patient names or results are ever sent here.'].join('\n');
  }
  if (cmd === '/status') {
    let dbOk = false;
    try { await require('../db').prepare('SELECT 1 AS ok').get(); dbOk = true; } catch (_) {}
    const upMin = Math.floor((Date.now() - startedAt) / 60000);
    return `✅ LabCore v${pkgVersion}\nDatabase: ${dbOk ? 'OK' : 'UNREACHABLE'}\nUptime: ${Math.floor(upMin / 60)}h ${upMin % 60}m\n${accraNow()}`;
  }
  if (cmd === '/today') return todaySummary();
  if (cmd === '/security') {
    const today = accraDate();
    const rows = await qAll(`SELECT kind, severity, COUNT(*) AS n FROM security_events
      WHERE substr(at,1,10)=? GROUP BY kind, severity ORDER BY n DESC LIMIT 10`, [today]);
    if (!rows.length) return `🛡️ No security events today (${today}).`;
    return '🛡️ Security today\n' + rows.map(r => `${r.kind} (${r.severity}): ${r.n}`).join('\n');
  }
  if (cmd === '/backups') {
    const rows = await qAll('SELECT kind, status, started_at, finished_at FROM backup_runs ORDER BY started_at DESC LIMIT 5');
    let head = '';
    try {
      const st = await require('./offsite-backup').monitoringStatus();
      head = 'Off-site (R2): ' + (st.databaseBackup.offsiteConfigured ? 'configured' : 'NOT configured yet') +
        ' · stale: ' + (st.databaseBackup.offsiteStale ? 'YES' : 'no') +
        '\nNext run: ' + st.schedule.nextRunAt.slice(0, 16).replace('T', ' ') + ' Africa/Accra' +
        '\nSentry: ' + (st.monitoring.sentryConfigured ? 'configured' : 'not configured') + '\n';
    } catch (_) {}
    if (!rows.length) return '💾 ' + head + 'No backup runs recorded yet.';
    return '💾 Backups\n' + head + rows.map(r =>
      `${r.status} · ${r.kind} · ${String(r.finished_at || r.started_at || '').slice(0, 16).replace('T', ' ')}`).join('\n');
  }
  if (cmd === '/errors') {
    if (!recentErrors.length) return '✅ No server errors recorded since last restart.';
    return '⚠️ Recent errors (scrubbed)\n' + recentErrors.slice(0, 8)
      .map(e => `${e.at.slice(11, 16)} ${e.label}`).join('\n');
  }
  if (cmd === '/users') {
    const rows = await qAll(`SELECT COALESCE(s.role,'unknown') AS role, COUNT(*) AS n
      FROM sessions se LEFT JOIN staff s ON s.id = se.staff_id
      WHERE COALESCE(se.revoked,0)=0 AND se.expires_at > ? GROUP BY s.role ORDER BY n DESC`,
      [new Date().toISOString()]);
    const total = rows.reduce((a, r) => a + num(r.n), 0);
    return `👥 Active sessions: ${total}` +
      (rows.length ? '\n' + rows.map(r => `${r.role}: ${r.n}`).join('\n') : '');
  }
  if (cmd === '/shifts') {
    const today = accraDate();
    const rows = await qAll(`SELECT COALESCE(collector_name, signed_by_name, 'Facility') AS name, status, COUNT(*) AS n
      FROM day_closes WHERE substr(created_at,1,10)=? GROUP BY name, status ORDER BY n DESC LIMIT 10`, [today]);
    if (!rows.length) return `🧾 No shift closes today (${today}) yet.`;
    return '🧾 Shift closes today\n' + rows.map(r => `${scrub(r.name).slice(0, 40)} · ${r.status}: ${r.n}`).join('\n');
  }
  return 'Unknown command. Send /help.';
}

/* Webhook update handler. Returns {status, body} for the route.
 * Unknown chats receive a generic refusal with no LabCore data. */
async function handleUpdate(update, secretHeader) {
  const cfg = config();
  if (!cfg) return { status: 503, body: { ok: false, error: 'telegram_not_configured' } };
  if (cfg.webhookSecret) {
    const given = String(secretHeader || '');
    const a = Buffer.from(given); const b = Buffer.from(cfg.webhookSecret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { status: 401, body: { ok: false, error: 'bad_secret' } };
    }
  }
  const msg = update && (update.message || update.edited_message);
  const chatId = msg && msg.chat && msg.chat.id;
  const text = msg && typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!chatId || !text) return { status: 200, body: { ok: true, ignored: true } };
  if (!cfg.allowed.has(String(chatId))) {
    // Generic refusal only — no data, no chat-id echo beyond their own.
    const doFetch = fetchImpl || global.fetch;
    if (doFetch) {
      try {
        await doFetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: String(chatId), text: 'This bot is private.' }),
          signal: AbortSignal.timeout(5000)
        });
      } catch (_) {}
    }
    return { status: 200, body: { ok: true, refused: true } };
  }
  try {
    const { writeAudit } = require('./audit');
    writeAudit({ name: 'Telegram bot', role: 'system' }, 'telegram.command',
      { entity: 'telegram', note: 'Command: ' + text.split(/\s+/)[0].slice(0, 32) });
  } catch (_) {}
  const reply = await commandReply(text);
  await sendMessage(chatId, reply);
  return { status: 200, body: { ok: true } };
}

/* Daily summary at configured Accra time; checked every minute. */
function startDailySummary() {
  if (dailyTimer) return;
  dailyTimer = setInterval(async () => {
    try {
      const cfg = config();
      if (!cfg || !cfg.alertsEnabled) return;
      const now = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Africa/Accra', hour: '2-digit', minute: '2-digit', hour12: false
      }).format(new Date());
      const today = accraDate();
      if (now === cfg.dailyTime && lastDailySent !== today) {
        lastDailySent = today;
        await notify(await todaySummary(), { category: 'daily', dedupeKey: 'daily:' + today, cooldownMs: 23 * 3600000 });
      }
    } catch (_) { /* never break the server */ }
  }, 60000);
  if (dailyTimer.unref) dailyTimer.unref();
}

module.exports = {
  config, isEnabled, status, notify, notifyError, notifyAuditEvent,
  classifyAudit, commandReply, todaySummary, handleUpdate,
  startDailySummary, sendMessage, scrub,
  _test: {
    setFetch(fn) { fetchImpl = fn; },
    reset() { dedupe.clear(); failCounts.clear(); recentErrors.length = 0; sentThisMinute = { minute: 0, count: 0 }; }
  }
};
