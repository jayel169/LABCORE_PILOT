// utils/temporary-pin.js — v8.9.44 (Jacob security polish).
// Temporary setup PINs: 6-12 digits, random-looking. Obvious weak
// PINs are refused server-side (and mirrored in the UI): sequences,
// repeated digits/patterns, paired doubles and common keypad runs.
// The PIN expires in 72 hours, sessions are revoked on reset, and
// first sign-in forces a strong password + return to login.
'use strict';

const COMMON = new Set([
  '123321', '111222', '222111', '123654', '159753', '147258',
  '258369', '741852', '963852', '12344321', '112211', '100200',
  '123000', '000123', '102030', '112358', '314159', '271828',
  '246810', '135790', '024680', '975310', '864210', '0123456789'
]);

function weakReason(pin) {
  const s = String(pin == null ? '' : pin);
  if (!/^\d{6,12}$/.test(s)) return 'format';
  const d = s.split('').map(Number);
  if (new Set(d).size <= 2) return 'weak';
  // Arithmetic sequence (123456, 654321, 246810, 135790, wrap 890123).
  const diffs = [];
  for (let i = 1; i < d.length; i++) diffs.push(d[i] - d[i - 1]);
  if (diffs.every(x => x === diffs[0])) return 'weak';
  const modDiffs = diffs.map(x => ((x % 10) + 10) % 10);
  if (modDiffs.every(x => x === modDiffs[0]) && modDiffs[0] !== 0) return 'weak';
  // Repeating block (121212, 123123, 343434).
  for (let k = 1; k <= 3 && k < s.length; k++) {
    if (s === s.slice(0, k).repeat(Math.ceil(s.length / k)).slice(0, s.length)) return 'weak';
  }
  // Paired doubles (445566, 112233, 998877).
  if (s.length % 2 === 0) {
    let paired = true;
    for (let i = 0; i < s.length; i += 2) if (s[i] !== s[i + 1]) paired = false;
    if (paired) return 'weak';
  }
  if (COMMON.has(s)) return 'weak';
  return null;
}

const FORMAT_MESSAGE = 'Temporary PIN must contain 6-12 digits.';
const WEAK_MESSAGE = 'That temporary PIN is too easy to guess. Use a random ' +
  '6-12 digit PIN — no sequences, repeated digits or simple patterns. ' +
  'It expires in 72 hours and they must set a strong password at first sign-in.';

/** Returns {error, message} or null when acceptable. */
function validateTemporaryPin(pin) {
  const reason = weakReason(pin);
  if (reason === 'format') {
    return { error: 'temporary PIN must contain 6-12 digits', message: FORMAT_MESSAGE };
  }
  if (reason === 'weak') return { error: 'weak_temporary_pin', message: WEAK_MESSAGE };
  return null;
}

module.exports = { validateTemporaryPin, weakReason, FORMAT_MESSAGE, WEAK_MESSAGE };
