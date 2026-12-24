// routes/public-reports.js
// Authenticated legacy lookup for visit/patient identifiers printed on
// older reports. New public report access uses PIN-protected delivery links.

const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { requestingDoctorName } = require('../utils/encounter-status');

const router = express.Router();

router.get('/:visitId', requireAuth, requireRole('admin', 'scientist', 'doctor', 'receptionist', 'nurse'), async (req, res) => {
  const visitId = String(req.params.visitId || '').trim();
  const patientId = String(req.query.p || '').trim();
  if (!visitId || !patientId) return res.status(400).json({ error: 'visit_and_patient_required' });

  const enc = await db.prepare(
    'SELECT * FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(visitId, patientId);
  if (!enc) return res.status(404).json({ error: 'not_found' });
  if (enc.status === 'Deleted' || enc.deleted_at) {
    return res.status(410).json({ error: 'deleted' });
  }

  const patient = await db.prepare(
    'SELECT id, full_name, dob, sex FROM patients WHERE id = ?'
  ).get(patientId);
  if (!patient) return res.status(404).json({ error: 'not_found' });

  const orders = await db.prepare(
    "SELECT * FROM orders WHERE encounter_id = ? AND type = 'Laboratory' " +
    "AND (result_status = 'Validated' OR status = 'Validated' OR status = 'Completed') " +
    "AND status != 'deleted' AND result_status != 'deleted' " +
    "ORDER BY ordered_at ASC"
  ).all(visitId);

  const ordersOut = orders.map(o => {
    const data = o.data_json ? JSON.parse(o.data_json) : {};
    return {
      item: o.item,
      specimenId: o.specimen_id || null,
      validatedAt: o.validated_at || data.validatedAt || null,
      validatedBy: o.validated_by || data.validatedBy || null,
      panelComment: data.panelComment || '',
      results: data.results || {}
    };
  });

  try {
    await writeAudit(req,
      'report.viewed_via_qr', {
        entity: 'encounter',
        entityId: visitId,
        patientId,
        patientName: patient.full_name,
        visitId,
        note: 'Legacy report lookup using printed visit and patient identifiers'
      });
  } catch (e) {}

  res.json({
    patient: {
      id: patient.id,
      fullName: patient.full_name,
      dob: patient.dob,
      sex: patient.sex
    },
    encounter: {
      visitId: enc.visit_id,
      date: enc.date,
      consultant: requestingDoctorName(enc),
      requestingDoctor: requestingDoctorName(enc),
      service: enc.service
    },
    orders: ordersOut
  });
});

module.exports = router;