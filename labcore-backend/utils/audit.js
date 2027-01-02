// labcore-backend/utils/audit.js
// Every important action writes one tamper-evident row here.
// v8: rows form a SHA-256 hash chain (prev_hash -> entry_hash), optionally
// HMAC-keyed with AUDIT_HMAC_KEY. Secrets/data-URLs are redacted before
// storage. Security-relevant events are projected into security_events
// for the admin security dashboard.
// Audit failures must NEVER break the clinical workflow — this file
// catches its own errors.
'use strict';

const crypto = require('crypto');
const { v4: uuid } = require('uuid');
const db = require('../db');

const MAX_JSON_CHARS = 8192;
const REDACT_KEY = /password|pin|token|secret|authorization|dataurl|recovery|otp|mfa/i;

function redact(value, depth = 0) {
  if (depth > 8 || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 100).map(v => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = REDACT_KEY.test(k) && v ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.startsWith('data:') && value.length > 128) {
    return value.slice(0, 64) + '…[data-url truncated]';
  }
  return value;
}

function trimJson(value) {
  if (value == null) return null;
  let str;
  try {
    str = typeof value === 'string' ? value : JSON.stringify(redact(value));
  } catch (_e) {
    return JSON.stringify({ _serializationFailed: true });
  }
  if (str.length > MAX_JSON_CHARS) {
    return JSON.stringify({ _truncated: true, preview: str.slice(0, MAX_JSON_CHARS) });
  }
  return str;
}

function canonical(row) {
  return [
    row.prev_hash || '', row.audit_id, row.event, row.at, row.staff_id || '',
    row.by_name, row.role, row.entity, row.entity_id, row.patient_id,
    row.visit_id, row.before_json || '', row.after_json || '', row.note, row.ip || ''
  ].join('|');
}
function entryHash(row) {
  const key = process.env.AUDIT_HMAC_KEY || '';
  if (key) return crypto.createHmac('sha256', key).update(canonical(row)).digest('hex');
  return crypto.createHash('sha256').update(canonical(row)).digest('hex');
}

// Serialize chain appends in-process so prev_hash is always the last row.
// (Single-instance assumption documented in SECURITY.md; PostgreSQL
// deployments running multiple app instances must set AUDIT_HMAC_KEY and
// verify the chain — forks are detectable, never silent.)
let chainQueue = Promise.resolve();

const SECURITY_KINDS = [
  [/^session\.login_failed|^session\.login_locked/, 'login_failure', 'warning'],
  [/^session\.login$/, 'login', 'info'],
  [/mfa|security_enrolled|password_changed|pin_reset/, 'credential_change', 'warning'],
  [/^staff\.(created|updated|disabled|enabled|deleted|employee_ids_renumbered)/, 'privilege_change', 'warning'],
  [/deletion|deleted/, 'deletion', 'warning'],
  [/refund|void/, 'refund', 'warning'],
  [/export/, 'export', 'info'],
  [/backup|factory_reset|restore/, 'backup', 'warning'],
  [/commission.*(paid|payout|rate)/, 'commission', 'info'],
  [/security\./, 'security', 'warning']
];
function securityKind(event) {
  for (const [re, kind, severity] of SECURITY_KINDS) {
    if (re.test(event)) return { kind, severity };
  }
  return null;
}

async function writeAuditNow(reqOrUser, event, payload) {
  payload = payload || {};
  let user = null;
  if (reqOrUser && reqOrUser.user) user = reqOrUser.user;
  else if (reqOrUser && reqOrUser.name) user = reqOrUser;

  const ip = reqOrUser && reqOrUser.ip ? String(reqOrUser.ip).slice(0, 64) : null;
  const row = {
    audit_id: 'AUD-' + uuid(),
    event: String(event || 'unknown.event').slice(0, 128),
    at: new Date().toISOString(),
    staff_id: (user && (user.id || user.staffId)) || null,
    by_name: (user && (user.name || user.label)) || 'Unknown',
    role: (user && (user.role || user.id)) || '',
    role_label: (user && user.label) || '',
    entity: String(payload.entity || '').slice(0, 128),
    entity_id: String(payload.entityId || '').slice(0, 256),
    patient_id: String(payload.patientId || '').slice(0, 128),
    patient_name: String(payload.patientName || '').slice(0, 256),
    visit_id: String(payload.visitId || '').slice(0, 128),
    specimen_id: String(payload.specimenId || '').slice(0, 128),
    panel: String(payload.panel || '').slice(0, 256),
    test: String(payload.test || '').slice(0, 256),
    department: String(payload.department || '').slice(0, 128),
    before_json: trimJson(payload.before),
    after_json: trimJson(payload.after),
    note: (payload.note == null ? '' : String(payload.note)).slice(0, 4000),
    duration_ms: Number.isFinite(payload.durationMs) ? payload.durationMs : null,
    ip
  };

  try {
    const last = await db.prepare(
      'SELECT entry_hash FROM audit_log WHERE entry_hash IS NOT NULL ORDER BY id DESC LIMIT 1'
    ).get();
    row.prev_hash = (last && last.entry_hash) || 'GENESIS';
    row.entry_hash = entryHash(row);
    await db.prepare(`
      INSERT INTO audit_log
        (audit_id, event, at, staff_id, by_name, role, role_label, entity, entity_id,
         patient_id, patient_name, visit_id, specimen_id, panel, test, department,
         before_json, after_json, note, duration_ms, prev_hash, entry_hash, ip)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      row.audit_id, row.event, row.at, row.staff_id, row.by_name, row.role, row.role_label,
      row.entity, row.entity_id, row.patient_id, row.patient_name, row.visit_id,
      row.specimen_id, row.panel, row.test, row.department,
      row.before_json, row.after_json, row.note, row.duration_ms,
      row.prev_hash, row.entry_hash, row.ip
    );
    const sec = securityKind(row.event);
    if (sec) {
      await db.prepare(`
        INSERT INTO security_events (id, at, kind, severity, staff_id, by_name, ip, detail)
        VALUES (?,?,?,?,?,?,?,?)
      `).run('SEC-' + uuid(), row.at, sec.kind, sec.severity, row.staff_id,
        row.by_name, row.ip, (row.event + ' ' + row.note).slice(0, 1000)).catch(() => {});
    }
    try { require('./telegram').notifyAuditEvent(row); } catch (_) {}
    return row;
  } catch (error) {
    console.warn('[audit] write failed:', error.message, '(event was:', event + ')');
    return null;
  }
}

function writeAudit(reqOrUser, event, payload) {
  const run = () => writeAuditNow(reqOrUser, event, payload);
  chainQueue = chainQueue.then(run, run);
  return chainQueue;
}

/** Verify the hash chain. Legacy pre-v8 rows (no entry_hash) are counted
 *  separately and are not part of the chain. */
async function verifyAuditChain(limit = 100000) {
  const rows = await db.prepare(
    'SELECT * FROM audit_log ORDER BY id ASC LIMIT ?'
  ).all(limit);
  let prev = 'GENESIS';
  let chained = 0;
  let legacy = 0;
  const broken = [];
  for (const r of rows) {
    if (!r.entry_hash) { legacy++; continue; }
    chained++;
    const expected = entryHash({
      prev_hash: r.prev_hash, audit_id: r.audit_id, event: r.event, at: r.at,
      staff_id: r.staff_id, by_name: r.by_name, role: r.role, entity: r.entity,
      entity_id: r.entity_id, patient_id: r.patient_id, visit_id: r.visit_id,
      before_json: r.before_json, after_json: r.after_json, note: r.note, ip: r.ip
    });
    if (r.prev_hash !== prev || expected !== r.entry_hash) {
      broken.push({ auditId: r.audit_id, event: r.event, at: r.at });
      if (broken.length >= 20) break;
    }
    prev = r.entry_hash;
  }
  return { ok: broken.length === 0, chained, legacy, broken, hmacKeyed: Boolean(process.env.AUDIT_HMAC_KEY) };
}

module.exports = { writeAudit, verifyAuditChain, redact };
