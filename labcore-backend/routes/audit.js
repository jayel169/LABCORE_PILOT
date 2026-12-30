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
const CLIENT_AUDIT_EVENTS = new Set([
  'specimen.received', 'specimen.rejected', 'patient.updated', 'patient.merged',
  'patient.unmerged', 'vitals.recorded', 'care-plan.created', 'care-plan.evaluated',
  'care-plan.resolved', 'fluid.recorded', 'nursing-note.added', 'handover.saved',
  'receipt.printed', 'receipt.reprinted', 'admission.created', 'admission.discharged',
  'admission.transferred', 'ward-round.started', 'medication.prescribed',
  'medication.administered', 'report.link_opened', 'report.link_revoked',
  'ranges.seeded_urinalysis', 'settings.updated', 'settings.reset'
]);
router.post('/', requireAuth, async (req, res) => {
  const p = req.body || {};
  const event = String(p.event || '');
  // v8: clients may only record allowlisted UI events, namespaced as
  // client.* so they can never masquerade as server money/clinical events
  // (bill.paid, refund.completed, patient.registered, ...).
  if (!CLIENT_AUDIT_EVENTS.has(event)) {
    return res.status(403).json({ error: 'audit_event_not_allowed' });
  }
  const cleanId = v => (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9 .()_\/-]{0,127}$/.test(v)) ? v : null;
  await writeAudit(req, 'client.' + event, {
    entity: typeof p.entity === 'string' ? p.entity.slice(0, 40) : null,
    entityId: cleanId(p.entityId),
    patientId: cleanId(p.patientId),
    visitId: cleanId(p.visitId),
    specimenId: cleanId(p.specimenId),
    note: typeof p.note === 'string' ? p.note.slice(0, 500) : null
  });
  res.json({ ok: true });
});

/** GET /api/audit/users — distinct names that have events */
router.get('/users', requireAuth, requireRole('admin'), async (req, res) => {
  const rows = await db.prepare('SELECT DISTINCT by_name FROM audit_log WHERE by_name IS NOT NULL ORDER BY by_name').all();
  res.json(rows.map(r => r.by_name));
});

module.exports = router;