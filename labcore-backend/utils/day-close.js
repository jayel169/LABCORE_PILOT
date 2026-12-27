// utils/day-close.js
// End-of-day close (v7): expected money per method for one calendar day,
// counted-vs-expected discrepancies, sign-off that LOCKS the day, and
// admin-only reopen. The lock is enforced where money moves
// (routes/billing.js manual payments, utils/refunds.js completions):
// a payment/refund whose effective date is a locked day is refused 409
// unless an admin supplies an override reason, which is audit-logged.
//
// Day maths: gross = payments received that day (status successful, plus
// payments later voided — the void itself is subtracted on the day it
// completed, so a same-day void nets to zero and a next-day void reduces
// that day's expected cash). Refunds/voids completed that day subtract.
// Expected per method = gross - refunds, grouped cash/momo/card/
// insurance/other (bank transfer and Paystack channels land in other,
// with the raw method breakdown kept alongside).
'use strict';

const { v4: uuid } = require('uuid');
const db = require('../db');
const { writeAudit } = require('./audit');

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const GROUPS = ['cash', 'momo', 'card', 'insurance', 'other'];

function methodGroup(method) {
  const m = String(method || '').toLowerCase();
  if (m.includes('insurance')) return 'insurance';
  if (m.includes('momo') || m.includes('mobile')) return 'momo';
  if (m.includes('card')) return 'card';
  if (m === 'cash' || m.includes('cash')) return 'cash';
  return 'other';
}
function emptyGroups() {
  const out = {};
  GROUPS.forEach(g => { out[g] = 0; });
  return out;
}
function isValidDay(day) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) &&
    !Number.isNaN(Date.parse(day + 'T00:00:00Z'));
}
function today() { return new Date().toISOString().slice(0, 10); }

async function getDayTotals(date) {
  const payments = await db.prepare(
    "SELECT id, patient_id, visit_id, amount, method, status, reference, received_at, created_at, received_by, accounting_date " +
    "FROM billing_payments WHERE (status = 'successful' OR (status = 'voided' AND received_at IS NOT NULL)) " +
    "AND substr(COALESCE(accounting_date, received_at, created_at), 1, 10) = ? " +
    "ORDER BY COALESCE(accounting_date, received_at, created_at)"
  ).all(date);
  let refunds = [];
  try {
    refunds = await db.prepare(
      "SELECT * FROM refund_requests WHERE status = 'completed' AND substr(completed_at, 1, 10) = ? ORDER BY completed_at"
    ).all(date);
  } catch (e) { refunds = []; }

  const gross = emptyGroups();
  const refunded = emptyGroups();
  const rawMethods = {};
  payments.forEach(p => {
    gross[methodGroup(p.method)] += Number(p.amount) || 0;
    rawMethods[p.method || 'Other'] = round2((rawMethods[p.method || 'Other'] || 0) + (Number(p.amount) || 0));
  });
  // Voids of unpaid bills / pending payments move no money: excluded.
  refunds = refunds.filter(r => {
    try { const d = JSON.parse(r.data_json || '{}'); return !d.voidUnpaidBill && !d.voidPendingPayment; }
    catch (e) { return true; }
  });
  refunds.forEach(r => { refunded[methodGroup(r.method)] += Number(r.amount) || 0; });
  const expected = emptyGroups();
  GROUPS.forEach(g => {
    gross[g] = round2(gross[g]);
    refunded[g] = round2(refunded[g]);
    expected[g] = round2(gross[g] - refunded[g]);
  });
  const sum = obj => round2(GROUPS.reduce((s, g) => s + obj[g], 0));
  return {
    date,
    gross, refunds: refunded, expected, rawMethods,
    grossTotal: sum(gross), refundsTotal: sum(refunded), expectedTotal: sum(expected),
    paymentCount: payments.length, refundCount: refunds.length,
    payments: payments.map(p => ({
      id: p.id, patientId: p.patient_id, visitId: p.visit_id,
      amount: round2(p.amount), method: p.method, status: p.status,
      reference: p.reference || '', at: p.received_at || p.created_at, by: p.received_by || '',
      accountingDate: p.accounting_date || String(p.received_at || p.created_at || '').slice(0, 10)
    })),
    refundRows: refunds.map(r => ({
      id: r.id, patientId: r.patient_id, visitId: r.visit_id, kind: r.kind,
      amount: round2(r.amount), method: r.method || '', creditNoteNumber: r.credit_note_number || '',
      at: r.completed_at, by: r.reviewed_by_name || ''
    }))
  };
}

async function getClose(date) {
  const row = await db.prepare('SELECT * FROM day_closes WHERE close_date = ?').get(date);
  return row ? presentClose(row) : null;
}
function parseJson(s, fallback) {
  try { return JSON.parse(s || ''); } catch (e) { return fallback; }
}
function presentClose(row) {
  return {
    id: row.id, date: row.close_date, status: row.status,
    totals: parseJson(row.totals_json, null),
    counted: parseJson(row.counted_json, null),
    discrepancies: parseJson(row.discrepancies_json, null),
    commissionLiability: round2(row.commission_liability),
    signedBy: row.signed_by_name || '', signedAt: row.signed_at || null,
    reopenedBy: row.reopened_by_name || '', reopenReason: row.reopen_reason || '',
    reopenedAt: row.reopened_at || null,
    history: (parseJson(row.data_json, {}) || {}).history || []
  };
}
async function listCloses(limit) {
  const rows = await db.prepare(
    'SELECT * FROM day_closes ORDER BY close_date DESC LIMIT ?'
  ).all(Math.min(365, Math.max(1, Number(limit) || 60)));
  return rows.map(presentClose);
}

async function isDayLocked(date) {
  if (!isValidDay(date)) return true; // fail closed
  const row = await db.prepare(
    "SELECT status FROM day_closes WHERE close_date = ?"
  ).get(date);
  return Boolean(row && row.status === 'closed');
}

/**
 * Throws {status:409, error:'day_locked'} when `date` is locked and no
 * valid admin override is supplied. Returns the override record (to be
 * audit-logged by the caller) or null when the day is open.
 * override: { role, reason } — admin only, reason >= 5 chars.
 */
async function assertDayOpen(date, override) {
  if (!(await isDayLocked(date))) return null;
  const reason = String((override && override.reason) || '').trim();
  if (override && override.role === 'admin' && reason.length >= 5) {
    return { date, reason: reason.slice(0, 300) };
  }
  throw Object.assign(new Error(
    'Day ' + date + ' is closed and locked. An administrator must reopen it, ' +
    'or record this with an admin override reason.'
  ), { status: 409, error: 'day_locked', date });
}

/**
 * v8.9.13 (Jacob: "an administrative has to reopen an unpaid bill
 * because it was closed"): collecting a balance must never be blocked
 * by a closed day. The money is received today; if today has already
 * been signed off, the payment's ACCOUNTING date rolls to the next
 * open day so the closed day's totals stay exactly as signed, and
 * income/commission/day-close pick it up on that next open day.
 * An admin may still supply an override reason to record it into the
 * closed day itself (audited by the caller) — that, and reopening,
 * remain admin-only corrections, never a requirement to collect.
 */
async function nextOpenDay(fromDate) {
  let d = new Date(fromDate + 'T00:00:00Z');
  for (let i = 0; i < 370; i++) {
    const iso = d.toISOString().slice(0, 10);
    if (!(await isDayLocked(iso))) return iso;
    d = new Date(d.getTime() + 86400000);
  }
  return d.toISOString().slice(0, 10);
}
async function collectionAccounting(override) {
  const date = today();
  if (!(await isDayLocked(date))) {
    return { accountingDate: date, collectedDate: date, lateAfterClose: false, override: null };
  }
  const reason = String((override && override.reason) || '').trim();
  if (override && override.role === 'admin' && reason.length >= 5) {
    return { accountingDate: date, collectedDate: date, lateAfterClose: false,
      override: { date, reason: reason.slice(0, 300) } };
  }
  const accountingDate = await nextOpenDay(
    new Date(Date.parse(date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10));
  return { accountingDate, collectedDate: date, lateAfterClose: true, closedDate: date, override: null };
}

async function commissionLiability(date) {
  // Lazy require: commission.js does not depend on this file.
  const commission = require('./commission');
  const data = await commission.computeIncome({ from: '0001-01-01', to: date });
  return {
    totalDue: round2(data.commission.totalDue),
    totalOverpaid: round2(data.doctors.reduce((s, d) => s + (d.overpaid || 0), 0)),
    doctors: data.doctors
      .filter(d => d.due > 0 || d.overpaid > 0)
      .map(d => ({ id: d.id, name: d.name, due: d.due, overpaid: d.overpaid }))
  };
}

/**
 * Sign off and lock a day. counted: {cash,momo,card,insurance,other}.
 * A nonzero discrepancy in any group requires an explanation.
 */
async function closeDay({ date, counted, explanation, actor }) {
  if (!isValidDay(date)) {
    throw Object.assign(new Error('Give a valid date (YYYY-MM-DD)'), { status: 400, error: 'invalid_date' });
  }
  if (date > today()) {
    throw Object.assign(new Error('A future day cannot be closed'), { status: 400, error: 'future_date' });
  }
  const existing = await getClose(date);
  if (existing && existing.status === 'closed') {
    throw Object.assign(new Error('Day ' + date + ' is already closed'), { status: 409, error: 'already_closed' });
  }
  const totals = await getDayTotals(date);
  const countedClean = emptyGroups();
  GROUPS.forEach(g => {
    const v = Number(counted && counted[g]);
    if (!Number.isFinite(v) || v < 0 || v > 10000000) {
      throw Object.assign(new Error('Counted amounts must be between 0 and 10,000,000'),
        { status: 400, error: 'invalid_counted_amount' });
    }
    countedClean[g] = round2(v);
  });
  const discrepancies = emptyGroups();
  let hasDiscrepancy = false;
  GROUPS.forEach(g => {
    discrepancies[g] = round2(countedClean[g] - totals.expected[g]);
    if (Math.abs(discrepancies[g]) > 0.005) hasDiscrepancy = true;
  });
  const note = String(explanation || '').trim();
  if (hasDiscrepancy && note.length < 5) {
    throw Object.assign(new Error(
      'Counted money does not match expected money. Give an explanation for the discrepancy before signing off.'
    ), { status: 400, error: 'explanation_required', discrepancies, expected: totals.expected });
  }
  const liability = await commissionLiability(date);
  const now = new Date().toISOString();
  const history = (existing ? existing.history : []).concat([{
    action: 'closed', at: now, by: actor.name, role: actor.role,
    expectedTotal: totals.expectedTotal,
    countedTotal: round2(GROUPS.reduce((s, g) => s + countedClean[g], 0)),
    explanation: note
  }]);
  const totalsStored = Object.assign({}, totals, { payments: undefined, refundRows: undefined });
  delete totalsStored.payments;
  delete totalsStored.refundRows;
  await db.prepare(
    'INSERT INTO day_closes (id, close_date, status, totals_json, counted_json, discrepancies_json, ' +
    'commission_liability, signed_by_id, signed_by_name, signed_at, data_json, created_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(close_date) DO UPDATE SET status = excluded.status, totals_json = excluded.totals_json, ' +
    'counted_json = excluded.counted_json, discrepancies_json = excluded.discrepancies_json, ' +
    'commission_liability = excluded.commission_liability, signed_by_id = excluded.signed_by_id, ' +
    'signed_by_name = excluded.signed_by_name, signed_at = excluded.signed_at, data_json = excluded.data_json'
  ).run(
    existing ? existing.id : uuid(), date, 'closed',
    JSON.stringify(totalsStored), JSON.stringify(countedClean), JSON.stringify(discrepancies),
    liability.totalDue, actor.id || null, actor.name, now,
    JSON.stringify({ history, explanation: note, commission: liability }),
    existing ? now : now
  );
  await writeAudit({ user: actor }, 'day_close.signed_off', {
    entity: 'day_close', entityId: date,
    after: { expected: totals.expected, counted: countedClean, discrepancies, commissionLiability: liability.totalDue },
    note: 'End-of-day close signed off for ' + date +
      (hasDiscrepancy ? ' with discrepancy: ' + note : ' (balanced)')
  });
  const close = await getClose(date);
  return Object.assign({}, close, { totals, commission: liability });
}

async function reopenDay({ date, reason, actor }) {
  const note = String(reason || '').trim();
  if (note.length < 5) {
    throw Object.assign(new Error('Give a reason (at least 5 characters) for reopening the day'),
      { status: 400, error: 'reason_required' });
  }
  const existing = await getClose(date);
  if (!existing || existing.status !== 'closed') {
    throw Object.assign(new Error('Day ' + date + ' is not closed'), { status: 409, error: 'not_closed' });
  }
  const now = new Date().toISOString();
  const history = existing.history.concat([{
    action: 'reopened', at: now, by: actor.name, role: actor.role, reason: note
  }]);
  await db.prepare(
    "UPDATE day_closes SET status = 'reopened', reopened_by_id = ?, reopened_by_name = ?, " +
    'reopen_reason = ?, reopened_at = ?, data_json = ? WHERE close_date = ?'
  ).run(actor.id || null, actor.name, note, now,
    JSON.stringify({ history, explanation: '' }), date);
  await writeAudit({ user: actor }, 'day_close.reopened', {
    entity: 'day_close', entityId: date, note: 'Day reopened: ' + note
  });
  return getClose(date);
}

module.exports = {
  GROUPS, methodGroup, isValidDay, today, round2,
  getDayTotals, getClose, listCloses, isDayLocked, assertDayOpen,
  closeDay, reopenDay, commissionLiability, nextOpenDay, collectionAccounting
};
