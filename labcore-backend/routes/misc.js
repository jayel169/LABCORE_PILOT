// routes/misc.js
const express = require('express');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const pricePolicy = require('../utils/prices');
const { notifyPriceNeeded, applyPanelPricePolicy, upsertPanelPrice, resolvePriceNeeded, stripTombstonedPanelPrice } = require('../utils/needs-pricing');
const { getConfiguredPrice } = require('../utils/pricing');
const { validateDeepLink } = require('../utils/notify');
const { v4: uuid } = require('uuid');
const reservedIds = require('../utils/reserved-ids');
const securityFeatures = require('../utils/security-features');

const router = express.Router();

/* ---------- v8.9.23 export protection check ----------
   The shared export helper calls this before downloading: every export
   is audited; exports above the admin-set row threshold alert admins
   and need second-admin approval when a second admin exists. */
router.post('/export-check', requireAuth, async (req, res) => {
  const rows = Math.max(0, Math.floor(Number((req.body || {}).rows) || 0));
  const title = String((req.body || {}).title || 'Export').slice(0, 200);
  const format = String((req.body || {}).format || '').slice(0, 20);
  const patientId = String((req.body || {}).patientId || '').slice(0, 128);
  await writeAudit(req, 'export.client', {
    entity: 'export', entityId: title, patientId,
    note: 'Exported ' + rows + ' rows as ' + (format || 'file') + ': ' + title
  });
  if (!await securityFeatures.requireLargeExportApproval(req, res, rows, title)) return;
  res.json({ ok: true, rows, thresholdRows: await securityFeatures.largeExportThreshold() });
});

/* ---------- PRICES (v8.9.8 policy, Jacob: all staff view/read-only;
   ONLY admin + receptionist create/edit/delete/clear, every category;
   every change audited) ---------- */
router.get('/prices', requireAuth, async (req, res) => {
  const rows = await db.prepare('SELECT * FROM prices').all();
  const out = { services: {}, labTests: {}, imaging: {}, pharmacy: {} };
  rows.forEach(r => {
    const d = JSON.parse(r.data_json);
    if (!out[r.category] || d.archived) return;
    // v8.9.16: every price carries its department; imaging splits into
    // Radiography / Sonography, ambiguous legacy rows are flagged
    // needsSorting for admin/receptionist instead of guessed.
    const dept = pricePolicy.priceDepartment(r.category, r.key, d);
    d.department = dept;
    d.needsSorting = r.category === 'imaging' && !dept;
    out[r.category][r.key] = d;
  });
  res.json(out);
});

// v8.9.8: literal admin/receptionist only (or full-admin-power custom
// role). Department edit and custom prices.edit no longer grant writes.
function canEditPriceForUser(user) {
  return pricePolicy.canEditPricesForUser(user);
}
function priceDenied(req, res) {
  return res.status(403).json({
    error: 'price_edit_not_allowed',
    message: pricePolicy.editDeniedMessage(req && req.user)
  });
}
function requirePriceEditor(req, res, next) {
  if (!canEditPriceForUser(req.user)) return priceDenied(req, res);
  return next();
}

// Price history: visible to all staff (transparency). Old/new values use
// oldValue/newValue keys so money-field stripping never hides them.
router.post('/prices/clear-all', requireAuth, requirePriceEditor, requireStepUp, async (req, res) => {
  if (String((req.body||{}).confirm||'') !== 'CLEAR PRICES') {
    return res.status(400).json({ error:'confirm_required', message:'Type CLEAR PRICES to confirm clearing every price.' });
  }
  const result = await require('../utils/clear-catalogue').clearAllPrices(req);
  // v8.9.52: the Price needed tag/notification returns for every
  // panel/exam that just lost its price (deduped per item).
  try {
    const panels = await db.prepare(
      "SELECT id, name FROM panels WHERE data_json NOT LIKE '%\"status\":\"archived\"%'").all();
    for (const panel of panels) {
      await notifyPriceNeeded(req, { kind: 'lab_panel', name: panel.name,
        category: 'labTests', entityId: panel.id }).catch(() => {});
    }
    const exams = await db.prepare(
      'SELECT id, name, modality FROM imaging_exams WHERE active = 1').all();
    for (const exam of exams) {
      await notifyPriceNeeded(req, { kind: 'imaging_exam', name: exam.name,
        category: 'imaging', entityId: exam.id, detail: exam.modality }).catch(() => {});
    }
  } catch (e) { /* notifications never block the clear */ }
  res.json(result);
});
router.get('/prices/history', requireAuth, async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const rows = await db.prepare(
    "SELECT * FROM audit_log WHERE event IN ('price.changed','price.deleted','price.migrated') " +
    'ORDER BY id DESC LIMIT ?'
  ).all(limit);
  const parse = v => { try { return v ? JSON.parse(v) : null; } catch (e) { return null; } };
  res.json(rows.map(r => {
    const before = parse(r.before_json), after = parse(r.after_json);
    const parts = String(r.entity_id || '').split(':');
    return {
      id: r.audit_id, at: r.at, by: r.by_name, role: r.role,
      action: r.event === 'price.deleted' ? 'deleted' : (before ? 'updated' : 'created'),
      category: parts[0] || '', item: parts.slice(1).join(':') || r.note || '',
      department: r.department || '',
      oldValue: before && before.price != null ? Number(before.price) : null,
      newValue: after && after.price != null ? Number(after.price) : null,
      note: r.note || ''
    };
  }));
});

router.put('/prices/:category/:key', requireAuth, async (req, res) => {
  const { category, key } = req.params;
  if (!pricePolicy.CATEGORIES.includes(category) || !key || key.length > 200) {
    return res.status(400).json({ error: 'invalid_price_key', message: 'That price category or item is not valid.' });
  }
  const price = Number((req.body || {}).price);
  if (!Number.isFinite(price) || price < 0 || price > 10000000) {
    return res.status(400).json({ error: 'invalid_price', message: 'Enter a valid price of zero or more.' });
  }
  const body = req.body || {};
  const clean = { price };
  for (const k of ['name', 'label', 'unit', 'code', 'placeholder', 'category', 'modality']) {
    if (body[k] != null) clean[k] = typeof body[k] === 'boolean' ? body[k] : String(body[k]).slice(0, 200);
  }
  // v8.9.16: admin/receptionist may explicitly sort an imaging price
  // into Radiography or Sonography (the fix for a Needs-sorting row).
  if (category === 'imaging' && body.department != null) {
    const dept = require('../utils/departments').canonicalDepartment(body.department);
    if (dept !== 'Radiography' && dept !== 'Sonography') {
      return res.status(400).json({ error: 'invalid_department',
        message: 'Imaging prices belong to Radiography or Sonography — choose one of those departments.' });
    }
    clean.department = dept;
    if (!clean.modality) clean.modality = dept === 'Sonography' ? 'US' : 'XR';
  }
  const beforeRow = await db.prepare('SELECT data_json FROM prices WHERE category=? AND key=?').get(category, key);
  const before = beforeRow ? JSON.parse(beforeRow.data_json) : null;
  // Scope is judged on the EXISTING entry first, so re-labelling an
  // ultrasound as X-Ray (or vice versa) cannot steal edit rights.
  const scopeEntry = before || clean;
  // v8.9.44: scientist/manager may add/update labTests only.
  if (!pricePolicy.canEditPriceCategory(req.user, category)) return priceDenied(req, res);
  const department = pricePolicy.priceDepartment(category, key,
    Object.assign({}, scopeEntry, clean.department ? { department: clean.department } : {}));
  clean.department = department;
  clean.needsSorting = category === 'imaging' && !department;
  // v8.9.23 sensitive approval: step-up always; second-admin approval
  // when a second admin exists; sole admin proceeds with audit+alert.
  {
    let stepped = false;
    await requireStepUp(req, res, () => { stepped = true; });
    if (!stepped) return;
    // Scientist/manager lab-price edits are their authorised job:
    // step-up + audit + admin alert, no second-admin approval queue.
    if (!pricePolicy.isLabPriceEditor(req.user) &&
        !await securityFeatures.requireSensitiveApproval(req, res, {
      kind: 'price_change',
      title: 'Price change: ' + key + ' to GHS ' + price.toFixed(2),
      detail: category + ':' + key + (before ? ' was GHS ' + Number(before.price).toFixed(2) : ' (new)')
    })) return;
  }
  await db.prepare(`
    INSERT INTO prices (category, key, data_json) VALUES (?,?,?)
    ON CONFLICT(category,key) DO UPDATE SET data_json = excluded.data_json
  `).run(category, key, JSON.stringify(clean));
  // Explicit re-pricing is the one way back from a deletion tombstone.
  await require('../utils/clear-catalogue').clearPriceTombstone(category, key)
    .catch(() => {});
  await writeAudit(req, 'price.changed', {
    entity: 'price', entityId: `${category}:${key}`, department,
    before, after: clean,
    note: `${before ? 'Updated' : 'Created'} ${key} (${department || 'Needs sorting'})` +
      (before ? ` GHS ${Number(before.price).toFixed(2)} -> GHS ${price.toFixed(2)}` : ` at GHS ${price.toFixed(2)}`)
  });
  await securityFeatures.alertAdmins(req, {
    kind: 'price_change', includeActor: true,
    title: 'Price changed: ' + key,
    body: (req.user.name || 'A user') + ' ' + (before ? 'changed' : 'set') + ' the price of ' +
      key + ' to GHS ' + price.toFixed(2) +
      (before ? ' (was GHS ' + Number(before.price).toFixed(2) + ')' : '') + '.',
    dedupeKey: 'security:price:' + category + ':' + key + ':' + price + ':' +
      new Date().toISOString().slice(0, 13)
  });
  // v8.9.7: editing an imaging price in Price Management also creates/
  // reactivates the imaging catalogue entry, so both sides stay one record.
  if (category === 'imaging') {
    const sub = String(clean.modality || clean.category || '').trim().toUpperCase();
    // Ambiguous (Needs sorting) rows do not invent a catalogue exam
    // until an admin/receptionist sorts them into a department.
    const modality = ['XR','US','CT','MRI','MG','FL'].includes(sub) ? sub
      : (department === 'Sonography' ? 'US' : department === 'Radiography' ? 'XR' : null);
    if (modality) {
    const now = new Date().toISOString();
    const exam = await db.prepare('SELECT * FROM imaging_exams WHERE LOWER(name)=LOWER(?) AND modality=?').get(key, modality);
    if (exam) {
      await db.prepare('UPDATE imaging_exams SET active=1, code=COALESCE(?,code), updated_at=? WHERE id=?')
        .run(clean.code || null, now, exam.id);
    } else {
      await db.prepare(`INSERT INTO imaging_exams (id,name,modality,body_part,code,active,sort_order,created_at,updated_at)
        VALUES (?,?,?,?,?,1,0,?,?)`)
        .run('PROC-' + uuid(), key, modality, null, clean.code || null, now, now);
    }
    }
  }
  if (price > 0) await resolvePriceNeeded(key).catch(() => {});
  res.json({ ok: true, category, key, department,
    needsSorting: category === 'imaging' && !department, price,
    needsPricing: !(price > 0) });
});

router.delete('/prices/:category/:key', requireAuth, async (req, res) => {
  // Delete stays admin/receptionist only — scientists cannot delete.
  if (!canEditPriceForUser(req.user)) return priceDenied(req, res);
  const { category, key } = req.params;
  if (!pricePolicy.CATEGORIES.includes(category) || !key) {
    return res.status(400).json({ error: 'invalid_price_key', message: 'That price category or item is not valid.' });
  }
  const beforeRow = await db.prepare('SELECT data_json FROM prices WHERE category=? AND key=?').get(category, key);
  const before = beforeRow ? JSON.parse(beforeRow.data_json) : null;
  // (editor check above)
  const department = pricePolicy.priceDepartment(category, key, before || {});
  {
    let stepped = false;
    await requireStepUp(req, res, () => { stepped = true; });
    if (!stepped) return;
    if (!await securityFeatures.requireSensitiveApproval(req, res, {
      kind: 'price_change',
      title: 'Price deleted: ' + key,
      detail: category + ':' + key
    })) return;
  }
  await db.prepare('DELETE FROM prices WHERE category = ? AND key = ?').run(category, key);
  // v8.9.52 tombstone: seeding / stale sync / stale panel saves must
  // not resurrect this price; the item is needs-pricing again.
  const clearCat = require('../utils/clear-catalogue');
  await clearCat.recordPriceTombstones(
    [{ category, key, price: before && before.price }], req.user).catch(() => {});
  if (category === 'labTests') await clearCat.stripPanelPrices(key).catch(() => {});
  try {
    if (category === 'labTests') {
      const panel = await db.prepare(
        'SELECT id, name FROM panels WHERE LOWER(name) = LOWER(?)').get(key);
      if (panel) await notifyPriceNeeded(req, { kind: 'lab_panel',
        name: panel.name, category, entityId: panel.id });
    } else if (category === 'imaging') {
      const exam = await db.prepare(
        'SELECT id, name, modality FROM imaging_exams WHERE LOWER(name) = LOWER(?) AND active = 1').get(key);
      if (exam) await notifyPriceNeeded(req, { kind: 'imaging_exam',
        name: exam.name, category, entityId: exam.id, detail: exam.modality });
    }
  } catch (e) { /* notification best-effort */ }
  await securityFeatures.alertAdmins(req, {
    kind: 'price_change', includeActor: true,
    title: 'Price deleted: ' + key,
    body: (req.user.name || 'A user') + ' deleted the price for ' + key + '.',
    dedupeKey: 'security:price-deleted:' + category + ':' + key + ':' +
      new Date().toISOString().slice(0, 13)
  });
  await writeAudit(req, 'price.deleted', {
    entity: 'price', entityId: `${category}:${key}`, department,
    before, after: null, note: `Deleted ${key} (${department || 'Needs sorting'})`
  });
  res.json({ ok: true });
});

// Insert-missing-only import of locally configured prices. Only
// admin/receptionist inserts; everyone else's entries are SKIPPED
// (never written, never an error), so Price Management can load for
// every role without a Forbidden wall.
router.post('/prices/sync', requireAuth, async (req, res) => {
  const prices = req.body || {};
  for (const category of pricePolicy.CATEGORIES) {
    for (const [key, value] of Object.entries(prices[category] || {})) {
      const price = Number(value && value.price);
      if (!key || key.length > 200 || !Number.isFinite(price) || price < 0 || price > 10000000) {
        return res.status(400).json({ error: 'invalid_price', category, key, message: 'One of the prices being synced is not valid.' });
      }
    }
  }
  // v8.9.29 (H4): sync inserts are price creation — the same
  // step-up + sensitive-approval path as PUT /prices, not a bypass.
  // The gate only fires when an editor actually has missing prices
  // to insert, so ordinary page loads stay quiet.
  // v8.9.52: tombstoned (deleted/cleared) prices are never re-imported
  // by a stale browser sync; explicit PUT /prices is the way back.
  const priceTombstones = await require('../utils/clear-catalogue')
    .loadPriceTombstones().catch(() => ({}));
  const tombstoned = (category, key) => Boolean(priceTombstones[
    require('../utils/clear-catalogue').priceTombstoneId(category, key)]);
  if (canEditPriceForUser(req.user) || pricePolicy.isLabPriceEditor(req.user)) {
    const missing = [];
    for (const category of pricePolicy.CATEGORIES) {
      if (!pricePolicy.canEditPriceCategory(req.user, category)) continue;
      for (const key of Object.keys(prices[category] || {})) {
        if (tombstoned(category, key)) continue;
        const exists = await db.prepare(
          'SELECT category FROM prices WHERE category = ? AND key = ?'
        ).get(category, key);
        if (!exists) missing.push(category + ':' + key);
      }
    }
    if (missing.length) {
      let stepped = false;
      await requireStepUp(req, res, () => { stepped = true; });
      if (!stepped) return;
      if (!pricePolicy.isLabPriceEditor(req.user) &&
          !await securityFeatures.requireSensitiveApproval(req, res, {
        kind: 'price_change',
        title: 'Price sync: create ' + missing.length + ' price(s)',
        detail: missing.slice(0, 20).join(', ')
      })) return;
    }
  }
  let insertedCount = 0, skippedCount = 0;
  const inserted = [];
  for (const category of pricePolicy.CATEGORIES) {
    for (const [key, value] of Object.entries(prices[category] || {})) {
      if (!pricePolicy.canEditPriceCategory(req.user, category) ||
          tombstoned(category, key)) { skippedCount++; continue; }
      const stamped = Object.assign({}, value, {
        department: pricePolicy.priceDepartment(category, key, value),
        needsSorting: category === 'imaging' &&
          !pricePolicy.priceDepartment(category, key, value)
      });
      const result = await db.prepare(`
        INSERT INTO prices (category, key, data_json) VALUES (?,?,?)
        ON CONFLICT(category,key) DO NOTHING
      `).run(category, key, JSON.stringify(stamped));
      if (result.changes) {
        insertedCount++;
        inserted.push({ category, key, department: pricePolicy.priceDepartment(category, key, value), price: Number(value.price) });
      }
    }
  }
  for (const item of inserted) {
    await writeAudit(req, 'price.changed', {
      entity: 'price', entityId: `${item.category}:${item.key}`, department: item.department,
      before: null, after: { price: item.price },
      note: `Created ${item.key} (${item.department || 'Needs sorting'}) at GHS ${item.price.toFixed(2)} via price sync`
    });
  }
  res.json({ ok: true, inserted: insertedCount, skipped: skippedCount });
});

/* ---------- TEST PANELS ---------- */
router.get('/panels', requireAuth, async (req, res) => {
  const rows = await db.prepare('SELECT * FROM panels').all();
  res.json(rows.map(r => JSON.parse(r.data_json))
    .filter(panel => req.query.includeArchived === '1' || panel.status !== 'archived'));
});

router.put('/panels/:id', requireAuth, requireRole('admin', 'scientist'), async (req, res) => {
  const { id } = req.params;
  const p = req.body || {};
  const tat = require('../utils/tat-target').parsePanelTat(p);
  if (tat.error) return res.status(400).json({ error: 'invalid_tat', message: tat.error });
  p.tatHours = tat.hours; p.tatValue = tat.value; p.tatUnit = tat.unit;
  const existingRow = await db.prepare('SELECT name, data_json FROM panels WHERE id = ?').get(id);
  let existingPanel = null;
  try { existingPanel = existingRow ? JSON.parse(existingRow.data_json) : null; } catch (e) {}
  // Panel price written by admin/receptionist or (v8.9.44) Lab
  // Scientist/Lab Manager; anyone else's price is dropped.
  const priceIgnored = applyPanelPricePolicy(req.user, p, existingPanel);
  await stripTombstonedPanelPrice(p);
  await db.prepare(`
    INSERT INTO panels (id, name, code, data_json) VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, code=excluded.code, data_json=excluded.data_json
  `).run(id, p.name || '', p.code || '', JSON.stringify(p));
  await writeAudit(req, 'panel.saved', { entity: 'panel', entityId: id, note: p.name || '' });
  await require('../utils/tat-target').syncPanelTat(req, p.name, tat, existingRow && existingRow.name);
  await upsertPanelPrice(req, p);
  await require('../utils/clear-catalogue').clearPanelTombstone(id, p.name).catch(() => {});
  const configured = p.name ? await getConfiguredPrice('labTests', p.name) : null;
  const needsPricing = !(configured > 0);
  if (needsPricing && p.name) {
    await notifyPriceNeeded(req, {
      kind: 'lab_panel', name: p.name, category: 'labTests', entityId: id
    });
  }
  res.json({ ok: true, tatHours: tat.hours, needsPricing, priceIgnored });
});

/* ---------- RECEIPTS ---------- */
router.get('/receipts', requireAuth, requireRole('admin', 'billing', 'receptionist'), async (req, res) => {
  // v8.9.12: optional visitId/patientId filter (partial + payoff
  // receipts for one visit, beyond the 500-row recent list).
  const where = [];
  const args = [];
  if (req.query.visitId) { where.push('visit_id = ?'); args.push(String(req.query.visitId)); }
  if (req.query.patientId) { where.push('patient_id = ?'); args.push(String(req.query.patientId)); }
  const rows = await db.prepare(
    'SELECT * FROM receipts' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY printed_at DESC, receipt_number DESC LIMIT 500').all(...args);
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

router.post('/receipts', requireAuth, requireRole('admin', 'billing', 'receptionist'),
  require('../utils/custom-roles').customWriteGate('billing.payments'), async (req, res) => {
  const p = req.body || {};
  const amountPaid = Number(p.amountPaid);
  const balanceRemaining = Number(p.balanceRemaining || 0);
  if (!p.patientId || !p.visitId ||
      !Number.isFinite(amountPaid) || amountPaid < 0 || amountPaid > 10000000 ||
      !Number.isFinite(balanceRemaining) || balanceRemaining < 0) {
    return res.status(400).json({ error: 'invalid_receipt' });
  }
  p.amountPaid = amountPaid; p.balanceRemaining = balanceRemaining;
  p.patientName = String(p.patientName || '').slice(0, 200);
  p.paymentMethod = String(p.paymentMethod || '').slice(0, 60);
  p.printedBy = req.user.name; // server-attributed, never client-claimed
  p.printedAt = new Date().toISOString(); // server-stamped, no backdating
  // v8.9.6 server allocation: no receiptNumber means the server issues
  // the next permanent number (the browser's localStorage sequence is
  // no longer the source of truth). A supplied number already issued
  // for a different visit, or tombstoned, is refused 409; the same
  // number for the same visit is a reprint of the immutable original.
  // The number is only reserved/allocated after the ledger check, so a
  // refused receipt does not burn it.
  let allocated = false;
  p.receiptNumber = String(p.receiptNumber || '').trim();
  if (p.receiptNumber) {
    const existing = await db.prepare(
      'SELECT receipt_number, patient_id, visit_id FROM receipts WHERE receipt_number = ?').get(p.receiptNumber);
    if (existing) {
      if (String(existing.visit_id) !== String(p.visitId) ||
          String(existing.patient_id) !== String(p.patientId)) {
        return res.status(409).json({ error: 'reserved_id_conflict',
          message: 'That receipt number has already been issued for a different visit and can never be reused.',
          entityType: 'receipt', entityId: p.receiptNumber });
      }
      // Reprint: the stored receipt is immutable.
      await reservedIds.reserveId('receipt', p.receiptNumber, {
        ownerRef: p.visitId, source: 'receipt-print' });
      await writeAudit(req, 'receipt.reprinted', {
        entity: 'receipt', entityId: p.receiptNumber, patientId: p.patientId, visitId: p.visitId });
      return res.json({ ok: true, reprint: true, receiptNumber: p.receiptNumber });
    }
    // Claimable once only if pre-allocated via /api/ids/allocate. A
    // receipt that already existed and was deleted/refunded is a
    // tombstone: 409 even for the same visit.
    const reservation = await reservedIds.getReservation('receipt', p.receiptNumber);
    const claimable = reservation &&
      String(reservation.source || '').startsWith('ids-allocate') &&
      (!reservation.owner_ref || reservation.owner_ref === p.visitId);
    if (reservation && !claimable) {
      return res.status(409).json({ error: 'reserved_id_conflict',
        message: 'That receipt number has already been issued and can never be reused.',
        entityType: 'receipt', entityId: p.receiptNumber });
    }
  }
  // v8.9.29 (C3): a new receipt must belong to a REAL patient/visit,
  // and the CUMULATIVE receipts for the visit can never exceed the
  // NET money collected (successful minus refunds/reversals). Before,
  // each duplicate receipt could claim the full collected total, and
  // patient name / balance / items were client-forged.
  const visitRow = await db.prepare(
    'SELECT e.data_json, p.full_name FROM encounters e ' +
    'JOIN patients p ON p.id = e.patient_id ' +
    'WHERE e.visit_id = ? AND e.patient_id = ? AND e.deleted_at IS NULL'
  ).get(p.visitId, p.patientId);
  if (!visitRow) {
    return res.status(404).json({ error: 'visit_not_found',
      message: 'That patient/visit was not found, so no receipt can be issued for it.' });
  }
  const ledger = await db.prepare(
    "SELECT COALESCE(SUM(amount - COALESCE(refunded_amount,0)),0) AS total " +
    "FROM billing_payments WHERE patient_id = ? AND visit_id = ? " +
    "AND (status = 'successful' OR (status = 'voided' AND received_at IS NOT NULL))"
  ).get(p.patientId, p.visitId);
  const netCollected = Math.round((Number(ledger.total) || 0) * 100) / 100;
  const alreadyReceipted = await db.prepare(
    'SELECT COALESCE(SUM(amount_paid),0) AS total FROM receipts WHERE visit_id = ? AND patient_id = ?'
  ).get(p.visitId, p.patientId);
  const receiptedTotal = Math.round((Number(alreadyReceipted.total) || 0) * 100) / 100;
  if (amountPaid <= 0 || receiptedTotal + amountPaid > netCollected + 0.001) {
    return res.status(409).json({
      error: 'receipt_exceeds_recorded_payments',
      message: 'Receipt amount exceeds the payments recorded for this visit ' +
        '(net collected GHS ' + netCollected.toFixed(2) +
        ', already receipted GHS ' + receiptedTotal.toFixed(2) + '). ' +
        'Reprint the existing receipt instead of issuing a duplicate.'
    });
  }
  // Server truth overwrites client claims.
  let encData = {};
  try { encData = JSON.parse(visitRow.data_json || '{}'); } catch (e) {}
  const billedLines = (Array.isArray(encData.billing) ? encData.billing : [])
    .filter(l => l && !l.voided);
  const totalCharged = Math.round(billedLines
    .reduce((s, l) => s + (Number(l.amount) || 0), 0) * 100) / 100;
  p.patientName = visitRow.full_name || p.patientName;
  p.totalCharged = totalCharged;
  p.previousPaid = receiptedTotal;
  p.balanceRemaining = Math.max(0,
    Math.round((totalCharged - netCollected) * 100) / 100);
  p.items = billedLines.map(l => ({
    item: l.item || 'Item', amount: Number(l.amount) || 0,
    department: l.department || ''
  }));
  const recordedMethods = await db.prepare(
    "SELECT DISTINCT method FROM billing_payments WHERE patient_id = ? AND visit_id = ? " +
    "AND (status = 'successful' OR (status = 'voided' AND received_at IS NOT NULL))"
  ).all(p.patientId, p.visitId);
  const methodNames = recordedMethods.map(r => r.method).filter(Boolean);
  if (methodNames.length && !methodNames.includes(p.paymentMethod)) {
    p.paymentMethod = methodNames[methodNames.length - 1];
  }
  if (!p.receiptNumber) {
    p.receiptNumber = (await reservedIds.allocateId('receipt', {
      ownerRef: p.visitId, source: 'receipt-print'
    })).id;
    allocated = true;
  } else {
    await reservedIds.reserveId('receipt', p.receiptNumber, {
      ownerRef: p.visitId, source: 'receipt-print' });
    await reservedIds.markReservation('receipt', p.receiptNumber,
      'receipt-print', p.visitId);
  }
  await db.prepare(`
    INSERT INTO receipts (receipt_number, patient_id, patient_name, visit_id, amount_paid,
                          balance_remaining, payment_method, printed_at, printed_by, printed_by_id, data_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    p.receiptNumber, p.patientId, p.patientName, p.visitId, p.amountPaid,
    p.balanceRemaining, p.paymentMethod, p.printedAt,
    p.printedBy, req.user.id, JSON.stringify(p)
  );
  await writeAudit(req, 'receipt.printed', {
    entity: 'receipt', entityId: p.receiptNumber, patientId: p.patientId, visitId: p.visitId,
    after: { amountPaid, balanceRemaining, method: p.paymentMethod || null } });
  res.json({ ok: true, receiptNumber: p.receiptNumber, allocated });
});

/* ---------- NOTIFICATIONS ---------- */
/* v8.9.49 notification centre (Jacob: 91 unread, must be clearable).
   Broadcast rows (staff_id AND staff_name NULL) are shared, so per-user
   read/dismiss state lives in notification_user_state — clearing mine
   never touches another user's copy or the underlying task.
   v8.9.52: personal rows are keyed by staff_id, never by name, so a
   rename to someone else's name cannot steal their inbox and two
   staff sharing a name stay isolated. Legacy rows whose name matched
   more than one staff account keep staff_id NULL with a name set and
   are visible to nobody (not a broadcast). */
async function visibleNotifications(user, limit) {
  const rows = await db.prepare(`
    SELECT n.*, s.read_at AS user_read_at, s.dismissed_at AS user_dismissed_at
    FROM notifications n
    LEFT JOIN notification_user_state s
      ON s.notification_id = n.id AND s.user_id = ?
    WHERE ((n.staff_id IS NULL AND n.staff_name IS NULL) OR n.staff_id = ?)
      AND s.dismissed_at IS NULL
    ORDER BY n.at DESC, n.id DESC LIMIT ?
  `).all(user.id, user.id, limit);
  return rows.map(r => ({
    id: r.id, kind: r.kind, type: r.type, title: r.title, body: r.body,
    link: r.link, icon: r.icon,
    read: !!(r.read || r.user_read_at), at: r.at,
    actionRequired: /critical|warning|danger/.test(String(r.type || '')) ||
      /amendment|deletion|refund|price_needed|stock|critical|approval/.test(String(r.kind || ''))
  }));
}
async function notificationCounts(user) {
  const all = await visibleNotifications(user, 100000);
  return { total: all.length, unread: all.filter(n => !n.read).length,
    actionRequired: all.filter(n => n.actionRequired && !n.read).length };
}
router.get('/notifications', requireAuth, async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  res.json(await visibleNotifications(req.user, limit));
});
router.get('/notifications/count', requireAuth, async (req, res) => {
  res.json(await notificationCounts(req.user));
});
async function setNotificationState(userId, ids, field) {
  if (!ids.length) return;
  const now = new Date().toISOString();
  const values = ids.map(() => '(?,?,?)').join(',');
  const params = [];
  ids.forEach(id => params.push(userId, id, now));
  await db.prepare(`INSERT INTO notification_user_state (user_id, notification_id, ${field})
    VALUES ${values} ON CONFLICT(user_id, notification_id)
    DO UPDATE SET ${field} = excluded.${field}`).run(...params);
}
router.post('/notifications/mark-all-read', requireAuth, async (req, res) => {
  const all = await visibleNotifications(req.user, 100000);
  const unread = all.filter(n => !n.read);
  await db.prepare('UPDATE notifications SET read=1 WHERE staff_id = ?').run(req.user.id);
  await setNotificationState(req.user.id, unread.map(n => n.id), 'read_at');
  await writeAudit(req, 'notifications.mark_all_read', { entity: 'notifications',
    note: unread.length + ' notifications marked read' });
  res.json({ ok: true, marked: unread.length, ...(await notificationCounts(req.user)) });
});
router.post('/notifications/clear', requireAuth, async (req, res) => {
  const scope = (req.body || {}).scope === 'read' ? 'read' : 'all';
  const all = await visibleNotifications(req.user, 100000);
  const targets = scope === 'read' ? all.filter(n => n.read) : all;
  // Own rows are deleted; broadcast rows are only dismissed for me.
  await db.prepare('DELETE FROM notifications WHERE staff_id = ?' +
    (scope === 'read' ? ' AND (read=1 OR id IN (SELECT notification_id FROM notification_user_state WHERE user_id=? AND read_at IS NOT NULL))' : ''))
    .run(...(scope === 'read' ? [req.user.id, req.user.id] : [req.user.id]));
  await setNotificationState(req.user.id, targets.map(n => n.id), 'dismissed_at');
  await writeAudit(req, 'notifications.cleared', { entity: 'notifications',
    note: targets.length + ' notifications cleared (' + scope + '); underlying tasks untouched' });
  res.json({ ok: true, cleared: targets.length, scope, ...(await notificationCounts(req.user)) });
});
router.delete('/notifications/:id', requireAuth, async (req, res) => {
  await db.prepare('DELETE FROM notifications WHERE id = ? AND staff_id = ?')
    .run(req.params.id, req.user.id);
  await setNotificationState(req.user.id, [req.params.id], 'dismissed_at');
  res.json({ ok: true, ...(await notificationCounts(req.user)) });
});
router.post('/notifications/:id/unread', requireAuth, async (req, res) => {
  await db.prepare('UPDATE notifications SET read=0 WHERE id = ? AND staff_id = ?')
    .run(req.params.id, req.user.id);
  await db.prepare('UPDATE notification_user_state SET read_at=NULL WHERE user_id=? AND notification_id=?')
    .run(req.user.id, req.params.id);
  res.json({ ok: true, ...(await notificationCounts(req.user)) });
});

router.post('/notifications', requireAuth, async (req, res) => {
  const p = req.body || {};
  // v8.9.52: the recipient is a staff ID, never a name. staffId is the
  // preferred target; a legacy staffName is resolved only when it
  // matches exactly one staff account. No target = admin broadcast
  // (staff_id and staff_name both NULL); non-admins may only notify
  // themselves.
  const isAdmin = req.user.role === 'admin';
  const wantedId = p.staffId != null ? String(p.staffId).trim()
    : (p.staff_id != null ? String(p.staff_id).trim() : '');
  const wantedName = p.staffName != null ? String(p.staffName).trim() : '';
  let target = null; // { id, name } or null for broadcast
  if (!isAdmin) {
    if ((wantedId && wantedId !== String(req.user.id)) ||
        (wantedName && wantedName !== req.user.name)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    target = { id: req.user.id, name: req.user.name };
  } else if (wantedId) {
    target = await db.prepare(
      "SELECT id, name FROM staff WHERE id = ? AND deleted_at IS NULL").get(wantedId);
    if (!target) return res.status(404).json({ error: 'staff_not_found' });
  } else if (wantedName) {
    const matches = await db.prepare(
      'SELECT id, name FROM staff WHERE LOWER(name) = LOWER(?) AND deleted_at IS NULL')
      .all(wantedName);
    if (!matches.length) return res.status(404).json({ error: 'staff_not_found' });
    if (matches.length > 1) {
      return res.status(400).json({ error: 'ambiguous_staff_name',
        message: 'More than one staff member has that name — send staffId instead.' });
    }
    target = matches[0];
  }
  const title = String(p.title || 'Notification').slice(0, 200);
  const body = String(p.body || '').slice(0, 2000);
  // v8.9.3: central deep-link validation (query + fragment allowed,
  // schemes / protocol-relative / traversal stripped).
  const link = validateDeepLink(p.link);
  const id = 'NOTIF-' + uuid().slice(0, 12);
  await db.prepare(`
    INSERT INTO notifications (id, staff_id, staff_name, kind, type, title, body, link, icon, read, at, meta_json)
    VALUES (?,?,?,?,?,?,?,?,?,0,?,?)
  `).run(id, target ? target.id : null, target ? target.name : null,
         String(p.kind || 'generic').slice(0, 60),
         String(p.type || 'info').slice(0, 60),
         title, body, link,
         String(p.icon || '🔔').slice(0, 16), new Date().toISOString(),
         JSON.stringify({ staffId: target ? target.id : null,
           broadcast: !target, sentById: req.user.id }));
  res.json({ ok: true, id, staffId: target ? target.id : null, broadcast: !target });
});

router.post('/notifications/:id/read', requireAuth, async (req, res) => {
  await db.prepare('UPDATE notifications SET read=1 WHERE id = ? AND staff_id = ?')
    .run(req.params.id, req.user.id);
  await setNotificationState(req.user.id, [req.params.id], 'read_at');
  res.json({ ok: true });
});

module.exports = router;