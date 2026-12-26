// Encrypted messaging secrets (v8.8): Gmail App Password, WhatsApp Cloud
// API token/phone-number-id/app secret. Stored AES-256-GCM encrypted in
// the settings table, key derived from BACKUP_ENCRYPTION_KEY (preferred)
// or JWT_SECRET. Values are never returned to the browser, never logged,
// never audit-logged (only "changed" events). Env vars still take
// precedence when set, for server-managed deployments.
'use strict';
const crypto = require('crypto');
const db = require('../db');
const KEY_NAME = 'messaging_secrets_enc';
function key() {
  const material = process.env.BACKUP_ENCRYPTION_KEY || process.env.JWT_SECRET || '';
  if (!material) return null;
  return crypto.createHash('sha256').update('labcore-messaging-secrets:' + material).digest();
}
async function readAll() {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY_NAME);
  if (!row || !row.value) return {};
  try {
    const blob = JSON.parse(row.value);
    const k = key(); if (!k) return {};
    const decipher = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(blob.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8')) || {};
  } catch (e) { return {}; }
}
async function writeAll(secrets) {
  const k = key();
  if (!k) throw new Error('Server encryption key is not configured (BACKUP_ENCRYPTION_KEY/JWT_SECRET).');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  const blob = JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(KEY_NAME, blob);
}
// partial: {name: value|null} — empty string/null clears, undefined keeps.
async function setSecrets(partial) {
  const current = await readAll();
  const changed = [];
  for (const [name, value] of Object.entries(partial || {})) {
    if (value === undefined) continue;
    if (value === null || String(value).trim() === '') {
      if (current[name]) { delete current[name]; changed.push(name); }
    } else {
      current[name] = String(value).trim(); changed.push(name);
    }
  }
  if (changed.length) await writeAll(current);
  return changed;
}
async function getSecret(name, envName) {
  if (envName && process.env[envName]) return process.env[envName];
  const all = await readAll();
  return all[name] || '';
}
async function secretStatus(names) {
  const all = await readAll();
  const out = {};
  for (const [name, envName] of Object.entries(names)) {
    out[name] = !!(all[name] || (envName && process.env[envName]));
    out[name + 'Source'] = envName && process.env[envName] ? 'env' : (all[name] ? 'settings' : null);
  }
  return out;
}
module.exports = { setSecrets, getSecret, secretStatus };
