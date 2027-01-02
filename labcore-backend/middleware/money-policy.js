// middleware/money-policy.js
// Financial visibility, enforced on every /api response (v6 matrix):
//
//   admin        everything, including doctor commission.
//   billing      income, billing, receipts, cash-up, analytics revenue —
//                but NO commission data (endpoints 403, fields stripped).
//   receptionist billing/receipts/income-list/income-report/cash-up
//                while the admin setting "Receptionist handles
//                payments" is ON (default) — income WITHOUT commission
//                (commission endpoints 403, commission fields stripped
//                below). When the setting is OFF she is money-hidden
//                (below), income report included.
//   scientist / radiographer / radiologist / sonographer (clinical)
//                and money-hidden receptionist: no amounts anywhere —
//                billing/payments/totals are stripped from every JSON
//                response (patients, encounters, ...), money endpoints
//                answer 403, and only payment STATUS survives
//                (paymentStatus: paid/partial/unpaid, ok/reason on the
//                payment-status check) so clinical workflow still works.
//   doctor / nurse / pharmacist: no income/commission/analytics/receipts
//                endpoints; patient billing amounts unchanged from v5
//                (consultation/pharmacy workflows display them).
//
// Runs for every /api request; role comes from the signed token.
'use strict';

const jwt = require('jsonwebtoken');
const db = require('../db');
const authModule = require('./auth');
const { JWT_SECRET } = authModule;
const extractToken = authModule.extractToken || (req => {
  const header = req.headers.authorization || '';
  return { token: header.startsWith('Bearer ') ? header.slice(7) : null };
});

const CLINICAL_ROLES = ['scientist', 'lab_manager', 'radiographer', 'radiologist', 'sonographer'];
const customRoles = require('../utils/custom-roles');

// Endpoints a money-hidden user must never reach. Payment-status checks
// are exempt (status-only after stripping) so work-blocking still works.
const STATUS_ONLY_PATHS = [
  /^\/billing\/visits\/payment-status$/,
  /^\/billing\/visits\/[^/]+\/payment-status$/
];
const MONEY_HIDDEN_BLOCKED = ['/billing', '/analytics', '/income', '/commission', '/receipts', '/activity/money', '/management', '/refunds', '/golive'];
const COMMISSION_BLOCKED_ROLES = ['billing', 'receptionist', 'scientist', 'lab_manager', 'radiographer',
  'radiologist', 'sonographer', 'doctor', 'nurse', 'pharmacist'];
const INCOME_BLOCKED_ROLES = ['scientist', 'lab_manager', 'radiographer',
  'radiologist', 'sonographer', 'doctor', 'nurse', 'pharmacist'];

const MONEY_KEYS = new Set([
  'billing', 'payments', 'payment', 'amount', 'amountPaid', 'amountDue', 'balance', 'billed', 'paid',
  'price', 'unitPrice', 'sellingPrice', 'costPrice', 'cost', 'totalBilled', 'grandTotal', 'subtotal',
  'charge', 'charges', 'needsPricing', 'fee', 'fees', 'discount', 'receipt', 'receipts', 'invoice', 'claims',
  'totalAmount', 'totalPaid', 'paidAmount', 'amount_paid', 'balanceRemaining', 'totalCharged',
  'previousPaid', 'overpayment', 'billingAdjustments', 'collected', 'revenue', 'outstanding',
  'commission', 'commissionDue', 'commissionAccrued', 'accrued', 'accruedInPeriod', 'due', 'overpaid',
  'payout', 'payouts', 'effectiveRate', 'totalBrought', 'grandCollected', 'grandBilled',
  'total', 'netCollected', 'grossCollected', 'unitCost', 'commissionLiability', 'expected',
  'counted', 'discrepancies', 'refunded', 'refunds', 'creditNote', 'liability'
]);
const COMMISSION_KEYS = new Set([
  'commission', 'commissionDue', 'commissionAccrued', 'accrued', 'accruedInPeriod', 'due', 'overpaid',
  'payout', 'payouts', 'effectiveRate', 'rates', 'byService'
]);

let cache = { at: 0, value: true };
async function receptionSeesMoney() {
  if (Date.now() - cache.at < 5000) return cache.value;
  let value = false;
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
    // On unless an admin has explicitly switched it off
    value = !(row && row.value && JSON.parse(row.value).receptionSeesMoney === false);
  } catch (e) { value = true; }
  cache = { at: Date.now(), value };
  return value;
}
function resetCache() { cache = { at: 0, value: false }; }

function strip(value, keys, depth) {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => strip(v, keys, depth + 1));
  const out = {};
  for (const k of Object.keys(value)) {
    if (keys.has(k)) continue;
    out[k] = strip(value[k], keys, depth + 1);
  }
  return out;
}

function blocked(path, prefixes) {
  return prefixes.some(p => path === p || path.startsWith(p + '/'));
}

async function moneyPolicy(req, res, next) {
  let knownRole = null;
  try {
    const { token } = extractToken(req);
    if (!token) return next();
    let payload;
    try { payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }); } catch (e) { return next(); }
    // Role from the database, not the token: a demoted account must lose
    // money visibility immediately, not at token expiry.
    let role = payload && payload.role;
    knownRole = role;
    let staffRow = null;
    try {
      staffRow = await db.prepare('SELECT * FROM staff WHERE id = ?').get(payload.sub);
      if (staffRow && staffRow.status === 'active') { role = staffRow.role; knownRole = role; }
    } catch (e) { /* fall back to token role */ }
    if (!role || role === 'admin') return next();

    // v8.9.5 custom roles: money visibility follows the TICKED billing /
    // financial-report permissions, not the base-role mapping (a
    // patients-only custom role maps to receptionist for gates but must
    // not see amounts). Commission is blocked unless the role is an
    // effective administrator (admin-powers toggle Yes + admin power).
    let customMoneyVisible = null;
    let customIncomeVisible = null;
    if (customRoles.isCustomRole(role) && staffRow) {
      await customRoles.attachCustomRole(db, staffRow);
      if (staffRow.hasAdminPower) return next();
      customMoneyVisible = customRoles.hasAnyPermission(staffRow,
        ['billing.view', 'billing.payments', 'billing.refunds', 'reports.financial']);
      customIncomeVisible = customRoles.hasAnyPermission(staffRow,
        ['reports.financial', 'billing.view', 'billing.payments']);
    }

    const path = req.path || '';
    const moneyHidden = customMoneyVisible != null
      ? !customMoneyVisible
      : (CLINICAL_ROLES.includes(role) ||
        (role === 'receptionist' && !(await receptionSeesMoney())));

    if (blocked(path, ['/commission']) &&
        (COMMISSION_BLOCKED_ROLES.includes(role) || customMoneyVisible != null)) {
      return res.status(403).json({ error: 'financial_access_restricted', message: 'Doctor commission is available to administrators only.' });
    }
    if (blocked(path, ['/income']) &&
        (INCOME_BLOCKED_ROLES.includes(role) ||
         (customIncomeVisible != null && !customIncomeVisible))) {
      return res.status(403).json({ error: 'financial_access_restricted', message: 'Income reports are not available to your role.' });
    }

    if (moneyHidden) {
      const statusOnly = STATUS_ONLY_PATHS.some(re => re.test(path));
      // v8.2: prices are quotable by ALL staff (view all, edit own
      // department) — /prices is never money-hidden.
      const prefixes = role === 'receptionist'
        ? MONEY_HIDDEN_BLOCKED.concat(['/whatsapp', '/pharmacy'])
        : MONEY_HIDDEN_BLOCKED;
      // v8.9.18: My Desk + own-department Logistics are for every
      // department; the analytics route strips money for clinical
      // roles and the strip wrapper below removes any residue.
      // /analytics/person carries collected money: blocked when
      // money-hidden (e.g. receptionist handles payments OFF).
      const analyticsOwn = path === '/analytics/me' || path === '/analytics/logistics';
      if (!statusOnly && !analyticsOwn && blocked(path, prefixes)) {
        return res.status(403).json({ error: 'financial_access_restricted', message: 'Billing and amounts are not available to your role.' });
      }
      if (!blocked(path, ['/prices'])) {
        const json = res.json.bind(res);
        res.json = body => json(strip(body, MONEY_KEYS, 0));
      }
      return next();
    }

    // Billing / money-visible receptionist / others: strip commission
    // fields from any payload that happens to carry them (defence in
    // depth; commission endpoints themselves are admin-only above).
    if (role !== 'admin') {
      const json = res.json.bind(res);
      res.json = body => json(strip(body, COMMISSION_KEYS, 0));
    }
  } catch (e) {
    // Fail closed for money-hidden roles on money surfaces.
    if (knownRole && (CLINICAL_ROLES.includes(knownRole) ||
        customRoles.isCustomRole(knownRole)) &&
        blocked(req.path || '', MONEY_HIDDEN_BLOCKED)) {
      return res.status(403).json({ error: 'financial_access_restricted' });
    }
  }
  next();
}

module.exports = { moneyPolicy, resetCache, receptionSeesMoney, CLINICAL_ROLES };
