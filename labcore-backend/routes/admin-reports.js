// routes/admin-reports.js — v8.9.12 admin retrieval API.
// Mounted at /api/admin-reports.
//
//   GET /options  pick-lists: categories, departments, tests (with
//                 their analytes), analytes, requesting doctors, statuses
//   GET /query    ?from&to&category=all|lab|xray|scan&department&test
//                 &analyte&doctor&status&q&limit&offset
//                 -> { filters, countBasis, summary { total, lab, xray,
//                    scan, patients, visits, byTest, byAnalyte,
//                    byDoctor, byStatus, byDepartment },
//                    totalRows, limit, offset, truncated, rows[] }
//                    Rows are capped; summary counts the full set.
//   GET /export   same filters, CSV download (capped, audit-logged)
//
// Administrator only: requireRole('admin') — a custom role passes only
// when it holds admin powers (facility toggle Yes + admin-power
// permission), exactly like commission. Receptionist/scientist/etc.
// get 403. Queries and exports are audit-logged (filters + count; the
// free-text q itself is never written to the audit log).
const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const securityFeatures = require('../utils/security-features');
const { csvSafeCell } = require('../utils/security');
const adminReports = require('../utils/admin-reports');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

function auditFilters(filters) {
  const { q, ...rest } = filters;
  return Object.assign({}, rest, { qLength: q ? q.length : 0 });
}

router.get('/options', async (req, res) => {
  res.json(await adminReports.reportOptions());
});

router.get('/query', async (req, res) => {
  const parsed = adminReports.parseFilters(req.query);
  if (parsed.error) {
    return res.status(400).json({ error: parsed.error, message: parsed.message });
  }
  const result = await adminReports.queryReports(parsed.filters);
  await writeAudit(req, 'admin_reports.queried', {
    entity: 'admin_report',
    entityId: parsed.filters.from + '..' + parsed.filters.to,
    after: {
      filters: auditFilters(parsed.filters),
      total: result.summary.total,
      lab: result.summary.lab, xray: result.summary.xray, scan: result.summary.scan
    },
    note: 'Admin retrieval ' + parsed.filters.from + ' to ' + parsed.filters.to +
      ' (' + parsed.filters.category + '): ' + result.summary.total + ' record(s)'
  });
  res.json(result);
});

router.get('/export', async (req, res) => {
  const parsed = adminReports.parseFilters(req.query);
  if (parsed.error) {
    return res.status(400).json({ error: parsed.error, message: parsed.message });
  }
  const result = await adminReports.queryReports(parsed.filters, { exportLimit: true });
  if (!await securityFeatures.requireLargeExportApproval(
      req, res, result.rows.length, 'Admin report export')) return;
  const header = ['Date', 'Patient', 'Patient ID', 'Visit', 'Category',
    'Department', 'Test', 'Analyte', 'Result', 'Unit', 'Flag', 'Status',
    'Requesting doctor', 'Specimen/Accession'];
  const lines = (await securityFeatures.exportStampLines(req, 'Admin report export',
    parsed.filters.from + ' to ' + parsed.filters.to + ', category ' + parsed.filters.category))
    .concat([header.map(csvSafeCell).join(',')]);
  result.rows.forEach(r => {
    lines.push([
      r.date, r.patientName, r.patientId, r.visitId, r.categoryLabel,
      r.department, r.test, r.analyte || '', r.result, r.unit, r.flag,
      r.resultStatus || r.status, r.doctor,
      r.specimenId || r.accessionNumber || ''
    ].map(csvSafeCell).join(','));
  });
  await writeAudit(req, 'admin_reports.exported', {
    entity: 'admin_report',
    entityId: parsed.filters.from + '..' + parsed.filters.to,
    after: {
      filters: auditFilters(parsed.filters),
      total: result.summary.total,
      exportedRows: result.rows.length,
      truncated: result.truncated
    },
    note: 'Admin retrieval exported (CSV) ' + parsed.filters.from + ' to ' +
      parsed.filters.to + ': ' + result.rows.length + ' of ' +
      result.summary.total + ' record(s)'
  });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition',
    'attachment; filename="admin-report-' + parsed.filters.from +
    '-to-' + parsed.filters.to + '.csv"');
  res.send(lines.join('\n') + '\n');
});

module.exports = router;
