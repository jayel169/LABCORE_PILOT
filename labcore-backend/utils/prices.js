// utils/prices.js — v8.2 price policy (Jacob-approved):
//   VIEW: every authenticated staff role, all categories (prices are quotable).
//   EDIT: admin = everything; scientist = Laboratory (labTests);
//         radiographer/radiologist = Radiography (imaging, non-ultrasound);
//         sonographer = Sonography (imaging, ultrasound);
//         everyone else view-only. Services/pharmacy prices are admin-only.
'use strict';

const CATEGORIES = ['services', 'labTests', 'imaging', 'pharmacy'];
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

/** Department that owns a price entry. */
function priceDepartment(category, key, entry) {
  if (category === 'labTests') return 'Laboratory';
  if (category === 'imaging') return isUltrasound(key, entry) ? 'Sonography' : 'Radiography';
  if (category === 'pharmacy') return 'Pharmacy';
  return 'Administration'; // services
}

function canEditPrice(role, category, key, entry) {
  if (role === 'admin') return true;
  const dept = DEPT_BY_ROLE[role];
  if (!dept) return false;
  return priceDepartment(category, key, entry) === dept;
}

function editDeniedMessage(role, category, key, entry) {
  const dept = priceDepartment(category, key, entry);
  if (!DEPT_BY_ROLE[role]) {
    return 'Your role can view prices but cannot change them. Ask an administrator or the ' +
      dept + ' department to update this price.';
  }
  return 'You can only change ' + DEPT_BY_ROLE[role] + ' prices. This is a ' + dept +
    ' price — ask an administrator or the ' + dept + ' department to update it.';
}

module.exports = { CATEGORIES, DEPT_BY_ROLE, isUltrasound, priceDepartment, canEditPrice, editDeniedMessage };
