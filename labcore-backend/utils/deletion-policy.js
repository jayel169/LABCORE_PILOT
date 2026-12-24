// utils/deletion-policy.js
// Facility rules for deletion requests (Settings -> Deletion rules).
// Enforced by the server, so hiding or editing a button cannot get round them.
'use strict';
const db = require('../db');

const FINAL = ['validated', 'completed'];

function parse(s) { try { return JSON.parse(s) || {}; } catch (e) { return {}; } }

async function getPolicy() {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
  const f = row ? parse(row.value) : {};
  const min = Number(f.delMinReason);
  return {
    // anything unrecognised falls back to the strictest choice
    validated: f.delValidated === 'second_admin' ? 'second_admin' : 'never',
    secondPerson: f.delSecondPerson !== false, // v8 default ON
    minReason: Number.isFinite(min) && min >= 1 ? Math.min(min, 200) : 10,
    blockPaid: f.delBlockPaid !== false // v8 default ON
  };
}

// True if the order is validated now OR was ever validated. An amendment puts a
// released result back to Preliminary; that must not make it deletable.
function everFinalised(order) {
  const d = parse(order.data_json);
  return !!order.validated_at ||
    FINAL.includes(String(order.status || '').toLowerCase()) ||
    FINAL.includes(String(order.result_status || '').toLowerCase()) ||
    !!d.amended || !!d.previousValidation ||
    (Array.isArray(d.amendments) && d.amendments.length > 0) ||
    (Array.isArray(d.auditTrail) && d.auditTrail.some(e => e && e.event === 'Validated'));
}

// The orders that would disappear if this request were carried out.
async function affectedOrders(r) {
  const type = r.entity_type;
  let sql, arg;
  if (['order', 'result', 'imaging', 'prescription'].includes(type)) { sql = 'id = ?'; arg = r.entity_id; }
  else if (type === 'encounter') { sql = 'encounter_id = ?'; arg = r.visit_id || r.entity_id; }
  else if (type === 'patient') { sql = 'patient_id = ?'; arg = r.entity_id || r.patient_id; }
  else if (type === 'specimen') { sql = 'specimen_id = ?'; arg = r.entity_id; }
  else return [];
  const rows = await db.prepare('SELECT * FROM orders WHERE ' + sql).all(arg);
  return rows.filter(o => o.status !== 'deleted');
}

async function hasPayment(r) {
  let rows = [];
  if (r.entity_type === 'encounter') {
    rows = await db.prepare('SELECT data_json FROM encounters WHERE visit_id = ?').all(r.visit_id || r.entity_id);
  } else if (r.entity_type === 'patient') {
    rows = await db.prepare('SELECT data_json FROM encounters WHERE patient_id = ?').all(r.entity_id || r.patient_id);
  }
  if (rows.some(row => {
    const e = parse(row.data_json);
    return e.status !== 'Deleted' && Number(e.amountPaid) > 0;
  })) return true;
  // Ledger check (survives refund netting the JSON amount to zero).
  try {
    let sql, arg;
    if (r.entity_type === 'encounter') { sql = 'visit_id = ?'; arg = r.visit_id || r.entity_id; }
    else if (r.entity_type === 'patient') { sql = 'patient_id = ?'; arg = r.entity_id || r.patient_id; }
    else return false;
    const pay = await db.prepare(
      "SELECT COUNT(*) AS n FROM billing_payments WHERE " + sql + " AND status = 'successful'"
    ).get(arg);
    return Number(pay.n) > 0;
  } catch (e) { return false; }
}

/**
 * Returns null when allowed, otherwise { error, message }.
 * `reviewer` is the approving admin; leave it out when a request is being created.
 */
async function checkDeletion(r, reviewer) {
  // A "change validated result" request is an amendment, not a deletion.
  if (r.request_type === 'Change validated result') return null;
  const p = await getPolicy();

  if (String(r.reason || '').trim().length < p.minReason) {
    return { error: 'reason_too_short', message: 'Give a reason of at least ' + p.minReason + ' characters.' };
  }
  const final = (await affectedOrders(r)).filter(everFinalised);
  // Released/verified imaging studies are final clinical records too.
  try {
    let imgSql = null, imgArg = null;
    if (r.entity_type === 'patient') { imgSql = 'patient_id = ?'; imgArg = r.entity_id || r.patient_id; }
    else if (r.entity_type === 'encounter') { imgSql = 'visit_id = ?'; imgArg = r.visit_id || r.entity_id; }
    else if (r.entity_type === 'imaging') { imgSql = 'id = ?'; imgArg = r.entity_id; }
    if (imgSql) {
      const img = await db.prepare(
        "SELECT COUNT(*) AS n FROM imaging_studies WHERE " + imgSql +
        " AND status IN ('Verified','Released','Reported')"
      ).get(imgArg);
      if (Number(img.n) > 0) final.push({ imaging: true });
    }
  } catch (e) {}
  if (final.length && p.validated === 'never') {
    return {
      error: 'validated_result_protected',
      message: 'This includes ' + final.length + ' validated result(s), which cannot be deleted. Correct the result by amendment instead.'
    };
  }
  if (p.blockPaid && await hasPayment(r)) {
    return { error: 'paid_visit_protected', message: 'A payment is recorded on this visit, so it cannot be deleted.' };
  }
  if (reviewer && String(reviewer.id) === String(r.requested_by_id) &&
      (p.secondPerson || final.length)) {
    return {
      error: 'second_admin_required',
      message: 'A different administrator must approve this deletion.'
    };
  }
  return null;
}

module.exports = { getPolicy, checkDeletion, everFinalised };
