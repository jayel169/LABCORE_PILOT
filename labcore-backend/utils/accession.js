// utils/accession.js
// Per-study imaging accession numbers.
//
// Format comes from Settings -> ID formats -> "Imaging accession"
// (facility settings idFormats.accession), defaulting to
// IMG-{YYYY}{MM}{DD}-{seq:4} with a daily counter. The counter lives in
// the settings table under idCounter:accession, the same mechanism the
// other ID types use (see routes/ids.js), and allocation checks the
// imaging_studies table so a rendered number is never handed out twice
// (a unique index backs this up once the backfill has run).
//
// Allocation must run inside the caller's transaction so two studies
// created at once cannot take the same sequence value.
'use strict';

const db = require('../db');
const lcIds = require('./ids');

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

// Allocate the next accession number. `date` lets the migration backfill
// number a study in the period it was created; live allocation uses now.
// `used` (a Set) lets the backfill skip numbers already kept by other
// studies without a query per candidate.
async function allocateAccession(options) {
  const opts = options || {};
  const config = opts.config || await accessionConfig();
  const date = opts.date || new Date();
  const period = lcIds.periodKey(config.reset, date);
  const counter = opts.counter || await readCounter();
  let seq = counter.period === period ? Number(counter.value) || 0 : 0;
  for (let attempt = 0; attempt < 100000; attempt++) {
    seq += 1;
    const candidate = lcIds.render(config.pattern, seq, {
      date, facilityShort: config.facilityShort
    });
    if (opts.used && opts.used.has(candidate)) continue;
    if (!opts.used) {
      const clash = await db.prepare(
        'SELECT id FROM imaging_studies WHERE accession_number = ?'
      ).get(candidate);
      if (clash) continue;
    }
    if (!opts.counter) await writeCounter({ period, value: seq });
    else if (period === (opts.counterPeriod || period)) {
      counter.period = period;
      counter.value = Math.max(Number(counter.value) || 0, seq);
    }
    return candidate;
  }
  throw new Error('Could not allocate a unique accession number.');
}

module.exports = { allocateAccession, accessionConfig, readCounter, writeCounter, COUNTER_KEY };
