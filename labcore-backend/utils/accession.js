// utils/accession.js
// Per-study imaging accession numbers.
//
// Format comes from Settings -> ID formats -> "Imaging accession"
// (facility settings idFormats.accession), defaulting to
// IMG-{YYYY}{MM}{DD}-{seq:4} with a daily counter.
//
// v8.9.6: allocation is the model for all server-allocated IDs — a
// monotonic sequence in id_sequences (utils/reserved-ids.js) plus a
// permanent reservation in reserved_ids. A cancelled/deleted study's
// accession is never handed out again, and numbers already issued by
// any path (backfill, browser, legacy counter) are skipped. The legacy
// settings counter idCounter:accession is kept in step for the Settings
// preview. Allocation should run inside the caller's transaction where
// one exists; even outside one, the reservation makes the number safe.
'use strict';

const db = require('../db');
const lcIds = require('./ids');
const reserved = require('./reserved-ids');

const COUNTER_KEY = 'idCounter:accession';

async function accessionConfig() {
  let settings = {};
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
    if (row && row.value) settings = JSON.parse(row.value) || {};
  } catch (e) { settings = {}; }
  const configured = (settings.idFormats && settings.idFormats.accession) || {};
  const fallback = lcIds.DEFAULT_FORMATS.accession;
  const pattern = configured.pattern && lcIds.validatePattern(configured.pattern).ok
    ? configured.pattern : fallback.pattern;
  return {
    pattern,
    reset: configured.reset || fallback.reset,
    facilityShort: settings.facilityShort || 'LC'
  };
}

async function readCounter() {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(COUNTER_KEY);
  if (row && row.value) {
    try {
      const state = JSON.parse(row.value);
      if (state && typeof state === 'object') return state;
    } catch (e) {}
  }
  return { period: '', value: 0 };
}

async function writeCounter(state) {
  await db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(COUNTER_KEY, JSON.stringify(state));
}

// Allocate + permanently reserve the next accession number. `date` lets
// a caller number a study in the period it was created; live allocation
// uses now. A number burned by a rolled-back insert is never reused.
async function allocateAccession(options) {
  const opts = options || {};
  const config = opts.config || await accessionConfig();
  const allocated = await reserved.allocateId('imaging_accession', {
    config, date: opts.date, ownerRef: opts.ownerRef || null,
    source: 'imaging-accession'
  });
  return allocated.id;
}

module.exports = { allocateAccession, accessionConfig, readCounter, writeCounter, COUNTER_KEY };
