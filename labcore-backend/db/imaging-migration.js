// db/imaging-migration.js
// v6 imaging migration helpers shared by SQLite and PostgreSQL startup.
//
// Backfill: studies created before v6 carry the visit number as their
// accession_number, so several studies on one visit share one number.
// Every study must end up with its own accession: the first study (by
// created_at, then id) keeps a number that is already unique and is not
// its visit number; every other study (missing, visit-number, or a
// duplicate) is renumbered in the accession format for the period it was
// created in. Deterministic and idempotent — a second run changes
// nothing. The caller creates the unique index AFTER this runs.
//
// `q` is { all(sql, ...params), get(sql, ...params), run(sql, ...params) }
// so this file never requires ./index (which is mid-initialisation when
// the migration runs).
'use strict';

const lcIds = require('../utils/ids');

async function backfillAccessions(q) {
  const studies = await q.all(
    'SELECT id, visit_id, accession_number, created_at FROM imaging_studies ORDER BY created_at ASC, id ASC'
  );
  if (!studies.length) return { renumbered: 0 };

  let settings = {};
  try {
    const row = await q.get("SELECT value FROM settings WHERE key = 'facility'");
    if (row && row.value) settings = JSON.parse(row.value) || {};
  } catch (e) { settings = {}; }
  const configured = (settings.idFormats && settings.idFormats.accession) || {};
  const fallback = lcIds.DEFAULT_FORMATS.accession;
  const pattern = configured.pattern && lcIds.validatePattern(configured.pattern).ok
    ? configured.pattern : fallback.pattern;
  const reset = configured.reset || fallback.reset;
  const facilityShort = settings.facilityShort || 'LC';

  const used = new Set();
  const toRenumber = [];
  for (const study of studies) {
    const current = study.accession_number ? String(study.accession_number).trim() : '';
    if (current && current !== study.visit_id && !used.has(current)) {
      used.add(current);
    } else {
      toRenumber.push(study);
    }
  }
  if (!toRenumber.length) return { renumbered: 0 };

  // Seed each period's sequence from the stored counter (current period)
  // and from numbers already kept, then skip anything in `used`.
  let counter = { period: '', value: 0 };
  try {
    const row = await q.get("SELECT value FROM settings WHERE key = 'idCounter:accession'");
    if (row && row.value) counter = JSON.parse(row.value) || counter;
  } catch (e) {}
  const seqByPeriod = new Map();
  if (counter.period) seqByPeriod.set(counter.period, Number(counter.value) || 0);

  let renumbered = 0;
  for (const study of toRenumber) {
    const created = study.created_at ? new Date(study.created_at) : new Date();
    const date = isNaN(created.getTime()) ? new Date() : created;
    const period = lcIds.periodKey(reset, date);
    let seq = seqByPeriod.get(period) || 0;
    let candidate = null;
    for (let attempt = 0; attempt < 100000; attempt++) {
      seq += 1;
      candidate = lcIds.render(pattern, seq, { date, facilityShort });
      if (!used.has(candidate)) break;
      candidate = null;
    }
    if (!candidate) throw new Error('Could not allocate a unique accession number during backfill.');
    seqByPeriod.set(period, seq);
    used.add(candidate);
    await q.run('UPDATE imaging_studies SET accession_number = ? WHERE id = ?', candidate, study.id);
    renumbered += 1;
  }

  // Persist the counter for the current period so live allocation
  // continues after the highest backfilled number in that period.
  const currentPeriod = lcIds.periodKey(reset, new Date());
  const currentSeq = seqByPeriod.get(currentPeriod);
  if (currentSeq != null && (counter.period !== currentPeriod || currentSeq > (Number(counter.value) || 0))) {
    await q.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      'idCounter:accession', JSON.stringify({ period: currentPeriod, value: currentSeq })
    );
  }
  return { renumbered };
}

module.exports = { backfillAccessions };
