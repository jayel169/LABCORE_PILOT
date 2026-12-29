// utils/duplicate-patients.js — v8.9.15 duplicate-patient warning at
// registration. Server-side matching only; the UI warns and lets staff
// open the existing record or continue registering (audited override).
// Legitimate same-name patients are never blocked.
//
// Match reasons (strongest first):
//   same-phone      normalized phone identical (Ghana formats unified:
//                   024..., +23324..., 23324..., spaces/dashes ignored)
//   name-and-dob    same normalized name and same date of birth
//   similar-name-phone  very similar name and same last-7 phone digits
//   same-name       exact normalized name only (weakest; shown last)
'use strict';

function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('233') && digits.length >= 12) digits = '0' + digits.slice(3);
  if (digits.length === 9 && !digits.startsWith('0')) digits = '0' + digits;
  return digits;
}

function normalizeName(raw) {
  return String(raw || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function nameTokens(raw) {
  return normalizeName(raw).split(' ').filter(Boolean);
}

// Token-set similarity: same tokens in any order = 1; otherwise the
// share of the smaller token set that appears in the other.
function nameSimilarity(a, b) {
  const ta = nameTokens(a); const tb = nameTokens(b);
  if (!ta.length || !tb.length) return 0;
  const setB = new Set(tb);
  const hits = ta.filter(t => setB.has(t)).length;
  return hits / Math.min(ta.length, tb.length);
}

const REASON_LABELS = {
  'same-phone': 'Same phone number',
  'name-and-dob': 'Same name and date of birth',
  'similar-name-phone': 'Similar name and phone number',
  'same-name': 'Same name'
};
const REASON_RANK = { 'same-phone': 0, 'name-and-dob': 1, 'similar-name-phone': 2, 'same-name': 3 };

/**
 * Score one existing patient row against the candidate being registered.
 * candidate/existing: { fullName, dob, mobile, altPhone }.
 * Returns { reason, label } or null.
 */
function matchReason(candidate, existing) {
  const candPhone = normalizePhone(candidate.mobile);
  const candAlt = normalizePhone(candidate.altPhone);
  const phones = [normalizePhone(existing.mobile), normalizePhone(existing.altPhone)]
    .filter(p => p.length >= 9);
  const candPhones = [candPhone, candAlt].filter(p => p.length >= 9);
  const samePhone = candPhones.some(p => phones.includes(p));
  const sameName = normalizeName(candidate.fullName) !== '' &&
    normalizeName(candidate.fullName) === normalizeName(existing.fullName);
  const sameDob = Boolean(candidate.dob && existing.dob &&
    String(candidate.dob).slice(0, 10) === String(existing.dob).slice(0, 10));
  if (samePhone && (sameName || nameSimilarity(candidate.fullName, existing.fullName) >= 0.5 || sameDob)) {
    return { reason: 'same-phone', label: REASON_LABELS['same-phone'] };
  }
  if (sameName && sameDob) {
    return { reason: 'name-and-dob', label: REASON_LABELS['name-and-dob'] };
  }
  const last7 = p => p.slice(-7);
  const similarPhone = candPhones.some(p => phones.some(q => last7(p) === last7(q)));
  if (similarPhone && nameSimilarity(candidate.fullName, existing.fullName) >= 0.99 &&
      !sameName) {
    return { reason: 'similar-name-phone', label: REASON_LABELS['similar-name-phone'] };
  }
  if (samePhone) return { reason: 'same-phone', label: REASON_LABELS['same-phone'] };
  if (sameName) return { reason: 'same-name', label: REASON_LABELS['same-name'] };
  return null;
}

function findDuplicates(candidate, rows, limit) {
  const out = [];
  for (const row of rows || []) {
    if (!row || row.status === 'merged') continue;
    if (candidate.id && row.id === candidate.id) continue;
    const m = matchReason(candidate, {
      fullName: row.full_name || row.fullName,
      dob: row.dob, mobile: row.mobile, altPhone: row.alt_phone || row.altPhone
    });
    if (!m) continue;
    out.push({
      id: row.id,
      fullName: row.full_name || row.fullName || '',
      dob: row.dob || null,
      sex: row.sex || null,
      mobile: row.mobile || null,
      reason: m.reason,
      reasonLabel: m.label,
      rank: REASON_RANK[m.reason]
    });
  }
  out.sort((a, b) => a.rank - b.rank || String(a.fullName).localeCompare(String(b.fullName)));
  return out.slice(0, limit || 5).map(({ rank, ...rest }) => rest);
}

module.exports = { normalizePhone, normalizeName, nameSimilarity, matchReason, findDuplicates };
