const express = require('express');
const crypto = require('crypto');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const payment = require('../utils/payment');
const { getConfiguredPrice } = require('../utils/pricing');
const { ensureEncounterCharges, normItem } = require('../utils/encounter-charges');
const dayClose = require('../utils/day-close');
const reservedIds = require('../utils/reserved-ids');

// v8.9.13 (Jacob: "an administrative has to reopen an unpaid bill
// because it was closed"): collecting a balance is NEVER blocked by a
// closed day. Money is received today (server date; a client-supplied
// paymentDate cannot move it). If today was already signed off, the
// payment's accounting date rolls to the next open day so the closed
// day's totals stay exactly as signed and income/commission/day-close
// count it on that next open day — audit-logged as a late collection.
// An admin override reason may still record it into the closed day
// itself (audited). Reopening a day stays admin-only, for correcting
// the closed day — never a requirement just to collect a balance.
// Refund completions keep the stricter lock in utils/refunds.js.
async function checkDayLock(req) {
  const body = req.body || {};
  const info = await dayClose.collectionAccounting({
    role: req.user && req.user.role,
    effectiveRoles: req.user && req.user.effectiveRoles,
    collectorId: req.user && req.user.id,
    reason: body.dayLockOverrideReason
  });
  if (info.override) {
    await writeAudit(req, 'day_close.lock_override', {
      entity: 'day_close', entityId: info.override.date,
      patientId: body.patientId || '', visitId: body.visitId || '',
      note: 'Payment recorded on locked day ' + info.override.date +
        ' with admin override: ' + info.override.reason
    });
  } else if (info.lateAfterClose) {
    await writeAudit(req, 'day_close.late_collection', {
      entity: 'day_close', entityId: info.closedDate,
      patientId: body.patientId || '', visitId: body.visitId || '',
      note: 'Balance collected on ' + info.collectedDate + ' after that day was ' +
        'closed; counted in income/day-close on ' + info.accountingDate +
        ' (next open day). Closed day totals unchanged; no reopen needed.'
    });
  }
  return info;
}

const router = express.Router();
// v8.8 white-label: new receipt numbers carry the facility short code
// (existing receipt numbers unchanged). Neutral fallback, never software name.
async function facilityReceiptPrefix() {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
    const settings = row ? JSON.parse(row.value || '{}') : {};
    const base = settings.facilityShort || settings.facilityName || '';
    return base.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'DC';
  } catch (e) { return 'DC'; }
}
// v8.9.6: payment IDs and external money references are reserved
// permanently; a refunded/voided/deleted payment's ID or reference can
// never be recorded again.
async function reservePayment(paymentId, visitId, reference) {
  await reservedIds.reserveId('payment', paymentId, {
    ownerRef: visitId, source: 'billing-payment' });
  const ref = String(reference || '').trim().toUpperCase();
  if (ref) await reservedIds.reserveId('payment_reference', ref, {
    ownerRef: paymentId, source: 'billing-payment' });
}
async function paymentReferenceReserved(reference) {
  const ref = String(reference || '').trim().toUpperCase();
  return ref ? reservedIds.isReserved('payment_reference', ref) : false;
}

const PAYSTACK_URL = 'https://api.paystack.co';
function validAmount(v) {
  return Number.isFinite(v) && v > 0 && v <= 10000000 &&
    Math.abs(v * 100 - Math.round(v * 100)) < 0.001;
}

async function getBill(patientId, visitId) {
  const row = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(patientId);
  if (!row) return { error: 'Patient not found', status: 404 };
  const patient = JSON.parse(row.data_json || '{}');
  const encounter = (patient.encounters || []).find(item => item.visitId === visitId);
  if (!encounter) return { error: 'Encounter not found', status: 404 };
  if (encounter.deleted || encounter.deletedAt || encounter.status === 'Deleted') {
    return { error: 'Encounter has been deleted', status: 409 };
  }
  // v8.9.13: a voided/cancelled bill stays blocked with a plain
  // message; an unpaid/partial bill is always collectable (below).
  const billLines = Array.isArray(encounter.billing) ? encounter.billing : [];
  if (['void', 'voided', 'cancelled', 'canceled'].includes(
        String(encounter.paymentStatus || '').toLowerCase()) ||
      (billLines.length > 0 && billLines.every(l => l.voided))) {
    return { error: 'This bill was voided/cancelled, so it cannot take a payment. ' +
      'If that was a mistake, an administrator can raise a new bill.', status: 409 };
  }
  let billingChanged = false;
  for (const line of (encounter.billing || []).filter(l => !l.voided)) {
    const amount = Number(line.amount);
    if (line.needsPricing || !Number.isFinite(amount) || amount < 0) {
      let category = line.category;
      if (!category) {
        const key = String(line.chargeKey || '').toLowerCase();
        if (key.startsWith('order:') || key.startsWith('lab')) category = 'labTests';
        else if (key.startsWith('imaging')) category = 'imaging';
        else if (key.startsWith('dispense')) category = 'pharmacy';
        else category = 'services';
      }
      if (category === 'Radiology' || category === 'Sonography') category = 'imaging';
      const resolved = await getConfiguredPrice(category, line.item);
      if (resolved != null && resolved > 0) {
        line.amount = resolved;
        line.unitPrice = resolved;
        line.needsPricing = false;
        billingChanged = true;
      }
    }
  }
  if (billingChanged) {
    patient.encounters = patient.encounters.map(item =>
      item.visitId === visitId ? encounter : item
    );
    await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(patient), new Date().toISOString(), patientId);
  }
  const missing = (encounter.billing || []).filter(item => !item.voided).filter(item =>
    item.needsPricing || !Number.isFinite(Number(item.amount)) || Number(item.amount) < 0
  ).map(item => String(item.item || 'Unnamed service'));
  if (missing.length) {
    return {
      error: 'One or more services are missing configured prices',
      status: 409,
      missingItems: Array.from(new Set(missing))
    };
  }
  const total = (encounter.billing || []).filter(l => !l.voided).reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
  const paid = Number(encounter.amountPaid) || 0;
  return { patient, encounter, total, paid, balance: Math.max(0, total - paid) };
}

async function settlePayment(payment, actor, actorUser) {
  // v8.9.40: collector = who took/recorded the money (shift owner).
  // Online checkout keeps the staff member who initiated it.
  const collectorId = (actorUser && actorUser.id) || payment.collectorId || null;
  if (payment.status === 'successful') return { ok: true, alreadySettled: true };

  const bill = await getBill(payment.patient_id, payment.visit_id);
  if (bill.error) throw Object.assign(new Error(
    bill.missingItems && bill.missingItems.length
      ? bill.error + ': ' + bill.missingItems.join(', ')
      : bill.error
  ), { status: bill.status, missingItems: bill.missingItems || [] });
  if (payment.amount <= 0 || payment.amount > bill.balance + 0.001) {
    throw Object.assign(new Error('Payment exceeds the current outstanding balance'), { status: 409 });
  }

  const now = new Date().toISOString();
  bill.encounter.amountPaid = bill.paid + payment.amount;
  bill.encounter.paymentStatus = bill.encounter.amountPaid + 0.001 >= bill.total ? 'paid' : 'partial';
  bill.encounter.paymentMethod = payment.method;
  bill.encounter.paidAt = now;
  bill.encounter.paidBy = actor;
  bill.encounter.payments = Array.isArray(bill.encounter.payments) ? bill.encounter.payments : [];
  bill.encounter.payments.push(Object.assign({
    paymentId: payment.id,
    amount: payment.amount,
    method: payment.method,
    reference: payment.reference || payment.provider_reference || '',
    at: now,
    by: actor,
    balanceAfter: Math.max(0, bill.total - bill.encounter.amountPaid)
  }, payment.momo ? {
    momoNetwork: payment.momo.network,
    payerPhone: payment.momo.payerPhone,
    recordedManually: true
  } : {}));
  bill.patient.encounters = bill.patient.encounters.map(item =>
    item.visitId === payment.visit_id ? bill.encounter : item
  );

  await db.exec('BEGIN IMMEDIATE');
  try {
    const current = await db.prepare(
      `SELECT status FROM billing_payments WHERE id = ?${db.postgres ? ' FOR UPDATE' : ''}`
    ).get(payment.id);
    if (!current) throw Object.assign(new Error('Payment record not found'), { status: 404 });
    if (current.status === 'successful') {
      await db.exec('COMMIT');
      return { ok: true, alreadySettled: true };
    }

    if (db.postgres) {
      await db.prepare('SELECT id FROM patients WHERE id = ? FOR UPDATE').get(payment.patient_id);
    }
    const freshBill = await getBill(payment.patient_id, payment.visit_id);
    if (freshBill.error || payment.amount > freshBill.balance + 0.001) {
      if (freshBill.error) throw Object.assign(new Error(
        freshBill.missingItems && freshBill.missingItems.length
          ? freshBill.error + ': ' + freshBill.missingItems.join(', ')
          : freshBill.error
      ), { status: freshBill.status, missingItems: freshBill.missingItems || [] });
      throw Object.assign(new Error('Payment exceeds the current outstanding balance'), { status: 409 });
    }
    freshBill.encounter.amountPaid = freshBill.paid + payment.amount;
    freshBill.encounter.paymentStatus = freshBill.encounter.amountPaid + 0.001 >= freshBill.total ? 'paid' : 'partial';
    freshBill.encounter.paymentMethod = payment.method;
    freshBill.encounter.paidAt = now;
    freshBill.encounter.paidBy = actor;
    freshBill.encounter.payments = Array.isArray(freshBill.encounter.payments) ? freshBill.encounter.payments : [];
    freshBill.encounter.payments.push(Object.assign({
      paymentId: payment.id,
      amount: payment.amount,
      method: payment.method,
      reference: payment.reference || payment.provider_reference || '',
      at: now,
      by: actor, byId: collectorId,
      balanceAfter: Math.max(0, freshBill.total - freshBill.encounter.amountPaid)
    }, payment.momo ? {
      momoNetwork: payment.momo.network,
      payerPhone: payment.momo.payerPhone,
      recordedManually: true
    } : {}));
    freshBill.patient.encounters = freshBill.patient.encounters.map(item =>
      item.visitId === payment.visit_id ? freshBill.encounter : item
    );
    const dateKey = now.slice(0, 10).replace(/-/g, '');
    const visitCode = payment.visit_id.split('-').pop().replace(/\D/g, '').slice(-4).padStart(4, '0');
    const receiptPrefix = await facilityReceiptPrefix();
    // v8.9.6: receipt numbers are server-allocated from the monotonic
    // receipt sequence and permanently reserved (never derived from a
    // browser counter, never reused after a refund/void/delete).
    const receiptNumber = (await reservedIds.allocateId('receipt', {
      config: { pattern: receiptPrefix + '-{YYYY}{MM}{DD}-' + visitCode + '-{seq:6}',
        reset: 'daily', facilityShort: receiptPrefix },
      ownerRef: payment.visit_id, source: 'payment-settlement'
    })).id;
    await reservePayment(payment.id, payment.visit_id,
      payment.reference || payment.provider_reference);
    const receipt = {
      id: receiptNumber,
      receiptNumber,
      dateKey,
      printedAt: now,
      printedBy: actor, printedById: collectorId,
      patientId: payment.patient_id,
      patientName: freshBill.patient.fullName || '',
      patientMobile: freshBill.patient.mobile || '',
      patientSex: freshBill.patient.sex || '',
      patientDob: freshBill.patient.dob || '',
      visitId: payment.visit_id,
      service: freshBill.encounter.service || '',
      encounterDate: freshBill.encounter.date || '',
      items: freshBill.encounter.billing || [],
      totalCharged: freshBill.total,
      previousPaid: freshBill.paid,
      amountPaid: payment.amount,
      balanceRemaining: Math.max(0, freshBill.total - freshBill.encounter.amountPaid),
      paymentMethod: payment.method,
      paymentReference: payment.reference || payment.provider_reference || '',
      momoNetwork: payment.momo ? payment.momo.network : '',
      payerPhone: payment.momo ? payment.momo.payerPhone : '',
      paymentNote: payment.momo
        ? [payment.momo.network, 'Ref ' + payment.reference, payment.momo.payerPhone].filter(Boolean).join(' · ')
        : (payment.reference || payment.provider_reference || ''),
      paymentId: payment.id,
      accountingDate: payment.accountingDate || now.slice(0, 10),
      lateAfterClose: Boolean(payment.lateAfterClose),
      isReprint: false,
      reprintLog: []
    };
    await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(freshBill.patient), now, payment.patient_id);
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
      .run(JSON.stringify(freshBill.encounter), payment.visit_id);
    await db.prepare("UPDATE billing_payments SET status = 'successful', received_at = ?, received_by = ?, received_by_id = ?, accounting_date = ? WHERE id = ?")
      .run(now, actor, collectorId, payment.accountingDate || now.slice(0, 10), payment.id);
    await db.prepare(
      'INSERT INTO receipts (receipt_number, patient_id, patient_name, visit_id, amount_paid, balance_remaining, ' +
      'payment_method, printed_at, printed_by, printed_by_id, data_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).run(receipt.receiptNumber, receipt.patientId, receipt.patientName, receipt.visitId,
      receipt.amountPaid, receipt.balanceRemaining, receipt.paymentMethod, receipt.printedAt,
      receipt.printedBy, collectorId, JSON.stringify(receipt));
    await db.exec('COMMIT');

    await writeAudit({ user: { name: actor, role: payment.role || '' } },
      freshBill.encounter.paymentStatus === 'paid' ? 'bill.paid' : 'bill.partial_payment', {
        entity: 'encounter',
        entityId: payment.visit_id,
        patientId: payment.patient_id,
        patientName: freshBill.patient.fullName,
        visitId: payment.visit_id,
        before: { paid: freshBill.paid },
        after: { paid: freshBill.encounter.amountPaid, balance: Math.max(0, freshBill.total - freshBill.encounter.amountPaid) },
        note: `Payment: GHS ${Number(payment.amount).toFixed(2)} · ${payment.method}` +
          (payment.lateAfterClose
            ? ` · collected after day-close, counted on ${payment.accountingDate}`
            : '') +
          (payment.momo ? ` · ${payment.momo.network} · Ref ${payment.reference} · ${payment.momo.payerPhone} (recorded manually)` : '')
      });
    return {
      ok: true,
      accountingDate: payment.accountingDate || now.slice(0, 10),
      lateAfterClose: Boolean(payment.lateAfterClose),
      message: payment.lateAfterClose
        ? 'Payment recorded. Today was already closed, so this money counts ' +
          'in income and day-close on ' + payment.accountingDate +
          ' (the next open day). No administrator reopen was needed.'
        : undefined,
      paymentId: payment.id,
      balance: Math.max(0, freshBill.total - freshBill.encounter.amountPaid),
      receipt
    };
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (rollbackError) { console.error('[billing] rollback failed:', rollbackError); }
    throw error;
  }
}

async function verifyPaystack(reference) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) throw Object.assign(new Error('Paystack is not configured on this server'), { status: 503 });
  const response = await fetch(`${PAYSTACK_URL}/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${secret}` }
  });
  const result = await response.json();
  if (!response.ok || !result.status) {
    throw Object.assign(new Error(result.message || 'Paystack verification failed'), { status: 502 });
  }
  return result.data;
}

async function confirmPaystack(reference) {
  const payment = await db.prepare('SELECT * FROM billing_payments WHERE provider_reference = ?').get(reference);
  if (!payment) throw Object.assign(new Error('Payment reference not found'), { status: 404 });
  if (payment.status === 'successful') return { ok: true, alreadySettled: true };

  const verified = await verifyPaystack(reference);
  if (verified.status !== 'success' || verified.currency !== 'GHS' ||
      Number(verified.amount) !== Math.round(Number(payment.amount) * 100)) {
    throw Object.assign(new Error('Paystack payment is not successful or does not match the bill'), { status: 409 });
  }
  const channels = {
    mobile_money: 'Mobile Money',
    card: 'Card',
    bank: 'Bank',
    bank_transfer: 'Bank transfer',
    ussd: 'USSD',
    qr: 'QR'
  };
  payment.method = `Paystack ${channels[verified.channel] || verified.channel || 'checkout'}`;
  await db.prepare("UPDATE billing_payments SET method = ? WHERE id = ? AND status = 'pending'")
    .run(payment.method, payment.id);
  let pdata = {};
  try { pdata = JSON.parse(payment.data_json || '{}'); } catch (e) {}
  return settlePayment(Object.assign({}, payment, { collectorId: pdata.createdById || null }),
    pdata.createdBy || 'Paystack');
}

router.use('/payments', requireAuth);
router.use('/claims', requireAuth);
router.use('/payments', requireRole('admin', 'billing', 'receptionist'));
router.use('/claims', requireRole('admin', 'billing', 'receptionist'));
// v8.9.29 (C1): custom billing.view is view-only; payment/claim
// writes need the billing.payments tick itself.
const customRolesGate = require('../utils/custom-roles');
const billingWriteGate = customRolesGate.customWriteGate('billing.payments');
router.use(['/payments', '/claims'], (req, res, next) =>
  req.method === 'GET' ? next() : billingWriteGate(req, res, next));

// ---- Payment check + authorised override -------------------------------
// GET  /api/billing/visits/:visitId/payment-status  -> why work is / isn't allowed
// POST /api/billing/visits/:visitId/override        -> admin/billing allow work with a reason
// DELETE same                                       -> remove the override
router.get('/visits/:visitId/payment-status', requireAuth, async (req, res) => {
  const pay = await payment.getVisitPayment(req.params.visitId);
  res.json({ ok: pay.ok, reason: pay.reason, paymentState: pay.paymentState || null, billed: pay.billed, paid: pay.paid, balance: pay.balance, override: pay.override || null });
});

// POST /api/billing/visits/payment-status  { visitIds: [...] } -> { [visitId]: {ok, reason, balance, override} }
router.post('/visits/payment-status', requireAuth, async (req, res) => {
  // v8.9.31: cap matches the Diagnostic Requests page chunk size.
  // The old 200 cap silently dropped visits 201-500 of each chunk,
  // and the page then labelled those (possibly unpaid) visits "Paid".
  const ids = Array.from(new Set(((req.body || {}).visitIds || []).map(String))).slice(0, 500);
  const action = String((req.body || {}).action || '');
  const out = {};
  for (const id of ids) {
    const p = await payment.getVisitPayment(id, null, action);
    out[id] = {
      ok: p.ok,
      reason: p.reason,
      paymentState: p.paymentState || null,
      balance: p.balance,
      override: p.override || null,
      policy: p.policy || null
    };
  }
  res.json(out);
});

router.post('/visits/:visitId/override', requireAuth, requireRole('admin', 'billing', 'receptionist'), billingWriteGate, async (req, res) => {
  const reason = String((req.body || {}).reason || '').trim();
  if (reason.length < 5) {
    return res.status(400).json({ error: 'reason_required', message: 'Give a reason (at least 5 characters) for allowing work on an unpaid visit.' });
  }
  const enc = await db.prepare('SELECT visit_id, patient_id FROM encounters WHERE visit_id = ?').get(req.params.visitId);
  if (!enc) return res.status(404).json({ error: 'encounter_not_found' });
  const ov = { reason: reason.slice(0, 300), by: req.user.name, role: req.user.role, at: new Date().toISOString() };
  await payment.setOverride(req.params.visitId, ov);
  await writeAudit(req, 'bill.payment_override', {
    entity: 'encounter', entityId: req.params.visitId, patientId: enc.patient_id,
    after: ov, note: 'Work allowed without full payment: ' + ov.reason
  });
  res.json({ ok: true, override: ov });
});

router.delete('/visits/:visitId/override', requireAuth, requireRole('admin', 'billing', 'receptionist'), billingWriteGate, async (req, res) => {
  const enc = await db.prepare('SELECT patient_id FROM encounters WHERE visit_id = ?').get(req.params.visitId);
  await payment.setOverride(req.params.visitId, null);
  await writeAudit(req, 'bill.payment_override_removed', {
    entity: 'encounter', entityId: req.params.visitId, patientId: enc && enc.patient_id, note: 'Payment override removed'
  });
  res.json({ ok: true });
});

// ---- Direct billing: draft invoice for a visit -----------------------
// POST /api/billing/visits/:visitId/draft-invoice  { patientId }
// Reception/billing open the bill straight from a visit: charge lines
// are ensured from the visit's LIVE orders (same derivation + configured
// prices as a patient-record save, utils/encounter-charges.js), so a
// visit registered without billing lines still bills every exam once.
// Idempotent: re-opening adds nothing and returns the same invoice.
// Unpriced exams stay on the invoice at 0 and are listed in
// needsPricing instead of blocking the bill. Audited as
// billing.draft_invoice_created when lines were added/repriced, else
// billing.draft_invoice_opened.
router.post('/visits/:visitId/draft-invoice',
  requireAuth, requireRole('admin', 'receptionist', 'billing'), billingWriteGate, async (req, res) => {
    const visitId = String(req.params.visitId || '');
    const patientId = String((req.body || {}).patientId || '').trim();
    if (!patientId) {
      return res.status(400).json({ error: 'patient_id_required', message: 'patientId is required.' });
    }
    const money = v => Math.round((Number(v) || 0) * 100) / 100;
    let patient; let encounter; let changed = false; let repairs = [];

    await db.exec('BEGIN IMMEDIATE');
    try {
      if (db.postgres) {
        await db.prepare('SELECT id FROM patients WHERE id = ? FOR UPDATE').get(patientId);
      }
      const encRow = await db.prepare('SELECT * FROM encounters WHERE visit_id = ?').get(visitId);
      if (!encRow || encRow.patient_id !== patientId) {
        throw Object.assign(new Error('encounter_not_found'), { status: 404 });
      }
      if (encRow.deleted_at) {
        throw Object.assign(new Error('encounter_deleted'), { status: 409 });
      }
      const patientRow = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(patientId);
      if (!patientRow) throw Object.assign(new Error('patient_not_found'), { status: 404 });
      patient = JSON.parse(patientRow.data_json || '{}');
      encounter = (patient.encounters || []).find(item => item.visitId === visitId) ||
        JSON.parse(encRow.data_json || '{}');
      encounter.visitId = visitId;
      if (encounter.deleted || encounter.deletedAt || encounter.status === 'Deleted') {
        throw Object.assign(new Error('encounter_deleted'), { status: 409 });
      }
      // v8.9.6: every visit's invoice carries a permanent server-
      // allocated number, issued once and kept on re-open/refund. If
      // the encounter JSON lost it, recover it from the registry
      // (owner_ref = visit) instead of issuing a second number.
      if (!encounter.invoiceNumber && !encounter.invoiceId) {
        const prior = await db.prepare(
          "SELECT entity_id FROM reserved_ids WHERE entity_type = 'invoice' AND owner_ref = ? " +
          'ORDER BY issued_at ASC LIMIT 1'
        ).get(visitId).catch(() => null);
        encounter.invoiceNumber = prior ? prior.entity_id
          : (await reservedIds.allocateId('invoice', {
              ownerRef: visitId, source: 'draft-invoice' })).id;
        encounter.invoiceId = encounter.invoiceNumber;
        changed = true;
      } else {
        encounter.invoiceNumber = encounter.invoiceNumber || encounter.invoiceId;
        encounter.invoiceId = encounter.invoiceNumber;
        await reservedIds.reserveId('invoice', encounter.invoiceNumber, {
          ownerRef: visitId, source: 'draft-invoice' });
      }

      // Live orders from the orders table (authoritative status), not a
      // possibly stale snapshot inside the encounter JSON.
      const orderRows = await db.prepare(
        'SELECT * FROM orders WHERE encounter_id = ? AND patient_id = ? ORDER BY ordered_at ASC'
      ).all(visitId, patientId);
      const liveOrders = orderRows
        .filter(row => !row.deleted_at && row.status !== 'Cancelled' && row.status !== 'deleted')
        .map(row => ({ id: row.id, type: row.type, item: row.item, status: row.status }));

      const beforeBilling = JSON.stringify(encounter.billing || []);

      // An imaging exam may already be charged under its study
      // (chargeKey imaging-study:<id>); that line covers the order, so
      // ensuring order charges must not add a second line for it.
      const billingLines = Array.isArray(encounter.billing) ? encounter.billing : [];
      const unmatchedImagingLines = billingLines.filter(line =>
        !line.voided && String(line.chargeKey || '').startsWith('imaging'));
      const skipChargeKeys = [];
      for (const order of liveOrders) {
        if (!['Radiology', 'Imaging', 'Sonography'].includes(order.type)) continue;
        if (billingLines.some(line => line.chargeKey === 'order:' + order.id)) continue;
        const idx = unmatchedImagingLines.findIndex(line =>
          normItem(line.item) === normItem(order.item));
        if (idx >= 0) {
          skipChargeKeys.push('order:' + order.id);
          unmatchedImagingLines.splice(idx, 1);
        }
      }

      const forCharges = Object.assign({}, encounter, { orders: liveOrders });
      const previous = Object.assign({}, encounter, { orders: liveOrders });
      repairs = await ensureEncounterCharges(forCharges, previous, { skipChargeKeys });
      encounter.billing = forCharges.billing;
      if (repairs.length) {
        encounter.billingAdjustments = forCharges.billingAdjustments;
        if (forCharges.overpayment != null) encounter.overpayment = forCharges.overpayment;
        if (forCharges.paymentStatus) encounter.paymentStatus = forCharges.paymentStatus;
      }

      // Re-price lines still flagged needsPricing (price may have been
      // configured since the order was placed). Still-unpriced lines
      // stay at 0 and are reported, never silently dropped.
      for (const line of encounter.billing.filter(l => !l.voided)) {
        const amount = Number(line.amount);
        if (!line.needsPricing && Number.isFinite(amount) && amount >= 0) continue;
        let category = line.category;
        if (category === 'Radiology' || category === 'Sonography') category = 'imaging';
        if (!['labTests', 'imaging', 'services', 'pharmacy'].includes(category)) {
          const key = String(line.chargeKey || '');
          if (key.startsWith('order:')) {
            const order = liveOrders.find(o => 'order:' + o.id === key);
            category = order && order.type !== 'Laboratory' ? 'imaging' : 'labTests';
          } else if (key.startsWith('imaging')) category = 'imaging';
          else if (key.startsWith('dispense')) category = 'pharmacy';
          else category = 'services';
        }
        const price = await getConfiguredPrice(category, line.item);
        if (price != null && price > 0) {
          line.amount = price;
          line.unitPrice = price;
          line.needsPricing = false;
          line.category = category;
        }
      }

      changed = changed || repairs.length > 0 ||
        JSON.stringify(encounter.billing || []) !== beforeBilling;
      if (changed) {
        const now = new Date().toISOString();
        patient.encounters = Array.isArray(patient.encounters) ? patient.encounters : [];
        const at = patient.encounters.findIndex(item => item.visitId === visitId);
        if (at >= 0) patient.encounters[at] = encounter;
        else patient.encounters.push(encounter);
        await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(patient), now, patientId);
        const encData = JSON.parse(encRow.data_json || '{}');
        encData.billing = encounter.billing;
        encData.invoiceNumber = encounter.invoiceNumber;
        encData.invoiceId = encounter.invoiceNumber;
        if (encounter.billingAdjustments) encData.billingAdjustments = encounter.billingAdjustments;
        await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
          .run(JSON.stringify(encData), visitId);
      }
      await db.exec('COMMIT');
    } catch (error) {
      try { await db.exec('ROLLBACK'); } catch (rollbackError) {}
      if (error.status) return res.status(error.status).json({ error: error.message });
      throw error;
    }

    const lines = (encounter.billing || []).filter(line => !line.voided);
    const items = lines.map(line => ({
      item: line.item || '',
      amount: money(line.amount),
      unitPrice: money(line.unitPrice != null ? line.unitPrice : line.amount),
      quantity: 1,
      chargeKey: line.chargeKey || null,
      category: line.category || null,
      orderId: String(line.chargeKey || '').startsWith('order:')
        ? String(line.chargeKey).slice('order:'.length) : null,
      needsPricing: !!line.needsPricing ||
        !Number.isFinite(Number(line.amount)) || Number(line.amount) < 0
    }));
    const total = money(items.reduce((sum, item) => sum + item.amount, 0));
    const paid = money(encounter.amountPaid);
    const balance = money(Math.max(0, total - paid));
    const needsPricing = Array.from(new Set(
      items.filter(item => item.needsPricing).map(item => item.item || 'Unnamed service')));
    const status = needsPricing.length ? 'needs_pricing'
      : total > 0 && balance <= 0 ? 'paid'
      : paid > 0 ? 'partial'
      : total > 0 ? 'unpaid' : 'draft';
    const invoice = {
      invoiceId: encounter.invoiceNumber || null,
      invoiceNumber: encounter.invoiceNumber || null,
      patientId,
      patientName: patient.fullName || '',
      visitId,
      items,
      total,
      paid,
      balance,
      status,
      paymentStatus: status,
      needsPricing,
      currency: 'GHS'
    };

    await writeAudit(req,
      changed ? 'billing.draft_invoice_created' : 'billing.draft_invoice_opened', {
        entity: 'encounter', entityId: visitId, patientId,
        patientName: patient.fullName || '', visitId,
        after: {
          items: items.length, total, paid, balance, status, needsPricing,
          repairs: repairs.length
        },
        note: (changed ? 'Draft invoice created' : 'Draft invoice opened') +
          ': ' + items.length + ' item(s), total GHS ' + total.toFixed(2) +
          ', balance GHS ' + balance.toFixed(2) +
          (needsPricing.length ? ' · needs pricing: ' + needsPricing.join(', ') : '')
      });

    res.json(Object.assign({ ok: true }, invoice, { invoice }));
  });

router.get('/payments', async (req, res) => {
  // v8.9.12: optional visitId/patientId filter so one visit's full
  // payment history (partial + payoff) is retrievable beyond the
  // 200-row recent list. Default status stays 'pending' (existing
  // callers); status=successful returns settled history.
  const where = ['status = ?'];
  const args = [req.query.status || 'pending'];
  if (req.query.visitId) { where.push('visit_id = ?'); args.push(String(req.query.visitId)); }
  if (req.query.patientId) { where.push('patient_id = ?'); args.push(String(req.query.patientId)); }
  const rows = await db.prepare(
    "SELECT id, patient_id AS patientId, visit_id AS visitId, amount, method, status, reference, " +
    "provider_reference AS providerReference, created_at AS createdAt, received_at AS receivedAt, received_by AS receivedBy, received_by_id AS receivedById, data_json AS dataJson " +
    "FROM billing_payments WHERE " + where.join(' AND ') +
    " ORDER BY COALESCE(received_at, created_at) DESC, id DESC LIMIT 200"
  ).all(...args);
  res.json(rows.map(row => {
    let data = {};
    try { data = JSON.parse(row.dataJson || '{}'); } catch (e) { /* keep empty */ }
    const out = Object.assign({}, row);
    delete out.dataJson;
    if (data.momoNetwork) out.momoNetwork = data.momoNetwork;
    if (data.payerPhone) out.payerPhone = data.payerPhone;
    if (data.recordedManually) out.recordedManually = true;
    return out;
  }));
});

const MOMO_NETWORKS = ['MTN', 'Telecel', 'AirtelTigo'];

router.post('/payments', async (req, res) => {
  const dayInfo = await checkDayLock(req);
  const { patientId, visitId, amount, method, reference } = req.body || {};
  const bill = await getBill(patientId, visitId);
  if (bill.error) return res.status(bill.status).json({
    error: bill.missingItems && bill.missingItems.length
      ? bill.error + ': ' + bill.missingItems.join(', ')
      : bill.error,
    missingItems: bill.missingItems || []
  });
  const value = Number(amount);
  if (!validAmount(value) || value > bill.balance + 0.001) {
    return res.status(400).json({ error: 'Payment amount must be positive (whole pesewas) and no more than the balance' });
  }
  if (!['Cash', 'Card terminal', 'Mobile Money'].includes(method)) {
    return res.status(400).json({ error: 'Choose cash, a verified card terminal, manual Mobile Money, online checkout, or bank transfer' });
  }

  // Manual (walk-in) Mobile Money: staff record a payment the patient
  // already sent to the centre's MoMo number. The transaction reference
  // is required and must be unique, so the same MoMo payment cannot be
  // recorded twice against two bills.
  let momo = null;
  const cleanReference = String(reference || '').trim();
  if (method === 'Mobile Money') {
    const network = MOMO_NETWORKS.find(n =>
      n.toLowerCase() === String(req.body.momoNetwork || req.body.network || '').trim().toLowerCase());
    if (!network) {
      return res.status(400).json({ error: 'Choose the Mobile Money network (MTN, Telecel, or AirtelTigo)' });
    }
    if (!cleanReference) {
      return res.status(400).json({ error: 'Enter the Mobile Money transaction reference' });
    }
    const payerPhone = String(req.body.payerPhone || '').replace(/[\s-]/g, '');
    if (!/^(\+233|0)\d{9}$/.test(payerPhone)) {
      return res.status(400).json({ error: 'Enter the payer phone number (e.g. 0241234567)' });
    }
    const duplicate = await db.prepare(
      "SELECT id FROM billing_payments WHERE method = 'Mobile Money' " +
      "AND LOWER(reference) = LOWER(?) AND status != 'rejected'"
    ).get(cleanReference);
    if (duplicate || await paymentReferenceReserved(cleanReference)) {
      return res.status(409).json({ error: 'That Mobile Money transaction reference has already been recorded' });
    }
    momo = { network, payerPhone };
  }

  const payment = {
    id: uuid(), patient_id: patientId, visit_id: visitId, amount: value, method,
    reference: cleanReference, provider_reference: null, role: req.user.role, momo,
    accountingDate: dayInfo.accountingDate, lateAfterClose: dayInfo.lateAfterClose
  };
  const now = new Date().toISOString();
  const paymentData = momo
    ? { momoNetwork: momo.network, payerPhone: momo.payerPhone, recordedManually: true, recordedBy: req.user.name }
    : (req.body || {});
  try {
    await db.prepare(
      'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, reference, created_at, data_json) ' +
      'VALUES (?,?,?,?,?,?,?,?,?)'
    ).run(payment.id, patientId, visitId, value, method, 'pending', payment.reference, now, JSON.stringify(paymentData));
    await reservePayment(payment.id, visitId, payment.reference);
  } catch (error) {
    // Unique partial index on manual MoMo references (race-safe backstop).
    if (momo && /unique|duplicate/i.test(String(error && error.message))) {
      return res.status(409).json({ error: 'That Mobile Money transaction reference has already been recorded' });
    }
    throw error;
  }
  try {
    const result = await settlePayment(payment, req.user.name, req.user);
    res.status(201).json(result);
  } catch (error) {
    await db.prepare('DELETE FROM billing_payments WHERE id = ? AND status = ?').run(payment.id, 'pending');
    throw error;
  }
});

router.post('/payments/bank-transfer', async (req, res) => {
  // Pending transfer moves no settled money; the accounting date is
  // decided when it is reconciled, so a closed day never blocks it.
  const { patientId, visitId, amount, reference } = req.body || {};
  const bill = await getBill(patientId, visitId);
  if (bill.error) return res.status(bill.status).json({ error: bill.error });
  const value = Number(amount);
  const bankReference = String(reference || '').trim();
  if (!validAmount(value) || value > bill.balance + 0.001 || !bankReference) {
    return res.status(400).json({ error: 'Enter a valid amount and bank transaction reference' });
  }
  if (await paymentReferenceReserved(bankReference) || await db.prepare(
    "SELECT id FROM billing_payments WHERE method = 'Bank transfer' AND LOWER(reference) = LOWER(?)"
  ).get(bankReference)) {
    return res.status(409).json({ error: 'That bank transaction reference has already been recorded' });
  }
  const id = uuid();
  const now = new Date().toISOString();
  await db.prepare(
    'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, reference, created_at, data_json) ' +
    'VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(id, patientId, visitId, value, 'Bank transfer', 'pending', bankReference, now,
    JSON.stringify({ createdById: req.user.id, createdBy: req.user.name }));
  await reservePayment(id, visitId, bankReference);
  await writeAudit(req, 'bill.bank_transfer_pending', {
    entity: 'payment', entityId: id, patientId, visitId,
    note: `Bank transfer pending reconciliation: GHS ${value.toFixed(2)}`
  });
  res.status(201).json({ ok: true, paymentId: id, status: 'pending' });
});

router.post('/payments/:id/reconcile', requireRole('admin', 'billing', 'receptionist'), billingWriteGate, async (req, res) => {
  const payment = await db.prepare('SELECT * FROM billing_payments WHERE id = ?').get(req.params.id);
  if (!payment) return res.status(404).json({ error: 'Payment not found' });
  if (payment.method !== 'Bank transfer' || payment.status !== 'pending') {
    return res.status(409).json({ error: 'Only pending bank transfers can be reconciled' });
  }
  if (req.body.action === 'confirm') {
    let pdata = {};
    try { pdata = JSON.parse(payment.data_json || '{}'); } catch (e) {}
    if (pdata.createdById && String(pdata.createdById) === String(req.user.id) &&
        req.user.role !== 'admin') {
      return res.status(403).json({ error: 'second_person_required',
        message: 'A different person must confirm this bank transfer.' });
    }
    const dayInfo = await checkDayLock(req);
    return res.json(await settlePayment(Object.assign({}, payment, {
      role: req.user.role, accountingDate: dayInfo.accountingDate,
      lateAfterClose: dayInfo.lateAfterClose }), req.user.name, req.user));
  }
  if (req.body.action !== 'reject') return res.status(400).json({ error: 'Choose confirm or reject' });
  await db.prepare("UPDATE billing_payments SET status = 'rejected', received_at = ?, received_by = ?, received_by_id = ? WHERE id = ?")
    .run(new Date().toISOString(), req.user.name, req.user.id, payment.id);
  await writeAudit(req, 'bill.bank_transfer_rejected', {
    entity: 'payment', entityId: payment.id, patientId: payment.patient_id, visitId: payment.visit_id,
    note: String(req.body.note || 'Bank transfer could not be verified').slice(0, 200)
  });
  res.json({ ok: true, status: 'rejected' });
});

router.post('/paystack/initialize', requireAuth, requireRole('admin', 'billing', 'receptionist'), billingWriteGate, async (req, res, next) => {
  try {
    const { patientId, visitId, amount, email } = req.body || {};
    const bill = await getBill(patientId, visitId);
    if (bill.error) return res.status(bill.status).json({ error: bill.error });
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0 || value > bill.balance + 0.001) {
      return res.status(400).json({ error: 'Payment amount must be positive and no more than the balance' });
    }
    const customerEmail = String(email || bill.patient.email || '').trim();
    if (!customerEmail) return res.status(400).json({ error: 'A patient email is required for Paystack checkout' });
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return res.status(503).json({ error: 'Paystack is not configured. Add PAYSTACK_SECRET_KEY to the backend environment.' });

    const reference = `LC-${uuid()}`;
    const publicAppUrl = (process.env.PUBLIC_APP_URL || `http://localhost:${process.env.PORT || 4000}`)
      .replace(/\/+$/, '');
    const response = await fetch(`${PAYSTACK_URL}/transaction/initialize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: customerEmail,
        amount: Math.round(value * 100),
        currency: 'GHS',
        reference,
        callback_url: `${publicAppUrl}/billing.html?paystack_ref=${encodeURIComponent(reference)}`
      })
    });
    const result = await response.json();
    if (!response.ok || !result.status || !result.data || !result.data.authorization_url) {
      return res.status(502).json({ error: result.message || 'Could not start Paystack checkout' });
    }

    const id = uuid();
    const now = new Date().toISOString();
    await db.prepare(
      'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, reference, provider_reference, created_at, data_json) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?)'
    ).run(id, patientId, visitId, value, 'Paystack checkout', 'pending', reference, reference, now,
      JSON.stringify({ email: customerEmail, createdById: req.user.id, createdBy: req.user.name }));
    await reservePayment(id, visitId, reference);
    res.json({ ok: true, paymentId: id, reference, authorizationUrl: result.data.authorization_url });
  } catch (error) { next(error); }
});

router.post('/paystack/verify', requireAuth, requireRole('admin', 'billing', 'receptionist'), billingWriteGate, async (req, res, next) => {
  try {
    const reference = String((req.body || {}).reference || '').trim();
    if (!reference) return res.status(400).json({ error: 'Payment reference is required' });
    res.json(await confirmPaystack(reference));
  } catch (error) { next(error); }
});

router.post('/paystack/webhook', async (req, res, next) => {
  try {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return res.status(503).json({ error: 'Paystack is not configured' });
    const signature = req.get('x-paystack-signature') || '';
    const expected = crypto.createHmac('sha512', secret).update(req.rawBody || '').digest('hex');
    const expectedBuffer = Buffer.from(expected);
    const signatureBuffer = Buffer.from(signature);
    if (signatureBuffer.length !== expectedBuffer.length ||
        !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) {
      return res.status(401).json({ error: 'Invalid Paystack signature' });
    }
    if (req.body.event === 'charge.success' && req.body.data && req.body.data.reference) {
      await confirmPaystack(req.body.data.reference);
    }
    res.json({ received: true });
  } catch (error) { next(error); }
});

router.get('/claims', async (req, res) => {
  const claims = await db.prepare('SELECT * FROM insurance_claims ORDER BY created_at DESC, id DESC LIMIT 500').all();
  res.json(claims.map(claim => Object.assign({}, JSON.parse(claim.data_json || '{}'), {
    id: claim.id, patientId: claim.patient_id, visitId: claim.visit_id,
    payer: claim.payer, memberNumber: claim.member_number, claimNumber: claim.claim_number,
    amount: claim.amount, status: claim.status, createdAt: claim.created_at,
    updatedAt: claim.updated_at, createdBy: claim.created_by
  })));
});

router.post('/claims', async (req, res) => {
  const { patientId, visitId, payer, memberNumber, claimNumber, amount, notes } = req.body || {};
  const value = Number(amount);
  let claim;
  await db.exec('BEGIN IMMEDIATE');
  try {
    if (db.postgres) {
      await db.prepare('SELECT id FROM patients WHERE id = ? FOR UPDATE').get(patientId);
    }
    const bill = await getBill(patientId, visitId);
    if (bill.error) {
      await db.exec('ROLLBACK');
      return res.status(bill.status).json({ error: bill.error });
    }
    const reserved = await db.prepare(
      "SELECT COALESCE(SUM(amount), 0) AS amount FROM insurance_claims " +
      "WHERE visit_id = ? AND status IN ('submitted', 'approved')"
    ).get(visitId).amount;
    const claimableBalance = Math.max(0, bill.balance - reserved);
    if (!String(payer || '').trim() || !String(memberNumber || '').trim() ||
        !Number.isFinite(value) || value <= 0 || value > claimableBalance + 0.001) {
      await db.exec('ROLLBACK');
      return res.status(400).json({ error: 'Enter insurer, member number, and a claim amount within the unclaimed balance' });
    }
    const id = uuid();
    const now = new Date().toISOString();
    claim = {
      id, patientId, visitId, payer: String(payer).trim(), memberNumber: String(memberNumber).trim(),
      claimNumber: String(claimNumber || '').trim(), amount: value, notes: String(notes || '').trim(),
      status: 'submitted', createdAt: now, updatedAt: now, createdBy: req.user.name
    };
    await db.prepare(
      'INSERT INTO insurance_claims (id, patient_id, visit_id, payer, member_number, claim_number, amount, status, created_at, updated_at, created_by, data_json) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(id, patientId, visitId, claim.payer, claim.memberNumber, claim.claimNumber, value,
      claim.status, now, now, req.user.name, JSON.stringify(claim));
    await db.exec('COMMIT');
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (rollbackError) { console.error('[billing] rollback failed:', rollbackError); }
    throw error;
  }
  await writeAudit(req, 'bill.insurance_claim_submitted', {
    entity: 'insurance_claim', entityId: claim.id, patientId, visitId,
    note: `Claim submitted to ${claim.payer}: GHS ${value.toFixed(2)}`
  });
  res.status(201).json(claim);
});

router.patch('/claims/:id', async (req, res) => {
  const claim = await db.prepare('SELECT * FROM insurance_claims WHERE id = ?').get(req.params.id);
  if (!claim) return res.status(404).json({ error: 'Insurance claim not found' });
  const status = String((req.body || {}).status || '');
  if (!['approved', 'rejected', 'paid'].includes(status)) {
    return res.status(400).json({ error: 'Status must be approved, rejected, or paid' });
  }
  if (claim.status === 'paid') return res.status(409).json({ error: 'A paid claim cannot be changed' });
  if ((status === 'approved' || status === 'rejected') && claim.status !== 'submitted') {
    return res.status(409).json({ error: 'Only submitted claims can be approved or rejected' });
  }
  if (req.user.role === 'receptionist') {
    return res.status(403).json({ error: 'forbidden', message: 'Claims are approved by billing/admin.' });
  }
  if (status === 'paid') {
    if (claim.status !== 'approved') return res.status(409).json({ error: 'Approve the claim before recording insurer payment' });
    let payment = await db.prepare(
      "SELECT * FROM billing_payments WHERE method = 'Insurance' AND reference = ?"
    ).get(claim.id);
    if (!payment) {
      const paymentId = uuid();
      const paymentNow = new Date().toISOString();
      await db.prepare(
        'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, reference, created_at, data_json) ' +
        'VALUES (?,?,?,?,?,?,?,?,?)'
      ).run(paymentId, claim.patient_id, claim.visit_id, claim.amount, 'Insurance', 'pending',
        claim.id, paymentNow, JSON.stringify({ claimId: claim.id, claimNumber: claim.claim_number }));
      await reservedIds.reserveId('payment', paymentId, {
        ownerRef: claim.visit_id, source: 'insurance-claim' });
      payment = await db.prepare('SELECT * FROM billing_payments WHERE id = ?').get(paymentId);
    }
    if (payment.status !== 'successful') {
      const dayInfo = await checkDayLock(req);
      try {
        await settlePayment(Object.assign({}, payment, {
          role: req.user.role, accountingDate: dayInfo.accountingDate,
          lateAfterClose: dayInfo.lateAfterClose }), req.user.name, req.user);
      } catch (error) {
        await db.prepare('DELETE FROM billing_payments WHERE id = ? AND status = ?').run(payment.id, 'pending');
        throw error;
      }
    }
  }
  const now = new Date().toISOString();
  const data = JSON.parse(claim.data_json || '{}');
  data.status = status;
  data.updatedAt = now;
  data.resolutionNote = String(req.body.note || '').trim();
  const cas = await db.prepare(
    'UPDATE insurance_claims SET status = ?, updated_at = ?, data_json = ? WHERE id = ? AND status = ?')
    .run(status, now, JSON.stringify(data), claim.id, claim.status);
  if (!cas.changes) return res.status(409).json({ error: 'claim_changed_concurrently' });
  await writeAudit(req, `bill.insurance_claim_${status}`, {
    entity: 'insurance_claim', entityId: claim.id, patientId: claim.patient_id, visitId: claim.visit_id,
    note: data.resolutionNote
  });
  res.json(data);
});

module.exports = router;
