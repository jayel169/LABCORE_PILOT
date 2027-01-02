// v8.9.49 (Jacob): A5 is the facility default receipt size.
//
// This is a one-time upgrade migration, not a startup reset. The marker
// lives inside the facility settings JSON. Once it exists, an admin may
// change the default to A4/A6/thermal/custom in Settings and that later
// choice survives restarts and deploys.
'use strict';

const db = require('../db');
const { writeAudit } = require('./audit');

const RECEIPT_DEFAULT_MARKER = '8.9.49-a5';
const RECEIPT_DEFAULT_PAPER = 'a5';

async function migrateReceiptDefaultToA5() {
  let before = null;
  let after = null;

  await db.exec(db.postgres ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const row = await db.prepare(
      "SELECT value FROM settings WHERE key = 'facility'"
    ).get();
    let settings = {};
    if (row && row.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          settings = parsed;
        }
      } catch (e) {
        // Facility settings were already unreadable; replace only with the
        // receipt default + marker rather than guessing other settings.
        settings = {};
      }
    }

    if (settings.receiptPaperDefaultVersion === RECEIPT_DEFAULT_MARKER) {
      await db.exec('COMMIT');
      return { migrated: false, paper: settings.receiptPaper || RECEIPT_DEFAULT_PAPER };
    }

    before = {
      receiptPaper: settings.receiptPaper || null,
      receiptWidth: settings.receiptWidth || null,
      receiptHeight: settings.receiptHeight || null,
      receiptPaperDefaultVersion: settings.receiptPaperDefaultVersion || null
    };
    settings.receiptPaper = RECEIPT_DEFAULT_PAPER;
    settings.receiptWidth = '148mm';
    settings.receiptHeight = '210mm';
    settings.receiptPaperDefaultVersion = RECEIPT_DEFAULT_MARKER;
    after = {
      receiptPaper: settings.receiptPaper,
      receiptWidth: settings.receiptWidth,
      receiptHeight: settings.receiptHeight,
      receiptPaperDefaultVersion: settings.receiptPaperDefaultVersion
    };

    await db.prepare(`
      INSERT INTO settings (key, value) VALUES ('facility', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(settings));
    await db.exec('COMMIT');
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (e) {}
    throw error;
  }

  await writeAudit(
    { name: 'LabCore migration', role: 'system' },
    'settings.receipt_default_migrated',
    {
      entity: 'facility-settings',
      before,
      after,
      note: 'v8.9.49 one-time migration: facility default receipt paper set to A5 ' +
        '(148 × 210mm) as chosen by Jacob. Later admin changes in Settings persist.'
    }
  );
  return { migrated: true, paper: RECEIPT_DEFAULT_PAPER };
}

module.exports = {
  RECEIPT_DEFAULT_MARKER,
  RECEIPT_DEFAULT_PAPER,
  migrateReceiptDefaultToA5
};
