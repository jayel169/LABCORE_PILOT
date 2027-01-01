// utils/day-close.js
// End-of-day / shift close.
//
// v8.9.29 (Jacob): a close is NOT tied to login time, morning, or a
// calendar day. Staff choose an explicit start date+time and end
// date+time in Africa/Accra; a night shift can cross midnight. The
// period is [start, end): money at the exact end belongs to the next
// period, so consecutive closes do not double-count. Preview totals
// are for exactly that interval (actual payment/refund/receipt
// timestamps), broken down by method, department and user. Closing a
// period that overlaps an already-closed period is refused unless an
// admin supplies an audited override reason; reopening is admin-only.
//
// Legacy calendar-day closes remain readable and keep their old lock
// behaviour (a full Accra calendar day). They are presented as the
// period [that day 00:00, next day 00:00).
'use strict';

const { v4: uuid } = require('uuid');
const db = require('../db');
const { writeAudit } = require('./audit');

const TIMEZONE = 'Africa/Accra'; // UTC+00:00, no daylight saving.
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return false;
  const d = new Date(day + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}
// Accra is UTC+0 year-round, so the Accra calendar date is the UTC date.
function today() { return new Date().toISOString().slice(0, 10); }
function accraLocal(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16);
}
function accraLabel(iso) {
  const s = accraLocal(iso);
  return s ? s.slice(0, 10) + ' ' + s.slice(11, 16) : '';
}

/** Parse a stored/input timestamp to epoch ms. Naive values are Accra. */
function parseInstant(value) {
  if (value == null || value === '') return NaN;
  if (value instanceof Date) return value.getTime();
  let s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00:00Z';
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(s)) {
    s = s.replace(' ', 'T') + 'Z'; // datetime-local = Africa/Accra (UTC+0)
  } else if (/^\d{4}-\d{2}-\d{2}[T ]/.test(s) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    s = s.replace(' ', 'T') + 'Z';
  }
  return Date.parse(s);
}
function iso(ms) { return new Date(ms).toISOString(); }

function periodError(message, error) {
  return Object.assign(new Error(message), { status: 400, error: error || 'invalid_period' });
}

/**
 * Validate/normalise a chosen period. start/end may be ISO instants or
 * datetime-local strings (interpreted in Africa/Accra).
 */
function parsePeriod(startInput, endInput, options) {
  const opts = options || {};
  const startMs = parseInstant(startInput);
  const endMs = parseInstant(endInput);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw periodError('Choose a valid start date/time and end date/time for the shift close.');
  }
  if (endMs <= startMs) {
    throw periodError('The end date/time must be after the start date/time. For a night shift, pick the next morning as the end date.');
  }
  const maxMs = (opts.maxDays || 366) * 86400000;
  if (endMs - startMs > maxMs) {
    throw periodError('That close period is too long. Choose a period of at most ' + (opts.maxDays || 366) + ' days.');
  }
  const now = opts.nowMs || Date.now();
  if (!opts.allowFuture && endMs > now + 5 * 60000) {
    throw periodError('The end date/time is in the future. Choose an end time up to now (Africa/Accra).', 'future_period');
  }
  if (!opts.allowFuture && startMs > now + 5 * 60000) {
    throw periodError('The start date/time is in the future (Africa/Accra).', 'future_period');
  }
  return {
    startMs, endMs,
    start: iso(startMs), end: iso(endMs),
    startLocal: accraLocal(startMs), endLocal: accraLocal(endMs),
    timezone: TIMEZONE,
    label: accraLabel(startMs) + ' → ' + accraLabel(endMs) + ' (' + TIMEZONE + ')'
  };
}
function legacyPeriod(date) {
  const startMs = Date.parse(date + 'T00:00:00Z');
  return parsePeriod(iso(startMs), iso(startMs + 86400000), { allowFuture: true });
}
function rowPeriod(row) {
  if (!row) return null;
  if (row.period_start && row.period_end) {
    try { return parsePeriod(row.period_start, row.period_end, { allowFuture: true }); }
    catch (e) { /* fall through to legacy */ }
  }
  return isValidDay(row.close_date) ? legacyPeriod(row.close_date) : null;
}
function parseJson(s, fallback) {
  try { return JSON.parse(s || ''); } catch (e) { return fallback; }
}
function presentClose(row) {
  if (!row) return null;
  const period = rowPeriod(row);
  const data = parseJson(row.data_json, {}) || {};
  return {
    id: row.id, date: row.close_date, status: row.status,
    periodStart: period ? period.start : null,
    periodEnd: period ? period.end : null,
    periodStartLocal: period ? period.startLocal : null,
    periodEndLocal: period ? period.endLocal : null,
    timezone: row.timezone || TIMEZONE,
    periodLabel: period ? period.label : row.close_date,
    totals: parseJson(row.totals_json, null),
    counted: parseJson(row.counted_json, null),
    discrepancies: parseJson(row.discrepancies_json, null),
    commissionLiability: round2(row.commission_liability),
    signedBy: row.signed_by_name || '', signedAt: row.signed_at || null,
    closedBy: row.signed_by_name || '', closedAt: row.signed_at || null,
    reopenedBy: row.reopened_by_name || '', reopenReason: row.reopen_reason || '',
    reopenedAt: row.reopened_at || null,
    explanation: data.explanation || '',
    override: data.override || null,
    warnings: data.warnings || [],
    history: data.history || []
  };
}

async function allCloseRows() {
  return db.prepare(
    'SELECT * FROM day_closes ORDER BY COALESCE(period_start, close_date) DESC, signed_at DESC, created_at DESC'
  ).all();
}
async function listCloses(limit) {
  const rows = await db.prepare(
    'SELECT * FROM day_closes ORDER BY COALESCE(period_start, close_date) DESC, signed_at DESC LIMIT ?'
  ).all(Math.min(365, Math.max(1, Number(limit) || 60)));
  return rows.map(presentClose);
}
/** Legacy full-calendar-day close for a date (not any shift that day). */
async function getClose(date) {
  if (!isValidDay(date)) return null;
  const p = legacyPeriod(date);
  const rows = await db.prepare(
    'SELECT * FROM day_closes WHERE close_date = ? ORDER BY signed_at DESC, created_at DESC'
  ).all(date);
  const row = rows.find(r => {
    const rp = rowPeriod(r);
    return rp && rp.startMs === p.startMs && rp.endMs === p.endMs;
  });
  return row ? presentClose(row) : null;
}
async function getCloseById(id) {
  if (!id) return null;
  const row = await db.prepare('SELECT * FROM day_closes WHERE id = ?').get(id);
  return row ? presentClose(row) : null;
}

function overlapInfo(period, closes) {
  const overlaps = [];
  let previous = null;
  let next = null;
  (closes || []).forEach(c => {
    if (!c || c.status !== 'closed' || !c.periodStart || !c.periodEnd) return;
    const s = parseInstant(c.periodStart);
    const e = parseInstant(c.periodEnd);
    if (s < period.endMs && e > period.startMs) overlaps.push(c);
    if (e <= period.startMs && (!previous || e > parseInstant(previous.periodEnd))) previous = c;
    if (s >= period.endMs && (!next || s < parseInstant(next.periodStart))) next = c;
  });
  const warnings = [];
  if (overlaps.length) {
    warnings.push({
      type: 'overlap',
      message: 'This period overlaps ' + overlaps.length + ' already-closed period(s): ' +
        overlaps.map(c => c.periodLabel + ' (closed by ' + (c.signedBy || 'unknown') + ')').join('; ') +
        '. Closing it would double-count that money unless an administrator overrides with a reason, or reopens the earlier close first.'
    });
  }
  if (previous) {
    const gapMs = period.startMs - parseInstant(previous.periodEnd);
    if (gapMs > 60000) {
      warnings.push({
        type: 'gap',
        message: 'Gap before this period: ' + accraLabel(previous.periodEnd) + ' → ' +
          accraLabel(period.start) + ' (' + TIMEZONE + ') is not in any closed period yet. ' +
          'Money in that gap will stay for a later close unless you move the start back.'
      });
    }
  } else if (!overlaps.length) {
    warnings.push({
      type: 'no_previous_close',
      message: 'No earlier closed period ends before this start, so check the start date/time includes everything since the last close.'
    });
  }
  if (next) {
    const gapMs = parseInstant(next.periodStart) - period.endMs;
    if (gapMs > 60000) {
      warnings.push({
        type: 'gap_after',
        message: 'Gap after this period: ' + accraLabel(period.end) + ' → ' +
          accraLabel(next.periodStart) + ' (' + TIMEZONE + ') sits before the next closed period and is not closed yet.'
      });
    }
  }
  return { overlaps, previous, next, warnings };
}

/** Sensible defaults: last close end (else Accra today 00:00) → now. */
async function defaultPeriod(nowMs) {
  const now = nowMs || Date.now();
  const closes = (await allCloseRows()).map(presentClose)
    .filter(c => c.status === 'closed' && c.periodEnd && parseInstant(c.periodEnd) <= now)
    .sort((a, b) => parseInstant(b.periodEnd) - parseInstant(a.periodEnd));
  let startMs;
  let source;
  if (closes.length) {
    startMs = parseInstant(closes[0].periodEnd);
    source = 'last_close_end';
  } else {
    startMs = Date.parse(today() + 'T00:00:00Z');
    source = 'today_start';
  }
  // Just closed up to now: keep start at last end and let the UI show
  // the zero-length warning rather than inventing a start.
  const endMs = Math.max(now, startMs);
  return {
    start: iso(startMs), end: iso(endMs),
    startLocal: accraLocal(startMs), endLocal: accraLocal(endMs),
    timezone: TIMEZONE, source,
    label: accraLabel(startMs) + ' → ' + accraLabel(endMs) + ' (' + TIMEZONE + ')'
  };
}

async function departmentLinesByVisit(visitIds) {
  const map = new Map();
  const ids = [...new Set((visitIds || []).filter(Boolean))];
  if (!ids.length) return map;
  const commission = require('./commission');
  const encounters = await db.prepare(
    'SELECT visit_id, service, department, data_json, deleted_at, status FROM encounters'
  ).all();
  const orders = await db.prepare('SELECT id, type FROM orders').all();
  const orderTypeById = new Map(orders.map(o => [o.id, o.type]));
  const wanted = new Set(ids);
  encounters.forEach(row => {
    if (!wanted.has(row.visit_id)) return;
    const enc = parseJson(row.data_json, {}) || {};
    if (!enc.service && row.service) enc.service = row.service;
    if (commission.isDeletedEncounter(enc, row)) { map.set(row.visit_id, []); return; }
    map.set(row.visit_id, commission.effectiveLines(enc, orderTypeById)
      .concat(commission.cancelledLines(enc, orderTypeById)));
  });
  return map;
}
function allocateDepartments(bucket, amount, lines, cancelTestOrderId) {
  // v8.9.36: a cancel+refund negative belongs to the cancelled
  // test's department, not spread over the surviving lines.
  if (cancelTestOrderId && lines && lines.length) {
    const line = lines.find(l => l.chargeKey === 'order:' + cancelTestOrderId);
    if (line) {
      const b = bucket(line.department || 'Needs sorting');
      if (amount >= 0) b.gross += amount; else b.refunds += -amount;
      b.net += amount;
      return;
    }
  }
  const total = (lines || []).reduce((s, l) => s + (Number(l.amount) || 0), 0);
  if (!lines || !lines.length || total <= 0) {
    const b = bucket('Needs sorting');
    b.gross += amount > 0 ? amount : 0;
    b.refunds += amount < 0 ? -amount : 0;
    b.net += amount;
    return;
  }
  lines.forEach(l => {
    const allocated = amount * ((Number(l.amount) || 0) / total);
    const b = bucket(l.department || 'Needs sorting');
    if (allocated >= 0) b.gross += allocated; else b.refunds += -allocated;
    b.net += allocated;
  });
}
function finishBuckets(map, keys) {
  return [...map.values()].map(b => {
    keys.forEach(k => { b[k] = round2(b[k]); });
    return b;
  }).sort((a, b) => Math.abs(b.net) - Math.abs(a.net) || String(a.name || a.department).localeCompare(String(b.name || b.department)));
}

/**
 * Totals for exactly [period.start, period.end), by actual timestamps.
 * Gross = successful payments (+ payments later voided, whose void
 * subtracts when completed). Refunds/voids completed in the period
 * subtract. Receipts issued/printed in the period are listed/counted.
 */
async function getPeriodTotals(periodInput) {
  const period = periodInput && periodInput.startMs != null
    ? periodInput : parsePeriod(periodInput.start, periodInput.end, { allowFuture: true });
  const inPeriod = value => {
    const ms = parseInstant(value);
    return Number.isFinite(ms) && ms >= period.startMs && ms < period.endMs;
  };
  const paymentRows = await db.prepare(
    "SELECT id, patient_id, visit_id, amount, method, status, reference, received_at, created_at, received_by, accounting_date " +
    "FROM billing_payments WHERE (status = 'successful' OR (status = 'voided' AND received_at IS NOT NULL)) " +
    "ORDER BY COALESCE(received_at, created_at)"
  ).all();
  const payments = paymentRows.filter(p => inPeriod(p.received_at || p.created_at));
  let refundRows = [];
  try {
    refundRows = await db.prepare(
      "SELECT * FROM refund_requests WHERE status = 'completed' ORDER BY completed_at"
    ).all();
  } catch (e) { refundRows = []; }
  const refunds = refundRows.filter(r => {
    if (!inPeriod(r.completed_at)) return false;
    try {
      const d = JSON.parse(r.data_json || '{}');
      return !d.voidUnpaidBill && !d.voidPendingPayment;
    } catch (e) { return true; }
  });
  let receiptRows = [];
  try {
    receiptRows = await db.prepare(
      'SELECT receipt_number, patient_id, patient_name, visit_id, amount_paid, balance_remaining, payment_method, printed_at, printed_by ' +
      'FROM receipts ORDER BY printed_at'
    ).all();
  } catch (e) { receiptRows = []; }
  const receipts = receiptRows.filter(r => inPeriod(r.printed_at));

  const gross = emptyGroups();
  const refunded = emptyGroups();
  const rawMethods = {};
  const deptMap = new Map();
  const userMap = new Map();
  const deptBucket = name => {
    if (!deptMap.has(name)) deptMap.set(name, { department: name, gross: 0, refunds: 0, net: 0 });
    return deptMap.get(name);
  };
  const userBucket = name => {
    const key = String(name || '').trim() || 'Not recorded';
    if (!userMap.has(key)) {
      userMap.set(key, { name: key, gross: 0, refunds: 0, net: 0, paymentCount: 0, refundCount: 0, receiptCount: 0 });
    }
    return userMap.get(key);
  };
  const linesByVisit = await departmentLinesByVisit(
    payments.map(p => p.visit_id).concat(refunds.map(r => r.visit_id)));

  payments.forEach(p => {
    const amount = Number(p.amount) || 0;
    gross[methodGroup(p.method)] += amount;
    rawMethods[p.method || 'Other'] = round2((rawMethods[p.method || 'Other'] || 0) + amount);
    allocateDepartments(deptBucket, amount, linesByVisit.get(p.visit_id));
    const u = userBucket(p.received_by);
    u.gross += amount; u.net += amount; u.paymentCount++;
  });
  refunds.forEach(r => {
    const amount = Number(r.amount) || 0;
    refunded[methodGroup(r.method)] += amount;
    let cancelTestOrderId = null;
    try {
      const d = JSON.parse(r.data_json || '{}');
      if (d.cancelTest && d.cancelTest.orderId) cancelTestOrderId = d.cancelTest.orderId;
    } catch (e) {}
    allocateDepartments(deptBucket, -amount, linesByVisit.get(r.visit_id), cancelTestOrderId);
    const u = userBucket(r.reviewed_by_name);
    u.refunds += amount; u.net -= amount; u.refundCount++;
  });
  receipts.forEach(r => { userBucket(r.printed_by).receiptCount++; });

  const expected = emptyGroups();
  GROUPS.forEach(g => {
    gross[g] = round2(gross[g]);
    refunded[g] = round2(refunded[g]);
    expected[g] = round2(gross[g] - refunded[g]);
  });
  const sum = obj => round2(GROUPS.reduce((s, g) => s + obj[g], 0));
  const byDepartment = finishBuckets(deptMap, ['gross', 'refunds', 'net']);
  const byUser = finishBuckets(userMap, ['gross', 'refunds', 'net']);
  const byMethod = GROUPS.map(g => ({
    method: g, gross: gross[g], refunds: refunded[g], net: expected[g]
  }));
  return {
    periodStart: period.start, periodEnd: period.end,
    periodStartLocal: period.startLocal, periodEndLocal: period.endLocal,
    timezone: TIMEZONE, periodLabel: period.label,
    gross, refunds: refunded, expected, rawMethods, byMethod,
    byDepartment, byUser,
    grossTotal: sum(gross), refundsTotal: sum(refunded), expectedTotal: sum(expected),
    paymentCount: payments.length, refundCount: refunds.length,
    receiptCount: receipts.length,
    receiptTotal: round2(receipts.reduce((s, r) => s + (Number(r.amount_paid) || 0), 0)),
    payments: payments.map(p => ({
      id: p.id, patientId: p.patient_id, visitId: p.visit_id,
      amount: round2(p.amount), method: p.method, status: p.status,
      reference: p.reference || '', at: p.received_at || p.created_at,
      atLocal: accraLabel(p.received_at || p.created_at), by: p.received_by || '',
      accountingDate: p.accounting_date || String(p.received_at || p.created_at || '').slice(0, 10)
    })),
    refundRows: refunds.map(r => ({
      id: r.id, patientId: r.patient_id, visitId: r.visit_id, kind: r.kind,
      amount: round2(r.amount), method: r.method || '', creditNoteNumber: r.credit_note_number || '',
      at: r.completed_at, atLocal: accraLabel(r.completed_at), by: r.reviewed_by_name || ''
    })),
    receiptRows: receipts.map(r => ({
      receiptNumber: r.receipt_number, patientId: r.patient_id || '',
      patientName: r.patient_name || '', visitId: r.visit_id || '',
      amountPaid: round2(r.amount_paid), balanceRemaining: round2(r.balance_remaining),
      method: r.payment_method || '', at: r.printed_at,
      atLocal: accraLabel(r.printed_at), by: r.printed_by || ''
    }))
  };
}

/** Legacy calendar-day totals (accounting-date basis, unchanged). */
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
  const period = legacyPeriod(date);
  return {
    date,
    periodStart: period.start, periodEnd: period.end,
    periodStartLocal: period.startLocal, periodEndLocal: period.endLocal,
    timezone: TIMEZONE, periodLabel: period.label,
    gross, refunds: refunded, expected, rawMethods,
    byMethod: GROUPS.map(g => ({ method: g, gross: gross[g], refunds: refunded[g], net: expected[g] })),
    byDepartment: [], byUser: [],
    grossTotal: sum(gross), refundsTotal: sum(refunded), expectedTotal: sum(expected),
    paymentCount: payments.length, refundCount: refunds.length,
    receiptCount: 0, receiptTotal: 0, receiptRows: [],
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

async function previewPeriod(startInput, endInput) {
  let period;
  let defaults = null;
  if (startInput == null && endInput == null) {
    defaults = await defaultPeriod();
    if (parseInstant(defaults.end) <= parseInstant(defaults.start)) {
      const closes = (await allCloseRows()).map(presentClose);
      return {
        period: defaults, defaults, totals: null, overlaps: [],
        warnings: [{
          type: 'just_closed',
          message: 'The last close already runs up to now (' + defaults.endLocal.replace('T', ' ') +
            ' ' + TIMEZONE + '). The next period starts there; choose a later end time when more money has been taken.'
        }],
        nextPeriodStart: defaults.end, nextPeriodStartLocal: defaults.endLocal, timezone: TIMEZONE
      };
    }
    period = parsePeriod(defaults.start, defaults.end);
  } else {
    period = parsePeriod(startInput, endInput);
  }
  const [totals, closes] = await Promise.all([
    getPeriodTotals(period),
    allCloseRows().then(rows => rows.map(presentClose))
  ]);
  const info = overlapInfo(period, closes);
  return {
    period: {
      start: period.start, end: period.end,
      startLocal: period.startLocal, endLocal: period.endLocal,
      timezone: TIMEZONE, label: period.label
    },
    defaults,
    totals,
    overlaps: info.overlaps,
    previousClose: info.previous,
    nextClose: info.next,
    warnings: info.warnings,
    canClose: info.overlaps.length === 0,
    nextPeriodStart: period.end,
    nextPeriodStartLocal: period.endLocal,
    timezone: TIMEZONE
  };
}

async function isDayLocked(date) {
  if (!isValidDay(date)) return true; // fail closed
  const close = await getClose(date);
  return Boolean(close && close.status === 'closed');
}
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
async function nextOpenDay(fromDate) {
  let d = new Date(fromDate + 'T00:00:00Z');
  for (let i = 0; i < 370; i++) {
    const isoDay = d.toISOString().slice(0, 10);
    if (!(await isDayLocked(isoDay))) return isoDay;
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

function cleanCounted(counted, totals, explanation) {
  const countedClean = emptyGroups();
  GROUPS.forEach(g => {
    const v = Number(counted && counted[g] != null ? counted[g] : 0);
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
  return { countedClean, discrepancies, hasDiscrepancy, note };
}
function storedTotals(totals) {
  const copy = Object.assign({}, totals);
  delete copy.payments;
  delete copy.refundRows;
  delete copy.receiptRows;
  return copy;
}

/**
 * Close an explicit shift period. Overlap with a closed period needs
 * an admin override reason (audited); gaps only warn.
 */
async function closePeriod({ start, end, periodStart, periodEnd, counted, explanation, overrideReason, actor }) {
  const period = parsePeriod(periodStart || start, periodEnd || end);
  const closes = (await allCloseRows()).map(presentClose);
  const info = overlapInfo(period, closes);
  const overrideNote = String(overrideReason || '').trim();
  let override = null;
  if (info.overlaps.length) {
    if (!actor || actor.role !== 'admin' || overrideNote.length < 5) {
      throw Object.assign(new Error(
        'This period overlaps an already-closed period (' +
        info.overlaps.map(c => c.periodLabel).join('; ') +
        '), so closing it would double-count money. Reopen the earlier close first, ' +
        'or an administrator can override with a reason.'
      ), { status: 409, error: 'period_overlap', overlaps: info.overlaps, warnings: info.warnings });
    }
    override = {
      reason: overrideNote.slice(0, 300), by: actor.name, role: actor.role,
      overlaps: info.overlaps.map(c => ({ id: c.id, periodLabel: c.periodLabel, signedBy: c.signedBy }))
    };
  }
  const totals = await getPeriodTotals(period);
  const { countedClean, discrepancies, hasDiscrepancy, note } =
    cleanCounted(counted, totals, explanation);
  const liabilityDate = iso(period.endMs - 1000).slice(0, 10);
  const liability = await commissionLiability(liabilityDate);
  const now = new Date().toISOString();
  const id = uuid();
  const closeDate = period.startLocal.slice(0, 10);
  const history = [{
    action: 'closed', at: now, by: actor.name, role: actor.role,
    periodStart: period.start, periodEnd: period.end, timezone: TIMEZONE,
    expectedTotal: totals.expectedTotal,
    countedTotal: round2(GROUPS.reduce((s, g) => s + countedClean[g], 0)),
    explanation: note, override
  }];
  await db.prepare(
    'INSERT INTO day_closes (id, close_date, period_start, period_end, timezone, status, totals_json, counted_json, ' +
    'discrepancies_json, commission_liability, signed_by_id, signed_by_name, signed_at, data_json, created_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    id, closeDate, period.start, period.end, TIMEZONE, 'closed',
    JSON.stringify(storedTotals(totals)), JSON.stringify(countedClean),
    JSON.stringify(discrepancies), liability.totalDue,
    actor.id || null, actor.name, now,
    JSON.stringify({ history, explanation: note, commission: liability, override, warnings: info.warnings }),
    now
  );
  await writeAudit({ user: actor }, override ? 'day_close.overlap_override' : 'day_close.signed_off', {
    entity: 'day_close', entityId: id,
    after: {
      periodStart: period.start, periodEnd: period.end, timezone: TIMEZONE,
      expected: totals.expected, counted: countedClean, discrepancies,
      commissionLiability: liability.totalDue, override
    },
    note: 'Shift close signed off for ' + period.label +
      (hasDiscrepancy ? ' with discrepancy: ' + note : ' (balanced)') +
      (override ? ' · ADMIN OVERLAP OVERRIDE: ' + override.reason : '')
  });
  const close = await getCloseById(id);
  return Object.assign({}, close, {
    totals, commission: liability, warnings: info.warnings,
    nextPeriodStart: period.end, nextPeriodStartLocal: period.endLocal
  });
}

/** Legacy calendar-day sign-off (kept for existing API/tests). */
async function closeDay(input) {
  const { date, counted, explanation, actor } = input || {};
  if (input && (input.periodStart || input.start) && (input.periodEnd || input.end)) {
    return closePeriod(input);
  }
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
  const period = legacyPeriod(date);
  const closes = (await allCloseRows()).map(presentClose)
    .filter(c => !existing || c.id !== existing.id);
  const info = overlapInfo(period, closes);
  const overrideNote = String((input && input.overrideReason) || '').trim();
  let override = null;
  if (info.overlaps.length) {
    if (!actor || actor.role !== 'admin' || overrideNote.length < 5) {
      throw Object.assign(new Error(
        'That calendar day overlaps an already-closed shift period (' +
        info.overlaps.map(c => c.periodLabel).join('; ') +
        '). Reopen it first, or an administrator can override with a reason.'
      ), { status: 409, error: 'period_overlap', overlaps: info.overlaps, warnings: info.warnings });
    }
    override = { reason: overrideNote.slice(0, 300), by: actor.name, role: actor.role };
  }
  const totals = await getDayTotals(date);
  const { countedClean, discrepancies, hasDiscrepancy, note } =
    cleanCounted(counted, totals, explanation);
  const liability = await commissionLiability(date);
  const now = new Date().toISOString();
  const history = (existing ? existing.history : []).concat([{
    action: 'closed', at: now, by: actor.name, role: actor.role,
    periodStart: period.start, periodEnd: period.end, timezone: TIMEZONE,
    expectedTotal: totals.expectedTotal,
    countedTotal: round2(GROUPS.reduce((s, g) => s + countedClean[g], 0)),
    explanation: note, override
  }]);
  const dataJson = JSON.stringify({
    history, explanation: note, commission: liability, override, warnings: info.warnings
  });
  if (existing) {
    await db.prepare(
      'UPDATE day_closes SET period_start = ?, period_end = ?, timezone = ?, status = ?, totals_json = ?, ' +
      'counted_json = ?, discrepancies_json = ?, commission_liability = ?, signed_by_id = ?, ' +
      'signed_by_name = ?, signed_at = ?, data_json = ? WHERE id = ?'
    ).run(period.start, period.end, TIMEZONE, 'closed',
      JSON.stringify(storedTotals(totals)), JSON.stringify(countedClean),
      JSON.stringify(discrepancies), liability.totalDue, actor.id || null,
      actor.name, now, dataJson, existing.id);
  } else {
    await db.prepare(
      'INSERT INTO day_closes (id, close_date, period_start, period_end, timezone, status, totals_json, counted_json, ' +
      'discrepancies_json, commission_liability, signed_by_id, signed_by_name, signed_at, data_json, created_at) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(uuid(), date, period.start, period.end, TIMEZONE, 'closed',
      JSON.stringify(storedTotals(totals)), JSON.stringify(countedClean),
      JSON.stringify(discrepancies), liability.totalDue, actor.id || null,
      actor.name, now, dataJson, now);
  }
  await writeAudit({ user: actor }, override ? 'day_close.overlap_override' : 'day_close.signed_off', {
    entity: 'day_close', entityId: date,
    after: {
      periodStart: period.start, periodEnd: period.end, timezone: TIMEZONE,
      expected: totals.expected, counted: countedClean, discrepancies,
      commissionLiability: liability.totalDue, override
    },
    note: 'End-of-day close signed off for ' + date +
      (hasDiscrepancy ? ' with discrepancy: ' + note : ' (balanced)') +
      (override ? ' · ADMIN OVERLAP OVERRIDE: ' + override.reason : '')
  });
  const close = await getClose(date);
  return Object.assign({}, close, { totals, commission: liability, warnings: info.warnings });
}

async function reopenDay({ id, date, reason, actor }) {
  const note = String(reason || '').trim();
  if (note.length < 5) {
    throw Object.assign(new Error('Give a reason (at least 5 characters) for reopening the close'),
      { status: 400, error: 'reason_required' });
  }
  const existing = id ? await getCloseById(id) : await getClose(date);
  if (!existing || existing.status !== 'closed') {
    throw Object.assign(new Error(
      id ? 'That close is not closed' : 'Day ' + date + ' is not closed'
    ), { status: 409, error: 'not_closed' });
  }
  const now = new Date().toISOString();
  const history = existing.history.concat([{
    action: 'reopened', at: now, by: actor.name, role: actor.role, reason: note,
    periodStart: existing.periodStart, periodEnd: existing.periodEnd
  }]);
  const row = await db.prepare('SELECT data_json FROM day_closes WHERE id = ?').get(existing.id);
  const data = parseJson(row && row.data_json, {}) || {};
  data.history = history;
  data.explanation = '';
  await db.prepare(
    "UPDATE day_closes SET status = 'reopened', reopened_by_id = ?, reopened_by_name = ?, " +
    'reopen_reason = ?, reopened_at = ?, data_json = ? WHERE id = ?'
  ).run(actor.id || null, actor.name, note, now, JSON.stringify(data), existing.id);
  await writeAudit({ user: actor }, 'day_close.reopened', {
    entity: 'day_close', entityId: existing.id,
    note: 'Close reopened for ' + existing.periodLabel + ': ' + note
  });
  return getCloseById(existing.id);
}

module.exports = {
  GROUPS, TIMEZONE, methodGroup, isValidDay, today, round2,
  parseInstant, parsePeriod, accraLocal, accraLabel, defaultPeriod,
  getDayTotals, getPeriodTotals, previewPeriod,
  getClose, getCloseById, listCloses, isDayLocked, assertDayOpen,
  closeDay, closePeriod, reopenDay, commissionLiability, nextOpenDay,
  collectionAccounting, overlapInfo
};
