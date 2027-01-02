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
const { sanitizeRichHtml, richHtmlToText } = require('../utils/rich-report');
const { getConfiguredPrice } = require('../utils/pricing');
const { rejectIfUnpaid, getVisitPayment } = require('../utils/payment');
const imagingStorage = require('../storage/imaging');
const { sniffFile } = require('../utils/security');
const { requestingDoctorName, syncEncounterStatus } = require('../utils/encounter-status');
const { allocateAccession } = require('../utils/accession');
const reservedIds = require('../utils/reserved-ids');
const imagingSync = require('../utils/imaging-sync');
const customRoles = require('../utils/custom-roles');
const pricePolicy = require('../utils/prices');
const { notifyPriceNeeded } = require('../utils/needs-pricing');
const { buildLink, notifyStaff } = require('../utils/notify');

const router = express.Router();

// v8.9.16 (Jacob point 5): a radiologist's submitted/signed (or
// amended) report notifies reception AND the radiographer who
// acquired/assigned the study — the sonographer for ultrasound.
// Receptionists get the results-ready link; the performer gets a
// deep link to their own worklist page. Deduped per signed version,
// actor excluded by the notify layer, custom roles sidebar-scoped.
async function notifyReportReady(req, study, { amending, version }) {
  const isUS = String(study.modality || '').toUpperCase() === 'US';
  const dedupeKey = 'imaging:' + (amending ? 'amended' : 'signed') + ':' +
    study.id + ':v' + version;
  const title = amending ? 'Imaging report amended and re-released'
    : 'Imaging report signed and ready';
  const meta = { studyId: study.id,
    event: amending ? 'imaging.amended' : 'imaging.signed',
    version, patientId: study.patient_id, visitId: study.visit_id };
  await imagingSync.notifyRoles(req, ['receptionist'], {
    kind: 'imaging', type: 'success', icon: '🩻', title,
    body: imagingSync.studyLabel(study),
    link: buildLink('results-ready.html', {
      patientId: study.patient_id, visitId: study.visit_id, studyId: study.id
    }),
    dedupeKey, entity: 'imaging_study', entityId: study.id,
    patientId: study.patient_id, visitId: study.visit_id, meta
  });
  const performerIds = [...new Set([
    study.performed_by_id, study.submitted_by_id, study.assigned_by_id
  ].filter(Boolean))];
  if (performerIds.length) {
    await notifyStaff(req, performerIds, {
      kind: 'imaging', type: 'success', icon: '🩻',
      title: amending ? 'Report amended for your study'
        : 'Radiologist report submitted for your study',
      body: imagingSync.studyLabel(study),
      link: buildLink(isUS ? 'sonographer.html' : 'radiographer.html',
        { study: study.id }),
      dedupeKey, entity: 'imaging_study', entityId: study.id,
      patientId: study.patient_id, visitId: study.visit_id, meta
    });
  }
}


const IMAGING_ROLES = ['radiographer', 'sonographer', 'radiologist', 'doctor', 'admin', 'receptionist']; // v8: scientist/billing removed
const PERFORMER_ROLES = ['radiographer', 'sonographer', 'admin'];
// v8.9.2 (Jacob): radiographers acquire and assign; they do not type
// reports. Report draft/save/sign/amend is radiologist (non-US),
// sonographer (US) or admin only — radiographer gets a plain 403.
const REPORT_ROLES = ['sonographer', 'radiologist', 'admin'];
// v8.9.5 custom roles: imaging permissions are checked directly, so
// view-only cannot upload/report and upload-only cannot report, even
// though their effective base roles overlap.
function customHas(req, permission) {
  return customRoles.isCustomRole(req.user.role) &&
    (req.user.hasAdminPower || customRoles.hasPermission(req.user, permission));
}
function isCustomUser(req) { return customRoles.isCustomRole(req.user.role); }
// Status-only imaging access: literal receptionist, or a custom role
// with no imaging permission (e.g. front desk) that reached this router
// through its receptionist mapping.
function imagingStatusOnly(user) {
  if (!user) return false;
  if (user.role === 'receptionist') return true;
  return customRoles.isCustomRole(user.role) && !user.hasAdminPower &&
    !customRoles.hasAnyPermission(user,
      ['imaging.view', 'imaging.upload', 'imaging.report']);
}
function requireCustomImaging(permission, message) {
  return (req, res, next) => {
    if (isCustomUser(req) && !customHas(req, permission)) {
      return res.status(403).json({ error: 'forbidden', message });
    }
    return next();
  };
}
function requireReportRole(req, res, next) {
  if (req.user.role === 'radiographer') {
    return res.status(403).json({
      error: 'radiographer_cannot_report',
      message: 'Radiographers do not type reports. Assign the study to a radiologist instead.'
    });
  }
  if (isCustomUser(req)) {
    if (!customHas(req, 'imaging.report')) {
      return res.status(403).json({
        error: 'forbidden',
        message: 'Your custom role does not include writing imaging reports.'
      });
    }
    return next();
  }
  if (!REPORT_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: 'forbidden', message: 'You cannot write imaging reports.' });
  }
  return next();
}
// A radiologist may only draft/sign a study that is unassigned, assigned
// to them, or already claimed by them. Returns true when blocked (the
// 409 has been sent). Amending a signed report is exempt (existing
// behaviour: any radiologist/admin may amend with a reason).
function radiologistReportBlocked(req, study, res) {
  const isReporter = req.user.role === 'radiologist' ||
    (isCustomUser(req) && customHas(req, 'imaging.report') &&
     customRoles.hasEffectiveRole(req.user, 'radiologist'));
  if (!isReporter) return false;
  if (String(study.modality || '').toUpperCase() === 'US') return false;
  const claimedBy = imagingSync.claimedByIdOf(study);
  if (claimedBy && claimedBy !== req.user.id) {
    res.status(409).json({ error: 'already_claimed',
      message: 'This study has already been claimed by ' +
        (imagingSync.claimedByNameOf(study) || 'another radiologist') + '.' });
    return true;
  }
  if (!claimedBy && study.assigned_to_id && study.assigned_to_id !== req.user.id) {
    res.status(409).json({ error: 'assigned_to_other',
      message: 'This study is assigned to ' +
        (study.assigned_to_name || 'another radiologist') +
        '. The radiographer can change the assignment until it is claimed.' });
    return true;
  }
  return false;
}
// v8.9.5: radiologist view-only for images/DICOM; may upload report
// documents only (category=report, checked in handler).
const FILE_UPLOAD_ROLES = PERFORMER_ROLES.concat('radiologist');
const RADIOGRAPHER_MODALITIES = ['XR', 'CT', 'MRI', 'MG', 'FL'];
const IMAGING_MODALITIES = RADIOGRAPHER_MODALITIES.concat('US');
const STUDY_TRANSITIONS = {
  Requested: ['In Progress', 'Acquired', 'Cancelled'],
  'In Progress': ['Acquired', 'Cancelled'],
  Acquired: ['With Radiologist', 'Reported', 'In Progress', 'Cancelled'],
  'With Radiologist': ['Reported', 'Released', 'Acquired', 'Cancelled'],
  Reported: ['Verified', 'Released'],
  Verified: [],
  Released: [],
  Cancelled: []
};

// v8.9: PATCH /studies/:id/status also accepts lifecycle names so every
// page speaks one language: submitted -> With Radiologist, signed ->
// Released. 'reporting'/'amended' are derived states (claim/draft and
// amend-with-reason), never set directly.
const LIFECYCLE_ALIASES = {
  requested: 'Requested', acquired: 'Acquired', submitted: 'With Radiologist',
  signed: 'Released', cancelled: 'Cancelled'
};

router.use(requireAuth, requireRole(...IMAGING_ROLES));

// v8.9.49 (Jacob): images are optional, but continuing with none is
// warned in the UI and audited here from the server's own image count.
// Report attachments (category='report') never count as images.
async function imagingImageCount(studyId) {
  const row = await db.prepare(
    "SELECT (SELECT COUNT(*) FROM imaging_files WHERE study_id = ? AND category = 'image') + " +
    '(SELECT COUNT(*) FROM dicom_instances WHERE study_id = ?) AS n'
  ).get(studyId, studyId).catch(() => ({ n: null }));
  return row && row.n != null ? Number(row.n) : null;
}
async function auditNoImageContinuation(req, study, action, reason) {
  const count = await imagingImageCount(study.id);
  if (count !== 0) return false;
  await writeAudit(req, 'imaging.no_image_acknowledged', {
    entity: 'imaging_study', entityId: study.id,
    patientId: study.patient_id, visitId: study.visit_id,
    after: { action, imageCount: 0, acknowledgedBy: req.user.name,
      acknowledgedAt: new Date().toISOString(),
      reason: String(reason || '').trim().slice(0, 300) || null },
    note: 'Continued without an attached image: ' + action +
      (String(reason || '').trim() ? ' — ' + String(reason).trim().slice(0, 300) : '')
  });
  return true;
}

// ---- multer: upload to a temp file, then hand off to storage -----
// The temp dir sits on the imaging storage filesystem (disk backend) so
// storage.put() can rename instead of failing with EXDEV when OS tmp is
// another volume; put() also falls back to copy+unlink.
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try { cb(null, imagingStorage.tmpDir()); }
      catch (e) { cb(null, os.tmpdir()); }
    },
    filename: (_req, _file, cb) =>
      cb(null, 'labcore-upload-' + crypto.randomUUID())
  }),
  limits: { fileSize: imagingStorage.maxBytes, files: 1, fields: 10, fieldSize: 64 * 1024, parts: 12 }
});

// Multer 2.x: turn upload errors into clean 4xx JSON instead of a 500
// (oversized file -> 413, unexpected field -> 400).
function uploadSingleFile(req, res, next) {
  upload.single('file')(req, res, err => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: 'file_too_large',
        message: 'File exceeds the maximum upload size (' +
          Math.round(imagingStorage.maxBytes / (1024 * 1024)) + ' MB).'
      });
    }
    return res.status(400).json({ error: 'upload_failed', message: err.message });
  });
}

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

// Modalities that need a pregnancy/safety checklist before acquisition.
// Ultrasound does not (no ionising radiation, no magnet).
const SAFETY_MODALITIES = ['XR', 'CT', 'MRI', 'MG', 'FL'];
function safetyRequired(modality) {
  return SAFETY_MODALITIES.includes(String(modality || '').toUpperCase());
}
function safetyRecorded(row) {
  return !!(row && (row.safety_checked_at || row.safety_override_reason));
}
function parseSafetyChecklist(row) {
  if (!row || !row.safety_checklist_json) return null;
  try { return JSON.parse(row.safety_checklist_json); } catch (e) { return null; }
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
    'SELECT s.*, p.full_name AS patient_name, p.dob, p.sex, e.consultant, e.data_json AS encounter_data ' +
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
  const requestingDoctor = requestingDoctorName({
    consultant: row.consultant, data_json: row.encounter_data
  });
  return {
    id: row.id,
    accessionNumber: row.accession_number || null,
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
    // consultant kept for back-compat; both carry the requesting doctor
    // (registration stores it as referringDoctorName, not consultant).
    consultant: requestingDoctor,
    requestingDoctor,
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
    deliveredAt: row.delivered_at || null,
    deliveredByName: row.delivered_by_name || null,
    deliveryChannel: row.delivery_channel || null,
    // v8.9.2: assignedTo* = radiographer's choice (changeable until
    // claim); claimedBy*/claimedAt = radiologist claimed it (locked).
    ...imagingSync.assignmentFields(row),
    submittedById: row.submitted_by_id || null,
    submittedByName: row.submitted_by_name || null,
    submittedAt: row.submitted_at || null,
    dicomStudyUid: row.dicom_study_uid || null,
    safetyRequired: safetyRequired(row.modality),
    safetyChecklist: parseSafetyChecklist(row),
    safetyCheckedByName: row.safety_checked_by_name || null,
    safetyCheckedAt: row.safety_checked_at || null,
    safetyOverrideReason: row.safety_override_reason || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// v8.9: every study payload (list, detail, create, status, claim) carries
// the same sync fields, derived in utils/imaging-sync.js from the one
// study row + its files/DICOM instances/reports. Receptionists read
// status only: counts + report state, no gallery items or file URLs.
async function attachSync(dtos, rows, user) {
  if (!rows.length) return dtos;
  const includeGallery = !user || !imagingStatusOnly(user);
  const sync = await imagingSync.syncForStudies(rows, { includeGallery });
  dtos.forEach((dto, i) => {
    const entry = sync.get(rows[i].id);
    if (!dto || !entry) return;
    dto.lifecycleStatus = entry.lifecycleStatus;
    dto.lifecycleLabel = entry.lifecycleLabel;
    dto.statusKey = entry.lifecycleStatus;
    dto.counts = entry.counts;
    dto.imageCount = entry.imageCount;
    dto.gallery = entry.gallery;
    dto.reportState = entry.reportState;
    // Unsigned drafts are visible only to reporting roles; everyone else
    // sees the report once signed (radiographer/receptionist/patient views).
    const canSeeDraft = !user || ['radiologist', 'sonographer', 'admin', 'doctor'].includes(user.role) ||
      (customRoles.isCustomRole(user.role) &&
       (user.hasAdminPower || customRoles.hasPermission(user, 'imaging.report')));
    dto.currentReport = entry.currentReport &&
      (entry.currentReport.signed_at || canSeeDraft)
      ? reportDto(entry.currentReport) : null;
  });
  return dtos;
}


// ?status= accepts legacy statuses AND lifecycle names (submitted,
// reporting, signed, amended…); lifecycle is post-filtered on the DTO
// because reporting/amended are derived, not stored.
function lifecycleWanted(req) {
  const raw = String((req.query || {}).lifecycle || (req.query || {}).status || '').trim();
  const key = raw.toLowerCase();
  return ['requested', 'acquired', 'submitted', 'reporting', 'signed',
    'amended', 'cancelled'].includes(key) ? key : null;
}
function filterLifecycle(dtos, wanted) {
  return wanted ? dtos.filter(d => d && d.lifecycleStatus === wanted) : dtos;
}

async function attachPayment(dtos, rows) {
  const cache = {};
  for (let i = 0; i < dtos.length; i++) {
    const row = rows[i];
    if (!row || !row.visit_id) continue;
    const key = row.patient_id + '|' + row.visit_id;
    if (!cache[key]) {
      try { cache[key] = await getVisitPayment(row.visit_id, row.patient_id); }
      catch (e) { cache[key] = null; }
    }
    if (cache[key]) {
      dtos[i].paymentOk = cache[key].ok;
      dtos[i].paymentState = cache[key].paymentState || null;
      dtos[i].balance = cache[key].balance;
    }
  }
  return dtos;
}
async function studyDtoWithPayment(row, user) {
  const dto = studyDto(row);
  if (dto) { await attachPayment([dto], [row]); await attachSync([dto], [row], user); }
  return dto;
}
async function studyDtosWithPayment(rows, user) {
  const dtos = rows.map(studyDto);
  await attachPayment(dtos, rows);
  return attachSync(dtos, rows, user);
}

function fileDto(row) {
  const item = imagingSync.fileGalleryItem(row);
  return {
    kind: item.kind, source: item.source, url: item.url, fileUrl: item.fileUrl,
    thumbnailUrl: item.thumbnailUrl, pixelUrl: null,
    metadataOnly: false, compressed: false, metadataOnlyReason: null, series: null,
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
    richHtml: row.rich_html || null,
    richText: row.rich_text || null,
    criticalFlag: !!row.critical_flag,
    criticalNote: row.critical_note,
    writtenByName: row.written_by_name,
    writtenAt: row.written_at,
    signedById: row.signed_by_id,
    signedByName: row.signed_by_name,
    signedAt: row.signed_at,
    isCurrent: !!row.is_current,
    amendedReason: row.amended_reason,
    state: imagingSync.reportStateOf(row).state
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

// data_json is stored as TEXT. json_extract() only exists in SQLite; PostgreSQL
// needs a cast. The CASE guards against empty strings, which would fail the cast.
function jsonField(column, key) {
  if (db.postgres) {
    return `(CASE WHEN ${column} IS NULL OR ${column} = '' THEN NULL ELSE (${column})::jsonb ->> '${key}' END)`;
  }
  return `json_extract(${column}, '$.${key}')`;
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
        ${jsonField('e.data_json', 'imagingExam')},
        NULLIF(e.chief_complaint, ''),
        e.service
      ) AS study_name,
      ${jsonField('e.data_json', 'imagingModality')} AS imaging_modality,
      e.priority,
      e.created_at,
      e.triage_level,
      p.full_name AS patient_name,
      p.dob,
      p.sex,
      e.consultant,
      e.data_json AS encounter_data,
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
      e.created_at DESC, e.visit_id DESC
    LIMIT 1000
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
      COALESCE(o.ordered_at, e.created_at) AS created_at,
      e.triage_level,
      p.full_name AS patient_name,
      p.dob,
      p.sex,
      e.consultant,
      e.data_json AS encounter_data,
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
      COALESCE(o.ordered_at, e.created_at) DESC, o.id DESC
    LIMIT 1000
  `).all();

  const map = (r) => {
    let orderData = {};
    try { orderData = JSON.parse(r.order_data || '{}'); } catch (e) {}
    const studyName = r.study_name || 'Imaging Study';
    const requestingDoctor = requestingDoctorName({
      consultant: r.consultant, data_json: r.encounter_data
    });
    let encounterData = {};
    try { encounterData = JSON.parse(r.encounter_data || '{}'); } catch (e) {}
    return {
      // Stable key so other pages can deep-link straight to this request.
      pendingId: r.order_id || ('visit:' + r.visit_id + ':' + String(r.study_name || r.encounter_service || '')),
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
      consultant: requestingDoctor,
      requestingDoctor,
      clinicalIndication: orderData.clinicalIndication || orderData.note ||
        encounterData.clinicalIndication || encounterData.chiefComplaint || '',
      department: r.department,
      encounterService: r.encounter_service,
      triageLevel: r.triage_level,
      note: orderData.note || '',
      modality: resolvePendingModality(r, studyName)
    };
  };

  const all = walkins.map(map).concat(ordered.map(map));
  // ?all=1 lets the Diagnostic Requests page list every pending scan/X-ray
  // whatever the viewer's role (v8.9.31: radiographer/sonographer too —
  // the page shows every request; modality worklists never pass all=1,
  // so their own-modality filtering is unchanged). Payment state never
  // hides a pending request; it only blocks starting the work.
  const showAll = String(req.query.all || '') === '1';
  const filtered = all.filter((x) =>
    (showAll || canAccessModality(req.user.role, x.modality)) &&
    (!modalityFilter.length || modalityFilter.indexOf(x.modality) !== -1)
  );

  // Sort: STAT first, then Urgent, then by time
  const priorityRank = { STAT: 0, Urgent: 1, Routine: 2 };
  filtered.sort((a, b) => {
    const pa = priorityRank[a.priority] != null ? priorityRank[a.priority] : 3;
    const pb = priorityRank[b.priority] != null ? priorityRank[b.priority] : 3;
    if (pa !== pb) return pa - pb;
    return String(b.createdAt).localeCompare(String(a.createdAt));
  });

  // Tag each row with its payment state so the worklist can show "Unpaid".
  const payCache = {};
  for (const row of filtered) {
    const key = row.patientId + '|' + row.visitId;
    if (!payCache[key]) payCache[key] = await getVisitPayment(row.visitId, row.patientId);
    row.paymentOk = payCache[key].ok;
    row.paymentState = payCache[key].paymentState || null;
    row.balance = payCache[key].balance;
  }

  res.json(filtered);
});

// ============================================================
// RADIOLOGIST ASSIGNMENT (v8.9.2)
// The radiographer assigns the study to a radiologist and can change
// or clear that assignment until the radiologist claims the study.
// Claiming locks it: the radiographer then gets a plain 409 and only
// an admin override (audited) can move or clear it.
// ============================================================

// GET /api/imaging/radiologists
// Active radiologists the radiographer can assign to: [{ id, name }].
router.get('/radiologists',
  requireRole('radiographer', 'admin'),
  requireCustomImaging('imaging.upload', 'Your custom role does not include acquiring/uploading imaging.'),
  async (req, res) => {
    const rows = await db.prepare(
      "SELECT id, name FROM staff WHERE role = 'radiologist' AND status = 'active' ORDER BY name ASC"
    ).all();
    res.json(rows.map(r => ({ id: r.id, name: r.name })));
  });

// POST /api/imaging/studies/:id/assign  { radiologistId: string | null }
// Radiographer/admin assign, reassign or unassign (null) before claim.
// After claim: radiographer 409 assignment_locked, admin override ok.
// Notifies the new radiologist and, on a change, the previous one.
// Returns the full study DTO (assignedTo*, assignedBy*, assignedAt,
// claimed, assignmentLocked, claimedBy*, claimedAt, lifecycle...).
router.post('/studies/:id/assign',
  requireRole('radiographer', 'admin'),
  requireCustomImaging('imaging.upload', 'Your custom role does not include acquiring/uploading imaging.'),
  async (req, res) => {
    const study = await loadStudyForUser(req.params.id, req.user);
    if (!study) return res.status(404).json({ error: 'not_found' });
    const body = req.body || {};
    const has = k => Object.prototype.hasOwnProperty.call(body, k);
    if (!has('radiologistId') && !has('staffId') && !has('assignedToId')) {
      return res.status(400).json({ error: 'radiologist_id_required',
        message: 'Send radiologistId (or null to unassign).' });
    }
    const radiologistId = has('radiologistId') ? body.radiologistId
      : has('staffId') ? body.staffId : body.assignedToId;
    let target = null;
    if (radiologistId !== null && radiologistId !== '') {
      target = await db.prepare(
        "SELECT id, name FROM staff WHERE id = ? AND role = 'radiologist' AND status = 'active'"
      ).get(String(radiologistId));
      if (!target) {
        return res.status(400).json({ error: 'active_radiologist_required',
          message: 'Choose an active radiologist, or send radiologistId: null to unassign.' });
      }
    }
    try {
      const result = await imagingSync.assignRadiologist(req, study, target);
      const row = await loadStudyForUser(study.id, req.user) || result.study;
      const dto = await studyDtoWithPayment(row, req.user);
      return res.json(Object.assign({}, dto, { assignmentChange: result.kind }));
    } catch (e) {
      return res.status(e.status || 500).json({
        error: e.code || 'assign_failed', message: e.message,
        ...imagingSync.assignmentFields(study)
      });
    }
  });

// POST /api/imaging/studies/:id/claim
// The radiologist claims the study (same claim as
// POST /api/dicom/studies/:id/claim): claimedBy*/claimedAt are stamped
// and the assignment locks. Returns the full study DTO.
router.post('/studies/:id/claim',
  requireRole('radiologist', 'admin'),
  requireCustomImaging('imaging.report', 'Your custom role does not include writing imaging reports.'),
  async (req, res) => {
    const study = await loadStudyForUser(req.params.id, req.user);
    if (!study) return res.status(404).json({ error: 'not_found' });
    try {
      const result = await imagingSync.claimStudy(req, study,
        { id: req.user.id, name: req.user.name });
      const row = await loadStudyForUser(study.id, req.user) || result.study;
      const dto = await studyDtoWithPayment(row, req.user);
      return res.json(Object.assign({}, dto, { assignmentChange: result.kind }));
    } catch (e) {
      return res.status(e.status || 500).json({
        error: e.code || 'claim_failed', message: e.message,
        ...imagingSync.assignmentFields(study)
      });
    }
  });

// POST /api/imaging/studies/:id/release-claim — radiologist releases
// own claim (admin any); assignment then changeable by radiographer.
router.post('/studies/:id/release-claim',
  requireRole('radiologist', 'admin'),
  requireCustomImaging('imaging.report', 'Your custom role does not include writing imaging reports.'),
  async (req, res) => {
    const study = await loadStudyForUser(req.params.id, req.user);
    if (!study) return res.status(404).json({ error: 'not_found' });
    try {
      const result = await imagingSync.releaseClaim(req, study);
      const row = await loadStudyForUser(study.id, req.user) || result.study;
      const dto = await studyDtoWithPayment(row, req.user);
      return res.json(Object.assign({}, dto, { assignmentChange: result.kind }));
    } catch (e) {
      return res.status(e.status || 500).json({
        error: e.code || 'release_failed', message: e.message,
        ...imagingSync.assignmentFields(study)
      });
    }
  });

// GET /api/imaging/studies?modality=XR&status=Requested&from=...&to=...
// The queue page uses this. Default: everything not cancelled, newest first.

/* POST /studies/:id/delivered — v8.9.18: signed report printed/sent to
   the patient. Status stays Released/Verified; delivered stamps carry
   who/when/channel and the label reads Delivered. Reprint logs again. */
router.post('/studies/:id/delivered', async (req, res) => {
  const study = await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get(req.params.id);
  if (!study) return res.status(404).json({ error: 'study_not_found' });
  // v8.9.29 (A6): delivery requires a SIGNED current report. Study
  // status alone (Reported/Verified from an unsigned draft, or a
  // previously forged delivered_at) is not proof of signing.
  const signedReport = await db.prepare(
    'SELECT id FROM imaging_reports WHERE study_id = ? AND is_current = 1 AND signed_at IS NOT NULL'
  ).get(study.id).catch(() => null);
  if (!signedReport || !['Verified', 'Released', 'Reported'].includes(study.status)) {
    return res.status(409).json({ error: 'report_not_signed',
      message: 'Only a signed report can be marked delivered.' });
  }
  const channel = String((req.body || {}).channel || 'print').trim().slice(0, 40) || 'print';
  const at = new Date().toISOString();
  await db.prepare(
    'UPDATE imaging_studies SET delivered_at = ?, delivered_by_name = ?, delivery_channel = ?, updated_at = ? WHERE id = ?'
  ).run(at, req.user.name, channel, at, study.id);
  await writeAudit(req, 'imaging.report.delivered', {
    entity: 'imaging_study', entityId: study.id, patientId: study.patient_id,
    visitId: study.visit_id, after: { deliveredAt: at, deliveredBy: req.user.name, channel }
  });
  await auditNoImageContinuation(req, study, 'delivered',
    (req.body || {}).noImageReason);
  const row = await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get(study.id);
  const dto = studyDto(row);
  await attachSync([dto], [row], req.user);
  dto.lifecycleStatus = 'delivered';
  dto.lifecycleLabel = 'Delivered';
  res.json(dto);
});

router.get('/studies', async (req, res) => {
  const { modality, status, from, to, q } = req.query;
  const where = [];
  const args = [];

  if (modality) { where.push('s.modality = ?'); args.push(modality); }
  const wanted = lifecycleWanted(req);
  if (status && !wanted) { where.push('s.status = ?'); args.push(status); }
  if (wanted === 'cancelled') { where.push("s.status = 'Cancelled'"); }
  if (from)     { where.push('s.created_at >= ?'); args.push(from); }
  if (to)       { where.push('s.created_at <= ?'); args.push(to); }
  if (q) {
    // Accession / visit / patient / exam search (case-insensitive).
    const like = '%' + String(q).toLowerCase().replace(/[\\%_]/g, c => '\\' + c) + '%';
    where.push('(LOWER(COALESCE(s.accession_number, \'\')) LIKE ? OR LOWER(s.visit_id) LIKE ? ' +
      'OR LOWER(s.patient_id) LIKE ? OR LOWER(COALESCE(p.full_name, \'\')) LIKE ? ' +
      'OR LOWER(s.study_description) LIKE ?)');
    args.push(like, like, like, like, like);
  }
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
  if (wanted !== 'cancelled') where.push("s.status != 'Cancelled'");

  const sql = 'SELECT s.*, p.full_name AS patient_name, p.dob, p.sex, e.consultant, e.data_json AS encounter_data ' +
    'FROM imaging_studies s LEFT JOIN patients p ON p.id = s.patient_id ' +
    'LEFT JOIN encounters e ON e.visit_id = s.visit_id' +
    ' WHERE ' + where.join(' AND ') +
    ' ORDER BY ' +
    "CASE s.priority WHEN 'STAT' THEN 0 WHEN 'Urgent' THEN 1 ELSE 2 END, " +
    's.created_at DESC LIMIT 500';

  const rows = await db.prepare(sql).all(...args);
  res.json(filterLifecycle(await studyDtosWithPayment(rows, req.user), wanted));
});

// GET /api/imaging/studies/:id  — full detail (files + reports + study)
router.get('/studies/all', async (req, res) => {
  const { status, modality, patientId } = req.query || {};
  let where = [];
  let args = [];

  const wanted = lifecycleWanted(req);
  if (status && !wanted) {
    where.push('s.status = ?');
    args.push(status);
  }
  if (modality) {
    where.push('s.modality LIKE ?');
    args.push('%' + String(modality).replace(/[\\%_]/g, c => '\\' + c) + '%');
  }
  if (patientId) {
    where.push('s.patient_id = ?');
    args.push(patientId);
  }
  // Optional look-back window so the page can show older studies on demand.
  if (req.query.from) { where.push('s.created_at >= ?'); args.push(String(req.query.from)); }
  if (req.query.to)   { where.push('s.created_at <= ?'); args.push(String(req.query.to)); }
  if (req.query.q) {
    const like = '%' + String(req.query.q).toLowerCase().replace(/[\\%_]/g, c => '\\' + c) + '%';
    where.push('(LOWER(COALESCE(s.accession_number, \'\')) LIKE ? OR LOWER(s.visit_id) LIKE ? ' +
      'OR LOWER(s.patient_id) LIKE ? OR LOWER(COALESCE(p.full_name, \'\')) LIKE ? ' +
      'OR LOWER(s.study_description) LIKE ?)');
    args.push(like, like, like, like, like);
  }
  if (req.user.role === 'radiographer' || req.user.role === 'sonographer') {
    where.push('(s.performed_by_id IS NULL OR s.performed_by_id = ?)');
    args.push(req.user.id);
  }
  if (req.user.role === 'radiographer') where.push("UPPER(s.modality) != 'US'");
  if (req.user.role === 'sonographer') where.push("UPPER(s.modality) = 'US'");
  const limit = Math.max(1, Math.min(Math.floor(Number(req.query.limit)) || 500, 2000));

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const studies = await db.prepare(
    `SELECT s.*, p.full_name AS patient_name, p.dob, p.sex, e.consultant, e.data_json AS encounter_data
     FROM imaging_studies s
     LEFT JOIN patients p ON p.id = s.patient_id
     LEFT JOIN encounters e ON e.visit_id = s.visit_id
     ${whereClause}
     ORDER BY s.created_at DESC, s.id DESC LIMIT ${limit}`
  ).all(...args);

  res.json(filterLifecycle(await studyDtosWithPayment(studies, req.user), wanted));
});

router.get('/studies/:id', async (req, res) => {
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });

  const dto = await studyDtoWithPayment(study, req.user);
  // Receptionists track status/report readiness only — no gallery, file
  // URLs or report text (the signed report reaches them via Report Centre).
  if (imagingStatusOnly(req.user)) {
    return res.json({
      study: dto, files: [], reports: [], gallery: [], dicomInstances: [],
      priors: [], currentReport: null,
      lifecycleStatus: dto.lifecycleStatus, lifecycleLabel: dto.lifecycleLabel,
      counts: dto.counts, imageCount: dto.imageCount, reportState: dto.reportState
    });
  }

  const files = await db.prepare(
    'SELECT * FROM imaging_files WHERE study_id = ? ORDER BY uploaded_at ASC'
  ).all(study.id);
  const reports = await db.prepare(
    'SELECT * FROM imaging_reports WHERE study_id = ? ORDER BY version DESC'
  ).all(study.id);
  const dicomInstances = (dto.gallery || []).filter(g => g.source === 'dicom_instance');

  // Priors: same patient, other studies. Performers only get gallery URLs
  // for studies in their modality scope that they performed (or unassigned).
  let priors = await imagingSync.priorsFor(study);
  priors = priors.filter(pr => canAccessModality(req.user.role, pr.modality));
  if (req.user.role === 'radiographer' || req.user.role === 'sonographer') {
    priors = priors.map(pr => (pr.performedById && pr.performedById !== req.user.id)
      ? Object.assign({}, pr, { gallery: [] }) : pr);
  }

  res.json({
    study: dto,
    files: files.map(fileDto),
    reports: reports
      .filter(r => r.signed_at || ['radiologist', 'sonographer', 'admin', 'doctor'].includes(req.user.role) ||
        customHas(req, 'imaging.report'))
      .map(reportDto),
    gallery: dto.gallery || [],
    dicomInstances,
    priors,
    currentReport: dto.currentReport || null,
    lifecycleStatus: dto.lifecycleStatus, lifecycleLabel: dto.lifecycleLabel,
    counts: dto.counts, imageCount: dto.imageCount, reportState: dto.reportState
  });
});

// POST /api/imaging/studies  — create a study row (no files yet)
// Called by the imaging worklist when a radiographer claims a request,
// or by the frontend when a doctor orders imaging directly.
router.post('/studies', requireRole(...PERFORMER_ROLES),
  requireCustomImaging('imaging.upload', 'Your custom role does not include acquiring/uploading imaging.'),
  async (req, res) => {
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

  if (await rejectIfUnpaid(res, p.visitId, p.patientId, 'imaging')) return;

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
    // Unique per-study accession (Settings ID format), allocated inside
    // the transaction so concurrent claims cannot share a number. It is
    // deliberately NOT the visit number: one visit can hold many studies.
    const accessionNumber = await allocateAccession({ ownerRef: id });
    // Study ID + accession are permanently reserved: cancelling the
    // study never frees either number for reuse.
    await reservedIds.reserveId('imaging_study', id, {
      ownerRef: p.visitId, source: 'imaging-study' });
    await db.prepare(`
      INSERT INTO imaging_studies (
        id, accession_number, patient_id, visit_id, order_id, modality, body_part,
        study_description, clinical_indication, priority, status,
        created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, accessionNumber, p.patientId, p.visitId, p.orderId || null,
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
    // The exam may already be billed via its order (chargeKey 'order:<id>',
    // added when the encounter was saved) or via an earlier study. Charging
    // again here would reopen a settled bill with a duplicate line.
    const alreadyCharged = encounter.billing.some(line =>
      String(line.item || '').trim().toLowerCase() === String(p.studyDescription).trim().toLowerCase() &&
      (String(line.chargeKey || '').startsWith('imaging') ||
        (p.orderId && String(line.chargeKey || '') === 'order:' + p.orderId))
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
    'SELECT s.*, p.full_name AS patient_name, p.dob, p.sex, e.consultant, e.data_json AS encounter_data ' +
    'FROM imaging_studies s LEFT JOIN patients p ON p.id = s.patient_id ' +
    'LEFT JOIN encounters e ON e.visit_id = s.visit_id WHERE s.id = ?'
  ).get(id);

  // v8.9.3: the performing worklist hears about the new study
  // (ultrasound -> sonographers, everything else -> radiographers).
  // The creator is excluded by notifyRoles; deduped per study.
  const isUS = modality === 'US';
  await imagingSync.notifyRoles(req, [isUS ? 'sonographer' : 'radiographer'], {
    kind: 'imaging', type: 'info', icon: '🩻',
    title: 'New study assigned to your worklist',
    body: imagingSync.studyLabel(row || { study_description: p.studyDescription }),
    link: buildLink(isUS ? 'sonographer.html' : 'radiographer.html', { study: id }),
    dedupeKey: 'imaging:study-created:' + id,
    entity: 'imaging_study', entityId: id,
    patientId: p.patientId, visitId: p.visitId,
    meta: { studyId: id, event: 'imaging.study_created', modality,
      orderId: p.orderId || null, patientId: p.patientId, visitId: p.visitId }
  });

  res.status(201).json(await studyDtoWithPayment(row, req.user));
});

// PUT /api/imaging/studies/:id/safety-checklist
// Pregnancy/safety checklist captured before acquisition (XR/CT/MRI/MG/FL).
// Stored on the study, shown to the radiologist, audited. An emergency
// override (overrideReason) documents why the checklist could not be
// completed and lets acquisition proceed — it never silently skips.
router.put('/studies/:id/safety-checklist', requireRole(...PERFORMER_ROLES),
  requireCustomImaging('imaging.upload', 'Your custom role does not include acquiring/uploading imaging.'),
  async (req, res) => {
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });
  if (['Verified', 'Released', 'Cancelled'].includes(study.status)) {
    return res.status(409).json({ error: 'study_locked', message: 'The safety checklist cannot change after release.' });
  }
  const body = req.body || {};
  const overrideReason = String(body.overrideReason || '').trim().slice(0, 500);
  const pregnancyStatus = String(body.pregnancyStatus || '').trim();
  const PREGNANCY = ['not_pregnant', 'pregnant', 'possibly_pregnant', 'not_applicable', 'declined', 'unknown'];
  const checklist = {
    pregnancyStatus: PREGNANCY.includes(pregnancyStatus) ? pregnancyStatus : '',
    lastMenstrualPeriod: String(body.lastMenstrualPeriod || '').slice(0, 40),
    metalImplants: String(body.metalImplants || '').slice(0, 200),
    contrastAllergy: String(body.contrastAllergy || '').slice(0, 200),
    kidneyIssues: String(body.kidneyIssues || '').slice(0, 200),
    shieldingUsed: body.shieldingUsed === true,
    identityConfirmed: body.identityConfirmed === true,
    examConfirmed: body.examConfirmed === true,
    pregnancyRiskAcknowledged: body.pregnancyRiskAcknowledged === true,
    notes: String(body.notes || '').slice(0, 1000)
  };
  if (!overrideReason) {
    if (!checklist.identityConfirmed || !checklist.examConfirmed) {
      return res.status(400).json({
        error: 'safety_checklist_incomplete',
        message: 'Confirm patient identity and the requested exam, or record an emergency override reason.'
      });
    }
    if (safetyRequired(study.modality) && String(study.modality).toUpperCase() !== 'MRI' &&
        !checklist.pregnancyStatus) {
      return res.status(400).json({
        error: 'pregnancy_status_required',
        message: 'Record the pregnancy status (or not applicable / declined), or an emergency override reason.'
      });
    }
    if (['pregnant', 'possibly_pregnant'].includes(checklist.pregnancyStatus) &&
        !checklist.pregnancyRiskAcknowledged) {
      return res.status(400).json({
        error: 'pregnancy_risk_acknowledgement_required',
        message: 'Pregnancy is recorded: acknowledge that the risk/benefit was discussed and shielding/justification documented in notes before proceeding.'
      });
    }
  } else if (overrideReason.length < 5) {
    return res.status(400).json({
      error: 'override_reason_too_short',
      message: 'Give a short emergency override reason (at least 5 characters).'
    });
  }
  const now = nowIso();
  await db.prepare(`
    UPDATE imaging_studies SET
      safety_checklist_json = ?, safety_checked_by_id = ?,
      safety_checked_by_name = ?, safety_checked_at = ?,
      safety_override_reason = ?, updated_at = ?
    WHERE id = ?
  `).run(JSON.stringify(checklist), req.user.id, req.user.name, now,
    overrideReason || null, now, study.id);
  await writeAudit(req, overrideReason
    ? 'imaging.safety_checklist.override' : 'imaging.safety_checklist.recorded', {
    entity: 'imaging_study', entityId: study.id,
    patientId: study.patient_id, visitId: study.visit_id,
    after: { pregnancyStatus: checklist.pregnancyStatus || null, override: !!overrideReason },
    note: overrideReason || ('Pregnancy: ' + (checklist.pregnancyStatus || 'n/a'))
  });
  // Images uploaded before the checklist was recorded acquire now.
  const fresh = await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get(study.id);
  const imgCount = await db.prepare(
    "SELECT (SELECT COUNT(*) FROM imaging_files WHERE study_id = ? AND category = 'image') + " +
    '(SELECT COUNT(*) FROM dicom_instances WHERE study_id = ?) AS n'
  ).get(study.id, study.id);
  if (fresh && Number(imgCount.n) > 0) {
    await imagingSync.markAcquiredOnUpload(req, fresh);
  }
  const row = await loadStudyForUser(study.id, req.user);
  res.json(await studyDtoWithPayment(row, req.user));
});

// PATCH /api/imaging/studies/:id/status
// Moves the study through its lifecycle. Doctors can only verify.
router.patch('/studies/:id/status', async (req, res) => {
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });

  const rawNext = String((req.body || {}).status || (req.body || {}).lifecycle || '').trim();
  const next = LIFECYCLE_ALIASES[rawNext.toLowerCase()] || rawNext;
  if (!Object.prototype.hasOwnProperty.call(STUDY_TRANSITIONS, next)) {
    return res.status(400).json({ error: 'invalid_status',
      message: 'Use a lifecycle status: requested, acquired, submitted, signed, cancelled.' });
  }
  if (next === study.status) {
    // Idempotent retry (double-click / reconnect): already there.
    return res.json(await studyDtoWithPayment(study, req.user));
  }
  if (!STUDY_TRANSITIONS[study.status] || !STUDY_TRANSITIONS[study.status].includes(next)) {
    return res.status(409).json({
      error: 'invalid_transition',
      message: 'Cannot move an imaging study from ' + study.status + ' to ' + next + '.'
    });
  }

  // v8.9.36: cancel+refund hold — an exam awaiting administrator
  // approval must not be acquired/reported meanwhile.
  if (study.order_id && next !== 'Cancelled') {
    const heldOrder = await db.prepare('SELECT data_json FROM orders WHERE id = ?')
      .get(study.order_id).catch(() => null);
    let held = false;
    try { held = Boolean(JSON.parse((heldOrder || {}).data_json || '{}').cancelRefundPending); } catch (e) {}
    if (held) {
      return res.status(409).json({ error: 'cancel_refund_pending',
        message: 'This exam has a cancel test + refund request awaiting ' +
          'administrator approval. Do not acquire or report it until the ' +
          'request is approved or rejected.' });
    }
  }

  // No payment check here on purpose: the check happens once, when the study is
  // created (POST /studies). After that a bill change must never freeze the study.

  // Permission rules
  const role = req.user.role;
  const modality = String(study.modality || '').toUpperCase();
  const isUS = modality === 'US';
  // v8.9.5 custom roles act through their ticked imaging permission.
  const canUpload = PERFORMER_ROLES.includes(role) || customHas(req, 'imaging.upload');
  const canReportCustom = customHas(req, 'imaging.report');

  const sendingBack = next === 'Acquired' && study.status === 'With Radiologist';
  if (next === 'In Progress' || (next === 'Acquired' && !sendingBack)) {
    if (!canUpload || (isCustomUser(req) && !customHas(req, 'imaging.upload'))) {
      return res.status(403).json({ error: 'forbidden', message: 'Only a radiographer or sonographer can start or acquire a study.' });
    }
  }
  // Safety checklist before acquisition / hand-over (not ultrasound, and
  // not when the radiologist sends a study back for more images).
  if ((next === 'Acquired' && !sendingBack) || next === 'With Radiologist') {
    if (safetyRequired(modality) && !safetyRecorded(study)) {
      return res.status(409).json({
        error: 'safety_checklist_required',
        message: 'Complete the pregnancy/safety checklist (or record an emergency override) before acquisition.'
      });
    }
  }
  if (next === 'Verified' && !['doctor', 'radiologist', 'admin'].includes(role) && !canReportCustom) {
    return res.status(403).json({ error: 'forbidden', message: 'Only a doctor, radiologist or admin can verify a report.' });
  }
  if (next === 'Verified') {
    // v8.9.29 (A6): an unsigned draft cannot be verified into a
    // final/deliverable state.
    const signed = await db.prepare(
      'SELECT id FROM imaging_reports WHERE study_id = ? AND is_current = 1 AND signed_at IS NOT NULL'
    ).get(study.id).catch(() => null);
    if (!signed) {
      return res.status(409).json({ error: 'report_not_signed',
        message: 'Sign the report before verifying it.' });
    }
  }
  if (next === 'With Radiologist') {
    if (role !== 'radiographer' && role !== 'admin' && !customHas(req, 'imaging.upload')) {
      return res.status(403).json({ error: 'forbidden', message: 'Only a radiographer can send a study to the radiologist.' });
    }
    if (isUS) {
      return res.status(403).json({ error: 'forbidden', message: 'Ultrasound studies are reported by the sonographer.' });
    }
  }
  if (next === 'Reported' || next === 'Released') {
    const canReport = (isUS && (role === 'sonographer' || role === 'admin')) ||
                      (!isUS && (role === 'radiologist' || role === 'admin')) ||
                      canReportCustom;
    if (!canReport) {
      return res.status(403).json({ error: 'forbidden', message: 'You cannot finalize this report.' });
    }
    if (radiologistReportBlocked(req, study, res)) return;
  }
  if (next === 'Acquired' && study.status === 'With Radiologist') {
    if (role !== 'radiologist' && role !== 'admin' && !canReportCustom) {
      return res.status(403).json({ error: 'forbidden', message: 'Only a radiologist can send a study back for more images.' });
    }
  }
  if (next === 'Cancelled' && role !== 'admin' && role !== 'doctor' && !req.user.hasAdminPower) {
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
  if (next === 'Verified' || next === 'Released' || next === 'Reported') {
    // Signing stamps verified_* so Verified Today / turnaround count it.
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
  if (next === 'With Radiologist') {
    patch.submitted_by_id = req.user.id;
    patch.submitted_by_name = req.user.name;
    patch.submitted_at = now;
  }
  if (sendingBack) {
    // Back with the radiographer: submission + claim are cleared so the
    // next submit/claim starts clean.
    patch.submitted_by_id = null; patch.submitted_by_name = null;
    patch.submitted_at = null;
    patch.assigned_to_id = null; patch.assigned_to_name = null;
    patch.assigned_by_id = null; patch.assigned_by_name = null;
    patch.assigned_at = null;
    patch.claimed_by_id = null; patch.claimed_by_name = null;
    patch.claimed_at = null;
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

    if (study.order_id && (next === 'Reported' || next === 'Released')) {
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
    before: { status: study.status },
    after: { status: next, lifecycleStatus: imagingSync.lifecycleFor(
      Object.assign({}, study, { status: next }), null).lifecycleStatus },
    note: next === 'Released'
      ? 'Report signed and released by ' + req.user.name
      : (patch.cancelled_reason || '')
  });

  if (['With Radiologist', 'Reported', 'Released', 'Verified'].includes(next)) {
    await auditNoImageContinuation(req, study,
      next === 'With Radiologist' ? 'sent_to_radiologist' : 'signed_or_released',
      (req.body || {}).noImageReason);
  }

  // Notifications: radiologists on submit, receptionists on sign.
  if (next === 'With Radiologist') {
    // Assigned study: only that radiologist is pinged (they were already
    // notified on assignment; this is the "images are ready" nudge).
    // Unassigned: every radiologist, first claim wins.
    await imagingSync.notifyRoles(req, ['radiologist'], {
      kind: 'imaging', type: 'info', icon: '🩻',
      title: 'Imaging study submitted for reporting',
      body: imagingSync.studyLabel(study),
      link: buildLink('radiologist-console.html', { study: study.id }),
      onlyStaffIds: study.assigned_to_id ? [study.assigned_to_id] : undefined,
      // Per submission: a study sent back and re-submitted pings again.
      dedupeKey: 'imaging:submitted:' + study.id + ':' + (patch.submitted_at || now),
      entity: 'imaging_study', entityId: study.id,
      patientId: study.patient_id, visitId: study.visit_id,
      meta: { studyId: study.id, event: 'imaging.submitted',
        assigneeId: study.assigned_to_id || null }
    });
  }
  if (next === 'Reported' || next === 'Released' || next === 'Verified') {
    // Dedupe per signed report version, shared with the report-release
    // path below, so signing + verifying never double-pings reception.
    const current = await db.prepare(
      'SELECT version FROM imaging_reports WHERE study_id = ? AND is_current = 1'
    ).get(study.id).catch(() => null);
    await notifyReportReady(req, study, {
      amending: false,
      version: current && current.version != null ? Number(current.version) : now
    });
  }

  const row = await loadStudyForUser(study.id, req.user) ||
    await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get(study.id);
  res.json(await studyDtoWithPayment(row, req.user));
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
  uploadSingleFile,
  async (req, res) => {
    const study = await loadStudyForUser(req.params.id, req.user);
    if (!study) {
      if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
      return res.status(404).json({ error: 'not_found' });
    }
    const signedReport = await db.prepare(
      'SELECT id FROM imaging_reports WHERE study_id = ? AND is_current = 1 AND signed_at IS NOT NULL'
    ).get(study.id);
    if (['Verified', 'Released', 'Cancelled'].includes(study.status) || signedReport) {
      if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
      return res.status(409).json({
        error: 'study_locked',
        message: 'Cannot add files after the report is signed/released or the study is cancelled.'
      });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'file_required' });
    }

    // v2.0: resolve the file category from the form field.
    const category = (String(req.body.category || 'image').toLowerCase() === 'report')
      ? 'report' : 'image';
    if (req.user.role === 'radiologist' && category !== 'report') {
      if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
      return res.status(403).json({ error: 'radiologist_view_only',
        message: 'Radiologists view images — uploading images/DICOM is done by the radiographer. Use Request More Images if you need more.' });
    }
    // v8.9.5 custom roles: image/DICOM upload needs imaging.upload;
    // report-document upload needs imaging.report. View-only uploads nothing.
    if (isCustomUser(req) && !req.user.hasAdminPower) {
      const allowed = category === 'report'
        ? customHas(req, 'imaging.report') || customHas(req, 'imaging.upload')
        : customHas(req, 'imaging.upload');
      if (!allowed) {
        if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
        return res.status(403).json({ error: 'forbidden',
          message: category === 'report'
            ? 'Your custom role does not include uploading report documents.'
            : 'Your custom role is view-only for imaging — uploading images/DICOM is not included.' });
      }
    }

    // v8: sniff magic bytes — client MIME/extension are never trusted.
    const sniffed = await sniffFile(req.file.path).catch(() => null);
    if (!sniffed) {
      try { fs.unlinkSync(req.file.path); } catch (e) {}
      return res.status(415).json({ error: 'unsupported_file_content', message: 'File content is not a supported image, video, DICOM or document.' });
    }
    const mime = sniffed.mime;
    const isPdf   = mime === 'application/pdf';
    const isDoc   = mime === 'application/msword' ||
                    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const isImage = mime.startsWith('image/') || mime === 'application/dicom' || mime.startsWith('video/');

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

    // v8.9: DICOM sent to the imaging files route (radiographer /
    // radiologist page) becomes a dicom_instance — the same gallery item
    // the DICOM page shows — never a dead imaging_files row.
    if (mime === 'application/dicom') {
      try {
        const buffer = await fs.promises.readFile(req.file.path);
        const { row, transition, duplicate } = await imagingSync.storeDicomInstance(
          req, buffer, req.file.originalname, { study });
        try { fs.unlinkSync(req.file.path); } catch (e) {}
        const item = imagingSync.dicomGalleryItem(row);
        const fresh = await loadStudyForUser(study.id, req.user);
        const dto = fresh ? await studyDtoWithPayment(fresh, req.user) : null;
        return res.status(duplicate ? 200 : 201).json(Object.assign({}, item, {
          instanceId: row.id, duplicate: !!duplicate,
          safetyBlocked: !!(transition && transition.safetyBlocked),
          study: dto,
          studyStatus: dto ? dto.status : study.status,
          lifecycleStatus: dto ? dto.lifecycleStatus : null,
          counts: dto ? dto.counts : null
        }));
      } catch (err) {
        try { fs.unlinkSync(req.file.path); } catch (e) {}
        return res.status(err.status || 500).json({
          error: 'dicom_import_failed', message: err.message });
      }
    }

    try {
      const stored = await imagingStorage.put(
        study.id, fileId, req.file.originalname, mime, req.file.path
      );

      await db.prepare(`
        INSERT INTO imaging_files (
          id, study_id, filename, storage_key, mime_type, size_bytes,
          sha256, caption, category, uploaded_by_id, uploaded_by_name, uploaded_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        fileId, study.id, String(req.file.originalname || '').slice(0, 255), stored.storageKey,
        mime, stored.sizeBytes, stored.sha256, caption, category,
        req.user.id, req.user.name, nowIso()
      );

      await writeAudit(req, 'imaging.file.uploaded', {
        entity: 'imaging_file', entityId: fileId,
        patientId: study.patient_id, visitId: study.visit_id,
        note: req.file.originalname + ' · ' + Math.round(stored.sizeBytes / 1024) + ' KB · sha256 ' + stored.sha256.slice(0, 12)
              + ' · category ' + category
      });

      // First image/DICOM on the study = acquired (safety gate inside).
      let transition = null;
      if (category === 'image') {
        transition = await imagingSync.markAcquiredOnUpload(req, study);
      }
      const row = await db.prepare('SELECT * FROM imaging_files WHERE id = ?').get(fileId);
      const fresh = await loadStudyForUser(study.id, req.user);
      const dto = fresh ? await studyDtoWithPayment(fresh, req.user) : null;
      res.status(201).json(Object.assign({}, fileDto(row), {
        safetyBlocked: !!(transition && transition.safetyBlocked),
        study: dto,
        studyStatus: dto ? dto.status : study.status,
        lifecycleStatus: dto ? dto.lifecycleStatus : null,
        counts: dto ? dto.counts : null
      }));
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
  if (imagingStatusOnly(req.user)) return res.status(403).json({ error: 'forbidden' });
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });

  const file = await db.prepare(
    'SELECT * FROM imaging_files WHERE id = ? AND study_id = ?'
  ).get(req.params.fileId, study.id);
  if (!file) return res.status(404).json({ error: 'file_not_found' });

  const rangeHeader = req.headers.range;
  let totalSize = file.size_bytes;
  const parsedRange = parseRange(rangeHeader, totalSize);
  if (rangeHeader && (!parsedRange || parsedRange.start > parsedRange.end || parsedRange.start >= totalSize)) {
    res.setHeader('Content-Range', 'bytes */' + totalSize);
    return res.status(416).json({ error: 'range_not_satisfiable' });
  }

  try {
    const result = await imagingStorage.getStream(file.storage_key, parsedRange);
    const isDocument = file.category === 'report' ||
      ['application/pdf', 'application/msword',
       'application/vnd.openxmlformats-officedocument.wordprocessingml.document'].includes(file.mime_type);
    res.setHeader('Content-Type', file.mime_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (isDocument) res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Content-Disposition',
      (isDocument ? 'attachment' : 'inline') + '; filename="' + encodeURIComponent(file.filename) + '"');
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

    await writeAudit(req, req.query.print ? 'imaging.file.print_preview' : 'imaging.file.downloaded', {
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
    res.status(status).json({ error: 'download_failed' });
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
  // Custom roles (without admin powers) never delete files.
  if (isCustomUser(req) && !req.user.hasAdminPower) {
    return res.status(403).json({
      error: 'custom_role_cannot_delete',
      message: 'Custom roles cannot delete imaging files. Ask an administrator.'
    });
  }
  const isAdmin = req.user && (req.user.role === 'admin' || req.user.hasAdminPower);
  const isUploader = file.uploaded_by_id && req.user && file.uploaded_by_id === req.user.id;
  if (!isAdmin && !isUploader) {
    return res.status(403).json({
      error: 'forbidden',
      message: 'You can only delete images you uploaded yourself.'
    });
  }
  if (['Verified', 'Released', 'Reported', 'Completed'].includes(study.status) &&
      (!isAdmin || String((req.body || {}).reason || '').trim().length < 10)) {
    return res.status(403).json({
      error: 'final_study_file_locked',
      message: 'Files on a finalised study can only be removed by an admin with a reason.'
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
// becomes version N+1 with is_current=1 and the previous is preserved
// (is_current=0, never edited or deleted).
// Amendment: changing a signed/final (Reported/Verified/Released) report
// requires amendedReason AND release=true in the same call, so the signed
// original stays current until the amended version is signed and
// re-released — there is no window where an unsigned draft is the
// released report. Only the reporting clinician for the modality
// (radiologist, or sonographer for ultrasound) or an admin may amend.

// PUT /api/imaging/studies/:id/report-draft
// Server autosave for the report editor: upserts the ONE unsigned draft
// version in place (never version spam, never touches a signed report).
// Partial fields merge over the existing draft. Saving a draft as the
// radiologist claims an unassigned study (lifecycle -> reporting).
router.put('/studies/:id/report-draft', requireReportRole, async (req, res) => {
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });
  if (study.status === 'Cancelled') return res.status(409).json({ error: 'study_cancelled' });
  if (!['Acquired', 'With Radiologist', 'Reported'].includes(study.status)) {
    return res.status(409).json({ error: 'invalid_transition',
      message: 'A report draft can only be saved after acquisition.' });
  }
  if (radiologistReportBlocked(req, study, res)) return;
  const p = req.body || {};
  const prev = await db.prepare(
    'SELECT * FROM imaging_reports WHERE study_id = ? AND is_current = 1 ORDER BY version DESC LIMIT 1'
  ).get(study.id);
  if (prev && prev.signed_at) {
    return res.status(409).json({ error: 'report_signed',
      message: 'This report is signed. Amend it with a reason instead of editing the draft.' });
  }
  const pick = (key, col) => p[key] !== undefined
    ? (String(p[key] || '').slice(0, 20000) || null)
    : (prev ? prev[col] : null);
  const fields = {
    clinical_history: pick('clinicalHistory', 'clinical_history'),
    technique: pick('technique', 'technique'),
    findings: pick('findings', 'findings'),
    impression: pick('impression', 'impression'),
    recommendation: pick('recommendation', 'recommendation'),
    critical_flag: p.criticalFlag !== undefined ? (p.criticalFlag ? 1 : 0)
      : (prev ? prev.critical_flag : 0),
    critical_note: pick('criticalNote', 'critical_note'),
    rich_html: p.richHtml !== undefined ? (sanitizeRichHtml(p.richHtml) || null)
      : (prev ? prev.rich_html : null),
    rich_text: null
  };
  fields.rich_text = fields.rich_html ? (richHtmlToText(fields.rich_html) || null) : null;
  if (!fields.clinical_history && !fields.technique && !fields.findings &&
      !fields.impression && !fields.recommendation && !fields.rich_text) {
    return res.status(400).json({ error: 'empty_report', message: 'Draft is empty.' });
  }
  if (fields.critical_flag && !fields.critical_note) {
    return res.status(400).json({ error: 'critical_note_required',
      message: 'A critical finding requires a note.' });
  }
  const now = nowIso();
  const changed = !prev || Object.keys(fields).some(k =>
    String(prev[k] == null ? '' : prev[k]) !== String(fields[k] == null ? '' : fields[k]));
  let id;
  if (prev) {
    id = prev.id;
    await db.prepare(`UPDATE imaging_reports SET clinical_history = ?, technique = ?,
      findings = ?, impression = ?, recommendation = ?, rich_html = ?, rich_text = ?,
      critical_flag = ?, critical_note = ?, written_by_id = ?, written_by_name = ?, written_at = ?
      WHERE id = ? AND signed_at IS NULL`)
      .run(fields.clinical_history, fields.technique, fields.findings,
        fields.impression, fields.recommendation, fields.rich_html, fields.rich_text,
        fields.critical_flag, fields.critical_note, req.user.id, req.user.name, now, id);
  } else {
    id = newId('REP');
    const maxV = await db.prepare(
      'SELECT MAX(version) AS v FROM imaging_reports WHERE study_id = ?').get(study.id);
    await db.prepare(`INSERT INTO imaging_reports (
        id, study_id, version, clinical_history, technique, findings, impression,
        recommendation, rich_html, rich_text, critical_flag, critical_note, written_by_id,
        written_by_name, written_at, is_current, amended_reason,
        signed_by_id, signed_by_name, signed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,NULL,NULL,NULL,NULL)`)
      .run(id, study.id, Number(maxV.v || 0) + 1, fields.clinical_history,
        fields.technique, fields.findings, fields.impression,
        fields.recommendation, fields.rich_html, fields.rich_text,
        fields.critical_flag, fields.critical_note,
        req.user.id, req.user.name, now);
  }
  // Drafting = reporting: a radiologist saving a draft claims the study
  // (assigned to them, or unassigned — the guard above refused the rest),
  // which locks the assignment. Audited as a claim, once.
  if ((req.user.role === 'radiologist' || customHas(req, 'imaging.report')) &&
      !imagingSync.isClaimed(study) &&
      String(study.modality || '').toUpperCase() !== 'US') {
    await imagingSync.claimStudy(req, study, { id: req.user.id, name: req.user.name });
  } else {
    await db.prepare('UPDATE imaging_studies SET updated_at = ? WHERE id = ?')
      .run(now, study.id);
  }
  if (changed) {
    await writeAudit(req, prev ? 'imaging.report.draft_saved' : 'imaging.report.draft_created', {
      entity: 'imaging_report', entityId: id,
      patientId: study.patient_id, visitId: study.visit_id,
      after: { version: prev ? Number(prev.version) : 1, lifecycleStatus: 'reporting' },
      note: 'Report draft autosaved by ' + req.user.name
    });
  }
  const row = await db.prepare('SELECT * FROM imaging_reports WHERE id = ?').get(id);
  const fresh = await loadStudyForUser(study.id, req.user);
  const dto = fresh ? await studyDtoWithPayment(fresh, req.user) : null;
  res.status(prev ? 200 : 201).json(Object.assign({}, reportDto(row), {
    study: dto, lifecycleStatus: dto ? dto.lifecycleStatus : 'reporting',
    reportState: dto ? dto.reportState : null
  }));
});

router.post('/studies/:id/reports', requireReportRole, async (req, res) => {
  const study = await loadStudyForUser(req.params.id, req.user);
  if (!study) return res.status(404).json({ error: 'not_found' });
  if (study.status === 'Cancelled') {
    return res.status(409).json({ error: 'study_cancelled' });
  }
  if (!['Acquired', 'With Radiologist', 'Reported', 'Verified', 'Released'].includes(study.status)) {
    return res.status(409).json({
      error: 'invalid_transition',
      message: 'A report can only be created after acquisition.'
    });
  }

  const p = req.body || {};
  const richHtml = p.richHtml !== undefined ? sanitizeRichHtml(p.richHtml) : '';
  const richText = richHtml ? richHtmlToText(richHtml) : '';
  const release = p.release === true;
  const isUS = String(study.modality || '').toUpperCase() === 'US';
  const canSign = isUS
    ? ['sonographer', 'admin'].includes(req.user.role) || customHas(req, 'imaging.report')
    : ['radiologist', 'admin'].includes(req.user.role) || customHas(req, 'imaging.report');
  if (release && !canSign) {
    return res.status(403).json({
      error: 'forbidden',
      message: isUS
        ? 'Only a sonographer can sign and release an ultrasound report.'
        : 'Only a radiologist can sign and release a report.'
    });
  }
  if (!richText && (!p.findings || !p.impression)) {
    return res.status(400).json({
      error: 'empty_report',
      message: 'Write the report in the editor, or complete Findings and Impression.'
    });
  }
  if (p.criticalFlag && !p.criticalNote) {
    return res.status(400).json({
      error: 'critical_note_required',
      message: 'A critical finding requires a note.'
    });
  }
  if (!richText && (req.user.role === 'radiologist' || customHas(req, 'imaging.report')) && !isUS && (!p.clinicalHistory || !p.technique)) {
    return res.status(400).json({
      error: 'report_sections_required',
      message: 'Radiologist reports require clinical history and technique.'
    });
  }
  if (!richText && release && (!p.clinicalHistory || !p.technique)) {
    return res.status(400).json({
      error: 'report_sections_required',
      message: 'A report must include clinical history and technique before release.'
    });
  }

  const prev = await db.prepare(
    'SELECT * FROM imaging_reports WHERE study_id = ? ORDER BY version DESC LIMIT 1'
  ).get(study.id);
  // An unsigned draft (incl. legacy 'Reported' draft) is edited/signed in
  // place as the same version; only a signed report is amended as N+1.
  const unsignedDraft = !!(prev && !prev.signed_at && prev.is_current);
  const version = unsignedDraft ? Number(prev.version)
    : (prev ? Number(prev.version) + 1 : 1);
  const finalStatus = ['Verified', 'Released'].includes(study.status);
  const amending = !!(prev && (prev.signed_at || finalStatus));
  if (!amending && radiologistReportBlocked(req, study, res)) return;
  if (amending) {
    if (!canSign) {
      return res.status(403).json({
        error: 'forbidden',
        message: isUS
          ? 'Only a sonographer or admin can amend a released ultrasound report.'
          : 'Only a radiologist or admin can amend a released report.'
      });
    }
    if (!String(p.amendedReason || '').trim()) {
      return res.status(400).json({
        error: 'amended_reason_required',
        message: 'Amending a released report requires a reason.'
      });
    }
    if (!release) {
      return res.status(409).json({
        error: 'amendment_requires_release',
        message: 'An amended report must be signed and re-released in the same step; the signed original remains current until then.'
      });
    }
  }

  const id = unsignedDraft ? prev.id : newId('REP');
  const now = nowIso();

  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.prepare(
      'UPDATE imaging_reports SET is_current = 0 WHERE study_id = ?'
    ).run(study.id);

    if (unsignedDraft) {
      await db.prepare(`UPDATE imaging_reports SET clinical_history = ?, technique = ?,
        findings = ?, impression = ?, recommendation = ?, rich_html = ?, rich_text = ?,
        critical_flag = ?, critical_note = ?, written_by_id = ?, written_by_name = ?, written_at = ?,
        is_current = 1, signed_by_id = ?, signed_by_name = ?, signed_at = ?
        WHERE id = ? AND signed_at IS NULL`)
        .run(p.clinicalHistory || null, p.technique || null,
          p.findings || null, p.impression || null, p.recommendation || null,
          richHtml || null, richText || null,
          p.criticalFlag ? 1 : 0, p.criticalNote || null,
          req.user.id, req.user.name, now,
          release ? req.user.id : null, release ? req.user.name : null,
          release ? now : null, id);
    } else {
      await db.prepare(`
        INSERT INTO imaging_reports (
          id, study_id, version, clinical_history, technique, findings, impression, recommendation,
          rich_html, rich_text, critical_flag, critical_note, written_by_id, written_by_name,
          written_at, is_current, amended_reason, signed_by_id, signed_by_name, signed_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)
      `).run(
        id, study.id, version,
        p.clinicalHistory || null, p.technique || null,
        p.findings || null, p.impression || null, p.recommendation || null,
        richHtml || null, richText || null,
        p.criticalFlag ? 1 : 0, p.criticalNote || null,
        req.user.id, req.user.name, now,
        amending ? String(p.amendedReason).slice(0, 500) : null,
        release ? req.user.id : null,
        release ? req.user.name : null,
        release ? now : null
      );
    }

    // v8.9.29 (A6): an UNSIGNED save is a draft. It must not move the
    // study to Reported (which read as completed, esp. ultrasound),
    // complete the order, or become deliverable. Status stays where
    // it was until the report is signed/released.
    const newStatus = release ? 'Released' : study.status;
    const updated = await db.prepare(`
      UPDATE imaging_studies SET
        status = ?,
        reported_by_id = ?, reported_by_name = ?, reported_at = ?,
        verified_by_id = ?, verified_by_name = ?, verified_at = ?,
        assigned_to_id = COALESCE(assigned_to_id, ?),
        assigned_to_name = COALESCE(assigned_to_name, ?),
        assigned_by_id = COALESCE(assigned_by_id, ?),
        assigned_by_name = COALESCE(assigned_by_name, ?),
        assigned_at = COALESCE(assigned_at, ?),
        claimed_by_id = COALESCE(claimed_by_id, ?),
        claimed_by_name = COALESCE(claimed_by_name, ?),
        claimed_at = COALESCE(claimed_at, ?),
        delivered_at = CASE WHEN ? = 1 THEN NULL ELSE delivered_at END,
        delivered_by_name = CASE WHEN ? = 1 THEN NULL ELSE delivered_by_name END,
        delivery_channel = CASE WHEN ? = 1 THEN NULL ELSE delivery_channel END,
        updated_at = ?
      WHERE id = ? AND status = ?
    `).run(
      // Signing releases the report. A draft saved by the radiologist stays "With Radiologist"
      // (not visible to the radiographer as a finished report).
      // verified_* is stamped on release so Verified Today counts it.
      newStatus,
      release ? req.user.id : study.reported_by_id,
      release ? req.user.name : study.reported_by_name,
      release ? now : study.reported_at,
      release ? req.user.id : study.verified_by_id,
      release ? req.user.name : study.verified_by_name,
      release ? now : study.verified_at,
      ...((!isUS && req.user.role === 'radiologist' && !amending)
        ? [req.user.id, req.user.name, req.user.id, req.user.name, now,
           req.user.id, req.user.name, now]
        : [null, null, null, null, null, null, null, null]),
      amending ? 1 : 0, amending ? 1 : 0, amending ? 1 : 0,
      now, study.id, study.status);
    if (!updated.changes) {
      throw Object.assign(new Error('invalid_transition'), { status: 409 });
    }

    if (study.order_id && release) {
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
  if (p.criticalFlag && !(prev && prev.critical_flag && prev.critical_note === p.criticalNote)) {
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

  await writeAudit(req, amending
    ? 'imaging.report.amended'
    : (release ? 'imaging.report.released' : 'imaging.report.created'), {
    entity: 'imaging_report', entityId: id,
    patientId: study.patient_id, visitId: study.visit_id,
    before: amending ? { version: Number(prev.version), status: study.status } : undefined,
    after: { version: version, critical: !!p.criticalFlag, status: release ? 'Released' : study.status },
    note: amending
      ? 'Amended and re-released by ' + req.user.name + ': ' + String(p.amendedReason).slice(0, 200)
      : (release ? 'Signed and released by ' + req.user.name : 'Version ' + version)
  });

  if (!isUS && req.user.role === 'radiologist' && !amending &&
      !imagingSync.isClaimed(study)) {
    await writeAudit(req, 'imaging.study.claimed', {
      entity: 'imaging_study', entityId: study.id,
      patientId: study.patient_id, visitId: study.visit_id,
      before: { assignedToId: study.assigned_to_id || null, claimedById: null },
      after: { assignedToId: study.assigned_to_id || req.user.id,
        claimedById: req.user.id, claimedAt: now },
      note: 'Claimed by ' + req.user.name + ' on report ' +
        (release ? 'signing' : 'save') + '; assignment locked'
    });
  }
  if (release) {
    await auditNoImageContinuation(req, study,
      amending ? 'amended_and_released' : 'signed_and_released',
      p.noImageReason);
    // Same dedupe key as the status-sign path: one ping per signed
    // version; an amendment is a new version and pings again.
    await notifyReportReady(req, study, { amending, version });
  }
  const row = await db.prepare('SELECT * FROM imaging_reports WHERE id = ?').get(id);
  const fresh = await loadStudyForUser(study.id, req.user);
  const dto = fresh ? await studyDtoWithPayment(fresh, req.user) : null;
  res.status(unsignedDraft ? 200 : 201).json(Object.assign({}, reportDto(row), {
    study: dto, lifecycleStatus: dto ? dto.lifecycleStatus : null,
    reportState: dto ? dto.reportState : null
  }));
});

// ============================================================
// PATIENT — one-call view of all imaging for a patient
// ============================================================

router.get('/patients/:patientId', async (req, res) => {
  const where = ['s.patient_id = ?'];
  const args = [req.params.patientId];
  if (req.user.role === 'radiographer' || req.user.role === 'sonographer') {
    where.push('(s.performed_by_id IS NULL OR s.performed_by_id = ?)');
    args.push(req.user.id);
  }
  if (req.user.role === 'radiographer') where.push("UPPER(s.modality) != 'US'");
  if (req.user.role === 'sonographer') where.push("UPPER(s.modality) = 'US'");
  const rows = await db.prepare(
    'SELECT s.*, p.full_name AS patient_name, p.dob, p.sex, e.consultant, e.data_json AS encounter_data ' +
    'FROM imaging_studies s LEFT JOIN patients p ON p.id = s.patient_id ' +
    'LEFT JOIN encounters e ON e.visit_id = s.visit_id WHERE ' +
    where.join(' AND ') +
    ' ORDER BY s.created_at DESC, s.id DESC LIMIT 100'
  ).all(...args);
  res.json(await studyDtosWithPayment(rows, req.user));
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
     ORDER BY s.created_at DESC, s.id DESC LIMIT 500`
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

// v8.9.7 (Jacob): imaging catalogue and Price Management are ONE
// server record. Saving a procedure with a price writes the prices
// table in the same request (previously the price was only written
// to that browser's localStorage and never reached Price Management).
// v8.9.8 (Jacob): radiographer/sonographer/radiologist may still create
// the exam, but a price in their payload is NOT written — only admin/
// receptionist set prices. An exam saved with no price is flagged
// needsPricing and admin+receptionist are notified (deduped).
async function imagingPriceMap() {
  const rows = await db.prepare("SELECT key, data_json FROM prices WHERE category='imaging'").all();
  const map = {};
  for (const r of rows) {
    try { const d = JSON.parse(r.data_json); if (!d.archived) map[r.key.toLowerCase()] = d; } catch (e) {}
  }
  return map;
}
async function upsertImagingPrice(req, name, modality, code, price) {
  if (price == null) return null;
  if (!pricePolicy.canEditPricesForUser(req.user)) return null; // v8.9.8
  const clean = { price: Number(price), code: code || '', category: modality, modality, name,
    department: modality === 'US' ? 'Sonography' : 'Radiography', needsSorting: false };
  const beforeRow = await db.prepare("SELECT data_json FROM prices WHERE category='imaging' AND key=?").get(name);
  const before = beforeRow ? JSON.parse(beforeRow.data_json) : null;
  // v8.9.52: stale procedure save carrying the exact deleted amount
  // must not resurrect it; a different amount is an explicit re-price.
  const clearCat = require('../utils/clear-catalogue');
  const tomb = await clearCat.priceTombstone('imaging', name).catch(() => null);
  if (tomb && tomb.price != null && Number(tomb.price) === Number(price) && !before) return null;
  await db.prepare(`INSERT INTO prices (category, key, data_json) VALUES ('imaging',?,?)
    ON CONFLICT(category,key) DO UPDATE SET data_json=excluded.data_json`).run(name, JSON.stringify(clean));
  await clearCat.clearPriceTombstone('imaging', name).catch(() => {});
  const dept = modality === 'US' ? 'Sonography' : 'Radiography';
  await writeAudit(req, 'price.changed', {
    entity: 'price', entityId: 'imaging:' + name, department: dept, before, after: clean,
    note: (before ? 'Updated ' : 'Created ') + name + ' (' + dept + ') at GHS ' + Number(price).toFixed(2) + ' via imaging catalogue'
  });
  return clean;
}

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
  const priceMap = await imagingPriceMap();
  res.json(rows.map(function (r) {
    const priced = priceMap[String(r.name).toLowerCase()];
    return {
      id: r.id,
      name: r.name,
      modality: r.modality,
      bodyPart: r.body_part,
      code: r.code,
      price: priced ? Number(priced.price) : null,
      department: r.modality === 'US' ? 'Sonography' : 'Radiography',
      needsPricing: !priced || !(Number(priced.price) > 0),
      active: !!r.active,
      sortOrder: r.sort_order,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }));
});

// POST /api/imaging/procedures — upsert
router.post('/procedures', requireRole('radiographer', 'radiologist', 'sonographer', 'admin', 'receptionist'), async (req, res) => {
  // Custom roles reach here via effective base roles; a front-desk
  // (receptionist-mapped) custom role must not create exams — an
  // imaging permission is required (price writing is literal-role only).
  if (isCustomUser(req) && !req.user.hasAdminPower &&
      !customRoles.hasAnyPermission(req.user, ['imaging.view', 'imaging.upload', 'imaging.report'])) {
    return res.status(403).json({ error: 'forbidden',
      message: 'Your custom role does not include imaging procedures.' });
  }
  const p = req.body || {};
  const name = String(p.name || '').trim();
  const modality = String(p.modality || '').trim().toUpperCase();
  if (!name || !modality) {
    return res.status(400).json({ error: 'missing_fields', message: 'name and modality are required' });
  }
  // Department scope: sonographer = ultrasound (US) only;
  // radiographer/radiologist = radiography (non-US) only;
  // admin/receptionist = all (receptionist sets the price).
  const isUs = modality === 'US';
  if ((req.user.role === 'sonographer' && !isUs) ||
      ((req.user.role === 'radiographer' || req.user.role === 'radiologist') && isUs)) {
    return res.status(403).json({
      error: 'procedure_not_allowed',
      message: req.user.role === 'sonographer'
        ? 'You can only add Sonography (ultrasound) procedures. Ask an administrator or Radiography to add this one.'
        : 'You can only add Radiography procedures. Ask an administrator or Sonography to add ultrasound procedures.'
    });
  }
  let price = null;
  if (p.price != null && p.price !== '') {
    price = Number(p.price);
    if (!Number.isFinite(price) || price < 0 || price > 10000000) {
      return res.status(400).json({ error: 'invalid_price', message: 'Enter a valid price of zero or more.' });
    }
  }
  const priceIgnored = price != null && !pricePolicy.canEditPricesForUser(req.user);
  const now = new Date().toISOString();
  const existing = await db.prepare(
    'SELECT * FROM imaging_exams WHERE LOWER(name) = LOWER(?) AND modality = ?'
  ).get(name, modality);
  if (existing && (!p.id || p.id === existing.id)) {
    await db.prepare(`
      UPDATE imaging_exams SET
        active = 1,
        body_part = COALESCE(body_part, ?),
        code = COALESCE(code, ?),
        updated_at = ?
      WHERE id = ?
    `).run(p.bodyPart || null, p.code || null, now, existing.id);
    await writeAudit(req, 'imaging.procedure.saved', {
      entity: 'imaging_exam', entityId: existing.id,
      note: name + ' (' + modality + ') already in catalogue — kept existing entry'
    });
    const savedPrice = await upsertImagingPrice(req, existing.name, modality, p.code || existing.code, price);
    const kept = await db.prepare('SELECT * FROM imaging_exams WHERE id = ?').get(existing.id);
    const current = savedPrice || (await imagingPriceMap())[String(kept.name).toLowerCase()];
    const currentPrice = current ? Number(current.price) : null;
    const needsPricing = !(currentPrice > 0);
    if (needsPricing) {
      await notifyPriceNeeded(req, {
        kind: 'imaging_exam', name: kept.name, category: 'imaging',
        entityId: kept.id, detail: modality
      });
    }
    return res.status(200).json({
      id: kept.id, name: kept.name, modality: kept.modality,
      bodyPart: kept.body_part, code: kept.code, active: !!kept.active,
      price: currentPrice, needsPricing, priceIgnored,
      department: modality === 'US' ? 'Sonography' : 'Radiography',
      alreadyExisted: true
    });
  }
  if (existing && p.id && p.id !== existing.id) {
    // Renaming another entry onto an existing name would duplicate it.
    return res.status(409).json({ error: 'procedure_exists' });
  }
  const id = p.id || ('PROC-' + crypto.randomUUID());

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

  const savedPrice = await upsertImagingPrice(req, name, modality, p.code || null, price);
  const row = await db.prepare('SELECT * FROM imaging_exams WHERE id = ?').get(id);
  const current = savedPrice || (await imagingPriceMap())[String(row.name).toLowerCase()];
  const currentPrice = current ? Number(current.price) : null;
  const needsPricing = !(currentPrice > 0);
  if (needsPricing) {
    await notifyPriceNeeded(req, {
      kind: 'imaging_exam', name: row.name, category: 'imaging',
      entityId: row.id, detail: modality
    });
  }
  res.status(201).json({
    id: row.id, name: row.name, modality: row.modality,
    bodyPart: row.body_part, code: row.code, active: !!row.active,
    price: currentPrice, needsPricing, priceIgnored,
    department: modality === 'US' ? 'Sonography' : 'Radiography'
  });
});

// DELETE /api/imaging/procedures/:id — soft-delete
router.delete('/procedures/:id', requireRole('admin'), async (req, res) => {
  const exam = await db.prepare('SELECT * FROM imaging_exams WHERE id = ?').get(req.params.id);
  await db.prepare('UPDATE imaging_exams SET active = 0 WHERE id = ?').run(req.params.id);
  if (exam) {
    const prow = await db.prepare("SELECT data_json FROM prices WHERE category='imaging' AND key=?").get(exam.name);
    if (prow) {
      const d = JSON.parse(prow.data_json); d.archived = true;
      await db.prepare("UPDATE prices SET data_json=? WHERE category='imaging' AND key=?").run(JSON.stringify(d), exam.name);
      await require('../utils/clear-catalogue').recordPriceTombstones(
        [{ category: 'imaging', key: exam.name, price: d.price }], req.user).catch(() => {});
    }
  }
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

router.post('/retrieve/import', requireRole(...PERFORMER_ROLES.concat('admin')),
  requireCustomImaging('imaging.upload', 'Your custom role does not include acquiring/uploading imaging.'),
  async (req, res) => {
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