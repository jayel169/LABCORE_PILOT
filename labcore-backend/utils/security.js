// utils/security.js — v8 shared security helpers.
// Content sniffing, CSV formula-injection defence, data-URL validation,
// prototype-pollution guard, backup encryption, password policy.
'use strict';

const crypto = require('crypto');

/* ---------- magic-byte content sniffing ---------- */
// Returns canonical { mime, ext, kind } or null. Never trust the
// client-declared Content-Type or filename extension.
function sniffBuffer(buf) {
  if (!buf || buf.length < 4) return null;
  const b = buf;
  const starts = (bytes, off = 0) => bytes.every((v, i) => b[off + i] === v);
  const ascii = (str, off = 0) => b.toString('latin1', off, off + str.length) === str;
  if (starts([0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: '.jpg', kind: 'image' };
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: 'image/png', ext: '.png', kind: 'image' };
  if (ascii('GIF87a') || ascii('GIF89a')) return { mime: 'image/gif', ext: '.gif', kind: 'image' };
  if (ascii('RIFF') && ascii('WEBP', 8)) return { mime: 'image/webp', ext: '.webp', kind: 'image' };
  if (ascii('BM')) return { mime: 'image/bmp', ext: '.bmp', kind: 'image' };
  if (starts([0x49, 0x49, 0x2a, 0x00]) || starts([0x4d, 0x4d, 0x00, 0x2a])) return { mime: 'image/tiff', ext: '.tif', kind: 'image' };
  if (ascii('%PDF-')) return { mime: 'application/pdf', ext: '.pdf', kind: 'document' };
  if (starts([0xd0, 0xcf, 0x11, 0xe0])) return { mime: 'application/msword', ext: '.doc', kind: 'document' };
  if (starts([0x50, 0x4b, 0x03, 0x04])) {
    // ZIP container: DOCX only if it carries Word parts; other zips rejected upstream.
    const head = b.toString('latin1', 0, Math.min(b.length, 65536));
    if (head.includes('word/') || head.includes('[Content_Types].xml')) {
      return { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: '.docx', kind: 'document' };
    }
    return { mime: 'application/zip', ext: '.zip', kind: 'archive' };
  }
  if (b.length > 132 && ascii('DICM', 128)) return { mime: 'application/dicom', ext: '.dcm', kind: 'image' };
  if (ascii('ftyp', 4)) {
    const brand = b.toString('latin1', 8, 12);
    if (brand.startsWith('qt')) return { mime: 'video/quicktime', ext: '.mov', kind: 'video' };
    return { mime: 'video/mp4', ext: '.mp4', kind: 'video' };
  }
  if (starts([0x1a, 0x45, 0xdf, 0xa3])) return { mime: 'video/webm', ext: '.webm', kind: 'video' };
  return null;
}

async function sniffFile(filePath, fsModule) {
  const fs = fsModule || require('fs');
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(65536);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    return sniffBuffer(buf.subarray(0, bytesRead));
  } finally { await fd.close().catch(() => {}); }
}

/* ---------- CSV formula injection ---------- */
function csvSafeCell(value) {
  let s = value == null ? '' : String(value);
  // Neutralise spreadsheet formula execution (=, +, -, @, tab/CR led).
  if (/^[\t\r ]*[=+\-@|%]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s;
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/* ---------- data-URL attachments ---------- */
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/;
function validateDataUrl(value, maxBytes = 5 * 1024 * 1024) {
  if (typeof value !== 'string') return { ok: false, error: 'attachment_not_string' };
  const m = DATA_URL_RE.exec(value.trim());
  if (!m) return { ok: false, error: 'attachment_type_not_allowed' };
  const approxBytes = Math.floor(m[2].length * 3 / 4);
  if (approxBytes > maxBytes) return { ok: false, error: 'attachment_too_large' };
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return { ok: false, error: 'attachment_bad_base64' }; }
  const sniffed = sniffBuffer(buf);
  if (!sniffed || sniffed.mime !== m[1]) return { ok: false, error: 'attachment_content_mismatch' };
  return { ok: true, mime: m[1], bytes: buf.length };
}

// Recursively validate any `dataUrl`/`logoDataUrl`/`signatureDataUrl`
// values inside a JSON payload. Returns error string or null.
function validateDataUrlsDeep(node, opts = {}, depth = 0) {
  if (depth > 12 || node == null || typeof node !== 'object') return null;
  const maxCount = opts.maxCount || 20;
  let count = 0;
  const walk = (n, d) => {
    if (d > 12 || n == null || typeof n !== 'object') return null;
    for (const [k, v] of Object.entries(n)) {
      if (/dataurl$/i.test(k) && v) {
        count++;
        if (count > maxCount) return 'too_many_attachments';
        const max = /logo|signature/i.test(k) ? 512 * 1024 : (opts.maxBytes || 5 * 1024 * 1024);
        const r = validateDataUrl(v, max);
        if (!r.ok) return r.error;
      } else if (v && typeof v === 'object') {
        const e = walk(v, d + 1);
        if (e) return e;
      }
    }
    return null;
  };
  return walk(node, depth);
}

/* ---------- prototype pollution guard ---------- */
const POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function findPoisonKey(node, depth = 0) {
  if (depth > 14 || node == null || typeof node !== 'object') return null;
  for (const [k, v] of Object.entries(node)) {
    if (POISON_KEYS.has(k)) return k;
    if (v && typeof v === 'object') {
      const hit = findPoisonKey(v, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}
function prototypeGuard(req, res, next) {
  for (const src of [req.body, req.query]) {
    if (src && typeof src === 'object') {
      const hit = findPoisonKey(src);
      if (hit) return res.status(400).json({ error: 'invalid_payload', message: 'Disallowed field name.' });
    }
  }
  next();
}

/* ---------- password policy ---------- */
const COMMON_PASSWORDS = new Set([
  'password1234', 'Password1234', 'password123', '123456789012', 'qwerty123456',
  'letmein12345', 'admin1234567', 'labcore12345', 'changeme1234', 'welcome12345',
  'iloveyou1234', 'football1234', 'monkey123456', 'dragon123456', 'sunshine1234',
  'princess1234', 'superman1234', 'trustno11234', 'starwars1234', 'whatever1234'
]);
function passwordProblem(password, staff) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128 ||
      !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
    return 'Use 12–128 characters with uppercase and lowercase letters and at least one number.';
  }
  if (COMMON_PASSWORDS.has(password)) return 'That password is too common. Choose a unique passphrase.';
  const lower = password.toLowerCase();
  if (staff) {
    const emailLocal = String(staff.email || '').split('@')[0].toLowerCase();
    if (emailLocal.length >= 4 && lower.includes(emailLocal)) return 'Password must not contain your email name.';
    const firstName = String(staff.name || '').trim().split(/\s+/)[0].toLowerCase();
    if (firstName.length >= 4 && lower.includes(firstName)) return 'Password must not contain your name.';
  }
  if (/^(.)\1+$/.test(password)) return 'Password is too predictable.';
  return null;
}

/* ---------- backup encryption (AES-256-GCM) ---------- */
// BACKUP_ENCRYPTION_KEY: 32-byte key as base64/hex, or any passphrase
// (>= 16 chars) stretched with scrypt. Envelope: magic + salt + iv + tag + ct.
const BACKUP_MAGIC = Buffer.from('LCBK1');
function backupKey(salt) {
  const raw = process.env.BACKUP_ENCRYPTION_KEY || '';
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const decoded = Buffer.from(raw, 'base64');
    if (decoded.length === 32 && decoded.toString('base64').replace(/=+$/, '') === raw.replace(/=+$/, '')) return decoded;
  } catch (e) { /* fall through to passphrase */ }
  if (raw.length < 16) throw new Error('BACKUP_ENCRYPTION_KEY passphrase must be at least 16 characters (or a 32-byte base64/hex key).');
  return crypto.scryptSync(raw, salt, 32);
}
function backupEncryptionConfigured() { return Boolean(process.env.BACKUP_ENCRYPTION_KEY); }
function encryptBackup(plain) {
  const salt = crypto.randomBytes(16);
  const key = backupKey(salt);
  if (!key) throw new Error('BACKUP_ENCRYPTION_KEY is not configured.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([BACKUP_MAGIC, salt, iv, cipher.getAuthTag(), ct]);
}
function isEncryptedBackup(buf) {
  return Buffer.isBuffer(buf) && buf.length > 5 && buf.subarray(0, 5).equals(BACKUP_MAGIC);
}
function decryptBackup(buf) {
  if (!isEncryptedBackup(buf)) throw new Error('Not an encrypted LabCore backup.');
  const salt = buf.subarray(5, 21);
  const iv = buf.subarray(21, 33);
  const tag = buf.subarray(33, 49);
  const ct = buf.subarray(49);
  const key = backupKey(salt);
  if (!key) throw new Error('BACKUP_ENCRYPTION_KEY is required to restore this backup.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/* ---------- misc ---------- */
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}
function clientIp(req) {
  return String((req && (req.ip || (req.socket && req.socket.remoteAddress))) || '').slice(0, 64);
}

module.exports = {
  sniffBuffer, sniffFile, csvSafeCell,
  validateDataUrl, validateDataUrlsDeep,
  findPoisonKey, prototypeGuard,
  passwordProblem,
  backupEncryptionConfigured, encryptBackup, decryptBackup, isEncryptedBackup,
  timingSafeEqualStr, clientIp
};
