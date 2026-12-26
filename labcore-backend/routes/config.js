// routes/config.js
// Read/write endpoints for panels, reference ranges, units, and imaging exams.
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const tatTarget = require('../utils/tat-target');
const { notifyPriceNeeded, applyPanelPricePolicy, upsertPanelPrice } = require('../utils/needs-pricing');
const { getConfiguredPrice } = require('../utils/pricing');

const router = express.Router();
router.use(requireAuth);

/* =========================================================
   PANELS
   ========================================================= */

/** GET /api/config/panels — list all */
const DEFAULT_CATEGORIES = [
  ['cat-1','Hematology'],['cat-2','Clinical Chemistry'],['cat-3','Microbiology'],
  ['cat-4','Immunology & Serology'],['cat-5','Endocrinology'],['cat-6','Coagulation'],
  ['cat-7','Urinalysis'],['cat-8','Parasitology'],['cat-9','Blood Bank'],['cat-10','Molecular Diagnostics']
].map(([id,name]) => ({ id, name, description:'', icon:'📋', status:'active' }));
async function panelCategories() {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key='panel_categories'").get();
    const saved = row && JSON.parse(row.value);
    if (Array.isArray(saved) && saved.length) {
      const byId = new Map(DEFAULT_CATEGORIES.map(c=>[c.id,{...c}]));
      saved.forEach(c=>{ if(c&&c.id&&c.name) byId.set(String(c.id),{id:String(c.id),name:String(c.name).slice(0,120),description:String(c.description||'').slice(0,500),icon:String(c.icon||'📋').slice(0,8),status:c.status==='inactive'?'inactive':'active'}); });
      return [...byId.values()];
    }
  } catch(e) {}
  return DEFAULT_CATEGORIES.map(c=>({...c}));
}
router.get('/categories', async (req,res)=>{ res.json(await panelCategories()); });
router.put('/categories', requireRole('admin','scientist'), async (req,res)=>{
  const list = Array.isArray(req.body) ? req.body : req.body && req.body.categories;
  if (!Array.isArray(list) || list.length>200) return res.status(400).json({error:'invalid_categories',message:'Send a list of panel departments.'});
  const clean=[]; const seen=new Set();
  for (const c of list) {
    if(!c||!c.id||!String(c.name||'').trim()) return res.status(400).json({error:'invalid_category',message:'Every department needs an id and name.'});
    const id=String(c.id).slice(0,80); if(seen.has(id)) continue; seen.add(id);
    clean.push({id,name:String(c.name).trim().slice(0,120),description:String(c.description||'').slice(0,500),icon:String(c.icon||'📋').slice(0,8),status:c.status==='inactive'?'inactive':'active'});
  }
  await db.prepare("INSERT INTO settings (key,value) VALUES ('panel_categories',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(clean));
  await writeAudit(req,'panel_categories.saved',{entity:'panel-categories',entityId:'panel_categories',note:clean.length+' departments'});
  res.json({ok:true,categories:await panelCategories()});
});
router.post('/panels/clear-all', requireRole('admin'), requireStepUp, async (req, res) => {
  if (String((req.body||{}).confirm||'') !== 'CLEAR PANELS') {
    return res.status(400).json({ error:'confirm_required', message:'Type CLEAR PANELS to confirm clearing every test panel.' });
  }
  res.json(await require('../utils/clear-catalogue').clearAllPanels(req));
});
router.get('/panels', async (req, res) => {
  const rows = await db.prepare('SELECT * FROM panels ORDER BY name ASC').all();
  const cats = await panelCategories();
  const catName = Object.fromEntries(cats.map(c=>[c.id,c.name]));
  res.json(rows.map(function (r) {
    let panel; try { panel = JSON.parse(r.data_json); } catch (e) { panel = { id: r.id, name: r.name, code: r.code }; }
    panel.id = panel.id || r.id; panel.name = panel.name || r.name; panel.code = panel.code || r.code;
    panel.department = panel.department || catName[panel.categoryId] || 'Laboratory';
    panel.categoryName = catName[panel.categoryId] || panel.department;
    panel.status = panel.status || 'active';
    panel.tests = Array.isArray(panel.tests) ? panel.tests : [];
    return panel;
  }).filter(panel => req.query.includeArchived === '1' || panel.status !== 'archived'));
});

/** PUT /api/config/panels/:id — upsert one */
router.put('/panels/:id', requireRole('admin', 'scientist'), async (req, res) => {
  const id = req.params.id;
  const p = req.body || {};
  if (!p.name) return res.status(400).json({ error: 'name is required' });
  const tat = tatTarget.parsePanelTat(p);
  if (tat.error) return res.status(400).json({ error: 'invalid_tat', message: tat.error });
  p.tatHours = tat.hours; p.tatValue = tat.value; p.tatUnit = tat.unit;
  const cats = await panelCategories(); const cat = cats.find(c=>c.id===p.categoryId);
  p.department = cat ? cat.name : (p.department || 'Laboratory'); p.categoryName = p.department; p.status = p.status || 'active';

  // Guard the UNIQUE(code) constraint up front so the client gets a clean
  // 409 instead of a raw 500 save_failed.
  if (p.code) {
    const clash = await db.prepare(
      'SELECT id FROM panels WHERE code = ? AND id != ?'
    ).get(p.code, id);
    if (clash) {
      return res.status(409).json({
        error: 'code_taken',
        message: 'Panel code "' + p.code + '" is already used by another panel (' + clash.id + ').'
      });
    }
  }

  const existingRow = await db.prepare('SELECT name, data_json FROM panels WHERE id = ?').get(id);
  let existingPanel = null;
  try { existingPanel = existingRow ? JSON.parse(existingRow.data_json) : null; } catch (e) {}
  // v8.9.8: panel price written only by admin/receptionist; a
  // scientist's submitted price is dropped (existing preserved).
  const priceIgnored = applyPanelPricePolicy(req.user, p, existingPanel);
  try {
    await db.prepare(
      'INSERT INTO panels (id, name, code, data_json) VALUES (?,?,?,?) ' +
      'ON CONFLICT(id) DO UPDATE SET name=excluded.name, code=excluded.code, data_json=excluded.data_json'
    ).run(id, p.name, p.code || '', JSON.stringify(p));
    await writeAudit(req, 'panel.saved', { entity: 'panel', entityId: id, note: p.name });
    await tatTarget.syncPanelTat(req, p.name, tat, existingRow && existingRow.name);
    await upsertPanelPrice(req, p);
    const configured = await getConfiguredPrice('labTests', p.name);
    const panelPrice = p.price != null && p.price !== '' ? Number(p.price) : null;
    const needsPricing = !(configured > 0) && !(panelPrice > 0);
    if (needsPricing) {
      await notifyPriceNeeded(req, {
        kind: 'lab_panel', name: p.name, category: 'labTests', entityId: id
      });
    }
    res.json({ ok: true, tatHours: tat.hours, needsPricing, priceIgnored });
  } catch (e) {
    console.error('[config] panel save failed:', e);
    res.status(500).json({ error: 'save_failed', message: e.message });
  }
});

/** DELETE /api/config/panels/:id */
router.delete('/panels/:id', requireRole('admin', 'scientist'), async (req, res) => {
  try {
    const existingPanel = await db.prepare('SELECT name FROM panels WHERE id = ?').get(req.params.id);
    await db.prepare('DELETE FROM panels WHERE id = ?').run(req.params.id);
    if (existingPanel) await tatTarget.removePanelTat(req, existingPanel.name);
    await writeAudit(req, 'panel.deleted', { entity: 'panel', entityId: req.params.id, note: 'Deleted' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'delete_failed', message: e.message });
  }
});

/* =========================================================
   REFERENCE RANGES (one blob per panel)
   ========================================================= */

/** GET /api/config/reference-ranges — all panels' ranges in one map */
router.get('/reference-ranges', async (req, res) => {
  const rows = await db.prepare('SELECT * FROM reference_ranges').all();
  const out = {};
  rows.forEach(function (r) {
    try { out[r.panel_id] = JSON.parse(r.data_json); } catch (e) {}
  });
  res.json(out);
});

/** GET /api/config/reference-ranges/:panelId */
router.get('/reference-ranges/:panelId', async (req, res) => {
  const row = await db.prepare('SELECT * FROM reference_ranges WHERE panel_id = ?').get(req.params.panelId);
  if (!row) return res.json({});
  try { res.json(JSON.parse(row.data_json)); }
  catch (e) { res.json({}); }
});

/** PUT /api/config/reference-ranges/:panelId — replace the whole blob */
router.put('/reference-ranges/:panelId', requireRole('admin', 'scientist'), async (req, res) => {
  const panelId = req.params.panelId;
  const data = req.body || {};
  try {
    await db.prepare(
      'INSERT INTO reference_ranges (panel_id, data_json) VALUES (?,?) ' +
      'ON CONFLICT(panel_id) DO UPDATE SET data_json=excluded.data_json'
    ).run(panelId, JSON.stringify(data));
    await writeAudit(req, 'ranges.saved', { entity: 'reference-ranges', entityId: panelId, note: 'Ranges updated' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'save_failed', message: e.message });
  }
});

/* =========================================================
   UNITS
   ========================================================= */

/** GET /api/config/units */
router.get('/units', async (req, res) => {
  const rows = await db.prepare('SELECT * FROM units ORDER BY symbol ASC').all();
  res.json(rows.map(function (r) {
    return { id: r.id, symbol: r.symbol, name: r.name, category: r.category };
  }));
});

/** POST /api/config/units — create */
router.post('/units', requireRole('admin', 'scientist'), async (req, res) => {
  const u = req.body || {};
  if (!u.symbol || !u.name) return res.status(400).json({ error: 'symbol and name required' });

  // Guard UNIQUE(symbol). Skip if the incoming id already owns this symbol
  // (upsert on the same row is fine).
  const incomingId = u.id || null;
  let clash;
  if (incomingId) {
    clash = await db.prepare('SELECT id FROM units WHERE symbol = ? AND id != ?')
      .get(u.symbol, incomingId);
  } else {
    clash = await db.prepare('SELECT id FROM units WHERE symbol = ?').get(u.symbol);
  }
  if (clash) {
    return res.status(409).json({
      error: 'symbol_taken',
      message: 'Unit symbol "' + u.symbol + '" is already used by another unit (' + clash.id + ').'
    });
  }

  try {
    const id = u.id || ('unit-' + Date.now().toString(36));
    await db.prepare(
      'INSERT INTO units (id, symbol, name, category) VALUES (?,?,?,?) ' +
      'ON CONFLICT(id) DO UPDATE SET symbol=excluded.symbol, name=excluded.name, category=excluded.category'
    ).run(id, u.symbol, u.name, u.category || 'Other');
    await writeAudit(req, 'unit.saved', { entity: 'unit', entityId: id, note: u.symbol });
    res.json({ ok: true, id: id });
  } catch (e) {
    res.status(500).json({ error: 'save_failed', message: e.message });
  }
});

/** DELETE /api/config/units/:id */
router.delete('/units/:id', requireRole('admin'), async (req, res) => {
  try {
    await db.prepare('DELETE FROM units WHERE id = ?').run(req.params.id);
    await writeAudit(req, 'unit.deleted', { entity: 'unit', entityId: req.params.id, note: 'Deleted' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'delete_failed', message: e.message });
  }
});

module.exports = router;