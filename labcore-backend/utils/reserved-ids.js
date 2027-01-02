// utils/reserved-ids.js
// v8.9.6 permanent reserved IDs.
//
// Every human-facing ID the system issues — patient, visit, specimen /
// accession, order, invoice, receipt, payment, refund / reversal (incl.
// credit/reversal note numbers), imaging accession, delivery, employee —
// is recorded once in the reserved_ids tombstone registry and is NEVER
// issued again, even after the entity is deleted, refunded, voided,
// cancelled or wiped by a factory reset. The registry survives factory
// reset (routes/backup.js); only an explicit, separately confirmed wipe
// option clears it.
//
// Server allocation (specimen, employee, receipt, invoice, imaging
// accession, credit/reversal notes, and POST /api/ids/allocate for the
// rest) draws from id_sequences: a monotonic high-water mark per series +
// period, incremented atomically. Candidates that are already reserved
// (e.g. a browser-generated ID got there first, or the pattern has no date
// token so a daily reset would render the same string) are skipped — the
// sequence only moves forward, numbers are burned rather than reused.
//
// Client-generated IDs (patient/visit/order/specimen/receipt numbers from
// the browser) are reserved on first save; a later newcomer carrying a
// reserved ID is renumbered (patient aggregate sync, utils/resolve-ids.js)
// or refused 409 (direct creation endpoints), never silently merged into
// or overwriting the original record.
//
// `db` is required lazily: db/index.js runs the backfill below during its
// own initialisation, before its exports exist.
'use strict';

const lcIds = require('./ids');

function getDb() { return require('../db'); }

// Entity types in the registry. `payment_reference` covers external money
// references (manual MoMo / bank / Paystack) so a recorded reference can
// never be recorded twice, even after its payment row is gone.
const TYPES = [
  'patient', 'visit', 'specimen', 'order', 'invoice', 'receipt',
  'payment', 'payment_reference', 'refund', 'credit_note',
  'imaging_study', 'imaging_accession', 'delivery', 'employee'
];

function cleanId(id) {
  const v = String(id == null ? '' : id).trim();
  return v ? v.slice(0, 200) : null;
}

function conflictError(type, id) {
  return Object.assign(
    new Error('That ' + type.replace(/_/g, ' ') + ' ID (' + id + ') has already been issued and can never be reused.'),
    { status: 409, error: 'reserved_id_conflict', entityType: type, entityId: id }
  );
}

// Split "SP-20261226-0101" into head "SP-20261226-" + seq 101 so the
// high-water mark is tracked per series (prefix), not globally.
function splitSeq(id) {
  const m = /^(.*?)(\d+)$/.exec(String(id || ''));
  if (!m) return null;
  return { head: m[1], value: Number(m[2]), width: m[2].length };
}

async function ensureTables(q) {
  const run = q ? q.run : (sql, ...p) => getDb().prepare(sql).run(...p);
  await run(`CREATE TABLE IF NOT EXISTS reserved_ids (
    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, owner_ref TEXT,
    source TEXT, issued_at TEXT NOT NULL,
    PRIMARY KEY (entity_type, entity_id))`);
  await run(`CREATE TABLE IF NOT EXISTS id_sequences (
    sequence_key TEXT PRIMARY KEY, period TEXT NOT NULL DEFAULT '',
    last_value INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`);
}

// Raise (never lower) the high-water mark for a series.
async function bumpSequence(sequenceKey, period, value, q) {
  const run = q ? q.run : (sql, ...p) => getDb().prepare(sql).run(...p);
  const now = new Date().toISOString();
  await run(
    'INSERT INTO id_sequences (sequence_key, period, last_value, updated_at) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(sequence_key) DO UPDATE SET ' +
    'last_value = CASE WHEN id_sequences.period = excluded.period ' +
    'THEN MAX(id_sequences.last_value, excluded.last_value) ' +
    'WHEN excluded.period > id_sequences.period THEN excluded.last_value ' +
    'ELSE id_sequences.last_value END, ' +
    'period = CASE WHEN excluded.period >= id_sequences.period THEN excluded.period ' +
    'ELSE id_sequences.period END, updated_at = excluded.updated_at',
    sequenceKey, period || '', Number(value) || 0, now
  );
}
// MAX(a,b) is SQLite; PostgreSQL needs GREATEST. db/index.js only calls
// bumpSequence through the q adapter it builds, so pick by engine there:
// the adapter exposes q.postgres. Direct callers use the live db flag.
async function bumpSequenceFor(sequenceKey, period, value, q) {
  const pg = q ? q.postgres : getDb().postgres;
  if (!pg) return bumpSequence(sequenceKey, period, value, q);
  const run = q ? q.run : (sql, ...p) => getDb().prepare(sql).run(...p);
  await run(
    'INSERT INTO id_sequences (sequence_key, period, last_value, updated_at) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(sequence_key) DO UPDATE SET ' +
    'last_value = CASE WHEN id_sequences.period = excluded.period ' +
    'THEN GREATEST(id_sequences.last_value, excluded.last_value) ' +
    'WHEN excluded.period > id_sequences.period THEN excluded.last_value ' +
    'ELSE id_sequences.last_value END, ' +
    'period = CASE WHEN excluded.period >= id_sequences.period THEN excluded.period ' +
    'ELSE id_sequences.period END, updated_at = excluded.updated_at',
    sequenceKey, period || '', Number(value) || 0, new Date().toISOString()
  );
}

async function sequenceState(sequenceKey, q) {
  const get = q ? q.get : (sql, ...p) => getDb().prepare(sql).get(...p);
  const row = await get('SELECT period, last_value FROM id_sequences WHERE sequence_key = ?', sequenceKey);
  return row ? { period: row.period || '', value: Number(row.last_value) || 0 } : { period: '', value: 0 };
}

// Atomically take the next value in a series. A new period restarts at
// floor+1 (daily/monthly patterns embed the date, and the registry skip
// in allocateFormatted covers patterns that do not). Within a period the
// value strictly increases, even across deletions and factory resets.
async function nextSequence(sequenceKey, period, floor) {
  const db = getDb();
  const now = new Date().toISOString();
  const row = await db.prepare(
    'INSERT INTO id_sequences (sequence_key, period, last_value, updated_at) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(sequence_key) DO UPDATE SET ' +
    'last_value = CASE WHEN id_sequences.period = excluded.period ' +
    'THEN id_sequences.last_value + 1 ELSE excluded.last_value END, ' +
    'period = excluded.period, updated_at = excluded.updated_at ' +
    'RETURNING last_value'
  ).get(sequenceKey, period || '', (Number(floor) || 0) + 1, now);
  return Number(row && row.last_value) || ((Number(floor) || 0) + 1);
}

async function getReservation(type, id) {
  const clean = cleanId(id);
  if (!clean) return null;
  return getDb().prepare(
    'SELECT entity_type, entity_id, owner_ref, source, issued_at FROM reserved_ids ' +
    'WHERE entity_type = ? AND entity_id = ?'
  ).get(type, clean) || null;
}

async function isReserved(type, id) {
  return !!(await getReservation(type, id));
}

// Record an ID as issued forever. Returns { id, already, ownerRef }.
// `already: true` means it was issued before (same entity re-saving, or a
// tombstone); callers decide whether that is an idempotent re-save or a
// 409/renumber. Also raises the series high-water mark so server
// allocation never walks back over a client-issued number.
async function reserveId(type, id, opts) {
  const o = opts || {};
  const clean = cleanId(id);
  if (!clean) return { id: null, already: false, ownerRef: null };
  const db = getDb();
  const row = await db.prepare(
    'INSERT INTO reserved_ids (entity_type, entity_id, owner_ref, source, issued_at) ' +
    'VALUES (?, ?, ?, ?, ?) ON CONFLICT(entity_type, entity_id) DO NOTHING ' +
    'RETURNING entity_id'
  ).get(type, clean, o.ownerRef || null, o.source || 'issued', new Date().toISOString());
  const already = !(row && row.entity_id);
  let ownerRef = o.ownerRef || null;
  if (already) {
    const existing = await getReservation(type, clean);
    ownerRef = existing ? existing.owner_ref : null;
    // First owner wins; only fill a blank owner (backfilled rows) so
    // idempotent re-saves can still prove ownership later.
    if (existing && !existing.owner_ref && o.ownerRef) {
      await db.prepare(
        'UPDATE reserved_ids SET owner_ref = ? WHERE entity_type = ? AND entity_id = ? AND owner_ref IS NULL'
      ).run(o.ownerRef, type, clean);
      ownerRef = o.ownerRef;
    }
  }
  const parts = splitSeq(clean);
  if (parts && o.trackSequence !== false) {
    await bumpSequenceFor(type + ':' + parts.head, o.period || '', parts.value);
  }
  return { id: clean, already, ownerRef };
}

// Reserve, or throw 409 when the ID was issued to a different owner (or
// has no recorded owner and allowUnowned is not set). Use on direct
// creation endpoints where a duplicate must be refused, not renumbered.
async function reserveOrConflict(type, id, opts) {
  const o = opts || {};
  const r = await reserveId(type, id, o);
  if (r.already && !(o.ownerRef && r.ownerRef === o.ownerRef) &&
      !(o.allowUnowned && !r.ownerRef)) {
    throw conflictError(type, r.id);
  }
  return r;
}

// Update a reservation's source/owner when a pre-registered ID is
// claimed by its entity row, so a later delete leaves a tombstone that
// cannot be claimed again (direct-creation routes check the source).
async function markReservation(type, id, source, ownerRef) {
  const clean = cleanId(id);
  if (!clean) return;
  await getDb().prepare(
    'UPDATE reserved_ids SET source = ?, owner_ref = COALESCE(owner_ref, ?) ' +
    'WHERE entity_type = ? AND entity_id = ?'
  ).run(source, ownerRef || null, type, clean);
}

async function facilitySettings() {
  try {
    const row = await getDb().prepare("SELECT value FROM settings WHERE key = 'facility'").get();
    return row && row.value ? JSON.parse(row.value) || {} : {};
  } catch (e) { return {}; }
}

// Configured ID format for a type (Settings -> ID formats), falling back
// to the shared defaults. Types without a settings format (invoice,
// credit note) use the built-in patterns in ALLOCATE_FORMATS.
const ALLOCATE_FORMATS = {
  patient: 'patient', visit: 'visit', specimen: 'specimen',
  employee: 'employee', receipt: 'receipt', imaging_accession: 'accession',
  order: null, invoice: null, credit_note: null
};
const BUILTIN_PATTERNS = {
  order: { pattern: 'ORD-{YYYY}{MM}{DD}-{seq:4}', reset: 'daily' },
  invoice: { pattern: 'INV-{YYYY}{MM}{DD}-{seq:4}', reset: 'daily' },
  credit_note: { pattern: 'CN-{YYYY}{MM}{DD}-{seq:4}', reset: 'daily' }
};

async function formatConfig(type) {
  const settings = await facilitySettings();
  const settingsKey = ALLOCATE_FORMATS[type];
  const configured = settingsKey && settings.idFormats && settings.idFormats[settingsKey];
  const fallback = (settingsKey && lcIds.DEFAULT_FORMATS[settingsKey]) || BUILTIN_PATTERNS[type];
  const pattern = configured && configured.pattern && lcIds.validatePattern(configured.pattern).ok
    ? configured.pattern : fallback.pattern;
  return {
    pattern,
    reset: (configured && configured.reset) || fallback.reset,
    facilityShort: settings.facilityShort || 'DC'
  };
}

// Server-allocate the next ID of a type: monotonic sequence + registry
// reservation in one step. Reserved candidates are skipped (burned), so
// the returned ID has never been issued before. `floor` seeds a series
// that historically started above zero (employee IDs start after 123).
async function allocateId(type, opts) {
  const o = opts || {};
  const config = o.config || await formatConfig(type);
  const date = o.date || new Date();
  const period = lcIds.periodKey(config.reset, date);
  const sequenceKey = 'alloc:' + type;
  // Seed from any legacy settings counter (idCounter:<type>) and from the
  // highest client-issued number in this series, so allocation continues
  // after numbers the browser already handed out today.
  let floor = Number(o.floor) || 0;
  const legacyKey = ALLOCATE_FORMATS[type];
  if (legacyKey) {
    try {
      const row = await getDb().prepare('SELECT value FROM settings WHERE key = ?')
        .get('idCounter:' + legacyKey);
      if (row && row.value) {
        const state = JSON.parse(row.value) || {};
        if (state.period === period) floor = Math.max(floor, Number(state.value) || 0);
      }
    } catch (e) { /* no legacy counter */ }
  }
  // Seed from the highest number already issued in this rendered series
  // (browser counters, backfill) so allocation continues after it
  // instead of burning through every reserved candidate.
  try {
    const probe = lcIds.render(config.pattern, 0, {
      date, facilityShort: o.facilityShort || config.facilityShort });
    const parts = splitSeq(probe);
    if (parts) {
      const state = await sequenceState(type + ':' + parts.head);
      floor = Math.max(floor, state.value);
    }
  } catch (e) { /* registry skip below still protects uniqueness */ }
  if (floor > 0) await bumpSequenceFor(sequenceKey, period, floor);
  for (let attempt = 0; attempt < 100000; attempt++) {
    const seq = await nextSequence(sequenceKey, period, attempt === 0 ? floor : 0);
    const candidate = lcIds.render(config.pattern, seq, {
      date, facilityShort: o.facilityShort || config.facilityShort
    });
    const r = await reserveId(type, candidate, {
      ownerRef: o.ownerRef || null, source: o.source || 'server-allocated',
      period, trackSequence: false
    });
    if (!r.already) {
      // Keep the legacy settings counter in step for the Settings preview.
      if (legacyKey) {
        await getDb().prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ).run('idCounter:' + legacyKey, JSON.stringify({ period, value: seq })).catch(() => {});
      }
      return { id: candidate, seq, period };
    }
    // Already issued (browser counter, tombstone, dateless pattern):
    // burn this sequence value and take the next. Never reuse.
  }
  throw new Error('Could not allocate a unique ' + type + ' ID.');
}

// Next free number after `id` in its own series, skipping anything
// reserved or taken. Used to renumber a colliding newcomer (patient /
// visit / order sync): the result is always above every number ever
// issued in that series, so renumbering is monotonic too.
async function nextFreeId(type, id, isTaken) {
  const parts = splitSeq(id);
  const head = parts ? parts.head : String(id) + '-';
  const width = parts ? parts.width : 1;
  let n = parts ? parts.value : 1;
  const state = await sequenceState(type + ':' + head);
  n = Math.max(n, state.value);
  for (;;) {
    n += 1;
    const candidate = head + String(n).padStart(width, '0');
    if (await isReserved(type, candidate)) continue;
    if (isTaken && await isTaken(candidate)) continue;
    return candidate;
  }
}

// ---------------------------------------------------------------------
// Migration backfill: reserve every ID that already exists, and seed the
// sequence high-water marks, so upgrading never reissues a live or
// historical number. Idempotent; safe on every startup. `q` is the
// { all, get, run, postgres } adapter from db/index.js (this module must
// not require db while db/index.js is mid-initialisation).
// ---------------------------------------------------------------------
const BACKFILL_SOURCES = [
  // [entity_type, sql selecting id (+ optional owner), owner column]
  ['patient', 'SELECT id AS rid, NULL AS owner FROM patients', null],
  ['visit', 'SELECT visit_id AS rid, patient_id AS owner FROM encounters', 'owner'],
  ['order', 'SELECT id AS rid, patient_id AS owner FROM orders', 'owner'],
  ['specimen', 'SELECT specimen_id AS rid, patient_id AS owner FROM specimens', 'owner'],
  ['specimen', 'SELECT DISTINCT specimen_id AS rid, patient_id AS owner FROM orders WHERE specimen_id IS NOT NULL', 'owner'],
  ['receipt', 'SELECT receipt_number AS rid, visit_id AS owner FROM receipts', 'owner'],
  ['payment', 'SELECT id AS rid, visit_id AS owner FROM billing_payments', 'owner'],
  ['refund', 'SELECT id AS rid, visit_id AS owner FROM refund_requests', 'owner'],
  ['credit_note', 'SELECT credit_note_number AS rid, id AS owner FROM refund_requests WHERE credit_note_number IS NOT NULL', 'owner'],
  ['imaging_study', 'SELECT id AS rid, visit_id AS owner FROM imaging_studies', 'owner'],
  ['imaging_accession', 'SELECT accession_number AS rid, id AS owner FROM imaging_studies WHERE accession_number IS NOT NULL', 'owner'],
  ['delivery', 'SELECT id AS rid, visit_id AS owner FROM deliveries', 'owner'],
  ['employee', 'SELECT employee_id AS rid, id AS owner FROM staff WHERE employee_id IS NOT NULL', 'owner']
];

async function backfillReservedIds(q) {
  await ensureTables(q);
  const now = new Date().toISOString();
  let reserved = 0;
  for (const [type, sql] of BACKFILL_SOURCES) {
    let rows = [];
    try { rows = await q.all(sql); } catch (e) { continue; } // table absent on very old DBs
    for (const row of rows) {
      const id = cleanId(row.rid);
      if (!id) continue;
      const before = await q.get(
        'SELECT entity_id FROM reserved_ids WHERE entity_type = ? AND entity_id = ?', type, id);
      await q.run(
        'INSERT INTO reserved_ids (entity_type, entity_id, owner_ref, source, issued_at) ' +
        'VALUES (?, ?, ?, ?, ?) ON CONFLICT(entity_type, entity_id) DO NOTHING',
        type, id, row.owner || null, 'backfill', now
      );
      if (!before) reserved += 1;
      const parts = splitSeq(id);
      if (parts) await bumpSequenceFor(type + ':' + parts.head, '', parts.value, q);
    }
  }
  // External payment references (manual MoMo / bank / Paystack): reserve
  // the normalised reference so it can never be recorded twice.
  try {
    const refs = await q.all(
      "SELECT reference AS rid, id AS owner FROM billing_payments " +
      "WHERE reference IS NOT NULL AND reference <> ''");
    for (const row of refs) {
      const id = cleanId(String(row.rid).trim().toUpperCase());
      if (!id) continue;
      await q.run(
        'INSERT INTO reserved_ids (entity_type, entity_id, owner_ref, source, issued_at) ' +
        'VALUES (?, ?, ?, ?, ?) ON CONFLICT(entity_type, entity_id) DO NOTHING',
        'payment_reference', id, row.owner || null, 'backfill', now
      );
    }
  } catch (e) { /* no payments table yet */ }
  // Invoice numbers live inside encounter JSON (no invoice table).
  try {
    const encs = await q.all('SELECT visit_id, data_json FROM encounters WHERE data_json IS NOT NULL');
    for (const row of encs) {
      let data = {};
      try { data = JSON.parse(row.data_json || '{}'); } catch (e) { continue; }
      const invoiceId = cleanId(data.invoiceNumber || data.invoiceId);
      if (!invoiceId) continue;
      await q.run(
        'INSERT INTO reserved_ids (entity_type, entity_id, owner_ref, source, issued_at) ' +
        'VALUES (?, ?, ?, ?, ?) ON CONFLICT(entity_type, entity_id) DO NOTHING',
        'invoice', invoiceId, row.visit_id, 'backfill', now
      );
      const parts = splitSeq(invoiceId);
      if (parts) await bumpSequenceFor('invoice:' + parts.head, '', parts.value, q);
    }
  } catch (e) { /* no encounters yet */ }
  // Seed allocation sequences from legacy settings counters.
  for (const type of Object.keys(ALLOCATE_FORMATS)) {
    const legacyKey = ALLOCATE_FORMATS[type];
    if (!legacyKey) continue;
    try {
      const row = await q.get('SELECT value FROM settings WHERE key = ?', 'idCounter:' + legacyKey);
      if (row && row.value) {
        const state = JSON.parse(row.value) || {};
        if (state.period) {
          await bumpSequenceFor('alloc:' + type, state.period, Number(state.value) || 0, q);
        }
      }
    } catch (e) { /* no counter */ }
  }
  // Legacy employee allocation historically starts after EMP-00123.
  // v8.9.50: this only seeds the LEGACY series used before the
  // owner's explicit plain-ID renumber. It never renumbers existing
  // staff and never establishes the plain sequence
  // ('alloc:employee-plain', utils/employee-ids.js).
  await bumpSequenceFor('alloc:employee', '', 123, q);
  return { reserved };
}

module.exports = {
  TYPES,
  cleanId,
  conflictError,
  splitSeq,
  ensureTables,
  getReservation,
  isReserved,
  reserveId,
  reserveOrConflict,
  markReservation,
  allocateId,
  nextFreeId,
  nextSequence,
  sequenceState,
  formatConfig,
  backfillReservedIds
};
