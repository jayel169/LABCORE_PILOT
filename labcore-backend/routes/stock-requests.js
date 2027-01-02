// routes/stock-requests.js
// Staff raise stock requests for THEIR OWN department only (v8.1);
// the administrator sees all of them and approves, rejects or marks them
// fulfilled. Department staff see their whole department's requests (so
// colleagues can see what is already on order), never another department's.
// Doctor/nurse/receptionist/billing have no stock department: 403.
// Pharmacy is not a stock department.
//
// v6: fulfilling a request now deducts real server-side stock (FEFO across
// batches, expired batches never issued). If usable stock is insufficient
// the request stays 'approved' and the admin gets a 409 saying how much is
// available. Fulfilling an already-fulfilled request is a no-op, so stock
// can never be deducted twice.
const express = require('express');
const { randomUUID } = require('crypto');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const stock = require('../utils/stock');
const stockNotify = require('../utils/stock-notifications');

const router = express.Router();
router.use(requireAuth);

const REQUESTERS = stock.VIEW_ROLES;
const STATUSES = ['pending', 'approved', 'rejected', 'fulfilled'];
const URGENCY = ['normal', 'urgent'];
const DEPT_BY_ROLE = stock.DEPT_BY_ROLE;

function shape(r) {
  return {
    id: r.id, department: r.department, itemName: r.item_name, quantity: Number(r.quantity), unit: r.unit || '',
    urgency: r.urgency, note: r.note || '', status: r.status, requestedBy: r.requested_by_name,
    requestedByRole: r.requested_by_role || '', handledBy: r.handled_by_name || '', handledAt: r.handled_at || null,
    adminNote: r.admin_note || '', stockItemId: r.stock_item_id || null,
    createdAt: r.created_at, updatedAt: r.updated_at
  };
}

router.get('/', requireRole(...REQUESTERS), async (req, res) => {
  const where = [];
  const args = [];
  const scope = stock.scopeDepartment(req.user);
  if (req.query.department && scope !== null &&
      String(req.query.department) !== scope) {
    return res.status(403).json({ error: 'cross_department',
      message: 'You can only see ' + scope + ' stock requests.' });
  }
  if (scope !== null) { where.push('department = ?'); args.push(scope); }
  else if (req.query.department && stock.DEPARTMENTS.includes(String(req.query.department))) {
    where.push('department = ?'); args.push(String(req.query.department));
  }
  if (req.query.status && STATUSES.includes(String(req.query.status))) { where.push('status = ?'); args.push(String(req.query.status)); }
  const rows = await db.prepare('SELECT * FROM stock_requests ' + (where.length ? 'WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY created_at DESC, id DESC LIMIT 2000').all(...args);
  res.json(rows.map(shape));
});

// Admin badge: how many requests are waiting, plus stock warnings
router.get('/summary', requireRole('admin'), async (req, res) => {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM stock_requests WHERE status = 'pending'").get();
  const items = await db.prepare('SELECT * FROM stock_items WHERE active = 1').all();
  const today = stock.todayIso();
  res.json({
    pending: Number(row.n),
    lowStock: items.filter(i => stock.isLowStock(i.quantity, i.min_level)).length,
    expired: items.filter(i => stock.isExpired(i, today) && Number(i.quantity) > 0).length,
    expiringSoon: items.filter(i => stock.expiryStatus(i.expiry_date, today) === 'expiring_soon' && Number(i.quantity) > 0).length
  });
});

router.post('/', requireRole(...REQUESTERS), async (req, res) => {
  const p = req.body || {};
  let itemName = String(p.itemName || '').trim().slice(0, 200);
  const scope = stock.scopeDepartment(req.user);
  let department = String(p.department || DEPT_BY_ROLE[req.user.role] || 'Laboratory').trim().slice(0, 60);
  if (scope !== null && p.department && department !== scope) {
    return res.status(403).json({ error: 'cross_department',
      message: 'You can only request ' + scope + ' stock.' });
  }
  let unit = String(p.unit || 'pcs').slice(0, 20);
  let stockItemId = null;
  if (p.stockItemId) {
    const item = await db.prepare('SELECT * FROM stock_items WHERE id = ? AND active = 1').get(String(p.stockItemId));
    if (!item) return res.status(400).json({ error: 'bad_stock_item', message: 'That stock item no longer exists. Pick another item or type the name.' });
    if (scope !== null && item.department !== scope) {
      return res.status(403).json({ error: 'cross_department',
        message: 'You can only request ' + scope + ' stock.' });
    }
    stockItemId = item.id;
    itemName = item.name;
    department = item.department;
    unit = item.unit || unit;
  }
  const quantity = Number(p.quantity);
  if (!itemName) return res.status(400).json({ error: 'item_required', message: 'Enter the item you need.' });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'bad_quantity', message: 'Quantity must be more than zero.' });
  if (!stock.DEPARTMENTS.includes(department)) {
    if (scope !== null) department = scope;
    else return res.status(400).json({ error: 'bad_department',
      message: 'Department must be Laboratory, Radiography or Sonography.' });
  }
  if (scope !== null) department = scope;
  const urgency = URGENCY.includes(p.urgency) ? p.urgency : 'normal';
  const id = 'SRQ-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + randomUUID().slice(0, 6).toUpperCase();
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO stock_requests
    (id, department, item_name, quantity, unit, urgency, note, status, requested_by_id, requested_by_name, requested_by_role, stock_item_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`)
    .run(id, department, itemName, quantity, unit, urgency, String(p.note || '').slice(0, 500),
      String(req.user.id), req.user.name || 'Staff', req.user.role, stockItemId, now, now);
  await writeAudit(req, 'stock_request.created', { entity: 'stock_request', entityId: id, department, note: quantity + ' x ' + itemName + ' (' + department + ')' });
  const created = await db.prepare('SELECT * FROM stock_requests WHERE id = ?').get(id);
  // v8.9.52: bell the approvers (admins) — best-effort, deduped.
  await stockNotify.notifyStockRequestCreated(req, created);
  res.status(201).json(shape(created));
});

router.patch('/:id', requireRole('admin'), async (req, res) => {
  const status = String((req.body || {}).status || '');
  if (!STATUSES.includes(status) || status === 'pending') {
    return res.status(400).json({ error: 'bad_status', message: 'Status must be approved, rejected or fulfilled.' });
  }
  const now = new Date().toISOString();
  let old;
  let allocations = [];
  await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    old = await db.prepare('SELECT * FROM stock_requests WHERE id = ?' + (db.postgres ? ' FOR UPDATE' : '')).get(req.params.id);
    if (!old) { await db.exec('ROLLBACK'); return res.status(404).json({ error: 'not_found' }); }

    // Idempotent fulfil: never deduct twice for the same request.
    if (status === 'fulfilled' && old.status === 'fulfilled') {
      await db.exec('COMMIT');
      return res.json(shape(old));
    }
    const allowed = { pending: ['approved', 'rejected'], approved: ['rejected', 'fulfilled'], rejected: [], fulfilled: [] };
    if (!(allowed[old.status] || []).includes(status)) {
      await db.exec('ROLLBACK');
      return res.status(409).json({
        error: old.status === 'pending' && status === 'fulfilled' ? 'not_approved' : 'bad_transition',
        message: old.status === 'pending' && status === 'fulfilled'
          ? 'Approve the request before marking it fulfilled.'
          : 'A ' + old.status + ' request cannot become ' + status + '.'
      });
    }

    if (status === 'fulfilled') {
      // Candidate batches: every active batch of the item in that department.
      // A linked stock item pins the current name/department even if renamed.
      let department = old.department;
      let itemName = old.item_name;
      if (old.stock_item_id) {
        const linked = await db.prepare('SELECT * FROM stock_items WHERE id = ?').get(old.stock_item_id);
        if (linked) { department = linked.department; itemName = linked.name; }
      }
      const batches = await db.prepare(
        'SELECT * FROM stock_items WHERE department = ? AND name_key = ? AND active = 1' +
        (db.postgres ? ' FOR UPDATE' : '')
      ).all(department, stock.nameKey(itemName));
      const wantedUnit = String(old.unit || '').trim().toLowerCase();
      const matching = batches.filter(b => String(b.unit || '').trim().toLowerCase() === wantedUnit);
      if (batches.length && !matching.length) {
        await db.exec('ROLLBACK');
        return res.status(409).json({
          error: 'unit_mismatch',
          message: itemName + ' is stocked in ' + batches[0].unit + ' but the request asks for ' +
            old.quantity + ' ' + old.unit + '. Fix the request unit or the stock unit, then fulfil again.',
          available: 0, requested: Number(old.quantity)
        });
      }
      const plan = stock.planDeduction(matching, Number(old.quantity));
      if (!plan.allocations) {
        await db.exec('ROLLBACK');
        return res.status(409).json({
          error: 'insufficient_stock',
          message: 'Cannot fulfil: only ' + plan.available + ' ' + old.unit + ' of ' + itemName +
            ' usable in ' + department + ' stock, but ' + old.quantity + ' was requested' +
            (plan.expiredQuantity > 0 ? ' (' + plan.expiredQuantity + ' more is expired and cannot be issued)' : '') +
            '. Receive more stock first; the request stays approved.',
          available: plan.available, requested: Number(old.quantity), expiredQuantity: plan.expiredQuantity
        });
      }
      allocations = plan.allocations;
      for (const { item, take } of allocations) {
        const after = Number(item.quantity) - take;
        await db.prepare('UPDATE stock_items SET quantity = ?, updated_at = ?, updated_by = ? WHERE id = ?')
          .run(after, now, req.user.name || 'Admin', item.id);
        await stock.recordMovement(db, {
          itemId: item.id, department: item.department, itemName: item.name,
          batchNumber: item.batch_number, type: 'issue', delta: -take, quantityAfter: after,
          reason: 'Fulfilled stock request for ' + old.requested_by_name,
          referenceId: old.id, user: req.user, at: now
        });
      }
    }

    await db.prepare('UPDATE stock_requests SET status = ?, admin_note = ?, handled_by_name = ?, handled_at = ?, updated_at = ? WHERE id = ?')
      .run(status, String((req.body || {}).adminNote || old.admin_note || '').slice(0, 500), req.user.name || 'Admin', now, now, req.params.id);
    await db.exec('COMMIT');
  } catch (e) {
    try { await db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }
  await writeAudit(req, 'stock_request.' + status, {
    entity: 'stock_request', entityId: req.params.id, department: old.department,
    note: old.item_name + ' requested by ' + old.requested_by_name +
      (status === 'fulfilled'
        ? '; deducted ' + old.quantity + ' ' + old.unit + ' from ' +
          allocations.map(a => (a.item.batch_number ? 'batch ' + a.item.batch_number + ' ' : '') + a.take).join(', ')
        : '')
  });
  // v8.9.52: bell the requester with the decision; on fulfilment also
  // warn the department if a deducted batch is now low.
  await stockNotify.notifyStockRequestDecided(req, old, status,
    String((req.body || {}).adminNote || old.admin_note || ''));
  if (status === 'fulfilled' && allocations.length) {
    const deducted = [];
    for (const { item } of allocations) {
      const row = await db.prepare('SELECT * FROM stock_items WHERE id = ?').get(item.id);
      if (row) deducted.push(row);
    }
    await stockNotify.notifyStockWarnings(req, deducted);
  }
  res.json(shape(await db.prepare('SELECT * FROM stock_requests WHERE id = ?').get(req.params.id)));
});

module.exports = router;
