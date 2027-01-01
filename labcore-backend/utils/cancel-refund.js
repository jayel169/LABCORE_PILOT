// utils/cancel-refund.js — v8.9.36 combined "Cancel test + refund".
//
// Jacob's workflow: refunding and cancelling a test used to be two
// separate actions, so staff could refund and accidentally leave the
// sample active in the lab. This module joins them:
//
//   preview   exact patient/visit/test/specimen, stage, billed/paid,
//             suggested + maximum refund, balance after — all computed
//             server-side (client order objects carry no price).
//   request   receptionist/billing/admin, reason + confirmation. The
//             order is put ON HOLD (cancelRefundPending) so the lab
//             cannot receive/enter/validate it while approval is
//             pending, and a normal refund request is raised carrying
//             data_json.cancelTest. Money does not move yet.
//   approve   (utils/refunds.js reviewRequest) cancels the order +
//             specimen, voids the bill line and completes the refund
//             in ONE transaction, then notifies lab + reception.
//   reject    clears the hold; the test becomes workable again.
//   amount 0  nothing was paid for this test (or the payment covers
//             the remaining tests): cancel immediately, no refund
//             request, audited — same authority as Remove test.
//
// Validated/delivered (or signed imaging) tests can never be
// cancelled here: preview says so plainly and the UI offers the
// refund-only path instead. IDs are never reused: patient, visit,
// order, specimen/sample, payment and receipt IDs stay exactly as
// issued; the refund/credit note gets its own new reserved number.
'use strict';

const { v4: uuid } = require('uuid');
const db = require('../db');
const { writeAudit } = require('./audit');
const { notifyRoles, buildLink } = require('./notify');
const refunds = require('./refunds');

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.005;

function fail(message, status, error, extra) {
  return Object.assign(new Error(message),
    { status: status || 400, error: error || 'cancel_refund_error' }, extra || {});
}
function parseJson(s, fallback) {
  try { return JSON.parse(s || ''); } catch (e) { return fallback; }
}

// Stage of one order. Mirrors routes/encounters.js orderStage, with
// finer labels for the preview: not-collected / received /
// run-unvalidated / validated / delivered / cancelled / deleted.
function orderStage(row, saved, study) {
  const status = String(row.status || '');
  const resultStatus = String(row.result_status || (saved && saved.resultStatus) || '');
  if (row.deleted_at || status === 'Deleted' || status === 'deleted') return 'deleted';
  if (status === 'Cancelled' || resultStatus === 'Cancelled') return 'cancelled';
  if (resultStatus === 'Delivered' || status === 'Delivered' ||
      (saved && (saved.resultStatus === 'Delivered' || saved.status === 'Delivered' ||
                 saved.deliveredAt))) return 'delivered';
  if (row.validated_at || resultStatus === 'Validated' || status === 'Completed') {
    return 'validated';
  }
  if (study && ['Reported', 'Verified', 'Released', 'Amended'].includes(study.status)) {
    return 'validated'; // signed imaging report — locked like a validated lab test
  }
  // Ever validated (then amended back to an unvalidated-looking
  // state) is still locked: the result was final once.
  if (saved && (saved.previousValidation || saved.amended ||
      (Array.isArray(saved.amendments) && saved.amendments.length))) {
    return 'validated';
  }
  const results = (saved && saved.results) || {};
  const hasResults = results && typeof results === 'object' &&
    Object.keys(results).some(k => {
      const v = results[k];
      return v != null && String(typeof v === 'object' ? (v.value ?? '') : v).trim() !== '';
    });
  if (hasResults || row.entered_at ||
      ['Awaiting Validation', 'Preliminary'].includes(status) ||
      ['Draft', 'Preliminary', 'Awaiting Validation'].includes(resultStatus)) {
    return 'run-unvalidated';
  }
  if (row.specimen_id || status === 'Specimen Received' || status === 'In Progress' ||
      resultStatus === 'Rejected' ||
      (study && ['In Progress', 'Acquired', 'With Radiologist'].includes(study.status))) {
    return 'received';
  }
  return 'not-collected';
}

const STAGE_LABELS = {
  'not-collected': 'Requested — sample not collected yet',
  'received': 'Sample received — not run yet',
  'run-unvalidated': 'Sample run / result entered — not validated yet',
  'validated': 'Validated — result is final',
  'delivered': 'Delivered — patient already has the result',
  'cancelled': 'Already cancelled',
  'deleted': 'Deleted'
};

async function loadContext(patientId, visitId, orderId) {
  const prow = await db.prepare(
    'SELECT data_json, full_name FROM patients WHERE id = ?').get(patientId);
  if (!prow) throw fail('Patient not found', 404, 'patient_not_found');
  const patient = parseJson(prow.data_json, {});
  const encounter = (patient.encounters || []).find(e => e.visitId === visitId);
  if (!encounter) throw fail('Visit not found for this patient', 404, 'encounter_not_found');
  if (encounter.deleted || encounter.deletedAt || encounter.status === 'Deleted') {
    throw fail('This visit has been deleted', 409, 'encounter_deleted');
  }
  const row = await db.prepare(
    'SELECT * FROM orders WHERE id = ? AND encounter_id = ? AND patient_id = ?'
  ).get(orderId, visitId, patientId);
  if (!row) throw fail('That test request was not found on this visit', 404, 'order_not_found');
  const saved = parseJson(row.data_json, {});
  let study = null;
  if (String(row.type || '').toLowerCase() !== 'laboratory') {
    study = await db.prepare(
      'SELECT id, status, accession_number, modality FROM imaging_studies WHERE order_id = ?'
    ).get(row.id).catch(() => null);
  }
  return {
    patient, encounter, row, saved, study,
    patientName: prow.full_name || patient.fullName || '',
    stage: orderStage(row, saved, study)
  };
}

function testBillLines(encounter, orderId, studyId) {
  return (encounter.billing || []).filter(l => l && !l.voided &&
    (l.chargeKey === 'order:' + orderId ||
     (studyId && l.chargeKey === 'imaging-study:' + studyId)));
}
function testBillLine(encounter, orderId, studyId) {
  return testBillLines(encounter, orderId, studyId)[0] || null;
}

// Server-computed preview. Money allocation rule for multiple tests /
// partial payment: cancelling this test drops the bill by its line
// amount; whatever was paid above the remaining bill is the refund
// due (suggested). Staff may refund less (e.g. consumables used) or
// more, up to the test price and the refundable ceiling — refunding
// more than the suggested amount reopens a balance on the visit.
async function previewCancelTest({ patientId, visitId, orderId }) {
  const ctx = await loadContext(patientId, visitId, orderId);
  const { encounter, row, saved, study, stage } = ctx;
  const money = await refunds.getVisitMoney(patientId, visitId);
  const line = testBillLine(encounter, orderId, study && study.id);
  const resolvedLines = testBillLines(encounter, orderId, study && study.id);
  const testAmount = round2(resolvedLines.length
    ? resolvedLines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0)
    : (saved.price != null ? saved.price : saved.amount));
  const billedAfter = round2(Math.max(0, money.billed - testAmount));
  const suggestedRefund = round2(Math.max(0,
    Math.min(money.paid - billedAfter, money.refundable, testAmount)));
  const maxRefund = round2(Math.min(testAmount, money.refundable));
  const cancellable = ['not-collected', 'received', 'run-unvalidated'].includes(stage);
  const pending = saved.cancelRefundPending || null;
  return {
    patientId, patientName: ctx.patientName, visitId,
    orderId: row.id, item: row.item, type: row.type,
    specimenId: row.specimen_id || saved.specimenId || null,
    accessionNumber: study ? (study.accession_number || null) : null,
    stage, stageLabel: STAGE_LABELS[stage] || stage,
    cancellable,
    refundOnly: stage === 'validated' || stage === 'delivered',
    alreadyCancelled: stage === 'cancelled' || stage === 'deleted',
    pendingRequestId: pending ? (pending.requestId || null) : null,
    testAmount, hasBillLine: Boolean(line),
    billed: money.billed, paid: money.paid, balance: money.balance,
    refundable: money.refundable, refundedTotal: money.refundedTotal,
    reservedTotal: money.reservedTotal,
    billedAfter, suggestedRefund, maxRefund,
    balanceAfterSuggested: round2(Math.max(0,
      billedAfter - (money.paid - suggestedRefund))),
    overpaymentAfterSuggested: round2(Math.max(0,
      (money.paid - suggestedRefund) - billedAfter)),
    idsReserved: true,
    warning: stage === 'validated' || stage === 'delivered'
      ? 'This result is already ' + stage + '. The test and result will NOT ' +
        'be cancelled, changed or deleted. You can only request a refund; ' +
        'when it is approved the balance reopens by the refunded amount.'
      : null
  };
}

async function persistSnapshots(patientId, visitId, patient, encounter) {
  const now = new Date().toISOString();
  patient.encounters = (patient.encounters || []).map(e =>
    e.visitId === visitId ? encounter : e);
  await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(patient), now, patientId);
  const erow = await db.prepare(
    'SELECT data_json FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(visitId, patientId);
  if (erow) {
    const encData = parseJson(erow.data_json, {});
    encData.orders = encounter.orders;
    encData.billing = encounter.billing;
    for (const key of ['amountPaid', 'paymentStatus', 'overpayment',
      'billingAdjustments', 'totalAmount', 'refunds', 'reversals']) {
      if (encounter[key] != null) encData[key] = encounter[key];
      else delete encData[key];
    }
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ? AND patient_id = ?')
      .run(JSON.stringify(encData), visitId, patientId);
  }
  if (Array.isArray(patient.orders)) {
    const ids = new Set((encounter.orders || []).map(o => o.id));
    patient.orders = patient.orders.filter(o => !ids.has(o.id))
      .concat(encounter.orders || []);
    await db.prepare('UPDATE patients SET data_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(patient), now, patientId);
  }
}

// Put / clear the approval hold on the order row + snapshots so every
// screen (and the validation/specimen guards) can see it.
async function setHold(ctx, hold) {
  const { patient, encounter, row, saved } = ctx;
  const nextSaved = Object.assign({}, saved);
  if (hold) nextSaved.cancelRefundPending = hold;
  else delete nextSaved.cancelRefundPending;
  await db.prepare('UPDATE orders SET data_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(nextSaved), new Date().toISOString(), row.id);
  encounter.orders = (encounter.orders || []).map(o => {
    if (o.id !== row.id) return o;
    const copy = Object.assign({}, o);
    if (hold) copy.cancelRefundPending = hold;
    else delete copy.cancelRefundPending;
    return copy;
  });
  await persistSnapshots(row.patient_id, row.encounter_id, patient, encounter);
  ctx.saved = nextSaved;
}

async function clearHoldByOrder(patientId, visitId, orderId) {
  try {
    const ctx = await loadContext(patientId, visitId, orderId);
    if (ctx.saved.cancelRefundPending) await setHold(ctx, null);
  } catch (e) { /* best effort — rejection must not fail on hold cleanup */ }
}

// Cancel the order inside the caller's transaction. Mutates the
// encounter snapshot object (orders + billing); caller persists
// patient/encounter snapshots. Returns what was voided.
async function applyCancellation({ encounter, orderRow, actorName, reason, now, refundId }) {
  const saved = parseJson(orderRow.data_json, {});
  const cancelledSnapshot = Object.assign({}, saved, {
    id: orderRow.id, encounterId: orderRow.encounter_id,
    patientId: orderRow.patient_id, type: orderRow.type,
    item: orderRow.item, status: 'Cancelled', resultStatus: 'Cancelled',
    specimenId: orderRow.specimen_id || saved.specimenId || null,
    cancelledAt: now, cancelledBy: actorName,
    cancelReason: reason,
    cancelRefundRequestId: refundId || null,
    previousStatus: orderRow.status,
    previousResultStatus: orderRow.result_status || null
  });
  delete cancelledSnapshot.cancelRefundPending;
  encounter.orders = (encounter.orders || []).filter(o => o.id !== orderRow.id);
  encounter.orders.push(cancelledSnapshot);

  let studyId = null;
  if (String(orderRow.type || '').toLowerCase() !== 'laboratory') {
    const studyRow = await db.prepare(
      'SELECT id FROM imaging_studies WHERE order_id = ?').get(orderRow.id).catch(() => null);
    studyId = studyRow && studyRow.id;
  }
  let voidedAmount = 0;
  for (const line of encounter.billing || []) {
    if (line && !line.voided &&
        (line.chargeKey === 'order:' + orderRow.id ||
         (studyId && line.chargeKey === 'imaging-study:' + studyId))) {
      line.voided = true;
      line.voidedAt = now;
      line.voidedBy = actorName;
      line.voidReason = 'Test cancelled with refund: ' + reason;
      voidedAmount = round2(voidedAmount + (Number(line.amount) || 0));
    }
  }
  encounter.billingAdjustments = (Array.isArray(encounter.billingAdjustments)
    ? encounter.billingAdjustments : []).concat([{
    type: 'test-cancelled-refund', orderId: orderRow.id, item: orderRow.item,
    voidedAmount, reason, refundRequestId: refundId || null,
    at: now, by: actorName
  }]);

  await db.prepare(
    'UPDATE orders SET status = ?, result_status = ?, data_json = ?, updated_at = ? WHERE id = ?'
  ).run('Cancelled', 'Cancelled', JSON.stringify(cancelledSnapshot), now, orderRow.id);

  if (String(orderRow.type || '').toLowerCase() !== 'laboratory') {
    await db.prepare(
      "UPDATE imaging_studies SET status = 'Cancelled', cancelled_reason = ?, updated_at = ? " +
      "WHERE order_id = ? AND status NOT IN ('Reported', 'Verified', 'Released', 'Amended', 'Cancelled')"
    ).run(reason, now, orderRow.id).catch(() => {});
  }
  const specimenId = orderRow.specimen_id || saved.specimenId || null;
  if (specimenId) {
    const others = await db.prepare(
      "SELECT COUNT(*) AS n FROM orders WHERE specimen_id = ? AND id <> ? " +
      "AND status <> 'Cancelled'").get(specimenId, orderRow.id);
    if (!others || !others.n) {
      await db.prepare(
        'INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note) ' +
        'VALUES (?, ?, ?, ?, ?, ?)'
      ).run('SEV-' + uuid(), specimenId, 'Cancelled', now, actorName,
        'Test ' + orderRow.item + ' cancelled with refund: ' + reason).catch(() => {});
    }
  }
  return { voidedAmount, specimenId, cancelledSnapshot };
}

function recomputeMoney(encounter) {
  const billed = round2((encounter.billing || []).filter(l => l && !l.voided)
    .reduce((s, l) => s + (Number(l.amount) || 0), 0));
  const paid = round2(encounter.amountPaid);
  encounter.totalAmount = billed;
  if (paid > billed + EPS) {
    encounter.overpayment = round2(paid - billed);
    encounter.paymentStatus = 'paid';
  } else {
    delete encounter.overpayment;
    encounter.paymentStatus = billed > 0 && paid + EPS >= billed ? 'paid'
      : paid > EPS ? 'partial' : 'unpaid';
  }
  return { billed, paid, balance: round2(Math.max(0, billed - paid)),
    overpayment: encounter.overpayment || 0 };
}

async function notifyCancelEvent(actor, ctx, event, extraBody) {
  const isLab = String(ctx.row.type || '').toLowerCase() === 'laboratory';
  const roles = isLab ? ['scientist', 'receptionist']
    : ['radiographer', 'sonographer', 'receptionist'];
  const titles = {
    pending: 'Cancel test + refund awaiting approval — do not run this test',
    completed: 'Test cancelled and refund completed',
    rejected: 'Cancel test + refund rejected — test is active again',
    cancelledNoRefund: 'Test cancelled — no refund due'
  };
  await notifyRoles({ user: actor }, roles, {
    kind: 'cancel-test-refund', type: event === 'rejected' ? 'info' : 'warning',
    icon: '🧪',
    title: titles[event] || titles.pending,
    body: ctx.row.item + ' (visit ' + ctx.row.encounter_id + ')' +
      (ctx.row.specimen_id ? ' · specimen ' + ctx.row.specimen_id : '') +
      (extraBody ? ' — ' + extraBody : ''),
    link: buildLink('requests.html', { q: ctx.row.encounter_id }),
    dedupeKey: 'cancel-refund:' + event + ':' + ctx.row.id + ':' +
      (extraBody ? extraBody.slice(0, 40) : ''),
    entity: 'order', entityId: ctx.row.id,
    patientId: ctx.row.patient_id, patientName: ctx.patientName,
    visitId: ctx.row.encounter_id,
    meta: { event: 'cancel-test-refund.' + event, orderId: ctx.row.id }
  }).catch(() => {});
}

// Create the combined request (or cancel immediately when no refund
// is due / requested). Permission is enforced by the route (money
// role + billing.refunds for custom roles); approval stays admin-only
// with the second-person rule in utils/refunds.js.
async function createCombined({ patientId, visitId, orderId, amount, reason,
  confirm, actor, idempotencyKey }) {
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 5) {
    throw fail('Give a reason (at least 5 characters) for cancelling this test',
      400, 'reason_required');
  }
  if (!confirm) {
    throw fail('Confirm that you understand the test will be cancelled and ' +
      'the refund needs administrator approval', 400, 'confirmation_required');
  }
  const preview = await previewCancelTest({ patientId, visitId, orderId });
  if (preview.alreadyCancelled) {
    throw fail('This test was already cancelled and cannot be cancelled again',
      409, 'order_already_cancelled', { stage: preview.stage });
  }
  if (preview.refundOnly) {
    throw fail(preview.warning, 409, 'validated_test_locked',
      { stage: preview.stage, refundOnly: true });
  }
  if (preview.pendingRequestId) {
    throw fail('A cancel test + refund request is already pending approval for this test',
      409, 'already_pending', { requestId: preview.pendingRequestId });
  }
  const value = amount == null || amount === ''
    ? preview.suggestedRefund : round2(amount);
  if (!Number.isFinite(value) || value < 0) {
    throw fail('Enter a refund amount of zero or more', 400, 'invalid_amount');
  }
  if (value > preview.maxRefund + EPS) {
    throw fail('Refund cannot exceed GHS ' + preview.maxRefund.toFixed(2) +
      ' for this test (test price GHS ' + preview.testAmount.toFixed(2) +
      ', refundable on the visit GHS ' + preview.refundable.toFixed(2) + ')',
      409, 'over_refund', { maxRefund: preview.maxRefund });
  }

  const pendingRows = await db.prepare(
    "SELECT id, data_json FROM refund_requests WHERE visit_id = ? AND status = 'pending'"
  ).all(visitId).catch(() => []);
  const duplicate = pendingRows.find(r => {
    try {
      const d = JSON.parse(r.data_json || '{}');
      return d.cancelTest && d.cancelTest.orderId === orderId;
    } catch (e) { return false; }
  });
  if (duplicate) {
    throw fail('A cancel test + refund request is already pending approval for this test',
      409, 'already_pending', { requestId: duplicate.id });
  }

  const ctx = await loadContext(patientId, visitId, orderId);
  const now = new Date().toISOString();

  if (value <= EPS) {
    // No money to hand back: cancel now (same authority as Remove),
    // audited and notified. Nothing is left active in the lab.
    await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const fresh = await loadContext(patientId, visitId, orderId);
      if (!['not-collected', 'received', 'run-unvalidated'].includes(fresh.stage)) {
        throw fail('This test can no longer be cancelled (stage: ' + fresh.stage + ')',
          409, 'validated_test_locked', { stage: fresh.stage });
      }
      const applied = await applyCancellation({
        encounter: fresh.encounter, orderRow: fresh.row,
        actorName: actor.name, reason: cleanReason, now, refundId: null
      });
      const money = recomputeMoney(fresh.encounter);
      await persistSnapshots(patientId, visitId, fresh.patient, fresh.encounter);
      await db.exec('COMMIT');
      await writeAudit({ user: actor }, 'order.cancelled_no_refund', {
        entity: 'order', entityId: orderId, patientId,
        patientName: ctx.patientName, visitId,
        specimenId: applied.specimenId || undefined, panel: ctx.row.item,
        after: { status: 'Cancelled', voidedAmount: applied.voidedAmount,
          billed: money.billed, balance: money.balance },
        note: 'Cancelled ' + ctx.row.item + ' with no refund due (' +
          preview.stage + '): ' + cleanReason
      });
      await notifyCancelEvent(actor, ctx, 'cancelledNoRefund', cleanReason);
      return { cancelled: true, refund: null, preview,
        message: ctx.row.item + ' cancelled. No refund was due; the lab has been notified. ' +
          'Visit, specimen and receipt IDs stay reserved and are never reused.' };
    } catch (error) {
      try { await db.exec('ROLLBACK'); } catch (e) { /* closed */ }
      throw error;
    }
  }

  // Refund due: hold the order first so it cannot be run/validated
  // while approval is pending, then raise the refund request.
  const hold = {
    requestId: null, stage: preview.stage, amount: value,
    reason: cleanReason, requestedBy: actor.name,
    requestedById: actor.id || null, at: now
  };
  await setHold(ctx, hold);
  let created;
  try {
    created = await refunds.createRequest({
      patientId, visitId, kind: 'refund', amount: value,
      reason: cleanReason, actor, idempotencyKey,
      extraData: {
        cancelTest: {
          orderId, item: ctx.row.item, type: ctx.row.type,
          specimenId: preview.specimenId,
          accessionNumber: preview.accessionNumber,
          stage: preview.stage, testAmount: preview.testAmount,
          suggestedRefund: preview.suggestedRefund
        }
      }
    });
  } catch (error) {
    await clearHoldByOrder(patientId, visitId, orderId);
    throw error;
  }
  // Idempotent retry: the original request already carries the hold.
  const ctx2 = await loadContext(patientId, visitId, orderId);
  await setHold(ctx2, Object.assign({}, hold, { requestId: created.id }));
  await writeAudit({ user: actor }, 'order.cancel_refund_requested', {
    entity: 'order', entityId: orderId, patientId,
    patientName: ctx.patientName, visitId,
    specimenId: preview.specimenId || undefined, panel: ctx.row.item,
    after: { refundRequestId: created.id, amount: value, stage: preview.stage },
    note: 'Cancel test + refund requested for ' + ctx.row.item + ': GHS ' +
      value.toFixed(2) + ' (' + preview.stage + ') — ' + cleanReason +
      '. Test is on hold until an administrator approves or rejects.'
  });
  await notifyCancelEvent(actor, ctx, 'pending',
    'Refund awaiting administrator approval. ' + cleanReason);
  return { cancelled: false, pendingApproval: true, refund: created, preview,
    message: 'Request sent for administrator approval. ' + ctx.row.item +
      ' is on hold — the lab must not run or validate it. On approval the test ' +
      'is cancelled, the bill line voided and GHS ' + value.toFixed(2) +
      ' refunded with a credit note.' };
}

module.exports = {
  previewCancelTest, createCombined, applyCancellation, recomputeMoney,
  clearHoldByOrder, loadContext, orderStage, notifyCancelEvent,
  STAGE_LABELS, round2
};
