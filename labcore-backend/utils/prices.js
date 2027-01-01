// utils/prices.js — v8.9.8 price policy (Jacob, supersedes the v8.2
// department-edit policy and the v8.9.5 custom prices.edit permission):
//   VIEW: every authenticated staff role, all categories (prices are
//         quotable) — Price Management is read-only for most roles.
//   EDIT/CREATE/DELETE/CLEAR every category: administrator and
//         receptionist ONLY. v8.9.44 (Jacob): Lab Scientist and Lab
//         Manager may ADD/UPDATE Laboratory prices only (incl.
//         needs-pricing lab panels) — never delete/clear, never
//         Radiography/Sonography/Pharmacy/services/Needs-sorting.
//         Radiographer / radiologist / sonographer (and every other
//         role, incl. a custom role with the old prices.edit tick)
//         cannot write a price anywhere. Enforced server-side in
//         Price Management, price sync and panel creation.
// A custom role only counts as an editor when it has full admin power
// (facility toggle ON + admin-power permission — i.e. it IS an admin);
// an effective-base-role mapping to receptionist does not grant it.
'use strict';

const CATEGORIES = ['services', 'labTests', 'imaging', 'pharmacy'];
const PRICE_EDITOR_ROLES = ['admin', 'receptionist'];
const LAB_PRICE_EDITOR_ROLES = ['scientist', 'lab_manager'];
// Kept for department labelling/audit only — no longer grants editing.
const DEPT_BY_ROLE = {
  scientist: 'Laboratory',
  radiographer: 'Radiography',
  radiologist: 'Radiography',
  sonographer: 'Sonography'
};

const departments = require('./departments');

function isUltrasound(key, entry) {
  return departments.imagingDepartment(key, entry) === 'Sonography';
}

/** Department that owns a price entry (audit/labelling). v8.9.16:
 *  imaging is Radiography or Sonography by modality/code/name; a
 *  genuinely ambiguous legacy imaging row returns null (Needs
 *  sorting) instead of being guessed into Radiography. */
function priceDepartment(category, key, entry) {
  return departments.priceDepartment(category, key, entry);
}

/** Literal-role check: only admin/receptionist may write any price. */
function canEditPrice(role) {
  return PRICE_EDITOR_ROLES.includes(role);
}

/** User check: literal admin/receptionist, or a custom role with full
 *  admin power. Custom prices.edit / effective receptionist do NOT count.
 *  This is the ALL-categories editor (incl. delete/clear). */
function canEditPricesForUser(user) {
  if (!user) return false;
  return canEditPrice(user.role) || user.hasAdminPower === true;
}

/** v8.9.44: Lab Scientist / Lab Manager add+update Laboratory only. */
function isLabPriceEditor(user) {
  return Boolean(user) && LAB_PRICE_EDITOR_ROLES.includes(user.role);
}
function canEditPriceCategory(user, category) {
  if (canEditPricesForUser(user)) return true;
  return category === 'labTests' && isLabPriceEditor(user);
}

function editDeniedMessage(user) {
  if (isLabPriceEditor(user)) {
    return 'You can add and update Laboratory prices only. Radiography, ' +
      'Sonography, Pharmacy and other prices — and deleting or clearing ' +
      'any price — stay with an administrator or receptionist.';
  }
  return 'You can view prices but cannot change them. An administrator or ' +
    'receptionist can create, edit, delete or clear every price, and a ' +
    'Lab Scientist or Lab Manager can add or update Laboratory prices.';
}

module.exports = {
  CATEGORIES, PRICE_EDITOR_ROLES, LAB_PRICE_EDITOR_ROLES, DEPT_BY_ROLE,
  isUltrasound, priceDepartment, canEditPrice, canEditPricesForUser,
  isLabPriceEditor, canEditPriceCategory, editDeniedMessage
};
