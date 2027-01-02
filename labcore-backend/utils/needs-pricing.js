// utils/needs-pricing.js — v8.9.8/v8.9.44 (Jacob): a new imaging exam
// or lab panel saved without a price is flagged needsPricing; lab
// prices may be set by admin/receptionist/Lab Scientist/Lab Manager,
// imaging by admin/receptionist. Every active admin + receptionist
// (plus scientists for a lab panel) gets an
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
  const isLab = kind === 'lab_panel' || category === 'labTests';
  const itemName = String(name || '').slice(0, 200);
  // Dedupe per item: re-saving the same unpriced exam/panel never
  // re-pings. Hash keeps the key in the safe dedupe alphabet.
  const dedupeKey = 'price-needed:' + kind + ':' +
    hashKey([entityId || '', category || '', itemName.toLowerCase()]);
  return notifyRoles(req, isLab
    ? pricePolicy.PRICE_EDITOR_ROLES.concat(pricePolicy.LAB_PRICE_EDITOR_ROLES)
    : pricePolicy.PRICE_EDITOR_ROLES, {
    kind: 'price_needed',
    type: 'warning',
    title: 'Price needed: ' + itemName,
    body: 'A new ' + label + ' "' + itemName + '"' +
      (detail ? ' (' + detail + ')' : '') +
      ' was saved without a price. Please set its price in Price ' +
      'Management — ' + (isLab
        ? 'an administrator, receptionist, Lab Scientist or Lab Manager can do this.'
        : 'only an administrator or receptionist can do this.'),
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
 * Panel price guard: a price carried in a lab-panel save is written
 * by admin/receptionist, and since v8.9.44 also by a Lab Scientist /
 * Lab Manager (Laboratory prices are theirs to add/update). For
 * anyone else the submitted price is dropped and any price already
 * stored on the panel is preserved unchanged. Mutates `panel`;
 * returns true when a submitted price was ignored.
 */
function applyPanelPricePolicy(user, panel, existingPanel) {
  if (pricePolicy.canEditPriceCategory(user, 'labTests')) return false;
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
 * Authorised panel save carrying a price (admin/receptionist, or
 * Lab Scientist/Lab Manager for Laboratory): write it to the
 * prices table (labTests, keyed by panel name) with audit, mirroring
 * the imaging catalogue. Non-editors never reach the write (their
 * price was already stripped by applyPanelPricePolicy). Returns the
 * written price or null.
 */
async function upsertPanelPrice(req, panel) {
  if (!pricePolicy.canEditPriceCategory(req.user, 'labTests')) return null;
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
  if (price > 0) await resolvePriceNeeded(panel.name).catch(() => {});
  return price;
}

/* v8.9.49: once priced, the 'Price needed' tag/notification turns OFF
   immediately everywhere — remove those notifications for all users. */
async function resolvePriceNeeded(name) {
  const item = String(name || '').trim();
  if (!item) return 0;
  const rows = await db.prepare(
    "SELECT id FROM notifications WHERE kind='price_needed' AND LOWER(title)=LOWER(?)")
    .all('Price needed: ' + item);
  for (const r of rows) {
    await db.prepare('DELETE FROM notification_user_state WHERE notification_id=?').run(r.id);
    await db.prepare('DELETE FROM notifications WHERE id=?').run(r.id);
  }
  return rows.length;
}

module.exports = { notifyPriceNeeded, applyPanelPricePolicy, upsertPanelPrice, resolvePriceNeeded };
