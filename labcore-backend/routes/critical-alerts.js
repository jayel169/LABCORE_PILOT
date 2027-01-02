const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');

const router = express.Router();
const LAB_ROLES = ['admin', 'scientist', 'lab_manager'];
const DEFAULT_ESCALATION_MINUTES = 15;
async function escalationMinutes() {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
    const n = Number(row && row.value ? JSON.parse(row.value).critEscalationMinutes : 0);
    return Number.isFinite(n) && n >= 5 ? n : DEFAULT_ESCALATION_MINUTES;
  } catch (e) { return DEFAULT_ESCALATION_MINUTES; }
}
router.use(requireAuth, requireRole('admin', 'scientist', 'doctor'));

async function notifyOverdueAlerts() {
  const ESCALATION_MINUTES = await escalationMinutes();
  const now = new Date();
  const nowIso = now.toISOString();
  const escalated = [];
  await db.exec('BEGIN IMMEDIATE');
  try {
    const alerts = await db.prepare(`
      SELECT * FROM critical_alerts
      WHERE is_active = 1 AND status NOT IN ('acknowledged', 'prompted') AND escalation_notified_at IS NULL
      ORDER BY created_at ASC
      LIMIT 500
    `).all();
    const recipients = await db.prepare(`
      SELECT id, name, role
      FROM staff
      WHERE status = 'active' AND role IN ('admin', 'scientist', 'lab_manager', 'doctor')
      ORDER BY role, name
    `).all();
    const doctors = new Map(recipients.filter((staff) => staff.role === 'doctor')
      .map((staff) => [staff.id, staff]));
    const labStaff = recipients.filter((staff) => LAB_ROLES.includes(staff.role));

    for (const alert of alerts) {
      const ageMinutes = (now.getTime() - Date.parse(alert.created_at)) / 60000;
      if (!Number.isFinite(ageMinutes) || ageMinutes < ESCALATION_MINUTES) continue;

      const targets = new Map();
      const clinician = doctors.get(alert.requesting_staff_id);
      if (clinician) targets.set(clinician.id, clinician);
      labStaff.forEach((staff) => targets.set(staff.id, staff));
      if (!targets.size) continue;

      const result = await db.prepare(`
        UPDATE critical_alerts
        SET escalation_notified_at = ?
        WHERE id = ? AND is_active = 1 AND status NOT IN ('acknowledged', 'prompted') AND escalation_notified_at IS NULL
      `).run(nowIso, alert.id);
      if (!result.changes) continue;

      for (const staff of targets.values()) {
        await db.prepare(`
          INSERT INTO notifications (
            id, staff_id, staff_name, kind, type, title, body, link, icon, read, at, meta_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        `).run(
          'NOTIF-' + crypto.randomUUID(),
          staff.id,
          staff.name,
          'critical_alert_escalation',
          'critical',
          'Critical result awaiting acknowledgement',
          alert.patient_name + ': ' + alert.test + ' ' + alert.result_value +
            (alert.result_unit ? ' ' + alert.result_unit : '') + ' remains unacknowledged.',
          '/critical-followup.html',
          '⚠',
          nowIso,
          JSON.stringify({ alertId: alert.id, visitId: alert.visit_id, staffId: staff.id })
        );
      }
      escalated.push(alert);
    }
    await db.exec('COMMIT');
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (rollbackError) {}
    throw error;
  }

  for (const alert of escalated) {
    await writeAudit({ user: { name: 'LabCore', role: 'system' } }, 'critical.alert.escalated', {
      entity: 'critical_alert',
      entityId: alert.id,
      patientId: alert.patient_id,
      patientName: alert.patient_name,
      visitId: alert.visit_id,
      specimenId: alert.specimen_id,
      panel: alert.panel,
      test: alert.test,
      after: { escalationNotifiedAt: nowIso },
      note: 'Overdue alert notification sent after ' + ESCALATION_MINUTES + ' minutes'
    });
  }
}

function rowToAlert(row) {
  const ageMinutes = Math.max(0, Math.floor((Date.now() - Date.parse(row.created_at)) / 60000));
  return {
    id: row.id,
    patientId: row.patient_id,
    patientName: row.patient_name,
    visitId: row.visit_id,
    specimenId: row.specimen_id,
    panel: row.panel,
    test: row.test,
    value: row.result_value,
    unit: row.result_unit,
    flag: row.result_flag,
    reason: row.critical_reason || '',
    requestingStaffId: row.requesting_staff_id,
    requestingName: row.requesting_name || '',
    createdAt: row.created_at,
    status: row.is_active === 0 ? 'superseded' : row.status,
    ageMinutes,
    overdue: row.is_active === 1 && row.status !== 'acknowledged' && row.status !== 'prompted' && ageMinutes >= 15,
    acknowledged: row.status === 'acknowledged' || row.status === 'prompted',
    escalationNotifiedAt: row.escalation_notified_at,
    escalationLevel: Number(row.escalation_level) || 0,
    nextEscalationAt: row.next_escalation_at || null,
    escalatedTo: row.escalated_to || null,
    acknowledgedAt: row.acknowledged_at,
    acknowledgedBy: row.acknowledged_by,
    acknowledgementNote: row.acknowledgement_note || '',
    supersededAt: row.superseded_at,
    supersededBy: row.superseded_by,
    supersededReason: row.superseded_reason || '',
    contactedAt: row.contacted_at,
    contactedBy: row.contacted_by,
    contactMethod: row.contact_method,
    contactNote: row.contact_note
  };
}

router.get('/', async (req, res) => {
  try { await require('../utils/critical-alerts').healLabAcknowledgedAlerts(); } catch (e) {}
  await notifyOverdueAlerts();
  // v7: multi-level escalation sweep (utils/labpower) — level/timers/contacts
  // from facility settings; acknowledgement stops further escalation.
  try { await require('../utils/labpower').runEscalationSweep(); } catch (e) {
    console.error('[critical-alerts] escalation sweep failed:', e.message);
  }
  const isLab = LAB_ROLES.includes(req.user.role);
  const rows = isLab
    ? await db.prepare(`
      SELECT * FROM critical_alerts
      ORDER BY CASE
        WHEN is_active=1 AND status='pending' THEN 0
        WHEN is_active=1 AND status='unassigned' THEN 1
        WHEN is_active=1 AND status='prompted' THEN 2
        WHEN is_active=1 AND status='acknowledged' THEN 3
        ELSE 4
      END, created_at DESC
      LIMIT 500
    `).all()
    : await db.prepare(`
      SELECT * FROM critical_alerts
      WHERE requesting_staff_id=?
      ORDER BY CASE WHEN is_active=1 THEN 0 ELSE 1 END, created_at DESC
      LIMIT 300
    `).all(req.user.id);
  res.json(rows.map(rowToAlert));
});

router.get('/summary', async (req, res) => {
  try { await require('../utils/critical-alerts').healLabAcknowledgedAlerts(); } catch (e) {}
  const isLab = LAB_ROLES.includes(req.user.role);
  const where = isLab ? '' : ' AND requesting_staff_id = ?';
  const params = isLab ? [] : [req.user.id];
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const pending = await db.prepare(
    `SELECT COUNT(*) AS count FROM critical_alerts WHERE is_active = 1 AND status NOT IN ('acknowledged', 'prompted')${where}`
  ).get(...params);
  const recent = await db.prepare(
    `SELECT COUNT(*) AS count FROM critical_alerts WHERE created_at >= ?${where}`
  ).get(cutoff, ...params);
  res.json({
    unacknowledged: Number(pending.count) || 0,
    raisedLast24h: Number(recent.count) || 0
  });
});

router.get('/clinicians', requireRole(...LAB_ROLES), async (req, res) => {
  const clinicians = await db.prepare(
    "SELECT id, name, department FROM staff WHERE role='doctor' AND status='active' ORDER BY name"
  ).all();
  res.json(clinicians);
});

router.post('/:id/assign', requireRole(...LAB_ROLES), async (req, res) => {
  const alert = await db.prepare('SELECT * FROM critical_alerts WHERE id=?').get(req.params.id);
  if (!alert) return res.status(404).json({ error: 'critical_alert_not_found' });
  if (alert.is_active === 0) return res.status(409).json({ error: 'critical_alert_superseded' });
  if (alert.status === 'acknowledged') return res.status(409).json({ error: 'alert_already_acknowledged' });
  const clinician = await db.prepare(
    "SELECT id, name FROM staff WHERE id=? AND role='doctor' AND status='active'"
  ).get((req.body || {}).staffId);
  if (!clinician) return res.status(400).json({ error: 'active_clinician_required' });
  if (alert.requesting_staff_id === clinician.id) {
    return res.status(409).json({ error: 'alert_already_assigned_to_clinician' });
  }
  await db.prepare(`
    UPDATE critical_alerts
    SET requesting_staff_id=?, requesting_name=?, status='pending',
        escalation_notified_at=NULL, escalation_level=0, next_escalation_at=NULL,
        escalated_to=NULL, contacted_at=NULL, contacted_by=NULL,
        contact_method=NULL, contact_note=NULL
    WHERE id=?
  `)
    .run(clinician.id, clinician.name, alert.id);
  await writeAudit(req, 'critical.alert.assigned', {
    entity: 'critical_alert', entityId: alert.id, patientId: alert.patient_id,
    patientName: alert.patient_name, visitId: alert.visit_id, panel: alert.panel, test: alert.test,
    before: { requestingStaffId: alert.requesting_staff_id, status: alert.status },
    after: { requestingStaffId: clinician.id, status: 'pending' },
    note: 'Assigned to ' + clinician.name
  });
  res.json({ ok: true });
});

router.post('/:id/contact', requireRole(...LAB_ROLES), async (req, res) => {
  const alert = await db.prepare('SELECT * FROM critical_alerts WHERE id=?').get(req.params.id);
  if (!alert) return res.status(404).json({ error: 'critical_alert_not_found' });
  if (alert.is_active === 0) return res.status(409).json({ error: 'critical_alert_superseded' });
  if (alert.status === 'acknowledged') return res.status(409).json({ error: 'alert_already_acknowledged' });
  const method = String((req.body || {}).method || '').trim();
  let note = String((req.body || {}).note || '').trim().slice(0, 1000);
  if (!['phone', 'in_person', 'other', 'prompted_officer'].includes(method)) {
    return res.status(400).json({ error: 'invalid_contact_method' });
  }
  if (method === 'prompted_officer' && !note) {
    note = 'Requesting officer was prompted about the critical result';
  }
  if (method !== 'prompted_officer' && !note) {
    return res.status(400).json({ error: 'contact_method_and_note_required' });
  }
  const at = new Date().toISOString();
  await db.prepare('UPDATE critical_alerts SET contacted_at=?, contacted_by=?, contact_method=?, contact_note=? WHERE id=?')
    .run(at, req.user.name, method, note, alert.id);
  if (method === 'prompted_officer') {
    // v8.9.21: officer prompted = acknowledged for every count/banner.
    await db.prepare(`UPDATE critical_alerts SET status='prompted',
      acknowledged_at=?, acknowledged_by=?, acknowledgement_note=?,
      next_escalation_at=NULL WHERE id=?`)
      .run(at, req.user.name, 'Requesting officer prompted: ' + note, alert.id);
  }
  await writeAudit(req, 'critical.clinician.contacted', {
    entity: 'critical_alert', entityId: alert.id, patientId: alert.patient_id,
    patientName: alert.patient_name, visitId: alert.visit_id,
    panel: alert.panel, test: alert.test,
    after: { contactedAt: at, contactedBy: req.user.name, method, note },
    note: 'Clinician notification recorded; awaiting clinician acknowledgement'
  });
  res.json({ ok: true, contactedAt: at, contactedBy: req.user.name });
});

router.post('/:id/acknowledge', async (req, res) => {
  const alert = await db.prepare('SELECT * FROM critical_alerts WHERE id=?').get(req.params.id);
  if (!alert) return res.status(404).json({ error: 'critical_alert_not_found' });
  if (req.user.role !== 'doctor' || req.user.id !== alert.requesting_staff_id) {
    return res.status(403).json({ error: 'only_the_requesting_clinician_can_acknowledge' });
  }
  if (alert.is_active === 0) return res.status(409).json({ error: 'critical_alert_superseded' });
  if (alert.status === 'acknowledged') return res.status(409).json({ error: 'alert_already_acknowledged' });
  const at = new Date().toISOString();
  const note = String((req.body || {}).note || '').trim().slice(0, 1000);
  if (!note) return res.status(400).json({ error: 'clinical_action_note_required' });
  await db.prepare(`
    UPDATE critical_alerts
    SET status='acknowledged', acknowledged_at=?, acknowledged_by=?,
        acknowledgement_note=?, next_escalation_at=NULL
    WHERE id=?
  `).run(at, req.user.name, note, alert.id);
  await writeAudit(req, 'critical.alert.acknowledged', {
    entity: 'critical_alert', entityId: alert.id, patientId: alert.patient_id,
    patientName: alert.patient_name, visitId: alert.visit_id,
    specimenId: alert.specimen_id, panel: alert.panel, test: alert.test,
    before: { status: alert.status },
    after: { status: 'acknowledged', acknowledgedAt: at, acknowledgedBy: req.user.name },
    note
  });
  res.json({ ok: true, status: 'acknowledged', acknowledgedAt: at, acknowledgedBy: req.user.name });
});

router.notifyOverdueAlerts = notifyOverdueAlerts;

module.exports = router;
module.exports.notifyOverdueAlerts = notifyOverdueAlerts;
