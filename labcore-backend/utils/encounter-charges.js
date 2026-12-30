// utils/encounter-charges.js — charge lines derived from an encounter.
//
// Extracted from routes/patients.js in v8.9.3 so the direct-billing
// draft-invoice endpoint (routes/billing.js) ensures exactly the same
// charge lines, at the same configured prices, as a patient-record
// save. Behaviour is unchanged from the patients-route original.
//
// Charges are derived server-side from the encounter's orders, so every
// flow (registration, consultation, diagnostic request, re-save) bills
// each exam exactly once. An imaging encounter also carries
// `imagingExam` (the first exam, kept for the worklists); that field
// must NOT add a second charge when an imaging order for the same exam
// exists — that was the v5 double-billing bug (X-ray 100+100).
// Returns a list of repairs made to pre-existing duplicate charges.
'use strict';

const { getConfiguredPrice } = require('./pricing');
const departments = require('./departments');

function findUnlinkedBillingLine(billing, item) {
  const normalized = String(item || '').trim().toLowerCase();
  return billing.find(line =>
    !line.chargeKey && String(line.item || '').trim().toLowerCase() === normalized
  );
}

const normItem = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Ensure encounter.billing carries one charge line per live order
 * (plus the service charge / legacy imagingExam fallback), priced
 * from Price Management. Idempotent: existing chargeKeys are kept.
 *
 * encounter:         the encounter being saved / billed (orders on it)
 * previousEncounter: the server copy whose billing lines are preserved
 * opts.skipChargeKeys: chargeKeys the caller has already matched to an
 *                    existing line under a different key (e.g. an
 *                    imaging-study: line covering an imaging order),
 *                    so no second line is added for them.
 */
async function ensureEncounterCharges(encounter, previousEncounter, opts) {
  const skipChargeKeys = new Set((opts && opts.skipChargeKeys) || []);
  const repairs = [];
  let billing = Array.isArray(previousEncounter && previousEncounter.billing)
    ? previousEncounter.billing.map(line => Object.assign({}, line))
    : [];

  const orders = Array.isArray(encounter.orders) ? encounter.orders : [];
  const previousOrders = new Map(
    ((previousEncounter && previousEncounter.orders) || []).map(order => [order.id, order])
  );
  const isLiveOrder = order => {
    const previous = previousOrders.get(order.id);
    const status = String((previous && previous.status) || order.status || '');
    // v8.9.27 (A1/B2): a recollection order replaces the rejected
    // original on the SAME paid request — it must never add a second
    // charge line. The original order's line stays as the one charge.
    if (order.recollectionOf || (previous && previous.recollectionOf)) return false;
    return !order.deleted && status !== 'Cancelled' && status !== 'deleted';
  };
  // v8.9.27 (B2): a deleted/cancelled order's charge line is voided
  // (kept visible, amount excluded) instead of billing forever.
  const deadOrderIds = new Set(orders.filter(order => {
    const previous = previousOrders.get(order.id);
    const status = String((previous && previous.status) || order.status || '');
    return order.deleted || status === 'Cancelled' || status === 'deleted';
  }).map(order => String(order.id)));
  const liveImagingOrders = orders.filter(order =>
    ['Radiology', 'Imaging', 'Sonography'].includes(order.type) && isLiveOrder(order));
  const liveImagingItems = new Set(liveImagingOrders.map(order => normItem(order.item)));

  // Repair pre-existing duplicates (created before this fix): drop the
  // 'imaging-encounter:' copy when an order charge for the same exam
  // exists, and collapse exact chargeKey repeats. Paid history is never
  // touched: payments/receipts stay as recorded, the removal is logged
  // on encounter.billingAdjustments + the audit log, and any resulting
  // overpayment is flagged on the encounter for refund handling.
  const seenKeys = new Set();
  const orderChargedItems = new Set(
    billing.filter(l => String(l.chargeKey || '').startsWith('order:')).map(l => normItem(l.item))
  );
  billing = billing.filter(line => {
    const key = String(line.chargeKey || '');
    const duplicateEncounterCharge = key.startsWith('imaging-encounter:') &&
      (orderChargedItems.has(normItem(line.item)) || liveImagingItems.has(normItem(line.item)));
    const duplicateKey = key && seenKeys.has(key);
    if (key) seenKeys.add(key);
    if (duplicateEncounterCharge || duplicateKey) {
      repairs.push({
        type: 'duplicate-charge-removed',
        item: line.item || '',
        amount: Number(line.amount) || 0,
        chargeKey: key,
        at: new Date().toISOString(),
        reason: 'Same exam was charged twice (encounter charge + order charge); kept the order charge.'
      });
      return false;
    }
    return true;
  });
  billing.forEach(line => {
    const key = String(line.chargeKey || '');
    if (key.startsWith('order:') && deadOrderIds.has(key.slice(6)) && !line.voided) {
      line.voided = true;
      line.voidedAt = line.voidedAt || new Date().toISOString();
      line.voidReason = line.voidReason || 'Order deleted/cancelled — charge voided';
      repairs.push({
        type: 'deleted-order-charge-voided', item: line.item || '',
        amount: Number(line.amount) || 0, chargeKey: key,
        at: new Date().toISOString(),
        reason: 'Charge voided because its order was deleted/cancelled.'
      });
    }
  });
  encounter.billing = billing;
  if (repairs.length) {
    encounter.billingAdjustments = (Array.isArray(previousEncounter && previousEncounter.billingAdjustments)
      ? previousEncounter.billingAdjustments : []).concat(repairs);
    const billedAfter = billing.filter(l => !l.voided)
      .reduce((s, l) => s + (Number(l.amount) || 0), 0);
    const paid = Number(encounter.amountPaid) || 0;
    if (paid > billedAfter + 0.001) {
      encounter.overpayment = Math.round((paid - billedAfter) * 100) / 100;
      encounter.paymentStatus = 'paid';
    }
  }

  async function addCharge({ category, item, chargeKey }) {
    if (!item || skipChargeKeys.has(chargeKey)) return;
    if (billing.some(line => line.chargeKey === chargeKey)) return;
    const existing = findUnlinkedBillingLine(billing, item);
    if (existing) {
      existing.chargeKey = chargeKey;
      if (!existing.category) existing.category = category;
      if (existing.needsPricing) {
        const price = await getConfiguredPrice(category, item);
        existing.amount = price == null ? 0 : price;
        existing.needsPricing = price == null || price <= 0;
        existing.unitPrice = existing.amount;
      }
      return;
    }
    const price = await getConfiguredPrice(category, item);
    billing.push({
      item,
      chargeKey,
      category,
      // v8.9.16: stamp the department on the bill line itself so
      // Income Report / billing / analytics agree (Laboratory /
      // Radiography / Sonography / Pharmacy / facility department).
      department: departments.lineDepartment(
        { item, category, chargeKey }, encounter, null),
      amount: price == null ? 0 : price,
      unitPrice: price == null ? 0 : price,
      needsPricing: price == null || price <= 0
    });
  }

  const service = String(encounter.service || '');
  if (['OPD', 'ER', 'Consultation', 'Review', 'Nursing'].includes(service)) {
    await addCharge({
      category: 'services',
      item: service,
      chargeKey: 'service:' + encounter.visitId
    });
  }

  // Order charges first: one per live lab/imaging order.
  for (const order of orders) {
    if (!isLiveOrder(order)) continue;
    if (order.type === 'Laboratory') {
      await addCharge({
        category: 'labTests',
        item: order.item,
        chargeKey: 'order:' + (order.id || `${encounter.visitId}:${order.item}`)
      });
    } else if (['Radiology', 'Imaging', 'Sonography'].includes(order.type)) {
      await addCharge({
        category: 'imaging',
        item: order.item,
        chargeKey: 'order:' + (order.id || `${encounter.visitId}:${order.item}`)
      });
    }
  }

  // Encounter-level imaging charge ONLY as a fallback for legacy
  // encounters that carry imagingExam but no imaging order for it
  // (and not when that exam's order was cancelled/deleted).
  if (encounter.imagingExam && !liveImagingItems.has(normItem(encounter.imagingExam))) {
    const cancelledSameExam = orders.some(order =>
      ['Radiology', 'Imaging', 'Sonography'].includes(order.type) &&
      normItem(order.item) === normItem(encounter.imagingExam) && !isLiveOrder(order));
    const alreadyCharged = billing.some(line => normItem(line.item) === normItem(encounter.imagingExam));
    if (!cancelledSameExam && !alreadyCharged &&
        ['Radiographer', 'Sonographer', 'Mixed'].includes(service)) {
      await addCharge({
        category: 'imaging',
        item: encounter.imagingExam,
        chargeKey: 'imaging-encounter:' + encounter.visitId
      });
    }
  }
  return repairs;
}

module.exports = { ensureEncounterCharges, findUnlinkedBillingLine, normItem };
