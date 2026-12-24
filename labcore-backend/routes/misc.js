// routes/misc.js
const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { v4: uuid } = require('uuid');

const router = express.Router();

/* ---------- PRICES ---------- */
router.get('/prices', requireAuth, async (req, res) => {
  const rows = await db.prepare('SELECT * FROM prices').all();
  const out = { services: {}, labTests: {}, imaging: {}, pharmacy: {} };
  rows.forEach(r => { out[r.category][r.key] = JSON.parse(r.data_json); });
  res.json(out);
});

router.put('/prices/:category/:key', requireAuth, requireRole('admin'), async (req, res) => {
  const { category, key } = req.params;
  if (!['services', 'labTests', 'imaging', 'pharmacy'].includes(category) || !key) {
    return res.status(400).json({ error: 'invalid_price_key' });
  }
  const price = Number((req.body || {}).price);
  if (!Number.isFinite(price) || price < 0 || price > 10000000) {
    return res.status(400).json({ error: 'invalid_price' });
  }
  const body = req.body || {};
  const clean = { price };
  for (const k of ['name', 'label', 'unit', 'code', 'placeholder']) {
    if (body[k] != null) clean[k] = typeof body[k] === 'boolean' ? body[k] : String(body[k]).slice(0, 200);
  }
  const before = await db.prepare('SELECT data_json FROM prices WHERE category=? AND key=?').get(category, key);
  const value = JSON.stringify(clean);
  await db.prepare(`
    INSERT INTO prices (category, key, data_json) VALUES (?,?,?)
    ON CONFLICT(category,key) DO UPDATE SET data_json = excluded.data_json
  `).run(category, key, value);
  await writeAudit(req, 'price.changed', { entity: 'price', entityId: `${category}:${key}`, before: before ? JSON.parse(before.data_json) : null, after: clean, note: key });
  res.json({ ok: true });
});

router.delete('/prices/:category/:key', requireAuth, requireRole('admin'), async (req, res) => {
  const { category, key } = req.params;
  if (!['services', 'labTests', 'imaging', 'pharmacy'].includes(category) || !key) {
    return res.status(400).json({ error: 'invalid_price_key' });
  }
  await db.prepare('DELETE FROM prices WHERE category = ? AND key = ?').run(category, key);
  await writeAudit(req, 'price.changed', { entity: 'price', entityId: `${category}:${key}`, note: 'Deleted ' + key });
  res.json({ ok: true });
});

router.post('/prices/sync', requireAuth, requireRole('admin'), async (req, res) => {
  const prices = req.body || {};
  const categories = ['services', 'labTests', 'imaging', 'pharmacy'];
  for (const category of categories) {
    for (const [key, value] of Object.entries(prices[category] || {})) {
      const price = Number(value && value.price);
      if (!key || key.length > 200 || !Number.isFinite(price) || price < 0 || price > 10000000) {
        return res.status(400).json({ error: 'invalid_price', category, key });
      }
    }
  }
  let insertedCount = 0;
  for (const category of categories) {
    for (const [key, value] of Object.entries(prices[category] || {})) {
      const result = await db.prepare(`
        INSERT INTO prices (category, key, data_json) VALUES (?,?,?)
        ON CONFLICT(category,key) DO NOTHING
      `).run(category, key, JSON.stringify(value));
      insertedCount += result.changes || 0;
    }
  }
  if (insertedCount) {
    await writeAudit(req, 'price.migrated', {
      entity: 'price',
      entityId: 'local-pricing-import',
      note: `Imported ${insertedCount} missing locally configured price(s)`
    });
  }
  res.json({ ok: true });
});

/* ---------- TEST PANELS ---------- */
router.get('/panels', requireAuth, async (req, res) => {
  const rows = await db.prepare('SELECT * FROM panels').all();
  res.json(rows.map(r => JSON.parse(r.data_json)));
});

router.put('/panels/:id', requireAuth, requireRole('admin', 'scientist'), async (req, res) => {
  const { id } = req.params;
  const p = req.body || {};
  await db.prepare(`
    INSERT INTO panels (id, name, code, data_json) VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, code=excluded.code, data_json=excluded.data_json
  `).run(id, p.name || '', p.code || '', JSON.stringify(p));
  await writeAudit(req, 'panel.saved', { entity: 'panel', entityId: id, note: p.name || '' });
  res.json({ ok: true });
});

/* ---------- RECEIPTS ---------- */
router.get('/receipts', requireAuth, requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  const rows = await db.prepare('SELECT * FROM receipts ORDER BY printed_at DESC LIMIT 500').all();
  res.json(rows.map(r => Object.assign({}, JSON.parse(r.data_json || '{}'), {
    // Stored columns win over the JSON blob (no forged overrides).
    receiptNumber: r.receipt_number,
    patientId: r.patient_id,
    patientName: r.patient_name,
    visitId: r.visit_id,
    amountPaid: r.amount_paid,
    balanceRemaining: r.balance_remaining,
    paymentMethod: r.payment_method,
    printedAt: r.printed_at,
    printedBy: r.printed_by
  })));
});

router.post('/receipts', requireAuth, requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  const p = req.body || {};
  const amountPaid = Number(p.amountPaid);
  const balanceRemaining = Number(p.balanceRemaining || 0);
  if (!p.receiptNumber || !p.patientId || !p.visitId ||
      !Number.isFinite(amountPaid) || amountPaid < 0 || amountPaid > 10000000 ||
      !Number.isFinite(balanceRemaining) || balanceRemaining < 0) {
    return res.status(400).json({ error: 'invalid_receipt' });
  }
  p.amountPaid = amountPaid; p.balanceRemaining = balanceRemaining;
  p.patientName = String(p.patientName || '').slice(0, 200);
  p.paymentMethod = String(p.paymentMethod || '').slice(0, 60);
  p.printedBy = req.user.name; // server-attributed, never client-claimed
  p.printedAt = new Date().toISOString(); // server-stamped, no backdating
  const existing = await db.prepare(
    'SELECT receipt_number FROM receipts WHERE receipt_number = ?').get(p.receiptNumber);
  if (existing) {
    // Reprint: the stored receipt is immutable.
    await writeAudit(req, 'receipt.reprinted', {
      entity: 'receipt', entityId: p.receiptNumber, patientId: p.patientId, visitId: p.visitId });
    return res.json({ ok: true, reprint: true });
  }
  // A new receipt must correspond to money actually recorded.
  const ledger = await db.prepare(
    "SELECT COALESCE(SUM(amount),0) AS total FROM billing_payments " +
    "WHERE patient_id = ? AND visit_id = ? AND status = 'successful'"
  ).get(p.patientId, p.visitId);
  if (amountPaid > Number(ledger.total) + 0.001) {
    return res.status(409).json({
      error: 'receipt_exceeds_recorded_payments',
      message: 'Receipt amount exceeds payments recorded for this visit.'
    });
  }
  await db.prepare(`
    INSERT INTO receipts (receipt_number, patient_id, patient_name, visit_id, amount_paid,
                          balance_remaining, payment_method, printed_at, printed_by, data_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(
    p.receiptNumber, p.patientId, p.patientName, p.visitId, p.amountPaid,
    p.balanceRemaining, p.paymentMethod, p.printedAt,
    p.printedBy, JSON.stringify(p)
  );
  await writeAudit(req, 'receipt.printed', {
    entity: 'receipt', entityId: p.receiptNumber, patientId: p.patientId, visitId: p.visitId,
    after: { amountPaid, balanceRemaining, method: p.paymentMethod || null } });
  res.json({ ok: true });
});

/* ---------- NOTIFICATIONS ---------- */
router.get('/notifications', requireAuth, async (req, res) => {
  const rows = await db.prepare(`
    SELECT * FROM notifications
    WHERE staff_name IS NULL OR staff_name = ?
    ORDER BY at DESC LIMIT 100
  `).all(req.user.name);
  res.json(rows.map(r => ({
    id: r.id, kind: r.kind, type: r.type, title: r.title, body: r.body,
    link: r.link, icon: r.icon, read: !!r.read, at: r.at
  })));
});

router.post('/notifications', requireAuth, async (req, res) => {
  const p = req.body || {};
  // Only admin may broadcast or notify another staff member by name.
  if (req.user.role !== 'admin' && p.staffName && p.staffName !== req.user.name) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (req.user.role !== 'admin' && !p.staffName) p.staffName = req.user.name;
  p.title = String(p.title || 'Notification').slice(0, 200);
  p.body = String(p.body || '').slice(0, 2000);
  p.link = p.link && /^\/[A-Za-z0-9_\-./?=&%]*$/.test(String(p.link)) ? String(p.link).slice(0, 300) : null;
  const id = 'NOTIF-' + uuid().slice(0, 12);
  await db.prepare(`
    INSERT INTO notifications (id, staff_name, kind, type, title, body, link, icon, read, at, meta_json)
    VALUES (?,?,?,?,?,?,?,?,0,?,?)
  `).run(id, p.staffName || null, p.kind || 'generic', p.type || 'info',
         p.title, p.body, p.link,
         p.icon || '🔔', new Date().toISOString(), JSON.stringify(p));
  res.json({ ok: true, id });
});

router.post('/notifications/:id/read', requireAuth, async (req, res) => {
  await db.prepare('UPDATE notifications SET read=1 WHERE id = ? AND (staff_name IS NULL OR staff_name = ?)')
    .run(req.params.id, req.user.name);
  res.json({ ok: true });
});

module.exports = router;