// middleware/money-policy.js
// Financial visibility for the receptionist.
// If an admin switches OFF Settings > Workflow > "Receptionist handles payments" (on by default):
//   - billing, prices, analytics and similar money endpoints answer 403
//   - amounts, bills and totals are removed from every other JSON response she receives
// Runs for every /api request, reads the role from the signed token (no extra DB lookup per
// request beyond a short-lived cache of the one setting).
'use strict';

const jwt = require('jsonwebtoken');
const db = require('../db');
const { JWT_SECRET } = require('./auth');

const BLOCKED_PREFIXES = ['/billing', '/prices', '/analytics'];
const MONEY_KEYS = new Set([
  'billing', 'payments', 'payment', 'amount', 'amountPaid', 'amountDue', 'balance', 'price', 'unitPrice',
  'sellingPrice', 'costPrice', 'cost', 'totalBilled', 'grandTotal', 'subtotal', 'charge', 'charges',
  'needsPricing', 'fee', 'fees', 'discount', 'receipt', 'receipts', 'invoice', 'claims'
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

function strip(value, depth) {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => strip(v, depth + 1));
  const out = {};
  for (const k of Object.keys(value)) {
    if (MONEY_KEYS.has(k)) continue;
    out[k] = strip(value[k], depth + 1);
  }
  return out;
}

async function moneyPolicy(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return next();
    let payload;
    try { payload = jwt.verify(token, JWT_SECRET); } catch (e) { return next(); }
    if (!payload || payload.role !== 'receptionist') return next();
    if (await receptionSeesMoney()) return next();

    const path = req.path || '';
    if (BLOCKED_PREFIXES.some(p => path === p || path.startsWith(p + '/'))) {
      return res.status(403).json({ error: 'financial_access_restricted', message: 'Billing and amounts are not available to your role.' });
    }
    const json = res.json.bind(res);
    res.json = body => json(strip(body, 0));
  } catch (e) { /* never block a request because of this filter */ }
  next();
}

module.exports = { moneyPolicy, resetCache, receptionSeesMoney };
