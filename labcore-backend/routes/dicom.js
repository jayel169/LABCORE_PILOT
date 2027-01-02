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
const customRoles = require('../utils/custom-roles');
const { sniffBuffer } = require('../utils/security');
const { allocateAccession } = require('../utils/accession');
const reservedIds = require('../utils/reserved-ids');
const { getVisitPayment } = require('../utils/payment');

const router = express.Router();
// v8.9.8 (Jacob): sonographers do NOT use the DICOM viewer — every
// /api/dicom route (context, instances, pixels, file, priors,
// measurements, worklist, upload) 403s the sonographer role. Their own
// ultrasound study upload/report via /api/imaging is untouched.
// Radiographer / radiologist / admin are unchanged.
const VIEWERS = ['radiographer', 'radiologist', 'admin', 'doctor'];
// v8.9.5 (Jacob): radiologist DICOM is view-only — upload is
// radiographer/admin. Server 403s radiologist (and sonographer) upload.
const UPLOADERS = ['radiographer', 'admin'];
router.use(requireAuth, (req, res, next) => {
  if (req.user.role === 'sonographer') {
    return res.status(403).json({
      error: 'sonographer_no_dicom',
      message: 'Sonographers do not use the DICOM viewer. Use your ' +
        'Sonographer page for ultrasound studies, uploads and reports.'
    });
  }
  return next();
}, requireRole(...VIEWERS));
// Custom roles: DICOM requires the ticked imaging.view permission
// itself — imaging.upload / imaging.report map to base roles that
// include sonographer, so they no longer open the viewer on their own
// (upload additionally needs imaging.upload, claim imaging.report).
function requireCustomImaging(permissions, message) {
  return (req, res, next) => {
    if (!customRoles.isCustomRole(req.user.role) || req.user.hasAdminPower) return next();
    if (customRoles.hasAnyPermission(req.user, permissions)) return next();
    return res.status(403).json({ error: 'forbidden', message });
  };
}
router.use(requireCustomImaging(
  ['imaging.view'],
  'Your custom role does not include viewing imaging/DICOM (imaging.view).'));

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
    ...imagingSync.assignmentFields(study),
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
  await assertStudyUploadAllowed(study);
  return { studyId: study.id, patientId: study.patient_id, visitId: study.visit_id, study };
}

// v8.9.52 DICOM lock/payment rules, mirroring the imaging files route:
//  - no uploads onto a signed/released/cancelled (locked) study;
//  - uploading onto a Requested/In Progress study STARTS work, so the
//    same payment gate as creating an imaging study applies (paid,
//    override, or a Settings exception). Work already started
//    (Acquired onwards) is never blocked half-way.
async function assertStudyUploadAllowed(study) {
  if (!study) return;
  if (['Verified', 'Released', 'Cancelled'].includes(study.status)) {
    throw Object.assign(new Error(
      'This study is ' + String(study.status).toLowerCase() +
      ', so images can no longer be added to it.'),
      { status: 409, code: 'study_locked' });
  }
  const signed = await db.prepare(
    'SELECT id FROM imaging_reports WHERE study_id = ? AND is_current = 1 AND signed_at IS NOT NULL'
  ).get(study.id).catch(() => null);
  if (signed) {
    throw Object.assign(new Error(
      'The report for this study is already signed, so images can no longer be added to it.'),
      { status: 409, code: 'study_locked' });
  }
  if (['Requested', 'In Progress'].includes(study.status)) {
    const pay = await getVisitPayment(study.visit_id, study.patient_id, 'imaging');
    if (!pay.ok) {
      const unpriced = pay.needsPricing && pay.needsPricing.length
        ? ' These tests have no price yet: ' + pay.needsPricing.join(', ') +
          '. Set their prices in Price Management first.' : '';
      throw Object.assign(new Error(
        'Reception has not collected the money for this visit (balance ' +
        Number(pay.balance || 0).toFixed(2) + '). Work cannot start until the bill is paid, ' +
        'or an administrator records an override.' + unpriced),
        { status: 402, code: pay.reason === 'needs_pricing' ? 'needs_pricing' : 'payment_required' });
    }
  }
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


// ---------- v8.9.4 simple patient-first DICOM flow ----------
// Jacob: click a patient -> DICOM viewer -> upload the image/file there.
// No typing Patient ID / Study ID: the patient comes from the URL, the
// study is picked by plain name or created automatically.
const MODALITY_LABELS = { XR:'X-ray', CT:'CT scan', MRI:'MRI', US:'Ultrasound', MG:'Mammogram', FL:'Fluoroscopy' };
function plainStudy(s) {
  const when = s.created_at ? new Date(s.created_at) : null;
  const date = when && !isNaN(when) ? when.toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'}) : '';
  return { id:s.id, modality:s.modality, modalityLabel:MODALITY_LABELS[String(s.modality||'').toUpperCase()]||s.modality,
    studyDescription:s.study_description, status:s.status, accessionNumber:s.accession_number||null,
    visitId:s.visit_id, createdAt:s.created_at,
    label:(s.study_description||'Imaging study')+' — '+(MODALITY_LABELS[String(s.modality||'').toUpperCase()]||s.modality||'')+(date?' · '+date:'')+' · '+s.status };
}
function roleSeesModality(role, modality) {
  const m=String(modality||'').toUpperCase();
  if (role==='radiographer') return ['XR','CT','MRI','MG','FL'].includes(m);
  if (role==='sonographer') return m==='US';
  return true;
}
async function patientStudies(req, patientId) {
  const rows = await db.prepare(
    "SELECT * FROM imaging_studies WHERE patient_id=? AND status!='Cancelled' ORDER BY created_at DESC LIMIT 100").all(patientId);
  return rows.filter(s=>roleSeesModality(req.user.role,s.modality) &&
    !(['radiographer','sonographer'].includes(req.user.role) && s.performed_by_id && s.performed_by_id!==req.user.id));
}
router.get('/patient/:patientId/context', async (req,res)=>{
  const patient = await db.prepare('SELECT id, full_name, dob, sex FROM patients WHERE id=?').get(req.params.patientId);
  if (!patient) return res.status(404).json({error:'patient_not_found',message:'Patient not found.'});
  const studies = await patientStudies(req, patient.id);
  const gallery=[];
  for (const st of studies.slice(0,20)) {
    const sync=(await imagingSync.syncForStudies([st])).get(st.id);
    (sync.gallery||[]).forEach(g=>gallery.push(Object.assign({},g,{studyId:st.id,studyLabel:plainStudy(st).label})));
  }
  res.json({ patient:{id:patient.id,name:patient.full_name,dob:patient.dob,sex:patient.sex},
    studies:studies.map(plainStudy), gallery,
    canUpload: UPLOADERS.includes(req.user.role) &&
      (!customRoles.isCustomRole(req.user.role) || req.user.hasAdminPower ||
       customRoles.hasPermission(req.user, 'imaging.upload')) });
});
async function createStudyForPatient(req, patient, opts) {
  const enc = await db.prepare(
    'SELECT visit_id FROM encounters WHERE patient_id=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1').get(patient.id);
  if (!enc) throw Object.assign(new Error('This patient has no visit/encounter yet. Register a visit first, then upload images.'),{status:400});
  let modality=String(opts.modality||'XR').toUpperCase();
  if (!MODALITY_LABELS[modality]) modality='XR';
  if (!roleSeesModality(req.user.role,modality)) modality = req.user.role==='sonographer' ? 'US' : 'XR';
  const description=String(opts.studyDescription||'').trim().slice(0,200) ||
    (MODALITY_LABELS[modality]+' image upload');
  // v8.9.6: study ID + accession permanently reserved (the truncated
  // UUID is re-rolled on the astronomically unlikely registry clash).
  let id=null;
  for (;;) {
    id='IMG-'+crypto.randomUUID().slice(0,8).toUpperCase();
    const r=await reservedIds.reserveId('imaging_study', id, {
      ownerRef: enc.visit_id, source: 'dicom-upload' });
    if (!r.already) break;
  }
  const now=new Date().toISOString();
  let accession=null;
  try { accession=await allocateAccession({ ownerRef: id }); } catch(e) {}
  await db.prepare(`INSERT INTO imaging_studies
    (id,accession_number,patient_id,visit_id,modality,study_description,priority,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?, 'Routine','Requested',?,?)`)
    .run(id,accession,patient.id,enc.visit_id,modality,description,now,now);
  await writeAudit(req,'imaging.study.created',{entity:'imaging_study',entityId:id,
    patientId:patient.id,visitId:enc.visit_id,note:modality+' · '+description+' · created from DICOM patient upload'});
  return db.prepare('SELECT * FROM imaging_studies WHERE id=?').get(id);
}
router.post('/patient/:patientId/upload', requireRole(...UPLOADERS),
  requireCustomImaging(['imaging.upload'], 'Your custom role is view-only for imaging — DICOM upload is not included.'),
  (req,res)=>{
  upload.single('file')(req,res,async err=>{
    if (err) return res.status(400).json({error:'upload_failed',message:err.message});
    try {
      if (!req.file) return res.status(400).json({error:'file_required',message:'Choose a DICOM, JPEG or PNG file first.'});
      const patient=await db.prepare('SELECT id, full_name FROM patients WHERE id=?').get(req.params.patientId);
      if (!patient) throw Object.assign(new Error('Patient not found.'),{status:404});
      const buffer=await fs.promises.readFile(req.file.path);
      const sniffed=sniffBuffer(buffer);
      const body=req.body||{};
      // Resolve study: explicit pick (plain-name dropdown) -> newest open
      // study -> create one automatically. Never typed IDs.
      let study=null; let createdStudy=false;
      if (body.studyId && body.studyId!=='__new') {
        study=await db.prepare('SELECT * FROM imaging_studies WHERE id=?').get(body.studyId);
        if (!study || study.patient_id!==patient.id)
          throw Object.assign(new Error('That study does not belong to this patient.'),{status:400});
        if (!roleSeesModality(req.user.role,study.modality))
          throw Object.assign(new Error('Study not in your modality scope.'),{status:403});
        if (['radiographer','sonographer'].includes(req.user.role) &&
            study.performed_by_id && study.performed_by_id!==req.user.id)
          throw Object.assign(new Error('Study belongs to another performer.'),{status:403});
      } else if (body.studyId==='__new') {
        // v8.9.52: auto-creating a study here must not bypass the
        // payment gate that POST /imaging/studies applies.
        const enc=await db.prepare(
          'SELECT visit_id FROM encounters WHERE patient_id=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1').get(patient.id);
        if (!enc) throw Object.assign(new Error('This patient has no visit/encounter yet. Register a visit first, then upload images.'),{status:400});
        await assertStudyUploadAllowed({ id: null, status: 'Requested',
          visit_id: enc.visit_id, patient_id: patient.id });
        study=await createStudyForPatient(req,patient,body); createdStudy=true;
      } else {
        const open=(await patientStudies(req,patient.id))
          .find(s=>!['Verified','Released','Cancelled'].includes(s.status));
        if (open) study=open;
        else {
          const enc=await db.prepare(
            'SELECT visit_id FROM encounters WHERE patient_id=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1').get(patient.id);
          if (!enc) throw Object.assign(new Error('This patient has no visit/encounter yet. Register a visit first, then upload images.'),{status:400});
          await assertStudyUploadAllowed({ id: null, status: 'Requested',
            visit_id: enc.visit_id, patient_id: patient.id });
          study=await createStudyForPatient(req,patient,body); createdStudy=true;
        }
      }
      if (!createdStudy) await assertStudyUploadAllowed(study);
      let result;
      if (sniffed && sniffed.mime==='application/dicom') {
        result=await storeInstance(req,buffer,req.file.originalname,{studyId:study.id,patientId:patient.id});
        result.kind='dicom';
      } else if (sniffed && ['image/jpeg','image/png'].includes(sniffed.mime)) {
        const fileId='FILE-'+crypto.randomUUID().slice(0,8).toUpperCase();
        const stored=await imagingStorage.put(study.id,fileId,req.file.originalname,sniffed.mime,req.file.path);
        const now=new Date().toISOString();
        await db.prepare(`INSERT INTO imaging_files
          (id,study_id,filename,storage_key,mime_type,size_bytes,sha256,caption,category,uploaded_by_id,uploaded_by_name,uploaded_at)
          VALUES (?,?,?,?,?,?,?,NULL,'image',?,?,?)`)
          .run(fileId,study.id,String(req.file.originalname||'').slice(0,255),stored.storageKey,
            sniffed.mime,stored.sizeBytes,stored.sha256,req.user.id,req.user.name,now);
        await writeAudit(req,'imaging.file.uploaded',{entity:'imaging_file',entityId:fileId,
          patientId:patient.id,visitId:study.visit_id,note:req.file.originalname+' · DICOM patient upload'});
        const transition=await imagingSync.markAcquiredOnUpload(req,study);
        result={id:fileId,kind:'image',filename:req.file.originalname,mimeType:sniffed.mime,
          safetyBlocked:!!(transition&&transition.safetyBlocked)};
        Object.assign(result, await studySyncFields(study.id));
      } else {
        throw Object.assign(new Error('Please upload a DICOM (.dcm), JPEG or PNG file.'),{status:415});
      }
      await fs.promises.unlink(req.file.path).catch(()=>{});
      const fresh=await db.prepare('SELECT * FROM imaging_studies WHERE id=?').get(study.id);
      res.status(201).json(Object.assign({},result,{
        patient:{id:patient.id,name:patient.full_name},
        study:plainStudy(fresh), createdStudy }));
    } catch(e) {
      if (req.file) await fs.promises.unlink(req.file.path).catch(()=>{});
      res.status(e.status||500).json({error:e.code||'patient_upload_failed',message:e.message});
    }
  });
});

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
  if (['radiographer', 'sonographer'].includes(req.user.role) && !req.query.studyId && !req.query.patientId) {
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

router.post('/upload', requireRole(...UPLOADERS),
  requireCustomImaging(['imaging.upload'], 'Your custom role is view-only for imaging — DICOM upload is not included.'),
  (req, res) => {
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
      res.status(e.status || 500).json({ error: e.code || 'dicom_import_failed', message: e.message });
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
const MEASUREMENT_WRITERS = ['radiographer', 'radiologist', 'admin']; // v8.9.8: no sonographer
// v8.9.52: view-only custom roles (imaging.view alone) write nothing,
// and a radiologist may not annotate a study assigned to / claimed by
// another radiologist (same lock as report writing).
async function measurementAssignmentBlock(req, row) {
  if (!row.study_id || req.user.role === 'admin' || req.user.hasAdminPower) return null;
  const isReporter = req.user.role === 'radiologist' ||
    (customRoles.isCustomRole(req.user.role) &&
     customRoles.hasPermission(req.user, 'imaging.report'));
  if (!isReporter) return null;
  const study = await db.prepare('SELECT * FROM imaging_studies WHERE id = ?').get(row.study_id);
  if (!study) return null;
  const claimedBy = imagingSync.claimedByIdOf(study);
  if (claimedBy && claimedBy !== req.user.id) {
    return { error: 'already_claimed',
      message: 'This study has already been claimed by ' +
        (imagingSync.claimedByNameOf(study) || 'another radiologist') + '.' };
  }
  if (!claimedBy && study.assigned_to_id && study.assigned_to_id !== req.user.id) {
    return { error: 'assigned_to_other',
      message: 'This study is assigned to ' +
        (study.assigned_to_name || 'another radiologist') + '.' };
  }
  return null;
}

router.get('/instances/:id/measurements', async (req, res) => {
  const row = await loadInstanceForUser(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'instance_not_found' });
  const rows = await db.prepare(
    'SELECT * FROM dicom_measurements WHERE instance_id = ? ORDER BY created_at ASC'
  ).all(row.id);
  res.json(rows.map(measurementDto));
});

router.post('/instances/:id/measurements', requireRole(...MEASUREMENT_WRITERS),
  requireCustomImaging(['imaging.report', 'imaging.upload'],
    'Your custom role is view-only for imaging — measurements are not included.'),
  async (req, res) => {
    const row = await loadInstanceForUser(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'instance_not_found' });
    const block = await measurementAssignmentBlock(req, row);
    if (block) return res.status(409).json(block);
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
  requireRole(...MEASUREMENT_WRITERS),
  requireCustomImaging(['imaging.report', 'imaging.upload'],
    'Your custom role is view-only for imaging — measurements are not included.'),
  async (req, res) => {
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
    const block = await measurementAssignmentBlock(req, row);
    if (block) return res.status(409).json(block);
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
  requireRole(...MEASUREMENT_WRITERS),
  requireCustomImaging(['imaging.report', 'imaging.upload'],
    'Your custom role is view-only for imaging — measurements are not included.'),
  async (req, res) => {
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
    const block = await measurementAssignmentBlock(req, row);
    if (block) return res.status(409).json(block);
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
        Object.assign(q, imagingSync.assignmentFields(row));
        q.submittedByName = row.submitted_by_name || null;
        q.submittedAt = row.submitted_at || null;
      }
    }
    res.json(data);
  } catch (e) { res.status(500).json({ error: 'worklist_failed', message: e.message }); }
});

// v8.9.2 assignment vs claim (shared core in utils/imaging-sync.js):
// the radiographer assigns (POST /api/imaging/studies/:id/assign) and can
// change it until the radiologist claims here, which locks it. An admin
// assign after claim is an audited override. A radiologist assigning
// someone else is refused — assignment is the radiographer's call;
// assigning yourself is a claim.
async function loadStudyRow(studyId) {
  const study = await db.prepare(
    'SELECT s.*, p.full_name AS patient_name FROM imaging_studies s ' +
    'LEFT JOIN patients p ON p.id = s.patient_id WHERE s.id = ?').get(studyId);
  if (!study) {
    throw Object.assign(new Error('Study not found.'),
      { status: 404, code: 'study_not_found' });
  }
  return study;
}
async function claimResponse(studyId, kind) {
  const fields = await studySyncFields(studyId);
  return Object.assign({ studyId, assignmentChange: kind }, fields);
}

router.post('/studies/:id/claim', requireRole('radiologist', 'admin'),
  requireCustomImaging(['imaging.report'], 'Your custom role does not include writing imaging reports.'),
  async (req, res) => {
  try {
    const study = await loadStudyRow(req.params.id);
    const result = await imagingSync.claimStudy(req, study,
      { id: req.user.id, name: req.user.name });
    res.json(await claimResponse(req.params.id, result.kind));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.code || e.message, message: e.message });
  }
});

router.post('/studies/:id/release-claim', requireRole('radiologist', 'admin'),
  requireCustomImaging(['imaging.report'], 'Your custom role does not include writing imaging reports.'),
  async (req, res) => {
  try {
    const study = await loadStudyRow(req.params.id);
    const result = await imagingSync.releaseClaim(req, study);
    res.json(await claimResponse(req.params.id, result.kind));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.code || e.message, message: e.message });
  }
});

router.post('/studies/:id/assign', requireRole('radiologist', 'admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const staffId = body.staffId || body.radiologistId || body.assignedToId || null;
    const study = await loadStudyRow(req.params.id);
    if (req.user.role === 'radiologist' ||
        (customRoles.isCustomRole(req.user.role) && !req.user.hasAdminPower)) {
      // v8.9.5: radiologist claims/releases own claim only; assignment
      // (including to self) is radiographer/admin. Use /claim instead.
      return res.status(403).json({ error: 'assignment_is_radiographers',
        message: 'Assignment is done by the radiographer (an admin can override). Claim the study yourself, or ask them to change it.' });
    }
    let target = null;
    if (staffId) {
      target = await db.prepare(
        "SELECT id, name FROM staff WHERE id = ? AND role = 'radiologist' AND status = 'active'"
      ).get(staffId);
      if (!target) {
        return res.status(400).json({ error: 'active_radiologist_required',
          message: 'Choose an active radiologist.' });
      }
    }
    const result = await imagingSync.assignRadiologist(req, study, target);
    res.json(await claimResponse(req.params.id, result.kind));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.code || e.message, message: e.message });
  }
});

module.exports = router;
