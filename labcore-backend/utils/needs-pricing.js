// utils/needs-pricing.js — v8.9.8 (Jacob): a new imaging exam or lab
// panel saved without a price (only admin/receptionist may set prices)
// is flagged needsPricing and every active admin + receptionist gets an
// in-app notification, deduped per item, deep-linking to Price
// Management. Best-effort via utils/notify (never blocks the save).
'use strict';

const db = require('../db');
const { writeAudit } = require('./audit');
const { notifyRoles, buildLink, hashKey } = require('./notify');
const pricePolicy = require('./prices');

/**
 * Notify admin+receptionist that `name` needs a price.
 * kind: 'imaging_exam' | 'lab_panel'; category: prices category
 * ('imaging' | 'labTests'); entityId: stable id for dedupe/audit.
 * Returns the notify result { sent, skippedDuplicates, recipientIds }.
 */
async function notifyPriceNeeded(req, { kind, name, category, entityId, detail }) {
  const label = kind === 'lab_panel' ? 'lab panel' : 'imaging exam';
  const itemName = String(name || '').slice(0, 200);
  // Dedupe per item: re-saving the same unpriced exam/panel never
  // re-pings. Hash keeps the key in the safe dedupe alphabet.
  const dedupeKey = 'price-needed:' + kind + ':' +
    hashKey([entityId || '', category || '', itemName.toLowerCase()]);
  return notifyRoles(req, pricePolicy.PRICE_EDITOR_ROLES, {
    kind: 'price_needed',
    type: 'warning',
    title: 'Price needed: ' + itemName,
    body: 'A new ' + label + ' "' + itemName + '"' +
      (detail ? ' (' + detail + ')' : '') +
      ' was saved without a price. Please set its price in Price ' +
      'Management — only an administrator or receptionist can do this.',
    icon: '🏷️',
    link: buildLink('price-management.html', { category, item: itemName }),
    dedupeKey,
    auditEvent: 'price.needed_notified',
    entity: kind,
    entityId: entityId || itemName,
    meta: { event: 'price_needed', category, item: itemName }
  });
}

/**
 * Panel price guard (v8.9.8): a price carried in a lab-panel save is
 * only written by admin/receptionist. For anyone else (scientist
 * creates/edits panels) the submitted price is dropped and any price
 * already stored on the panel is preserved unchanged. Mutates `panel`;
 * returns true when a submitted price was ignored.
 */
function applyPanelPricePolicy(user, panel, existingPanel) {
  if (pricePolicy.canEditPricesForUser(user)) return false;
  const submitted = panel && panel.price != null && panel.price !== '';
  const submittedValue = submitted ? panel.price : null;
  if (existingPanel && existingPanel.price != null) {
    panel.price = existingPanel.price;
  } else {
    delete panel.price;
  }
  return Boolean(submitted) &&
    String(submittedValue) !==
      String(existingPanel && existingPanel.price != null ? existingPanel.price : '');
}

/**
 * Admin/receptionist panel save carrying a price: write it to the
 * prices table (labTests, keyed by panel name) with audit, mirroring
 * the imaging catalogue. Non-editors never reach the write (their
 * price was already stripped by applyPanelPricePolicy). Returns the
 * written price or null.
 */
async function upsertPanelPrice(req, panel) {
  if (!pricePolicy.canEditPricesForUser(req.user)) return null;
  if (!panel || !panel.name || panel.price == null || panel.price === '') return null;
  const price = Number(panel.price);
  if (!Number.isFinite(price) || price < 0 || price > 10000000) return null;
  const clean = { price, code: panel.code || '', category: 'Laboratory', name: panel.name };
  const beforeRow = await db.prepare(
    "SELECT data_json FROM prices WHERE category='labTests' AND key=?").get(panel.name);
  const before = beforeRow ? JSON.parse(beforeRow.data_json) : null;
  if (before && Number(before.price) === price) return price;
  await db.prepare(`INSERT INTO prices (category, key, data_json) VALUES ('labTests',?,?)
    ON CONFLICT(category,key) DO UPDATE SET data_json=excluded.data_json`)
    .run(panel.name, JSON.stringify(clean));
  await writeAudit(req, 'price.changed', {
    entity: 'price', entityId: 'labTests:' + panel.name, department: 'Laboratory',
    before, after: clean,
    note: (before ? 'Updated ' : 'Created ') + panel.name +
      ' (Laboratory) at GHS ' + price.toFixed(2) + ' via lab panel'
  });
  return price;
}

module.exports = { notifyPriceNeeded, applyPanelPricePolicy, upsertPanelPrice };
