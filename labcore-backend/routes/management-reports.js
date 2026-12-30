// routes/management-reports.js
// Management reports API (v7, bundle 4). Mounted at /api/management.
//
// Access matrix (money-policy consistent):
//   admin    full report incl. commission liability/payouts,
//            productivity, volume/TAT and stock.
//   billing  revenue, ageing, refunds, reconciliation only —
//            no commission liability/payouts (absent from the
//            payload and from exports, not merely hidden).
//   others   403 on every endpoint here.
// Exports are server-generated from the same role-filtered report
// object and audit-logged (management.exported).
const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const securityFeatures = require('../utils/security-features');
const mgmt = require('../utils/management-reports');

const router = express.Router();
router.use(requireAuth, requireRole('admin', 'billing'));

router.get('/filters', async (req, res) => {
  res.json(await mgmt.listFilterOptions());
});

router.get('/reports', async (req, res) => {
  const filters = mgmt.parseFilters(req.query);
  if (filters.error) return res.status(400).json({ error: filters.error });
  res.json(await mgmt.buildReport(filters, req.user.role));
});

const EXPORT_FORMATS = {
  csv: { type: 'text/csv; charset=utf-8', ext: 'csv' },
  xls: { type: 'application/vnd.ms-excel; charset=utf-8', ext: 'xls' },
  doc: { type: 'application/msword; charset=utf-8', ext: 'doc' },
  pdf: { type: 'text/html; charset=utf-8', ext: 'html' } // print view -> Save as PDF
};

router.post('/export', async (req, res) => {
  const body = req.body || {};
  const format = String(body.format || 'csv').toLowerCase();
  if (!EXPORT_FORMATS[format]) return res.status(400).json({ error: 'invalid_format' });
  const filters = mgmt.parseFilters(body);
  if (filters.error) return res.status(400).json({ error: filters.error });

  const report = await mgmt.buildReport(filters, req.user.role);
  const approxRows = JSON.stringify(report).length / 200;
  if (!await securityFeatures.requireLargeExportApproval(
      req, res, Math.floor(approxRows), 'Management report export')) return;
  const content = format === 'csv'
    ? mgmt.buildCsv(report)
    : mgmt.buildHtml(report, format === 'pdf');
  const filename = 'management-report-' + filters.from + '-to-' + filters.to +
    '.' + EXPORT_FORMATS[format].ext;

  await writeAudit(req, 'management.exported', {
    entity: 'management_report',
    entityId: filters.from + '..' + filters.to,
    after: {
      format, role: req.user.role,
      filters: report.filters,
      netCollected: report.revenue.totals.netCollected,
      reconciliationOk: report.reconciliation.ok
    },
    note: 'Management report exported (' + format + ') ' + filters.from + ' to ' + filters.to +
      ' · net collected GHS ' + report.revenue.totals.netCollected.toFixed(2)
  });

  res.set('Content-Type', EXPORT_FORMATS[format].type);
  res.set('Content-Disposition', 'attachment; filename="' + filename + '"');
  res.send(content);
});

module.exports = router;
