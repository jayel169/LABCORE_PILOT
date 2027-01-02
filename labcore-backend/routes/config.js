// routes/config.js
// Read/write endpoints for panels, reference ranges, units, and imaging exams.
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { requireAuth, requireRole, requireStepUp } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const tatTarget = require('../utils/tat-target');
const { notifyPriceNeeded, applyPanelPricePolicy, upsertPanelPrice, stripTombstonedPanelPrice } = require('../utils/needs-pricing');
const { getConfiguredPrice } = require('../utils/pricing');
const panelImport = require('../utils/panel-import');
const resultValues = require('../utils/result-values');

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
  p.defaultComment = String(p.defaultComment || '').trim().slice(0, 1000);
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
  // Panel price: admin/receptionist or (v8.9.44) Lab Scientist /
  // Lab Manager; anyone else's submitted price is dropped.
  const priceIgnored = applyPanelPricePolicy(req.user, p, existingPanel);
  await stripTombstonedPanelPrice(p);
  try {
    await db.prepare(
      'INSERT INTO panels (id, name, code, data_json) VALUES (?,?,?,?) ' +
      'ON CONFLICT(id) DO UPDATE SET name=excluded.name, code=excluded.code, data_json=excluded.data_json'
    ).run(id, p.name, p.code || '', JSON.stringify(p));
    await writeAudit(req, 'panel.saved', { entity: 'panel', entityId: id, note: p.name });
    await tatTarget.syncPanelTat(req, p.name, tat, existingRow && existingRow.name);
    await upsertPanelPrice(req, p);
    await require('../utils/clear-catalogue').clearPanelTombstone(id, p.name).catch(() => {});
    const configured = await getConfiguredPrice('labTests', p.name);
    const needsPricing = !(configured > 0);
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
    // v8.9.50: deleted panels must not re-seed on restart.
    await require('../utils/clear-catalogue').recordPanelTombstones(
      [{ id: req.params.id, name: existingPanel && existingPanel.name }], req.user).catch(() => {});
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
function validateRangeBlob(data) {
  const problems = [];
  const checkNumeric = (label, nr) => {
    if (!nr) return;
    const num = v => (v == null || v === '' ? null : Number(v));
    const min = num(nr.min), max = num(nr.max);
    const cLow = num(nr.criticalLow), cHigh = num(nr.criticalHigh);
    [['minimum', min], ['maximum', max], ['critical low', cLow], ['critical high', cHigh]]
      .forEach(([name, v]) => {
        if (v != null && !Number.isFinite(v)) problems.push(label + ': ' + name + ' must be a number.');
      });
    if (min != null && max != null && Number.isFinite(min) && Number.isFinite(max) && min > max) {
      problems.push(label + ': minimum (' + min + ') is greater than maximum (' + max + ').');
    }
    if (cLow != null && min != null && Number.isFinite(cLow) && Number.isFinite(min) && cLow > min) {
      problems.push(label + ': critical low should be at or below the minimum.');
    }
    if (cHigh != null && max != null && Number.isFinite(cHigh) && Number.isFinite(max) && cHigh < max) {
      problems.push(label + ': critical high should be at or above the maximum.');
    }
  };
  Object.entries(data || {}).forEach(([ageKey, bySex]) => {
    if (ageKey === '_meta' || !bySex || typeof bySex !== 'object') return;
    Object.entries(bySex).forEach(([sexKey, byAnalyte]) => {
      if (sexKey === '_meta' || !byAnalyte || typeof byAnalyte !== 'object') return;
      Object.entries(byAnalyte).forEach(([analyte, range]) => {
        if (!range || typeof range !== 'object') return;
        // Coded/free-text ranges need NO normal value: all-neutral
        // (pregnancy Positive/Negative) is valid and simply unflagged.
        checkNumeric(analyte, range.numericRange || range);
      });
    });
  });
  return problems;
}

router.put('/reference-ranges/:panelId', requireRole('admin', 'scientist'), async (req, res) => {
  const panelId = req.params.panelId;
  const data = req.body || {};
  const problems = validateRangeBlob(data);
  if (problems.length) {
    return res.status(400).json({ error: 'invalid_ranges', message: problems[0], problems });
  }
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
   TEST PANEL IMPORT (CSV/XLSX parsed in the browser, rows
   validated here; preview writes nothing)
   ========================================================= */
async function existingPanelIndex() {
  const rows = await db.prepare('SELECT id, name, code FROM panels').all();
  return rows.map(r => ({ id: r.id, name: r.name, code: r.code }));
}
function importMode(body) {
  const m = String((body && body.mode) || 'update').toLowerCase();
  return ['create', 'update', 'skip'].includes(m) ? m : 'update';
}
router.get('/panels/import/template', requireRole('admin', 'scientist'), async (req, res) => {
  res.json({ columns: panelImport.COLUMNS, rows: panelImport.TEMPLATE_ROWS });
});
router.post('/panels/import/preview', requireRole('admin', 'scientist'), async (req, res) => {
  const body = req.body || {};
  const plan = panelImport.planImport(body.rows || [], await panelCategories(),
    await existingPanelIndex(), importMode(body));
  res.json({ ok: plan.errors.length === 0, mode: importMode(body),
    errors: plan.errors, warnings: plan.warnings, summary: plan.summary,
    panels: plan.panels.map(p => ({ action: p.action, panelName: p.panelName,
      panelCode: p.panelCode, department: p.department,
      parameterCount: p.parameterCount,
      parameters: p.tests.map(t => t.name) })) });
});
router.post('/panels/import', requireRole('admin', 'scientist'), async (req, res) => {
  const body = req.body || {};
  const mode = importMode(body);
  const cats = await panelCategories();
  let rows = Array.isArray(body.rows) ? body.rows : [];
  let plan = panelImport.planImport(rows, cats, await existingPanelIndex(), mode);
  if (plan.errors.length) {
    if (!body.confirmValidOnly) {
      return res.status(400).json({ error: 'import_has_errors',
        message: plan.errors.length + ' row problem(s) found. Fix them, or confirm importing only the valid rows.',
        errors: plan.errors, warnings: plan.warnings, summary: plan.summary });
    }
    const bad = new Set(plan.errorRows);
    rows = rows.filter((_, i) => !bad.has(i + 2));
    plan = panelImport.planImport(rows, cats, await existingPanelIndex(), mode);
    if (plan.errors.length) {
      return res.status(400).json({ error: 'import_has_errors',
        message: 'Valid rows still have problems: ' + plan.errors[0].message,
        errors: plan.errors, summary: plan.summary });
    }
  }
  const applied = [];
  try {
    for (const planned of plan.panels) {
      if (planned.action === 'skip') { applied.push({ panelCode: planned.panelCode, action: 'skip' }); continue; }
      let panel;
      let panelId = planned.existingId;
      if (planned.action === 'update' && panelId) {
        const row = await db.prepare('SELECT data_json FROM panels WHERE id = ?').get(panelId);
        try { panel = JSON.parse(row.data_json); } catch (e) { panel = {}; }
        const tests = Array.isArray(panel.tests) ? panel.tests.slice() : [];
        planned.tests.forEach(t => {
          const idx = tests.findIndex(x =>
            String(x.code || '').toUpperCase() === t.code ||
            String(x.name || '').toLowerCase() === t.name.toLowerCase());
          if (idx >= 0) tests[idx] = Object.assign({}, tests[idx], t);
          else tests.push(t);
        });
        panel = Object.assign({}, panel, {
          id: panelId, name: planned.panelName, code: planned.panelCode,
          categoryId: planned.categoryId, department: planned.department,
          categoryName: planned.department,
          description: planned.description || panel.description || '',
          defaultComment: planned.defaultComment || panel.defaultComment || '',
          specimenType: planned.specimenType || panel.specimenType || '',
          container: planned.container || panel.container || '',
          tests, status: panel.status || 'active'
        });
      } else {
        panelId = 'pan-' + Date.now().toString(36) + '-' +
          planned.panelCode.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        panel = {
          id: panelId, name: planned.panelName, code: planned.panelCode,
          categoryId: planned.categoryId, department: planned.department,
          categoryName: planned.department, description: planned.description || '', defaultComment: planned.defaultComment || '',
          resultType: planned.tests.every(t => t.resultMode === 'numeric')
            ? 'quantitative' : 'qualitative',
          specimenType: planned.specimenType || '', container: planned.container || '',
          tests: planned.tests, status: 'active'
        };
      }
      if (planned.tatValue != null) {
        const tat = tatTarget.parsePanelTat({ tatValue: planned.tatValue, tatUnit: planned.tatUnit });
        if (!tat.error) { panel.tatHours = tat.hours; panel.tatValue = tat.value; panel.tatUnit = tat.unit; }
      }
      // Price policy: import never sets a price (needs-pricing flow).
      const existingRow = await db.prepare('SELECT data_json FROM panels WHERE id = ?').get(panelId);
      let existingPanel = null;
      try { existingPanel = existingRow ? JSON.parse(existingRow.data_json) : null; } catch (e) {}
      applyPanelPricePolicy(req.user, panel, existingPanel);
      await db.prepare(
        'INSERT INTO panels (id, name, code, data_json) VALUES (?,?,?,?) ' +
        'ON CONFLICT(id) DO UPDATE SET name=excluded.name, code=excluded.code, data_json=excluded.data_json'
      ).run(panelId, panel.name, panel.code || '', JSON.stringify(panel));
      if (panel.tatHours != null) {
        await tatTarget.syncPanelTat(req, panel.name,
          { hours: panel.tatHours, value: panel.tatValue, unit: panel.tatUnit },
          existingPanel && existingPanel.name);
      }
      await upsertPanelPrice(req, panel);
      const configured = await getConfiguredPrice('labTests', panel.name);
      if (!(configured > 0) && !(Number(panel.price) > 0)) {
        await notifyPriceNeeded(req, { kind: 'lab_panel', name: panel.name,
          category: 'labTests', entityId: panelId });
      }
      // Merge ranges (imported age/sex analytes replace same keys only).
      if (planned.ranges && Object.keys(planned.ranges).length) {
        const rangeRow = await db.prepare(
          'SELECT data_json FROM reference_ranges WHERE panel_id = ?').get(panelId);
        let blob = {};
        try { blob = rangeRow ? JSON.parse(rangeRow.data_json) : {}; } catch (e) {}
        Object.entries(planned.ranges).forEach(([ageKey, bySex]) => {
          if (!blob[ageKey]) blob[ageKey] = {};
          if (bySex._meta) blob[ageKey]._meta = bySex._meta;
          Object.entries(bySex).forEach(([sexKey, byAnalyte]) => {
            if (sexKey === '_meta') return;
            if (!blob[ageKey][sexKey]) blob[ageKey][sexKey] = {};
            Object.assign(blob[ageKey][sexKey], byAnalyte);
          });
        });
        await db.prepare(
          'INSERT INTO reference_ranges (panel_id, data_json) VALUES (?,?) ' +
          'ON CONFLICT(panel_id) DO UPDATE SET data_json=excluded.data_json'
        ).run(panelId, JSON.stringify(blob));
      }
      await writeAudit(req, 'panel.imported', { entity: 'panel', entityId: panelId,
        note: planned.action + ' via import: ' + planned.panelName +
          ' (' + planned.parameterCount + ' parameter(s))' });
      applied.push({ panelCode: planned.panelCode, panelId, action: planned.action,
        parameterCount: planned.parameterCount });
    }
  } catch (e) {
    console.error('[config] panel import failed:', e);
    return res.status(500).json({ error: 'import_failed',
      message: 'Import stopped: ' + e.message, applied });
  }
  res.json({ ok: true, mode, applied, summary: plan.summary, warnings: plan.warnings });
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
/* v8.9.49 specimen catalogue: sample types + containers are a
   server-persisted facility catalogue (Jacob: fixed lists too limited).
   Comprehensive Ghana diagnostic defaults + custom entries; duplicates
   blocked by (kind, name_key); deactivating never breaks old panels. */
const SPECIMEN_DEFAULTS = {
  sample: ['Whole Blood','Serum','Plasma','Citrated Blood','EDTA Blood','Fluoride Blood',
    'Urine','Random Urine','Early Morning Urine','24-Hour Urine','Stool','Sputum','Swab',
    'Throat Swab','Nasal Swab','Nasopharyngeal Swab','Wound Swab','High Vaginal Swab',
    'Endocervical Swab','Urethral Swab','CSF','Pleural Fluid','Ascitic Fluid','Synovial Fluid',
    'Pericardial Fluid','Semen','Blood Culture','Bone Marrow','Tissue','Skin Scraping',
    'Nail Clipping','Hair','Saliva','Breast Milk','Amniotic Fluid','Cord Blood','Capillary Blood'],
  container: ['EDTA Tube','SST Tube','Plain Tube','Serum Separator Tube','Fluoride Oxalate Tube',
    'Citrate Tube','Heparin Tube','Lithium Heparin Tube','ESR Tube','Blood Culture Bottle',
    'Aerobic Blood Culture Bottle','Anaerobic Blood Culture Bottle','Paediatric Blood Culture Bottle',
    'Sterile Universal Container','Urine Container','Stool Container','Sputum Container',
    'Swab Transport Medium','Amies Transport Medium','Viral Transport Medium','CSF Tube',
    'Plain Sterile Bottle','Formalin Pot','Histology Pot','Semen Container','Capillary Tube',
    'Microtainer EDTA','Microtainer SST','Slide','Dry Swab','Charcoal Swab']
};
function specimenNameKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
async function specimenCatalogue() {
  const rows = await db.prepare('SELECT * FROM specimen_catalogue ORDER BY kind, name').all()
    .catch(() => []);
  const byKey = new Map(rows.map(r => [r.kind + ':' + r.name_key, r]));
  const out = { sample: [], container: [] };
  for (const kind of ['sample', 'container']) {
    for (const name of SPECIMEN_DEFAULTS[kind]) {
      const saved = byKey.get(kind + ':' + specimenNameKey(name));
      out[kind].push(saved ? catalogueRow(saved)
        : { id: null, kind, name, code: '', description: '', colour: '', additive: '',
            active: true, custom: false });
      if (saved) byKey.delete(kind + ':' + specimenNameKey(name));
    }
  }
  for (const r of byKey.values()) if (out[r.kind]) out[r.kind].push(catalogueRow(r));
  // Existing panel values are preserved/imported into the list.
  try {
    const panels = await db.prepare('SELECT data_json FROM panels').all();
    const seen = { sample: new Set(out.sample.map(x => specimenNameKey(x.name))),
                   container: new Set(out.container.map(x => specimenNameKey(x.name))) };
    for (const row of panels) {
      let p; try { p = JSON.parse(row.data_json); } catch (e) { continue; }
      for (const [kind, value] of [['sample', p.specimenType], ['container', p.container]]) {
        const name = String(value || '').trim();
        if (name && !seen[kind].has(specimenNameKey(name))) {
          seen[kind].add(specimenNameKey(name));
          out[kind].push({ id: null, kind, name, code: '', description: 'From existing panel',
            colour: '', additive: '', active: true, custom: false });
        }
      }
    }
  } catch (e) {}
  return out;
}
function catalogueRow(r) {
  return { id: r.id, kind: r.kind, name: r.name, code: r.code || '',
    description: r.description || '', colour: r.colour || '', additive: r.additive || '',
    active: r.active !== 0 && r.active !== false, custom: true };
}
router.get('/specimen-catalogue', async (req, res) => {
  res.json(await specimenCatalogue());
});
router.post('/specimen-catalogue', requireRole('admin', 'scientist', 'lab_manager'), async (req, res) => {
  const b = req.body || {};
  const kind = b.kind === 'container' ? 'container' : b.kind === 'sample' ? 'sample' : null;
  const name = String(b.name || '').trim().slice(0, 120);
  if (!kind || !name) return res.status(400).json({ error: 'invalid_entry',
    message: 'Choose sample type or container and enter a name.' });
  const key = specimenNameKey(name);
  const catalogue = await specimenCatalogue();
  if (catalogue[kind].some(x => specimenNameKey(x.name) === key)) {
    return res.status(409).json({ error: 'duplicate_entry',
      message: '"' + name + '" already exists in the ' +
        (kind === 'sample' ? 'sample types' : 'containers') + ' list.' });
  }
  const id = 'SPEC-' + crypto.randomUUID().slice(0, 12);
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO specimen_catalogue
    (id,kind,name,name_key,code,description,colour,additive,active,created_by,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,1,?,?,?)`).run(id, kind, name, key,
    String(b.code || '').slice(0, 40), String(b.description || '').slice(0, 300),
    String(b.colour || '').slice(0, 40), String(b.additive || '').slice(0, 80),
    req.user.name || '', now, now);
  await writeAudit(req, 'specimen_catalogue.created', { entity: 'specimen-catalogue',
    entityId: id, note: kind + ': ' + name });
  res.json({ ok: true, entry: { id, kind, name, active: true, custom: true },
    catalogue: await specimenCatalogue() });
});
router.put('/specimen-catalogue/:id', requireRole('admin', 'scientist', 'lab_manager'), async (req, res) => {
  const b = req.body || {};
  const row = await db.prepare('SELECT * FROM specimen_catalogue WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found',
    message: 'That catalogue entry was not found. Built-in defaults cannot be edited, but custom entries can.' });
  const name = b.name != null ? String(b.name).trim().slice(0, 120) : row.name;
  if (!name) return res.status(400).json({ error: 'invalid_entry', message: 'Name cannot be empty.' });
  const key = specimenNameKey(name);
  const clash = await db.prepare(
    'SELECT id FROM specimen_catalogue WHERE kind=? AND name_key=? AND id<>?')
    .get(row.kind, key, row.id);
  if (clash) return res.status(409).json({ error: 'duplicate_entry',
    message: '"' + name + '" already exists.' });
  await db.prepare(`UPDATE specimen_catalogue SET name=?, name_key=?, code=?, description=?,
    colour=?, additive=?, active=?, updated_at=? WHERE id=?`).run(name, key,
    b.code != null ? String(b.code).slice(0, 40) : row.code,
    b.description != null ? String(b.description).slice(0, 300) : row.description,
    b.colour != null ? String(b.colour).slice(0, 40) : row.colour,
    b.additive != null ? String(b.additive).slice(0, 80) : row.additive,
    b.active == null ? row.active : (b.active ? 1 : 0),
    new Date().toISOString(), row.id);
  await writeAudit(req, 'specimen_catalogue.updated', { entity: 'specimen-catalogue',
    entityId: row.id, note: row.kind + ': ' + name +
      (b.active === false ? ' (deactivated)' : b.active === true ? ' (reactivated)' : '') });
  res.json({ ok: true, catalogue: await specimenCatalogue() });
});
