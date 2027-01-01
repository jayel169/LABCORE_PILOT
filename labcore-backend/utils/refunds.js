// utils/refunds.js
// Refund / void / reversal lifecycle (v7, reversals v8.8). Money only ever moves on admin approval;
// the request itself reserves the amount so two pending requests can
// never over-refund a visit.
//
//   request  (billing / receptionist / admin, reason required)
//     -> pending   (amount reserved against the refundable balance)
//   approve  (admin; a different admin when the facility's second-person
//             deletion rule is on) -> completed, in one transaction:
//             payment rows get refunded_amount (and voided_at/status
//             'voided' for a full settled void), the encounter's
//             amountPaid/paymentStatus are recomputed, a credit-note
//             number is issued, everything is audit-logged.
//   reject   (admin) -> rejected, reservation released.
//
// Kinds:
//   refund  money back to the patient, partial or full, by the ORIGINAL
//           payment method. With no paymentId it allocates across the
//           visit's settled payments oldest-first (legacy visits with
//           amountPaid but no payment rows refund by encounter method).
//   reversal a recorded payment was wrong (wrong amount/method/patient/
//           duplicate entry): full or partial against a specific settled
//           payment, original marked reversed (reversed_amount/reversed_at,
//           status shown as reversed/partially_reversed, never deleted),
//           balance reopens, and it deducts from income/cash-up/day-close/
//           management/commission exactly like a completed refund (same
//           negative-collection accounting), with an RV- reversal note.
//           A reversal cannot itself be reversed, and a payment can never
//           be reversed/refunded beyond its amount (shared reservation).
//   void    - of a PENDING payment (e.g. unreconciled bank transfer):
//             cancels it, no money moves.
//           - of a SETTLED payment: full remaining amount back, the
//             payment is marked voided.
//           - of an UNPAID bill (no paymentId, nothing paid): every
//             live billing line is voided, no money moves.
// Refunded money stops accruing doctor commission automatically:
// utils/commission.js treats each completed refund/void as a negative
// collection on its completion date (see the allocation rule there), so
// a doctor already paid out shows as overpaid/liability there.
'use strict';

const { v4: uuid } = require('uuid');
const db = require('../db');
const { writeAudit } = require('./audit');
const deletionPolicy = require('./deletion-policy');
const dayClose = require('./day-close');
const reservedIds = require('./reserved-ids');

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.005;

function fail(message, status, error, extra) {
  return Object.assign(new Error(message), { status: status || 400, error: error || 'refund_error' }, extra || {});
}
function parseJson(s, fallback) {
  try { return JSON.parse(s || ''); } catch (e) { return fallback; }
}

async function loadVisit(patientId, visitId) {
  const prow = await db.prepare('SELECT data_json, full_name, mobile FROM patients WHERE id = ?').get(patientId);
  if (!prow) throw fail('Patient not found', 404, 'patient_not_found');
  const patient = parseJson(prow.data_json, {});
  const encounter = (patient.encounters || []).find(e => e.visitId === visitId);
  if (!encounter) throw fail('Encounter not found', 404, 'encounter_not_found');
  if (encounter.deleted || encounter.deletedAt || encounter.status === 'Deleted') {
    throw fail('Encounter has been deleted', 409, 'encounter_deleted');
  }
  return { patient, encounter, patientName: prow.full_name || patient.fullName || '' };
}

function billedTotal(encounter) {
  return round2((encounter.billing || []).filter(l => l && !l.voided)
    .reduce((s, l) => s + (Number(l.amount) || 0), 0));
}

async function visitPayments(visitId) {
  return db.prepare(
    'SELECT * FROM billing_payments WHERE visit_id = ? ORDER BY COALESCE(received_at, created_at), created_at'
  ).all(visitId);
}
async function visitRefunds(visitId) {
  try {
    return await db.prepare(
      'SELECT * FROM refund_requests WHERE visit_id = ? ORDER BY created_at'
    ).all(visitId);
  } catch (e) { return []; }
}

// Money still refundable on a visit, and per settled payment.
// Reserved = pending + approved (approved is transient here, but counted
// defensively). excludeRequestId ignores one request (its own approval).
function refundableState(encounter, payments, refunds, excludeRequestId) {
  const settled = payments.filter(p => p.status === 'successful' || p.status === 'voided');
  const grossSettled = settled.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const paid = Number(encounter.amountPaid) || 0;
  // Legacy visits recorded amountPaid with no payment rows; refund
  // against that. With payment rows, gross settled is the ceiling
  // (amountPaid is already net of completed refunds).
  const ceiling = settled.length ? grossSettled : paid +
    refunds.filter(r => r.status === 'completed' &&
      !parseJson(r.data_json, {}).voidUnpaidBill && !parseJson(r.data_json, {}).voidPendingPayment)
      .reduce((s, r) => s + (Number(r.amount) || 0), 0);
  let completed = 0;
  let reserved = 0;
  const perPayment = new Map();
  refunds.forEach(r => {
    if (r.id === excludeRequestId) return;
    const amt = Number(r.amount) || 0;
    const data = parseJson(r.data_json, {});
    if (data.voidUnpaidBill || data.voidPendingPayment) return; // no money moved
    const allocs = (Array.isArray(data.allocations) && data.allocations.length) ? data.allocations
      : (r.payment_id ? [{ paymentId: r.payment_id, amount: amt }] : []);
    if (r.status === 'completed') {
      completed += amt;
      allocs.forEach(a => perPayment.set(a.paymentId, (perPayment.get(a.paymentId) || 0) + (Number(a.amount) || 0)));
    } else if (r.status === 'pending' || r.status === 'approved') {
      reserved += amt;
      allocs.forEach(a => perPayment.set(a.paymentId, (perPayment.get(a.paymentId) || 0) + (Number(a.amount) || 0)));
    }
  });
  return {
    ceiling: round2(ceiling),
    completed: round2(completed),
    reserved: round2(reserved),
    refundable: round2(Math.max(0, ceiling - completed - reserved)),
    perPayment,
    settled
  };
}

function presentPayment(p, state) {
  const used = state ? (state.perPayment.get(p.id) || 0) : (Number(p.refunded_amount) || 0);
  const reversedAmount = round2(p.reversed_amount);
  const derivedStatus = reversedAmount >= (Number(p.amount) || 0) - EPS && reversedAmount > 0 ? 'reversed'
    : reversedAmount > 0 ? 'partially_reversed' : p.status;
  return {
    id: p.id, amount: round2(p.amount), method: p.method, status: derivedStatus, rawStatus: p.status,
    reference: p.reference || '', receivedAt: p.received_at || p.created_at,
    receivedBy: p.received_by || '',
    refundedAmount: round2(p.refunded_amount),
    refundable: round2(Math.max(0, (Number(p.amount) || 0) - used)),
    voidedAt: p.voided_at || null, reversedAmount, reversedAt: p.reversed_at || null
  };
}

async function getVisitMoney(patientId, visitId) {
  const { encounter, patientName } = await loadVisit(patientId, visitId);
  const payments = await visitPayments(visitId);
  const refunds = await visitRefunds(visitId);
  const state = refundableState(encounter, payments, refunds);
  const billed = billedTotal(encounter);
  const paid = round2(encounter.amountPaid);
  return {
    patientId, visitId, patientName,
    service: encounter.service || '', date: encounter.date || '',
    billed, paid, balance: round2(Math.max(0, billed - paid)),
    paymentStatus: encounter.paymentStatus || (paid > 0 ? 'partial' : 'unpaid'),
    refundable: state.refundable, refundedTotal: state.completed, reservedTotal: state.reserved,
    orders: (encounter.orders || []).map(o => {
      const line = (encounter.billing || []).find(l => l && !l.voided &&
        l.chargeKey === 'order:' + o.id);
      return { id: o.id, item: o.item, type: o.type, status: o.status,
        resultStatus: o.resultStatus, specimenId: o.specimenId || null,
        amount: line ? round2(line.amount) : null,
        cancelRefundPending: Boolean(o.cancelRefundPending) };
    }),
    payments: payments.map(p => presentPayment(p, state)),
    refunds: refunds.map(presentRequest)
  };
}

// Recent visits with money on them, for the refunds page picker.
async function searchVisits(query) {
  const q = '%' + String(query || '').trim().toLowerCase() + '%';
  const rows = await db.prepare(
    'SELECT e.visit_id, e.patient_id, e.date, e.service, e.data_json, p.full_name, p.mobile ' +
    'FROM encounters e JOIN patients p ON p.id = e.patient_id ' +
    'WHERE (LOWER(p.full_name) LIKE ? OR LOWER(e.visit_id) LIKE ? OR LOWER(COALESCE(p.mobile,\'\')) LIKE ?) ' +
    'ORDER BY e.created_at DESC LIMIT 200'
  ).all(q, q, q);
  const out = [];
  for (const row of rows) {
    const enc = parseJson(row.data_json, {});
    if (enc.deleted || enc.deletedAt || enc.status === 'Deleted') continue;
    const paid = Number(enc.amountPaid) || 0;
    const billed = billedTotal(enc);
    if (paid <= 0 && billed <= 0) continue;
    out.push({
      patientId: row.patient_id, visitId: row.visit_id,
      patientName: row.full_name || '', mobile: row.mobile || '',
      date: enc.date || row.date || '', service: enc.service || row.service || '',
      billed, paid, balance: round2(Math.max(0, billed - paid))
    });
    if (out.length >= 50) break;
  }
  return out;
}

function presentRequest(r) {
  const data = parseJson(r.data_json, {});
  return {
    id: r.id, patientId: r.patient_id, visitId: r.visit_id, paymentId: r.payment_id || null,
    kind: r.kind, amount: round2(r.amount), method: r.method || '', reason: r.reason,
    status: r.status,
    requestedBy: r.requested_by_name || '', requestedById: r.requested_by_id || '',
    requestedByRole: r.requested_by_role || '',
    reviewedBy: r.reviewed_by_name || '', reviewNote: r.review_note || '',
    creditNoteNumber: r.credit_note_number || null,
    patientName: data.patientName || '', allocations: data.allocations || [],
    voidUnpaidBill: Boolean(data.voidUnpaidBill), idempotencyKey: data.idempotencyKey || null,
    cancelTest: data.cancelTest || null,
    createdAt: r.created_at, reviewedAt: r.reviewed_at || null, completedAt: r.completed_at || null
  };
}

async function listRequests({ status, from, to, visitId, limit } = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('status = ?'); args.push(status); }
  if (visitId) { where.push('visit_id = ?'); args.push(visitId); }
  if (from) { where.push('substr(created_at,1,10) >= ?'); args.push(from); }
  if (to) { where.push('substr(created_at,1,10) <= ?'); args.push(to); }
  const rows = await db.prepare(
    'SELECT * FROM refund_requests' + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY created_at DESC LIMIT ?'
  ).all(...args, Math.min(500, Math.max(1, Number(limit) || 200)));
  return rows.map(presentRequest);
}

async function getRequest(id) {
  const row = await db.prepare('SELECT * FROM refund_requests WHERE id = ?').get(id);
  return row ? presentRequest(row) : null;
}

async function createRequest({ patientId, visitId, paymentId, kind, amount, reason, actor, idempotencyKey, extraData }) {
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 5) {
    throw fail('Give a reason (at least 5 characters) for the refund/void', 400, 'reason_required');
  }
  const cleanKind = kind === 'void' ? 'void' : kind === 'reversal' ? 'reversal' : 'refund';
  const { encounter, patientName } = await loadVisit(patientId, visitId);
  const payments = await visitPayments(visitId);
  const refunds = await visitRefunds(visitId);
  // Idempotency: a retried submit with the same key returns the original
  // request instead of reserving the money twice.
  const idem = String(idempotencyKey || '').trim().slice(0, 120);
  if (idem) {
    const prior = refunds.find(r => parseJson(r.data_json, {}).idempotencyKey === idem);
    if (prior) return presentRequest(prior);
  }
  // A reversal is a correction entry, not a payment: it can never be
  // reversed/refunded itself.
  if (paymentId && refunds.some(r => r.id === paymentId)) {
    throw fail('A reversal/refund entry cannot itself be reversed. Record a new payment if money is owed back.', 409, 'cannot_reverse_reversal');
  }
  const state = refundableState(encounter, payments, refunds);
  const billed = billedTotal(encounter);
  const paid = Number(encounter.amountPaid) || 0;

  let value = round2(amount);
  let method = '';
  let voidUnpaidBill = false;
  let voidPendingPayment = false;

  if (paymentId) {
    const payment = payments.find(p => p.id === paymentId);
    if (!payment) throw fail('Payment not found on this visit', 404, 'payment_not_found');
    method = payment.method;
    if (payment.status === 'pending') {
      if (cleanKind !== 'void') {
        throw fail('That payment has not settled; void it instead of refunding/reversing', 409, 'payment_not_settled');
      }
      const clash = refunds.some(r => r.payment_id === paymentId &&
        (r.status === 'pending' || r.status === 'approved'));
      if (clash) throw fail('A void is already pending for that payment', 409, 'already_pending');
      value = round2(payment.amount);
      voidPendingPayment = true;
    } else if (payment.status === 'successful' || payment.status === 'voided') {
      const perPaymentRefundable = round2(Math.max(0,
        (Number(payment.amount) || 0) - (state.perPayment.get(payment.id) || 0)));
      if (cleanKind === 'void') {
        // A settled void always takes the full remaining amount.
        value = perPaymentRefundable;
        if (value <= EPS) throw fail('Nothing left to void on that payment', 409, 'nothing_refundable');
      } else {
        if (!Number.isFinite(value) || value <= 0) throw fail('Enter an amount above zero', 400, 'invalid_amount');
        if (value > perPaymentRefundable + EPS) {
          throw fail((cleanKind === 'reversal' ? 'Reversal' : 'Refund') + ' exceeds what remains on that payment (GHS ' +
            perPaymentRefundable.toFixed(2) + '), counting refunds already completed or pending',
            409, 'over_refund', { refundable: perPaymentRefundable });
        }
      }
    } else {
      throw fail('That payment cannot be refunded or voided (status ' + payment.status + ')', 409, 'payment_not_refundable');
    }
  } else if (cleanKind === 'void' && paid <= EPS && state.ceiling <= EPS) {
    // Void an unpaid bill: no money has moved.
    if (billed <= EPS) throw fail('This visit has no unpaid bill to void', 409, 'nothing_to_void');
    const clash = refunds.some(r => (r.status === 'pending' || r.status === 'approved') &&
      parseJson(r.data_json, {}).voidUnpaidBill);
    if (clash) throw fail('A void of this bill is already pending', 409, 'already_pending');
    value = billed;
    method = 'No payment taken';
    voidUnpaidBill = true;
  } else {
    if (cleanKind === 'void') {
      throw fail('Choose the settled payment to void', 400, 'payment_required');
    }
    if (cleanKind === 'reversal' && state.settled.length) {
      throw fail('Choose the specific payment to reverse', 400, 'payment_required');
    }
    if (!Number.isFinite(value) || value <= 0) throw fail('Enter a refund amount above zero', 400, 'invalid_amount');
    if (value > state.refundable + EPS) {
      throw fail('Refund exceeds the refundable amount (GHS ' + state.refundable.toFixed(2) +
        '), counting refunds already completed or pending', 409, 'over_refund',
        { refundable: state.refundable });
    }
    const lastSettled = state.settled[state.settled.length - 1];
    method = lastSettled ? lastSettled.method : (encounter.paymentMethod || 'Cash');
  }

  const id = uuid();
  const now = new Date().toISOString();
  const data = Object.assign({}, extraData || {}, { patientName, voidUnpaidBill, voidPendingPayment, allocations: [], idempotencyKey: idem || undefined });
  await db.prepare(
    'INSERT INTO refund_requests (id, patient_id, visit_id, payment_id, kind, amount, method, reason, status, ' +
    'requested_by_id, requested_by_name, requested_by_role, data_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(id, patientId, visitId, paymentId || null, cleanKind, value, method, cleanReason, 'pending',
    actor.id || null, actor.name, actor.role, JSON.stringify(data), now);
  // v8.9.6: the refund/reversal ID is permanently reserved; the
  // original payment, receipt and invoice IDs are never changed or
  // reused by a refund — this entry only references them.
  await reservedIds.reserveId('refund', id, { ownerRef: visitId, source: 'refund-request' });
  if (paymentId) await reservedIds.reserveId('payment', paymentId, {
    ownerRef: visitId, source: 'refund-request' });
  await writeAudit({ user: actor }, cleanKind === 'void' ? 'refund.void_requested' : cleanKind === 'reversal' ? 'payment.reversal_requested' : 'refund.requested', {
    entity: 'refund_request', entityId: id, patientId, patientName, visitId,
    after: { kind: cleanKind, amount: value, method, paymentId: paymentId || null },
    note: (cleanKind === 'void' ? 'Void' : cleanKind === 'reversal' ? 'Reversal' : 'Refund') + ' requested: GHS ' + value.toFixed(2) +
      ' by ' + method + ' — ' + cleanReason
  });
  return getRequest(id);
}

// v8.9.6: credit/reversal note numbers come from the monotonic
// id_sequences series and are permanently reserved — the old COUNT(*)+1
// reused a number after a refund row was deleted. CN and RV share one
// daily series; reserved candidates are skipped (burned).
async function nextCreditNoteNumber(now, prefix, refundId) {
  prefix = prefix || 'CN';
  const allocated = await reservedIds.allocateId('credit_note', {
    config: { pattern: prefix + '-{YYYY}{MM}{DD}-{seq:4}', reset: 'daily',
      facilityShort: 'DC' },
    date: new Date(now),
    ownerRef: refundId || null,
    source: prefix === 'RV' ? 'reversal-note' : 'credit-note'
  });
  return allocated.id;
}

async function commissionSnapshot(encounter) {
  try {
    const commission = require('./commission');
    const name = String(encounter.referringDoctorName || '').split('·')[0].trim();
    if (!encounter.referringDoctorId && (!name || /^walk-?in$/i.test(name))) return null;
    const data = await commission.computeIncome({ from: '0001-01-01', to: dayClose.today() });
    const doc = data.doctors.find(d =>
      (encounter.referringDoctorId && d.id === encounter.referringDoctorId) ||
      d.name.toLowerCase() === name.toLowerCase());
    return doc ? { doctorId: doc.id, doctorName: doc.name, due: doc.due, overpaid: doc.overpaid } : null;
  } catch (e) { return null; }
}

async function reviewRequest({ id, action, note, overrideReason, actor }) {
  const row = await db.prepare('SELECT * FROM refund_requests WHERE id = ?').get(id);
  if (!row) throw fail('Refund request not found', 404, 'not_found');
  if (row.status !== 'pending') {
    throw fail('This request has already been ' + row.status, 409, 'already_reviewed');
  }
  const data = parseJson(row.data_json, {});
  const now = new Date().toISOString();

  if (action === 'reject') {
    const cas = await db.prepare(
      "UPDATE refund_requests SET status = 'rejected', reviewed_by_id = ?, reviewed_by_name = ?, " +
      "review_note = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'"
    ).run(actor.id || null, actor.name, String(note || '').trim().slice(0, 300), now, id);
    if (!cas.changes) throw fail('This request has already been reviewed', 409, 'already_reviewed');
    await writeAudit({ user: actor }, 'refund.rejected', {
      entity: 'refund_request', entityId: id, patientId: row.patient_id,
      patientName: data.patientName || '', visitId: row.visit_id,
      note: 'Refund/void request rejected' + (note ? ': ' + String(note).trim() : '')
    });
    if (data.cancelTest && data.cancelTest.orderId) {
      // v8.9.36: rejection releases the hold — the test is active again.
      const cancelRefund = require('./cancel-refund');
      await cancelRefund.clearHoldByOrder(row.patient_id, row.visit_id,
        data.cancelTest.orderId);
      const ctx = await cancelRefund.loadContext(row.patient_id, row.visit_id,
        data.cancelTest.orderId).catch(() => null);
      if (ctx) await cancelRefund.notifyCancelEvent(actor, ctx, 'rejected',
        String(note || '').trim() || row.reason);
    }
    return getRequest(id);
  }
  if (action !== 'approve') throw fail('Choose approve or reject', 400, 'invalid_action');

  // Second-person rule, consistent with the deletion policy setting.
  const policy = await deletionPolicy.getPolicy();
  if (policy.secondPerson && row.requested_by_id &&
      String(row.requested_by_id) === String(actor.id)) {
    throw fail('A different administrator must approve this refund (second-person rule is on)',
      403, 'second_admin_required');
  }

  // Money moves today: a locked day blocks completion unless an admin
  // overrides with a reason (audited below).
  const lockPayments = await visitPayments(row.visit_id).catch(() => []);
  const override = await dayClose.assertDayOpen(dayClose.today(), {
    role: actor.role, effectiveRoles: actor.effectiveRoles,
    collectorIds: lockPayments.map(p => p.received_by_id).filter(Boolean),
    reason: overrideReason
  });

  const { patient, encounter, patientName } = await loadVisit(row.patient_id, row.visit_id);
  const commissionBefore = await commissionSnapshot(encounter);
  const amount = round2(row.amount);
  const allocations = [];

  await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    // Re-read inside the transaction and re-validate against other
    // completed/pending requests (excluding this one).
    const fresh = await db.prepare(`SELECT * FROM refund_requests WHERE id = ?${db.postgres ? ' FOR UPDATE' : ''}`).get(id);
    if (!fresh || fresh.status !== 'pending') {
      throw fail('This request has already been reviewed', 409, 'already_reviewed');
    }
    const freshVisit = await loadVisit(row.patient_id, row.visit_id);
    const payments = await visitPayments(row.visit_id);
    const refunds = await visitRefunds(row.visit_id);
    const state = refundableState(freshVisit.encounter, payments, refunds, id);
    const enc = freshVisit.encounter;

    // v8.9.36 combined Cancel test + refund: approval cancels the
    // order/specimen and voids its bill line in THIS transaction, so
    // money and lab work can never disagree. If the test somehow
    // became validated/delivered while pending, the whole approval
    // aborts and the request stays pending for the admin to reject
    // or handle as refund-only.
    let cancelApplied = null;
    if (data.cancelTest && data.cancelTest.orderId) {
      const cancelRefund = require('./cancel-refund');
      const orderRow = await db.prepare(
        'SELECT * FROM orders WHERE id = ? AND encounter_id = ? AND patient_id = ?'
      ).get(data.cancelTest.orderId, row.visit_id, row.patient_id);
      if (!orderRow) {
        throw fail('The test linked to this refund was not found; nothing was changed',
          409, 'order_not_found');
      }
      let study = null;
      if (String(orderRow.type || '').toLowerCase() !== 'laboratory') {
        study = await db.prepare(
          'SELECT id, status, accession_number FROM imaging_studies WHERE order_id = ?'
        ).get(orderRow.id).catch(() => null);
      }
      const stageNow = cancelRefund.orderStage(orderRow,
        parseJson(orderRow.data_json, {}), study);
      if (!['not-collected', 'received', 'run-unvalidated'].includes(stageNow)) {
        throw fail('This test is now ' + stageNow + ', so it cannot be cancelled. ' +
          'Reject this combined request and use a refund-only request instead; ' +
          'the result stays on the record.',
          409, 'validated_test_locked', { stage: stageNow });
      }
      cancelApplied = await cancelRefund.applyCancellation({
        encounter: enc, orderRow, actorName: actor.name,
        reason: row.reason, now, refundId: id
      });
      cancelApplied.orderRow = orderRow;
      cancelApplied.stage = stageNow;
    }

    if (data.voidPendingPayment) {
      const payment = payments.find(p => p.id === row.payment_id);
      if (!payment || payment.status !== 'pending') {
        throw fail('That payment is no longer pending', 409, 'payment_not_pending');
      }
      // v8.9.13: a voided PENDING payment is 'cancelled', not
      // 'voided' — 'voided' means a settled payment was handed back
      // and stays in gross collections with a negative refund entry.
      // A cancelled pending payment never settled and must never
      // appear in income/cash-up/day-close at all.
      await db.prepare(
        "UPDATE billing_payments SET status = 'cancelled', voided_at = ? WHERE id = ?"
      ).run(now, payment.id);
      allocations.push({ paymentId: payment.id, amount, method: payment.method });
    } else if (data.voidUnpaidBill) {
      if ((Number(enc.amountPaid) || 0) > EPS) {
        throw fail('Money has since been taken on this visit; refund it instead of voiding the bill',
          409, 'visit_now_paid');
      }
      (enc.billing || []).forEach(line => {
        if (line && !line.voided) {
          line.voided = true;
          line.voidReason = row.reason;
          line.voidedAt = now;
          line.voidedBy = actor.name;
        }
      });
      enc.voidedAt = now;
      enc.paymentStatus = 'unpaid';
    } else {
      if (amount > state.refundable + EPS) {
        throw fail('Refund exceeds the refundable amount (GHS ' + state.refundable.toFixed(2) + ')',
          409, 'over_refund', { refundable: state.refundable });
      }
      // Allocate: the named payment first, else oldest settled first.
      let remaining = amount;
      const ordered = row.payment_id
        ? payments.filter(p => p.id === row.payment_id)
        : state.settled;
      for (const payment of ordered) {
        if (remaining <= EPS) break;
        const room = round2(Math.max(0,
          (Number(payment.amount) || 0) - (state.perPayment.get(payment.id) || 0)));
        const take = round2(Math.min(room, remaining));
        if (take <= EPS) continue;
        const newRefunded = round2((Number(payment.refunded_amount) || 0) + take);
        const newReversed = round2((Number(payment.reversed_amount) || 0) + (row.kind === 'reversal' ? take : 0));
        const fullyVoided = row.kind === 'void' &&
          newRefunded >= (Number(payment.amount) || 0) - EPS;
        // Original payment is marked, never deleted. Status stays
        // successful/voided in the ledger so gross income still shows the
        // original collection and this reversal deducts as a negative
        // collection; presentPayment derives reversed/partially_reversed.
        await db.prepare(
          'UPDATE billing_payments SET refunded_amount = ?, reversed_amount = ?, reversed_at = ?, voided_at = ?, status = ? WHERE id = ?'
        ).run(newRefunded, newReversed, row.kind === 'reversal' ? now : (payment.reversed_at || null),
          fullyVoided ? now : (payment.voided_at || null),
          fullyVoided ? 'voided' : payment.status, payment.id);
        allocations.push({ paymentId: payment.id, amount: take, method: payment.method });
        remaining = round2(remaining - take);
      }
      if (remaining > EPS && state.settled.length) {
        throw fail('Refund exceeds the refundable amount on the settled payments', 409, 'over_refund');
      }
      // Legacy visit (no payment rows): remaining is covered by
      // amountPaid itself; the encounter adjustment below is the record.
      enc.amountPaid = round2(Math.max(0, (Number(enc.amountPaid) || 0) - amount));
      const billed = billedTotal(enc);
      enc.totalAmount = billed;
      if (enc.amountPaid > billed + EPS) {
        // Partial refund on a cancelled test can leave money still
        // refund-due; keep it visible instead of hiding it.
        enc.overpayment = round2(enc.amountPaid - billed);
        enc.paymentStatus = 'paid';
      } else {
        delete enc.overpayment;
        enc.paymentStatus = billed > 0 && enc.amountPaid + EPS >= billed ? 'paid'
          : enc.amountPaid > EPS ? 'partial' : 'unpaid';
      }
    }

    const creditNoteNumber = await nextCreditNoteNumber(now, row.kind === 'reversal' ? 'RV' : 'CN', id);
    enc.refunds = Array.isArray(enc.refunds) ? enc.refunds : [];
    enc.refunds.push({
      id, creditNoteNumber, kind: row.kind, amount, method: row.method,
      reason: row.reason, at: now, by: actor.name,
      requestedBy: row.requested_by_name || ''
    });
    if (row.kind === 'reversal') {
      enc.reversals = Array.isArray(enc.reversals) ? enc.reversals : [];
      enc.reversals.push({ id, reversalNoteNumber: creditNoteNumber, amount, method: row.method,
        reason: row.reason, at: now, by: actor.name, allocations });
    }
    freshVisit.patient.encounters = freshVisit.patient.encounters.map(e =>
      e.visitId === row.visit_id ? enc : e);
    await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(freshVisit.patient), now, row.patient_id);
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
      .run(JSON.stringify(enc), row.visit_id);

    const newData = Object.assign({}, data, {
      allocations, patientName,
      history: (data.history || []).concat([{ action: 'approved', at: now, by: actor.name }]),
      dayLockOverride: override || undefined
    });
    const cas = await db.prepare(
      "UPDATE refund_requests SET status = 'completed', reviewed_by_id = ?, reviewed_by_name = ?, " +
      "review_note = ?, reviewed_at = ?, completed_at = ?, credit_note_number = ?, data_json = ? " +
      "WHERE id = ? AND status = 'pending'"
    ).run(actor.id || null, actor.name, String(note || '').trim().slice(0, 300), now, now,
      creditNoteNumber, JSON.stringify(newData), id);
    if (!cas.changes) throw fail('This request has already been reviewed', 409, 'already_reviewed');
    await db.exec('COMMIT');

    await writeAudit({ user: actor }, row.kind === 'void' ? 'refund.voided' : row.kind === 'reversal' ? 'payment.reversal_completed' : 'refund.completed', {
      entity: 'refund_request', entityId: id, patientId: row.patient_id,
      patientName, visitId: row.visit_id,
      after: { kind: row.kind, amount, method: row.method, creditNoteNumber, allocations },
      note: (row.kind === 'void' ? 'Void' : row.kind === 'reversal' ? 'Reversal' : 'Refund') + ' completed: GHS ' + amount.toFixed(2) +
        ' by ' + row.method + ' · ' + (row.kind === 'reversal' ? 'reversal note ' : 'credit note ') + creditNoteNumber + ' — ' + row.reason +
        (override ? ' · day-lock override: ' + override.reason : '')
    });
    if (cancelApplied) {
      const cancelRefund = require('./cancel-refund');
      await writeAudit({ user: actor }, 'order.cancelled_refund_completed', {
        entity: 'order', entityId: data.cancelTest.orderId,
        patientId: row.patient_id, patientName, visitId: row.visit_id,
        specimenId: cancelApplied.specimenId || undefined,
        panel: cancelApplied.orderRow.item,
        after: { status: 'Cancelled', voidedAmount: cancelApplied.voidedAmount,
          refundAmount: amount, creditNoteNumber, stage: cancelApplied.stage },
        note: 'Cancelled ' + cancelApplied.orderRow.item + ' and refunded GHS ' +
          amount.toFixed(2) + ' · credit note ' + creditNoteNumber +
          ' — ' + row.reason + '. IDs stay reserved, never reused.'
      });
      const ctx = await cancelRefund.loadContext(row.patient_id, row.visit_id,
        data.cancelTest.orderId).catch(() => null);
      if (ctx) await cancelRefund.notifyCancelEvent(actor, ctx, 'completed',
        'Refund completed · credit note ' + creditNoteNumber);
    }
    const result = await getRequest(id);
    if (cancelApplied) {
      result.cancelledTest = { orderId: data.cancelTest.orderId,
        item: cancelApplied.orderRow.item, status: 'Cancelled',
        specimenId: cancelApplied.specimenId,
        voidedAmount: cancelApplied.voidedAmount };
    }
    const commissionAfter = await commissionSnapshot(enc);
    if (commissionBefore || commissionAfter) {
      result.commissionEffect = {
        doctorName: (commissionAfter || commissionBefore).doctorName,
        dueBefore: commissionBefore ? commissionBefore.due : 0,
        dueAfter: commissionAfter ? commissionAfter.due : 0,
        overpaidAfter: commissionAfter ? commissionAfter.overpaid : 0
      };
    }
    const money = await getVisitMoney(row.patient_id, row.visit_id);
    result.visit = { billed: money.billed, paid: money.paid, balance: money.balance, refundable: money.refundable };
    return result;
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (e) { /* already closed */ }
    throw error;
  }
}

// Completed refunds/voids in a period (income report / cash-up / day close).
async function summaryForPeriod(from, to) {
  let rows = [];
  try {
    rows = await db.prepare(
      "SELECT * FROM refund_requests WHERE status = 'completed' " +
      'AND substr(completed_at,1,10) >= ? AND substr(completed_at,1,10) <= ? ORDER BY completed_at'
    ).all(from, to);
  } catch (e) { rows = []; }
  // Voids of unpaid bills / pending payments move no money.
  rows = rows.filter(r => { const d = parseJson(r.data_json, {}); return !d.voidUnpaidBill && !d.voidPendingPayment; });
  const byMethod = {};
  const byDay = {};
  const byKind = {};
  let total = 0;
  rows.forEach(r => {
    const amt = Number(r.amount) || 0;
    total += amt;
    byMethod[r.method || 'Other'] = round2((byMethod[r.method || 'Other'] || 0) + amt);
    byKind[r.kind || 'refund'] = round2((byKind[r.kind || 'refund'] || 0) + amt);
    const day = String(r.completed_at || '').slice(0, 10);
    byDay[day] = round2((byDay[day] || 0) + amt);
  });
  return { total: round2(total), count: rows.length, byMethod, byDay, byKind, rows: rows.map(presentRequest) };
}

module.exports = {
  createRequest, reviewRequest, listRequests, getRequest,
  getVisitMoney, searchVisits, summaryForPeriod, presentRequest, round2
};
