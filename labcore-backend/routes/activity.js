// routes/activity.js
// Lab-and-scan activity for the front desk: what just happened, what is ready to hand over,
// and what needs the receptionist's attention. Read-only; built from the audit log and live tables.
const express = require('express');
const db = require('../db');
const { requestingDoctorName } = require('../utils/encounter-status');
const { requireAuth, requireRole } = require('../middleware/auth');
const imagingSync = require('../utils/imaging-sync');
const { buildNeedsAttention } = require('../utils/needs-attention');
const departments = require('../utils/departments');
const professionalTitle = require('../utils/professional-title');

const router = express.Router();
router.use(requireAuth, requireRole('admin', 'scientist', 'receptionist', 'nurse', 'billing', 'radiographer', 'radiologist', 'sonographer', 'doctor'));

const FEED_EVENTS = [
  'lab.result.preliminary', 'lab.result.submitted', 'lab.result.validated', 'lab.result.rejected',
  'lab.result.amendment.started', 'specimen.received', 'specimen.status.changed',
  'imaging.study.created', 'imaging.study.status_changed',
  'report.qr_link_created', 'report.delivery_link_created'
];

const MODALITY = { XR: 'X-Ray', US: 'Ultrasound', CT: 'CT', MRI: 'MRI', MG: 'Mammogram', FL: 'Fluoroscopy' };
function studyName(modality, desc) { return [MODALITY[modality] || modality || '', desc || ''].join(' ').trim(); }
function first(name) { return String(name || 'Someone').trim().split(/\s+/)[0]; }
function parse(json) { try { return json ? JSON.parse(json) : null; } catch (e) { return null; } }
function owner(name) { const f = first(name); return f + (/s$/i.test(f) ? "'" : "'s"); }

function describe(r) {
  const who = first(r.by_name);
  const patient = r.patient_name || r.patient_id || 'a patient';
  const after = parse(r.after_json) || {};
  const test = r.panel || r.test || 'a test';
  switch (r.event) {
    case 'lab.result.preliminary':
      return { icon: 'entered', tone: 'info', text: `${who} entered ${test} results for ${patient}`, sub: 'Waiting for review', link: 'result-entry.html' };
    case 'lab.result.submitted':
      return { icon: 'entered', tone: 'info', text: `${who} submitted ${test} for ${patient}`, sub: 'Waiting for validation', link: 'result-entry.html' };
    case 'lab.result.validated': {
      const by = after.enteredBy && after.enteredBy !== r.by_name ? `${who} validated ${owner(after.enteredBy)} ${test} result for ${patient}` : `${who} validated ${test} for ${patient}`;
      return { icon: 'validated', tone: 'good', text: by, sub: 'Result is ready for print or sending', link: 'results-ready.html' };
    }
    case 'lab.result.rejected':
      return { icon: 'rejected', tone: 'warn', text: `${who} sent ${test} for ${patient} back for correction`, sub: after.rejectReason || '', link: 'result-entry.html' };
    case 'lab.result.amendment.started':
      return { icon: 'rejected', tone: 'warn', text: `${who} is amending ${test} for ${patient}`, sub: 'Do not release the old result', link: 'result-entry.html' };
    case 'specimen.received':
      return { icon: 'specimen', tone: 'info', text: `${who} registered a specimen for ${patient}`, sub: r.note || '', link: 'specimen-tracking.html' };
    case 'specimen.status.changed': {
      const st = after.status || '';
      const verb = { processing: 'is processing', completed: 'finished testing', dispatched: 'released the report for', rejected: 'rejected the specimen of' }[st] || 'updated the specimen of';
      const auto = /^Auto:/.test(r.note || '');
      return { icon: 'specimen', tone: st === 'rejected' ? 'bad' : st === 'completed' ? 'good' : 'info',
        text: auto ? `${patient}: specimen ${st}` : `${who} ${verb} ${patient}`.replace('is processing ' + patient, 'started processing ' + patient),
        sub: (r.note || '').replace(/^Auto: /, ''), link: 'specimen-tracking.html' };
    }
    case 'imaging.study.created':
      return { icon: 'scan', tone: 'info', text: `${who} requested ${r.study || 'a scan'} for ${patient}`, sub: '', link: 'imaging-worklist.html' };
    case 'imaging.study.status_changed': {
      const st = after.status || '';
      const study = r.study || 'scan';
      const map = {
        'In Progress': [`${who} started the ${study} for ${patient}`, 'info', ''],
        'Acquired': [`${who} completed the ${study} scan for ${patient}`, 'good', 'Images taken, waiting for the report'],
        'With Radiologist': [`${study} for ${patient} is with the radiologist`, 'info', ''],
        'Reported': [`${who} reported the ${study} for ${patient}`, 'good', 'Waiting for verification'],
        'Verified': [`${who} verified the ${study} report for ${patient}`, 'good', 'Ready for print or sending'],
        'Released': [`${who} released the ${study} report for ${patient}`, 'good', 'Ready for print or sending'],
        'Cancelled': [`${study} for ${patient} was cancelled`, 'bad', r.note || '']
      };
      const m = map[st] || [`${who} updated the ${study} for ${patient}`, 'info', ''];
      return { icon: 'scan', tone: m[1], text: m[0], sub: m[2], link: 'imaging-worklist.html' };
    }
    case 'report.qr_link_created':
      return { icon: 'sent', tone: 'good', text: `${who} printed the report for ${patient}`, sub: '', link: 'results-ready.html' };
    case 'report.delivery_link_created':
      return { icon: 'sent', tone: 'good', text: `${who} sent the report to ${patient}`, sub: '', link: 'results-ready.html' };
  }
  return { icon: 'info', tone: 'info', text: `${who}: ${r.event}`, sub: '', link: '' };
}

router.get('/overview', requireRole('admin', 'scientist', 'receptionist', 'nurse'), async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 40, 100);
  const since = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);

  /* ---- feed ---- */
  const ph = FEED_EVENTS.map(() => '?').join(',');
  const rows = await db.prepare(`
    SELECT a.*, COALESCE(p.full_name, NULLIF(a.patient_name, '')) AS patient_name_x,
           (SELECT i.study_description FROM imaging_studies i WHERE i.id = a.entity_id AND a.entity = 'imaging_study') AS study
    FROM audit_log a LEFT JOIN patients p ON p.id = a.patient_id
    WHERE a.event IN (${ph}) AND a.at >= ?
    ORDER BY a.at DESC LIMIT ?
  `).all(...FEED_EVENTS, since, limit * 2);
  const feed = [];
  const seen = new Set();
  for (const r of rows) {
    r.patient_name = r.patient_name_x;
    // automatic specimen updates would just repeat the result / report lines already shown
    if (r.event === 'specimen.status.changed' && /^Auto:/.test(r.note || '')) continue;
    const d = describe(r);
    // collapse bursts of identical lines (e.g. several tests saved together)
    const key = r.event + '|' + d.text;
    if (seen.has(key)) continue;
    seen.add(key);
    feed.push({ at: r.at, by: r.by_name, patientId: r.patient_id, visitId: r.visit_id, ...d });
    if (feed.length >= limit) break;
  }

  /* ---- ready to hand over (validated, nothing printed or sent since) ---- */
  const labRows = await db.prepare(`
    SELECT o.encounter_id AS visit_id, o.patient_id, p.full_name, o.item, o.validated_at, o.validated_by, o.data_json
    FROM orders o JOIN patients p ON p.id = o.patient_id
    WHERE o.type = 'Laboratory' AND o.result_status = 'Validated' AND o.validated_at >= ?
    ORDER BY o.validated_at DESC LIMIT 300
  `).all(new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString());
  const titleIndex = await professionalTitle.loadStaffTitleIndex(db);
  labRows.forEach(r => {
    const data = parse(r.data_json) || {};
    const validator = professionalTitle.enrichValidatorTitle({
      validatedBy: r.validated_by,
      validatedById: data.validatedById || null,
      validatedByTitle: data.validatedByTitle === undefined ? null : data.validatedByTitle,
      validatedByDisplay: data.validatedByDisplay || null
    }, titleIndex);
    r.validated_by_display = validator.validatedByDisplay;
    r.validated_by_title = validator.validatedByTitle;
  });
  const byVisit = new Map();
  for (const r of labRows) {
    let g = byVisit.get(r.visit_id);
    if (!g) { g = { visit_id: r.visit_id, patient_id: r.patient_id, full_name: r.full_name, validated_at: r.validated_at, validated_by: r.validated_by, validated_by_display: r.validated_by_display, validated_by_title: r.validated_by_title, tests: [] }; byVisit.set(r.visit_id, g); }
    if (r.item) g.tests.push(r.item);
  }
  const lab = Array.from(byVisit.values()).slice(0, 60);
  const scans = await db.prepare(`
    SELECT i.id AS study_id, i.visit_id, i.patient_id, p.full_name, COALESCE(r.signed_at, i.verified_at, i.updated_at) AS at,
           i.modality, i.study_description, i.accession_number, i.status,
           COALESCE(r.signed_by_name, i.verified_by_name, i.reported_by_name) AS by_name,
           r.version AS report_version, r.amended_reason,
           (SELECT COUNT(*) FROM imaging_files f WHERE f.study_id = i.id AND f.category = 'image') +
           (SELECT COUNT(*) FROM dicom_instances d WHERE d.study_id = i.id) AS image_count
    FROM imaging_studies i JOIN patients p ON p.id = i.patient_id
    JOIN imaging_reports r ON r.study_id = i.id AND r.is_current = 1 AND r.signed_at IS NOT NULL
    WHERE COALESCE(r.signed_at, i.verified_at, i.updated_at) >= ?
    ORDER BY at DESC LIMIT 60
  `).all(new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString());

  const lastDelivery = db.prepare('SELECT MAX(created_at) AS at FROM deliveries WHERE visit_id = ? AND revoked = 0');
  const ready = [];
  for (const r of lab) {
    const d = await lastDelivery.get(r.visit_id);
    if (d && d.at && d.at >= r.validated_at) continue;
    ready.push({ kind: 'lab', visitId: r.visit_id, patientId: r.patient_id, patient: r.full_name,
      items: r.tests, at: r.validated_at, by: r.validated_by, byDisplay: r.validated_by_display || r.validated_by });
  }
  for (const r of scans) {
    const d = await lastDelivery.get(r.visit_id);
    if (d && d.at && d.at >= r.at) continue;
    const label = studyName(r.modality, r.study_description);
    const existing = ready.find(x => x.kind === 'scan' && x.visitId === r.visit_id);
    if (existing) { existing.items.push(label); continue; }
    ready.push({ kind: 'scan', visitId: r.visit_id, studyId: r.study_id, patientId: r.patient_id, patient: r.full_name,
      items: [label], at: r.at, by: r.by_name });
  }
  ready.sort((a, b) => String(b.at).localeCompare(String(a.at)));

  /* ---- numbers ---- */
  const one = async (sql, ...a) => Number((await db.prepare(sql).get(...a) || {}).n || 0);
  const specimenNow = `(SELECT e.status FROM specimen_events e WHERE e.specimen_id = s.specimen_id ORDER BY e.at DESC, e.id DESC LIMIT 1)`;
  // v8.9.9: count from orders/encounters (live tables). The specimens
  // table is only populated by the specimen-tracking route, so counts
  // from it showed zero for normal registration/specimen flows.
  const summary = {
    waitingForLab: await one(`SELECT COUNT(*) AS n FROM orders WHERE type='Laboratory'
      AND deleted_at IS NULL AND specimen_id IS NOT NULL
      AND (result_status IS NULL OR result_status IN ('','Pending','Specimen Received'))`),
    inTesting: await one(`SELECT COUNT(*) AS n FROM orders WHERE type='Laboratory'
      AND deleted_at IS NULL AND result_status = 'Preliminary'`),
    awaitingValidation: await one(`SELECT COUNT(*) AS n FROM orders WHERE type='Laboratory' AND deleted_at IS NULL AND result_status IN ('Preliminary','Awaiting Validation')`),
    scansInProgress: await one(`SELECT COUNT(*) AS n FROM imaging_studies WHERE status IN ('Requested','In Progress','Acquired','With Radiologist','Reported')`),
    readyToHandOver: ready.length,
    releasedToday: await one(`SELECT COUNT(*) AS n FROM deliveries WHERE created_at >= ? AND revoked = 0`, startOfDay.toISOString()),
    registeredToday: await one(`SELECT COUNT(*) AS n FROM encounters WHERE created_at >= ? AND deleted_at IS NULL`, startOfDay.toISOString())
  };

  /* ---- needs the front desk (recollect, corrections) ---- */
  const attention = [];
  const rejected = await db.prepare(`
    SELECT s.specimen_id, s.patient_name, s.patient_id, s.visit_id, s.specimen_type, s.tests, e.at, e.by_name, e.note
    FROM specimens s JOIN specimen_events e ON e.specimen_id = s.specimen_id
    WHERE e.status = 'rejected' AND e.at >= ?
      AND e.id = (SELECT e2.id FROM specimen_events e2 WHERE e2.specimen_id = s.specimen_id ORDER BY e2.at DESC, e2.id DESC LIMIT 1)
    ORDER BY e.at DESC LIMIT 20
  `).all(since);
  rejected.forEach(r => attention.push({
    tone: 'bad', title: `Recollect specimen: ${r.patient_name || r.patient_id}`,
    text: `${r.specimen_type || 'Specimen'} rejected by ${first(r.by_name)}${r.note ? ' - ' + r.note : ''}`,
    at: r.at, link: 'specimen-tracking.html', visitId: r.visit_id
  }));

  res.json({ summary, feed, ready: ready.slice(0, 30), attention, generatedAt: new Date().toISOString() });
});



/* =====================================================================
   RESULTS: every validated lab result and verified scan report, with whether it
   has been handed over yet. Read-only. GET /api/activity/results
     ?status=ready|released|all  &q=search  &days=1..90
   ===================================================================== */
router.get('/results', requireRole('admin', 'scientist', 'receptionist', 'nurse'), async (req, res) => {
  const status = ['ready', 'released', 'all'].includes(req.query.status) ? req.query.status : 'ready';
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
  const q = String(req.query.q || '').trim().toLowerCase();
  const since = new Date(Date.now() - days * 86400000).toISOString();

  const labRows = await db.prepare(`
    SELECT o.encounter_id AS visit_id, o.patient_id, p.full_name, o.item, o.validated_at, o.validated_by, o.entered_by, o.data_json
    FROM orders o JOIN patients p ON p.id = o.patient_id
    WHERE o.type = 'Laboratory' AND o.result_status = 'Validated' AND o.validated_at >= ?
    ORDER BY o.validated_at DESC LIMIT 1500
  `).all(since);
  const scanRows = await db.prepare(`
    SELECT i.id AS study_id, i.visit_id, i.patient_id, p.full_name, i.modality, i.study_description,
           i.accession_number, i.status,
           COALESCE(r.signed_at, i.verified_at, i.updated_at) AS at,
           COALESCE(r.signed_by_name, i.verified_by_name, i.reported_by_name) AS by_name,
           r.version AS report_version, r.amended_reason
    FROM imaging_studies i JOIN patients p ON p.id = i.patient_id
    JOIN imaging_reports r ON r.study_id = i.id AND r.is_current = 1 AND r.signed_at IS NOT NULL
    WHERE COALESCE(r.signed_at, i.verified_at, i.updated_at) >= ?
    ORDER BY at DESC LIMIT 500
  `).all(since);

  const titleIndex = await professionalTitle.loadStaffTitleIndex(db);
  labRows.forEach(r => {
    const data = parse(r.data_json) || {};
    const validator = professionalTitle.enrichValidatorTitle({
      validatedBy: r.validated_by,
      validatedById: data.validatedById || null,
      validatedByTitle: data.validatedByTitle === undefined ? null : data.validatedByTitle,
      validatedByDisplay: data.validatedByDisplay || null
    }, titleIndex);
    r.validated_by_display = validator.validatedByDisplay;
    r.validated_by_title = validator.validatedByTitle;
  });
  const groups = new Map();
  for (const r of labRows) {
    const key = 'lab|' + r.visit_id;
    let g = groups.get(key);
    if (!g) { g = { kind: 'lab', visitId: r.visit_id, patientId: r.patient_id, patient: r.full_name, items: [], at: r.validated_at, by: r.validated_by, byDisplay: r.validated_by_display || r.validated_by, enteredBy: r.entered_by }; groups.set(key, g); }
    if (r.item) g.items.push(r.item);
  }
  for (const r of scanRows) {
    groups.set('scan|' + r.study_id, { kind: 'scan', visitId: r.visit_id, patientId: r.patient_id, patient: r.full_name,
      studyId: r.study_id, items: [studyName(r.modality, r.study_description)], at: r.at, by: r.by_name,
      accessionNumber: r.accession_number || null,
      imageCount: Number(r.image_count || 0), status: r.status,
      lifecycleStatus: r.amended_reason && Number(r.report_version) > 1 ? 'amended' : 'signed',
      reportState: { state: r.amended_reason && Number(r.report_version) > 1 ? 'amended' : 'signed',
        version: Number(r.report_version), signedAt: r.at, signedByName: r.by_name } });
  }

  const lastDelivery = db.prepare('SELECT created_at, channel FROM deliveries WHERE visit_id = ? AND revoked = 0 ORDER BY created_at DESC LIMIT 1');
  const contacts = new Map();
  const patientRow = db.prepare('SELECT data_json FROM patients WHERE id = ?');
  const out = [];
  for (const g of groups.values()) {
    const d = await lastDelivery.get(g.visitId);
    g.released = !!(d && d.created_at && d.created_at >= g.at);
    g.releasedAt = g.released ? d.created_at : null;
    g.releasedHow = g.released ? d.channel : null;
    if (status === 'ready' && g.released) continue;
    if (status === 'released' && !g.released) continue;
    if (q && !(String(g.patient).toLowerCase().includes(q) || String(g.patientId).toLowerCase().includes(q) || String(g.visitId).toLowerCase().includes(q) || g.items.join(' ').toLowerCase().includes(q))) continue;
    if (!contacts.has(g.patientId)) {
      let pt = {}; try { const r = await patientRow.get(g.patientId); pt = JSON.parse((r && r.data_json) || '{}'); } catch (e) {}
      contacts.set(g.patientId, { mobile: pt.mobile || '', email: pt.email || '' });
    }
    Object.assign(g, contacts.get(g.patientId));
    out.push(g);
  }
  out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  res.json({ status, days, count: out.length, results: out.slice(0, 200) });
});

/* Read-only copy of a finished scan report, for the front desk to read and print.
   Only studies whose report has been verified are returned. */
router.get('/scan/:id', requireRole('admin', 'scientist', 'receptionist', 'nurse', 'radiographer', 'radiologist', 'sonographer', 'doctor'), async (req, res) => {
  const s = await db.prepare(
    'SELECT s.*, p.full_name AS patient_name, p.dob, p.sex, e.consultant, e.data_json AS encounter_data FROM imaging_studies s ' +
    'LEFT JOIN patients p ON p.id = s.patient_id LEFT JOIN encounters e ON e.visit_id = s.visit_id WHERE s.id = ?'
  ).get(req.params.id);
  if (!s) return res.status(404).json({ error: 'not_found' });
  const r = await db.prepare('SELECT * FROM imaging_reports WHERE study_id = ? AND is_current = 1 ORDER BY version DESC').get(s.id);
  if (!r) return res.status(404).json({ error: 'no_report' });
  // Report Centre shows the signed truth only — a draft is never final.
  if (!r.signed_at) return res.status(409).json({ error: 'not_ready',
    message: 'This scan report is not signed yet.', lifecycleStatus: 'reporting',
    reportState: imagingSync.reportStateOf(r) });
  const sync = (await imagingSync.syncForStudies([s], { includeGallery: false })).get(s.id);
  res.json({
    study: { id: s.id, patientId: s.patient_id, patientName: s.patient_name, visitId: s.visit_id, modality: s.modality, bodyPart: s.body_part,
      studyDescription: s.study_description, status: s.status, dob: s.dob || null, sex: s.sex || null, accessionNumber: s.accession_number || null, performedByName: s.performed_by_name, performedAt: s.performed_at, consultant: requestingDoctorName({ consultant: s.consultant, data_json: s.encounter_data }), requestingDoctor: requestingDoctorName({ consultant: s.consultant, data_json: s.encounter_data }),
      reportedByName: s.reported_by_name, reportedAt: s.reported_at, verifiedByName: s.verified_by_name, verifiedAt: s.verified_at, createdAt: s.created_at,
      lifecycleStatus: sync.lifecycleStatus, lifecycleLabel: sync.lifecycleLabel,
      counts: sync.counts, imageCount: sync.imageCount, reportState: sync.reportState,
      ...imagingSync.assignmentFields(s),
      submittedByName: s.submitted_by_name || null, submittedAt: s.submitted_at || null },
    report: { id: r.id, version: r.version, clinicalHistory: r.clinical_history, technique: r.technique, findings: r.findings, impression: r.impression,
      recommendation: r.recommendation, richHtml: r.rich_html || null, richText: r.rich_text || null, criticalFlag: !!r.critical_flag, writtenByName: r.written_by_name, writtenAt: r.written_at,
      signedByName: r.signed_by_name, signedAt: r.signed_at, isCurrent: !!r.is_current, amendedReason: r.amended_reason,
      state: imagingSync.reportStateOf(r).state },
    lifecycleStatus: sync.lifecycleStatus, reportState: sync.reportState, counts: sync.counts
  });
});

/* =====================================================================
   MONEY: bills, payments and balances for the front desk
   GET /api/activity/money?period=today|week|month
   Bills come from each visit's billing lines; money received comes from the
   payments ledger (successful payments only), so it matches the receipts.
   ===================================================================== */
function serviceKey(svc) {
  const t = String(svc || '').toLowerCase();
  if (t.includes('lab')) return 'lab';
  if (t.includes('radio') || t.includes('x-ray') || t.includes('xray') || t.includes('sono') || t.includes('ultra') || t.includes('imaging') || t.includes('scan')) return 'scan';
  return 'other';
}
/* v8.9.12: bucket each billing LINE by its own category/department, not the
   whole encounter by enc.service (which put lab/scan bills under Other). */
function lineKey(line, enc) {
  const cat = String(line.category || line.department || line.dept || '').toLowerCase();
  const key = String(line.key || line.id || line.sourceKey || '').toLowerCase();
  if (cat === 'labtests' || cat.includes('lab') || cat.includes('haemat') || cat.includes('hemat') || cat.includes('micro') || cat.includes('chem') || cat.includes('serolog') || key.startsWith('order:') || key.startsWith('lab')) return 'lab';
  if (cat === 'imaging' || cat.includes('radio') || cat.includes('sono') || cat.includes('x-ray') || cat.includes('xray') || cat.includes('ultra') || cat.includes('scan') || key.startsWith('imaging')) return 'scan';
  if (cat) return 'other';
  return serviceKey(enc && enc.service);
}
function dayKey(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function periodRange(period) {
  const now = new Date();
  const from = new Date(now); from.setHours(0, 0, 0, 0);
  let label = 'Today';
  if (period === 'week') { from.setDate(from.getDate() - ((from.getDay() + 6) % 7)); label = 'This week'; }
  if (period === 'month') { from.setDate(1); label = 'This month'; }
  return { from, to: now, label };
}

router.get('/money', requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  if (req.user.role === 'receptionist' && !(await require('../middleware/money-policy').receptionSeesMoney())) {
    return res.status(403).json({ error: 'financial_access_restricted', message: 'Billing and amounts are not available to your role.' });
  }
  const period = ['today', 'week', 'month'].includes(req.query.period) ? req.query.period : 'today';
  const range = periodRange(period);
  const fromDay = dayKey(range.from);
  const toDay = dayKey(range.to);
  const fromIso = range.from.toISOString();

  /* ---- bills ---- */
  const patients = await db.prepare('SELECT id, full_name, data_json FROM patients').all();
  const billed = { total: 0, paid: 0, count: 0, lab: 0, scan: 0, other: 0, unpriced: 0,
    radiography: 0, sonography: 0 };
  const billedByDept = {};
  const outstanding = [];
  let outstandingTotal = 0;
  for (const row of patients) {
    let pt; try { pt = JSON.parse(row.data_json || '{}'); } catch (e) { continue; }
    for (const enc of (pt.encounters || [])) {
      if (enc.deleted_at) continue;
      const lines = enc.billing || [];
      let total = 0, missing = 0;
      for (const l of lines) { const n = Number(l.amount); if (Number.isFinite(n)) total += n; else missing++; }
      if (!total && Number(enc.totalAmount)) total = Number(enc.totalAmount);
      const paid = Number(enc.amountPaid) || 0;
      const day = String(enc.date || enc.created_at || enc.createdAt || '').slice(0, 10);
      if (day && day >= fromDay && day <= toDay && (lines.length || total)) {
        billed.total += total; billed.paid += Math.min(paid, total); billed.count++; billed.unpriced += missing;
        let bucketed = 0;
        for (const l of lines) {
          const n = Number(l.amount);
          if (!Number.isFinite(n)) continue;
          billed[lineKey(l, enc)] += n; bucketed += n;
          // v8.9.16: every department, Radiography/Sonography split.
          const dept = departments.lineDepartment(l, enc, null);
          billedByDept[dept] = (billedByDept[dept] || 0) + n;
          if (dept === 'Radiography') billed.radiography += n;
          if (dept === 'Sonography') billed.sonography += n;
        }
        if (total > bucketed) {
          billed[serviceKey(enc.service)] += (total - bucketed);
          const dept = departments.lineDepartment(
            { item: enc.service || '' }, enc, null);
          billedByDept[dept] = (billedByDept[dept] || 0) + (total - bucketed);
        }
      }
      const bal = Math.max(0, total - paid);
      if (bal > 0.004 && lines.length) {
        outstandingTotal += bal;
        const days = day ? Math.max(0, Math.floor((Date.now() - Date.parse(day)) / 86400000)) : 0;
        outstanding.push({ patientId: row.id, patient: row.full_name || pt.fullName || row.id, visitId: enc.visitId, date: day,
          total, paid, balance: bal, days, status: paid > 0 ? 'Part paid' : 'Unpaid' });
      }
    }
  }
  outstanding.sort((a, b) => b.days - a.days || b.balance - a.balance);

  /* ---- money received (ledger) ---- */
  const ledger = await db.prepare(`
    SELECT bp.method, bp.amount, bp.received_by, bp.visit_id, bp.patient_id, COALESCE(bp.received_at, bp.created_at) AS at, p.full_name
    FROM billing_payments bp LEFT JOIN patients p ON p.id = bp.patient_id
    WHERE bp.status = 'successful' AND COALESCE(bp.received_at, bp.created_at) >= ?
    ORDER BY at DESC LIMIT 2000
  `).all(new Date(Math.min(range.from.getTime(), Date.now() - 8 * 86400000)).toISOString());
  const methods = {};
  const trend = {};
  for (let i = 6; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); trend[dayKey(d)] = 0; }
  let received = 0, receivedCount = 0;
  for (const r of ledger) {
    const at = new Date(r.at);
    const k = dayKey(at);
    if (k in trend) trend[k] += Number(r.amount) || 0;
    if (r.at >= fromIso) {
      received += Number(r.amount) || 0; receivedCount++;
      methods[r.method] = (methods[r.method] || 0) + (Number(r.amount) || 0);
    }
  }
  const recent = ledger.slice(0, 8).map(r => ({ at: r.at, patient: r.full_name || r.patient_id, amount: Number(r.amount) || 0,
    method: r.method, by: r.received_by, visitId: r.visit_id }));

  /* ---- waiting to be confirmed ---- */
  const pendingTransfers = await db.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS amt FROM billing_payments WHERE status = 'pending' AND method = 'Bank transfer'"
  ).get();
  const openClaims = await db.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS amt FROM insurance_claims WHERE status IN ('submitted','pending','queried')"
  ).get();

  res.json({
    period, label: range.label,
    billed: { total: billed.total, count: billed.count, paid: billed.paid, unpaid: Math.max(0, billed.total - billed.paid),
      lab: billed.lab, scan: billed.scan, other: billed.other, unpriced: billed.unpriced,
      radiography: billed.radiography, sonography: billed.sonography,
      byDepartment: Object.entries(billedByDept)
        .map(([department, amount]) => ({ department, amount }))
        .sort((a, b) => b.amount - a.amount) },
    received: { total: received, count: receivedCount, byMethod: Object.entries(methods).map(([method, amount]) => ({ method, amount })).sort((a, b) => b.amount - a.amount) },
    outstanding: { total: outstandingTotal, count: outstanding.length, top: outstanding.slice(0, 8) },
    waiting: { transfers: { count: pendingTransfers.n || 0, amount: pendingTransfers.amt || 0 }, claims: { count: openClaims.n || 0, amount: openClaims.amt || 0 } },
    trend: Object.entries(trend).map(([day, amount]) => ({ day, amount })),
    recent, generatedAt: new Date().toISOString()
  });
});

/* v8.9.15: dashboard "Needs attention" aging queue, filtered to the
   caller's effective roles (custom roles included) server-side. */
router.get('/needs-attention', async (req, res) => {
  res.json(await buildNeedsAttention(req.user));
});

module.exports = router;
