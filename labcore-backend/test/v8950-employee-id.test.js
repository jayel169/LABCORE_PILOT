// LabCore Pilot v8.9.52 — plain employee IDs (Jacob, 2027-01-02).
// Fictional demo accounts only. Legacy EMP-##### installation:
// owner deletes unwanted accounts, previews remaining accounts in
// creation order, typed-confirm renumbers them 1, 2; next new is 3;
// deleting 3 makes the next 4 (never reuse). Fresh install first
// employee is 1. Migration/startup never auto-renumbers.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const express = require('express');

const ROOT = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8950-empid-'));
process.env.DB_PATH = path.join(tempDir, 'v8950-empid.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
delete process.env.DATABASE_URL;

const db = require('../db');
const reservedIds = require('../utils/reserved-ids');
const employeeIds = require('../utils/employee-ids');

// Auth stub: x-test-user is the staff id, x-test-role the role. The
// owner check itself is real (actorIsOwner reads the staff row).
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      req.user = {
        id: req.get('x-test-user') || 'owner-demo',
        name: req.get('x-test-name') || 'Owner Demo',
        role: req.get('x-test-role') || 'admin'
      };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'Forbidden' });
    },
    requireStepUp(req, _res, next) { next(); }
  }
};

const app = express();
app.use(express.json());
app.use('/api/staff', require('../routes/staff'));
app.use('/api/ids', require('../routes/ids'));
app.use((err, _req, res, _next) => {
  res.status(err.status || err.statusCode || 500)
    .json({ error: err.error || 'server_error', message: err.message });
});

let server; let baseUrl;
async function request(method, route, { user = 'owner-demo', role = 'admin', name, body } = {}) {
  const headers = { 'content-type': 'application/json', 'x-test-user': user, 'x-test-role': role };
  if (name) headers['x-test-name'] = name;
  const response = await fetch(baseUrl + route, {
    method, headers, body: body == null ? undefined : JSON.stringify(body)
  });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) { /* text */ }
  return { status: response.status, body: parsed };
}
async function staffList() {
  const r = await request('GET', '/api/staff');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const byId = list => Object.fromEntries(list.map(s => [s.id, s]));

async function insertStaff(row) {
  await db.prepare(
    'INSERT INTO staff (id, employee_id, name, role, department, email, phone, ' +
    'pin_hash, password_hash, status, notes, created_at, created_by, is_owner, ' +
    'is_builder_admin, admin_permissions_json, sidebar_permissions_json, professional_title) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(row.id, row.employeeId, row.name, row.role, row.department || '',
    row.email, row.phone || '', 'pin-hash-' + row.id, 'password-hash-' + row.id,
    row.status || 'active', '', row.createdAt, 'fixture',
    row.isOwner ? 1 : 0, row.isBuilder ? 1 : 0,
    JSON.stringify(row.adminPermissions || []), null, row.professionalTitle || null);
  await reservedIds.reserveId('employee', row.employeeId, {
    ownerRef: row.id, source: 'fixture-legacy', trackSequence: false
  });
}

test('v8.9.52 plain employee IDs: legacy delete-then-renumber, never reuse', async (t) => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  });

  // Fictional legacy installation. Creation order: Owner, Delete A,
  // Co-owner, Delete B, Delegated Admin. No names are hard-coded in
  // the implementation; order alone decides who becomes 1 and 2.
  await insertStaff({ id: 'owner-demo', employeeId: 'EMP-00001', name: 'Owner Demo',
    role: 'admin', department: 'Administration', email: 'owner@demo.local',
    createdAt: '2027-01-01T08:00:00.000Z', isOwner: true, isBuilder: true });
  await insertStaff({ id: 'delete-a', employeeId: 'EMP-00124', name: 'Delete A Demo',
    role: 'receptionist', department: 'Reception', email: 'delete-a@demo.local',
    createdAt: '2027-01-01T09:00:00.000Z' });
  await insertStaff({ id: 'coowner-demo', employeeId: 'EMP-00130', name: 'Co-owner Demo',
    role: 'admin', department: 'Administration', email: 'coowner@demo.local',
    createdAt: '2027-01-01T10:00:00.000Z', isOwner: true });
  await insertStaff({ id: 'delete-b', employeeId: 'EMP-00131', name: 'Delete B Demo',
    role: 'scientist', department: 'Laboratory', email: 'delete-b@demo.local',
    createdAt: '2027-01-01T11:00:00.000Z' });
  await insertStaff({ id: 'delegated-demo', employeeId: 'EMP-00132', name: 'Delegated Demo',
    role: 'admin', department: 'Administration', email: 'delegated@demo.local',
    createdAt: '2027-01-01T12:00:00.000Z', adminPermissions: ['staff_roles'] });

  // Historical snapshots carrying the old ID/name, as clinical,
  // billing and audit records store them. Renumber must not touch
  // a single byte of these.
  const snapshot = JSON.stringify({
    performedBy: { name: 'Owner Demo', employeeId: 'EMP-00001' },
    approvedBy: { name: 'Co-owner Demo', employeeId: 'EMP-00130' }
  });
  await db.prepare(
    'INSERT INTO patients (id, full_name, created_at, updated_at) VALUES (?,?,?,?)'
  ).run('PAT-DEMO-1', 'Fictional Patient', '2027-01-01T08:30:00.000Z', '2027-01-01T08:30:00.000Z');
  await db.prepare(
    'INSERT INTO encounters (visit_id, patient_id, date, status, created_at, data_json) VALUES (?,?,?,?,?,?)'
  ).run('VIS-DEMO-1', 'PAT-DEMO-1', '2027-01-01', 'Waiting', '2027-01-01T08:30:00.000Z', snapshot);
  await db.prepare(
    'INSERT INTO billing_payments (id, patient_id, visit_id, amount, method, status, ' +
    'received_by, received_by_id, created_at, data_json) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run('PAY-DEMO-1', 'PAT-DEMO-1', 'VIS-DEMO-1', 10, 'Cash', 'paid',
    'Co-owner Demo (EMP-00130)', 'coowner-demo', '2027-01-01T08:35:00.000Z', snapshot);
  await db.prepare(
    'INSERT INTO audit_log (audit_id, event, at, staff_id, by_name, role, entity, entity_id, before_json, note) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run('AUD-DEMO-1', 'staff.created', '2027-01-01T10:00:00.000Z', 'owner-demo',
    'Owner Demo', 'admin', 'staff', 'coowner-demo',
    JSON.stringify({ employeeId: 'EMP-00130' }), 'Created Co-owner Demo (EMP-00130)');

  await t.test('migration/startup does not auto-renumber; preview is creation order', async () => {
    // Backfill (what startup runs) reserves existing IDs only.
    const q = {
      postgres: false,
      all: (sql, ...p) => db.prepare(sql).all(...p),
      get: (sql, ...p) => db.prepare(sql).get(...p),
      run: (sql, ...p) => db.prepare(sql).run(...p)
    };
    await reservedIds.backfillReservedIds(q);
    const list = byId(await staffList());
    assert.equal(list['owner-demo'].employeeId, 'EMP-00001');
    assert.equal(list['coowner-demo'].employeeId, 'EMP-00130');
    assert.equal((await employeeIds.plainSequenceState()).established, false);

    const preview = await request('GET', '/api/staff/employee-ids/renumber-preview');
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.canRenumber, true);
    assert.equal(preview.body.confirmValue, 'RENUMBER EMPLOYEE IDS');
    assert.deepEqual(preview.body.staff.map(s => [s.name, s.currentEmployeeId, s.newEmployeeId]), [
      ['Owner Demo', 'EMP-00001', '1'],
      ['Delete A Demo', 'EMP-00124', '2'],
      ['Co-owner Demo', 'EMP-00130', '3'],
      ['Delete B Demo', 'EMP-00131', '4'],
      ['Delegated Demo', 'EMP-00132', '5']
    ]);
    assert.equal(preview.body.nextEmployeeId, '6');
  });

  let preRenumberCreate;
  await t.test('new staff before renumber gets next legacy EMP number, non-colliding', async () => {
    const r = await request('POST', '/api/staff', { body: {
      name: 'Pre Renumber Demo', role: 'receptionist',
      email: 'pre-renumber@demo.local', pin: '739281', department: 'Reception'
    } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    preRenumberCreate = r.body;
    assert.match(preRenumberCreate.employeeId, /^EMP-\d{5}$/);
    assert.ok(Number(preRenumberCreate.employeeId.slice(4)) > 132,
      'legacy series continues past every issued number: ' + preRenumberCreate.employeeId);
    // A typed employee ID cannot bypass the sequence.
    const manual = await request('POST', '/api/staff', { body: {
      name: 'Manual Demo', role: 'receptionist', email: 'manual@demo.local',
      pin: '739281', employeeId: '77'
    } });
    assert.equal(manual.status, 400);
    assert.equal(manual.body.error, 'employee_id_auto_assigned');
    const reuse = await request('POST', '/api/staff', { body: {
      name: 'Reuse Demo', role: 'receptionist', email: 'reuse@demo.local',
      pin: '739281', employeeId: 'EMP-00124'
    } });
    assert.equal(reuse.status, 409);
    assert.equal(reuse.body.error, 'employee_id_taken');
  });

  await t.test('non-owner blocked from preview and renumber; wrong confirm changes nothing', async () => {
    for (const actor of [
      { user: 'delegated-demo', role: 'admin', name: 'Delegated Demo' },
      { user: 'delete-a', role: 'receptionist', name: 'Delete A Demo' }
    ]) {
      const preview = await request('GET', '/api/staff/employee-ids/renumber-preview', actor);
      assert.equal(preview.status, 403, JSON.stringify(preview.body));
      const renumber = await request('POST', '/api/staff/employee-ids/renumber',
        Object.assign({}, actor, { body: { confirm: 'RENUMBER EMPLOYEE IDS' } }));
      assert.equal(renumber.status, 403, JSON.stringify(renumber.body));
    }
    const wrong = await request('POST', '/api/staff/employee-ids/renumber',
      { body: { confirm: 'renumber employee ids' } });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, 'confirm_required');
    const list = byId(await staffList());
    assert.equal(list['owner-demo'].employeeId, 'EMP-00001', 'wrong confirm changed nothing');
    assert.equal((await employeeIds.plainSequenceState()).established, false);
  });

  await t.test('owner deletes others, preview shows remaining current -> 1, 2', async () => {
    // Delegated admin also goes: only the two owners remain, exactly
    // Jacob's "delete everyone's account leaving himself and Pastor
    // Ben, so from there" — with fictional names.
    for (const id of ['delete-a', 'delete-b', 'delegated-demo', preRenumberCreate.id]) {
      const preview = await request('GET', '/api/staff/' + id + '/deletion-preview');
      assert.equal(preview.status, 200, JSON.stringify(preview.body));
      const del = await request('DELETE', '/api/staff/' + id,
        { body: { confirm: preview.body.confirmValue } });
      assert.equal(del.status, 200, JSON.stringify(del.body));
    }
    const preview = await request('GET', '/api/staff/employee-ids/renumber-preview');
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.staff.map(s => [s.name, s.currentEmployeeId, s.newEmployeeId]), [
      ['Owner Demo', 'EMP-00001', '1'],
      ['Co-owner Demo', 'EMP-00130', '2']
    ]);
    assert.equal(preview.body.nextEmployeeId, '3');
    assert.equal(preview.body.canRenumber, true);
  });

  const credentialsBefore = {};
  await t.test('typed-confirm renumber: 1, 2; login/roles/permissions/snapshots unchanged; audited', async () => {
    for (const id of ['owner-demo', 'coowner-demo']) {
      credentialsBefore[id] = await db.prepare(
        'SELECT email, pin_hash, password_hash, role, status, is_owner, ' +
        'is_builder_admin, admin_permissions_json, sidebar_permissions_json ' +
        'FROM staff WHERE id = ?').get(id);
    }
    const r = await request('POST', '/api/staff/employee-ids/renumber',
      { body: { confirm: 'RENUMBER EMPLOYEE IDS' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.staff.map(s => [s.name, s.from, s.to]), [
      ['Owner Demo', 'EMP-00001', '1'],
      ['Co-owner Demo', 'EMP-00130', '2']
    ]);
    assert.equal(r.body.nextEmployeeId, '3');

    const list = byId(await staffList());
    assert.equal(list['owner-demo'].employeeId, '1');
    assert.equal(list['coowner-demo'].employeeId, '2');
    assert.equal(list['owner-demo'].isBuilderAdmin, true);
    assert.equal(list['coowner-demo'].isOwner, true);
    for (const id of ['owner-demo', 'coowner-demo']) {
      const after = await db.prepare(
        'SELECT email, pin_hash, password_hash, role, status, is_owner, ' +
        'is_builder_admin, admin_permissions_json, sidebar_permissions_json ' +
        'FROM staff WHERE id = ?').get(id);
      assert.deepEqual(after, credentialsBefore[id], id + ' login/role/permissions unchanged');
    }
    // Historical snapshots preserve the old ID/name byte-for-byte.
    const enc = await db.prepare('SELECT data_json FROM encounters WHERE visit_id = ?').get('VIS-DEMO-1');
    assert.equal(enc.data_json, snapshot);
    const pay = await db.prepare(
      'SELECT received_by, data_json FROM billing_payments WHERE id = ?').get('PAY-DEMO-1');
    assert.equal(pay.received_by, 'Co-owner Demo (EMP-00130)');
    assert.equal(pay.data_json, snapshot);
    const oldAudit = await db.prepare(
      'SELECT before_json, note FROM audit_log WHERE audit_id = ?').get('AUD-DEMO-1');
    assert.match(oldAudit.note, /EMP-00130/);
    // Renumber itself is audited with the mapping.
    const audit = await db.prepare(
      "SELECT note, after_json FROM audit_log WHERE event = 'staff.employee_ids_renumbered'"
    ).all();
    assert.equal(audit.length, 1);
    assert.match(audit[0].note, /Owner Demo EMP-00001 -> 1/);
    assert.match(audit[0].note, /Co-owner Demo EMP-00130 -> 2/);
    // Old IDs remain reserved tombstones; new IDs reserved to person.
    assert.ok(await reservedIds.isReserved('employee', 'EMP-00001'));
    assert.ok(await reservedIds.isReserved('employee', 'EMP-00130'));
    assert.equal((await reservedIds.getReservation('employee', '1')).owner_ref, 'owner-demo');
    assert.equal((await reservedIds.getReservation('employee', '2')).owner_ref, 'coowner-demo');
    // Hand-editing an ID afterwards is refused.
    const edit = await request('PUT', '/api/staff/coowner-demo',
      { user: 'coowner-demo', name: 'Co-owner Demo', body: { employeeId: '9' } });
    assert.equal(edit.status, 400);
    assert.equal(edit.body.error, 'employee_id_renumber_only');
  });

  await t.test('next new staff is 3; delete 3 (confirm uses plain ID); next is 4, never reuse', async () => {
    const third = await request('POST', '/api/staff', { body: {
      name: 'Third Demo', role: 'receptionist', email: 'third@demo.local',
      pin: '739281', department: 'Reception'
    } });
    assert.equal(third.status, 200, JSON.stringify(third.body));
    assert.equal(third.body.employeeId, '3');

    const preview = await request('GET', '/api/staff/' + third.body.id + '/deletion-preview');
    assert.equal(preview.body.employeeId, '3');
    assert.equal(preview.body.confirmValue, '3', 'delete confirmation uses the new plain ID');
    const del = await request('DELETE', '/api/staff/' + third.body.id,
      { body: { confirm: '3' } });
    assert.equal(del.status, 200, JSON.stringify(del.body));

    const fourth = await request('POST', '/api/staff', { body: {
      name: 'Fourth Demo', role: 'scientist', email: 'fourth@demo.local',
      pin: '739281', department: 'Laboratory'
    } });
    assert.equal(fourth.status, 200, JSON.stringify(fourth.body));
    assert.equal(fourth.body.employeeId, '4', 'deleted 3 is never reused');

    // A second renumber would reuse 3 for Fourth Demo: refused.
    const againPreview = await request('GET', '/api/staff/employee-ids/renumber-preview');
    assert.equal(againPreview.body.established, true);
    assert.equal(againPreview.body.canRenumber, false);
    assert.equal(againPreview.body.nextEmployeeId, '5');
    assert.deepEqual(againPreview.body.staff.map(s => s.newEmployeeId), ['1', '2', '4']);
    const again = await request('POST', '/api/staff/employee-ids/renumber',
      { body: { confirm: 'RENUMBER EMPLOYEE IDS' } });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'employee_ids_already_plain');
    const list = byId(await staffList());
    assert.equal(list[fourth.body.id].employeeId, '4', 'second renumber changed nothing');

    // IDs allocate endpoint follows the plain sequence too (burned).
    const allocated = await request('POST', '/api/ids/allocate', { body: { type: 'employee' } });
    assert.equal(allocated.status, 201, JSON.stringify(allocated.body));
    assert.equal(allocated.body.id, '5');
    const peek = await request('POST', '/api/ids/preview',
      { body: { type: 'employee', pattern: '{seq:1}', reset: 'never' } });
    assert.equal(peek.body.nextId, '6');
  });
});

test('v8.9.52 fresh install: first employee is 1, next is 2', async () => {
  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8950-fresh-'));
  const script = path.join(freshDir, 'fresh.js');
  fs.writeFileSync(script, `
    'use strict';
    process.env.DB_PATH = ${JSON.stringify(path.join(freshDir, 'fresh.sqlite'))};
    process.env.ADMIN_EMAIL = 'first@demo.local';
    process.env.ADMIN_NAME = 'First Demo';
    process.env.ADMIN_PIN = '73928146';
    delete process.env.DATABASE_URL;
    (async () => {
      const db = require(${JSON.stringify(path.join(ROOT, 'labcore-backend', 'db'))});
      await db.ready;
      const { bootstrapFirstAdmin } = require(${JSON.stringify(path.join(ROOT, 'labcore-backend', 'utils', 'auto-bootstrap'))});
      await bootstrapFirstAdmin();
      const first = await db.prepare('SELECT id, employee_id, is_owner, is_builder_admin FROM staff').get();
      const employeeIds = require(${JSON.stringify(path.join(ROOT, 'labcore-backend', 'utils', 'employee-ids'))});
      const next = await employeeIds.allocateNextEmployeeId('second-demo', 'staff-creation');
      console.log(JSON.stringify({ first, next: next.id,
        state: await employeeIds.plainSequenceState() }));
      await db.close();
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  const run = spawnSync(process.execPath, ['--experimental-sqlite', script],
    { encoding: 'utf8', timeout: 60000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(out.first.employee_id, '1', 'fresh install first employee is 1');
  assert.equal(out.first.is_owner, 1);
  assert.equal(out.first.is_builder_admin, 1);
  assert.equal(out.next, '2');
  assert.deepEqual(out.state, { established: true, lastValue: 2 });
});

test('v8.9.52 Staff Accounts UI: owner panel, preview modal, cancel, read-only ID', () => {
  const html = read('staff-accounts.html');
  assert.match(html, /id="employeeIdPanel"/);
  assert.match(html, /Renumber Employee IDs/);
  assert.match(html, /id="renumberEmployeeIdsModal"/);
  assert.match(html, /RENUMBER EMPLOYEE IDS/);
  assert.match(html, /\/staff\/employee-ids\/renumber-preview/);
  assert.match(html, /\/staff\/employee-ids\/renumber'/);
  // Preview rows show name + current -> new.
  assert.match(html, /sa-renumber-name/);
  assert.match(html, /currentEmployeeId/);
  assert.match(html, /newEmployeeId/);
  // Cancel only closes the modal (no request is made on cancel).
  const closeFn = html.slice(html.indexOf('function closeRenumberEmployeeIdsModal'),
    html.indexOf('async function submitRenumberEmployeeIds'));
  assert.doesNotMatch(closeFn, /lcApiFetch/);
  // Employee ID field is read-only plain-number assignment now.
  assert.match(html, /id="f_employeeId" readonly/);
  assert.match(html, /Plain numbers \(1, 2, 3…\) assigned automatically/);
  assert.doesNotMatch(html, /EMP-#####/);
  // Search/filter/export/delete/My Account surfaces all read the
  // server employeeId, so the new plain ID flows through unchanged.
  assert.match(html, /Search name, employee ID, email, phone/);
  assert.match(html, /s\.employeeId \|\| ''/); // export row
  assert.match(html, /deleteAccountSub.*s\.employeeId/);
  assert.match(read('my-account.html'), /\['Employee ID',staff\.employeeId\|\|'—'\]/);
  assert.match(read('shared/labcore-staff.js'), /String\(s\.employeeId \|\| ''\)\.toLowerCase\(\)\.indexOf\(q\)/);
  // Settings no longer offers an employee ID pattern.
  assert.doesNotMatch(read('settings.html'), /key: 'employee'/);
  assert.match(read('settings.html'), /Employee IDs are plain numbers/);
  // Bootstrap paths use the plain first-employee allocation.
  assert.match(read('labcore-backend/utils/auto-bootstrap.js'), /allocateFirstEmployeeId/);
  assert.match(read('labcore-backend/bootstrap-admin.js'), /allocateFirstEmployeeId/);
  assert.match(read('labcore-backend/db/seed.js'), /allocateFirstEmployeeId/);
});

test('v8.9.52 renumber blocked when target plain ID was issued to someone else', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8950-conflict-'));
  const script = path.join(dir, 'conflict.js');
  fs.writeFileSync(script, `
    'use strict';
    process.env.DB_PATH = ${JSON.stringify(path.join(dir, 'conflict.sqlite'))};
    delete process.env.DATABASE_URL;
    (async () => {
      const db = require(${JSON.stringify(path.join(ROOT, 'labcore-backend', 'db'))});
      await db.ready;
      const reservedIds = require(${JSON.stringify(path.join(ROOT, 'labcore-backend', 'utils', 'reserved-ids'))});
      const employeeIds = require(${JSON.stringify(path.join(ROOT, 'labcore-backend', 'utils', 'employee-ids'))});
      const insert = (id, emp, name, status, at) => db.prepare(
        'INSERT INTO staff (id, employee_id, name, role, email, pin_hash, status, created_at, is_owner, is_builder_admin) ' +
        'VALUES (?,?,?,?,?,?,?,?,?,?)'
      ).run(id, emp, name, 'admin', id + '@demo.local', 'x', status, at,
        id === 'owner-demo' ? 1 : 0, id === 'owner-demo' ? 1 : 0);
      await insert('owner-demo', 'EMP-00001', 'Owner Demo', 'active', '2027-01-01T08:00:00.000Z');
      await insert('disabled-demo', 'EMP-00124', 'Disabled Demo', 'disabled', '2027-01-01T09:00:00.000Z');
      // Plain 1 was issued long ago to a since-deleted account.
      await reservedIds.reserveId('employee', '1', { ownerRef: 'deleted-demo', source: 'fixture' });
      const preview = await employeeIds.renumberPreview();
      console.log(JSON.stringify(preview));
      await db.close();
    })().catch(err => { console.error(err); process.exit(1); });
  `);
  const run = spawnSync(process.execPath, ['--experimental-sqlite', script],
    { encoding: 'utf8', timeout: 60000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const preview = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(preview.canRenumber, false);
  assert.equal(preview.conflicts.length, 1);
  assert.match(preview.conflicts[0].reason, /already issued/);
  // Disabled remaining accounts are included in creation order.
  assert.deepEqual(preview.staff.map(s => [s.name, s.newEmployeeId]), [
    ['Owner Demo', '1'], ['Disabled Demo', '2']
  ]);
});
