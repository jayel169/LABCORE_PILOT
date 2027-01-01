// routes/refunds.js — refund/void requests (v7).
// Request: billing / receptionist / admin. Approve/reject: admin only.
// Clinical and other roles get 403 and never see amounts (money-policy
// also strips amount fields as a second line of defence). A receptionist
// with "handles payments" switched off is money-hidden and gets 403.
const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { receptionSeesMoney } = require('../middleware/money-policy');
const refunds = require('../utils/refunds');
const customRoles = require('../utils/custom-roles');
const cancelRefund = require('../utils/cancel-refund');

const router = express.Router();
router.use(requireAuth);

async function moneyRole(req, res, next) {
  const customOk = customRoles.isCustomRole(req.user.role) &&
    (req.user.hasAdminPower ||
     customRoles.hasAnyPermission(req.user, ['billing.refunds', 'billing.view', 'billing.payments']));
  if (!customOk && !['admin', 'billing', 'receptionist'].includes(req.user.role)) {
    return res.status(403).json({
      error: 'financial_access_restricted',
      message: 'Refunds are not available to your role.'
    });
  }
  if (req.user.role === 'receptionist' && !(await receptionSeesMoney())) {
    return res.status(403).json({
      error: 'financial_access_restricted',
      message: 'Billing and amounts are not available to your role.'
    });
  }
  next();
}
router.use(moneyRole);

router.get('/visits', async (req, res) => {
  res.json(await refunds.searchVisits(req.query.q || ''));
});

router.get('/visit/:patientId/:visitId', async (req, res) => {
  res.json(await refunds.getVisitMoney(req.params.patientId, req.params.visitId));
});

router.get('/summary', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  res.json(await refunds.summaryForPeriod(req.query.from || today, req.query.to || today));
});

router.get('/', async (req, res) => {
  res.json(await refunds.listRequests({
    status: req.query.status, from: req.query.from, to: req.query.to,
    visitId: req.query.visitId, limit: req.query.limit
  }));
});

router.post('/', customRoles.customWriteGate('billing.refunds'), async (req, res) => {
  const body = req.body || {};
  const created = await refunds.createRequest({
    patientId: body.patientId, visitId: body.visitId, paymentId: body.paymentId || null,
    kind: body.kind, amount: body.amount, reason: body.reason, actor: req.user,
    idempotencyKey: body.idempotencyKey || req.headers['idempotency-key']
  });
  res.status(201).json(created);
});

// v8.9.36 combined Cancel test + refund. Preview is server-computed;
// creating puts the test on hold and raises the refund request for
// administrator approval (second-person rule unchanged). A validated
// test returns refundOnly:true in preview and 409 on create — the UI
// then offers the refund-only path with a plain warning.
router.get('/cancel-test/preview', async (req, res) => {
  res.json(await cancelRefund.previewCancelTest({
    patientId: req.query.patientId, visitId: req.query.visitId,
    orderId: req.query.orderId
  }));
});

router.post('/cancel-test', customRoles.customWriteGate('billing.refunds'),
  async (req, res) => {
    const body = req.body || {};
    const created = await cancelRefund.createCombined({
      patientId: body.patientId, visitId: body.visitId,
      orderId: body.orderId, amount: body.amount, reason: body.reason,
      confirm: body.confirm === true, actor: req.user,
      idempotencyKey: body.idempotencyKey || req.headers['idempotency-key']
    });
    res.status(created.cancelled ? 200 : 201).json(created);
  });

router.get('/:id', async (req, res) => {
  const found = await refunds.getRequest(req.params.id);
  if (!found) return res.status(404).json({ error: 'not_found' });
  res.json(found);
});

router.post('/:id/approve', requireRole('admin'), async (req, res) => {
  const body = req.body || {};
  res.json(await refunds.reviewRequest({
    id: req.params.id, action: 'approve', note: body.note,
    overrideReason: body.overrideReason, actor: req.user
  }));
});

router.post('/:id/reject', requireRole('admin'), async (req, res) => {
  res.json(await refunds.reviewRequest({
    id: req.params.id, action: 'reject', note: (req.body || {}).note, actor: req.user
  }));
});

module.exports = router;
