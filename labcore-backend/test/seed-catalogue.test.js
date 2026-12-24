const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const databasePath = path.join(os.tmpdir(), `labcore-seed-${process.pid}.sqlite`);
delete process.env.DATABASE_URL;
process.env.DB_PATH = databasePath;
const db = require('../db');
const { seedDefaultCatalogue } = require('../utils/seed-catalogue');
const { getConfiguredPrice } = require('../utils/pricing');
const catalogue = require('../db/default-catalogue');

async function count(table, where, params) {
  const row = await db.prepare(
    'SELECT COUNT(*) AS n FROM ' + table + (where ? ' WHERE ' + where : '')
  ).get(...(params || []));
  return Number(row.n);
}

test('starter catalogue seeds a fresh install, is idempotent, and never overwrites configuration', async () => {
  try {
    await db.ready;

    // Opt-out: nothing seeded while disabled.
    process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';
    assert.deepEqual((await seedDefaultCatalogue()).seeded, []);
    assert.equal(await count('panels'), 0);
    delete process.env.DISABLE_DEFAULT_CATALOGUE_SEED;

    // Fresh install: full catalogue appears.
    const first = await seedDefaultCatalogue();
    assert.ok(first.seeded.length >= 5, first.seeded.join(','));
    assert.equal(await count('panels'), catalogue.PANELS.length);
    assert.equal(await count('imaging_exams'), catalogue.IMAGING_EXAMS.length);
    assert.equal(await count('units'), catalogue.UNITS.length);
    assert.equal(await count('reference_ranges'), Object.keys(catalogue.REFERENCE_RANGES).length);
    for (const category of Object.keys(catalogue.PRICES)) {
      assert.equal(
        await count('prices', 'category = ?', [category]),
        Object.keys(catalogue.PRICES[category]).length,
        category
      );
    }

    // Seeded panels are billable: price resolves by exact panel name, > 0.
    for (const panel of catalogue.PANELS) {
      const price = await getConfiguredPrice('labTests', panel.name);
      assert.ok(price > 0, panel.name + ' price');
    }
    for (const exam of catalogue.IMAGING_EXAMS) {
      const price = await getConfiguredPrice('imaging', exam.name);
      assert.ok(price > 0, exam.name + ' price');
    }
    // Panels/exam added 2026-12-23 from Jacob's real request list.
    for (const name of ['Malaria RDT', 'Stool R/E', 'H. pylori']) {
      assert.ok(catalogue.PANELS.some(panel => panel.name === name), name + ' panel seeded');
    }
    assert.ok(catalogue.IMAGING_EXAMS.some(exam => exam.name === 'Abdominopelvic Ultrasound'),
      'Abdominopelvic Ultrasound seeded');
    assert.equal(await getConfiguredPrice('labTests', 'Malaria RDT'), 30);
    assert.equal(await getConfiguredPrice('labTests', 'Stool R/E'), 40);
    assert.equal(await getConfiguredPrice('labTests', 'H. pylori'), 80);
    assert.equal(await getConfiguredPrice('imaging', 'Abdominopelvic Ultrasound'), 200);

    // Placeholder flag is present so the UI/docs can warn about review.
    const fbc = await db.prepare(
      "SELECT data_json FROM prices WHERE category = 'labTests' AND key = 'Full Blood Count (FBC)'"
    ).get();
    assert.equal(JSON.parse(fbc.data_json).placeholder, true);
    assert.equal(JSON.parse(fbc.data_json).currency, 'GHS');

    // Reboot: no duplicates, nothing re-seeded.
    assert.deepEqual((await seedDefaultCatalogue()).seeded, []);
    assert.equal(await count('panels'), catalogue.PANELS.length);

    // Configured centre: admin edits survive further seeding runs.
    await db.prepare(
      "UPDATE prices SET data_json = ? WHERE category = 'labTests' AND key = 'Full Blood Count (FBC)'"
    ).run(JSON.stringify({ price: 999, code: 'FBC', category: 'cat-1', name: 'Full Blood Count (FBC)' }));
    assert.deepEqual((await seedDefaultCatalogue()).seeded, []);
    assert.equal(await getConfiguredPrice('labTests', 'Full Blood Count (FBC)'), 999);

    // Per-table independence: emptying one table reseeds only that table.
    await db.prepare('DELETE FROM units').run();
    const partial = await seedDefaultCatalogue();
    assert.deepEqual(partial.seeded, ['units:' + catalogue.UNITS.length]);
    assert.equal(await count('panels'), catalogue.PANELS.length);
    assert.equal(await getConfiguredPrice('labTests', 'Full Blood Count (FBC)'), 999);
  } finally {
    delete process.env.DISABLE_DEFAULT_CATALOGUE_SEED;
    await db.close();
    for (const suffix of ['', '-shm', '-wal']) {
      try { fs.unlinkSync(databasePath + suffix); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
});
