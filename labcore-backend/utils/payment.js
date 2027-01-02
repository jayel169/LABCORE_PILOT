// utils/payment.js
// ============================================================
// ONE server-side rule for "may work start on this visit?".
//
// A visit may start work when ANY of these is true:
//   1. Enforcement is switched off in Settings -> Payment rules.
//   2. An authorised person recorded an override on the visit
//      (reason + name + time, written to the audit log).
//   3. It is paid: paymentStatus === 'paid', or amountPaid >= billed (billed > 0).
//      A visit with NO bill raised (nothing billed, or only unpriced lines) is
//      NOT paid, unless "nothing billed counts as paid" is switched on.
//      v8.9.50: ANY unpriced (needsPricing) line blocks the gate even
//      when the priced part is fully paid — a mixed bill must not let
//      work start on a test nobody has priced yet.
//   4. An exception in Settings applies: STAT priority, Emergency
//      location, or an Insurance / Corporate / Package patient.
//
// The rule is checked only where work STARTS (specimen registration,
// first lab result entry, creating an imaging study). Work that has
// already started is never blocked half-way by a later bill change.
// ============================================================
'use strict';

const db = require('../db');

const DEFAULT_POLICY = {
  enforce: true,           // master switch
  requireBeforeSpecimens: true,
  requireBeforeResults: true,
  requireBeforeImaging: true,
  allowStat: false,        // STAT requests may start unpaid
  allowEmergency: false,   // Emergency-location visits may start unpaid
  allowInsured: false,     // Insurance / Corporate / Package patients may start unpaid
  zeroBilledIsPaid: false, // a visit with no bill raised does NOT count as paid (turn on in Settings for free services)
  listDays: 30             // Diagnostic Requests default look-back window
};

let policyCache = null;
let policyCachedAt = 0;
const POLICY_TTL_MS = 15 * 1000;

function resetCache() { policyCache = null; policyCachedAt = 0; }

async function getPolicy() {
  if (policyCache && Date.now() - policyCachedAt < POLICY_TTL_MS) return policyCache;
  let fac = {};
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
    if (row && row.value) fac = JSON.parse(row.value) || {};
  } catch (e) { fac = {}; }
  const on = (v, dflt) => (v === undefined || v === null || v === '' ? dflt : (v === true || v === 'on'));
  policyCache = {
    enforce: on(fac.payEnforce, DEFAULT_POLICY.enforce),
    requireBeforeSpecimens: on(fac.payRequireBeforeSpecimens, DEFAULT_POLICY.requireBeforeSpecimens),
    requireBeforeResults: on(fac.payRequireBeforeResults, DEFAULT_POLICY.requireBeforeResults),
    requireBeforeImaging: on(fac.payRequireBeforeImaging, DEFAULT_POLICY.requireBeforeImaging),
    allowStat: on(fac.payAllowStat, DEFAULT_POLICY.allowStat),
    allowEmergency: on(fac.payAllowEmergency, DEFAULT_POLICY.allowEmergency),
    allowInsured: on(fac.payAllowInsured, DEFAULT_POLICY.allowInsured),
    zeroBilledIsPaid: on(fac.payZeroBilledIsPaid, DEFAULT_POLICY.zeroBilledIsPaid),
    listDays: Math.min(3650, Math.max(1, Number(fac.payListDays) || DEFAULT_POLICY.listDays))
  };
  policyCachedAt = Date.now();
  return policyCache;
}

// Pure money check (no settings, no exceptions).
function evaluate(encounterData, opts) {
  const d = encounterData || {};
  const zeroOk = !!(opts && opts.zeroBilledIsPaid === true);
  const billing = Array.isArray(d.billing) ? d.billing : [];
  const live = billing.filter(b => b && !b.voided);
  const billed = live.reduce((s, b) => s + (Number(b.amount) || 0), 0);
  const needsPricing = Array.from(new Set(live
    .filter(b => b.needsPricing || !Number.isFinite(Number(b.amount)) || Number(b.amount) < 0)
    .map(b => b.item || 'Unnamed service')));
  const paid = Number(d.amountPaid) || 0;
  // paymentStatus 'paid' only counts when something was actually billed (or zero-billed is allowed)
  // v8: ledger-managed encounters (created from v8 on) are paid only by
  // money actually recorded; a bare paymentStatus flag never suffices.
  const statusCounts = !d.ledgerManaged && d.paymentStatus === 'paid';
  const ok = !needsPricing.length &&
    ((billed > 0 && (statusCounts || paid + 0.001 >= billed)) || (billed === 0 && zeroOk));
  return { ok, billed, paid, balance: Math.max(0, billed - paid), needsPricing };
}

async function getOverride(visitId) {
  try {
    const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get('payoverride:' + visitId);
    if (!row || !row.value) return null;
    const ov = JSON.parse(row.value);
    return ov && ov.reason ? ov : null;
  } catch (e) { return null; }
}

async function setOverride(visitId, override) {
  const key = 'payoverride:' + visitId;
  if (!override) { await db.prepare('DELETE FROM settings WHERE key = ?').run(key); return; }
  await db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(override));
}

// Full decision for a visit. Returns { ok, reason, billed, paid, balance, ... }.
// reason: 'enforcement_off' | 'override' | 'paid' | 'stat' | 'emergency' | 'insured' | 'unpaid' | 'no_visit'
async function getVisitPayment(visitId, patientId, action) {
  const policy = await getPolicy();
  const row = patientId
    ? await db.prepare('SELECT * FROM encounters WHERE visit_id = ? AND patient_id = ?').get(visitId, patientId)
    : await db.prepare('SELECT * FROM encounters WHERE visit_id = ?').get(visitId);
  if (!row) return { ok: false, reason: 'no_visit', billed: 0, paid: 0, balance: 0, missing: true };

  let data = {};
  try { data = JSON.parse(row.data_json || '{}'); } catch (e) {}
  const money = evaluate(data, policy);
  // v8.9.31: explicit payment state for list pills. "ok" answers
  // may-work-start (overrides/exceptions included); paymentState
  // answers what was actually paid, so a part-paid visit is never
  // labelled simply "Unpaid" and an unpaid one never "Paid".
  // The key name survives money-policy stripping (amounts do not),
  // so clinical roles see the state without seeing money.
  const paymentState = money.ok ? 'paid' : (money.paid > 0 ? 'partial' : 'unpaid');
  const out = Object.assign({ policy, paymentState }, money);

  if (!policy.enforce) return Object.assign(out, { ok: true, reason: 'enforcement_off' });
  if (action === 'specimen' && !policy.requireBeforeSpecimens) {
    return Object.assign(out, { ok: true, reason: 'specimen_rule_off' });
  }
  if (action === 'result' && !policy.requireBeforeResults) {
    return Object.assign(out, { ok: true, reason: 'result_rule_off' });
  }
  if (action === 'imaging' && !policy.requireBeforeImaging) {
    return Object.assign(out, { ok: true, reason: 'imaging_rule_off' });
  }
  // Overrides live in the settings table (not in the encounter JSON) so that
  // re-saving the patient record from the browser can never wipe them.
  const ov = await getOverride(visitId);
  if (ov) return Object.assign(out, { ok: true, reason: 'override', override: ov });
  if (money.ok) return Object.assign(out, { ok: true, reason: 'paid' });
  // Unpriced lines: exceptions below (STAT/emergency/insured) and an
  // admin override above may still let work start, but the visit is
  // never reported as paid while a line has no price.

  const priority = String(row.priority || data.priority || '').toLowerCase();
  if (policy.allowStat && priority === 'stat') return Object.assign(out, { ok: true, reason: 'stat' });

  const loc = String(row.location_type || data.locationType || '').toLowerCase();
  if (policy.allowEmergency && loc === 'emergency') return Object.assign(out, { ok: true, reason: 'emergency' });

  if (policy.allowInsured) {
    const pt = await db.prepare('SELECT payment_type FROM patients WHERE id = ?').get(row.patient_id);
    const type = String((pt && pt.payment_type) || '').toLowerCase();
    if (type && type !== 'self-pay' && type !== 'self pay' && type !== 'cash') {
      return Object.assign(out, { ok: true, reason: 'insured' });
    }
  }
  return Object.assign(out, {
    ok: false,
    reason: money.needsPricing && money.needsPricing.length ? 'needs_pricing' : 'unpaid'
  });
}

// Sends HTTP 402 and returns true when work may NOT start. Usage:
//   if (await rejectIfUnpaid(res, visitId, patientId)) return;
async function rejectIfUnpaid(res, visitId, patientId, action) {
  const pay = await getVisitPayment(visitId, patientId, action);
  if (pay.ok) return false;
  const unpriced = pay.needsPricing && pay.needsPricing.length
    ? ' These tests have no price yet: ' + pay.needsPricing.join(', ') +
      '. Set their prices in Price Management first.'
    : '';
  res.status(402).json({
    error: pay.reason === 'needs_pricing' ? 'needs_pricing' : 'payment_required',
    message: 'Reception has not collected the money for this visit (balance ' +
      pay.balance.toFixed(2) + '). Work cannot start until the bill is paid, ' +
      'or an administrator records an override.' + unpriced,
    billed: pay.billed, paid: pay.paid, balance: pay.balance,
    needsPricing: pay.needsPricing || []
  });
  return true;
}

module.exports = { DEFAULT_POLICY, getPolicy, resetCache, evaluate, getVisitPayment, rejectIfUnpaid, getOverride, setOverride };
