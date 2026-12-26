// utils/prices.js — v8.9.8 price policy (Jacob, supersedes the v8.2
// department-edit policy and the v8.9.5 custom prices.edit permission):
//   VIEW: every authenticated staff role, all categories (prices are
//         quotable) — Price Management is read-only for most roles.
//   EDIT/CREATE/DELETE/CLEAR: administrator and receptionist ONLY,
//         every category. Scientist / radiographer / radiologist /
//         sonographer (and every other role, incl. a custom role with
//         the old prices.edit tick) cannot write a price anywhere:
//         Price Management, price sync, imaging-exam creation and lab
//         panel creation all enforce this server-side.
// A custom role only counts as an editor when it has full admin power
// (facility toggle ON + admin-power permission — i.e. it IS an admin);
// an effective-base-role mapping to receptionist does not grant it.
'use strict';

const CATEGORIES = ['services', 'labTests', 'imaging', 'pharmacy'];
const PRICE_EDITOR_ROLES = ['admin', 'receptionist'];
// Kept for department labelling/audit only — no longer grants editing.
const DEPT_BY_ROLE = {
  scientist: 'Laboratory',
  radiographer: 'Radiography',
  radiologist: 'Radiography',
  sonographer: 'Sonography'
};

function isUltrasound(key, entry) {
  const e = entry || {};
  const sub = String(e.category || e.modality || '').trim().toUpperCase();
  if (sub === 'US' || sub === 'ULTRASOUND' || sub === 'SONOGRAPHY') return true;
  const code = String(e.code || '').trim().toUpperCase();
  if (code.startsWith('US-') || code.startsWith('US_')) return true;
  const name = String(e.name || key || '').toLowerCase();
  return /ultrasound|sonograph|echocardiogram|doppler/.test(name);
}

/** Department that owns a price entry (audit/labelling). */
function priceDepartment(category, key, entry) {
  if (category === 'labTests') return 'Laboratory';
  if (category === 'imaging') return isUltrasound(key, entry) ? 'Sonography' : 'Radiography';
  if (category === 'pharmacy') return 'Pharmacy';
  return 'Administration'; // services
}

/** Literal-role check: only admin/receptionist may write any price. */
function canEditPrice(role) {
  return PRICE_EDITOR_ROLES.includes(role);
}

/** User check: literal admin/receptionist, or a custom role with full
 *  admin power. Custom prices.edit / effective receptionist do NOT count. */
function canEditPricesForUser(user) {
  if (!user) return false;
  return canEditPrice(user.role) || user.hasAdminPower === true;
}

function editDeniedMessage() {
  return 'You can view prices but cannot change them. Only an administrator ' +
    'or receptionist can create, edit, delete or clear prices — ask ' +
    'reception or an administrator to update this price.';
}

module.exports = {
  CATEGORIES, PRICE_EDITOR_ROLES, DEPT_BY_ROLE,
  isUltrasound, priceDepartment, canEditPrice, canEditPricesForUser,
  editDeniedMessage
};
