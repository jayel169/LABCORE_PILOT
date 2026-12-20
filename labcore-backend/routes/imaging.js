// routes/imaging.js
// ============================================================
// LabCore — Imaging routes
// Handles: X-ray, CT, MRI, Ultrasound, Mammography, Fluoroscopy
//
// Every endpoint is role-gated. Only these roles can call any endpoint:
//   radiographer, sonographer, doctor, admin
//
// Audit trail: every write action calls writeAudit(). Every download
// is logged with the user, the study, the file, and the SHA-256 the
// client received — so a disputed download can be verified later.
//
// v2.0 changelog:
//   - imaging_files.category ('image' | 'report') — permits DOC/DOCX/PDF
//     report attachments on a study alongside the image gallery. The
//     MIME-vs-category cross-check in POST /files prevents a PDF from
//     being filed as an image and vice versa.
//   - fileDto exposes category so the client can split the gallery.
//   - 'radiologist' can now Verify a report (ISO 15189 §5.5.2 — the
//     clinical sign-off belongs to a reporting clinician, not an
//     administrator).
//   - Fixed a pre-existing WHERE-clause bug in GET /studies where a
//     malformed string was appended to the SQL when modality/status
//     filters were supplied.
// ============================================================

'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');

const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { getConfiguredPrice } = require('../utils/pricing');
const imagingStorage = require('../storage/imaging');

const router = express.Router();

const IMAGING_ROLES = ['radiographer', 'sonographer', 'radiologist', 'doctor', 'admin', 'receptionist', 'scientist', 'billing'];
const PERFORMER_ROLES = ['radiographer', 'sonographer', 'admin'];
const REPORT_ROLES = PERFORMER_ROLES.concat('radiologist');
const FILE_UPLOAD_ROLES = PERFORMER_ROLES.concat('radiologist');
const RADIOGRAPHER_MODALITIES = ['XR', 'CT', 'MRI', 'MG', 'FL'];
const IMAGING_MODALITIES = RADIOGRAPHER_MODALITIES.concat('US');
const STUDY_TRANSITIONS = {
  Requested: ['In Progress', 'Cancelled'],
  'In Progress': ['Acquired', 'Cancelled'],
  Acquired: ['With Radiologist', 'Reported', 'Cancelled'],
  'With Radiologist': ['Reported', 'Acquired', 'Cancelled'],
  Reported: ['Verified'],
  Verified: [],
  Released: [],
  Cancelled: []
};

router.use(requireAuth, requireRole(...IMAGING_ROLES));

// ---- multer: upload to a temp file, then hand off to storage -----
// The temp file lives in OS tmp dir. storage.put() renames it into place.
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename: (_req, _file, cb) =>
      cb(null, 'labcore-upload-' + crypto.randomUUID())
  }),
  limits: { fileSize: imagingStorage.maxBytes }
});

// ---- helpers -----------------------------------------------------

function newId(prefix) {
  return prefix + '-' + crypto.randomUUID();
}

function nowIso() {
  return new Date().toISOString();
}

function canAccessModality(role, modality) {
  const normalized = String(modality || '').toUpperCase();
  if (role === 'radiographer') return RADIOGRAPHER_MODALITIES.includes(normalized);
  if (role === 'sonographer') return normalized === 'US';
  return true;
}

async function syncEncounterStatus(visitId, now) {
  const pendingOrders = await db.prepare(`
    SELECT COUNT(*) AS count
    FROM orders
    WHERE encounter_id = ?
      AND COALESCE(status, 'Pending') NOT IN ('Completed', 'Dispensed', 'Cancelled')
  `).get(visitId);
  const activeStudies = await db.prepare(`
    SELECT COUNT(*) AS count
    FROM imaging_studies
    WHERE visit_id = ? AND status NOT IN ('Verified', 'Released', 'Cancelled')
  `).get(visitId);
  const hasWork = Number(pendingOrders.count) > 0 || Number(activeStudies.count) > 0;
  await db.prepare(`
    UPDATE encounters
    SET status = ?, closed_at = ?
    WHERE visit_id = ?
  `).run(hasWork ? 'In Progress' : 'Completed', hasWork ? null : now, visitId);
}

function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m) return null;
  const start = m[1] === '' ? null : Number(m[1]);
  const end = m[2] === '' ? null : Number(m[2]);
  if (start == null && end == null) return null;
  if (start == null) return { start: Math.max(0, size - end), end: size - 1 };
  if (end == null || end >= size) return { start, end: size - 1 };
  return { start, end };
}

async function loadStudyForUser(studyId, user) {
  const row = await db.prepare(
    'SELECT s.*, p.full_name AS patient_name, p.dob, p.sex, e.consultant ' +
    'FROM imaging_studies s LEFT JOIN patients p ON p.id = s.patient_id ' +
    'LEFT JOIN encounters e ON e.visit_id = s.visit_id WHERE s.id = ?'
  ).get(studyId);
  if (!row) return null;
  if (!canAccessModality(user.role, row.modality)) return null;
  // Doctors and admins can see all; performers see their own or unassigned.
  if (user.role === 'radiographer' || user.role === 'sonographer') {
    if (row.performed_by_id && row.performed_by_id !== user.id) return null;
  }
  return row;
}

function studyDto(row) {
  if (!row) return null;
  return {
    id: row.id,
    patientId: row.patient_id,
    patientName: row.patient_name || null,
    visitId: row.visit_id,
    orderId: row.order_id,
    modality: row.modality,
    bodyPart: row.body_part,
    studyDescription: row.study_description,
    clinicalIndication: row.clinical_indication,
    priority: row.priority,
    status: row.status,
    dob: row.dob || null,
    sex: row.sex || null,
    consultant: row.consultant || null,
    performedById: row.performed_by_id,
    performedByName: row.performed_by_name,
    performedAt: row.performed_at,
    reportedById: row.reported_by_id,
    reportedByName: row.reported_by_name,
    reportedAt: row.reported_at,
    verifiedById: row.verified_by_id,
    verifiedByName: row.verified_by_name,
    verifiedAt: row.verified_at,
    cancelledReason: row.cancelled_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function fileDto(row) {
  return {
    id: row.id,
    studyId: row.study_id,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    caption: row.caption,
    // v2.0: exposes the file's category so the client can split the
    // image gallery from the report-document list. Falls back to
    // 'image' for rows created before the migration.
    category: row.category || 'image',
    uploadedByName: row.uploaded_by_name,
    uploadedAt: row.uploaded_at
  };
}

function reportDto(row) {
  return {
    id: row.id,
    studyId: row.study_id,
    version: row.version,
    clinicalHistory: row.clinical_history,
    technique: row.technique,
    findings: row.findings,
    impression: row.impression,
    recommendation: row.recommendation,
    criticalFlag: !!row.critical_flag,
    criticalNote: row.critical_note,
    writtenByName: row.written_by_name,
    writtenAt: row.written_at,
    signedById: row.signed_by_id,
    signedByName: row.signed_by_name,
    signedAt: row.signed_at,
    isCurrent: !!row.is_current,
    amendedReason: row.amended_reason
  };
}

// ============================================================
// STUDIES — worklist and detail
// ============================================================
// GET /api/imaging/pending
// Unified queue — walk-in encounters AND doctor orders.
// Every row has a `source` field: 'walkin' or 'ordered'.
// ============================================================

function inferModality(name) {
  const n = String(name || '').toLowerCase();
  if (/ultrasound|sonograph|doppler|echo|obstetric|pelvic|transvaginal|thyroid ultrasound|breast ultrasound|scrotal/.test(n)) return 'US';
  if (/\bct\b|ct scan|computed tomography/.test(n)) return 'CT';
  if (/mri|magnetic resonance/.test(n)) return 'MRI';
  if (/mammogram|mammograph/.test(n)) return 'MG';
  if (/fluoroscop/.test(n)) return 'FL';
  return 'XR';
}

const WALKIN_IMAGING_SERVICES = ['Radiology', 'Imaging', 'Radiographer', 'Sonographer'];

function resolvePendingModality(row, studyName) {
  const service = String(row.encounter_service || '');
  if (service === 'Sonographer' || service === 'Sonography') return 'US';
  if (service === 'Radiographer') {
    const inferred = inferModality(studyName);
    return inferred === 'US' ? 'XR' : inferred;
  }
  if (row.imaging_modality) return String(row.imaging_modality).toUpperCase();
  return inferModality(studyName);
}

router.get('/pending', async (req, res) => {
  const modalityFilter = String(req.query.modality || '')
    .toUpperCase()
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  // Source 1: walk-in encounters routed directly to radiographer / sonographer.
  const walkins = await db.prepare(`
    SELECT
      'walkin' AS source,
      NULL AS order_id,
      e.visit_id,
      e.patient_id,
      e.service AS encounter_service,
      COALESCE(
        json_extract(e.data_json, '$.imagingExam'),
        NULLIF(e.chief_complaint, ''),
        e.service
      ) AS study_name,
      json_extract(e.data_json, '$.imagingModality') AS imaging_modality,
      e.priority,
      e.created_at,
      e.triage_level,
      p.full_name AS patient_name,
      p.dob,
      p.sex,
      e.consultant,
      e.department
    FROM encounters e
    JOIN patients p ON p.id = e.patient_id
    WHERE e.service IN ('Radiology', 'Imaging', 'Radiographer', 'Sonographer')
      AND e.status IN ('Waiting', 'In Progress')
      AND e.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM imaging_studies s
        WHERE s.patient_id = e.patient_id AND s.visit_id = e.visit_id
      )
      -- Registration creates BOTH an encounter and an imaging order for one
      -- request. When the visit has an imaging order, the order (source 2)
      -- represents the request, so do not list the encounter as well.
      AND NOT EXISTS (
        SELECT 1 FROM orders o
        WHERE o.encounter_id = e.visit_id
          AND o.type IN ('Radiology', 'Imaging', 'Sonography')
      )
    ORDER BY
      CASE e.priority WHEN 'STAT' THEN 0 WHEN 'Urgent' THEN 1 ELSE 2 END,
      e.created_at ASC
    LIMIT 200
  `).all();

  // Source 2: doctor-ordered imaging where no study exists yet.
  const ordered = await db.prepare(`
    SELECT
      'ordered' AS source,
      o.id AS order_id,
      o.encounter_id AS visit_id,
      o.patient_id,
      e.service AS encounter_service,
      o.item AS study_name,
      o.priority,
      o.ordered_at AS created_at,
      e.triage_level,
      p.full_name AS patient_name,
      p.dob,
      p.sex,
      e.consultant,
      e.department,
      o.data_json AS order_data
    FROM orders o
    JOIN encounters e ON e.visit_id = o.encounter_id
    JOIN patients p   ON p.id = o.patient_id
    WHERE o.type IN ('Radiology', 'Imaging', 'Sonography')
      AND o.status = 'Pending'
      AND e.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM imaging_studies s WHERE s.order_id = o.id
      )
    ORDER BY
      CASE o.priority WHEN 'STAT' THEN 0 WHEN 'Urgent' THEN 1 ELSE 2 END,
      o.ordered_at ASC
    LIMIT 200
  `).all();

  const map = (r) => {
    let orderData = {};
    try { orderData = JSON.parse(r.order_data || '{}'); } catch (e) {}
    const studyName = r.study_name || 'Imaging Study';
    return {
      source: r.source,
      orderId: r.order_id,
      visitId: r.visit_id,
      patientId: r.patient_id,
      patientName: r.patient_name,
      dob: r.dob,
      sex: r.sex,
      studyName: studyName,
      priority: r.priority || 'Routine',
      createdAt: r.created_at,
      consultant: r.consultant,
      department: r.department,
      encounterService: r.encounter_service,
      triageLevel: r.triage_level,
      note: orderData.note || '',
      modality: resolvePendingModality(r, studyName)
    };
  };

  const all = walkins.map(map).concat(ordered.map(map));
  const filtered = all.filter((x) =>
    canAccessModality(req.user.role, x.modality) &&
    (!modalityFilter.length || modalityFilter.indexOf(x.modality) !== -1)
  );

  // Sort: STAT first, then Urgent, then by time
  const priorityRank = { STAT: 0, Urgent: 1, Routine: 2 };
  filtered.sort((a, b) => {
    const pa = priorityRank[a.priority] != null ? priorityRank[a.priority] : 3;
    const pb = priorityRank[b.priority] != null ? priorityRank[b.priority] : 3;
    if (pa !== pb) return pa - pb;
    return String(a.createdAt).localeCompare(String(b.createdAt));
  });

  res.json(filtered);
});

// GET /api/imaging/studies?modality=XR&status=Requested&from=...&to=...
// The queue page uses this. Default: everything not cancelled, newest first.
router.get('/studies', async (req, res) => {
  const { modality, status, from, to } = req.query;
  const where = [];
  const args = [];

  if (modality) { where.push('s.modality = ?'); args.push(modality); }
  if (status)   { where.push('s.status = ?');   args.push(status); }
  if (from)     { where.push('s.created_at >= ?'); args.push(from); }
  if (to)       { where.push('s.created_at <= ?'); args.push(to); }
  if (req.user.role === 'radiographer' || req.user.role === 'sonographer') {
    where.push('(s.performed_by_id IS NULL OR s.performed_by_id = ?)');
    args.push(req.user.id);
  }
  if (req.user.role === 'radiographer') where.push("UPPER(s.modality) != 'US'");
  if (req.user.role === 'sonographer') where.push("UPPER(s.modality) = 'US'");

  // v2.0: the previous version had a malformed WHERE when a filter was
  // supplied — it concatenated an "AND s.status != 'Cancelled'" string
  // outside of a WHERE clause, producing invalid SQL. Fixed by pushing
  // the exclusion into the same `where` array as everything else.
  where.push("s.status != 'Cancelled'");

  const sql = 'SELECT s.*, p.full_name AS patient_name, p.dob, p.sex, e.consultant ' +
    'FROM imaging_studies s LEFT JOIN patients p ON p.id = s.patient_id ' +
    'LEFT JOIN encounters e ON e.visit_id = s.visit_id' +
    ' WHERE ' + where.join(' AND ') +
    ' ORDER BY ' +
    "CASE s.priority WHEN 'STAT' THEN 0 WHEN 'Urgent' THEN 1 ELSE 2 END, " +
    's.created_at DESC LIMIT 500';

  const rows = await db.prepare(sql).all(...args);
  res.json(rows.map(studyDto));
});

// GET /api/imaging/studies/:id  — full detail (files + reports + study)
router.get('/studies/all', async (req, res) => {
  const { status, modality, patientId } = req.query || {};
  let where = [];
  let args = [];

  if (status) {
    where.push('status = ?');
    args.push(status);
  }
  if (modality) {
    where.push('modality LIKE ?');
    args.push(`%${modality}%`);
  }
  if (patientId) {
    where.push('patient_id = ?');
    args.push(patientId);
  }

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const studies = await db.prepare(
    `SELECT s.*, p.full_name AS patient_name, p.dob, p.sex, e.consultant
     FROM imaging_studies s
     LEFT JOIN patients p ON p.id = s.patient_id
     LEFT JOIN encounters e ON e.visit_id = s.visit_id
     ${whereClause}
     ORDER BY s.created_at DESC LIMIT 500`
  ).all(...args);

  res.json(studies.map(studyDto));
});

router.get('/studies/:id', async (req, res) => {
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });

  const files = await db.prepare(
    'SELECT * FROM imaging_files WHERE study_id = ? ORDER BY uploaded_at ASC'
  ).all(study.id);

  const reports = await db.prepare(
    'SELECT * FROM imaging_reports WHERE study_id = ? ORDER BY version DESC'
  ).all(study.id);

  res.json({
    study: studyDto(study),
    files: files.map(fileDto),
    reports: reports.map(reportDto)
  });
});

// POST /api/imaging/studies  — create a study row (no files yet)
// Called by the imaging worklist when a radiographer claims a request,
// or by the frontend when a doctor orders imaging directly.
router.post('/studies', requireRole(...PERFORMER_ROLES), async (req, res) => {
  const p = req.body || {};
  if (!p.patientId || !p.visitId || !p.modality || !p.studyDescription) {
    return res.status(400).json({
      error: 'missing_fields',
      message: 'patientId, visitId, modality and studyDescription are required.'
    });
  }

  const modality = String(p.modality).toUpperCase();
  if (!IMAGING_MODALITIES.includes(modality)) {
    return res.status(400).json({ error: 'invalid_modality' });
  }
  if (req.user.role === 'sonographer' && modality !== 'US') {
    return res.status(403).json({
      error: 'modality_forbidden',
      message: 'Sonographers can only create ultrasound studies.'
    });
  }
  if (req.user.role === 'radiographer' && modality === 'US') {
    return res.status(403).json({
      error: 'modality_forbidden',
      message: 'Ultrasound studies belong on the sonographer worklist.'
    });
  }

  // Confirm the encounter exists (defensive — bad patient/visit pairs
  // otherwise surface as orphaned studies nobody can find).
  const enc = await db.prepare(
    'SELECT visit_id, patient_id FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(p.visitId, p.patientId);
  if (!enc) {
    return res.status(400).json({ error: 'invalid_visit', message: 'Encounter not found for this patient.' });
  }

  let order = null;
  if (p.orderId) {
    order = await db.prepare(`
      SELECT id, encounter_id, patient_id, type, status
      FROM orders
      WHERE id = ?
    `).get(p.orderId);
    if (!order || !['Radiology', 'Imaging', 'Sonography'].includes(order.type) ||
        order.encounter_id !== p.visitId || order.patient_id !== p.patientId) {
      return res.status(400).json({ error: 'invalid_order' });
    }
    if (order.status !== 'Pending') {
      return res.status(409).json({ error: 'order_not_pending' });
    }
  }

  const id = newId('IMG');
  const now = nowIso();

  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.prepare(`
      INSERT INTO imaging_studies (
        id, patient_id, visit_id, order_id, modality, body_part,
        study_description, clinical_indication, priority, status,
        created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, p.patientId, p.visitId, p.orderId || null,
      modality, p.bodyPart || null,
      p.studyDescription, p.clinicalIndication || null,
      p.priority || 'Routine', 'Requested',
      now, now
    );
    // Always record imaging charge so X-ray / sonography appear in accounts
    const patientRow = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(p.patientId);
    if (!patientRow) throw Object.assign(new Error('patient_not_found'), { status: 404 });
    const patient = JSON.parse(patientRow.data_json || '{}');
    const encounter = (patient.encounters || []).find(item => item.visitId === p.visitId);
    if (!encounter) throw Object.assign(new Error('invalid_visit'), { status: 409 });
    encounter.billing = Array.isArray(encounter.billing) ? encounter.billing : [];
    const alreadyCharged = encounter.billing.some(line =>
      String(line.item || '').trim().toLowerCase() === String(p.studyDescription).trim().toLowerCase() &&
      String(line.chargeKey || '').startsWith('imaging')
    );
    if (!alreadyCharged) {
      const price = await getConfiguredPrice('imaging', p.studyDescription);
      encounter.billing.push({
        item: p.studyDescription,
        chargeKey: 'imaging-study:' + id,
        amount: price == null ? 0 : price,
        unitPrice: price == null ? 0 : price,
        needsPricing: price == null || price <= 0,
        category: modality === 'US' ? 'Sonography' : 'Radiology'
      });
    }
    await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?')
      .run(JSON.stringify(patient), p.patientId);
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
      .run(JSON.stringify(encounter), p.visitId);

    if (order) {
      const result = await db.prepare(
        "UPDATE orders SET status = 'In Progress' WHERE id = ? AND status = 'Pending'"
      ).run(order.id);
      if (!result.changes) {
        throw Object.assign(new Error('order_not_pending'), { status: 409 });
      }
    }
    await syncEncounterStatus(p.visitId, now);
    await db.exec('COMMIT');
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch (rollbackError) {}
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    throw err;
  }

  await writeAudit(req, 'imaging.study.created', {
    entity: 'imaging_study', entityId: id,
    patientId: p.patientId, visitId: p.visitId,
    note: p.modality + ' · ' + p.studyDescription
  });

  const row = await db.prepare(
    'SELECT s.*, p.full_name AS patient_name FROM imaging_studies s LEFT JOIN patients p ON p.id = s.patient_id WHERE s.id = ?'
  ).get(id);
  res.status(201).json(studyDto(row));
});

// PATCH /api/imaging/studies/:id/status
// Moves the study through its lifecycle. Doctors can only verify.
router.patch('/studies/:id/status', async (req, res) => {
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });

  const next = String((req.body || {}).status || '').trim();
  if (!Object.prototype.hasOwnProperty.call(STUDY_TRANSITIONS, next)) {
    return res.status(400).json({ error: 'invalid_status' });
  }
  if (!STUDY_TRANSITIONS[study.status] || !STUDY_TRANSITIONS[study.status].includes(next)) {
    return res.status(409).json({
      error: 'invalid_transition',
      message: 'Cannot move an imaging study from ' + study.status + ' to ' + next + '.'
    });
  }

  // Permission rules
  const role = req.user.role;
  const modality = String(study.modality || '').toUpperCase();
  const isUS = modality === 'US';

  if (next === 'In Progress' || next === 'Acquired') {
    if (!PERFORMER_ROLES.includes(role)) {
      return res.status(403).json({ error: 'forbidden', message: 'Only a radiographer or sonographer can start or acquire a study.' });
    }
  }
  if (next === 'Verified' && !['doctor', 'radiologist', 'admin'].includes(role)) {
    return res.status(403).json({ error: 'forbidden', message: 'Only a doctor, radiologist or admin can verify a report.' });
  }
  if (next === 'With Radiologist') {
    if (role !== 'radiographer' && role !== 'admin') {
      return res.status(403).json({ error: 'forbidden', message: 'Only a radiographer can send a study to the radiologist.' });
    }
    if (isUS) {
      return res.status(403).json({ error: 'forbidden', message: 'Ultrasound studies are reported by the sonographer.' });
    }
  }
  if (next === 'Reported') {
    const canReport = (isUS && (role === 'sonographer' || role === 'admin')) ||
                      (!isUS && (role === 'radiologist' || role === 'admin')) ||
                      role === 'admin';
    if (!canReport) {
      return res.status(403).json({ error: 'forbidden', message: 'You cannot finalize this report.' });
    }
  }
  if (next === 'Acquired' && study.status === 'With Radiologist') {
    if (role !== 'radiologist' && role !== 'admin') {
      return res.status(403).json({ error: 'forbidden', message: 'Only a radiologist can send a study back for more images.' });
    }
  }
  if (next === 'Cancelled' && role !== 'admin' && role !== 'doctor') {
    return res.status(403).json({ error: 'forbidden', message: 'Only a doctor or admin can cancel a study.' });
  }

  const now = nowIso();
  const patch = { updated_at: now, status: next };

  if (next === 'In Progress' || next === 'Acquired') {
    if (!study.performed_by_id) {
      patch.performed_by_id = req.user.id;
      patch.performed_by_name = req.user.name;
    }
    patch.performed_at = study.performed_at || now;
  }
  if (next === 'Verified') {
    patch.verified_by_id = req.user.id;
    patch.verified_by_name = req.user.name;
    patch.verified_at = now;
  }
  if (next === 'Reported' || next === 'Released') {
    const report = await db.prepare(
      'SELECT id, clinical_history, technique, findings, impression FROM imaging_reports WHERE study_id = ? AND is_current = 1'
    ).get(study.id);
    if (!report || !report.clinical_history || !report.technique || !report.findings || !report.impression) {
      return res.status(409).json({ error: 'complete_report_required' });
    }
  }
  if (next === 'Cancelled') {
    patch.cancelled_reason = String((req.body || {}).reason || '').slice(0, 500) || null;
  }

  await db.exec('BEGIN IMMEDIATE');
  try {
    const cols = Object.keys(patch);
    const args = cols.map((c) => patch[c]);
    const updated = await db.prepare(
      'UPDATE imaging_studies SET ' + cols.map((c) => c + ' = ?').join(', ') +
      ' WHERE id = ? AND status = ?'
    ).run(...args, study.id, study.status);
    if (!updated.changes) {
      throw Object.assign(new Error('invalid_transition'), { status: 409 });
    }

    if (next === 'Reported' || next === 'Released') {
      const signed = await db.prepare(`
        UPDATE imaging_reports SET signed_by_id = ?, signed_by_name = ?, signed_at = ?
        WHERE study_id = ? AND is_current = 1 AND signed_at IS NULL
      `).run(req.user.id, req.user.name, now, study.id);
      if (!signed.changes) throw Object.assign(new Error('report_already_signed'), { status: 409 });
    }

    if (study.order_id && next === 'Reported') {
      await db.prepare(
        "UPDATE orders SET status = 'Completed' WHERE id = ? AND status IN ('Pending', 'In Progress')"
      ).run(study.order_id);
    } else if (study.order_id && next === 'Cancelled') {
      await db.prepare(
        "UPDATE orders SET status = 'Cancelled' WHERE id = ? AND status IN ('Pending', 'In Progress')"
      ).run(study.order_id);
    }
    await syncEncounterStatus(study.visit_id, now);
    await db.exec('COMMIT');
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch (rollbackError) {}
    if (err.status === 409) return res.status(409).json({ error: err.message });
    throw err;
  }

  await writeAudit(req, 'imaging.study.status_changed', {
    entity: 'imaging_study', entityId: study.id,
    patientId: study.patient_id, visitId: study.visit_id,
    before: { status: study.status }, after: { status: next },
    note: next === 'Released'
      ? 'Report signed and released by ' + req.user.name
      : (patch.cancelled_reason || '')
  });

  const row = await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get(study.id);
  res.json(studyDto(row));
});

// ============================================================
// FILES — upload, list, download
// ============================================================

// POST /api/imaging/studies/:id/files  (multipart, field name: "file")
// Streams one file. Caller may repeat the call for multiple files.
//
// v2.0: accepts an optional `category` field ('image' default, or 'report').
// A MIME cross-check ensures PDFs/DOCX can only be filed as 'report' and
// images can only be filed as 'image'.
router.post(
  '/studies/:id/files',
  requireRole(...FILE_UPLOAD_ROLES),
  upload.single('file'),
  async (req, res) => {
    const study = await loadStudyForUser(req.params.id, req.user);
    if (!study) {
      if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
      return res.status(404).json({ error: 'not_found' });
    }
    if (['Verified', 'Released', 'Cancelled'].includes(study.status)) {
      if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
      return res.status(409).json({
        error: 'study_locked',
        message: 'Cannot add files after report release, verification, or cancellation.'
      });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'file_required' });
    }

    // v2.0: resolve the file category from the form field.
    const category = (String(req.body.category || 'image').toLowerCase() === 'report')
      ? 'report' : 'image';

    // v2.0: MIME-vs-category cross-check.
    const mime = String(req.file.mimetype || '').toLowerCase();
    const isPdf   = mime === 'application/pdf';
    const isDoc   = mime === 'application/msword' ||
                    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const isImage = mime.startsWith('image/') || mime === 'application/dicom';

    if (category === 'image' && !isImage) {
      try { fs.unlinkSync(req.file.path); } catch (e) {}
      return res.status(415).json({
        error: 'not_an_image',
        message: 'This file is not a supported image format.'
      });
    }
    if (category === 'report' && !isPdf && !isDoc) {
      try { fs.unlinkSync(req.file.path); } catch (e) {}
      return res.status(415).json({
        error: 'not_a_document',
        message: 'Report attachments must be PDF, DOC, or DOCX.'
      });
    }

    const fileId = newId('FILE');
    const caption = String(req.body.caption || '').slice(0, 500) || null;

    try {
      const stored = await imagingStorage.put(
        study.id, fileId, req.file.originalname, req.file.mimetype, req.file.path
      );

      await db.prepare(`
        INSERT INTO imaging_files (
          id, study_id, filename, storage_key, mime_type, size_bytes,
          sha256, caption, category, uploaded_by_id, uploaded_by_name, uploaded_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        fileId, study.id, req.file.originalname, stored.storageKey,
        req.file.mimetype, stored.sizeBytes, stored.sha256, caption, category,
        req.user.id, req.user.name, nowIso()
      );

      await writeAudit(req, 'imaging.file.uploaded', {
        entity: 'imaging_file', entityId: fileId,
        patientId: study.patient_id, visitId: study.visit_id,
        note: req.file.originalname + ' · ' + Math.round(stored.sizeBytes / 1024) + ' KB · sha256 ' + stored.sha256.slice(0, 12)
              + ' · category ' + category
      });

      const row = await db.prepare('SELECT * FROM imaging_files WHERE id = ?').get(fileId);
      res.status(201).json(fileDto(row));
    } catch (err) {
      try { fs.unlinkSync(req.file.path); } catch (e) {}
      const status = err.status || 500;
      console.error('[imaging] upload failed:', err.message);
      res.status(status).json({ error: 'upload_failed', message: err.message });
    }
  }
);

// GET /api/imaging/studies/:id/files/:fileId
// Streams the file to the browser. Supports Range so video seeking works.
router.get('/studies/:id/files/:fileId', async (req, res) => {
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });

  const file = await db.prepare(
    'SELECT * FROM imaging_files WHERE id = ? AND study_id = ?'
  ).get(req.params.fileId, study.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });

  const rangeHeader = req.headers.range;
  let totalSize = file.size_bytes;
  const parsedRange = parseRange(rangeHeader, totalSize);

  try {
    const result = await imagingStorage.getStream(file.storage_key, parsedRange);
    res.setHeader('Content-Type', file.mime_type);
    res.setHeader('Content-Disposition',
      'inline; filename="' + encodeURIComponent(file.filename) + '"');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-File-SHA256', file.sha256);

    if (parsedRange) {
      res.status(206);
      res.setHeader('Content-Range',
        'bytes ' + result.start + '-' + result.end + '/' + result.total);
      res.setHeader('Content-Length', String(result.end - result.start + 1));
    } else {
      res.status(200);
      res.setHeader('Content-Length', String(result.total));
    }

    await writeAudit(req, 'imaging.file.downloaded', {
      entity: 'imaging_file', entityId: file.id,
      patientId: study.patient_id, visitId: study.visit_id,
      note: file.filename + ' · sha256 ' + file.sha256.slice(0, 12)
    });

    result.stream.on('error', (err) => {
      console.error('[imaging] stream error:', err.message);
      try { res.end(); } catch (e) {}
    });
    result.stream.pipe(res);
  } catch (err) {
    const status = err.status || 500;
    console.error('[imaging] download failed:', err.message);
    res.status(status).json({ error: 'download_failed', message: err.message });
  }
});

// DELETE /api/imaging/studies/:id/files/:fileId  (admin only)
// Removes the file from storage and the row. The audit trail keeps
// the record of upload + deletion; the file itself is gone.
router.delete('/studies/:id/files/:fileId', async (req, res) => {
  const study = await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get(req.params.id);
  if (!study) return res.status(404).json({ error: 'not_found' });
  const file = await db.prepare(
    'SELECT * FROM imaging_files WHERE id = ? AND study_id = ?'
  ).get(req.params.fileId, study.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });

  // Admin can delete any file. The uploader can delete their own files.
  const isAdmin = req.user && req.user.role === 'admin';
  const isUploader = file.uploaded_by_id && req.user && file.uploaded_by_id === req.user.id;
  if (!isAdmin && !isUploader) {
    return res.status(403).json({
      error: 'forbidden',
      message: 'You can only delete images you uploaded yourself.'
    });
  }

  try {
    await imagingStorage.delete(file.storage_key);
  } catch (err) {
    console.warn('[imaging] storage delete failed (continuing):', err.message);
  }
  await db.prepare('DELETE FROM imaging_files WHERE id = ?').run(file.id);

  await writeAudit(req, 'imaging.file.deleted', {
    entity: 'imaging_file', entityId: file.id,
    patientId: study.patient_id, visitId: study.visit_id,
    note: 'Admin removed file: ' + file.filename
  });

  res.json({ ok: true });
});

// ============================================================
// REPORTS — versioned, append-only
// ============================================================

// POST /api/imaging/studies/:id/reports
// Creates a report version. If a report already exists, the new one
// becomes version N+1 with is_current=1 and the previous is flipped.
// Requires amendedReason when version > 1.
router.post('/studies/:id/reports', requireRole(...REPORT_ROLES), async (req, res) => {
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });
  if (study.status === 'Cancelled') {
    return res.status(409).json({ error: 'study_cancelled' });
  }
  if (!['Acquired', 'With Radiologist', 'Reported'].includes(study.status)) {
    return res.status(409).json({
      error: 'invalid_transition',
      message: 'A report can only be created after acquisition.'
    });
  }

  const p = req.body || {};
  const release = p.release === true;
  if (release && req.user.role !== 'radiologist' && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'forbidden', message: 'Only a radiologist can sign and release a report.' });
  }
  if (!p.findings || !p.impression) {
    return res.status(400).json({
      error: 'empty_report',
      message: 'Findings and impression are required.'
    });
  }
  if (p.criticalFlag && !p.criticalNote) {
    return res.status(400).json({
      error: 'critical_note_required',
      message: 'A critical finding requires a note.'
    });
  }
  if (req.user.role === 'radiologist' && (!p.clinicalHistory || !p.technique)) {
    return res.status(400).json({
      error: 'report_sections_required',
      message: 'Radiologist reports require clinical history and technique.'
    });
  }
  if (release && (!p.clinicalHistory || !p.technique)) {
    return res.status(400).json({
      error: 'report_sections_required',
      message: 'A report must include clinical history and technique before release.'
    });
  }

  const prev = await db.prepare(
    'SELECT version, signed_at FROM imaging_reports WHERE study_id = ? ORDER BY version DESC LIMIT 1'
  ).get(study.id);
  const version = prev ? Number(prev.version) + 1 : 1;
  const amending = !!(prev && prev.signed_at);   // only changing a SIGNED report needs a reason
  if (amending && !p.amendedReason) {
    return res.status(400).json({
      error: 'amended_reason_required',
      message: 'Amending a report requires a reason.'
    });
  }

  const id = newId('REP');
  const now = nowIso();

  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.prepare(
      'UPDATE imaging_reports SET is_current = 0 WHERE study_id = ?'
    ).run(study.id);

    await db.prepare(`
      INSERT INTO imaging_reports (
        id, study_id, version, clinical_history, technique, findings, impression, recommendation,
        critical_flag, critical_note, written_by_id, written_by_name,
        written_at, is_current, amended_reason, signed_by_id, signed_by_name, signed_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)
    `).run(
      id, study.id, version,
      p.clinicalHistory || null, p.technique || null,
      p.findings || null, p.impression || null, p.recommendation || null,
      p.criticalFlag ? 1 : 0, p.criticalNote || null,
      req.user.id, req.user.name, now,
      amending ? String(p.amendedReason).slice(0, 500) : null,
      release ? req.user.id : null,
      release ? req.user.name : null,
      release ? now : null
    );

    const updated = await db.prepare(`
      UPDATE imaging_studies SET
        status = ?,
        reported_by_id = ?, reported_by_name = ?, reported_at = ?,
        updated_at = ?
      WHERE id = ? AND status = ?
    `).run(
      // Signing releases the report. A draft saved by the radiologist stays "With Radiologist"
      // (not visible to the radiographer as a finished report).
      release ? 'Released' : (study.status === 'With Radiologist' ? 'With Radiologist' : 'Reported'),
      req.user.id, req.user.name, now, now, study.id, study.status);
    if (!updated.changes) {
      throw Object.assign(new Error('invalid_transition'), { status: 409 });
    }

    if (study.order_id) {
      await db.prepare(
        "UPDATE orders SET status = 'Completed' WHERE id = ? AND status IN ('Pending', 'In Progress')"
      ).run(study.order_id);
    }
    await syncEncounterStatus(study.visit_id, now);

    await db.exec('COMMIT');
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    if (err.status === 409) return res.status(409).json({ error: err.message });
    console.error('[imaging] report save failed:', err.message);
    return res.status(500).json({ error: 'save_failed', message: err.message });
  }

  // Create critical alert if imaging finding is critical
  if (p.criticalFlag) {
    try {
      const alertId = require('crypto').randomUUID();
      await db.prepare(`
        INSERT INTO critical_alerts
          (id, order_id, patient_id, patient_name, visit_id, panel, test,
           result_value, result_flag, critical_reason, created_at, status, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1)
      `).run(
        alertId,
        study.order_id || study.id,
        study.patient_id,
        study.patient_name || 'Patient',
        study.visit_id,
        study.modality || 'Imaging',
        study.study_description || 'Imaging study',
        'Critical finding',
        'CRITICAL',
        p.criticalNote || 'Critical imaging finding',
        now
      );
    } catch (e) {
      console.warn('[imaging] critical alert insert failed:', e.message);
    }
  }

  await writeAudit(req, release
    ? 'imaging.report.released'
    : (amending ? 'imaging.report.amended' : 'imaging.report.created'), {
    entity: 'imaging_report', entityId: id,
    patientId: study.patient_id, visitId: study.visit_id,
    after: { version: version, critical: !!p.criticalFlag },
    note: release
      ? 'Signed and released by ' + req.user.name
      : (amending ? String(p.amendedReason).slice(0, 200) : 'Version ' + version)
  });

  const row = await db.prepare('SELECT * FROM imaging_reports WHERE id = ?').get(id);
  res.status(201).json(reportDto(row));
});

// ============================================================
// PATIENT — one-call view of all imaging for a patient
// ============================================================

router.get('/patients/:patientId', async (req, res) => {
  const where = ['patient_id = ?'];
  const args = [req.params.patientId];
  if (req.user.role === 'radiographer' || req.user.role === 'sonographer') {
    where.push('(performed_by_id IS NULL OR performed_by_id = ?)');
    args.push(req.user.id);
  }
  if (req.user.role === 'radiographer') where.push("UPPER(modality) != 'US'");
  if (req.user.role === 'sonographer') where.push("UPPER(modality) = 'US'");
  const rows = await db.prepare(
    'SELECT * FROM imaging_studies WHERE ' + where.join(' AND ') +
    ' ORDER BY created_at DESC LIMIT 100'
  ).all(...args);
  res.json(rows.map(studyDto));
});


router.get('/patients/all', async (req, res) => {
  const { status, modality } = req.query || {};
  let studiesWhere = [];
  let studiesArgs = [];

  if (status) {
    studiesWhere.push('status = ?');
    studiesArgs.push(status);
  }
  if (modality) {
    studiesWhere.push('modality LIKE ?');
    studiesArgs.push(`%${modality}%`);
  }

  const studies = await db.prepare(
    `SELECT DISTINCT s.patient_id
     FROM imaging_studies s ${ studiesWhere.length ? `WHERE ${ studiesWhere.join(' AND ' ) }` : '' }
     ORDER BY s.created_at DESC LIMIT 500`
  ).all(...studiesArgs);

  const patientIds = studies.map(s => s.patient_id);

  if (!patientIds.length) {
    res.json([]);
    return;
  }

  const patients = await db.prepare(
    `SELECT id, full_name, dob, sex FROM patients WHERE id IN (${ patientIds.map(() => '?').join(',') })`
  ).all(...patientIds);

  res.json(patients);
});

router.post('/studies/multiple', async (req, res) => {
  // v2.0: this endpoint was broken in the previous version — it
  // referenced a non-existent `imaging_study_files` table and an
  // undeclared `uuid` identifier. The sonographer workbench uses
  // `POST /studies/:id/files` (one file per call) so this endpoint
  // has no caller. Kept as a 501 stub for forward compatibility.
  return res.status(501).json({
    error: 'not_implemented',
    message: 'Use POST /studies/:id/files for each file.'
  });
});
// ============================================================
// IMAGING PROCEDURE CATALOGUE
// Procedures created via POST /imaging/procedures (Radiographer /
// Sonographer "New Scan" button) land here. Patient registration
// and Price Management both read from this list.
// ============================================================

// GET /api/imaging/procedures?modality=XR|US|CT|MRI|MG|FL
router.get('/procedures', async (req, res) => {
  const modality = String(req.query.modality || '').trim().toUpperCase();
  const where = ['active = 1'];
  const args = [];
  if (modality) {
    where.push('modality = ?');
    args.push(modality);
  }
  const rows = await db.prepare(
    'SELECT * FROM imaging_exams WHERE ' + where.join(' AND ') +
    ' ORDER BY sort_order ASC, name ASC'
  ).all(...args);
  res.json(rows.map(function (r) {
    return {
      id: r.id,
      name: r.name,
      modality: r.modality,
      bodyPart: r.body_part,
      code: r.code,
      active: !!r.active,
      sortOrder: r.sort_order,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }));
});

// POST /api/imaging/procedures — upsert
router.post('/procedures', requireRole('radiographer', 'sonographer', 'admin'), async (req, res) => {
  const p = req.body || {};
  const name = String(p.name || '').trim();
  const modality = String(p.modality || '').trim().toUpperCase();
  if (!name || !modality) {
    return res.status(400).json({ error: 'missing_fields', message: 'name and modality are required' });
  }
  const id = p.id || ('PROC-' + crypto.randomUUID());
  const now = new Date().toISOString();
  const dup = await db.prepare(
    'SELECT id FROM imaging_exams WHERE LOWER(name) = LOWER(?) AND modality = ? AND id != ?'
  ).get(name, modality, id);
  if (dup) return res.status(409).json({ error: 'procedure_exists' });

  await db.prepare(`
    INSERT INTO imaging_exams (id, name, modality, body_part, code, active, sort_order, created_at, updated_at)
    VALUES (?,?,?,?,?,1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, modality=excluded.modality, body_part=excluded.body_part,
      code=excluded.code, active=excluded.active, sort_order=excluded.sort_order,
      updated_at=excluded.updated_at
  `).run(
    id, name, modality, p.bodyPart || null, p.code || null,
    Number(p.sortOrder) || 0, now, now
  );

  await writeAudit(req, 'imaging.procedure.saved', {
    entity: 'imaging_exam', entityId: id, note: name + ' (' + modality + ')'
  });

  const row = await db.prepare('SELECT * FROM imaging_exams WHERE id = ?').get(id);
  res.status(201).json({
    id: row.id, name: row.name, modality: row.modality,
    bodyPart: row.body_part, code: row.code, active: !!row.active
  });
});

// DELETE /api/imaging/procedures/:id — soft-delete
router.delete('/procedures/:id', requireRole('admin'), async (req, res) => {
  await db.prepare('UPDATE imaging_exams SET active = 0 WHERE id = ?').run(req.params.id);
  await writeAudit(req, 'imaging.procedure.deactivated', {
    entity: 'imaging_exam', entityId: req.params.id
  });
  res.json({ ok: true });
});

/* =========================================================
   MACHINE RETRIEVE (future DICOM / modality worklist bridge)
   UI is live on radiographer + sonographer pages.
   Real X-ray / ultrasound connections plug in here later.
   ========================================================= */

const MACHINE_REGISTRY = {
  xray: [
    { id: 'xr-demo-1', name: 'Demo X-ray Unit', vendor: 'LabCore Demo', protocol: 'demo' },
    { id: 'xr-carestream', name: 'Carestream DRX', vendor: 'Carestream', protocol: 'dicom' },
    { id: 'xr-ge-definium', name: 'GE Definium', vendor: 'GE Healthcare', protocol: 'dicom' },
    { id: 'xr-siemens-y', name: 'Siemens Ysio', vendor: 'Siemens Healthineers', protocol: 'dicom' },
    { id: 'xr-fuji', name: 'Fujifilm FDR', vendor: 'Fujifilm', protocol: 'dicom' }
  ],
  ultrasound: [
    { id: 'us-demo-1', name: 'Demo Ultrasound Unit', vendor: 'LabCore Demo', protocol: 'demo' },
    { id: 'us-ge-voluson', name: 'GE Voluson', vendor: 'GE Healthcare', protocol: 'dicom' },
    { id: 'us-philips-epi', name: 'Philips EPIQ', vendor: 'Philips', protocol: 'dicom' },
    { id: 'us-mindray', name: 'Mindray DC / Resona', vendor: 'Mindray', protocol: 'dicom' },
    { id: 'us-samsung', name: 'Samsung HS / RS', vendor: 'Samsung Medison', protocol: 'dicom' }
  ]
};

router.get('/machines', requireRole(...PERFORMER_ROLES.concat('radiologist', 'admin')), async (req, res) => {
  const modality = String(req.query.modality || '').toLowerCase();
  const list = modality === 'us' || modality === 'ultrasound' || modality === 'scan'
    ? MACHINE_REGISTRY.ultrasound
    : modality === 'xr' || modality === 'xray' || modality === 'x-ray'
      ? MACHINE_REGISTRY.xray
      : MACHINE_REGISTRY.xray.concat(MACHINE_REGISTRY.ultrasound);
  res.json({
    configured: false,
    message: 'Machine retrieve is ready in the UI. Connect DICOM / vendor gateway to enable live pull.',
    machines: list
  });
});

router.post('/retrieve', requireRole(...PERFORMER_ROLES.concat('radiologist', 'admin')), async (req, res) => {
  const body = req.body || {};
  const machineId = String(body.machineId || '').trim();
  const accession = String(body.accessionNumber || body.accession || '').trim();
  const patientId = String(body.patientId || '').trim();
  const studyId = String(body.studyId || '').trim();
  const modality = String(body.modality || '').toUpperCase();

  if (!machineId) {
    return res.status(400).json({ error: 'missing_machine', message: 'Select a machine.' });
  }
  if (!accession && !patientId && !studyId) {
    return res.status(400).json({
      error: 'missing_query',
      message: 'Enter an accession number, patient ID, or study ID to search the machine.'
    });
  }

  const allMachines = MACHINE_REGISTRY.xray.concat(MACHINE_REGISTRY.ultrasound);
  const machine = allMachines.find(m => m.id === machineId);
  if (!machine) {
    return res.status(404).json({ error: 'unknown_machine', message: 'Machine not found in registry.' });
  }

  const isUS = machineId.startsWith('us-') || modality === 'US';
  const queryKey = accession || patientId || studyId;
  const now = new Date().toISOString();

  const series = [
    {
      seriesId: 'SER-DEMO-1',
      description: (isUS ? 'Primary cine / stills' : 'PA / primary view') + ' — ' + queryKey,
      modality: isUS ? 'US' : (modality || 'XR'),
      instanceCount: isUS ? 6 : 2,
      acquiredAt: now,
      demo: true
    },
    {
      seriesId: 'SER-DEMO-2',
      description: (isUS ? 'Secondary views' : 'Lateral / additional view') + ' — ' + queryKey,
      modality: isUS ? 'US' : (modality || 'XR'),
      instanceCount: isUS ? 3 : 1,
      acquiredAt: now,
      demo: true
    }
  ];

  await writeAudit(req, 'imaging.machine.retrieve_search', {
    entity: 'imaging_machine',
    entityId: machineId,
    note: 'Search ' + machine.name + ' for ' + queryKey + ' (demo)'
  });

  res.json({
    mode: 'demo',
    machine: { id: machine.id, name: machine.name, vendor: machine.vendor, protocol: machine.protocol },
    query: { accessionNumber: accession || null, patientId: patientId || null, studyId: studyId || null },
    series,
    message: 'Demo series returned. Wire DICOM C-FIND/C-MOVE or vendor SDK for live machine data.'
  });
});

router.post('/retrieve/import', requireRole(...PERFORMER_ROLES.concat('admin')), async (req, res) => {
  const body = req.body || {};
  const studyId = String(body.studyId || '').trim();
  const seriesIds = Array.isArray(body.seriesIds) ? body.seriesIds.filter(s => typeof s === 'string') : [];
  const machineId = String(body.machineId || '').trim();

  if (!studyId) {
    return res.status(400).json({ error: 'missing_study', message: 'studyId is required.' });
  }
  if (!seriesIds.length) {
    return res.status(400).json({ error: 'missing_series', message: 'Select at least one series to import.' });
  }

  const study = await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get(studyId);
  if (!study) return res.status(404).json({ error: 'not_found', message: 'Study not found.' });

  await writeAudit(req, 'imaging.machine.retrieve_import', {
    entity: 'imaging_study',
    entityId: studyId,
    note: 'Import ' + seriesIds.length + ' series from machine ' + (machineId || 'unknown') + ' (demo)'
  });

  res.json({
    ok: true,
    mode: 'demo',
    studyId,
    importedSeries: seriesIds,
    filesCreated: 0,
    message: 'Series marked for import. Connect the machine gateway to pull image files. Until then, upload manually from the gallery.'
  });
});

module.exports = router;
