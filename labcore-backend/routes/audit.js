// routes/audit.js
const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');

const router = express.Router();

/** GET /api/audit  — list newest first. Optional filters: ?from= &to= &by= &event= &q= &limit= */
router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { from, to, by, event, q } = req.query;
  const limit = Math.max(1, Math.min(Math.floor(Number(req.query.limit)) || 2000, 5000));

  const where = [];
  const args = [];
  if (from) { where.push('at >= ?'); args.push(from); }
  if (to)   { where.push('at <= ?'); args.push(to); }
  if (by)   { where.push('by_name = ?'); args.push(by); }
  if (event){ where.push('event = ?'); args.push(event); }
  if (q) {
    where.push(`(LOWER(note) LIKE ? OR LOWER(patient_name) LIKE ? OR LOWER(panel) LIKE ?)`);
    const like = '%' + String(q).toLowerCase().replace(/[\\%_]/g, c => '\\' + c) + '%';
    args.push(like, like, like);
  }
  const sql = `SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY at DESC, id DESC LIMIT ?`;
  args.push(limit);

  const rows = await db.prepare(sql).all(...args);

  res.json(rows.map(r => ({
    id: r.audit_id,
    event: r.event,
    at: r.at,
    by: r.by_name,
    role: r.role,
    roleLabel: r.role_label,
    entity: r.entity,
    entityId: r.entity_id,
    patientId: r.patient_id,
    patientName: r.patient_name,
    visitId: r.visit_id,
    specimenId: r.specimen_id,
    panel: r.panel,
    test: r.test,
    department: r.department,
    before: r.before_json ? JSON.parse(r.before_json) : null,
    after: r.after_json ? JSON.parse(r.after_json) : null,
    note: r.note,
    durationMs: r.duration_ms
  })));
});

/** POST /api/audit  — the frontend can push an audit event (mirrors lcAudit) */
// v8.9.52 allowlist audit: every frontend lcAudit/auditLog caller was
// checked against this list. Legitimate UI events (print/save/view a
// report or label, result-entry stage notes, ward/nursing entries,
// specimen receipt/rejection, patient merge/update, receipt printing)
// are allowed and stored namespaced as client.* so they can never
// masquerade as the server event of the same name. Sensitive events
// are deliberately NOT client-forgeable and are absent even though
// some frontend code still calls lcAudit with them (the server writes
// the real audit row itself): staff.* (created/updated/disabled/
// enabled/deleted/pin_reset), price.changed, session.login/logout,
// settings.updated/reset, ranges.seeded_urinalysis, and anything
// backup/security/refund/billing/deletion/permission shaped.
const CLIENT_AUDIT_EVENTS = new Set([
  'specimen.received', 'specimen.rejected', 'patient.updated', 'patient.merged',
  'patient.unmerged', 'vitals.recorded', 'care-plan.created', 'care-plan.evaluated',
  'care-plan.resolved', 'fluid.recorded', 'nursing-note.added', 'handover.saved',
  'receipt.printed', 'receipt.reprinted', 'admission.created', 'admission.discharged',
  'admission.transferred', 'ward-round.started', 'medication.prescribed',
  'medication.administered', 'report.link_opened', 'report.link_revoked',
  // v8.9.52: legitimate frontend callers that were silently dropped.
  'label.printed', 'attachment.print_preview',
  'report.printed', 'report.saved_pdf', 'report.saved_word',
  'report.viewed', 'report.sent',
  'result.draft', 'result.prelim', 'result.submitted', 'result.validated',
  'result.rejected', 'result.amended',
  'critical.acked', 'critical.manually_flagged', 'critical.manual_unflagged'
]);
router.post('/', requireAuth, async (req, res) => {
  const p = req.body || {};
  const event = String(p.event || '');
  // Clients may only record allowlisted UI events, namespaced as
  // client.* so they can never masquerade as server money/clinical/
  // security events (bill.paid, refund.completed, staff.deleted, ...).
  if (!CLIENT_AUDIT_EVENTS.has(event)) {
    return res.status(403).json({ error: 'audit_event_not_allowed' });
  }
  // Sanitise + cap everything the client supplies. Entity is a short
  // slug; IDs keep the characters real LabCore IDs use (result-entry
  // entityId is "<panel>@<visitId>", panels contain spaces/brackets);
  // anything with markup, quotes or control characters is dropped to
  // null rather than stored. The note keeps the existing 500-char
  // policy with control characters collapsed — and patientName,
  // panel/test, department, before/after snapshots and durationMs
  // from the client are ignored entirely, so no patient-sensitive
  // free text or forged snapshot enters the server audit log beyond
  // that capped note.
  const cleanEntity = v => (typeof v === 'string' &&
    /^[a-z][a-z0-9_-]{0,39}$/.test(v)) ? v : null;
  const cleanId = v => (typeof v === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9 .()_\/@:+#-]{0,127}$/.test(v)) ? v : null;
  const cleanRefId = v => (typeof v === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/.test(v)) ? v : null;
  const cleanNote = v => (typeof v === 'string'
    ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ')
        .trim().slice(0, 500) || null
    : null);
  await writeAudit(req, 'client.' + event, {
    entity: cleanEntity(p.entity),
    entityId: cleanId(p.entityId),
    patientId: cleanRefId(p.patientId),
    visitId: cleanRefId(p.visitId),
    specimenId: cleanRefId(p.specimenId),
    note: cleanNote(p.note)
  });
  res.json({ ok: true });
});

/** GET /api/audit/users — distinct names that have events */
router.get('/users', requireAuth, requireRole('admin'), async (req, res) => {
  const rows = await db.prepare('SELECT DISTINCT by_name FROM audit_log WHERE by_name IS NOT NULL ORDER BY by_name').all();
  res.json(rows.map(r => r.by_name));
});

// Exported for the regression test that scans frontend callers.
router.CLIENT_AUDIT_EVENTS = CLIENT_AUDIT_EVENTS;
module.exports = router;