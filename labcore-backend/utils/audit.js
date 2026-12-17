// labcore-backend/utils/audit.js
// Every important action (login, result validation, billing, etc.) writes one row here.
// Audit failures must NEVER break the clinical workflow — this file catches its own errors.
'use strict';

const { v4: uuid } = require('uuid');
const db = require('../db');

// Trim very large JSON blobs so the audit table doesn't grow unbounded.
// (e.g. order.attachments contains base64 image data — we don't store that in audit.)
const MAX_JSON_CHARS = 8192;

function trimJson(value) {
  if (value == null) return null;
  let str;
  try {
    str = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (_e) {
    return JSON.stringify({ _serializationFailed: true });
  }
  if (str.length > MAX_JSON_CHARS) {
    return JSON.stringify({ _truncated: true, preview: str.slice(0, MAX_JSON_CHARS) });
  }
  return str;
}

/**
 * writeAudit(reqOrUser, event, payload)
 *
 * Accepts EITHER a real Express request with req.user set
 * OR a plain object { user: { name, role, roleLabel } } (used by login-failure paths
 *   where there is no authenticated session yet).
 *
 * Returns a promise that resolves to the audit row, or rejects only if the DB
 * itself is unavailable (which the caller should still tolerate).
 */
async function writeAudit(reqOrUser, event, payload) {
  payload = payload || {};

  // Resolve the actor.
  let user = null;
  if (reqOrUser && reqOrUser.user) user = reqOrUser.user;
  else if (reqOrUser && reqOrUser.name) user = reqOrUser; // already a plain user object

  const actorName = (user && (user.name || user.label)) || 'Unknown';
  const actorRole = (user && (user.role || user.id)) || '';
  const actorRoleLabel = (user && user.label) || '';
  const actorId = user && (user.id || user.staffId) || null;

  const row = {
    audit_id: 'AUD-' + uuid(),
    event: String(event || 'unknown.event'),
    at: new Date().toISOString(),
    staff_id: actorId,
    by_name: actorName,
    role: actorRole,
    role_label: actorRoleLabel,
    entity: payload.entity || '',
    entity_id: payload.entityId || '',
    patient_id: payload.patientId || '',
    patient_name: payload.patientName || '',
    visit_id: payload.visitId || '',
    specimen_id: payload.specimenId || '',
    panel: payload.panel || '',
    test: payload.test || '',
    department: payload.department || '',
    before_json: trimJson(payload.before),
    after_json: trimJson(payload.after),
    note: (payload.note == null ? '' : String(payload.note)).slice(0, 4000),
    duration_ms: Number.isFinite(payload.durationMs) ? payload.durationMs : null
  };

  try {
    await db.prepare(`
      INSERT INTO audit_log
        (audit_id, event, at, staff_id, by_name, role, role_label, entity, entity_id,
         patient_id, patient_name, visit_id, specimen_id, panel, test, department,
         before_json, after_json, note, duration_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      row.audit_id, row.event, row.at, row.staff_id, row.by_name, row.role, row.role_label,
      row.entity, row.entity_id, row.patient_id, row.patient_name, row.visit_id,
      row.specimen_id, row.panel, row.test, row.department,
      row.before_json, row.after_json, row.note, row.duration_ms
    );
    return row;
  } catch (error) {
    // Do NOT rethrow — audit failure must not break clinical operations.
    console.warn('[audit] write failed:', error.message, '(event was:', event + ')');
    return null;
  }
}

module.exports = { writeAudit };