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
//
// v8.9.40 (Jacob): Shift Close is PERSON-SPECIFIC by who COLLECTED
// the money, enforced here on the server. A non-admin sees, previews,
// counts and closes only their own collected payments; another
// person's cases never appear in their preview/detail/history and
// the API refuses closing for someone else. Registered-by stays
// visible in detail rows but does not own the shift: Jacob registers
// + Ama collects = Ama's shift. Admins see every collector plus the
// facility total (summary/print; closing is per collector, on behalf
// only with a reason, labelled and audited). Refund/void/reversal
// portions are attributed to the ORIGINAL collector of each allocated
// payment (money out of that collector's drawer); any unallocated
// remainder goes to the approver who completed it. Payments whose
// collector cannot be identified (blank/ambiguous legacy name,
// online checkout with no initiator) sit in the admin-only
// "Not recorded" bucket so facility totals still reconcile:
// facility = sum of collectors + not recorded, no double counting.
// Pre-v8.9.40 closes are facility-wide history, labelled
// facility-legacy and never rewritten; a legacy close overlapping a
// collector period blocks re-closing that money without an admin
// override. Income & Payments visibility is unchanged (all sales).
'use strict';

const { v4: uuid } = require('uuid');
const db = require('../db');
const { writeAudit } = require('./audit');

const TIMEZONE = 'Africa/Accra'; // UTC+00:00, no daylight saving.
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const GROUPS = ['cash', 'momo', 'card', 'insurance', 'other'];
const UNKNOWN_COLLECTOR = '__unknown__';
const UNKNOWN_LABEL = 'Not recorded (unknown collector)';

function isAdminActor(actor) {
  return Boolean(actor) && (actor.role === 'admin' ||
    (Array.isArray(actor.effectiveRoles) && actor.effectiveRoles.includes('admin')));
}
function scopeFail(message, status, error) {
  return Object.assign(new Error(message), { status: status || 403, error: error || 'own_shift_only' });
}
async function staffIndex() {
  const rows = await db.prepare('SELECT id, name, role, status FROM staff').all().catch(() => []);
  const byId = new Map();
  const byName = new Map();
  rows.forEach(r => {
    byId.set(String(r.id), r);
    const key = String(r.name || '').trim().toLowerCase();
    if (key) {
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push(r);
    }
  });
  return { rows, byId, byName };
}
/** Collector identity for a money row: staff id wins; a recorded name
 *  resolves only when it matches exactly one staff account. */
function resolveCollector(id, name, idx) {
  const cleanName = String(name || '').trim();
  if (id && idx.byId.has(String(id))) {
    return { id: String(id), name: idx.byId.get(String(id)).name || cleanName || UNKNOWN_LABEL, known: true };
  }
  if (id) return { id: String(id), name: cleanName || UNKNOWN_LABEL, known: true };
  if (cleanName) {
    const matches = idx.byName.get(cleanName.toLowerCase()) || [];
    if (matches.length === 1) return { id: String(matches[0].id), name: matches[0].name, known: true };
    return { id: UNKNOWN_COLLECTOR, name: cleanName, known: false };
  }
  return { id: UNKNOWN_COLLECTOR, name: UNKNOWN_LABEL, known: false };
}
/**
 * Resolve the requested shift scope for an actor. Non-admins are
 * always scoped to themselves; asking for anyone else (or the
 * facility total) is refused. Admins may view facility or any
 * collector. No actor = internal legacy facility call.
 */
async function resolveScope(actor, requestedCollectorId) {
  const idx = await staffIndex();
  const requested = requestedCollectorId == null ? '' : String(requestedCollectorId).trim();
  if (!actor) {
    return { type: 'facility', collectorId: null, collectorName: null,
      label: 'Facility total (all collectors)', isAdmin: false, onBehalf: false, idx };
  }
  const admin = isAdminActor(actor);
  if (!admin) {
    if (requested && requested !== String(actor.id)) {
      throw scopeFail('Shift Close is personal: you can only see and close money collected by you (' +
        actor.name + '). Ask an administrator to view another person\'s shift.');
    }
    return { type: 'collector', collectorId: String(actor.id), collectorName: actor.name,
      label: 'My shift — collected by ' + actor.name, isAdmin: false, onBehalf: false, idx };
  }
  if (!requested || requested === 'facility') {
    return { type: 'facility', collectorId: null, collectorName: null,
      label: 'Facility total (all collectors)', isAdmin: true, onBehalf: false, idx };
  }
  if (requested === UNKNOWN_COLLECTOR) {
    return { type: 'collector', collectorId: UNKNOWN_COLLECTOR, collectorName: UNKNOWN_LABEL,
      label: 'Shift — ' + UNKNOWN_LABEL, isAdmin: true, onBehalf: true, idx };
  }
  let staff = idx.byId.get(requested);
  if (!staff) {
    // A collector may exist only on money/close rows (deleted staff,
    // imported history): still viewable by admin under that id.
    const known = await db.prepare(
      'SELECT received_by AS name FROM billing_payments WHERE received_by_id = ? LIMIT 1'
    ).get(requested).catch(() => null) || await db.prepare(
      'SELECT collector_name AS name FROM day_closes WHERE collector_id = ? LIMIT 1'
    ).get(requested).catch(() => null);
    if (known) staff = { id: requested, name: known.name || UNKNOWN_LABEL };
  }
  if (!staff) {
    throw scopeFail('That collector was not found. Choose a person from the list.', 400, 'collector_not_found');
  }
  const onBehalf = requested !== String(actor.id);
  return { type: 'collector', collectorId: requested, collectorName: staff.name,
    label: (onBehalf ? 'Shift — collected by ' : 'My shift — collected by ') + staff.name,
    isAdmin: true, onBehalf, idx };
}
function publicScope(scope) {
  return { type: scope.type, collectorId: scope.collectorId,
    collectorName: scope.collectorName, label: scope.label,
    isAdmin: scope.isAdmin, onBehalf: scope.onBehalf,
    canClose: scope.type === 'collector' };
}
function inScope(scope, collector) {
  return !scope || scope.type === 'facility' ||
    String(collector.id) === String(scope.collectorId);
}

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
    scope: row.scope || 'facility-legacy',
    collectorId: row.collector_id || null,
    collectorName: row.collector_name || null,
    scopeLabel: (row.scope === 'collector')
      ? 'Collected by ' + (row.collector_name || UNKNOWN_LABEL)
      : 'Facility (legacy — before own-collected shifts)',
    onBehalf: data.onBehalf || null,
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
async function listCloses(limit, actor) {
  const rows = await db.prepare(
    'SELECT * FROM day_closes ORDER BY COALESCE(period_start, close_date) DESC, signed_at DESC LIMIT ?'
  ).all(Math.min(365, Math.max(1, Number(limit) || 60)));
  const closes = rows.map(presentClose);
  // v8.9.40: non-admins see only their own shift history.
  if (actor && !isAdminActor(actor)) {
    return closes.filter(c => c.scope === 'collector' &&
      String(c.collectorId) === String(actor.id));
  }
  return closes;
}
function isFacilityClose(c) {
  return c && c.scope !== 'collector';
}
/** Legacy facility full-calendar-day close for a date. */
async function getClose(date) {
  if (!isValidDay(date)) return null;
  const p = legacyPeriod(date);
  const rows = await db.prepare(
    'SELECT * FROM day_closes WHERE close_date = ? ORDER BY signed_at DESC, created_at DESC'
  ).all(date);
  const row = rows.find(r => {
    if ((r.scope || 'facility-legacy') === 'collector') return false;
    const rp = rowPeriod(r);
    return rp && rp.startMs === p.startMs && rp.endMs === p.endMs;
  });
  return row ? presentClose(row) : null;
}
/** One collector's full-calendar-day close for a date. */
async function getCollectorClose(date, collectorId) {
  if (!isValidDay(date) || !collectorId) return null;
  const p = legacyPeriod(date);
  const rows = await db.prepare(
    'SELECT * FROM day_closes WHERE close_date = ? AND collector_id = ? ' +
    'ORDER BY signed_at DESC, created_at DESC'
  ).all(date, String(collectorId));
  const row = rows.find(r => {
    const rp = rowPeriod(r);
    return rp && rp.startMs === p.startMs && rp.endMs === p.endMs;
  });
  return row ? presentClose(row) : null;
}
/** Closes relevant to a scope for overlap/gap checks. A collector
 *  period also conflicts with legacy facility closes (that money was
 *  already signed facility-wide); other collectors never conflict. */
function relevantCloses(scope, closes) {
  return (closes || []).filter(c => {
    if (!scope || scope.type === 'facility') return isFacilityClose(c);
    return isFacilityClose(c) ||
      (c.scope === 'collector' && String(c.collectorId) === String(scope.collectorId));
  });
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
        overlaps.map(c => c.periodLabel + ' [' + (c.scopeLabel || 'facility') + ', closed by ' + (c.signedBy || 'unknown') + ']').join('; ') +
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
async function defaultPeriod(nowMs, scope) {
  const now = nowMs || Date.now();
  const closes = relevantCloses(scope, (await allCloseRows()).map(presentClose))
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
    if (commission.isDeletedEncounter(enc, row)) {
      map.set(row.visit_id, { lines: [], registeredBy: enc.registeredBy || '' });
      return;
    }
    map.set(row.visit_id, {
      lines: commission.effectiveLines(enc, orderTypeById)
        .concat(commission.cancelledLines(enc, orderTypeById)),
      registeredBy: enc.registeredBy || ''
    });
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
 * Refund/void/reversal attribution portions (v8.9.40): each allocated
 * portion belongs to the ORIGINAL collector of that payment; any
 * unallocated remainder belongs to the approver who completed it.
 */
function refundPortions(r, paymentById, idx) {
  const amount = Number(r.amount) || 0;
  const data = parseJson(r.data_json, {}) || {};
  const allocs = (Array.isArray(data.allocations) && data.allocations.length)
    ? data.allocations
    : (r.payment_id ? [{ paymentId: r.payment_id, amount }] : []);
  const portions = [];
  let allocated = 0;
  allocs.forEach(a => {
    const amt = round2(a.amount);
    if (!(amt > 0)) return;
    const pay = paymentById.get(a.paymentId);
    const collector = pay
      ? resolveCollector(pay.received_by_id, pay.received_by, idx)
      : resolveCollector(r.reviewed_by_id, r.reviewed_by_name, idx);
    portions.push({ collector, amount: amt });
    allocated = round2(allocated + amt);
  });
  const remainder = round2(amount - allocated);
  if (remainder > 0.005) {
    portions.push({
      collector: resolveCollector(r.reviewed_by_id, r.reviewed_by_name, idx),
      amount: remainder
    });
  }
  return portions;
}

function buildTotals({ period, date, scope, payments, refunds, receipts, linesByVisit, paymentById, idx }) {
  const gross = emptyGroups();
  const refunded = emptyGroups();
  const rawMethods = {};
  const deptMap = new Map();
  const userMap = new Map();
  const deptBucket = name => {
    if (!deptMap.has(name)) deptMap.set(name, { department: name, gross: 0, refunds: 0, net: 0 });
    return deptMap.get(name);
  };
  const userBucket = collector => {
    const key = String(collector.id);
    if (!userMap.has(key)) {
      userMap.set(key, { id: key, name: collector.name, gross: 0, refunds: 0, net: 0,
        paymentCount: 0, refundCount: 0, receiptCount: 0 });
    }
    return userMap.get(key);
  };
  const visitInfo = visitId => linesByVisit.get(visitId) || { lines: [], registeredBy: '' };

  const scopedPayments = [];
  payments.forEach(p => {
    const collector = resolveCollector(p.received_by_id, p.received_by, idx);
    if (!inScope(scope, collector)) return;
    scopedPayments.push({ p, collector });
    const amount = Number(p.amount) || 0;
    gross[methodGroup(p.method)] += amount;
    rawMethods[p.method || 'Other'] = round2((rawMethods[p.method || 'Other'] || 0) + amount);
    allocateDepartments(deptBucket, amount, visitInfo(p.visit_id).lines);
    const u = userBucket(collector);
    u.gross += amount; u.net += amount; u.paymentCount++;
  });

  const scopedRefunds = [];
  refunds.forEach(r => {
    const portions = refundPortions(r, paymentById, idx)
      .filter(portion => inScope(scope, portion.collector));
    if (!portions.length) return;
    const portionTotal = round2(portions.reduce((sum, x) => sum + x.amount, 0));
    if (!(portionTotal > 0)) return;
    scopedRefunds.push({ r, portions, portionTotal });
    refunded[methodGroup(r.method)] += portionTotal;
    let cancelTestOrderId = null;
    try {
      const d = JSON.parse(r.data_json || '{}');
      if (d.cancelTest && d.cancelTest.orderId) cancelTestOrderId = d.cancelTest.orderId;
    } catch (e) {}
    allocateDepartments(deptBucket, -portionTotal, visitInfo(r.visit_id).lines, cancelTestOrderId);
    portions.forEach(portion => {
      const u = userBucket(portion.collector);
      u.refunds += portion.amount; u.net -= portion.amount;
    });
    // Count the refund once per collector it touches.
    [...new Set(portions.map(x => String(x.collector.id)))].forEach(id => {
      const u = userMap.get(id);
      if (u) u.refundCount++;
    });
  });

  const scopedReceipts = [];
  (receipts || []).forEach(r => {
    const data = parseJson(r.data_json, {}) || {};
    const linked = data.paymentId ? paymentById.get(data.paymentId) : null;
    const collector = linked
      ? resolveCollector(linked.received_by_id, linked.received_by, idx)
      : resolveCollector(r.printed_by_id, r.printed_by, idx);
    if (!inScope(scope, collector)) return;
    scopedReceipts.push({ r, collector });
    userBucket(collector).receiptCount++;
  });

  const expected = emptyGroups();
  GROUPS.forEach(g => {
    gross[g] = round2(gross[g]);
    refunded[g] = round2(refunded[g]);
    expected[g] = round2(gross[g] - refunded[g]);
  });
  const sum = obj => round2(GROUPS.reduce((acc, g) => acc + obj[g], 0));
  return {
    date: date || null,
    scope: publicScope(scope),
    periodStart: period.start, periodEnd: period.end,
    periodStartLocal: period.startLocal, periodEndLocal: period.endLocal,
    timezone: TIMEZONE, periodLabel: period.label,
    gross, refunds: refunded, expected, rawMethods,
    byMethod: GROUPS.map(g => ({
      method: g, gross: gross[g], refunds: refunded[g], net: expected[g]
    })),
    byDepartment: finishBuckets(deptMap, ['gross', 'refunds', 'net']),
    byUser: finishBuckets(userMap, ['gross', 'refunds', 'net']),
    grossTotal: sum(gross), refundsTotal: sum(refunded), expectedTotal: sum(expected),
    paymentCount: scopedPayments.length, refundCount: scopedRefunds.length,
    receiptCount: scopedReceipts.length,
    receiptTotal: round2(scopedReceipts.reduce((acc, x) => acc + (Number(x.r.amount_paid) || 0), 0)),
    payments: scopedPayments.map(({ p, collector }) => ({
      id: p.id, patientId: p.patient_id, visitId: p.visit_id,
      amount: round2(p.amount), method: p.method, status: p.status,
      reference: p.reference || '', at: p.received_at || p.created_at,
      atLocal: accraLabel(p.received_at || p.created_at),
      by: collector.name, collectorId: collector.id, collectorName: collector.name,
      registeredBy: visitInfo(p.visit_id).registeredBy || '',
      accountingDate: p.accounting_date || String(p.received_at || p.created_at || '').slice(0, 10)
    })),
    refundRows: scopedRefunds.map(({ r, portions, portionTotal }) => ({
      id: r.id, patientId: r.patient_id, visitId: r.visit_id, kind: r.kind,
      amount: portionTotal, totalAmount: round2(r.amount), method: r.method || '',
      creditNoteNumber: r.credit_note_number || '',
      at: r.completed_at, atLocal: accraLabel(r.completed_at),
      by: r.reviewed_by_name || '',
      collectorId: portions.length === 1 ? portions[0].collector.id : null,
      collectorName: portions.map(x => x.collector.name).join(' + '),
      registeredBy: visitInfo(r.visit_id).registeredBy || ''
    })),
    receiptRows: scopedReceipts.map(({ r, collector }) => ({
      receiptNumber: r.receipt_number, patientId: r.patient_id || '',
      patientName: r.patient_name || '', visitId: r.visit_id || '',
      amountPaid: round2(r.amount_paid), balanceRemaining: round2(r.balance_remaining),
      method: r.payment_method || '', at: r.printed_at,
      atLocal: accraLabel(r.printed_at), by: r.printed_by || '',
      collectorId: collector.id, collectorName: collector.name,
      registeredBy: visitInfo(r.visit_id).registeredBy || ''
    }))
  };
}

async function loadMoneyRows() {
  const paymentRows = await db.prepare(
    "SELECT id, patient_id, visit_id, amount, method, status, reference, received_at, created_at, received_by, received_by_id, accounting_date " +
    "FROM billing_payments WHERE (status = 'successful' OR (status = 'voided' AND received_at IS NOT NULL)) " +
    "ORDER BY COALESCE(received_at, created_at)"
  ).all();
  let refundRows = [];
  try {
    refundRows = await db.prepare(
      "SELECT * FROM refund_requests WHERE status = 'completed' ORDER BY completed_at"
    ).all();
  } catch (e) { refundRows = []; }
  refundRows = refundRows.filter(r => {
    try {
      const d = JSON.parse(r.data_json || '{}');
      return !d.voidUnpaidBill && !d.voidPendingPayment;
    } catch (e) { return true; }
  });
  let receiptRows = [];
  try {
    receiptRows = await db.prepare(
      'SELECT receipt_number, patient_id, patient_name, visit_id, amount_paid, balance_remaining, payment_method, printed_at, printed_by, printed_by_id, data_json ' +
      'FROM receipts ORDER BY printed_at'
    ).all();
  } catch (e) { receiptRows = []; }
  return { paymentRows, refundRows, receiptRows };
}

/**
 * Totals for exactly [period.start, period.end), by actual timestamps,
 * scoped to one collector (or facility when scope is facility/null).
 * Gross = successful payments (+ payments later voided, whose void
 * subtracts when completed). Refunds/voids completed in the period
 * subtract, attributed per refundPortions().
 */
async function getPeriodTotals(periodInput, scope) {
  const period = periodInput && periodInput.startMs != null
    ? periodInput : parsePeriod(periodInput.start, periodInput.end, { allowFuture: true });
  const inPeriod = value => {
    const ms = parseInstant(value);
    return Number.isFinite(ms) && ms >= period.startMs && ms < period.endMs;
  };
  const idx = (scope && scope.idx) || await staffIndex();
  const { paymentRows, refundRows, receiptRows } = await loadMoneyRows();
  const paymentById = new Map(paymentRows.map(p => [p.id, p]));
  const payments = paymentRows.filter(p => inPeriod(p.received_at || p.created_at));
  const refunds = refundRows.filter(r => inPeriod(r.completed_at));
  const receipts = receiptRows.filter(r => inPeriod(r.printed_at));
  const linesByVisit = await departmentLinesByVisit(
    payments.map(p => p.visit_id).concat(refunds.map(r => r.visit_id))
      .concat(receipts.map(r => r.visit_id)));
  return buildTotals({ period, scope: scope || { type: 'facility' },
    payments, refunds, receipts, linesByVisit, paymentById, idx });
}

/** Legacy calendar-day totals (accounting-date basis), collector-scoped. */
async function getDayTotals(date, scope) {
  const idx = (scope && scope.idx) || await staffIndex();
  const { paymentRows, refundRows } = await loadMoneyRows();
  const paymentById = new Map(paymentRows.map(p => [p.id, p]));
  const dayOf = v => String(v || '').slice(0, 10);
  const payments = paymentRows.filter(p =>
    dayOf(p.accounting_date || p.received_at || p.created_at) === date);
  const refunds = refundRows.filter(r => dayOf(r.completed_at) === date);
  const linesByVisit = await departmentLinesByVisit(
    payments.map(p => p.visit_id).concat(refunds.map(r => r.visit_id)));
  return buildTotals({ period: legacyPeriod(date), date,
    scope: scope || { type: 'facility' },
    payments, refunds, receipts: [], linesByVisit, paymentById, idx });
}

async function collectorOptions(scope, totals) {
  if (!scope.isAdmin) return undefined;
  const seen = new Map();
  scope.idx.rows
    .filter(r => r.status === 'active' &&
      (['admin', 'billing', 'receptionist'].includes(r.role) ||
       String(r.role || '').startsWith('custom:')))
    .forEach(r => seen.set(String(r.id), { id: String(r.id), name: r.name, role: r.role }));
  ((totals && totals.byUser) || []).forEach(u => {
    if (!seen.has(String(u.id))) {
      seen.set(String(u.id), { id: String(u.id), name: u.name, role: null });
    }
  });
  return [...seen.values()].sort((a, b) =>
    (a.id === UNKNOWN_COLLECTOR) - (b.id === UNKNOWN_COLLECTOR) ||
    String(a.name).localeCompare(String(b.name)));
}

async function previewPeriod(startInput, endInput, options) {
  const opts = options || {};
  const scope = opts.scope || await resolveScope(opts.actor, opts.collectorId);
  let period;
  let defaults = null;
  if (startInput == null && endInput == null) {
    defaults = await defaultPeriod(null, scope);
    if (parseInstant(defaults.end) <= parseInstant(defaults.start)) {
      return {
        period: defaults, defaults, totals: null, overlaps: [],
        scope: publicScope(scope),
        collectors: await collectorOptions(scope, null),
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
    getPeriodTotals(period, scope),
    allCloseRows().then(rows => rows.map(presentClose))
  ]);
  const info = overlapInfo(period, relevantCloses(scope, closes));
  return {
    period: {
      start: period.start, end: period.end,
      startLocal: period.startLocal, endLocal: period.endLocal,
      timezone: TIMEZONE, label: period.label
    },
    defaults,
    scope: publicScope(scope),
    collectors: await collectorOptions(scope, totals),
    totals,
    overlaps: info.overlaps,
    previousClose: info.previous,
    nextClose: info.next,
    warnings: info.warnings,
    canClose: scope.type === 'collector' && info.overlaps.length === 0,
    nextPeriodStart: period.end,
    nextPeriodStartLocal: period.endLocal,
    timezone: TIMEZONE
  };
}

/** Facility-legacy lock, or one collector's full-day close lock. */
async function isDayLocked(date, collectorId) {
  if (!isValidDay(date)) return true; // fail closed
  const facility = await getClose(date);
  if (facility && facility.status === 'closed') return true;
  if (collectorId) {
    const own = await getCollectorClose(date, collectorId);
    if (own && own.status === 'closed') return true;
  }
  return false;
}
async function assertDayOpen(date, override) {
  const collectorIds = (override && override.collectorIds) || [];
  let locked = await isDayLocked(date);
  if (!locked && collectorIds.length) {
    // A refund completing inside a period the original collector has
    // already signed would change their closed totals: block it the
    // same way a locked day blocks completion.
    const nowMs = Date.now();
    const closes = (await allCloseRows()).map(presentClose);
    locked = closes.some(c => c.status === 'closed' && c.scope === 'collector' &&
      collectorIds.map(String).includes(String(c.collectorId)) &&
      parseInstant(c.periodStart) <= nowMs && nowMs < parseInstant(c.periodEnd));
  }
  if (!locked) return null;
  const reason = String((override && override.reason) || '').trim();
  const adminOverride = override &&
    (override.role === 'admin' ||
     (Array.isArray(override.effectiveRoles) && override.effectiveRoles.includes('admin')));
  if (adminOverride && reason.length >= 5) {
    return { date, reason: reason.slice(0, 300) };
  }
  throw Object.assign(new Error(
    'Day ' + date + ' is closed and locked for this shift. An administrator must reopen it, ' +
    'or record this with an admin override reason.'
  ), { status: 409, error: 'day_locked', date });
}
async function nextOpenDay(fromDate, collectorId) {
  let d = new Date(fromDate + 'T00:00:00Z');
  for (let i = 0; i < 370; i++) {
    const isoDay = d.toISOString().slice(0, 10);
    if (!(await isDayLocked(isoDay, collectorId))) return isoDay;
    d = new Date(d.getTime() + 86400000);
  }
  return d.toISOString().slice(0, 10);
}
async function collectionAccounting(override) {
  const date = today();
  const collectorId = override && override.collectorId;
  if (!(await isDayLocked(date, collectorId))) {
    return { accountingDate: date, collectedDate: date, lateAfterClose: false, override: null };
  }
  const reason = String((override && override.reason) || '').trim();
  const adminOverride = override &&
    (override.role === 'admin' ||
     (Array.isArray(override.effectiveRoles) && override.effectiveRoles.includes('admin')));
  if (adminOverride && reason.length >= 5) {
    return { accountingDate: date, collectedDate: date, lateAfterClose: false,
      override: { date, reason: reason.slice(0, 300) } };
  }
  const accountingDate = await nextOpenDay(
    new Date(Date.parse(date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10),
    collectorId);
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
async function requireCollectorScope(actor, collectorId, onBehalfReason) {
  // Closing always targets one collector: your own shift, or (admin
  // only, with a reason) someone else's / the not-recorded bucket.
  // The facility total is a summary to inspect/print, never a
  // sign-off, so counted money is entered once per collector.
  const requested = collectorId == null || collectorId === ''
    ? (actor ? String(actor.id) : '') : String(collectorId);
  if (requested === 'facility') {
    throw scopeFail('The facility total is a summary only. Choose a person to close their shift, ' +
      'or close your own shift.', 400, 'choose_collector');
  }
  const scope = await resolveScope(actor, requested);
  let onBehalf = null;
  if (scope.onBehalf) {
    const reason = String(onBehalfReason || '').trim();
    if (reason.length < 5) {
      throw scopeFail('Give a reason for closing ' + scope.collectorName +
        '\'s shift on their behalf (it is labelled and audit-logged).',
        400, 'on_behalf_reason_required');
    }
    onBehalf = { by: actor.name, byId: actor.id || null,
      collectorId: scope.collectorId, collectorName: scope.collectorName,
      reason: reason.slice(0, 300) };
  }
  return { scope, onBehalf };
}

// v8.9.47: Pastor Ben / admins are notified in-app when a shift is
// signed off (collector, period, expected/counted/variance; no patient
// details). Best-effort: never blocks the close itself.
async function notifyShiftClose(actor, close, totals, countedClean, discrepancies) {
  try {
    const { notifyRoles } = require('./notify');
    const expectedTotal = round2(totals.expectedTotal);
    const countedTotal = round2(GROUPS.reduce((acc, g) => acc + (countedClean[g] || 0), 0));
    const variance = round2(countedTotal - expectedTotal);
    await notifyRoles({ user: actor }, ['admin'], {
      kind: 'shift-close', type: variance === 0 ? 'success' : 'warning',
      title: 'Shift close signed off: ' + (close.collectorName || 'Unknown collector'),
      body: (close.collectorName || 'Collector') + ' signed off ' + close.periodLabel +
        '. Expected GH₵' + expectedTotal.toFixed(2) +
        ', counted GH₵' + countedTotal.toFixed(2) +
        ', variance GH₵' + variance.toFixed(2) +
        '. Signed by ' + (close.signedBy || actor.name) + '.',
      link: '/day-close.html',
      dedupeKey: 'shift-close:' + close.id,
      meta: { event: 'day_close.signed_off', closeId: close.id,
        collectorId: close.collectorId, expectedTotal, countedTotal, variance }
    });
  } catch (e) { /* notification is best-effort */ }
}

async function closePeriod(input) {
  const { start, end, periodStart, periodEnd, counted, explanation,
    overrideReason, actor, collectorId, onBehalfReason } = input || {};
  const { scope, onBehalf } = await requireCollectorScope(actor, collectorId, onBehalfReason);
  const period = parsePeriod(periodStart || start, periodEnd || end);
  const closes = relevantCloses(scope, (await allCloseRows()).map(presentClose));
  const info = overlapInfo(period, closes);
  const overrideNote = String(overrideReason || '').trim();
  let override = null;
  if (info.overlaps.length) {
    if (!isAdminActor(actor) || overrideNote.length < 5) {
      throw Object.assign(new Error(
        'This period overlaps an already-closed period for this shift (' +
        info.overlaps.map(c => c.periodLabel + ' [' + c.scopeLabel + ']').join('; ') +
        '), so closing it would double-count money. Reopen the earlier close first, ' +
        'or an administrator can override with a reason.'
      ), { status: 409, error: 'period_overlap', overlaps: info.overlaps, warnings: info.warnings });
    }
    override = {
      reason: overrideNote.slice(0, 300), by: actor.name, role: actor.role,
      overlaps: info.overlaps.map(c => ({ id: c.id, periodLabel: c.periodLabel, signedBy: c.signedBy }))
    };
  }
  const totals = await getPeriodTotals(period, scope);
  const { countedClean, discrepancies, hasDiscrepancy, note } =
    cleanCounted(counted, totals, explanation);
  const liabilityDate = iso(period.endMs - 1000).slice(0, 10);
  const liability = await commissionLiability(liabilityDate);
  const now = new Date().toISOString();
  const id = uuid();
  const closeDate = period.startLocal.slice(0, 10);
  const history = [{
    action: 'closed', at: now, by: actor.name, role: actor.role,
    collectorId: scope.collectorId, collectorName: scope.collectorName, onBehalf,
    periodStart: period.start, periodEnd: period.end, timezone: TIMEZONE,
    expectedTotal: totals.expectedTotal,
    countedTotal: round2(GROUPS.reduce((acc, g) => acc + countedClean[g], 0)),
    explanation: note, override
  }];
  await db.prepare(
    'INSERT INTO day_closes (id, close_date, period_start, period_end, timezone, status, totals_json, counted_json, ' +
    'discrepancies_json, commission_liability, signed_by_id, signed_by_name, signed_at, ' +
    'collector_id, collector_name, scope, data_json, created_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    id, closeDate, period.start, period.end, TIMEZONE, 'closed',
    JSON.stringify(storedTotals(totals)), JSON.stringify(countedClean),
    JSON.stringify(discrepancies), liability.totalDue,
    actor.id || null, actor.name, now,
    scope.collectorId, scope.collectorName, 'collector',
    JSON.stringify({ history, explanation: note, commission: liability, override, onBehalf, warnings: info.warnings }),
    now
  );
  await writeAudit({ user: actor }, override ? 'day_close.overlap_override' : 'day_close.signed_off', {
    entity: 'day_close', entityId: id,
    after: {
      periodStart: period.start, periodEnd: period.end, timezone: TIMEZONE,
      collectorId: scope.collectorId, collectorName: scope.collectorName, onBehalf,
      expected: totals.expected, counted: countedClean, discrepancies,
      commissionLiability: liability.totalDue, override
    },
    note: 'Shift close signed off (' + scope.label + ') for ' + period.label +
      (onBehalf ? ' · closed by ' + actor.name + ' on behalf: ' + onBehalf.reason : '') +
      (hasDiscrepancy ? ' with discrepancy: ' + note : ' (balanced)') +
      (override ? ' · ADMIN OVERLAP OVERRIDE: ' + override.reason : '')
  });
  const close = await getCloseById(id);
  await notifyShiftClose(actor, close, totals, countedClean, discrepancies);
  return Object.assign({}, close, {
    totals, commission: liability, warnings: info.warnings, scope: publicScope(scope),
    nextPeriodStart: period.end, nextPeriodStartLocal: period.endLocal
  });
}

/** Calendar-day sign-off for one collector (legacy API shape). */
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
  const { scope, onBehalf } = await requireCollectorScope(
    actor, input && input.collectorId, input && input.onBehalfReason);
  const existing = await getCollectorClose(date, scope.collectorId);
  if (existing && existing.status === 'closed') {
    throw Object.assign(new Error(
      scope.collectorName + '\'s shift for ' + date + ' is already closed'),
      { status: 409, error: 'already_closed' });
  }
  const period = legacyPeriod(date);
  const closes = relevantCloses(scope, (await allCloseRows()).map(presentClose))
    .filter(c => !existing || c.id !== existing.id);
  const info = overlapInfo(period, closes);
  const overrideNote = String((input && input.overrideReason) || '').trim();
  let override = null;
  if (info.overlaps.length) {
    if (!isAdminActor(actor) || overrideNote.length < 5) {
      throw Object.assign(new Error(
        'That calendar day overlaps an already-closed period for this shift (' +
        info.overlaps.map(c => c.periodLabel + ' [' + c.scopeLabel + ']').join('; ') +
        '). Reopen it first, or an administrator can override with a reason.'
      ), { status: 409, error: 'period_overlap', overlaps: info.overlaps, warnings: info.warnings });
    }
    override = { reason: overrideNote.slice(0, 300), by: actor.name, role: actor.role };
  }
  const totals = await getDayTotals(date, scope);
  const { countedClean, discrepancies, hasDiscrepancy, note } =
    cleanCounted(counted, totals, explanation);
  const liability = await commissionLiability(date);
  const now = new Date().toISOString();
  const history = (existing ? existing.history : []).concat([{
    action: 'closed', at: now, by: actor.name, role: actor.role,
    collectorId: scope.collectorId, collectorName: scope.collectorName, onBehalf,
    periodStart: period.start, periodEnd: period.end, timezone: TIMEZONE,
    expectedTotal: totals.expectedTotal,
    countedTotal: round2(GROUPS.reduce((acc, g) => acc + countedClean[g], 0)),
    explanation: note, override
  }]);
  const dataJson = JSON.stringify({
    history, explanation: note, commission: liability, override, onBehalf, warnings: info.warnings
  });
  let closeId = existing && existing.id;
  if (existing) {
    await db.prepare(
      'UPDATE day_closes SET period_start = ?, period_end = ?, timezone = ?, status = ?, totals_json = ?, ' +
      'counted_json = ?, discrepancies_json = ?, commission_liability = ?, signed_by_id = ?, ' +
      'signed_by_name = ?, signed_at = ?, collector_id = ?, collector_name = ?, scope = ?, data_json = ? WHERE id = ?'
    ).run(period.start, period.end, TIMEZONE, 'closed',
      JSON.stringify(storedTotals(totals)), JSON.stringify(countedClean),
      JSON.stringify(discrepancies), liability.totalDue, actor.id || null,
      actor.name, now, scope.collectorId, scope.collectorName, 'collector',
      dataJson, existing.id);
  } else {
    closeId = uuid();
    await db.prepare(
      'INSERT INTO day_closes (id, close_date, period_start, period_end, timezone, status, totals_json, counted_json, ' +
      'discrepancies_json, commission_liability, signed_by_id, signed_by_name, signed_at, ' +
      'collector_id, collector_name, scope, data_json, created_at) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(closeId, date, period.start, period.end, TIMEZONE, 'closed',
      JSON.stringify(storedTotals(totals)), JSON.stringify(countedClean),
      JSON.stringify(discrepancies), liability.totalDue, actor.id || null,
      actor.name, now, scope.collectorId, scope.collectorName, 'collector',
      dataJson, now);
  }
  await writeAudit({ user: actor }, override ? 'day_close.overlap_override' : 'day_close.signed_off', {
    entity: 'day_close', entityId: closeId,
    after: {
      periodStart: period.start, periodEnd: period.end, timezone: TIMEZONE,
      collectorId: scope.collectorId, collectorName: scope.collectorName, onBehalf,
      expected: totals.expected, counted: countedClean, discrepancies,
      commissionLiability: liability.totalDue, override
    },
    note: 'End-of-day close signed off (' + scope.label + ') for ' + date +
      (onBehalf ? ' · closed by ' + actor.name + ' on behalf: ' + onBehalf.reason : '') +
      (hasDiscrepancy ? ' with discrepancy: ' + note : ' (balanced)') +
      (override ? ' · ADMIN OVERLAP OVERRIDE: ' + override.reason : '')
  });
  const close = await getCloseById(closeId);
  await notifyShiftClose(actor, close, totals, countedClean, discrepancies);
  return Object.assign({}, close, {
    totals, commission: liability, warnings: info.warnings, scope: publicScope(scope),
    nextPeriodStart: period.end, nextPeriodStartLocal: period.endLocal
  });
}

async function reopenDay({ id, date, reason, actor }) {
  const note = String(reason || '').trim();
  if (note.length < 5) {
    throw Object.assign(new Error('Give a reason (at least 5 characters) for reopening the close'),
      { status: 400, error: 'reason_required' });
  }
  let existing = id ? await getCloseById(id) : null;
  if (!id && date) {
    if (!isValidDay(date)) {
      throw Object.assign(new Error('Give a valid date (YYYY-MM-DD)'), { status: 400, error: 'invalid_date' });
    }
    const rows = (await db.prepare(
      'SELECT * FROM day_closes WHERE close_date = ? ORDER BY signed_at DESC, created_at DESC'
    ).all(date)).map(presentClose).filter(c => c.status === 'closed');
    const visible = isAdminActor(actor) ? rows
      : rows.filter(c => c.scope === 'collector' && String(c.collectorId) === String(actor.id));
    if (visible.length > 1) {
      throw Object.assign(new Error(
        'More than one shift is closed for ' + date +
        '. Open the exact close from Recent closes and reopen that one.'),
        { status: 409, error: 'multiple_closes' });
    }
    existing = visible[0] || null;
  }
  if (!existing || existing.status !== 'closed') {
    throw Object.assign(new Error(
      id ? 'That close is not closed' : 'No closed shift found for ' + date
    ), { status: 409, error: 'not_closed' });
  }
  // v8.9.40: you may reopen only your own shift; admins may reopen any.
  if (!isAdminActor(actor) &&
      !(existing.scope === 'collector' && String(existing.collectorId) === String(actor.id))) {
    throw scopeFail('You can only reopen your own shift close. Ask an administrator to reopen another person\'s shift.');
  }
  const now = new Date().toISOString();
  const history = existing.history.concat([{
    action: 'reopened', at: now, by: actor.name, role: actor.role, reason: note,
    collectorId: existing.collectorId, collectorName: existing.collectorName,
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
    note: 'Close reopened (' + existing.scopeLabel + ') for ' + existing.periodLabel + ': ' + note
  });
  return getCloseById(existing.id);
}

module.exports = {
  GROUPS, TIMEZONE, UNKNOWN_COLLECTOR, UNKNOWN_LABEL,
  methodGroup, isValidDay, today, round2, isAdminActor, resolveScope,
  parseInstant, parsePeriod, accraLocal, accraLabel, defaultPeriod,
  getDayTotals, getPeriodTotals, previewPeriod,
  getClose, getCollectorClose, getCloseById, listCloses,
  isDayLocked, assertDayOpen,
  closeDay, closePeriod, reopenDay, commissionLiability, nextOpenDay,
  collectionAccounting, overlapInfo
};
