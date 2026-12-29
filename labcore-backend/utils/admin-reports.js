// utils/admin-reports.js — v8.9.12 admin retrieval ("how many … ?").
//
// Answers, for an administrator only (route gate in
// routes/admin-reports.js; a custom role passes only with admin
// powers, via the existing requireRole('admin') semantics):
//   * quantity of a lab analyte / lab test / X-ray / scan in a period
//   * quantity requested by a particular requesting doctor
//   * the results list behind the count (e.g. every Urine Culture)
//
// Sources (server truth, never browser storage):
//   orders + encounters + patients, imaging_studies (+ current
//   imaging_reports), config panels (analyte definitions), and
//   referring_doctors / encounter consultant + data_json doctor fields.
//
// Counting rules (also returned as `countBasis` so the UI can label it):
//   * One record = one lab order, one imaging study, one imaging order
//     with no study yet, or one legacy encounter-only imaging request.
//     An imaging order that already has a study is represented by the
//     study alone — never counted twice.
//   * With an `analyte` filter the unit becomes the matching analyte
//     occurrence: panel analyte definitions are merged with result
//     keys, matching entries are expanded (a pending analyte with no
//     result yet still counts as requested), and a test whose own name
//     matches (e.g. "Urine Culture" ordered as a test) counts even
//     when it is not defined as an analyte on a panel.
//   * Deleted patients/encounters/orders never count. Cancelled
//     work is excluded unless status=Cancelled is asked for explicitly.
//   * Date = order/study request date (ordered_at / study created_at,
//     falling back to the encounter date), inclusive YYYY-MM-DD period.
//   * Rows are capped (limit/offset); summary counts always cover the
//     full filtered set.
'use strict';

const db = require('../db');
const { requestingDoctorName, cleanDoctorName } = require('./encounter-status');

const CATEGORIES = [
  { value: 'all', label: 'All' },
  { value: 'lab', label: 'Laboratory' },
  { value: 'xray', label: 'X-ray' },
  { value: 'scan', label: 'Scan' }
];
const CATEGORY_LABELS = { lab: 'Laboratory', xray: 'X-ray', scan: 'Scan' };
const CATEGORY_ALIASES = {
  all: 'all', '': 'all',
  lab: 'lab', laboratory: 'lab',
  xray: 'xray', 'x-ray': 'xray', radiography: 'xray', radiology: 'xray',
  scan: 'scan', ultrasound: 'scan', sonography: 'scan', sonographer: 'scan'
};
const DEFAULT_DEPARTMENTS = {
  'cat-1': 'Hematology', 'cat-2': 'Clinical Chemistry',
  'cat-3': 'Microbiology', 'cat-4': 'Immunology & Serology',
  'cat-5': 'Endocrinology', 'cat-6': 'Coagulation',
  'cat-7': 'Urinalysis', 'cat-8': 'Parasitology',
  'cat-9': 'Blood Bank', 'cat-10': 'Molecular Diagnostics'
};
const MAX_PERIOD_DAYS = 1826; // ~5 years, same ceiling as management reports
const MAX_LIMIT = 1000;
const EXPORT_LIMIT = 5000;

const norm = s => String(s == null ? '' : s).trim().toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
function parseJson(value, fallback) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) || fallback; } catch (e) { return fallback; }
}
function isRealDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 &&
    d.getUTCDate() === +m[3];
}
function addDays(day, n) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function daysBetween(from, to) {
  return Math.round((Date.parse(to + 'T00:00:00Z') -
    Date.parse(from + 'T00:00:00Z')) / 86400000);
}
// Filter text matches a name/code when equal after normalising, or when
// the typed text is contained in the name (so "urine culture" and a
// partial "culture" both find "Urine Culture & Sensitivity").
function textMatches(filter, values) {
  const f = norm(filter);
  if (!f) return true;
  return (values || []).some(v => {
    const n = norm(v);
    return n && (n === f || n.includes(f));
  });
}

/** Validate/normalise query filters. Returns { filters } or { error, message }. */
function parseFilters(query) {
  const q = query || {};
  const today = new Date().toISOString().slice(0, 10);
  let from = clip(q.from, 10);
  let to = clip(q.to, 10);
  if (from && !isRealDay(from)) {
    return { error: 'invalid_from_date', message: 'from must be a real date (YYYY-MM-DD).' };
  }
  if (to && !isRealDay(to)) {
    return { error: 'invalid_to_date', message: 'to must be a real date (YYYY-MM-DD).' };
  }
  if (!from && !to) { to = today; from = addDays(today, -29); }
  else if (!from) from = to;
  else if (!to) to = from;
  if (from > to) {
    return { error: 'invalid_period', message: 'from must not be after to.' };
  }
  if (daysBetween(from, to) > MAX_PERIOD_DAYS) {
    return { error: 'period_too_long', message: 'Period must be 5 years or shorter.' };
  }
  const categoryRaw = clip(q.category, 40).toLowerCase();
  const category = CATEGORY_ALIASES[categoryRaw];
  if (!category) {
    return { error: 'invalid_category', message: 'category must be all, lab, xray or scan.' };
  }
  let limit = q.limit == null || q.limit === '' ? 500 : Number(q.limit);
  let offset = q.offset == null || q.offset === '' ? 0 : Number(q.offset);
  if (!Number.isInteger(limit) || limit < 1) {
    return { error: 'invalid_limit', message: 'limit must be a positive whole number.' };
  }
  if (!Number.isInteger(offset) || offset < 0) {
    return { error: 'invalid_offset', message: 'offset must be zero or a positive whole number.' };
  }
  limit = Math.min(limit, MAX_LIMIT);
  return {
    filters: {
      from, to, category,
      department: clip(q.department, 120),
      test: clip(q.test, 160),
      analyte: clip(q.analyte, 160),
      doctor: clip(q.doctor, 160),
      status: clip(q.status, 80),
      q: clip(q.q, 160),
      limit, offset
    }
  };
}

/* ---------------- reference data ---------------- */

async function loadPanels() {
  const catNames = Object.assign({}, DEFAULT_DEPARTMENTS);
  try {
    const row = await db.prepare(
      "SELECT value FROM settings WHERE key = 'panel_categories'").get();
    const saved = row ? parseJson(row.value, null) : null;
    if (Array.isArray(saved)) {
      saved.forEach(c => { if (c && c.id && c.name) catNames[String(c.id)] = String(c.name); });
    }
  } catch (e) { /* defaults stand */ }
  const rows = await db.prepare('SELECT * FROM panels ORDER BY name ASC').all();
  return rows.map(r => {
    const panel = parseJson(r.data_json, {});
    panel.id = panel.id || r.id;
    panel.name = panel.name || r.name;
    panel.code = panel.code || r.code || '';
    panel.department = panel.department || catNames[panel.categoryId] || 'Laboratory';
    panel.tests = Array.isArray(panel.tests) ? panel.tests : [];
    return panel;
  }).filter(p => p.status !== 'archived');
}

async function loadDoctors() {
  const referring = await db.prepare(
    'SELECT id, name, phone, location, active FROM referring_doctors ORDER BY name').all()
    .catch(() => []);
  const staffDoctors = await db.prepare(
    "SELECT id, name FROM staff WHERE role = 'doctor' AND status = 'active' ORDER BY name").all()
    .catch(() => []);
  return { referring, staffDoctors };
}

function doctorResolver(referring, staffDoctors) {
  const byId = new Map(referring.map(d => [String(d.id), d]));
  const byName = new Map(referring.map(d => [norm(d.name), d]));
  const staffById = new Map(staffDoctors.map(d => [String(d.id), d]));
  // encounterRow: { consultant, data_json }; orderData may carry a
  // requestedByStaffId for an internal doctor.
  return function resolve(encounterRow, orderRow) {
    const snap = parseJson(encounterRow && encounterRow.data_json, {});
    const refId = clip(snap.referringDoctorId, 120);
    if (refId) {
      const doc = byId.get(refId);
      return {
        doctorId: refId,
        doctor: (doc && doc.name) ||
          cleanDoctorName(snap.referringDoctorName) || refId
      };
    }
    const name = requestingDoctorName(encounterRow || {});
    if (name && norm(name) !== 'walk in' && norm(name) !== 'walk-in') {
      const doc = byName.get(norm(name));
      if (doc) return { doctorId: String(doc.id), doctor: doc.name };
      return {
        doctorId: 'name:' + norm(name).replace(/[^a-z0-9]+/g, '-'),
        doctor: name
      };
    }
    const consultantId = clip(snap.consultantId, 120);
    if (consultantId && staffById.has(consultantId)) {
      return { doctorId: consultantId, doctor: staffById.get(consultantId).name };
    }
    const requesterId = clip(
      (orderRow && (orderRow.requested_by_staff_id || orderRow.requestedByStaffId)), 120);
    if (requesterId && staffById.has(requesterId)) {
      return { doctorId: requesterId, doctor: staffById.get(requesterId).name };
    }
    return { doctorId: 'walk-in', doctor: 'Walk-in / none' };
  };
}

/* ---------------- record building ---------------- */

function resultEntry(name, raw, definition) {
  const entry = (raw && typeof raw === 'object') ? raw : { value: raw };
  const value = entry.value != null ? entry.value
    : entry.result != null ? entry.result
    : entry.text != null ? entry.text : '';
  const unit = clip(entry.unit || (definition && definition.unit) || '', 40);
  const result = clip(value, 1000);
  return {
    analyte: name,
    analyteCode: clip((definition && definition.code) || entry.code || '', 60),
    result,
    value: result,
    unit,
    flag: clip(entry.flag || entry.flagCode || '', 20),
    referenceRange: clip(entry.refText || entry.referenceRange || entry.range || '', 120)
  };
}

// Merge panel analyte definitions with the order's result keys.
// Definitions first (configured order), then result-only keys.
function analyteEntriesFor(panel, orderData) {
  const results = (orderData && orderData.results &&
    typeof orderData.results === 'object' && !Array.isArray(orderData.results))
    ? orderData.results : {};
  const resultByNorm = new Map();
  Object.keys(results).forEach(k => {
    if (!resultByNorm.has(norm(k))) resultByNorm.set(norm(k), k);
  });
  const entries = [];
  const seen = new Set();
  const definitions = panel ? panel.tests : [];
  for (const def of definitions) {
    const name = clip(def && (def.name || def.analyte || def.test), 160);
    if (!name || seen.has(norm(name))) continue;
    seen.add(norm(name));
    const key = resultByNorm.get(norm(name)) ||
      (def.code ? resultByNorm.get(norm(def.code)) : null);
    entries.push(resultEntry(name, key ? results[key] : null, def));
  }
  for (const key of Object.keys(results)) {
    if (seen.has(norm(key))) continue;
    seen.add(norm(key));
    entries.push(resultEntry(clip(key, 160), results[key], null));
  }
  return entries;
}

function summariseLabResult(entries, orderData) {
  const withValues = entries.filter(e => e.result !== '');
  if (withValues.length) {
    return withValues.map(e =>
      e.analyte + ': ' + e.result + (e.unit ? ' ' + e.unit : '') +
      (e.flag ? ' (' + e.flag + ')' : '')).join('; ').slice(0, 1000);
  }
  return clip(orderData && (orderData.panelComment || orderData.comment ||
    orderData.resultSummary), 1000);
}

function inferModality(name, type, encounterService, explicit) {
  const ex = clip(explicit, 10).toUpperCase();
  if (['XR', 'CT', 'MRI', 'US', 'MG', 'FL'].includes(ex)) return ex;
  const n = norm(name);
  if (norm(type) === 'sonography' || norm(encounterService) === 'sonographer' ||
      /ultrasound|sonograph|doppler|echocardiograph|obstetric scan|pelvic scan|abdominal scan/.test(n)) {
    return 'US';
  }
  if (/\bct\b|computed tomography/.test(n)) return 'CT';
  if (/\bmri\b|magnetic resonance/.test(n)) return 'MRI';
  if (/mammogram|mammograph/.test(n)) return 'MG';
  if (/fluoroscop/.test(n)) return 'FL';
  return 'XR';
}
// X-ray bucket = plain radiography family; scan bucket = ultrasound
// and cross-sectional scans. Modality itself is returned on every row.
function categoryForModality(modality) {
  return ['US', 'CT', 'MRI'].includes(modality) ? 'scan' : 'xray';
}
function departmentForModality(modality) {
  return modality === 'US' ? 'Sonography' : 'Radiography';
}

function baseRecord(fields) {
  return Object.assign({
    source: '', recordId: '', patientId: '', patientName: '',
    datetime: '', date: '', category: '', department: '',
    test: '', testCode: '', modality: null,
    result: '', comment: '', flag: '', status: '', resultStatus: '',
    doctorId: 'walk-in', doctor: 'Walk-in / none',
    visitId: '', orderId: null, studyId: null,
    specimenId: null, accessionNumber: null,
    resultDate: null, reportedBy: null,
    analyteEntries: []
  }, fields);
}

async function loadRecords(period) {
  const panels = await loadPanels();
  const panelByKey = new Map();
  panels.forEach(p => {
    [p.name, p.code, p.id].forEach(k => {
      if (k && !panelByKey.has(norm(k))) panelByKey.set(norm(k), p);
    });
  });
  const { referring, staffDoctors } = await loadDoctors();
  const resolveDoctor = doctorResolver(referring, staffDoctors);

  const inPeriodSql = (expr) => period
    ? ` AND substr(${expr}, 1, 10) BETWEEN ? AND ?` : '';
  const periodArgs = period ? [period.from, period.to] : [];

  const orderRows = await db.prepare(`
    SELECT o.*, e.date AS enc_date, e.service AS enc_service,
           e.department AS enc_department, e.consultant AS enc_consultant,
           e.status AS enc_status, e.deleted_at AS enc_deleted_at,
           e.created_at AS enc_created_at, e.data_json AS enc_data,
           p.full_name AS patient_name, p.status AS patient_status
    FROM orders o
    JOIN encounters e ON e.visit_id = o.encounter_id
    LEFT JOIN patients p ON p.id = o.patient_id
    WHERE o.deleted_at IS NULL AND e.deleted_at IS NULL
      AND (p.status IS NULL OR p.status != 'deleted')
      ${inPeriodSql("COALESCE(o.ordered_at, e.date, e.created_at)")}
  `).all(...periodArgs);

  const studyRows = await db.prepare(`
    SELECT s.*, e.date AS enc_date, e.service AS enc_service,
           e.department AS enc_department, e.consultant AS enc_consultant,
           e.status AS enc_status, e.deleted_at AS enc_deleted_at,
           e.created_at AS enc_created_at, e.data_json AS enc_data,
           p.full_name AS patient_name, p.status AS patient_status,
           r.impression AS report_impression, r.findings AS report_findings,
           r.critical_flag AS report_critical, r.signed_at AS report_signed_at,
           r.signed_by_name AS report_signed_by, r.version AS report_version
    FROM imaging_studies s
    JOIN encounters e ON e.visit_id = s.visit_id
    LEFT JOIN patients p ON p.id = s.patient_id
    LEFT JOIN imaging_reports r
      ON r.study_id = s.id AND r.is_current = 1
    WHERE e.deleted_at IS NULL
      AND (p.status IS NULL OR p.status != 'deleted')
      ${inPeriodSql("COALESCE(s.created_at, e.date, e.created_at)")}
  `).all(...periodArgs);

  const studiedOrderIds = new Set(
    studyRows.map(s => s.order_id).filter(Boolean).map(String));
  // A study outside the period still represents its order: never let an
  // in-period order double-count beside an out-of-period study.
  if (period) {
    const linked = await db.prepare(
      'SELECT order_id FROM imaging_studies WHERE order_id IS NOT NULL').all()
      .catch(() => []);
    linked.forEach(r => studiedOrderIds.add(String(r.order_id)));
  }

  const records = [];
  const imagingVisits = new Set(); // visits already represented by imaging

  for (const row of studyRows) {
    if (norm(row.enc_status) === 'deleted') continue;
    const modality = inferModality(row.study_description, '', row.enc_service, row.modality);
    const signed = Boolean(row.report_signed_at);
    const result = signed
      ? clip(row.report_impression || row.report_findings, 1000) : '';
    const doctor = resolveDoctor(
      { consultant: row.enc_consultant, data_json: row.enc_data }, null);
    imagingVisits.add(String(row.visit_id));
    records.push(baseRecord({
      source: 'imaging_study',
      recordId: String(row.id),
      patientId: String(row.patient_id || ''),
      patientName: row.patient_name || '',
      datetime: row.created_at || row.enc_date || row.enc_created_at || '',
      category: categoryForModality(modality),
      department: departmentForModality(modality),
      test: clip(row.study_description, 200) || 'Imaging study',
      modality,
      result,
      flag: signed && (row.report_critical === 1 || row.report_critical === true)
        ? 'Critical' : '',
      status: clip(row.status, 80),
      resultStatus: clip(row.status, 80),
      doctorId: doctor.doctorId, doctor: doctor.doctor,
      visitId: String(row.visit_id || ''),
      orderId: row.order_id || null,
      studyId: String(row.id),
      accessionNumber: row.accession_number || null,
      resultDate: row.report_signed_at || row.reported_at || null,
      reportedBy: row.report_signed_by || row.reported_by_name ||
        row.verified_by_name || null
    }));
  }

  for (const row of orderRows) {
    if (norm(row.enc_status) === 'deleted' ||
        norm(row.status) === 'deleted' || norm(row.result_status) === 'deleted') {
      continue;
    }
    const orderData = parseJson(row.data_json, {});
    const type = norm(row.type);
    const panel = panelByKey.get(norm(row.item)) ||
      panelByKey.get(norm(orderData.panelId)) ||
      panelByKey.get(norm(orderData.panelName)) || null;
    const isLab = type === 'laboratory' || type === 'lab' ||
      (!type && Boolean(panel));
    const isImaging = ['radiology', 'imaging', 'sonography'].includes(type);
    if (!isLab && !isImaging) continue; // pharmacy/other: not this report
    const doctor = resolveDoctor(
      { consultant: row.enc_consultant, data_json: row.enc_data }, row);
    const datetime = row.ordered_at || row.enc_date || row.enc_created_at || '';

    if (isImaging) {
      imagingVisits.add(String(row.encounter_id));
      if (studiedOrderIds.has(String(row.id))) continue; // study counts it
      const encData = parseJson(row.enc_data, {});
      const modality = inferModality(row.item, row.type, row.enc_service,
        orderData.modality || orderData.imagingModality || encData.imagingModality);
      records.push(baseRecord({
        source: 'imaging_order',
        recordId: String(row.id),
        patientId: String(row.patient_id || ''),
        patientName: row.patient_name || '',
        datetime,
        category: categoryForModality(modality),
        department: departmentForModality(modality),
        test: clip(row.item, 200) || 'Imaging study',
        modality,
        result: clip(orderData.resultSummary || orderData.impression ||
          orderData.panelComment, 1000),
        status: clip(row.status, 80),
        resultStatus: clip(row.result_status || row.status, 80),
        doctorId: doctor.doctorId, doctor: doctor.doctor,
        visitId: String(row.encounter_id || ''),
        orderId: String(row.id),
        specimenId: row.specimen_id || null,
        resultDate: row.validated_at || null,
        reportedBy: row.validated_by || null
      }));
      continue;
    }

    const entries = analyteEntriesFor(panel, orderData);
    records.push(baseRecord({
      source: 'lab_order',
      recordId: String(row.id),
      patientId: String(row.patient_id || ''),
      patientName: row.patient_name || '',
      datetime,
      category: 'lab',
      department: (panel && panel.department) ||
        clip(row.enc_department, 120) || 'Laboratory',
      test: clip(row.item, 200) || (panel && panel.name) || 'Laboratory test',
      testCode: (panel && panel.code) || '',
      result: summariseLabResult(entries, orderData),
      comment: clip(String(orderData.panelComment || '').trim() === '-' ? '' : orderData.panelComment, 1000),
      flag: entries.some(e => /^(HH|LL|critical)$/i.test(e.flag)) ? 'Critical' : '',
      status: clip(row.status, 80),
      resultStatus: clip(row.result_status || row.status, 80),
      doctorId: doctor.doctorId, doctor: doctor.doctor,
      visitId: String(row.encounter_id || ''),
      orderId: String(row.id),
      specimenId: row.specimen_id || null,
      resultDate: row.validated_at || row.entered_at || null,
      reportedBy: row.validated_by || row.entered_by || null,
      analyteEntries: entries
    }));
  }

  // Legacy encounter-only imaging (walk-in routed straight to the
  // radiographer/sonographer with no order and no study yet).
  const encounterRows = await db.prepare(`
    SELECT e.*, p.full_name AS patient_name, p.status AS patient_status
    FROM encounters e
    LEFT JOIN patients p ON p.id = e.patient_id
    WHERE e.deleted_at IS NULL
      AND e.service IN ('Radiology', 'Imaging', 'Radiographer', 'Sonographer')
      AND (p.status IS NULL OR p.status != 'deleted')
      ${inPeriodSql("COALESCE(e.date, e.created_at)")}
  `).all(...periodArgs);
  for (const row of encounterRows) {
    if (norm(row.status) === 'deleted') continue;
    if (imagingVisits.has(String(row.visit_id))) continue;
    const snap = parseJson(row.data_json, {});
    const test = clip(snap.imagingExam || row.chief_complaint || row.service, 200);
    if (!test) continue;
    const modality = inferModality(test, '', row.service, snap.imagingModality);
    const doctor = resolveDoctor(row, null);
    records.push(baseRecord({
      source: 'encounter_imaging',
      recordId: 'visit:' + row.visit_id,
      patientId: String(row.patient_id || ''),
      patientName: row.patient_name || '',
      datetime: row.date || row.created_at || '',
      category: categoryForModality(modality),
      department: departmentForModality(modality),
      test,
      modality,
      result: clip(snap.imagingResult || snap.resultSummary, 1000),
      status: clip(row.status, 80),
      resultStatus: clip(row.status, 80),
      doctorId: doctor.doctorId, doctor: doctor.doctor,
      visitId: String(row.visit_id || '')
    }));
  }

  records.forEach(r => { r.date = String(r.datetime || '').slice(0, 10); });
  return { records, panels, referring, staffDoctors };
}

/* ---------------- filtering / shaping ---------------- */

function recordMatches(record, filters) {
  if (filters.category !== 'all' && record.category !== filters.category) return false;
  if (filters.department &&
      !textMatches(filters.department, [record.department])) return false;
  if (filters.test &&
      !textMatches(filters.test, [record.test, record.testCode]) &&
      !record.analyteEntries.some(e =>
        textMatches(filters.test, [e.analyte, e.analyteCode]))) return false;
  if (filters.doctor) {
    const wanted = norm(filters.doctor);
    const isWalkIn = wanted === 'walk in' || wanted === 'walk-in' ||
      filters.doctor === 'walk-in';
    if (isWalkIn) {
      if (record.doctorId !== 'walk-in') return false;
    } else if (record.doctorId !== filters.doctor &&
               !textMatches(filters.doctor, [record.doctor])) {
      return false;
    }
  }
  const cancelled = norm(record.status) === 'cancelled' ||
    norm(record.resultStatus) === 'cancelled';
  if (filters.status) {
    if (!textMatches(filters.status, [record.status, record.resultStatus])) return false;
  } else if (cancelled) {
    return false; // cancelled work was not done; ask for it explicitly
  }
  return true;
}

// Expand one record into output rows. Without an analyte filter: one
// row. With one: one row per matching analyte occurrence (lab only),
// including a test-name match such as Urine Culture.
function expandRecord(record, filters) {
  const common = {
    recordId: record.recordId,
    source: record.source,
    patientId: record.patientId,
    patient_id: record.patientId,
    patientName: record.patientName,
    patient_name: record.patientName,
    date: record.date,
    datetime: record.datetime,
    category: record.category,
    categoryLabel: CATEGORY_LABELS[record.category] || record.category,
    department: record.department,
    test: record.test,
    testCode: record.testCode || '',
    modality: record.modality,
    status: record.status,
    resultStatus: record.resultStatus,
    doctorId: record.doctorId,
    doctor: record.doctor,
    requestingDoctor: record.doctor,
    visitId: record.visitId,
    visit_id: record.visitId,
    orderId: record.orderId,
    studyId: record.studyId,
    specimenId: record.specimenId,
    accessionNumber: record.accessionNumber,
    resultDate: record.resultDate,
    reportedBy: record.reportedBy, comment: record.comment || ''
  };
  // Expansion term: the analyte filter, or the test filter when it
  // names an analyte inside the panel rather than the panel itself
  // (typing "Urine Culture" in the Test box must list urine cultures
  // ordered inside a microbiology panel, not only standalone orders).
  const term = filters.analyte ||
    (filters.test && record.category === 'lab' &&
     !textMatches(filters.test, [record.test, record.testCode]) &&
     record.analyteEntries.some(e =>
       textMatches(filters.test, [e.analyte, e.analyteCode]))
      ? filters.test : '');
  if (!term) {
    return [Object.assign({}, common, {
      id: record.recordId,
      analyte: null, analyteCode: '',
      result: record.result, value: record.result,
      unit: '', flag: record.flag, referenceRange: ''
    })];
  }
  if (record.category !== 'lab') return [];
  const matching = record.analyteEntries.filter(e =>
    textMatches(term, [e.analyte, e.analyteCode]));
  if (matching.length) {
    return matching.map(e => Object.assign({}, common, {
      id: record.recordId + ':' + norm(e.analyte).replace(/\s+/g, '-'),
      analyte: e.analyte, analyteCode: e.analyteCode,
      result: e.result, value: e.value, unit: e.unit,
      flag: e.flag, referenceRange: e.referenceRange
    }));
  }
  // The test itself is the analyte asked for (Urine Culture ordered as
  // a standalone test, possibly with organism/sensitivity result keys).
  if (textMatches(term, [record.test, record.testCode])) {
    return [Object.assign({}, common, {
      id: record.recordId + ':' + norm(record.test).replace(/\s+/g, '-'),
      analyte: record.test, analyteCode: record.testCode || '',
      result: record.result, value: record.result,
      unit: '', flag: record.flag, referenceRange: ''
    })];
  }
  return [];
}

function rowMatchesQ(row, q) {
  if (!q) return true;
  return textMatches(q, [
    row.patientName, row.patientId, row.visitId, row.test, row.analyte,
    row.result, row.comment, row.doctor, row.department, row.specimenId,
    row.accessionNumber, row.status, row.resultStatus
  ]);
}

function buildSummary(records, rows, filters) {
  const summary = {
    total: rows.length,
    lab: 0, xray: 0, scan: 0,
    patients: new Set(rows.map(r => r.patientId)).size,
    visits: new Set(rows.map(r => r.visitId)).size,
    byTest: [], byAnalyte: [], byDoctor: [], byStatus: [], byDepartment: []
  };
  rows.forEach(r => { summary[r.category]++; });

  const bump = (map, key, seed) => {
    if (!map.has(key)) map.set(key, Object.assign({ count: 0 }, seed));
    const bucket = map.get(key);
    bucket.count++;
    return bucket;
  };
  const byTest = new Map(), byDoctor = new Map(),
    byStatus = new Map(), byDepartment = new Map(), byAnalyte = new Map();
  rows.forEach(r => {
    bump(byTest, r.category + '|' + norm(r.test),
      { test: r.test, category: r.category, department: r.department });
    const doc = bump(byDoctor, r.doctorId,
      { doctorId: r.doctorId, doctor: r.doctor, lab: 0, xray: 0, scan: 0 });
    doc[r.category]++;
    bump(byStatus, norm(r.resultStatus || r.status),
      { status: r.resultStatus || r.status || 'Unknown' });
    bump(byDepartment, norm(r.department), { department: r.department });
  });
  if (filters.analyte) {
    rows.forEach(r => bump(byAnalyte,
      norm(r.analyte) + '|' + norm(r.test),
      { analyte: r.analyte, test: r.test }));
  } else {
    // Analyte quantities across the filtered lab orders (panel
    // definitions merged with result keys). This is an occurrence
    // count: its sum can exceed the order total.
    records.filter(r => r.category === 'lab').forEach(r => {
      r.analyteEntries.forEach(e => bump(byAnalyte,
        norm(e.analyte) + '|' + norm(r.test),
        { analyte: e.analyte, test: r.test }));
    });
  }
  const sorted = map => Array.from(map.values())
    .sort((a, b) => b.count - a.count ||
      String(a.test || a.analyte || a.doctor || a.status || a.department)
        .localeCompare(String(b.test || b.analyte || b.doctor || b.status || b.department)));
  summary.byTest = sorted(byTest);
  summary.byAnalyte = sorted(byAnalyte);
  summary.byDoctor = sorted(byDoctor);
  summary.byStatus = sorted(byStatus);
  summary.byDepartment = sorted(byDepartment);
  return summary;
}

async function queryReports(filters, opts) {
  const { records } = await loadRecords({ from: filters.from, to: filters.to });
  const matchedRecords = records.filter(r =>
    r.date >= filters.from && r.date <= filters.to && recordMatches(r, filters));
  let rows = [];
  matchedRecords.forEach(r => { rows = rows.concat(expandRecord(r, filters)); });
  rows = rows.filter(r => rowMatchesQ(r, filters.q));
  // When q narrows rows, analyte occurrence counts follow the rows the
  // admin actually sees; otherwise they cover every filtered order.
  const summaryRecords = filters.q
    ? matchedRecords.filter(r => rows.some(row => row.recordId === r.recordId))
    : matchedRecords;
  rows.sort((a, b) =>
    String(b.datetime).localeCompare(String(a.datetime)) ||
    a.patientName.localeCompare(b.patientName) ||
    a.test.localeCompare(b.test) ||
    String(a.analyte || '').localeCompare(String(b.analyte || '')));
  const summary = buildSummary(summaryRecords, rows, filters);
  const limit = opts && opts.exportLimit ? EXPORT_LIMIT : filters.limit;
  const offset = opts && opts.exportLimit ? 0 : filters.offset;
  return {
    filters,
    countBasis: (filters.analyte || rows.some(r => r.analyte))
      ? 'Matching analyte occurrences (panel definitions + result entries; ' +
        'a test named like the analyte, e.g. Urine Culture, counts too). ' +
        'Cancelled work excluded unless status=Cancelled.'
      : 'One count per lab order / X-ray / scan requested in the period ' +
        '(an imaging study and its order count once). byAnalyte counts ' +
        'analyte occurrences inside those lab orders. Cancelled work ' +
        'excluded unless status=Cancelled.',
    summary,
    totalRows: rows.length,
    limit, offset,
    truncated: offset + limit < rows.length,
    rows: rows.slice(offset, offset + limit)
  };
}

async function reportOptions() {
  const { records, panels, referring, staffDoctors } = await loadRecords(null);
  const tests = new Map();
  const analytes = new Map();
  const departments = new Set();
  const statuses = new Set([
    'Pending', 'Awaiting Specimen', 'Preliminary', 'Awaiting Validation',
    'Validated', 'Rejected', 'Completed', 'Requested', 'In Progress',
    'Acquired', 'With Radiologist', 'Reported', 'Verified', 'Released',
    'Amended', 'Cancelled'
  ]);
  const addAnalyte = (name, code, test, department) => {
    const key = norm(name);
    if (!key) return;
    if (!analytes.has(key)) {
      analytes.set(key, { analyte: name, code: code || '', tests: new Set(), department });
    }
    const entry = analytes.get(key);
    if (test) entry.tests.add(test);
    if (!entry.code && code) entry.code = code;
  };
  panels.forEach(panel => {
    departments.add(panel.department);
    const key = 'lab|' + norm(panel.name);
    if (!tests.has(key)) {
      tests.set(key, {
        test: panel.name, code: panel.code || '', category: 'lab',
        department: panel.department,
        analytes: panel.tests.map(t => clip(t && t.name, 160)).filter(Boolean)
      });
    }
    panel.tests.forEach(t => addAnalyte(
      clip(t && t.name, 160), clip(t && t.code, 60), panel.name, panel.department));
    // A standalone test (Urine Culture) is also a valid analyte search.
    addAnalyte(panel.name, panel.code || '', panel.name, panel.department);
  });
  const doctors = new Map();
  referring.forEach(d => doctors.set(String(d.id), {
    doctorId: String(d.id), doctor: d.name,
    phone: d.phone || '', location: d.location || '',
    active: d.active !== 0 && d.active !== false, source: 'referring'
  }));
  staffDoctors.forEach(d => {
    if (!doctors.has(String(d.id))) {
      doctors.set(String(d.id), {
        doctorId: String(d.id), doctor: d.name, source: 'staff'
      });
    }
  });
  records.forEach(r => {
    departments.add(r.department);
    if (r.status) statuses.add(r.status);
    if (r.resultStatus) statuses.add(r.resultStatus);
    const key = r.category + '|' + norm(r.test);
    if (!tests.has(key)) {
      tests.set(key, {
        test: r.test, code: r.testCode || '', category: r.category,
        department: r.department,
        analytes: r.analyteEntries.map(e => e.analyte)
      });
    } else if (r.analyteEntries.length) {
      const entry = tests.get(key);
      r.analyteEntries.forEach(e => {
        if (!entry.analytes.includes(e.analyte)) entry.analytes.push(e.analyte);
      });
    }
    r.analyteEntries.forEach(e =>
      addAnalyte(e.analyte, e.analyteCode, r.test, r.department));
    if (r.category === 'lab') addAnalyte(r.test, r.testCode, r.test, r.department);
    if (!doctors.has(r.doctorId)) {
      doctors.set(r.doctorId, { doctorId: r.doctorId, doctor: r.doctor, source: 'observed' });
    }
  });
  const byName = (a, b) => String(a.test || a.analyte || a.doctor || a)
    .localeCompare(String(b.test || b.analyte || b.doctor || b));
  return {
    categories: CATEGORIES,
    departments: Array.from(departments).filter(Boolean).sort(),
    tests: Array.from(tests.values()).sort(byName).map(t => Object.assign({}, t, {
      name: t.test, label: t.test, value: t.test
    })),
    analytes: Array.from(analytes.values()).map(a => ({
      analyte: a.analyte, name: a.analyte, label: a.analyte, value: a.analyte,
      code: a.code,
      tests: Array.from(a.tests).sort(), department: a.department
    })).sort(byName),
    doctors: Array.from(doctors.values()).sort(byName).map(d => Object.assign({}, d, {
      id: d.doctorId, name: d.doctor, label: d.doctor, value: d.doctor
    })),
    statuses: Array.from(statuses).filter(Boolean).sort()
  };
}

module.exports = {
  parseFilters, queryReports, reportOptions,
  CATEGORIES, MAX_LIMIT, EXPORT_LIMIT,
  _internals: { norm, textMatches, isRealDay, analyteEntriesFor, expandRecord }
};
