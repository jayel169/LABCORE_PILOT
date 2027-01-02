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
// v8.9.52 tombstones: a price/panel an authorised user deleted or
// cleared must never resurrect via starter-catalogue seeding, stale
// browser price sync, or a stale panel/procedure save carrying the old
// amount. Tombstones live in settings (wiped by factory reset, which
// is a deliberate fresh install). An explicit new price (PUT /prices,
// or a panel/procedure save with a DIFFERENT amount) clears the
// tombstone; re-submitting the exact deleted amount does not.
const PRICE_TOMBSTONE_KEY = 'price_tombstones';
const PANEL_TOMBSTONE_KEY = 'panel_tombstones';
async function loadTombstones(settingKey) {
  try {
    const row = await db.prepare('SELECT value FROM settings WHERE key=?').get(settingKey);
    const parsed = row && row.value ? JSON.parse(row.value) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) { return {}; }
}
async function saveTombstones(settingKey, map) {
  await db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(settingKey, JSON.stringify(map));
}
function priceTombstoneId(category, key) {
  return String(category || '') + ':' + String(key || '').trim().toLowerCase();
}
async function loadPriceTombstones() { return loadTombstones(PRICE_TOMBSTONE_KEY); }
async function priceTombstone(category, key) {
  const map = await loadPriceTombstones();
  return map[priceTombstoneId(category, key)] || null;
}
async function recordPriceTombstones(entries, actor) {
  const list = (entries || []).filter(e => e && e.category && e.key);
  if (!list.length) return 0;
  const map = await loadPriceTombstones();
  const at = new Date().toISOString();
  for (const e of list) {
    map[priceTombstoneId(e.category, e.key)] = {
      category: e.category, key: String(e.key),
      price: e.price != null && Number.isFinite(Number(e.price)) ? Number(e.price) : null,
      at, by: (actor && actor.name) || ''
    };
  }
  await saveTombstones(PRICE_TOMBSTONE_KEY, map);
  return list.length;
}
async function clearPriceTombstone(category, key) {
  const map = await loadPriceTombstones();
  const id = priceTombstoneId(category, key);
  if (!map[id]) return false;
  delete map[id];
  await saveTombstones(PRICE_TOMBSTONE_KEY, map);
  return true;
}
async function loadPanelTombstones() { return loadTombstones(PANEL_TOMBSTONE_KEY); }
async function recordPanelTombstones(entries, actor) {
  const list = (entries || []).filter(e => e && (e.id || e.name));
  if (!list.length) return 0;
  const map = await loadPanelTombstones();
  const at = new Date().toISOString();
  for (const e of list) {
    const rec = { id: e.id || null, name: e.name || null, at, by: (actor && actor.name) || '' };
    if (e.id) map['id:' + String(e.id)] = rec;
    if (e.name) map['name:' + String(e.name).trim().toLowerCase()] = rec;
  }
  await saveTombstones(PANEL_TOMBSTONE_KEY, map);
  return list.length;
}
async function clearPanelTombstone(id, name) {
  const map = await loadPanelTombstones();
  let changed = false;
  for (const k of ['id:' + String(id || ''), 'name:' + String(name || '').trim().toLowerCase()]) {
    if (map[k]) { delete map[k]; changed = true; }
  }
  if (changed) await saveTombstones(PANEL_TOMBSTONE_KEY, map);
  return changed;
}
// Strip the mirrored price from panel records so a cleared/deleted
// lab price cannot ride back in on the next panel save or be read as
// the panel's price. `onlyName` limits it to one panel.
async function stripPanelPrices(onlyName) {
  const rows = await db.prepare('SELECT id, name, data_json FROM panels').all();
  let stripped = 0;
  for (const row of rows) {
    if (onlyName && String(row.name || '').trim().toLowerCase() !==
        String(onlyName).trim().toLowerCase()) continue;
    const panel = parseJson(row.data_json, null);
    if (!panel || panel.price == null) continue;
    delete panel.price;
    await db.prepare('UPDATE panels SET data_json=? WHERE id=?')
      .run(JSON.stringify(panel), row.id);
    stripped++;
  }
  return stripped;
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
  await recordPanelTombstones(rows.map(r => ({ id: r.id, name: r.name })), req.user);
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
  await recordPriceTombstones(rows.map(r => {
    const d = parseJson(r.data_json, {});
    return { category: r.category, key: r.key, price: d.price };
  }), req.user);
  await stripPanelPrices(null).catch(() => 0);
  await setFlag('catalogue_prices_cleared', req.user);
  await writeAudit(req, 'prices.cleared_all', {
    entity: 'prices', entityId: 'all',
    after: { removed, archived },
    note: `Clear all prices: ${removed} removed, ${archived} archived (referenced by existing bills/history)`
  });
  return { ok: true, removed, archived, total: rows.length };
}

module.exports = { clearAllPanels, clearAllPrices, isCleared, referencedTokens,
  loadPriceTombstones, priceTombstone, recordPriceTombstones, clearPriceTombstone,
  priceTombstoneId, loadPanelTombstones, recordPanelTombstones, clearPanelTombstone,
  stripPanelPrices };
