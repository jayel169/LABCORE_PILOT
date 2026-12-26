// routes/dicom.js — v7 bundle 3 API under /api/dicom
// DICOM import (stored via the existing imaging storage abstraction),
// instance metadata + pixel data for the canvas viewer, prior-study
// comparison, and radiologist worklist assignment/balancing.
'use strict';

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const dicomUtil = require('../utils/dicom');
const lab = require('../utils/labpower');
const imagingStorage = require('../storage/imaging');
const imagingSync = require('../utils/imaging-sync');

const router = express.Router();
const VIEWERS = ['radiographer', 'sonographer', 'radiologist', 'admin', 'doctor'];
const UPLOADERS = ['radiographer', 'sonographer', 'radiologist', 'admin'];
router.use(requireAuth, requireRole(...VIEWERS));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try { cb(null, imagingStorage.tmpDir()); } catch (e) { cb(null, os.tmpdir()); }
    },
    filename: (_req, _file, cb) => cb(null, 'labcore-dicom-' + crypto.randomUUID())
  }),
  limits: { fileSize: Math.min(imagingStorage.maxBytes, 100 * 1024 * 1024), files: 1, fields: 10, fieldSize: 64 * 1024, parts: 12 }
});

function parseJson(t, fb) { try { return t ? JSON.parse(t) : fb; } catch (e) { return fb; } }

function instanceDto(r) {
  const item = imagingSync.dicomGalleryItem(r);
  return {
    id: r.id, studyId: r.study_id, patientId: r.patient_id, visitId: r.visit_id,
    studyUid: r.study_uid, seriesUid: r.series_uid, sopUid: r.sop_uid,
    modality: r.modality, studyDescription: r.study_description,
    seriesDescription: r.series_description, instanceNumber: r.instance_number,
    rows: r.rows_count, columns: r.columns_count, bitsAllocated: r.bits_allocated,
    pixelRepresentation: r.pixel_representation,
    windowCenter: r.window_center, windowWidth: r.window_width,
    transferSyntax: r.transfer_syntax, supported: !!r.supported && !item.metadataOnly,
    // v8.9: compressed/unsupported DICOM is an explicit metadata-only state
    // on every surface, never a broken image.
    metadataOnly: item.metadataOnly, compressed: item.compressed,
    metadataOnlyReason: item.metadataOnlyReason,
    transferSyntaxName: dicomUtil.transferSyntaxName(r.transfer_syntax),
    kind: 'dicom', source: 'dicom_instance',
    filename: item.filename, originalFilename: r.original_filename || null,
    mimeType: 'application/dicom', category: 'image',
    url: item.url, fileUrl: item.fileUrl, pixelUrl: item.pixelUrl,
    thumbnailUrl: item.thumbnailUrl, series: item.series,
    fileSize: r.file_size, sizeBytes: r.file_size,
    uploadedBy: r.uploaded_by, uploadedById: r.uploaded_by_id || null,
    uploadedByName: r.uploaded_by || null,
    uploadedAt: r.created_at, createdAt: r.created_at,
    metadata: parseJson(r.metadata_json, {})
  };
}

async function studySyncFields(studyId) {
  if (!studyId) return {};
  const study = await db.prepare(
    'SELECT s.*, p.full_name AS patient_name FROM imaging_studies s ' +
    'LEFT JOIN patients p ON p.id = s.patient_id WHERE s.id = ?').get(studyId);
  if (!study) return {};
  const sync = (await imagingSync.syncForStudies([study])).get(study.id);
  return {
    studyStatus: study.status,
    lifecycleStatus: sync.lifecycleStatus, lifecycleLabel: sync.lifecycleLabel,
    counts: sync.counts, imageCount: sync.imageCount,
    reportState: sync.reportState,
    assignedToId: study.assigned_to_id || null,
    assignedToName: study.assigned_to_name || null,
    claimedById: study.assigned_to_id || null,
    claimedByName: study.assigned_to_name || null,
    claimedAt: study.claimed_at || null,
    submittedById: study.submitted_by_id || null,
    submittedByName: study.submitted_by_name || null,
    submittedAt: study.submitted_at || null
  };
}

async function validateLink(req, link) {
  if (!link.studyId) {
    // Unlinked import: admin/radiologist only, never arbitrary patient ids.
    if (!['admin', 'radiologist'].includes(req.user.role)) {
      throw Object.assign(new Error('A studyId is required for DICOM import.'), { status: 400 });
    }
    return { studyId: null, patientId: null, visitId: null, study: null };
  }
  const study = await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get(link.studyId);
  if (!study) throw Object.assign(new Error('Study not found.'), { status: 404 });
  const modality = String(study.modality || '').toUpperCase();
  if (req.user.role === 'radiographer' && !['XR', 'CT', 'MRI', 'MG', 'FL'].includes(modality)) {
    throw Object.assign(new Error('Study not in your modality scope.'), { status: 403 });
  }
  if (req.user.role === 'sonographer' && modality !== 'US') {
    throw Object.assign(new Error('Study not in your modality scope.'), { status: 403 });
  }
  if ((req.user.role === 'radiographer' || req.user.role === 'sonographer') &&
      study.performed_by_id && study.performed_by_id !== req.user.id) {
    throw Object.assign(new Error('Study belongs to another performer.'), { status: 403 });
  }
  if (link.patientId && link.patientId !== study.patient_id) {
    throw Object.assign(new Error('Patient does not match the study.'), { status: 400 });
  }
  if (link.visitId && link.visitId !== study.visit_id) {
    throw Object.assign(new Error('Visit does not match the study.'), { status: 400 });
  }
  return { studyId: study.id, patientId: study.patient_id, visitId: study.visit_id, study };
}

async function storeInstance(req, buffer, originalName, rawLink) {
  const link = await validateLink(req, rawLink || {});
  // One storage path for every upload surface (DICOM page, radiographer,
  // radiologist): auto-acquire, metadata-only flag, uploader, audit.
  const { row, transition, duplicate } = await imagingSync.storeDicomInstance(
    req, buffer, originalName,
    { study: link.study, patientId: link.patientId, visitId: link.visitId });
  const dto = instanceDto(row);
  dto.duplicate = !!duplicate;
  if (transition) {
    dto.studyStatus = transition.to;
    dto.safetyBlocked = !!transition.safetyBlocked;
  }
  Object.assign(dto, await studySyncFields(row.study_id));
  if (transition && transition.safetyBlocked) dto.safetyBlocked = true;
  return dto;
}

async function readInstanceBuffer(row) {
  const result = await imagingStorage.getStream(row.file_path, null);
  const chunks = [];
  for await (const chunk of result.stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// ---------- instances ----------
async function loadInstanceForUser(req, id) {
  const row = await db.prepare('SELECT * FROM dicom_instances WHERE id = ?').get(id);
  if (!row) return null;
  if (['radiographer', 'sonographer'].includes(req.user.role) && row.study_id) {
    const study = await db.prepare('SELECT modality, performed_by_id FROM imaging_studies WHERE id = ?').get(row.study_id);
    if (!study) return null;
    const modality = String(study.modality || '').toUpperCase();
    if (req.user.role === 'radiographer' && !['XR', 'CT', 'MRI', 'MG', 'FL'].includes(modality)) return null;
    if (req.user.role === 'sonographer' && modality !== 'US') return null;
    if (study.performed_by_id && study.performed_by_id !== req.user.id) return null;
  }
  if (['radiographer', 'sonographer'].includes(req.user.role) && !row.study_id) return null;
  return row;
}

router.get('/instances', async (req, res) => {
  const where = [];
  const args = [];
  if (req.query.studyId) { where.push('study_id = ?'); args.push(req.query.studyId); }
  if (req.query.patientId) { where.push('patient_id = ?'); args.push(req.query.patientId); }
  if (req.query.studyUid) { where.push('study_uid = ?'); args.push(req.query.studyUid); }
  if (['radiographer', 'sonographer'].includes(req.user.role) && !req.query.studyId) {
    return res.status(400).json({ error: 'studyId_required', message: 'Filter DICOM instances by study.' });
  }
  const rows = await db.prepare(
    'SELECT * FROM dicom_instances' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY created_at ASC, series_uid ASC, instance_number ASC LIMIT 1000'
  ).all(...args);
  const visible = [];
  for (const r of rows) if (await loadInstanceForUser(req, r.id)) visible.push(r);
  res.json(visible.map(instanceDto));
});

router.post('/upload', requireRole(...UPLOADERS), (req, res) => {
  upload.single('file')(req, res, async err => {
    if (err) return res.status(400).json({ error: 'upload_failed', message: err.message });
    try {
      if (!req.file) return res.status(400).json({ error: 'file_required' });
      const buffer = await fs.promises.readFile(req.file.path);
      await fs.promises.unlink(req.file.path).catch(() => {});
      const instance = await storeInstance(req, buffer, req.file.originalname, {
        studyId: (req.body && req.body.studyId) || null,
        patientId: (req.body && req.body.patientId) || null,
        visitId: (req.body && req.body.visitId) || null
      });
      res.status(instance.duplicate ? 200 : 201).json(instance);
    } catch (e) {
      res.status(e.status || 500).json({ error: 'dicom_import_failed', message: e.message });
    }
  });
});

// Synthetic demo instance (fictional patient/pattern) for training + tests.
router.post('/demo', requireRole('admin'), async (req, res) => {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_DATA !== 'true') {
    return res.status(403).json({ error: 'demo_disabled_in_production' });
  }
  try {
    const b = req.body || {};
    const buffer = dicomUtil.buildSyntheticDicom({
      patientId: b.patientId || 'DEMO-PATIENT',
      patientName: b.patientName || 'Demo^Patient',
      modality: b.modality || 'CT',
      studyDescription: b.studyDescription || 'Synthetic demo study',
      seriesDescription: b.seriesDescription || 'Synthetic demo series',
      instanceNumber: b.instanceNumber || 1,
      studyInstanceUID: b.studyInstanceUID,
      seriesInstanceUID: b.seriesInstanceUID,
      rows: b.rows, columns: b.columns, bitsAllocated: b.bitsAllocated
    });
    const instance = await storeInstance(req, buffer, 'synthetic-demo.dcm', {
      studyId: b.studyId || null, patientId: b.patientId || 'DEMO-PATIENT',
      visitId: b.visitId || null
    });
    res.status(201).json(instance);
  } catch (e) {
    res.status(e.status || 500).json({ error: 'dicom_demo_failed' });
  }
});

router.get('/instances/:id', async (req, res) => {
  const row = await loadInstanceForUser(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'instance_not_found' });
  res.json(instanceDto(row));
});

// Pixel data for the canvas viewer: base64 little-endian samples.
router.get('/instances/:id/pixels', async (req, res) => {
  const row = await loadInstanceForUser(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'instance_not_found' });
  const buffer = await readInstanceBuffer(row);
  const parsed = dicomUtil.parseDicom(buffer);
  if (!parsed.supported) {
    const info = imagingSync.metadataOnlyInfo(row);
    return res.status(422).json({ error: 'unsupported_transfer_syntax',
      metadataOnly: true, compressed: info.compressed,
      metadataOnlyReason: info.metadataOnlyReason,
      message: info.metadataOnlyReason || parsed.reason, metadata: parsed.meta });
  }
  let pixels;
  try {
    pixels = await dicomUtil.decodePixels(buffer, parsed);
  } catch (e) {
    return res.status(422).json({ error: 'dicom_decode_failed', metadataOnly: true,
      compressed: parsed.codec !== 'native', transferSyntax: parsed.transferSyntax,
      transferSyntaxName: parsed.transferSyntaxName,
      message: 'Could not decode ' + parsed.transferSyntaxName + ' pixels: ' + e.message,
      metadata: parsed.meta });
  }
  // Backfill rows stored by older versions that could not read compressed
  // datasets (dims/supported were null/0) so every surface heals itself.
  if (!row.rows_count || !row.supported) {
    try {
      await db.prepare(`UPDATE dicom_instances SET rows_count = ?, columns_count = ?,
        bits_allocated = ?, pixel_representation = ?, window_center = ?,
        window_width = ?, supported = 1, metadata_only = 0,
        metadata_only_reason = NULL WHERE id = ?`)
        .run(parsed.meta.rows, parsed.meta.columns, parsed.meta.bitsAllocated,
          parsed.meta.pixelRepresentation || 0, parsed.meta.windowCenter,
          parsed.meta.windowWidth, row.id);
    } catch (e) { /* heal is best-effort */ }
  }
  const bytesPer = parsed.meta.bitsAllocated === 8 ? 1 : 2;
  const raw = Buffer.alloc(pixels.length * bytesPer);
  pixels.forEach((v, i) => {
    if (bytesPer === 1) raw[i] = v & 0xff;
    else raw.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2);
  });
  let min = Infinity; let max = -Infinity;
  pixels.forEach(v => { if (v < min) min = v; if (v > max) max = v; });
  res.json({
    id: row.id, rows: parsed.meta.rows, columns: parsed.meta.columns,
    bitsAllocated: parsed.meta.bitsAllocated,
    pixelRepresentation: parsed.meta.pixelRepresentation || 0,
    photometricInterpretation: parsed.meta.photometricInterpretation || 'MONOCHROME2',
    windowCenter: parsed.meta.windowCenter, windowWidth: parsed.meta.windowWidth,
    rescaleSlope: parsed.meta.rescaleSlope != null ? parsed.meta.rescaleSlope : 1,
    rescaleIntercept: parsed.meta.rescaleIntercept != null ? parsed.meta.rescaleIntercept : 0,
    pixelSpacing: parsed.meta.pixelSpacing || null,
    min, max, encoding: bytesPer === 1 ? 'uint8' : 'int16le',
    pixelsBase64: raw.toString('base64')
  });
});

router.get('/instances/:id/file', async (req, res) => {
  const row = await loadInstanceForUser(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'instance_not_found' });
  const result = await imagingStorage.getStream(row.file_path, null);
  res.set('Content-Type', 'application/dicom');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Disposition', 'attachment; filename="' + row.id + '.dcm"');
  res.set('Content-Length', String(result.total));
  await writeAudit(req, 'dicom.instance.downloaded', { entity: 'dicom_instance', entityId: row.id, patientId: row.patient_id, visitId: row.visit_id, note: 'DICOM file downloaded' });
  result.stream.pipe(res);
});

// Prior studies for side-by-side comparison: same patient, other study UIDs.
router.get('/instances/:id/priors', async (req, res) => {
  const row = await loadInstanceForUser(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'instance_not_found' });
  if (!row.patient_id) return res.json([]);
  const rows = await db.prepare(`
    SELECT * FROM dicom_instances
    WHERE patient_id = ? AND COALESCE(study_uid, '') != COALESCE(?, '')
    ORDER BY created_at DESC, instance_number ASC LIMIT 200
  `).all(row.patient_id, row.study_uid);
  const visible = [];
  for (const r of rows) if (await loadInstanceForUser(req, r.id)) visible.push(r);
  res.json(visible.map(instanceDto));
});

// ---------- measurements / annotations (per instance, v8.9) ----------
const MEASUREMENT_KINDS = ['length', 'distance', 'angle', 'area', 'ellipse',
  'rectangle', 'arrow', 'text', 'point'];
function measurementDto(r) {
  const geometry = parseJson(r.geometry_json, {});
  return {
    id: r.id, instanceId: r.instance_id, studyId: r.study_id,
    kind: r.kind, type: r.kind, label: r.label, value: r.value, unit: r.unit,
    points: geometry.points || [], geometry, text: geometry.text || null,
    authorId: r.author_id, authorName: r.author_name, authorRole: r.author_role,
    createdByName: r.author_name, createdAt: r.created_at, updatedAt: r.updated_at
  };
}
function cleanMeasurement(body) {
  const b = body || {};
  let kind = String(b.kind || b.type || 'length').toLowerCase();
  if (kind === 'distance') kind = 'length';
  if (!MEASUREMENT_KINDS.includes(kind)) {
    throw Object.assign(new Error('Unknown measurement kind.'), { status: 400 });
  }
  const geometry = (b.geometry && typeof b.geometry === 'object') ? b.geometry : {};
  let points = b.points || geometry.points || [];
  if (!points.length && (b.start || b.end)) points = [b.start, b.end].filter(Boolean);
  points = (Array.isArray(points) ? points : []).slice(0, 64).map(pt => ({
    x: Number(pt && (pt.x != null ? pt.x : pt.col)),
    y: Number(pt && (pt.y != null ? pt.y : pt.row))
  }));
  if (!points.length || points.some(pt => !Number.isFinite(pt.x) || !Number.isFinite(pt.y))) {
    throw Object.assign(new Error('Measurement points (image coordinates) are required.'),
      { status: 400 });
  }
  const minPoints = { length: 2, angle: 3, area: 3, ellipse: 2, rectangle: 2,
    arrow: 2, text: 1, point: 1 }[kind] || 1;
  if (points.length < minPoints) {
    throw Object.assign(new Error(kind + ' needs at least ' + minPoints + ' point(s).'),
      { status: 400 });
  }
  const value = b.value != null ? Number(b.value)
    : (b.distanceMm != null ? Number(b.distanceMm)
    : (b.lengthMm != null ? Number(b.lengthMm) : null));
  return {
    kind,
    label: String(b.label || b.name || (kind === 'length' ? 'Distance' : kind)).slice(0, 200),
    value: value != null && Number.isFinite(value) ? value : null,
    unit: String(b.unit || (kind === 'angle' ? '°' : 'mm')).slice(0, 20),
    geometry: Object.assign({}, geometry, { points },
      b.text ? { text: String(b.text).slice(0, 500) } : {})
  };
}
const MEASUREMENT_WRITERS = ['radiographer', 'sonographer', 'radiologist', 'admin'];

router.get('/instances/:id/measurements', async (req, res) => {
  const row = await loadInstanceForUser(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'instance_not_found' });
  const rows = await db.prepare(
    'SELECT * FROM dicom_measurements WHERE instance_id = ? ORDER BY created_at ASC'
  ).all(row.id);
  res.json(rows.map(measurementDto));
});

router.post('/instances/:id/measurements', requireRole(...MEASUREMENT_WRITERS),
  async (req, res) => {
    const row = await loadInstanceForUser(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'instance_not_found' });
    let m;
    try { m = cleanMeasurement(req.body); }
    catch (e) { return res.status(e.status || 400).json({ error: 'invalid_measurement', message: e.message }); }
    const id = 'MEA-' + crypto.randomUUID();
    const at = new Date().toISOString();
    await db.prepare(`INSERT INTO dicom_measurements
      (id, instance_id, study_id, kind, label, value, unit, geometry_json,
       author_id, author_name, author_role, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, row.id, row.study_id || null, m.kind, m.label, m.value, m.unit,
        JSON.stringify(m.geometry), req.user.id, req.user.name, req.user.role, at, at);
    await writeAudit(req, 'dicom.measurement.created', {
      entity: 'dicom_instance', entityId: row.id,
      patientId: row.patient_id, visitId: row.visit_id,
      after: { measurementId: id, kind: m.kind, value: m.value, unit: m.unit },
      note: m.label + (m.value != null ? ' ' + m.value + ' ' + m.unit : '')
    });
    const saved = await db.prepare('SELECT * FROM dicom_measurements WHERE id = ?').get(id);
    res.status(201).json(measurementDto(saved));
  });

router.put('/instances/:id/measurements/:measurementId',
  requireRole(...MEASUREMENT_WRITERS), async (req, res) => {
    const row = await loadInstanceForUser(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'instance_not_found' });
    const existing = await db.prepare(
      'SELECT * FROM dicom_measurements WHERE id = ? AND instance_id = ?'
    ).get(req.params.measurementId, row.id);
    if (!existing) return res.status(404).json({ error: 'measurement_not_found' });
    if (req.user.role !== 'admin' && existing.author_id !== req.user.id) {
      return res.status(403).json({ error: 'forbidden',
        message: 'Only the author (or an admin) can change this measurement.' });
    }
    let m;
    try { m = cleanMeasurement(req.body); }
    catch (e) { return res.status(e.status || 400).json({ error: 'invalid_measurement', message: e.message }); }
    await db.prepare(`UPDATE dicom_measurements SET kind = ?, label = ?, value = ?,
      unit = ?, geometry_json = ?, updated_at = ? WHERE id = ?`)
      .run(m.kind, m.label, m.value, m.unit, JSON.stringify(m.geometry),
        new Date().toISOString(), existing.id);
    await writeAudit(req, 'dicom.measurement.updated', {
      entity: 'dicom_instance', entityId: row.id,
      patientId: row.patient_id, visitId: row.visit_id,
      before: { measurementId: existing.id, value: existing.value },
      after: { measurementId: existing.id, kind: m.kind, value: m.value, unit: m.unit }
    });
    const saved = await db.prepare('SELECT * FROM dicom_measurements WHERE id = ?').get(existing.id);
    res.json(measurementDto(saved));
  });

router.delete('/instances/:id/measurements/:measurementId',
  requireRole(...MEASUREMENT_WRITERS), async (req, res) => {
    const row = await loadInstanceForUser(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'instance_not_found' });
    const existing = await db.prepare(
      'SELECT * FROM dicom_measurements WHERE id = ? AND instance_id = ?'
    ).get(req.params.measurementId, row.id);
    if (!existing) return res.status(404).json({ error: 'measurement_not_found' });
    if (req.user.role !== 'admin' && existing.author_id !== req.user.id) {
      return res.status(403).json({ error: 'forbidden',
        message: 'Only the author (or an admin) can delete this measurement.' });
    }
    await db.prepare('DELETE FROM dicom_measurements WHERE id = ?').run(existing.id);
    await writeAudit(req, 'dicom.measurement.deleted', {
      entity: 'dicom_instance', entityId: row.id,
      patientId: row.patient_id, visitId: row.visit_id,
      before: { measurementId: existing.id, kind: existing.kind, value: existing.value }
    });
    res.json({ ok: true });
  });

// ---------- radiologist worklist balancing ----------
router.get('/worklist', async (req, res) => {
  try {
    const data = await lab.radiologistQueue();
    if (data.queue.length) {
      const ids = data.queue.map(q => q.id);
      const rows = await db.prepare(
        'SELECT * FROM imaging_studies WHERE id IN (' + ids.map(() => '?').join(',') + ')'
      ).all(...ids);
      const sync = await imagingSync.syncForStudies(rows);
      const byId = new Map(rows.map(r => [r.id, r]));
      for (const q of data.queue) {
        const row = byId.get(q.id); const entry = sync.get(q.id);
        if (!row || !entry) continue;
        q.lifecycleStatus = entry.lifecycleStatus;
        q.lifecycleLabel = entry.lifecycleLabel;
        q.counts = entry.counts; q.imageCount = entry.imageCount;
        q.reportState = entry.reportState;
        q.claimedById = row.assigned_to_id || null;
        q.claimedByName = row.assigned_to_name || null;
        q.claimedAt = row.claimed_at || null;
        q.submittedByName = row.submitted_by_name || null;
        q.submittedAt = row.submitted_at || null;
      }
    }
    res.json(data);
  } catch (e) { res.status(500).json({ error: 'worklist_failed', message: e.message }); }
});

// Claim = a radiologist takes the study (claimed_at stamped, lifecycle
// submitted -> reporting). Claiming another radiologist's study conflicts;
// an admin may reassign. Assigning notifies the assignee.
async function claimOrAssign(req, studyId, assignee, isClaim) {
  const study = await db.prepare(
    'SELECT s.*, p.full_name AS patient_name FROM imaging_studies s ' +
    'LEFT JOIN patients p ON p.id = s.patient_id WHERE s.id = ?').get(studyId);
  if (!study) throw Object.assign(new Error('study_not_found'), { status: 404 });
  if (['Cancelled', 'Verified', 'Released'].includes(study.status)) {
    throw Object.assign(new Error('study_locked'), { status: 409 });
  }
  if (isClaim && study.assigned_to_id && study.assigned_to_id !== req.user.id &&
      req.user.role !== 'admin') {
    throw Object.assign(new Error(
      'Already claimed by ' + (study.assigned_to_name || 'another radiologist') + '.'),
      { status: 409 });
  }
  const at = new Date().toISOString();
  await db.prepare(`UPDATE imaging_studies SET assigned_to_id = ?, assigned_to_name = ?,
    claimed_at = ?, updated_at = ? WHERE id = ?`)
    .run(assignee ? assignee.id : null, assignee ? assignee.name : null,
      assignee ? at : null, at, studyId);
  await writeAudit(req, isClaim ? 'imaging.study.claimed' : 'imaging.study.assigned', {
    entity: 'imaging_study', entityId: studyId,
    patientId: study.patient_id, visitId: study.visit_id,
    before: { assignedToId: study.assigned_to_id || null },
    after: { assignedToId: assignee ? assignee.id : null, claimedAt: assignee ? at : null },
    note: assignee ? (isClaim ? 'Claimed by ' : 'Assigned to ') + assignee.name
      : 'Assignment cleared'
  });
  if (assignee && assignee.id !== req.user.id) {
    await imagingSync.notifyRoles(req, ['radiologist'], {
      kind: 'imaging', type: 'info', icon: '🩻',
      title: 'Imaging study assigned to you',
      body: imagingSync.studyLabel(study),
      link: '/radiologist-console.html?study=' + encodeURIComponent(studyId),
      onlyStaffIds: [assignee.id],
      meta: { studyId, event: 'imaging.assigned', assigneeId: assignee.id }
    });
  }
  return Object.assign({
    studyId, assignedToId: assignee ? assignee.id : null,
    assignedToName: assignee ? assignee.name : null,
    claimedById: assignee ? assignee.id : null,
    claimedByName: assignee ? assignee.name : null,
    claimedAt: assignee ? at : null
  }, await studySyncFields(studyId));
}

router.post('/studies/:id/claim', requireRole('radiologist', 'admin'), async (req, res) => {
  try {
    res.json(await claimOrAssign(req, req.params.id,
      { id: req.user.id, name: req.user.name }, true));
  } catch (e) { res.status(e.status || 500).json({ error: e.message, message: e.message }); }
});

router.post('/studies/:id/assign', requireRole('radiologist', 'admin'), async (req, res) => {
  try {
    const staffId = (req.body || {}).staffId;
    if (!staffId) return res.json(await claimOrAssign(req, req.params.id, null, false));
    const staff = await db.prepare(
      "SELECT id, name FROM staff WHERE id = ? AND role = 'radiologist' AND status = 'active'"
    ).get(staffId);
    if (!staff) return res.status(400).json({ error: 'active_radiologist_required' });
    res.json(await claimOrAssign(req, req.params.id, staff, false));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
