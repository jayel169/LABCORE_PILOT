// routes/stock.js
// Server-side stock & reagents (v6). Replaces the browser-localStorage list
// in stock.html: quantities, batch/lot and expiry now live in the database,
// every change is an append-only stock_movements row plus an audit entry,
// and stock can never go negative.
//
// Roles + department scope (v8.1, server-enforced — not just hidden in UI):
//   scientist=Laboratory, radiographer/radiologist=Radiography,
//   sonographer=Sonography, admin=all departments.
//   view    admin + department staff (own department only)
//   manage  admin + scientist/radiographer/sonographer (own department only):
//           add, receive, issue, adjust, expire
//   admin   remove an item, import the old browser list
//   doctor/nurse/receptionist/billing: no stock access at all.
//   Cross-department reads/writes (incl. guessed IDs and tampered
//   department fields) are 403. Pharmacy is NOT a stock department.
//   request/approve/fulfil live in routes/stock-requests.js (fulfil deducts here).
const express = require('express');
const { randomUUID } = require('crypto');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const stock = require('../utils/stock');
const stockNotify = require('../utils/stock-notifications');

const router = express.Router();
router.use(requireAuth);

const MAX_QTY = 1e9;

function shape(r, today) {
  const warningDays = stock.expiryWarningDays();
  return {
    id: r.id, department: r.department, name: r.name,
    batchNumber: r.batch_number || '', expiryDate: r.expiry_date || null,
    expiryStatus: stock.expiryStatus(r.expiry_date, today, warningDays),
    daysToExpiry: stock.daysToExpiry(r.expiry_date, today),
    quantity: Number(r.quantity), unit: r.unit || 'pcs',
    minLevel: Number(r.min_level),
    lowStock: stock.isLowStock(r.quantity, r.min_level),
    active: Number(r.active) !== 0,
    createdAt: r.created_at, updatedAt: r.updated_at, updatedBy: r.updated_by || ''
  };
}

function bad(res, status, error, message, extra) {
  return res.status(status).json(Object.assign({ error, message }, extra || {}));
}

/** 403 unless the user may touch `department` stock. Returns true if denied. */
function denyCrossDepartment(req, res, department) {
  if (stock.canAccessDepartment(req.user, department)) return false;
  bad(res, 403, 'cross_department',
    'You can only access ' + (stock.scopeDepartment(req.user) || 'your own department') +
    ' stock. Ask an administrator for other departments.');
  return true;
}

function parseQty(value, { allowZero = true } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > MAX_QTY || (!allowZero && n === 0)) return null;
  return n;
}

/** Validate/normalise item fields from a request body. Returns {fields} or {error}. */
function parseItem(p, partial) {
  const fields = {};
  if (!partial || p.department !== undefined) {
    const dept = String(p.department || 'Laboratory').trim();
    if (!stock.DEPARTMENTS.includes(dept)) return { error: 'Department must be Laboratory, Radiography or Sonography.' };
    fields.department = dept;
  }
  if (!partial || p.name !== undefined) {
    const name = String(p.name || '').trim().slice(0, 200);
    if (!name) return { error: 'Enter an item name.' };
    fields.name = name;
  }
  if (p.unit !== undefined || !partial) fields.unit = String(p.unit || 'pcs').trim().slice(0, 20) || 'pcs';
  if (p.minLevel !== undefined || !partial) {
    const min = parseQty(p.minLevel == null ? 5 : p.minLevel);
    if (min == null) return { error: 'Min level must be zero or more.' };
    fields.minLevel = min;
  }
  if (p.batchNumber !== undefined || !partial) {
    fields.batchNumber = String(p.batchNumber || '').trim().slice(0, 80) || null;
  }
  if (p.expiryDate !== undefined || !partial) {
    if (p.expiryDate == null || String(p.expiryDate).trim() === '') fields.expiryDate = null;
    else {
      const date = stock.validDate(p.expiryDate);
      if (!date) return { error: 'Expiry date must be a valid date (YYYY-MM-DD).' };
      fields.expiryDate = date;
    }
  }
  return { fields };
}

async function begin() { await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE'); }
async function commit() { await db.exec('COMMIT'); }
async function rollback() { try { await db.exec('ROLLBACK'); } catch (_) {} }
const FOR_UPDATE = () => (db.postgres ? ' FOR UPDATE' : '');

async function findByKey(department, name, batchNumber) {
  return db.prepare('SELECT * FROM stock_items WHERE department = ? AND name_key = ? AND batch_key = ?')
    .get(department, stock.nameKey(name), stock.batchKey(batchNumber));
}

// ---------------------------------------------------------------- list ----
router.get('/', requireRole(...stock.VIEW_ROLES), async (req, res) => {
  const where = ['active = 1'];
  const args = [];
  const scope = stock.scopeDepartment(req.user);
  if (req.query.department && scope !== null &&
      String(req.query.department) !== scope) {
    return denyCrossDepartment(req, res, String(req.query.department));
  }
  const department = scope !== null ? scope
    : (stock.DEPARTMENTS.includes(String(req.query.department || ''))
      ? String(req.query.department) : null);
  if (department) { where.push('department = ?'); args.push(department); }
  if (req.query.q) { where.push('name_key LIKE ?'); args.push('%' + stock.nameKey(req.query.q) + '%'); }
  const rows = await db.prepare(
    'SELECT * FROM stock_items WHERE ' + where.join(' AND ') +
    ' ORDER BY department, name_key, expiry_date IS NULL, expiry_date, created_at LIMIT 5000'
  ).all(...args);
  const today = stock.todayIso();
  // v8.9.50: opening Stock also surfaces low/expiry bells for items
  // that crossed the threshold with time (deduped per item per day).
  await stockNotify.notifyStockWarnings(req, rows);
  let items = rows.map(r => shape(r, today));
  const status = String(req.query.status || '');
  if (status === 'low') items = items.filter(i => i.lowStock);
  else if (status === 'expired') items = items.filter(i => i.expiryStatus === 'expired');
  else if (status === 'expiring_soon') items = items.filter(i => i.expiryStatus === 'expiring_soon');
  else if (status === 'out') items = items.filter(i => i.quantity <= 0);
  res.json({ items, summary: summarise(rows.map(r => shape(r, today))), expiryWarningDays: stock.expiryWarningDays(), scopeDepartment: scope, departments: scope === null ? stock.DEPARTMENTS : [scope] });
});

function summarise(items) {
  return {
    total: items.length,
    low: items.filter(i => i.lowStock).length,
    out: items.filter(i => i.quantity <= 0).length,
    expired: items.filter(i => i.expiryStatus === 'expired' && i.quantity > 0).length,
    expiringSoon: items.filter(i => i.expiryStatus === 'expiring_soon' && i.quantity > 0).length
  };
}

router.get('/summary', requireRole(...stock.VIEW_ROLES), async (req, res) => {
  const scope = stock.scopeDepartment(req.user);
  if (req.query.department && scope !== null &&
      String(req.query.department) !== scope) {
    return denyCrossDepartment(req, res, String(req.query.department));
  }
  const department = scope !== null ? scope
    : (stock.DEPARTMENTS.includes(String(req.query.department || ''))
      ? String(req.query.department) : null);
  const rows = department
    ? await db.prepare('SELECT * FROM stock_items WHERE active = 1 AND department = ?').all(department)
    : await db.prepare('SELECT * FROM stock_items WHERE active = 1').all();
  const today = stock.todayIso();
  const items = rows.map(r => shape(r, today));
  // v8.9.50: low-stock/expiry bells (department-scoped, deduped to
  // one per item per day per person, so this sweep cannot spam).
  await stockNotify.notifyStockWarnings(req, rows);
  res.json(Object.assign(summarise(items), {
    scopeDepartment: scope,
    expiryWarningDays: stock.expiryWarningDays(),
    lowItems: items.filter(i => i.lowStock),
    expiredItems: items.filter(i => i.expiryStatus === 'expired' && i.quantity > 0),
    expiringSoonItems: items.filter(i => i.expiryStatus === 'expiring_soon' && i.quantity > 0)
  }));
});

router.get('/movements', requireRole(...stock.VIEW_ROLES), async (req, res) => {
  const where = [];
  const args = [];
  const scope = stock.scopeDepartment(req.user);
  if (req.query.department && scope !== null &&
      String(req.query.department) !== scope) {
    return denyCrossDepartment(req, res, String(req.query.department));
  }
  if (req.query.itemId) {
    const item = await db.prepare('SELECT department FROM stock_items WHERE id = ?')
      .get(String(req.query.itemId));
    if (item && denyCrossDepartment(req, res, item.department)) return;
    where.push('item_id = ?'); args.push(String(req.query.itemId));
  }
  const department = scope !== null ? scope
    : (stock.DEPARTMENTS.includes(String(req.query.department || ''))
      ? String(req.query.department) : null);
  if (department) { where.push('department = ?'); args.push(department); }
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 2000);
  const rows = await db.prepare(
    'SELECT * FROM stock_movements ' + (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') +
    'ORDER BY at DESC, id DESC LIMIT ' + limit
  ).all(...args);
  res.json(rows.map(r => ({
    id: r.id, itemId: r.item_id, department: r.department, itemName: r.item_name,
    batchNumber: r.batch_number || '', type: r.movement_type,
    quantityDelta: Number(r.quantity_delta), quantityAfter: Number(r.quantity_after),
    reason: r.reason || '', referenceId: r.reference_id || '',
    at: r.at, byName: r.by_name, byRole: r.by_role || ''
  })));
});

// -------------------------------------------------------------- create ----
router.post('/', requireRole(...stock.MANAGE_ROLES), async (req, res) => {
  const p = req.body || {};
  const { fields, error } = parseItem(p, false);
  if (error) return bad(res, 400, 'bad_item', error);
  const quantity = parseQty(p.quantity == null ? 0 : p.quantity);
  if (quantity == null) return bad(res, 400, 'bad_quantity', 'Quantity must be zero or more.');
  if (p.department === undefined && stock.scopeDepartment(req.user) !== null) {
    fields.department = stock.scopeDepartment(req.user);
  }
  if (denyCrossDepartment(req, res, fields.department)) return;

  const existing = await findByKey(fields.department, fields.name, fields.batchNumber);
  if (existing && Number(existing.active) !== 0) {
    return bad(res, 409, 'already_exists',
      fields.name + ' already exists in ' + fields.department +
      (fields.batchNumber ? ' (batch ' + fields.batchNumber + ')' : '') +
      '. Receive more stock into it instead of adding it again.',
      { existingId: existing.id });
  }
  const now = new Date().toISOString();
  let itemId;
  await begin();
  try {
    if (existing) { // reactivate a removed item rather than colliding with it
      itemId = existing.id;
      await db.prepare(`UPDATE stock_items SET name = ?, batch_number = ?, expiry_date = ?, quantity = ?,
        unit = ?, min_level = ?, active = 1, updated_at = ?, updated_by = ? WHERE id = ?`)
        .run(fields.name, fields.batchNumber, fields.expiryDate, quantity, fields.unit,
          fields.minLevel, now, req.user.name || 'Staff', itemId);
    } else {
      itemId = 'STK-' + randomUUID().slice(0, 12).toUpperCase();
      await db.prepare(`INSERT INTO stock_items
        (id, department, name, name_key, batch_number, batch_key, expiry_date, quantity, unit,
         min_level, active, legacy_id, created_at, created_by, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, ?, ?)`)
        .run(itemId, fields.department, fields.name, stock.nameKey(fields.name),
          fields.batchNumber, stock.batchKey(fields.batchNumber), fields.expiryDate, quantity,
          fields.unit, fields.minLevel, now, req.user.name || 'Staff', now, req.user.name || 'Staff');
    }
    if (quantity > 0) {
      await stock.recordMovement(db, {
        itemId, department: fields.department, itemName: fields.name,
        batchNumber: fields.batchNumber, type: 'receive', delta: quantity,
        quantityAfter: quantity, reason: String(p.reason || 'Opening stock').slice(0, 500),
        user: req.user, at: now
      });
    }
    await commit();
  } catch (e) { await rollback(); throw e; }
  await writeAudit(req, 'stock.created', {
    entity: 'stock_item', entityId: itemId, department: fields.department,
    note: quantity + ' ' + fields.unit + ' x ' + fields.name +
      (fields.expiryDate ? ' (expires ' + fields.expiryDate + ')' : '')
  });
  const createdItem = await db.prepare('SELECT * FROM stock_items WHERE id = ?').get(itemId);
  await stockNotify.notifyStockWarnings(req, [createdItem]);
  res.status(201).json(shape(createdItem));
});

// -------------------------------------------------------------- update ----
router.patch('/:id', requireRole(...stock.MANAGE_ROLES), async (req, res) => {
  const p = req.body || {};
  const { fields, error } = parseItem(p, true);
  if (error) return bad(res, 400, 'bad_item', error);
  let newQuantity = null;
  if (p.quantity !== undefined) {
    newQuantity = parseQty(p.quantity);
    if (newQuantity == null) return bad(res, 400, 'bad_quantity', 'Quantity must be zero or more.');
  }
  const now = new Date().toISOString();
  let before;
  let after;
  await begin();
  try {
    before = await db.prepare('SELECT * FROM stock_items WHERE id = ?' + FOR_UPDATE()).get(req.params.id);
    if (!before || Number(before.active) === 0) { await rollback(); return bad(res, 404, 'not_found', 'Stock item not found.'); }
    if (!stock.canAccessDepartment(req.user, before.department) ||
        (fields.department && !stock.canAccessDepartment(req.user, fields.department))) {
      await rollback();
      return bad(res, 403, 'cross_department',
        'You can only access ' + (stock.scopeDepartment(req.user) || 'your own department') + ' stock.');
    }
    const merged = {
      department: fields.department || before.department,
      name: fields.name || before.name,
      batchNumber: fields.batchNumber !== undefined ? fields.batchNumber : before.batch_number,
      expiryDate: fields.expiryDate !== undefined ? fields.expiryDate : before.expiry_date,
      unit: fields.unit || before.unit,
      minLevel: fields.minLevel !== undefined ? fields.minLevel : Number(before.min_level)
    };
    const clash = await findByKey(merged.department, merged.name, merged.batchNumber);
    if (clash && clash.id !== before.id) {
      await rollback();
      return bad(res, 409, 'already_exists', 'Another stock item already has that department, name and batch.', { existingId: clash.id });
    }
    const quantity = newQuantity == null ? Number(before.quantity) : newQuantity;
    if (quantity !== Number(before.quantity) &&
        String(p.reason || '').trim().length < 5) {
      await rollback();
      return bad(res, 400, 'reason_required', 'Give a reason for changing the stock quantity.');
    }
    await db.prepare(`UPDATE stock_items SET department = ?, name = ?, name_key = ?, batch_number = ?,
      batch_key = ?, expiry_date = ?, quantity = ?, unit = ?, min_level = ?, updated_at = ?, updated_by = ?
      WHERE id = ?`)
      .run(merged.department, merged.name, stock.nameKey(merged.name), merged.batchNumber,
        stock.batchKey(merged.batchNumber), merged.expiryDate, quantity, merged.unit,
        merged.minLevel, now, req.user.name || 'Staff', before.id);
    if (quantity !== Number(before.quantity)) {
      await stock.recordMovement(db, {
        itemId: before.id, department: merged.department, itemName: merged.name,
        batchNumber: merged.batchNumber, type: 'adjust',
        delta: quantity - Number(before.quantity), quantityAfter: quantity,
        reason: String(p.reason || 'Stock count adjustment').slice(0, 500),
        user: req.user, at: now
      });
    }
    after = await db.prepare('SELECT * FROM stock_items WHERE id = ?').get(before.id);
    await commit();
  } catch (e) { await rollback(); throw e; }
  await writeAudit(req, 'stock.updated', {
    entity: 'stock_item', entityId: before.id, department: after.department,
    before: shape(before), after: shape(after),
    note: after.name + ': ' + before.quantity + ' -> ' + after.quantity + ' ' + after.unit
  });
  await stockNotify.notifyStockWarnings(req, [after]);
  res.json(shape(after));
});

// ------------------------------------------------------------ movement ----
router.post('/:id/movements', requireRole(...stock.MANAGE_ROLES), async (req, res) => {
  const p = req.body || {};
  const type = String(p.type || '');
  if (!stock.MOVEMENT_TYPES.includes(type)) {
    return bad(res, 400, 'bad_movement', 'Movement type must be receive, issue, adjust or expire.');
  }
  const reason = String(p.reason || '').trim().slice(0, 500);
  if ((type === 'adjust' || type === 'expire') && !reason) {
    return bad(res, 400, 'reason_required', 'Give a reason for an adjustment or expiry write-off.');
  }
  const now = new Date().toISOString();
  let item;
  let delta;
  await begin();
  try {
    item = await db.prepare('SELECT * FROM stock_items WHERE id = ?' + FOR_UPDATE()).get(req.params.id);
    if (!item || Number(item.active) === 0) { await rollback(); return bad(res, 404, 'not_found', 'Stock item not found.'); }
    if (!stock.canAccessDepartment(req.user, item.department)) {
      await rollback();
      return bad(res, 403, 'cross_department',
        'You can only access ' + (stock.scopeDepartment(req.user) || 'your own department') + ' stock.');
    }
    const current = Number(item.quantity);
    let quantityAfter;
    if (type === 'receive') {
      const qty = parseQty(p.quantity, { allowZero: false });
      if (qty == null) { await rollback(); return bad(res, 400, 'bad_quantity', 'Quantity received must be more than zero.'); }
      delta = qty; quantityAfter = current + qty;
    } else if (type === 'issue') {
      const qty = parseQty(p.quantity, { allowZero: false });
      if (qty == null) { await rollback(); return bad(res, 400, 'bad_quantity', 'Quantity issued must be more than zero.'); }
      if (stock.isExpired(item)) {
        await rollback();
        return bad(res, 409, 'expired_stock',
          item.name + ' expired on ' + item.expiry_date + ' and cannot be issued. Write it off as expired instead.',
          { available: 0, expiredQuantity: current });
      }
      if (qty > current) {
        await rollback();
        return bad(res, 409, 'insufficient_stock',
          'Only ' + current + ' ' + item.unit + ' of ' + item.name + ' in stock; cannot issue ' + qty + '.',
          { available: current, requested: qty });
      }
      delta = -qty; quantityAfter = current - qty;
    } else if (type === 'expire') {
      const qty = p.quantity == null ? current : parseQty(p.quantity, { allowZero: false });
      if (qty == null) { await rollback(); return bad(res, 400, 'bad_quantity', 'Quantity written off must be more than zero.'); }
      if (qty > current) {
        await rollback();
        return bad(res, 409, 'insufficient_stock',
          'Only ' + current + ' ' + item.unit + ' of ' + item.name + ' in stock; cannot write off ' + qty + '.',
          { available: current, requested: qty });
      }
      delta = -qty; quantityAfter = current - qty;
    } else { // adjust: quantity is the counted balance
      const counted = parseQty(p.quantity);
      if (counted == null) { await rollback(); return bad(res, 400, 'bad_quantity', 'Counted quantity must be zero or more.'); }
      delta = counted - current; quantityAfter = counted;
    }
    await db.prepare('UPDATE stock_items SET quantity = ?, updated_at = ?, updated_by = ? WHERE id = ?')
      .run(quantityAfter, now, req.user.name || 'Staff', item.id);
    await stock.recordMovement(db, {
      itemId: item.id, department: item.department, itemName: item.name,
      batchNumber: item.batch_number, type, delta, quantityAfter,
      reason: reason || null, referenceId: p.referenceId ? String(p.referenceId).slice(0, 80) : null,
      user: req.user, at: now
    });
    item = await db.prepare('SELECT * FROM stock_items WHERE id = ?').get(item.id);
    await commit();
  } catch (e) { await rollback(); throw e; }
  await writeAudit(req, 'stock.' + type, {
    entity: 'stock_item', entityId: item.id, department: item.department,
    note: item.name + ' ' + (delta >= 0 ? '+' : '') + delta + ' ' + item.unit +
      ' -> ' + item.quantity + (reason ? ' (' + reason + ')' : '')
  });
  await stockNotify.notifyStockWarnings(req, [item]);
  res.status(201).json(shape(item));
});

// -------------------------------------------------------------- remove ----
router.delete('/:id', requireRole('admin'), async (req, res) => {
  const item = await db.prepare('SELECT * FROM stock_items WHERE id = ?').get(req.params.id);
  if (!item || Number(item.active) === 0) return bad(res, 404, 'not_found', 'Stock item not found.');
  if (Number(item.quantity) > 0) {
    return bad(res, 409, 'stock_remaining',
      item.name + ' still has ' + item.quantity + ' ' + item.unit +
      ' in stock. Issue, adjust or write it off to zero before removing it.',
      { available: Number(item.quantity) });
  }
  const now = new Date().toISOString();
  await db.prepare('UPDATE stock_items SET active = 0, updated_at = ?, updated_by = ? WHERE id = ?')
    .run(now, req.user.name || 'Staff', item.id);
  await writeAudit(req, 'stock.removed', {
    entity: 'stock_item', entityId: item.id, department: item.department, note: item.name
  });
  res.json({ ok: true, id: item.id });
});

// ------------------------------------------------- import old browser list ----
// One-off migration of the localStorage list (labcore_stock). Admin-only.
// Idempotent: an item is skipped when its legacy id was already imported OR
// an item with the same department + name + batch already exists on the
// server, so re-running (or a second browser) never double-counts and never
// overwrites server quantities.
router.post('/import', requireRole('admin'), async (req, res) => {
  const list = Array.isArray((req.body || {}).items) ? req.body.items : null;
  if (!list) return bad(res, 400, 'bad_import', 'Send { items: [...] } from the old browser stock list.');
  if (list.length > 2000) return bad(res, 400, 'bad_import', 'Too many items to import at once (max 2000).');
  const now = new Date().toISOString();
  let imported = 0;
  let skipped = 0;
  await begin();
  try {
    for (const raw of list) {
      const name = String((raw && raw.name) || '').trim().slice(0, 200);
      if (!name) { skipped += 1; continue; }
      const department = stock.DEPARTMENTS.includes(String(raw.department || '').trim())
        ? String(raw.department).trim() : 'Laboratory';
      const batchNumber = String(raw.batchNumber || raw.batch || '').trim().slice(0, 80) || null;
      const legacyId = raw.id ? String(raw.id).slice(0, 80) : null;
      if (legacyId) {
        const seen = await db.prepare('SELECT id FROM stock_items WHERE legacy_id = ?').get(legacyId);
        if (seen) { skipped += 1; continue; }
      }
      const existing = await findByKey(department, name, batchNumber);
      if (existing) { skipped += 1; continue; }
      // A legacy row has no batch: if the item was already created on the
      // server under any batch, importing would double-count it.
      if (!batchNumber) {
        const sameName = await db.prepare(
          'SELECT id FROM stock_items WHERE department = ? AND name_key = ? AND active = 1 LIMIT 1'
        ).get(department, stock.nameKey(name));
        if (sameName) { skipped += 1; continue; }
      }
      const quantity = parseQty(raw.quantity == null ? 0 : raw.quantity) || 0;
      const minLevel = parseQty(raw.minLevel == null ? 5 : raw.minLevel);
      const itemId = 'STK-' + randomUUID().slice(0, 12).toUpperCase();
      await db.prepare(`INSERT INTO stock_items
        (id, department, name, name_key, batch_number, batch_key, expiry_date, quantity, unit,
         min_level, active, legacy_id, created_at, created_by, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
        .run(itemId, department, name, stock.nameKey(name), batchNumber, stock.batchKey(batchNumber),
          stock.validDate(raw.expiryDate), quantity,
          String(raw.unit || 'pcs').trim().slice(0, 20) || 'pcs',
          minLevel == null ? 5 : minLevel, legacyId, now, req.user.name || 'Staff', now, req.user.name || 'Staff');
      if (quantity > 0) {
        await stock.recordMovement(db, {
          itemId, department, itemName: name, batchNumber, type: 'receive', delta: quantity,
          quantityAfter: quantity, reason: 'Imported from browser stock list (localStorage)',
          user: req.user, at: now
        });
      }
      imported += 1;
    }
    await commit();
  } catch (e) { await rollback(); throw e; }
  if (imported > 0) {
    await writeAudit(req, 'stock.imported', {
      entity: 'stock_item',
      note: 'Imported ' + imported + ' item(s) from browser localStorage; ' + skipped + ' skipped as duplicates/invalid'
    });
  }
  res.json({ ok: true, imported, skipped, total: list.length });
});

module.exports = router;
