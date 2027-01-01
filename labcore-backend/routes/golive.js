// routes/golive.js — go-live checklist, CSV import, backups,
// connectivity and end-of-day close (v7).
// Checklist/import/mode + backup config/run/restore-test: Builder only. Backup status: operational. Day close: admin + billing
// (reopen own shift or admin; commission liability is admin-only and stripped
// for billing). Connectivity: any signed-in role, counts only.
const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const golive = require('../utils/golive');
const dayClose = require('../utils/day-close');
const { requireBuilder } = require('../utils/builder-admin');

const router = express.Router();
router.use(requireAuth);

router.get('/connectivity', async (req, res) => {
  const data = await golive.connectivity();
  if (!['admin', 'billing', 'receptionist'].includes(req.user.role)) {
    delete data.pendingRefunds;
  }
  res.json(data);
});

router.get('/checklist', requireBuilder('readiness'), async (req, res) => {
  res.json(await golive.checklist());
});

router.post('/mode', requireBuilder('readiness'), async (req, res) => {
  const body = req.body || {};
  res.json(await golive.setGoLiveMode({
    live: Boolean(body.live), overrideReason: body.overrideReason, actor: req.user
  }));
});

router.post('/import/prices/preview', requireBuilder('readiness'), async (req, res) => {
  res.json(await golive.previewPrices((req.body || {}).csv || ''));
});
router.post('/import/prices/apply', requireBuilder('readiness'), async (req, res) => {
  res.json(await golive.applyPrices((req.body || {}).csv || '', req.user));
});
router.post('/import/ranges/preview', requireBuilder('readiness'), async (req, res) => {
  res.json(await golive.previewRanges((req.body || {}).csv || ''));
});
router.post('/import/ranges/apply', requireBuilder('readiness'), async (req, res) => {
  res.json(await golive.applyRanges((req.body || {}).csv || '', req.user));
});
router.get('/import/samples', requireBuilder('readiness'), (req, res) => {
  res.json({ prices: golive.SAMPLE_PRICES_CSV, ranges: golive.SAMPLE_RANGES_CSV });
});

router.get('/backup/status', requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  res.json(await golive.backupStatus());
});
router.put('/backup/config', requireRole('admin'), requireBuilder('backup-monitoring'), async (req, res) => {
  res.json(await golive.saveBackupConfig(req.body || {}, req.user));
});
router.post('/backup/run', requireRole('admin'), requireBuilder('backup-monitoring'), async (req, res) => {
  res.json(await golive.runManualBackup(req.user));
});
router.post('/backup/restore-test', requireRole('admin'), requireBuilder('backup-monitoring'), async (req, res) => {
  res.json(await golive.restoreTest(req.user));
});

/* ---- end-of-day close ---- */
function stripCommission(req, payload) {
  if (dayClose.isAdminActor(req.user) || !payload || typeof payload !== 'object') return payload;
  const copy = Object.assign({}, payload);
  delete copy.commission;
  delete copy.commissionLiability;
  return copy;
}

router.get('/day-close/list', requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  const closes = await dayClose.listCloses(req.query.limit, req.user);
  res.json(closes.map(c => stripCommission(req, c)));
});

// v8.9.29 shift close preview: explicit start/end date+time in
// Africa/Accra (night shift may cross midnight). No params = defaults
// (last close end, else today 00:00 Accra, up to now).
router.get('/day-close/preview', requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  const start = req.query.start || req.query.periodStart || null;
  const end = req.query.end || req.query.periodEnd || null;
  const preview = await dayClose.previewPeriod(start, end, { actor: req.user, collectorId: req.query.collectorId });
  if (dayClose.isAdminActor(req.user) && preview.totals) {
    const endMs = dayClose.parseInstant(preview.period.end);
    preview.commission = await dayClose.commissionLiability(
      new Date(endMs - 1000).toISOString().slice(0, 10));
  }
  res.json(stripCommission(req, preview));
});

router.get('/day-close', requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  const start = req.query.start || req.query.periodStart || null;
  const end = req.query.end || req.query.periodEnd || null;
  if (start || end) {
    const preview = await dayClose.previewPeriod(start, end, { actor: req.user, collectorId: req.query.collectorId });
    if (dayClose.isAdminActor(req.user) && preview.totals) {
      const endMs = dayClose.parseInstant(preview.period.end);
      preview.commission = await dayClose.commissionLiability(
        new Date(endMs - 1000).toISOString().slice(0, 10));
    }
    return res.json(stripCommission(req, preview));
  }
  const date = req.query.date || dayClose.today();
  if (!dayClose.isValidDay(date)) return res.status(400).json({ error: 'invalid_date' });
  const scope = await dayClose.resolveScope(req.user, req.query.collectorId);
  const totals = await dayClose.getDayTotals(date, scope);
  const close = scope.type === 'facility'
    ? await dayClose.getClose(date)
    : await dayClose.getCollectorClose(date, scope.collectorId);
  const out = { date, totals, scope: totals.scope,
    close: stripCommission(req, close),
    locked: Boolean(close && close.status === 'closed') };
  if (dayClose.isAdminActor(req.user)) {
    out.commission = await dayClose.commissionLiability(date);
  }
  res.json(out);
});

router.post('/day-close', requireRole('admin', 'billing', 'receptionist'),
  require('../utils/custom-roles').customWriteGate('billing.payments'), async (req, res) => {
  const body = req.body || {};
  const hasPeriod = Boolean(
    (body.periodStart || body.start) && (body.periodEnd || body.end));
  const closed = hasPeriod
    ? await dayClose.closePeriod({
        periodStart: body.periodStart || body.start,
        periodEnd: body.periodEnd || body.end,
        counted: body.counted || {},
        explanation: body.explanation,
        overrideReason: body.overrideReason,
        collectorId: body.collectorId,
        onBehalfReason: body.onBehalfReason,
        actor: req.user
      })
    : await dayClose.closeDay({
        date: body.date || dayClose.today(),
        counted: body.counted || {},
        explanation: body.explanation,
        overrideReason: body.overrideReason,
        collectorId: body.collectorId,
        onBehalfReason: body.onBehalfReason,
        actor: req.user
      });
  res.status(201).json(stripCommission(req, closed));
});

router.post('/day-close/reopen', requireRole('admin', 'billing', 'receptionist'),
  require('../utils/custom-roles').customWriteGate('billing.payments'), async (req, res) => {
  const body = req.body || {};
  res.json(await dayClose.reopenDay({
    id: body.id || body.closeId, date: body.date,
    reason: body.reason, actor: req.user
  }));
});

module.exports = router;
