// utils/stock.js
// Pure stock logic shared by routes/stock.js and routes/stock-requests.js.
// No database access here, so it can be unit-tested directly.
'use strict';

const { randomUUID } = require('crypto');

const DEPARTMENTS = ['Laboratory', 'Radiography', 'Sonography'];
const MOVEMENT_TYPES = ['receive', 'issue', 'adjust', 'expire'];
// v8.1 department-scoped stock (Jacob, 2026-12-24): each department sees
// and requests ONLY its own stock; admin sees/manages all. Departments are
// Laboratory, Radiography and Sonography only — Pharmacy keeps its own
// separate drug stock and is deliberately NOT a stock department.
// Doctor/nurse/receptionist/billing have no stock department: no access.
const DEPT_BY_ROLE = {
  scientist: 'Laboratory',
  lab_manager: 'Laboratory',
  radiographer: 'Radiography',
  radiologist: 'Radiography',
  sonographer: 'Sonography'
};
// Who may see stock levels / raise a stock request (own department only,
// except admin who sees all).
const VIEW_ROLES = ['admin', 'scientist', 'lab_manager', 'radiographer', 'sonographer', 'radiologist'];
// Who may add/receive/issue/adjust/expire stock: the departments that hold
// it (own department only), plus admin. Radiologist may view + request
// Radiography stock but not adjust it (existing pattern). Approving /
// fulfilling requests, removing items and importing stay admin-only.
const MANAGE_ROLES = ['admin', 'scientist', 'lab_manager', 'radiographer', 'sonographer'];

/** Department a user is scoped to: null = admin (all), undefined = none. */
function scopeDepartment(user) {
  if (!user) return undefined;
  if (user.role === 'admin' || user.hasAdminPower) return null;
  if (typeof user.role === 'string' && user.role.startsWith('custom:')) {
    // v8.9.5 custom roles: the staff account's department decides the
    // stock scope; fall back to the first effective base role's
    // department so a stock-ticked role is never unscoped (which the
    // list handlers would read as "all departments").
    const dept = String(user.department || '').trim();
    if (DEPARTMENTS.includes(dept)) return dept;
    const eff = Array.isArray(user.effectiveRoles) ? user.effectiveRoles : [];
    for (const role of eff) if (DEPT_BY_ROLE[role]) return DEPT_BY_ROLE[role];
    return undefined;
  }
  return DEPT_BY_ROLE[user.role];
}

/** True when the user may touch stock belonging to `department`. */
function canAccessDepartment(user, department) {
  const scope = scopeDepartment(user);
  if (scope === null) return DEPARTMENTS.includes(department);
  return scope !== undefined && scope === department;
}

function expiryWarningDays() {
  const n = Number(process.env.STOCK_EXPIRY_WARNING_DAYS);
  return Number.isFinite(n) && n >= 0 ? n : 30;
}

function todayIso(now) {
  return (now ? new Date(now) : new Date()).toISOString().slice(0, 10);
}

/** Valid YYYY-MM-DD calendar date, or null. */
function validDate(value) {
  const s = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

/** Whole days from today until expiryDate (negative = already expired). */
function daysToExpiry(expiryDate, today) {
  if (!expiryDate) return null;
  const ms = Date.parse(expiryDate + 'T00:00:00Z') - Date.parse((today || todayIso()) + 'T00:00:00Z');
  return Math.round(ms / 86400000);
}

/** 'expired' | 'expiring_soon' | 'ok' | 'none' (no expiry date recorded). */
function expiryStatus(expiryDate, today, warningDays) {
  const days = daysToExpiry(expiryDate, today);
  if (days == null) return 'none';
  if (days < 0) return 'expired';
  if (days <= (warningDays == null ? expiryWarningDays() : warningDays)) return 'expiring_soon';
  return 'ok';
}

function isExpired(item, today) {
  return expiryStatus(item && (item.expiry_date || item.expiryDate), today) === 'expired';
}

/** Low stock: at or below the reorder threshold (matches the old UI rule). */
function isLowStock(quantity, minLevel) {
  return Number(quantity) <= Number(minLevel);
}

/** FEFO order: earliest expiry first, no-expiry batches last, then oldest. */
function fefoSort(items) {
  return items.slice().sort((a, b) => {
    const ea = a.expiry_date || a.expiryDate || null;
    const eb = b.expiry_date || b.expiryDate || null;
    if (ea && eb && ea !== eb) return ea < eb ? -1 : 1;
    if (ea && !eb) return -1;
    if (!ea && eb) return 1;
    return String(a.created_at || a.createdAt || '').localeCompare(String(b.created_at || b.createdAt || ''));
  });
}

/**
 * Plan a deduction of `quantity` across batch rows, FEFO, skipping expired
 * batches (expired stock must never be issued). Returns
 * { allocations: [{item, take}], available, expiredQuantity } where
 * allocations is null when usable stock is insufficient.
 */
function planDeduction(items, quantity, today) {
  const wanted = Number(quantity);
  let available = 0;
  let expiredQuantity = 0;
  const usable = [];
  for (const item of items || []) {
    const qty = Number(item.quantity) || 0;
    if (qty <= 0) continue;
    if (isExpired(item, today)) { expiredQuantity += qty; continue; }
    available += qty;
    usable.push(item);
  }
  if (!(wanted > 0) || available < wanted) {
    return { allocations: null, available, expiredQuantity };
  }
  const allocations = [];
  let remaining = wanted;
  for (const item of fefoSort(usable)) {
    if (remaining <= 0) break;
    const take = Math.min(Number(item.quantity) || 0, remaining);
    if (take > 0) { allocations.push({ item, take }); remaining -= take; }
  }
  return { allocations, available, expiredQuantity };
}

function nameKey(name) {
  return String(name || '').trim().toLowerCase();
}

function batchKey(batchNumber) {
  return String(batchNumber || '').trim().toLowerCase();
}

/** Insert one append-only movement row. Caller owns the transaction. */
async function recordMovement(db, m) {
  const id = 'STM-' + randomUUID().slice(0, 12).toUpperCase();
  await db.prepare(`INSERT INTO stock_movements
    (id, item_id, department, item_name, batch_number, movement_type,
     quantity_delta, quantity_after, reason, reference_id, at, by_id, by_name, by_role)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, m.itemId, m.department, m.itemName, m.batchNumber || null, m.type,
      m.delta, m.quantityAfter, m.reason || null, m.referenceId || null,
      m.at || new Date().toISOString(),
      m.user && m.user.id != null ? String(m.user.id) : null,
      (m.user && m.user.name) || 'Staff', (m.user && m.user.role) || null);
  return id;
}

module.exports = {
  DEPARTMENTS, MOVEMENT_TYPES, VIEW_ROLES, MANAGE_ROLES, DEPT_BY_ROLE,
  scopeDepartment, canAccessDepartment,
  expiryWarningDays, todayIso, validDate, daysToExpiry, expiryStatus,
  isExpired, isLowStock, fefoSort, planDeduction, nameKey, batchKey,
  recordMovement
};
