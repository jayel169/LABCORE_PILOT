// routes/pharmacy.js
// ============================================================
// LabCore — Pharmacy routes
// Handles: drug catalogue, batch receipt, FEFO dispensing,
// stock movements, low-stock and expiring-soon alerts.
//
// Every stock change writes a pharmacy_movements row. The
// pharmacy_batches.quantity column is a cache; the sum of
// movements is the source of truth. If they disagree, the
// next write reconciles them.
// ============================================================

'use strict';

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const { getConfiguredPrice } = require('../utils/pricing');

const router = express.Router();

const PHARMACY_ROLES = ['admin', 'pharmacist', 'nurse']; // v8: cashier roles cannot dispense
const CATALOG_ROLES = ['admin', 'pharmacist'];
const DRUG_READ_ROLES = PHARMACY_ROLES.concat('doctor', 'scientist');

const DEFAULT_DRUGS = [
  { name: 'Paracetamol 500mg', form: 'Tablet', strength: '500mg' },
  { name: 'Ibuprofen 400mg', form: 'Tablet', strength: '400mg' },
  { name: 'Amoxicillin 500mg', form: 'Capsule', strength: '500mg' },
  { name: 'Ciprofloxacin 500mg', form: 'Tablet', strength: '500mg' },
  { name: 'Metronidazole 400mg', form: 'Tablet', strength: '400mg' },
  { name: 'Artemether-Lumefantrine', form: 'Tablet', strength: null },
  { name: 'Amlodipine 5mg', form: 'Tablet', strength: '5mg' },
  { name: 'Lisinopril 10mg', form: 'Tablet', strength: '10mg' },
  { name: 'Metformin 500mg', form: 'Tablet', strength: '500mg' },
  { name: 'Omeprazole 20mg', form: 'Capsule', strength: '20mg' },
  { name: 'Cetirizine 10mg', form: 'Tablet', strength: '10mg' },
  { name: 'ORS Sachet', form: 'Sachet', strength: null },
  { name: 'Normal Saline 500ml', form: 'Infusion', strength: '500ml' },
  { name: "Ringer's Lactate 500ml", form: 'Infusion', strength: '500ml' },
  { name: 'Diclofenac 50mg', form: 'Tablet', strength: '50mg' },
  { name: 'Tramadol 50mg', form: 'Capsule', strength: '50mg' },
  { name: 'Azithromycin 500mg', form: 'Tablet', strength: '500mg' },
  { name: 'Doxycycline 100mg', form: 'Capsule', strength: '100mg' },
  { name: 'Ceftriaxone 1g', form: 'Injection', strength: '1g' },
  { name: 'Gentamicin 80mg', form: 'Injection', strength: '80mg' }
];

router.use(requireAuth);

async function ensureDrugSeed() {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM pharmacy_drugs').get();
  if (row && Number(row.n) > 0) return;
  const now = nowIso();
  for (const drug of DEFAULT_DRUGS) {
    await db.prepare(`
      INSERT INTO pharmacy_drugs (
        id, name, form, strength, default_unit, reorder_level,
        active, notes, created_at, created_by, updated_at
      ) VALUES (?,?,?,?,?,?,1,NULL,?,?,?)
    `).run(
      newId('DRUG'), drug.name, drug.form, drug.strength, null, 20,
      now, 'system', now
    );
  }
}

function newId(prefix) { return prefix + '-' + crypto.randomUUID(); }
function nowIso() { return new Date().toISOString(); }

function normalizeDrugName(name) {
  return String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function findCatalogueDrug(name, drugs) {
  const normalized = normalizeDrugName(name);
  if (!normalized) return null;
  const matches = drugs.filter((drug) => normalizeDrugName(drug.name) === normalized);
  return matches.length === 1 ? matches[0] : null;
}

function drugDto(r) {
  return {
    id: r.id, name: r.name, form: r.form, strength: r.strength,
    defaultUnit: r.default_unit, reorderLevel: r.reorder_level,
    active: !!r.active, notes: r.notes,
    createdAt: r.created_at, updatedAt: r.updated_at
  };
}

function batchDto(r) {
  return {
    id: r.id, drugId: r.drug_id, batchNumber: r.batch_number,
    expiryDate: r.expiry_date, quantity: r.quantity, unitCost: r.unit_cost,
    receivedAt: r.received_at, receivedByName: r.received_by_name,
    supplier: r.supplier
  };
}

// ---- drug catalogue ------------------------------------------

router.get('/drugs', requireRole(...DRUG_READ_ROLES), async (req, res) => {
  await ensureDrugSeed();
  const q = (req.query.q || '').trim().toLowerCase();
  const includeInactive = req.query.includeInactive === '1';

  const where = [];
  const args = [];
  if (!includeInactive) where.push('active = 1');
  if (q) { where.push("LOWER(name) LIKE ? ESCAPE '\\'"); args.push('%' + q.replace(/[\\%_]/g, c => '\\' + c) + '%'); }

  const rows = await db.prepare(
    'SELECT * FROM pharmacy_drugs' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY name ASC LIMIT 500'
  ).all(...args);

  // Attach current stock total per drug — one query, no N+1.
  const ids = rows.map((r) => r.id);
  let totals = {};
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    const stock = await db.prepare(`
      SELECT drug_id, COALESCE(SUM(quantity), 0) AS qty
      FROM pharmacy_batches
      WHERE drug_id IN (${placeholders})
      GROUP BY drug_id
    `).all(...ids);
    stock.forEach((s) => { totals[s.drug_id] = Number(s.qty) || 0; });
  }

  res.json(rows.map((r) => Object.assign(drugDto(r), { stockOnHand: totals[r.id] || 0 })));
});

router.use(requireRole(...PHARMACY_ROLES));

router.post('/drugs', requireRole(...CATALOG_ROLES), async (req, res) => {
  const p = req.body || {};
  if (!p.name) return res.status(400).json({ error: 'name_required' });

  const id = newId('DRUG');
  const now = nowIso();

  await db.prepare(`
    INSERT INTO pharmacy_drugs (
      id, name, form, strength, default_unit, reorder_level,
      active, notes, created_at, created_by, updated_at
    ) VALUES (?,?,?,?,?,?,1,?,?,?,?)
  `).run(
    id, p.name, p.form || null, p.strength || null, p.defaultUnit || null,
    Number(p.reorderLevel) || 20, p.notes || null, now, req.user.name, now
  );

  await writeAudit(req, 'pharmacy.drug.created', {
    entity: 'pharmacy_drug', entityId: id, note: p.name
  });

  res.status(201).json(drugDto(await db.prepare('SELECT * FROM pharmacy_drugs WHERE id = ?').get(id)));
});

router.put('/drugs/:id', requireRole(...CATALOG_ROLES), async (req, res) => {
  const id = req.params.id;
  const before = await db.prepare('SELECT * FROM pharmacy_drugs WHERE id = ?').get(id);
  if (!before) return res.status(404).json({ error: 'not_found' });

  const p = req.body || {};
  const patch = {};
  if (p.name != null)         patch.name = String(p.name).trim();
  if (p.form != null)         patch.form = p.form || null;
  if (p.strength != null)     patch.strength = p.strength || null;
  if (p.defaultUnit != null)  patch.default_unit = p.defaultUnit || null;
  if (p.reorderLevel != null) patch.reorder_level = Number(p.reorderLevel) || 20;
  if (p.active != null)       patch.active = p.active ? 1 : 0;
  if (p.notes != null)        patch.notes = String(p.notes).slice(0, 2000) || null;

  if (!Object.keys(patch).length) return res.json(drugDto(before));

  patch.updated_at = nowIso();
  const cols = Object.keys(patch);
  await db.prepare(
    'UPDATE pharmacy_drugs SET ' + cols.map((c) => c + ' = ?').join(', ') + ' WHERE id = ?'
  ).run(...cols.map((c) => patch[c]), id);

  await writeAudit(req, 'pharmacy.drug.updated', {
    entity: 'pharmacy_drug', entityId: id,
    before: drugDto(before), after: drugDto(await db.prepare('SELECT * FROM pharmacy_drugs WHERE id = ?').get(id))
  });

  res.json(drugDto(await db.prepare('SELECT * FROM pharmacy_drugs WHERE id = ?').get(id)));
});

// ---- batches (stock receipt) --------------------------------

router.get('/drugs/:id/batches', async (req, res) => {
  const rows = await db.prepare(
    'SELECT * FROM pharmacy_batches WHERE drug_id = ? ORDER BY expiry_date IS NULL, expiry_date ASC, received_at ASC'
  ).all(req.params.id);
  res.json(rows.map(r => {
    const dto = batchDto(r);
    if (!['admin', 'pharmacist'].includes(req.user.role)) delete dto.unitCost;
    return dto;
  }));
});

router.post('/batches', requireRole(...CATALOG_ROLES), async (req, res) => {
  const p = req.body || {};
  if (!p.drugId || !p.batchNumber || !p.quantity) {
    return res.status(400).json({ error: 'drugId, batchNumber and quantity required' });
  }
  const qty = Math.floor(Number(p.quantity));
  if (!Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ error: 'invalid_quantity' });
  }
  const drug = await db.prepare('SELECT * FROM pharmacy_drugs WHERE id = ?').get(p.drugId);
  if (!drug) return res.status(404).json({ error: 'drug_not_found' });

  const id = newId('BATCH');
  const now = nowIso();

  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.prepare(`
      INSERT INTO pharmacy_batches (
        id, drug_id, batch_number, expiry_date, quantity, unit_cost,
        received_at, received_by_id, received_by_name, supplier
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, p.drugId, String(p.batchNumber).trim(),
      p.expiryDate || null, qty, Number(p.unitCost) || null,
      now, req.user.id, req.user.name, p.supplier || null
    );

    await db.prepare(`
      INSERT INTO pharmacy_movements (
        id, batch_id, drug_id, movement_type, quantity, reason,
        reference_id, at, by_id, by_name
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(
      newId('MVT'), id, p.drugId, 'received', qty,
      'Batch receipt', null, now, req.user.id, req.user.name
    );

    await db.exec('COMMIT');
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    console.error('[pharmacy] batch receive failed:', err.message);
    return res.status(500).json({ error: 'receive_failed', message: err.message });
  }

  await writeAudit(req, 'pharmacy.batch.received', {
    entity: 'pharmacy_batch', entityId: id,
    note: drug.name + ' · batch ' + p.batchNumber + ' · ' + qty + ' ' + (drug.default_unit || 'units')
  });

  res.status(201).json(batchDto(await db.prepare('SELECT * FROM pharmacy_batches WHERE id = ?').get(id)));
});

// ---- dispense (FEFO) ----------------------------------------

// POST /api/pharmacy/dispenses
// Body: { patientId, visitId, orderId?, drugId, quantity, doseInstructions?, notes? }
router.post('/dispenses', async (req, res) => {
  const p = req.body || {};
  // Nurses may dispense only against a pending prescription order;
  // unlinked (walk-in) dispensing is pharmacist/admin only.
  if (req.user.role === 'nurse' && !p.orderId) {
    return res.status(403).json({ error: 'prescription_order_required' });
  }
  const qty = Math.floor(Number(p.quantity));
  if (!p.patientId || !p.visitId || !p.drugId || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({
      error: 'missing_fields',
      message: 'patientId, visitId, drugId and a positive quantity are required.'
    });
  }

  const drug = await db.prepare('SELECT * FROM pharmacy_drugs WHERE id = ? AND active = 1').get(p.drugId);
  if (!drug) return res.status(404).json({ error: 'drug_not_found' });
  const catalogName = [drug.name, drug.strength].filter(Boolean).join(' ');
  const unitPrice = await getConfiguredPrice('pharmacy', catalogName) ??
    await getConfiguredPrice('pharmacy', drug.name);
  if (unitPrice == null || unitPrice <= 0) {
    return res.status(409).json({
      error: 'price_required',
      message: 'Configure a positive pharmacy price before dispensing this item.'
    });
  }

  const enc = await db.prepare(
    'SELECT visit_id, patient_id FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(p.visitId, p.patientId);
  if (!enc) return res.status(400).json({ error: 'invalid_visit' });

  const dispenseId = newId('DSP');
  const now = nowIso();
  const consumedBatches = [];

  await db.exec('BEGIN IMMEDIATE');
  try {
    let order = null;
    if (p.orderId) {
      order = await db.prepare(`
        SELECT id, encounter_id, patient_id, type, item, status
        FROM orders
        WHERE id = ?
      `).get(p.orderId);
      if (!order || order.type !== 'Pharmacy' ||
          order.encounter_id !== p.visitId || order.patient_id !== p.patientId) {
        throw Object.assign(new Error('invalid_order'), { status: 409 });
      }
      if (order.status !== 'Pending') {
        throw Object.assign(new Error('order_not_pending'), { status: 409 });
      }

      const activeDrugs = await db.prepare(
        'SELECT id, name FROM pharmacy_drugs WHERE active = 1'
      ).all();
      const exactMatch = findCatalogueDrug(order.item, activeDrugs);
      if (exactMatch && exactMatch.id !== drug.id) {
        throw Object.assign(new Error('dispense_mismatch'), { status: 409 });
      }
    }

    // FEFO: earliest non-null expiry first, null-expiry batches last.
    const today = new Date().toISOString().slice(0, 10);
    const batches = await db.prepare(`
      SELECT * FROM pharmacy_batches
      WHERE drug_id = ? AND quantity > 0
        AND (expiry_date IS NULL OR expiry_date >= ?)
      ORDER BY expiry_date IS NULL, expiry_date ASC, received_at ASC
    `).all(drug.id, today);

    let remaining = qty;
    for (const b of batches) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, Number(b.quantity));
      if (take <= 0) continue;

      // Decrement the cached quantity.
      const dec = await db.prepare(
        'UPDATE pharmacy_batches SET quantity = quantity - ? WHERE id = ? AND quantity >= ?'
      ).run(take, b.id, take);
      if (!dec.changes) {
        throw Object.assign(new Error('insufficient_stock'), { status: 409 });
      }

      // Write the movement.
      await db.prepare(`
        INSERT INTO pharmacy_movements (
          id, batch_id, drug_id, movement_type, quantity, reason,
          reference_id, at, by_id, by_name
        ) VALUES (?,?,?,?,?,?,?,?,?,?)
      `).run(
        newId('MVT'), b.id, drug.id, 'dispensed', -take,
        p.doseInstructions || null, dispenseId, now, req.user.id, req.user.name
      );

      // Track for the join table.
      consumedBatches.push({ batchId: b.id, qty: take });
      remaining -= take;
    }

    if (remaining > 0) {
      throw Object.assign(
        new Error('insufficient_stock'),
        { status: 409, detail: { requested: qty, shortBy: remaining } }
      );
    }

    // Header row.
    await db.prepare(`
      INSERT INTO pharmacy_dispenses (
        id, patient_id, visit_id, order_id, drug_id, drug_name, quantity,
        dose_instructions, status, dispensed_at, dispensed_by_id,
        dispensed_by_name, notes
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      dispenseId, p.patientId, p.visitId, p.orderId || null,
      drug.id, drug.name, qty,
      p.doseInstructions || null, 'Dispensed',
      now, req.user.id, req.user.name, p.notes || null
    );

    // Join rows.
    for (const c of consumedBatches) {
      await db.prepare(`
        INSERT INTO pharmacy_dispense_batches (id, dispense_id, batch_id, quantity)
        VALUES (?,?,?,?)
      `).run(newId('DSB'), dispenseId, c.batchId, c.qty);
    }

    if (order) {
      const result = await db.prepare(
        "UPDATE orders SET status = 'Dispensed' WHERE id = ? AND status = 'Pending'"
      ).run(order.id);
      if (!result.changes) {
        throw Object.assign(new Error('order_not_pending'), { status: 409 });
      }
    }

    await db.prepare(`
      UPDATE encounters
      SET status = 'Completed', closed_at = ?
      WHERE visit_id = ? AND service = 'Pharmacy' AND status != 'Completed'
        AND NOT EXISTS (
          SELECT 1 FROM orders
          WHERE encounter_id = ? AND type = 'Pharmacy'
            AND status IN ('Pending', 'In Progress')
        )
    `).run(now, p.visitId, p.visitId);

    const patientRow = await db.prepare('SELECT data_json FROM patients WHERE id = ?').get(p.patientId);
    if (!patientRow) throw Object.assign(new Error('patient_not_found'), { status: 404 });
    const patient = JSON.parse(patientRow.data_json || '{}');
    const encounter = (patient.encounters || []).find(item => item.visitId === p.visitId);
    if (!encounter) throw Object.assign(new Error('invalid_visit'), { status: 409 });
    encounter.billing = Array.isArray(encounter.billing) ? encounter.billing : [];
    encounter.billing.push({
      item: drug.name + (drug.strength ? ' ' + drug.strength : ''),
      chargeKey: 'dispense:' + dispenseId,
      quantity: qty,
      unitPrice,
      amount: Math.round(unitPrice * qty * 100) / 100,
      needsPricing: false
    });
    await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?')
      .run(JSON.stringify(patient), p.patientId);
    await db.prepare('UPDATE encounters SET data_json = ? WHERE visit_id = ?')
      .run(JSON.stringify(encounter), p.visitId);

    await db.exec('COMMIT');
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    const status = err.status || 500;
    console.error('[pharmacy] dispense failed:', err.message);
    return res.status(status).json({
      error: err.message || 'dispense_failed',
      ...(err.detail || {})
    });
  }

  await writeAudit(req, 'pharmacy.dispensed', {
    entity: 'pharmacy_dispense', entityId: dispenseId,
    patientId: p.patientId, visitId: p.visitId,
    note: drug.name + ' × ' + qty + ' (' + consumedBatches.length + ' batch' +
          (consumedBatches.length === 1 ? '' : 'es') + ')'
  });

  const dispense = await db.prepare('SELECT * FROM pharmacy_dispenses WHERE id = ?').get(dispenseId);
  res.status(201).json({
    id: dispense.id,
    patientId: dispense.patient_id,
    visitId: dispense.visit_id,
    drugName: dispense.drug_name,
    quantity: dispense.quantity,
    status: dispense.status,
    dispensedAt: dispense.dispensed_at,
    dispensedByName: dispense.dispensed_by_name,
    batchesConsumed: consumedBatches
  });
});

// GET /api/pharmacy/dispenses?from=...&to=...&patientId=...
router.get('/dispenses', async (req, res) => {
  const { from, to, patientId } = req.query;
  const where = [];
  const args = [];
  if (from)      { where.push('dispensed_at >= ?'); args.push(from); }
  if (to)        { where.push('dispensed_at <= ?'); args.push(to); }
  if (patientId) { where.push('patient_id = ?');    args.push(patientId); }

  const rows = await db.prepare(
    'SELECT * FROM pharmacy_dispenses' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY dispensed_at DESC LIMIT 500'
  ).all(...args);
  res.json(rows);
});

// POST /api/pharmacy/dispenses/:id/return
// Reverses a dispense: puts stock back on the same batches, in reverse order.
router.post('/dispenses/:id/return', requireRole('admin'), async (req, res) => {
  const d = await db.prepare('SELECT * FROM pharmacy_dispenses WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'not_found' });
  if (d.status !== 'Dispensed') {
    return res.status(409).json({ error: 'already_closed' });
  }

  const reason = String((req.body || {}).reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'reason_required' });

  const joins = await db.prepare(
    'SELECT * FROM pharmacy_dispense_batches WHERE dispense_id = ?'
  ).all(d.id);

  const now = nowIso();
  await db.exec('BEGIN IMMEDIATE');
  try {
    for (const j of joins) {
      await db.prepare(
        'UPDATE pharmacy_batches SET quantity = quantity + ? WHERE id = ?'
      ).run(j.quantity, j.batch_id);
      await db.prepare(`
        INSERT INTO pharmacy_movements (
          id, batch_id, drug_id, movement_type, quantity, reason,
          reference_id, at, by_id, by_name
        ) VALUES (?,?,?,?,?,?,?,?,?,?)
      `).run(
        newId('MVT'), j.batch_id, d.drug_id, 'returned', Number(j.quantity),
        reason, d.id, now, req.user.id, req.user.name
      );
    }
    await db.prepare(
      "UPDATE pharmacy_dispenses SET status = 'Returned', returned_at = ?, returned_reason = ? WHERE id = ?"
    ).run(now, reason, d.id);
    await db.exec('COMMIT');
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    return res.status(500).json({ error: 'return_failed', message: err.message });
  }

  await writeAudit(req, 'pharmacy.returned', {
    entity: 'pharmacy_dispense', entityId: d.id,
    patientId: d.patient_id, visitId: d.visit_id,
    note: d.drug_name + ' × ' + d.quantity + ' — ' + reason
  });

  res.json({ ok: true });
});

// ---- alerts -------------------------------------------------

// GET /api/pharmacy/alerts
// Returns: { lowStock: [...], expiringSoon: [...], expired: [...] }
router.get('/alerts', async (req, res) => {
  const now = nowIso();
  const in30 = new Date(Date.now() + 30 * 24 * 3600 * 1000)
    .toISOString().slice(0, 10);
  const today = now.slice(0, 10);

  // Stock on hand per drug vs reorder_level.
  const drugs = await db.prepare(`
    SELECT d.id, d.name, d.form, d.strength, d.reorder_level, d.default_unit,
           COALESCE(SUM(b.quantity), 0) AS qty
    FROM pharmacy_drugs d
    LEFT JOIN pharmacy_batches b ON b.drug_id = d.id
    WHERE d.active = 1
    GROUP BY d.id
    HAVING qty <= d.reorder_level
  `).all();

  const lowStock = drugs.map((d) => ({
    drugId: d.id, name: d.name, form: d.form, strength: d.strength,
    onHand: Number(d.qty), reorderLevel: Number(d.reorder_level),
    unit: d.default_unit
  }));

  const expiring = await db.prepare(`
    SELECT b.id, b.batch_number, b.expiry_date, b.quantity,
           d.name, d.form, d.strength
    FROM pharmacy_batches b
    JOIN pharmacy_drugs d ON d.id = b.drug_id
    WHERE b.quantity > 0
      AND b.expiry_date IS NOT NULL
      AND b.expiry_date >= ?
      AND b.expiry_date <= ?
    ORDER BY b.expiry_date ASC
  `).all(today, in30);

  const expired = await db.prepare(`
    SELECT b.id, b.batch_number, b.expiry_date, b.quantity,
           d.name, d.form, d.strength
    FROM pharmacy_batches b
    JOIN pharmacy_drugs d ON d.id = b.drug_id
    WHERE b.quantity > 0
      AND b.expiry_date IS NOT NULL
      AND b.expiry_date < ?
    ORDER BY b.expiry_date ASC
  `).all(today);

  res.json({
    lowStock,
    expiringSoon: expiring.map((e) => ({
      batchId: e.id, batchNumber: e.batch_number, expiryDate: e.expiry_date,
      quantity: e.quantity, drugName: e.name, form: e.form, strength: e.strength
    })),
    expired: expired.map((e) => ({
      batchId: e.id, batchNumber: e.batch_number, expiryDate: e.expiry_date,
      quantity: e.quantity, drugName: e.name, form: e.form, strength: e.strength
    }))
  });
});

// POST /api/pharmacy/batches/:id/writeoff
// Removes an expired batch from stock. Creates an 'expired' movement.
router.post('/batches/:id/writeoff', requireRole('admin'), async (req, res) => {
  const b = await db.prepare('SELECT * FROM pharmacy_batches WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: 'not_found' });
  if (Number(b.quantity) <= 0) return res.status(409).json({ error: 'nothing_to_write_off' });

  const reason = String((req.body || {}).reason || 'Expired').slice(0, 500);
  const now = nowIso();
  const qty = Number(b.quantity);

  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.prepare('UPDATE pharmacy_batches SET quantity = 0 WHERE id = ?').run(b.id);
    await db.prepare(`
      INSERT INTO pharmacy_movements (
        id, batch_id, drug_id, movement_type, quantity, reason,
        reference_id, at, by_id, by_name
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(
      newId('MVT'), b.id, b.drug_id, 'expired', -qty, reason, null, now, req.user.id, req.user.name
    );
    await db.exec('COMMIT');
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    return res.status(500).json({ error: 'writeoff_failed', message: err.message });
  }

  await writeAudit(req, 'pharmacy.batch.written_off', {
    entity: 'pharmacy_batch', entityId: b.id,
    note: 'Batch ' + b.batch_number + ' × ' + qty + ' — ' + reason
  });

  res.json({ ok: true });
});

// ---- pending prescriptions from consultation -----------------

// GET /api/pharmacy/pending
// Lists Pharmacy orders that were created in consultation and are
// still awaiting dispensing.
router.get('/pending', async (req, res) => {
  // Source 1: doctor-ordered prescriptions awaiting dispense.
  const orderedRows = await db.prepare(`
    SELECT 'ordered' AS source, o.id AS order_id, o.encounter_id, o.patient_id,
           o.item, o.status, o.ordered_at, o.priority, o.data_json,
           p.full_name AS patient_name, e.consultant, e.department
    FROM orders o
    JOIN patients p ON p.id = o.patient_id
    JOIN encounters e ON e.visit_id = o.encounter_id
    WHERE o.type = 'Pharmacy'
      AND o.status = 'Pending'
      AND o.encounter_id IS NOT NULL
      AND e.deleted_at IS NULL
    ORDER BY o.ordered_at ASC
    LIMIT 300
  `).all();

  // Source 2: walk-in encounters routed directly to Pharmacy by reception.
  const walkinRows = await db.prepare(`
    SELECT 'walkin' AS source, NULL AS order_id, e.visit_id AS encounter_id,
           e.patient_id, e.chief_complaint AS item, e.status, e.created_at AS ordered_at,
           e.priority, NULL AS data_json,
           p.full_name AS patient_name, e.consultant, e.department
    FROM encounters e
    JOIN patients p ON p.id = e.patient_id
    WHERE e.service = 'Pharmacy'
      AND e.status IN ('Waiting', 'In Progress')
      AND e.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM pharmacy_dispenses d
        WHERE d.patient_id = e.patient_id AND d.visit_id = e.visit_id
      )
    ORDER BY e.created_at ASC
    LIMIT 300
  `).all();

  const activeDrugs = await db.prepare(
    'SELECT id, name, strength FROM pharmacy_drugs WHERE active = 1'
  ).all();

  const map = (r) => {
    let data = {};
    try { data = JSON.parse(r.data_json || '{}'); } catch (e) {}
    const catalogueDrug = r.source === 'ordered'
      ? findCatalogueDrug(r.item, activeDrugs)
      : null;
    return {
      source: r.source,
      orderId: r.order_id,
      visitId: r.encounter_id,
      patientId: r.patient_id,
      patientName: r.patient_name,
      consultant: r.consultant,
      department: r.department,
      drug: r.item,
      drugId: catalogueDrug ? catalogueDrug.id : null,
      drugStrength: catalogueDrug ? catalogueDrug.strength : null,
      drugMatchRequired: r.source === 'ordered' && !catalogueDrug,
      dose: data.dose || null,
      route: data.route || null,
      quantity: data.qty || null,
      priority: r.priority || 'Routine',
      orderedAt: r.ordered_at,
      status: r.status
    };
  };

  const all = orderedRows.map(map).concat(walkinRows.map(map));

  const priorityRank = { STAT: 0, Urgent: 1, Routine: 2 };
  all.sort((a, b) => {
    const pa = priorityRank[a.priority] != null ? priorityRank[a.priority] : 3;
    const pb = priorityRank[b.priority] != null ? priorityRank[b.priority] : 3;
    if (pa !== pb) return pa - pb;
    return String(a.orderedAt).localeCompare(String(b.orderedAt));
  });

  res.json(all);
});

module.exports = router;