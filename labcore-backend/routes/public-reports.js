// routes/public-reports.js
// Authenticated legacy lookup for visit/patient identifiers printed on
// older reports. New public report access uses PIN-protected delivery links.

const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { requestingDoctorName } = require('../utils/encounter-status');
const professionalTitle = require('../utils/professional-title');
const patientAge = require('../utils/patient-age');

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
    "SELECT * FROM orders WHERE encounter_id = ? AND patient_id = ? AND type = 'Laboratory' " +
    // Delivered included: a delivered result must still reprint.
    "AND (result_status IN ('Validated', 'Delivered') OR status IN ('Validated', 'Delivered', 'Completed')) " +
    "AND deleted_at IS NULL " +
    "AND COALESCE(status, '') NOT IN ('deleted', 'Cancelled') " +
    "AND COALESCE(result_status, '') NOT IN ('deleted', 'Cancelled') " +
    "ORDER BY ordered_at ASC"
  ).all(visitId, patientId);

  const titleIndex = await professionalTitle.loadStaffTitleIndex(db);
  const ordersOut = orders.map(o => {
    const data = o.data_json ? JSON.parse(o.data_json) : {};
    const validator = professionalTitle.enrichValidatorTitle({
      validatedBy: o.validated_by || data.validatedBy || null,
      validatedById: data.validatedById || null,
      validatedByTitle: data.validatedByTitle === undefined ? null : data.validatedByTitle,
      validatedByDisplay: data.validatedByDisplay || null
    }, titleIndex);
    return {
      id: o.id,
      visitId: o.encounter_id,
      encounterId: o.encounter_id,
      patientId: o.patient_id,
      item: o.item,
      specimenId: o.specimen_id || null,
      validatedAt: o.validated_at || data.validatedAt || null,
      validatedBy: validator.validatedBy,
      validatedByTitle: validator.validatedByTitle,
      validatedByDisplay: validator.validatedByDisplay,
      performedBy: (professionalTitle.enrichPerformerTitle(data, titleIndex), data.performedBy || null),
      performedByTitle: data.performedByTitle === undefined ? null : data.performedByTitle,
      performedByDisplay: data.performedByDisplay || null,
      performedAt: data.performedAt || null,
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
      dob: patient.dob, ageValue: patient.age_value ?? null, ageUnit: patient.age_unit || null, ageDisplay: patientAge.displayAge(patient.dob),
      sex: patient.sex
    },
    encounter: {
      visitId: enc.visit_id,
      encounterId: enc.visit_id,
      patientId: enc.patient_id,
      date: enc.date,
      consultant: requestingDoctorName(enc),
      requestingDoctor: requestingDoctorName(enc),
      service: enc.service
    },
    // Alias: scan-results historically read data.visit.
    visit: {
      visitId: enc.visit_id,
      encounterId: enc.visit_id,
      patientId: enc.patient_id,
      date: enc.date,
      consultant: requestingDoctorName(enc),
      requestingDoctor: requestingDoctorName(enc),
      service: enc.service
    },
    orders: ordersOut
  });
});

module.exports = router;
