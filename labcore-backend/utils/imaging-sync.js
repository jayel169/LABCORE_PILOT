// utils/imaging-sync.js — v8.9 single source of truth for imaging sync.
//
// One study row (imaging_studies) is the truth shared by the DICOM page,
// the radiographer workbench and the radiologist console. This module
// derives, from that row plus its imaging_files / dicom_instances /
// imaging_reports children:
//   - lifecycleStatus: requested -> acquired -> submitted -> reporting
//     -> signed (+ amended, cancelled). The legacy `status` column keeps
//     its existing values (Requested / In Progress / Acquired /
//     With Radiologist / Reported / Verified / Released / Cancelled) so
//     existing pages keep working; lifecycleStatus is the unified stage
//     every page should display.
//   - counts + a merged gallery (JPEG/PNG/video/report files AND DICOM
//     instances in one list, each with kind + URLs + metadata-only flag)
//   - reportState (none | draft | signed | amended)
//   - priors (the patient's other studies, summarised the same way)
// It also owns DICOM instance storage (shared by POST /api/dicom/upload
// and DICOM files sent to POST /api/imaging/studies/:id/files), the
// auto-acquire on upload, and role notifications via the existing
// in-app notifications table (staff_name-keyed, read by GET
// /api/notifications in routes/misc.js).
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db');
const dicomUtil = require('./dicom');
const imagingStorage = require('../storage/imaging');
const { writeAudit } = require('./audit');

function nowIso() { return new Date().toISOString(); }
function parseJson(text, fallback) {
  try { return text ? JSON.parse(text) : fallback; } catch (e) { return fallback; }
}

// Transfer syntaxes whose pixel data is compressed/encapsulated.
// v8.9.1: the common ones (JPEG, JPEG Lossless, JPEG-LS, JPEG 2000, RLE)
// decode in the viewer; only genuinely undecodable files are metadata-only.
const COMPRESSED_TS = new Set([
  '1.2.840.10008.1.2.4.50', '1.2.840.10008.1.2.4.51', // JPEG baseline/extended
  '1.2.840.10008.1.2.4.57', '1.2.840.10008.1.2.4.70', // JPEG lossless
  '1.2.840.10008.1.2.4.80', '1.2.840.10008.1.2.4.81', // JPEG-LS
  '1.2.840.10008.1.2.4.90', '1.2.840.10008.1.2.4.91', // JPEG 2000
  '1.2.840.10008.1.2.4.92', '1.2.840.10008.1.2.4.93',
  '1.2.840.10008.1.2.4.94', '1.2.840.10008.1.2.4.95',
  '1.2.840.10008.1.2.4.96', '1.2.840.10008.1.2.4.97',
  '1.2.840.10008.1.2.4.98', '1.2.840.10008.1.2.4.99',
  '1.2.840.10008.1.2.4.100', '1.2.840.10008.1.2.4.101',
  '1.2.840.10008.1.2.4.102', '1.2.840.10008.1.2.4.103',
  '1.2.840.10008.1.2.5', // RLE lossless
  '1.2.840.10008.1.2.6.1', // RFC 2557 MIME encapsulation
  '1.2.840.10008.1.2.8.1' // SMPTE ST 2110
]);

function metadataOnlyInfo(row) {
  const meta = parseJson(row && row.metadata_json, {});
  const reason = (row && row.metadata_only_reason) || meta.unsupportedReason || null;
  const compressed = !!(row && COMPRESSED_TS.has(String(row.transfer_syntax || ''))) ||
    /compress|encapsulat/i.test(String(reason || ''));
  // A decodable syntax is viewable even if an older version stored the row
  // as unsupported/metadata-only (Jacob's v8.9 NLST upload heals on deploy).
  const codec = row ? dicomUtil.codecFor(row.transfer_syntax) : null;
  const decodable = !!codec && dicomUtil.decoderAvailable(codec);
  const metadataOnly = !!row && !decodable && (
    row.metadata_only === 1 || row.metadata_only === true ||
    row.supported === 0 || row.supported === false || compressed);
  return {
    metadataOnly,
    compressed,
    metadataOnlyReason: metadataOnly
      ? (reason || 'Unsupported DICOM: metadata imported, pixels cannot be viewed here. Re-export as uncompressed, JPEG, JPEG-LS, JPEG 2000 or RLE to view.')
      : null
  };
}

function reportStateOf(currentReport) {
  if (!currentReport) {
    return { state: 'none', version: null, signedById: null, signedByName: null,
      signedAt: null, amendedReason: null, isAmended: false };
  }
  const isAmended = Number(currentReport.version) > 1 && !!currentReport.amended_reason;
  const state = currentReport.signed_at ? (isAmended ? 'amended' : 'signed') : 'draft';
  return {
    state,
    version: Number(currentReport.version),
    writtenByName: currentReport.written_by_name || null,
    writtenAt: currentReport.written_at || null,
    signedById: currentReport.signed_by_id || null,
    signedByName: currentReport.signed_by_name || null,
    signedAt: currentReport.signed_at || null,
    amendedReason: currentReport.amended_reason || null,
    isAmended
  };
}

const LIFECYCLE_LABELS = {
  requested: 'Requested', acquired: 'Acquired', submitted: 'Submitted',
  reporting: 'Reporting', signed: 'Signed', amended: 'Amended',
  cancelled: 'Cancelled'
};

function lifecycleFor(study, currentReport, hasImages) {
  const status = String((study && study.status) || '');
  const report = reportStateOf(currentReport);
  let lifecycle;
  if (status === 'Cancelled') lifecycle = 'cancelled';
  else if (status === 'Amended' || report.state === 'amended') lifecycle = 'amended';
  else if (['Verified', 'Released'].includes(status) || report.state === 'signed') lifecycle = 'signed';
  else if (status === 'Reported') lifecycle = 'reporting'; // unsigned draft saved pre-submit
  else if (status === 'With Radiologist') {
    lifecycle = (study.assigned_to_id || report.state === 'draft') ? 'reporting' : 'submitted';
  } else if (status === 'Acquired') lifecycle = report.state === 'draft' ? 'reporting' : 'acquired';
  else lifecycle = 'requested'; // Requested / In Progress (performer acquiring)
  return { lifecycleStatus: lifecycle, lifecycleLabel: LIFECYCLE_LABELS[lifecycle] };
}

function fileGalleryItem(row) {
  const mime = row.mime_type || '';
  const category = row.category || 'image';
  const kind = category === 'report' ? 'document'
    : mime.startsWith('video/') ? 'video'
    : mime === 'application/dicom' ? 'dicom-file' : 'image';
  const url = '/api/imaging/studies/' + row.study_id + '/files/' + row.id;
  return {
    id: row.id, kind, source: 'imaging_file', studyId: row.study_id,
    filename: row.filename, mimeType: mime, category,
    caption: row.caption || null, sizeBytes: row.size_bytes, sha256: row.sha256,
    uploadedById: row.uploaded_by_id || null, uploadedByName: row.uploaded_by_name || null,
    uploadedAt: row.uploaded_at,
    url, fileUrl: url,
    thumbnailUrl: kind === 'image' ? url : null,
    pixelUrl: null,
    metadataOnly: false, compressed: false, metadataOnlyReason: null,
    supported: true, series: null
  };
}

function dicomGalleryItem(row) {
  const info = metadataOnlyInfo(row);
  const meta = parseJson(row.metadata_json, {});
  const pixelUrl = '/api/dicom/instances/' + row.id + '/pixels';
  const fileUrl = '/api/dicom/instances/' + row.id + '/file';
  return {
    id: row.id, kind: 'dicom', source: 'dicom_instance', studyId: row.study_id || null,
    filename: row.original_filename || (row.id + '.dcm'),
    mimeType: 'application/dicom', category: 'image', caption: null,
    sizeBytes: row.file_size, sha256: null,
    uploadedById: row.uploaded_by_id || null, uploadedByName: row.uploaded_by || null,
    uploadedAt: row.created_at,
    url: fileUrl, fileUrl,
    // The viewer renders pixels on canvas; there is no server thumbnail.
    thumbnailUrl: info.metadataOnly ? null : pixelUrl,
    pixelUrl: info.metadataOnly ? null : pixelUrl,
    metadataOnly: info.metadataOnly, compressed: info.compressed,
    metadataOnlyReason: info.metadataOnlyReason,
    supported: !info.metadataOnly,
    transferSyntax: row.transfer_syntax || null,
    rows: row.rows_count, columns: row.columns_count,
    bitsAllocated: row.bits_allocated,
    pixelRepresentation: row.pixel_representation,
    windowCenter: row.window_center, windowWidth: row.window_width,
    modality: row.modality || null,
    series: {
      studyUid: row.study_uid || null, seriesUid: row.series_uid || null,
      sopUid: row.sop_uid || null,
      seriesDescription: row.series_description || null,
      seriesNumber: meta.seriesNumber != null ? meta.seriesNumber : null,
      instanceNumber: row.instance_number,
      studyDescription: row.study_description || null
    }
  };
}

function countsOf(gallery) {
  const counts = { total: gallery.length, images: 0, files: 0, imageFiles: 0,
    dicomInstances: 0, documents: 0, videos: 0, metadataOnly: 0 };
  for (const item of gallery) {
    if (item.source === 'dicom_instance') counts.dicomInstances++;
    else counts.files++;
    if (item.kind === 'document') counts.documents++;
    else if (item.kind === 'video') counts.videos++;
    else { counts.images++; if (item.source !== 'dicom_instance') counts.imageFiles++; }
    if (item.metadataOnly) counts.metadataOnly++;
  }
  counts.imageCount = counts.images;
  return counts;
}

function groupBy(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const k = row[key];
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
  }
  return map;
}

async function inQuery(table, columns, ids, orderBy) {
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  return db.prepare(
    'SELECT ' + columns + ' FROM ' + table + ' WHERE study_id IN (' + marks + ')' +
    (orderBy ? ' ORDER BY ' + orderBy : '')
  ).all(...ids);
}

/**
 * Batched sync payload for a list of study rows: Map studyId ->
 * { lifecycleStatus, lifecycleLabel, counts, imageCount, gallery,
 *   reportState, currentReport }.
 * opts.includeGallery=false keeps counts only (receptionist status view).
 */
async function syncForStudies(studies, opts) {
  const options = opts || {};
  const ids = studies.map(s => s.id);
  const [files, instances, reports] = await Promise.all([
    inQuery('imaging_files', '*', ids, 'uploaded_at ASC'),
    inQuery('dicom_instances', '*', ids, 'created_at ASC, series_uid ASC, instance_number ASC'),
    inQuery('imaging_reports', '*', ids, 'version DESC')
  ]);
  const filesBy = groupBy(files, 'study_id');
  const instancesBy = groupBy(instances, 'study_id');
  const reportsBy = groupBy(reports, 'study_id');
  const out = new Map();
  for (const study of studies) {
    const studyReports = reportsBy.get(study.id) || [];
    const current = studyReports.find(r => r.is_current === 1 || r.is_current === true) ||
      studyReports[0] || null;
    const gallery = (filesBy.get(study.id) || []).map(fileGalleryItem)
      .concat((instancesBy.get(study.id) || []).map(dicomGalleryItem))
      .sort((a, b) => String(a.uploadedAt).localeCompare(String(b.uploadedAt)));
    const counts = countsOf(gallery);
    out.set(study.id, Object.assign({}, lifecycleFor(study, current, counts.images > 0), {
      counts, imageCount: counts.imageCount,
      gallery: options.includeGallery === false ? [] : gallery,
      reportState: reportStateOf(current),
      currentReport: current,
      files: filesBy.get(study.id) || [],
      instances: instancesBy.get(study.id) || [],
      reports: studyReports
    }));
  }
  return out;
}

/** Prior studies for the same patient (newest first), summarised. */
async function priorsFor(study, opts) {
  const options = opts || {};
  if (!study || !study.patient_id) return [];
  const rows = await db.prepare(
    'SELECT s.*, p.full_name AS patient_name FROM imaging_studies s ' +
    'LEFT JOIN patients p ON p.id = s.patient_id ' +
    'WHERE s.patient_id = ? AND s.id != ? ORDER BY s.created_at DESC LIMIT 20'
  ).all(study.patient_id, study.id);
  const sync = await syncForStudies(rows, { includeGallery: options.includeGallery });
  return rows.map(row => {
    const s = sync.get(row.id);
    return {
      id: row.id, accessionNumber: row.accession_number || null,
      patientId: row.patient_id, visitId: row.visit_id, modality: row.modality,
      bodyPart: row.body_part, studyDescription: row.study_description,
      priority: row.priority, status: row.status,
      performedById: row.performed_by_id || null,
      performedByName: row.performed_by_name || null,
      lifecycleStatus: s.lifecycleStatus, lifecycleLabel: s.lifecycleLabel,
      counts: s.counts, imageCount: s.imageCount,
      gallery: options.includeGallery === false ? [] : s.gallery,
      reportState: s.reportState,
      currentReport: s.currentReport ? {
        id: s.currentReport.id, version: Number(s.currentReport.version),
        state: s.reportState.state,
        impression: s.currentReport.signed_at ? (s.currentReport.impression || null) : null,
        findings: s.currentReport.signed_at ? (s.currentReport.findings || null) : null,
        writtenByName: s.currentReport.written_by_name || null,
        writtenAt: s.currentReport.written_at || null,
        signedByName: s.currentReport.signed_by_name || null,
        signedAt: s.currentReport.signed_at || null,
        amendedReason: s.currentReport.amended_reason || null
      } : null,
      impression: s.currentReport && s.currentReport.signed_at ? (s.currentReport.impression || null) : null,
      dicomStudyUid: row.dicom_study_uid || null,
      createdAt: row.created_at, updatedAt: row.updated_at
    };
  });
}

/**
 * An image/DICOM arriving on a study means acquisition has happened:
 * Requested / In Progress -> Acquired instantly (never regresses a
 * submitted/reporting/signed study), performer stamped if unset.
 * Returns { from, to } — to === from when no transition was needed.
 */
async function markAcquiredOnUpload(req, study) {
  const from = study.status;
  const now = nowIso();
  if (!['Requested', 'In Progress'].includes(from)) {
    await db.prepare('UPDATE imaging_studies SET updated_at = ? WHERE id = ?')
      .run(now, study.id);
    return { from, to: from };
  }
  // Safety gate: an upload must not silently acquire an XR/CT/MRI/MG/FL
  // study whose pregnancy/safety checklist was never recorded. The image
  // is stored either way; saving the checklist then auto-acquires.
  const modality = String(study.modality || '').toUpperCase();
  if (['XR', 'CT', 'MRI', 'MG', 'FL'].includes(modality) &&
      !study.safety_checked_at && !study.safety_override_reason) {
    await db.prepare('UPDATE imaging_studies SET updated_at = ? WHERE id = ?')
      .run(now, study.id);
    return { from, to: from, safetyBlocked: true };
  }
  const performer = ['radiographer', 'sonographer'].includes(req.user.role);
  await db.prepare(`
    UPDATE imaging_studies SET status = 'Acquired', updated_at = ?,
      performed_by_id = COALESCE(performed_by_id, ?),
      performed_by_name = COALESCE(performed_by_name, ?),
      performed_at = COALESCE(performed_at, ?)
    WHERE id = ? AND status = ?
  `).run(now, performer ? req.user.id : null, performer ? req.user.name : null,
    now, study.id, from);
  await writeAudit(req, 'imaging.study.status_changed', {
    entity: 'imaging_study', entityId: study.id,
    patientId: study.patient_id, visitId: study.visit_id,
    before: { status: from }, after: { status: 'Acquired', lifecycleStatus: 'acquired' },
    note: 'Acquired automatically when the first image/DICOM was uploaded'
  });
  return { from, to: 'Acquired' };
}

/**
 * Store one DICOM buffer as a dicom_instances row linked to a study
 * (or unlinked when study is null — caller enforces who may do that).
 * Shared by /api/dicom/upload, /api/dicom/demo and DICOM files sent to
 * the imaging files route, so every path lands in the same gallery.
 */
async function storeDicomInstance(req, buffer, originalName, link) {
  const parsed = dicomUtil.parseDicom(buffer);
  if (!parsed.ok) {
    throw Object.assign(new Error(parsed.reason || 'Not a DICOM file'), { status: 400 });
  }
  const study = link && link.study ? link.study : null;
  // Same SOP instance re-sent (either page, retry, PACS re-push) is one
  // gallery item, never a duplicate. An unlinked copy adopts the study.
  if (parsed.meta.sopInstanceUID) {
    const existing = await db.prepare(
      'SELECT * FROM dicom_instances WHERE sop_uid = ? ORDER BY created_at ASC LIMIT 1'
    ).get(parsed.meta.sopInstanceUID);
    if (existing) {
      if (study && existing.study_id && existing.study_id !== study.id) {
        throw Object.assign(new Error(
          'This DICOM instance already belongs to another study.'), { status: 409 });
      }
      let row = existing;
      if (study && !existing.study_id) {
        await db.prepare(
          'UPDATE dicom_instances SET study_id = ?, patient_id = ?, visit_id = ? WHERE id = ?'
        ).run(study.id, study.patient_id, study.visit_id, existing.id);
        row = await db.prepare('SELECT * FROM dicom_instances WHERE id = ?').get(existing.id);
      }
      const transition = study ? await markAcquiredOnUpload(req, study) : null;
      return { row, transition, duplicate: true };
    }
  }
  const id = 'DCM-' + crypto.randomUUID();
  const tmpPath = path.join(os.tmpdir(), 'labcore-dicom-' + crypto.randomUUID() + '.dcm');
  await fs.promises.writeFile(tmpPath, buffer);
  let stored;
  try {
    stored = await imagingStorage.put(
      study ? study.id : 'dicom-unlinked', id, id + '.dcm', 'application/dicom', tmpPath);
  } finally {
    await fs.promises.unlink(tmpPath).catch(() => {});
  }
  const m = parsed.meta;
  const at = nowIso();
  const probe = { supported: parsed.supported ? 1 : 0, transfer_syntax: parsed.transferSyntax,
    metadata_json: JSON.stringify({ unsupportedReason: parsed.reason }) };
  const info = metadataOnlyInfo(probe);
  await db.prepare(`
    INSERT INTO dicom_instances
      (id, study_id, patient_id, visit_id, study_uid, series_uid, sop_uid, modality,
       study_description, series_description, instance_number, rows_count, columns_count,
       bits_allocated, pixel_representation, window_center, window_width,
       transfer_syntax, supported, file_path, file_size, metadata_json, uploaded_by,
       uploaded_by_id, original_filename, metadata_only, metadata_only_reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, study ? study.id : null,
    study ? study.patient_id : ((link && link.patientId) || m.patientId || null),
    study ? study.visit_id : ((link && link.visitId) || null),
    m.studyInstanceUID || null, m.seriesInstanceUID || null, m.sopInstanceUID || null,
    m.modality || null, m.studyDescription || null, m.seriesDescription || null,
    m.instanceNumber || 1, m.rows || null, m.columns || null, m.bitsAllocated || null,
    m.pixelRepresentation || 0,
    m.windowCenter != null ? m.windowCenter : null,
    m.windowWidth != null ? m.windowWidth : null,
    parsed.transferSyntax, parsed.supported ? 1 : 0,
    stored.storageKey, stored.sizeBytes,
    JSON.stringify(Object.assign({}, m, { unsupportedReason: parsed.reason })),
    req.user.name, req.user.id,
    originalName ? String(originalName).slice(0, 255) : null,
    info.metadataOnly ? 1 : 0, info.metadataOnlyReason, at);
  if (study && m.studyInstanceUID) {
    await db.prepare('UPDATE imaging_studies SET dicom_study_uid = ? WHERE id = ?')
      .run(m.studyInstanceUID, study.id);
  }
  let transition = null;
  if (study) transition = await markAcquiredOnUpload(req, study);
  await writeAudit(req, 'dicom.instance.imported', {
    entity: 'dicom_instance', entityId: id,
    patientId: study ? study.patient_id : null,
    visitId: study ? study.visit_id : null,
    after: { studyId: study ? study.id : null, metadataOnly: info.metadataOnly,
      compressed: info.compressed, studyStatus: transition ? transition.to : null },
    note: (m.modality || '') + ' ' + (m.studyDescription || '') +
      (info.metadataOnly ? ' · metadata only: ' + info.metadataOnlyReason : '')
  });
  const row = await db.prepare('SELECT * FROM dicom_instances WHERE id = ?').get(id);
  return { row, transition, duplicate: false };
}

/**
 * Notify every active staff member in the given roles through the
 * existing in-app notifications table (one row per person, keyed by
 * staff_name — that is how GET /api/notifications finds them).
 * Best-effort: a notification failure never blocks the clinical action.
 * The actor is excluded. Returns how many rows were written.
 */
async function notifyRoles(req, roles, note) {
  try {
    const marks = roles.map(() => '?').join(',');
    const staff = await db.prepare(
      "SELECT id, name, role FROM staff WHERE role IN (" + marks + ") AND status = 'active'"
    ).all(...roles);
    const at = nowIso();
    let sent = 0;
    for (const person of staff) {
      if (note.onlyStaffIds && !note.onlyStaffIds.includes(person.id)) continue;
      if (req && req.user && person.id === req.user.id) continue;
      await db.prepare(`
        INSERT INTO notifications (id, staff_name, kind, type, title, body, link, icon, read, at, meta_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run('NOTIF-' + crypto.randomUUID().slice(0, 12), person.name,
        note.kind || 'imaging', note.type || 'info',
        String(note.title || 'Imaging update').slice(0, 200),
        String(note.body || '').slice(0, 2000),
        note.link ? (String(note.link).startsWith('/') ? note.link : '/' + note.link) : null,
        note.icon || '🩻', at,
        JSON.stringify(Object.assign({}, note.meta || {}, { targetRole: person.role })));
      sent++;
    }
    return sent;
  } catch (e) {
    console.warn('[imaging-sync] notification failed:', e.message);
    return 0;
  }
}

function studyLabel(study) {
  return (study.accession_number ? study.accession_number + ' · ' : '') +
    (study.study_description || 'Imaging study') +
    (study.patient_name ? ' · ' + study.patient_name : '');
}

module.exports = {
  COMPRESSED_TS, metadataOnlyInfo, reportStateOf, lifecycleFor, LIFECYCLE_LABELS,
  fileGalleryItem, dicomGalleryItem, countsOf, syncForStudies, priorsFor,
  markAcquiredOnUpload, storeDicomInstance, notifyRoles, studyLabel, parseJson
};
