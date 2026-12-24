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
  return {
    id: r.id, studyId: r.study_id, patientId: r.patient_id, visitId: r.visit_id,
    studyUid: r.study_uid, seriesUid: r.series_uid, sopUid: r.sop_uid,
    modality: r.modality, studyDescription: r.study_description,
    seriesDescription: r.series_description, instanceNumber: r.instance_number,
    rows: r.rows_count, columns: r.columns_count, bitsAllocated: r.bits_allocated,
    pixelRepresentation: r.pixel_representation,
    windowCenter: r.window_center, windowWidth: r.window_width,
    transferSyntax: r.transfer_syntax, supported: !!r.supported,
    fileSize: r.file_size, uploadedBy: r.uploaded_by, createdAt: r.created_at,
    metadata: parseJson(r.metadata_json, {})
  };
}

async function validateLink(req, link) {
  if (!link.studyId) {
    // Unlinked import: admin/radiologist only, never arbitrary patient ids.
    if (!['admin', 'radiologist'].includes(req.user.role)) {
      throw Object.assign(new Error('A studyId is required for DICOM import.'), { status: 400 });
    }
    return { studyId: null, patientId: null, visitId: null };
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
  return { studyId: study.id, patientId: study.patient_id, visitId: study.visit_id };
}

async function storeInstance(req, buffer, originalName, rawLink) {
  const link = await validateLink(req, rawLink || {});
  const parsed = dicomUtil.parseDicom(buffer);
  if (!parsed.ok) {
    throw Object.assign(new Error(parsed.reason || 'Not a DICOM file'), { status: 400 });
  }
  const id = 'DCM-' + uuid();
  const tmpPath = require('path').join(os.tmpdir(), 'labcore-dicom-' + crypto.randomUUID() + '.dcm');
  await fs.promises.writeFile(tmpPath, buffer);
  let stored;
  try {
    stored = await imagingStorage.put(
      link.studyId || 'dicom-unlinked', id, id + '.dcm',
      'application/dicom', tmpPath);
  } finally {
    await fs.promises.unlink(tmpPath).catch(() => {});
  }
  const m = parsed.meta;
  const at = new Date().toISOString();
  await db.prepare(`
    INSERT INTO dicom_instances
      (id, study_id, patient_id, visit_id, study_uid, series_uid, sop_uid, modality,
       study_description, series_description, instance_number, rows_count, columns_count,
       bits_allocated, pixel_representation, window_center, window_width,
       transfer_syntax, supported, file_path, file_size, metadata_json, uploaded_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, link.studyId || null, link.patientId || (link.studyId ? null : m.patientId) || null,
    link.visitId || null, m.studyInstanceUID || null, m.seriesInstanceUID || null,
    m.sopInstanceUID || null, m.modality || null, m.studyDescription || null,
    m.seriesDescription || null, m.instanceNumber || 1, m.rows || null,
    m.columns || null, m.bitsAllocated || null, m.pixelRepresentation || 0,
    m.windowCenter != null ? m.windowCenter : null,
    m.windowWidth != null ? m.windowWidth : null,
    parsed.transferSyntax, parsed.supported ? 1 : 0,
    stored.storageKey, stored.sizeBytes,
    JSON.stringify(Object.assign({}, m, { unsupportedReason: parsed.reason })),
    req.user.name, at);
  if (link.studyId && m.studyInstanceUID) {
    await db.prepare('UPDATE imaging_studies SET dicom_study_uid = ? WHERE id = ?')
      .run(m.studyInstanceUID, link.studyId);
  }
  await writeAudit(req, 'dicom.instance.imported', {
    entity: 'dicom_instance', entityId: id,
    patientId: link.patientId || null, visitId: link.visitId,
    note: (m.modality || '') + ' ' + (m.studyDescription || '') +
      (parsed.supported ? '' : ' · metadata only: ' + parsed.reason)
  });
  const row = await db.prepare('SELECT * FROM dicom_instances WHERE id = ?').get(id);
  return instanceDto(row);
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
      res.status(201).json(instance);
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
    return res.status(422).json({ error: 'unsupported_transfer_syntax',
      message: parsed.reason, metadata: parsed.meta });
  }
  const pixels = dicomUtil.extractPixels(buffer, parsed);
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
  res.json(rows.map(instanceDto));
});

// ---------- radiologist worklist balancing ----------
router.get('/worklist', async (req, res) => {
  try { res.json(await lab.radiologistQueue()); }
  catch (e) { res.status(500).json({ error: 'worklist_failed', message: e.message }); }
});

router.post('/studies/:id/claim', requireRole('radiologist', 'admin'), async (req, res) => {
  try {
    res.json(await lab.assignStudy(req, req.params.id,
      { id: req.user.id, name: req.user.name }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/studies/:id/assign', requireRole('radiologist', 'admin'), async (req, res) => {
  try {
    const staffId = (req.body || {}).staffId;
    if (!staffId) return res.json(await lab.assignStudy(req, req.params.id, null));
    const staff = await db.prepare(
      "SELECT id, name FROM staff WHERE id = ? AND role = 'radiologist' AND status = 'active'"
    ).get(staffId);
    if (!staff) return res.status(400).json({ error: 'active_radiologist_required' });
    res.json(await lab.assignStudy(req, req.params.id, staff));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
