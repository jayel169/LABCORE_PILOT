// utils/employee-ids.js
// v8.9.50 plain employee IDs (Jacob, 2027-01-02): 1, 2, 3, ...
//
// Rules:
//  * A fresh install's first employee is 1 and the plain sequence is
//    established from that moment; every later staff account takes the
//    next plain integer.
//  * An EXISTING (legacy EMP-#####) installation is NEVER auto-
//    renumbered by a migration/startup. The owner first deletes the
//    accounts they no longer want, then uses the explicit Staff
//    Accounts preview + typed-confirmation renumber action. Remaining
//    accounts (deleted_at IS NULL, active or disabled) become 1..N in
//    account-creation order — no names are hard-coded — and the next
//    new account is N+1.
//  * Before that explicit renumber, a newly created account keeps
//    taking the next legacy EMP-##### number from the old monotonic
//    series (floor EMP-00123). That is deliberate: it cannot collide
//    with, or reuse, any ID already issued while Jacob is still
//    deleting accounts. The preview includes such an account in
//    creation order if it is still present at renumber time.
//  * Once the plain sequence is established it only moves forward.
//    Deleting employee 3 makes the next new employee 4, never 3
//    again, and a second renumber is refused: renumbering 1,2,4 back
//    to 1,2,3 would hand a deleted person's ID to someone else.
//  * The reserved-ID registry (utils/reserved-ids.js) is respected
//    throughout. Old EMP-##### IDs stay reserved forever as
//    tombstones, new plain IDs are reserved to their person, and a
//    renumber whose target plain ID was ever issued to a different
//    person (or burned by allocation) is blocked with a conflict
//    instead of reusing it.
//  * Renumbering touches staff.employee_id, the registry and the
//    sequence counter only. Login email, password/PIN hashes, roles,
//    permissions and every historical clinical/billing/audit snapshot
//    (which store the name/ID as they were) are left untouched.
//
// State lives in the existing id_sequences table (SQLite + PostgreSQL,
// schema-v896.sql): sequence_key 'alloc:employee-plain', last_value =
// highest plain ID ever issued. last_value > 0 means the plain
// sequence is established. No schema change is needed; factory reset
// already preserves reserved_ids + id_sequences by default.
'use strict';

const reservedIds = require('./reserved-ids');

const PLAIN_SEQUENCE_KEY = 'alloc:employee-plain';
const RENUMBER_CONFIRM = 'RENUMBER EMPLOYEE IDS';
const LEGACY_PATTERN = 'EMP-{seq:5}';
const LEGACY_FLOOR = 123;

function getDb() { return require('../db'); }
function isPlainId(id) { return /^[1-9]\d*$/.test(String(id == null ? '' : id).trim()); }
function numericSuffix(id) {
  const m = /(\d+)$/.exec(String(id || ''));
  return m ? Number(m[1]) : null;
}

async function plainSequenceState() {
  const state = await reservedIds.sequenceState(PLAIN_SEQUENCE_KEY);
  return { established: state.value > 0, lastValue: state.value };
}

async function employeeReservations() {
  const map = new Map();
  try {
    const rows = await getDb().prepare(
      "SELECT entity_id, owner_ref, source FROM reserved_ids WHERE entity_type = 'employee'"
    ).all();
    rows.forEach(r => map.set(String(r.entity_id), r));
  } catch (e) { /* registry table not migrated yet */ }
  return map;
}

async function rememberCounter(value) {
  // Keep the legacy settings counter in step for any preview surface
  // that still reads it. The id_sequences row above is authoritative.
  try {
    await getDb().prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('idCounter:employee', JSON.stringify({ period: '', value }));
  } catch (e) { /* preview-only bookkeeping */ }
}

async function establishPlainSequence(lastValue) {
  const value = Math.max(0, Number(lastValue) || 0);
  await getDb().prepare(
    'INSERT INTO id_sequences (sequence_key, period, last_value, updated_at) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(sequence_key) DO UPDATE SET period = excluded.period, ' +
    'last_value = excluded.last_value, updated_at = excluded.updated_at'
  ).run(PLAIN_SEQUENCE_KEY, '', value, new Date().toISOString());
  await rememberCounter(value);
  return value;
}

// Take the next plain integer, skipping (burning) any candidate the
// registry says was already issued to somebody else. Establishes the
// sequence on first use, which is how a fresh install starts at 1 —
// unless 1 was already issued before a reset, in which case the
// registry wins and the first free plain number is used instead of
// reusing a tombstone.
async function allocatePlainEmployeeId(ownerRef, source) {
  const state = await plainSequenceState();
  let floor = state.lastValue;
  for (let attempt = 0; attempt < 100000; attempt++) {
    const seq = await reservedIds.nextSequence(
      PLAIN_SEQUENCE_KEY, '', attempt === 0 ? floor : 0);
    const candidate = String(seq);
    const r = await reservedIds.reserveId('employee', candidate, {
      ownerRef: ownerRef || null,
      source: source || 'staff-creation-plain',
      trackSequence: false
    });
    if (!r.already || (ownerRef && r.ownerRef === ownerRef)) {
      await rememberCounter(seq);
      return { id: candidate, seq, plain: true };
    }
    floor = seq; // burned: issued before, never reuse
  }
  throw new Error('Could not allocate a unique employee ID.');
}

// Next employee ID for a newly created staff account. Plain once the
// sequence is established (fresh install or after the owner's
// explicit renumber); legacy EMP-##### monotonic before that, so a
// pre-renumber creation can never collide or reuse (see header).
async function allocateNextEmployeeId(ownerRef, source) {
  const state = await plainSequenceState();
  if (state.established) return allocatePlainEmployeeId(ownerRef, source);
  const allocated = await reservedIds.allocateId('employee', {
    floor: LEGACY_FLOOR,
    ownerRef: ownerRef || null,
    source: source || 'staff-creation',
    // Ignore any Settings ID-format for employees: before renumber the
    // legacy series is fixed, after renumber IDs are plain integers.
    config: { pattern: LEGACY_PATTERN, reset: 'never', facilityShort: 'DC' }
  });
  return { id: allocated.id, seq: allocated.seq, plain: false };
}

// First employee of a fresh install (bootstrap/seed, staff table
// empty): plain 1, establishing the sequence.
async function allocateFirstEmployeeId(ownerRef) {
  return allocatePlainEmployeeId(ownerRef, 'first-employee');
}

// Read-only estimate of the next ID (Settings/API preview). Never
// allocates or reserves.
async function peekNextEmployeeId() {
  const state = await plainSequenceState();
  const reservations = await employeeReservations();
  if (state.established) {
    let n = state.lastValue + 1;
    while (reservations.has(String(n))) n += 1;
    return { id: String(n), seq: n, plain: true, established: true };
  }
  let floor = LEGACY_FLOOR;
  for (const key of ['alloc:employee', 'employee:EMP-']) {
    try {
      const s = await reservedIds.sequenceState(key);
      floor = Math.max(floor, s.value);
    } catch (e) { /* estimate only */ }
  }
  let n = floor + 1;
  const render = v => 'EMP-' + String(v).padStart(5, '0');
  while (reservations.has(render(n))) n += 1;
  return { id: render(n), seq: n, plain: false, established: false };
}

function creationOrder(rows) {
  return rows.slice().sort((a, b) => {
    const at = String(a.created_at || '');
    const bt = String(b.created_at || '');
    if (at !== bt) return at < bt ? -1 : 1;
    // Same-timestamp tie-break, deterministic on both engines: the
    // numeric part of the current ID (legacy allocation order), then
    // name, then internal id. The preview shows this exact order, so
    // the owner sees who becomes 1, 2, ... before confirming.
    const an = numericSuffix(a.employee_id);
    const bn = numericSuffix(b.employee_id);
    if (an !== bn) {
      if (an == null) return 1;
      if (bn == null) return -1;
      return an - bn;
    }
    const nameCmp = String(a.name || '').localeCompare(String(b.name || ''));
    if (nameCmp) return nameCmp;
    return String(a.id).localeCompare(String(b.id));
  });
}

// Preview for the owner's explicit renumber action. Read-only.
// Remaining accounts are those not deleted (active + disabled);
// tombstoned deleted accounts keep their old ID reserved and are
// never renumbered or reused.
async function renumberPreview() {
  const db = getDb();
  const state = await plainSequenceState();
  const reservations = await employeeReservations();
  const allRows = await db.prepare(
    'SELECT id, employee_id, name, role, status, created_at, deleted_at, ' +
    'is_owner, is_builder_admin FROM staff'
  ).all();
  const holderByEmployeeId = new Map();
  allRows.forEach(r => {
    if (r.employee_id) holderByEmployeeId.set(String(r.employee_id), r);
  });
  const remaining = creationOrder(allRows.filter(r => !r.deleted_at));
  const conflicts = [];
  const staff = remaining.map((row, index) => {
    const current = row.employee_id ? String(row.employee_id) : '';
    const target = String(index + 1);
    const next = state.established ? current : target;
    if (!state.established) {
      const reservation = reservations.get(target);
      const holder = holderByEmployeeId.get(target);
      if (holder && holder.id !== row.id) {
        conflicts.push({
          staffId: row.id, name: row.name, currentEmployeeId: current,
          newEmployeeId: target,
          reason: 'Employee ID ' + target + ' is still held by ' + holder.name +
            (holder.deleted_at ? ' (deleted account)' : '') +
            '; giving it to ' + row.name + ' would reuse another person’s ID.'
        });
      } else if (reservation && reservation.owner_ref !== row.id && current !== target) {
        conflicts.push({
          staffId: row.id, name: row.name, currentEmployeeId: current,
          newEmployeeId: target,
          reason: 'Employee ID ' + target + ' was already issued' +
            (reservation.owner_ref ? ' to a different account' : ' and burned') +
            ' and can never be reused, so ' + row.name + ' cannot become ' + target + '.'
        });
      }
    }
    return {
      id: row.id,
      name: row.name,
      role: row.role,
      status: row.status,
      isOwner: row.is_owner === 1 || row.is_owner === true,
      isBuilderAdmin: row.is_builder_admin === 1 || row.is_builder_admin === true,
      createdAt: row.created_at,
      currentEmployeeId: current,
      newEmployeeId: next,
      changed: current !== next
    };
  });
  const peek = await peekNextEmployeeId();
  return {
    established: state.established,
    lastValue: state.lastValue,
    canRenumber: !state.established && staff.length > 0 && conflicts.length === 0,
    alreadyPlain: staff.every(s => s.currentEmployeeId === s.newEmployeeId) &&
      staff.every((s, i) => s.currentEmployeeId === String(i + 1)),
    confirmValue: RENUMBER_CONFIRM,
    staff,
    conflicts,
    nextEmployeeId: state.established ? peek.id : String(staff.length + 1),
    message: state.established
      ? 'Employee IDs are already plain numbers (1, 2, 3…). They are never ' +
        'renumbered again, because that would reuse a deleted person’s ID. ' +
        'The next new staff account will be ' + peek.id + '.'
      : conflicts.length
        ? 'These accounts cannot be renumbered to 1, 2, 3… without reusing ' +
          'an employee ID that was already issued. Nothing has been changed.'
        : 'Remaining accounts will become 1, 2, 3… in the order their ' +
          'accounts were created. The next new staff account after this ' +
          'will be ' + String(staff.length + 1) + '.'
  };
}

// Apply the renumber. The CALLER owns the transaction (BEGIN
// IMMEDIATE / BEGIN ... COMMIT) and the owner/step-up/typed-confirm
// checks; this re-reads and re-validates inside that transaction and
// throws a status-carrying error (caller rolls back) when the state
// moved since the preview. Only staff.employee_id, the registry and
// the sequence counter change.
async function applyRenumber() {
  const db = getDb();
  const preview = await renumberPreview();
  if (preview.established) {
    throw Object.assign(new Error(preview.message),
      { status: 409, error: 'employee_ids_already_plain' });
  }
  if (!preview.staff.length) {
    throw Object.assign(new Error('There are no staff accounts to renumber. Nothing was changed.'),
      { status: 400, error: 'no_staff_to_renumber' });
  }
  if (preview.conflicts.length) {
    throw Object.assign(new Error(preview.message),
      { status: 409, error: 'employee_id_renumber_conflict', conflicts: preview.conflicts });
  }
  // Reserve every old ID as a permanent tombstone and every new plain
  // ID to its person before touching the staff rows.
  for (const s of preview.staff) {
    if (s.currentEmployeeId) {
      await reservedIds.reserveId('employee', s.currentEmployeeId, {
        ownerRef: s.id, source: 'employee-renumber-previous', trackSequence: false
      });
    }
    const r = await reservedIds.reserveId('employee', s.newEmployeeId, {
      ownerRef: s.id, source: 'employee-renumber', trackSequence: false
    });
    if (r.already && r.ownerRef !== s.id && s.currentEmployeeId !== s.newEmployeeId) {
      throw Object.assign(new Error(
        'Employee ID ' + s.newEmployeeId + ' was already issued and can never be reused. Nothing was changed.'),
        { status: 409, error: 'employee_id_renumber_conflict' });
    }
  }
  // Two phases so the UNIQUE(employee_id) constraint never sees a
  // transient clash: clear changing IDs, then write the plain ones.
  for (const s of preview.staff) {
    if (s.changed) {
      await db.prepare('UPDATE staff SET employee_id = NULL WHERE id = ?').run(s.id);
    }
  }
  for (const s of preview.staff) {
    if (s.changed) {
      const updated = await db.prepare(
        'UPDATE staff SET employee_id = ? WHERE id = ?'
      ).run(s.newEmployeeId, s.id);
      if (!updated || Number(updated.changes) !== 1) {
        throw new Error('Staff account changed during employee-ID renumber: ' + s.id);
      }
    }
  }
  await establishPlainSequence(preview.staff.length);
  return preview;
}

module.exports = {
  PLAIN_SEQUENCE_KEY,
  RENUMBER_CONFIRM,
  LEGACY_PATTERN,
  LEGACY_FLOOR,
  isPlainId,
  plainSequenceState,
  allocatePlainEmployeeId,
  allocateNextEmployeeId,
  allocateFirstEmployeeId,
  peekNextEmployeeId,
  renumberPreview,
  applyRenumber,
  establishPlainSequence
};
