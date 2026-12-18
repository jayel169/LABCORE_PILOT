// routes/stock-requests.js
// Staff raise stock requests; the administrator sees all of them and approves, rejects or marks them fulfilled.
// Everyone else only sees the requests they raised themselves.
const express = require('express');
const { randomUUID } = require('crypto');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');

const router = express.Router();
router.use(requireAuth);

const REQUESTERS = ['admin', 'scientist', 'radiographer', 'sonographer', 'radiologist', 'nurse', 'doctor'];
const STATUSES = ['pending', 'approved', 'rejected', 'fulfilled'];
const URGENCY = ['normal', 'urgent'];
const DEPT_BY_ROLE = { scientist: 'Laboratory', radiographer: 'Radiography', sonographer: 'Sonography', radiologist: 'Radiography' };

function shape(r) {
  return {
    id: r.id, department: r.department, itemName: r.item_name, quantity: Number(r.quantity), unit: r.unit || '',
    urgency: r.urgency, note: r.note || '', status: r.status, requestedBy: r.requested_by_name,
    requestedByRole: r.requested_by_role || '', handledBy: r.handled_by_name || '', handledAt: r.handled_at || null,
    adminNote: r.admin_note || '', createdAt: r.created_at, updatedAt: r.updated_at
  };
}

router.get('/', requireRole(...REQUESTERS), async (req, res) => {
  const where = [];
  const args = [];
  if (req.user.role !== 'admin') { where.push('requested_by_id = ?'); args.push(String(req.user.id)); }
  if (req.query.status && STATUSES.includes(String(req.query.status))) { where.push('status = ?'); args.push(String(req.query.status)); }
  const rows = await db.prepare('SELECT * FROM stock_requests ' + (where.length ? 'WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY created_at DESC LIMIT 2000').all(...args);
  res.json(rows.map(shape));
});

// Admin badge: how many requests are waiting
router.get('/summary', requireRole('admin'), async (req, res) => {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM stock_requests WHERE status = 'pending'").get();
  res.json({ pending: Number(row.n) });
});

router.post('/', requireRole(...REQUESTERS), async (req, res) => {
  const p = req.body || {};
  const itemName = String(p.itemName || '').trim().slice(0, 200);
  const quantity = Number(p.quantity);
  if (!itemName) return res.status(400).json({ error: 'item_required', message: 'Enter the item you need.' });
  if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'bad_quantity', message: 'Quantity must be more than zero.' });
  const department = String(p.department || DEPT_BY_ROLE[req.user.role] || 'Laboratory').trim().slice(0, 60);
  const urgency = URGENCY.includes(p.urgency) ? p.urgency : 'normal';
  const id = 'SRQ-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + randomUUID().slice(0, 6).toUpperCase();
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO stock_requests
    (id, department, item_name, quantity, unit, urgency, note, status, requested_by_id, requested_by_name, requested_by_role, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`)
    .run(id, department, itemName, quantity, String(p.unit || 'pcs').slice(0, 20), urgency, String(p.note || '').slice(0, 500),
      String(req.user.id), req.user.name || 'Staff', req.user.role, now, now);
  await writeAudit(req, 'stock_request.created', { entity: 'stock_request', entityId: id, note: quantity + ' x ' + itemName + ' (' + department + ')' });
  res.status(201).json(shape(await db.prepare('SELECT * FROM stock_requests WHERE id = ?').get(id)));
});

router.patch('/:id', requireRole('admin'), async (req, res) => {
  const old = await db.prepare('SELECT * FROM stock_requests WHERE id = ?').get(req.params.id);
  if (!old) return res.status(404).json({ error: 'not_found' });
  const status = String((req.body || {}).status || '');
  if (!STATUSES.includes(status) || status === 'pending') return res.status(400).json({ error: 'bad_status', message: 'Status must be approved, rejected or fulfilled.' });
  if (status === 'fulfilled' && old.status !== 'approved' && old.status !== 'fulfilled') {
    return res.status(409).json({ error: 'not_approved', message: 'Approve the request before marking it fulfilled.' });
  }
  const now = new Date().toISOString();
  await db.prepare('UPDATE stock_requests SET status = ?, admin_note = ?, handled_by_name = ?, handled_at = ?, updated_at = ? WHERE id = ?')
    .run(status, String((req.body || {}).adminNote || old.admin_note || '').slice(0, 500), req.user.name || 'Admin', now, now, req.params.id);
  await writeAudit(req, 'stock_request.' + status, { entity: 'stock_request', entityId: req.params.id, note: old.item_name + ' requested by ' + old.requested_by_name });
  res.json(shape(await db.prepare('SELECT * FROM stock_requests WHERE id = ?').get(req.params.id)));
});

module.exports = router;
