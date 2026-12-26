// utils/seed-catalogue.js
// Seeds the starter catalogue (panels, reference ranges, imaging exams,
// units, prices) into a FRESH install so a new centre can register patients,
// order tests and bill immediately instead of starting from empty screens.
//
// Safety rules:
//   - Per-table / per-price-category empty checks: a table (or price
//     category) that already has ANY rows is left completely untouched, so
//     a configured centre's data is never overwritten or "topped up".
//   - Runs on every startup (like utils/auto-bootstrap.js) and after a
//     factory reset; on a configured database it is a no-op.
//   - Opt out entirely with DISABLE_DEFAULT_CATALOGUE_SEED=true.
//   - Works on SQLite and PostgreSQL (plain INSERTs, ? placeholders).
// Prices seeded here are PLACEHOLDER GHS defaults - see db/default-catalogue.js.
'use strict';

const db = require('../db');
const catalogue = require('../db/default-catalogue');

async function countRows(sql, params) {
  const row = params
    ? await db.prepare(sql).get(...params)
    : await db.prepare(sql).get();
  return Number(row && row.n) || 0;
}

async function seedDefaultCatalogue() {
  if (process.env.DISABLE_DEFAULT_CATALOGUE_SEED === 'true') return { seeded: [] };
  const seeded = [];
  const now = new Date().toISOString();

  const clearCat = require('./clear-catalogue');
  const panelsCleared = await clearCat.isCleared('catalogue_panels_cleared');
  const pricesCleared = await clearCat.isCleared('catalogue_prices_cleared');
  const panelsEmpty = !panelsCleared && await countRows('SELECT COUNT(*) AS n FROM panels') === 0;
  const examsEmpty = await countRows('SELECT COUNT(*) AS n FROM imaging_exams') === 0;
  const unitsEmpty = await countRows('SELECT COUNT(*) AS n FROM units') === 0;
  const priceCategories = [];
  for (const category of Object.keys(catalogue.PRICES)) {
    if (!pricesCleared && await countRows('SELECT COUNT(*) AS n FROM prices WHERE category = ?', [category]) === 0) {
      priceCategories.push(category);
    }
  }
  if (!panelsEmpty && !examsEmpty && !unitsEmpty && priceCategories.length === 0) {
    return { seeded };
  }

  await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    if (panelsEmpty) {
      for (const panel of catalogue.PANELS) {
        await db.prepare(
          'INSERT INTO panels (id, name, code, data_json) VALUES (?, ?, ?, ?)'
        ).run(panel.id, panel.name, panel.code, JSON.stringify(panel));
      }
      // Reference ranges only ever seeded alongside the panels they belong to.
      for (const [panelId, ranges] of Object.entries(catalogue.REFERENCE_RANGES)) {
        await db.prepare(
          'INSERT INTO reference_ranges (panel_id, data_json) VALUES (?, ?)'
        ).run(panelId, JSON.stringify(ranges));
      }
      seeded.push('panels:' + catalogue.PANELS.length);
    }
    if (examsEmpty) {
      let sort = 0;
      for (const exam of catalogue.IMAGING_EXAMS) {
        await db.prepare(
          'INSERT INTO imaging_exams (id, name, modality, body_part, code, active, sort_order, created_at, updated_at) ' +
          'VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)'
        ).run(exam.id, exam.name, exam.modality, exam.bodyPart, exam.code, sort++, now, now);
      }
      seeded.push('imaging_exams:' + catalogue.IMAGING_EXAMS.length);
    }
    if (unitsEmpty) {
      for (const unit of catalogue.UNITS) {
        await db.prepare(
          'INSERT INTO units (id, symbol, name, category) VALUES (?, ?, ?, ?)'
        ).run(unit.id, unit.symbol, unit.name, unit.category);
      }
      seeded.push('units:' + catalogue.UNITS.length);
    }
    for (const category of priceCategories) {
      const entries = Object.entries(catalogue.PRICES[category]);
      for (const [key, value] of entries) {
        await db.prepare(
          'INSERT INTO prices (category, key, data_json) VALUES (?, ?, ?)'
        ).run(category, key, JSON.stringify(value));
      }
      seeded.push('prices.' + category + ':' + entries.length);
    }
    await db.exec('COMMIT');
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (e) { /* already rolled back */ }
    throw error;
  }

  if (seeded.length) {
    console.log('[seed] Starter catalogue seeded (' + seeded.join(', ') + '). ' +
      'Lab/imaging prices are PLACEHOLDER GHS defaults - review them in Price Management before go-live.');
  }
  return { seeded };
}

module.exports = { seedDefaultCatalogue };
