// utils/clear-catalogue.js — v8.8 admin clear-all for panels & prices.
// Jacob wants the remaining seeded panels/prices cleared so he enters his
// own. Referenced items are ARCHIVED (hidden, history intact), never
// hard-deleted; unreferenced items are removed. A settings flag stops
// the starter catalogue re-seeding cleared items on restart.
'use strict';
const db = require('../db');
const { writeAudit } = require('./audit');

function parseJson(s, fb) { try { return JSON.parse(s || ''); } catch (e) { return fb; } }
async function setFlag(key, actor) {
  const value = JSON.stringify({ clearedAt: new Date().toISOString(), by: actor && actor.name || '' });
  await db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, value);
}
async function isCleared(key) {
  try {
    const row = await db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return Boolean(row && row.value);
  } catch (e) { return false; }
}

// Names/codes/keys referenced by existing orders or encounter billing.
async function referencedTokens() {
  const tokens = new Set();
  const add = v => { if (v != null && String(v).trim()) tokens.add(String(v).trim().toLowerCase()); };
  try {
    const orders = await db.prepare('SELECT item, data_json FROM orders').all();
    orders.forEach(o => {
      add(o.item);
      const d = parseJson(o.data_json, {});
      [d.panelId, d.panelCode, d.panelName, d.item, d.testName, d.chargeKey].forEach(add);
    });
  } catch (e) {}
  try {
    const encs = await db.prepare('SELECT data_json FROM encounters').all();
    encs.forEach(r => {
      const enc = parseJson(r.data_json, {});
      (enc.billing || []).forEach(l => { if (l) [l.item, l.name, l.chargeKey, l.panelId, l.code].forEach(add); });
      (enc.tests || enc.selectedTests || []).forEach(t => {
        if (typeof t === 'string') add(t); else if (t) [t.name, t.item, t.panelId, t.code].forEach(add);
      });
    });
  } catch (e) {}
  return tokens;
}

async function clearAllPanels(req) {
  const tokens = await referencedTokens();
  const rows = await db.prepare('SELECT * FROM panels').all();
  let removed = 0, archived = 0;
  const now = new Date().toISOString();
  await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const panel = parseJson(row.data_json, { id: row.id, name: row.name, code: row.code });
      if (panel.status === 'archived') continue;
      const referenced = [row.id, row.name, row.code, panel.name, panel.code]
        .some(v => v && tokens.has(String(v).trim().toLowerCase()));
      if (referenced) {
        panel.status = 'archived'; panel.archivedAt = now; panel.archivedBy = req.user.name;
        await db.prepare('UPDATE panels SET data_json=? WHERE id=?').run(JSON.stringify(panel), row.id);
        archived++;
      } else {
        await db.prepare('DELETE FROM panels WHERE id=?').run(row.id);
        await db.prepare('DELETE FROM reference_ranges WHERE panel_id=?').run(row.id);
        if (row.name) await db.prepare('DELETE FROM tat_targets WHERE LOWER(panel)=LOWER(?)').run(row.name);
        removed++;
      }
    }
    await db.exec('COMMIT');
  } catch (e) { try { await db.exec('ROLLBACK'); } catch (_) {} throw e; }
  await setFlag('catalogue_panels_cleared', req.user);
  await writeAudit(req, 'panels.cleared_all', {
    entity: 'panels', entityId: 'all',
    after: { removed, archived },
    note: `Clear all panels: ${removed} removed, ${archived} archived (referenced by existing orders/history)`
  });
  return { ok: true, removed, archived, total: rows.length };
}

async function clearAllPrices(req) {
  const tokens = await referencedTokens();
  const rows = await db.prepare('SELECT * FROM prices').all();
  let removed = 0, archived = 0;
  const now = new Date().toISOString();
  await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const data = parseJson(row.data_json, {});
      if (data.archived) continue;
      const referenced = [row.key, data.name, data.label, data.code]
        .some(v => v && tokens.has(String(v).trim().toLowerCase()));
      if (referenced) {
        data.archived = true; data.archivedAt = now; data.archivedBy = req.user.name;
        await db.prepare('UPDATE prices SET data_json=? WHERE category=? AND key=?')
          .run(JSON.stringify(data), row.category, row.key);
        archived++;
      } else {
        await db.prepare('DELETE FROM prices WHERE category=? AND key=?').run(row.category, row.key);
        removed++;
      }
    }
    await db.exec('COMMIT');
  } catch (e) { try { await db.exec('ROLLBACK'); } catch (_) {} throw e; }
  await setFlag('catalogue_prices_cleared', req.user);
  await writeAudit(req, 'prices.cleared_all', {
    entity: 'prices', entityId: 'all',
    after: { removed, archived },
    note: `Clear all prices: ${removed} removed, ${archived} archived (referenced by existing bills/history)`
  });
  return { ok: true, removed, archived, total: rows.length };
}

module.exports = { clearAllPanels, clearAllPrices, isCleared, referencedTokens };
