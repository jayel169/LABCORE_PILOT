// v8950-area2a.test.js — v8.9.52 AREA 2A regression tests.
// Fictional demo data only, fresh isolated DB, ephemeral port.
// Covers: (1) notifications keyed by staff ID not name (rename theft,
// same-name isolation, broadcast, legacy backfill), (2) stock bell
// notifications (request/decision/low/expiry, department-scoped,
// deduped), (3) client audit allowlist (legitimate UI events allowed,
// sensitive events not client-forgeable, sanitised note/entity).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
require('express-async-errors');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8950-area2a-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'area2a.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      req.user = {
        id: req.get('x-test-user') || 'admin-a',
        name: req.get('x-test-name') || 'Ama Admin (Demo)',
        role: req.get('x-test-role') || 'admin',
        department: req.get('x-test-dept') || '',
        effectiveRoles: [], permissions: []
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

const notify = require('../utils/notify');
const needsPricing = require('../utils/needs-pricing');

const app = express();
app.use(express.json());
app.use('/api', require('../routes/misc'));
app.use('/api/audit', require('../routes/audit'));
app.use('/api/stock', require('../routes/stock'));
app.use('/api/stock-requests', require('../routes/stock-requests'));
app.use('/api/deletion-requests', require('../routes/deletion-requests'));
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: 'server_error', message: err.message });
});

let server; let baseUrl;
async function request(method, route, { user, name, role, dept, body } = {}) {
  const headers = {
    'x-test-user': user || 'admin-a',
    'x-test-name': name || 'Ama Admin (Demo)',
    'x-test-role': role || 'admin'
  };
  if (dept) headers['x-test-dept'] = dept;
  let payload;
  if (body != null) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const response = await fetch(baseUrl + route, { method, headers, body: payload });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) { parsed = null; }
  return { status: response.status, body: parsed };
}
const ADMIN = { user: 'admin-a', name: 'Ama Admin (Demo)', role: 'admin' };
const ADMIN2 = { user: 'admin-b', name: 'Ben Admin (Demo)', role: 'admin' };
const SCI_A = { user: 'sci-a', name: 'Sam Same (Demo)', role: 'scientist', dept: 'Laboratory' };
const SCI_B = { user: 'sci-b', name: 'Sam Same (Demo)', role: 'scientist', dept: 'Laboratory' };
const RECEP = { user: 'recep-a', name: 'Ruth Recep (Demo)', role: 'receptionist' };
const SONO = { user: 'sono-a', name: 'Sue Sono (Demo)', role: 'sonographer', dept: 'Sonography' };
const RADG = { user: 'radg-a', name: 'Rita Rad (Demo)', role: 'radiographer', dept: 'Radiography' };

async function inbox(who) {
  const r = await request('GET', '/api/notifications?limit=500', who);
  assert.equal(r.status, 200);
  return r.body;
}
async function rowsFor(staffId, kind) {
  const rows = await db.prepare(
    'SELECT * FROM notifications WHERE staff_id = ? ORDER BY at ASC, id ASC').all(staffId);
  return kind ? rows.filter(r => r.kind === kind) : rows;
}

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  for (const [id, name, role, dept] of [
    ['admin-a', 'Ama Admin (Demo)', 'admin', ''],
    ['admin-b', 'Ben Admin (Demo)', 'admin', ''],
    ['sci-a', 'Sam Same (Demo)', 'scientist', 'Laboratory'],
    ['sci-b', 'Sam Same (Demo)', 'scientist', 'Laboratory'],
    ['recep-a', 'Ruth Recep (Demo)', 'receptionist', ''],
    ['sono-a', 'Sue Sono (Demo)', 'sonographer', 'Sonography'],
    ['radg-a', 'Rita Rad (Demo)', 'radiographer', 'Radiography']
  ]) {
    await db.prepare(`INSERT INTO staff (id, name, role, department, phone, pin_hash, status, created_at)
      VALUES (?, ?, ?, ?, '', 'x', 'active', ?)`).run(id, name, role, dept, now);
  }
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

/* ---------- (1) staff_id keying ---------- */

test('rename to admin name does not steal admin notifications', async () => {
  await notify.notifyStaff({ user: { id: 'system' } }, ['admin-a'], {
    kind: 'test_admin_only', title: 'Admin eyes only (Demo)',
    body: 'For Ama only', link: '/dashboard.html',
    dedupeKey: 'area2a:admin-only', includeActor: true
  });
  const row = (await rowsFor('admin-a', 'test_admin_only'))[0];
  assert.ok(row, 'admin row stored');
  assert.equal(row.staff_name, 'Ama Admin (Demo)', 'name kept as snapshot');

  // Receptionist renames herself to the admin's exact name.
  await db.prepare('UPDATE staff SET name = ? WHERE id = ?')
    .run('Ama Admin (Demo)', 'recep-a');
  const thief = { user: 'recep-a', name: 'Ama Admin (Demo)', role: 'receptionist' };
  assert.ok(!(await inbox(thief)).some(n => n.title === 'Admin eyes only (Demo)'),
    'renamed user must not see admin inbox');
  assert.ok((await inbox(ADMIN)).some(n => n.title === 'Admin eyes only (Demo)'),
    'admin still sees own notification');

  // Mark-all-read / clear as the renamed user must not touch admin rows.
  await request('POST', '/api/notifications/mark-all-read', { ...thief, body: {} });
  const after = (await rowsFor('admin-a', 'test_admin_only'))[0];
  assert.equal(Number(after.read), 0, 'admin row not marked read by namesake');

  await db.prepare('UPDATE staff SET name = ? WHERE id = ?')
    .run('Ruth Recep (Demo)', 'recep-a');
});

test('two staff with same name are isolated (read/delete/clear)', async () => {
  const sent = await notify.notifyRoles({ user: { id: 'system' } }, ['scientist'], {
    kind: 'test_same_name', title: 'Lab ping (Demo)', body: 'both Sams',
    link: '/dashboard.html', dedupeKey: 'area2a:same-name', includeActor: true
  });
  assert.equal(sent.sent, 2);
  const aRows = await rowsFor('sci-a', 'test_same_name');
  const bRows = await rowsFor('sci-b', 'test_same_name');
  assert.equal(aRows.length, 1);
  assert.equal(bRows.length, 1);
  assert.notEqual(aRows[0].id, bRows[0].id);
  assert.equal(aRows[0].staff_name, 'Sam Same (Demo)');
  assert.equal(bRows[0].staff_name, 'Sam Same (Demo)');

  // Dedupe is per staff id: re-send is a duplicate for both.
  const again = await notify.notifyRoles({ user: { id: 'system' } }, ['scientist'], {
    kind: 'test_same_name', title: 'Lab ping (Demo)', dedupeKey: 'area2a:same-name',
    includeActor: true
  });
  assert.equal(again.sent, 0);
  assert.equal(again.skippedDuplicates, 2);

  // sci-a marks read + deletes own copy; sci-b untouched.
  await request('POST', '/api/notifications/' + aRows[0].id + '/read', { ...SCI_A, body: {} });
  assert.equal(Number((await rowsFor('sci-b', 'test_same_name'))[0].read), 0);
  // sci-b cannot delete sci-a's row by guessing its id.
  await request('DELETE', '/api/notifications/' + aRows[0].id, SCI_B);
  assert.equal((await rowsFor('sci-a', 'test_same_name')).length, 1,
    'same-name colleague cannot delete my row');
  await request('DELETE', '/api/notifications/' + aRows[0].id, SCI_A);
  assert.equal((await rowsFor('sci-a', 'test_same_name')).length, 0);
  assert.equal((await rowsFor('sci-b', 'test_same_name')).length, 1);
  assert.ok((await inbox(SCI_B)).some(n => n.title === 'Lab ping (Demo)'));
});

test('broadcast is shared; clearing mine never clears yours', async () => {
  const post = await request('POST', '/api/notifications',
    { ...ADMIN, body: { title: 'Broadcast (Demo)', body: 'everyone' } });
  assert.equal(post.status, 200);
  assert.equal(post.body.broadcast, true);
  assert.equal(post.body.staffId, null);
  const row = await db.prepare('SELECT * FROM notifications WHERE id = ?').get(post.body.id);
  assert.equal(row.staff_id, null);
  assert.equal(row.staff_name, null);
  assert.ok((await inbox(SCI_A)).some(n => n.id === post.body.id));
  assert.ok((await inbox(SCI_B)).some(n => n.id === post.body.id));
  await request('POST', '/api/notifications/clear', { ...SCI_A, body: { scope: 'all' } });
  assert.ok(!(await inbox(SCI_A)).some(n => n.id === post.body.id));
  assert.ok((await inbox(SCI_B)).some(n => n.id === post.body.id),
    'broadcast survives another user clearing');
});

test('POST /notifications targets by staffId; ambiguous name refused', async () => {
  const amb = await request('POST', '/api/notifications',
    { ...ADMIN, body: { staffName: 'Sam Same (Demo)', title: 'Which Sam? (Demo)' } });
  assert.equal(amb.status, 400);
  assert.equal(amb.body.error, 'ambiguous_staff_name');

  const byId = await request('POST', '/api/notifications',
    { ...ADMIN, body: { staffId: 'sci-b', title: 'For Sam B only (Demo)' } });
  assert.equal(byId.status, 200);
  assert.equal(byId.body.staffId, 'sci-b');
  assert.ok((await inbox(SCI_B)).some(n => n.title === 'For Sam B only (Demo)'));
  assert.ok(!(await inbox(SCI_A)).some(n => n.title === 'For Sam B only (Demo)'));

  const uniqueName = await request('POST', '/api/notifications',
    { ...ADMIN, body: { staffName: 'Sue Sono (Demo)', title: 'For Sue (Demo)' } });
  assert.equal(uniqueName.status, 200);
  assert.equal(uniqueName.body.staffId, 'sono-a');

  const unknown = await request('POST', '/api/notifications',
    { ...ADMIN, body: { staffName: 'Nobody Here (Demo)', title: 'x' } });
  assert.equal(unknown.status, 404);

  // Non-admin cannot target another person by id or by name, nor broadcast.
  assert.equal((await request('POST', '/api/notifications',
    { ...SCI_A, body: { staffId: 'admin-a', title: 'phish' } })).status, 403);
  assert.equal((await request('POST', '/api/notifications',
    { ...SCI_A, body: { staffName: 'Ama Admin (Demo)', title: 'phish' } })).status, 403);
  const own = await request('POST', '/api/notifications',
    { ...SCI_A, body: { title: 'Note to self (Demo)' } });
  assert.equal(own.status, 200);
  assert.equal(own.body.staffId, 'sci-a');
  assert.ok(!(await inbox(SCI_B)).some(n => n.title === 'Note to self (Demo)'));
});

test('legacy backfill: unique name assigned, ambiguous name invisible', async () => {
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO notifications (id, staff_id, staff_name, kind, type, title, body, read, at)
    VALUES ('NOTIF-legacy-unique', NULL, 'Sue Sono (Demo)', 'legacy', 'info', 'Legacy Sue (Demo)', '', 0, ?)`).run(now);
  await db.prepare(`INSERT INTO notifications (id, staff_id, staff_name, kind, type, title, body, read, at)
    VALUES ('NOTIF-legacy-ambig', NULL, 'Sam Same (Demo)', 'legacy', 'info', 'Legacy Sam (Demo)', '', 0, ?)`).run(now);

  // Ambiguous legacy row is NOT a broadcast: neither Sam sees it.
  assert.ok(!(await inbox(SCI_A)).some(n => n.id === 'NOTIF-legacy-ambig'));
  assert.ok(!(await inbox(SCI_B)).some(n => n.id === 'NOTIF-legacy-ambig'));

  // Run the exact SQLite backfill statement shipped in db/index.js.
  const src = read('labcore-backend/db/index.js');
  const statements = src.match(/UPDATE notifications SET staff_id = \([\s\S]*?\) = 1`/g) || [];
  assert.equal(statements.length, 2, 'Postgres + SQLite backfills both present');
  assert.match(src, /ALTER TABLE notifications ADD COLUMN IF NOT EXISTS staff_id/);
  const sqliteStmt = statements.find(s => s.includes('LIMIT 1'));
  assert.ok(sqliteStmt, 'sqlite backfill found');
  await db.exec(sqliteStmt.replace(/`$/, ''));

  const unique = await db.prepare(
    "SELECT staff_id FROM notifications WHERE id = 'NOTIF-legacy-unique'").get();
  assert.equal(unique.staff_id, 'sono-a', 'unique-name legacy row backfilled');
  const ambig = await db.prepare(
    "SELECT staff_id FROM notifications WHERE id = 'NOTIF-legacy-ambig'").get();
  assert.equal(ambig.staff_id, null, 'ambiguous legacy row left unassigned');
  assert.ok((await inbox(SONO)).some(n => n.id === 'NOTIF-legacy-unique'));
});

test('deletion-request decision notifies requester by id, not namesake', async () => {
  const created = await request('POST', '/api/deletion-requests', {
    ...SCI_A,
    body: { entityType: 'vitals', entityId: 'VIT-DEMO-1',
      requestType: 'Delete entry', reason: 'Duplicate entry (Demo)' }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  // Admins were belled by id.
  assert.ok((await rowsFor('admin-a', 'deletion_request'))
    .some(r => /New admin request/.test(r.title)));
  assert.ok((await rowsFor('admin-b', 'deletion_request'))
    .some(r => /New admin request/.test(r.title)));

  const rejected = await request('POST',
    '/api/deletion-requests/' + created.body.id + '/reject',
    { ...ADMIN, body: { note: 'Keep it (Demo)' } });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.ok((await rowsFor('sci-a', 'deletion_request'))
    .some(r => r.title === 'Deletion request rejected'));
  assert.ok(!(await rowsFor('sci-b', 'deletion_request'))
    .some(r => r.title === 'Deletion request rejected'),
    'same-name colleague must not get the decision');
});

test('needs-pricing resolve removes every copy, only for that item', async () => {
  const now = new Date().toISOString();
  for (const [id, staffId, item] of [
    ['NOTIF-price-1', 'admin-a', 'Demo Panel X'],
    ['NOTIF-price-2', 'sci-a', 'Demo Panel X'],
    ['NOTIF-price-3', 'admin-a', 'Demo Panel Y']
  ]) {
    await db.prepare(`INSERT INTO notifications
      (id, staff_id, staff_name, kind, type, title, body, read, at, meta_json)
      VALUES (?, ?, 'Snapshot (Demo)', 'price_needed', 'warning', ?, '', 0, ?, ?)`)
      .run(id, staffId, 'Price needed: ' + item, now,
        JSON.stringify({ item, staffId }));
  }
  // Same title, different meta item: must survive resolving X.
  await db.prepare(`INSERT INTO notifications
    (id, staff_id, staff_name, kind, type, title, body, read, at, meta_json)
    VALUES ('NOTIF-price-4', 'admin-b', 'Snapshot (Demo)', 'price_needed',
      'warning', 'Price needed: Demo Panel X', '', 0, ?, ?)`)
    .run(now, JSON.stringify({ item: 'Other Item', staffId: 'admin-b' }));
  const removed = await needsPricing.resolvePriceNeeded('Demo Panel X');
  assert.equal(removed, 2);
  const left = await db.prepare(
    "SELECT id FROM notifications WHERE kind = 'price_needed' ORDER BY id").all();
  assert.deepEqual(left.map(r => r.id), ['NOTIF-price-3', 'NOTIF-price-4']);
});

test('no name-keyed notification SQL remains outside legacy cleanup', () => {
  for (const f of [
    'labcore-backend/utils/notify.js', 'labcore-backend/routes/misc.js',
    'labcore-backend/routes/deletion-requests.js',
    'labcore-backend/routes/critical-alerts.js',
    'labcore-backend/utils/labpower.js',
    'labcore-backend/utils/needs-pricing.js'
  ]) {
    const src = read(f);
    assert.doesNotMatch(src, /staff_name\s*=\s*\?/, f);
    assert.doesNotMatch(src, /INSERT INTO notifications \(id, staff_name/, f);
  }
  assert.match(read('labcore-backend/routes/staff.js'),
    /DELETE FROM notifications WHERE staff_id = \?/);
});

/* ---------- (2) stock bell notifications ---------- */

test('stock request bells approvers; decision bells requester only', async () => {
  const created = await request('POST', '/api/stock-requests', {
    ...SCI_A, body: { itemName: 'Demo Reagent A', quantity: 5, unit: 'pcs', urgency: 'urgent' }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const reqId = created.body.id;
  for (const adminId of ['admin-a', 'admin-b']) {
    const rows = (await rowsFor(adminId, 'stock_request'))
      .filter(r => r.title.includes('Demo Reagent A'));
    assert.equal(rows.length, 1, adminId + ' belled once');
    assert.match(rows[0].link, /^\/stock-requests\.html\?/);
    assert.match(rows[0].link, new RegExp('requestId=' + reqId));
  }
  // Department colleagues / other departments are not approvers.
  assert.equal((await rowsFor('sci-b', 'stock_request')).length, 0);
  assert.equal((await rowsFor('sono-a', 'stock_request')).length, 0);
  assert.equal((await rowsFor('sci-a', 'stock_request')).length, 0,
    'requester not belled for own creation');

  const approved = await request('PATCH', '/api/stock-requests/' + reqId,
    { ...ADMIN, body: { status: 'approved', adminNote: 'Order placed (Demo)' } });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const decided = await rowsFor('sci-a', 'stock_request_approved');
  assert.equal(decided.length, 1);
  assert.match(decided[0].body, /Order placed/);
  assert.equal((await rowsFor('sci-b', 'stock_request_approved')).length, 0,
    'same-name colleague not belled');
});

test('stock request rejected + fulfilled bell the requester', async () => {
  const r1 = await request('POST', '/api/stock-requests', {
    ...SONO, body: { itemName: 'Demo Gel', quantity: 2, unit: 'tubes' }
  });
  assert.equal(r1.status, 201, JSON.stringify(r1.body));
  await request('PATCH', '/api/stock-requests/' + r1.body.id,
    { ...ADMIN, body: { status: 'rejected', adminNote: 'Not this month (Demo)' } });
  assert.equal((await rowsFor('sono-a', 'stock_request_rejected')).length, 1);

  // Fulfil path: stock exists, request approved then fulfilled.
  const item = await request('POST', '/api/stock', {
    ...SCI_A, body: { department: 'Laboratory', name: 'Demo Reagent B',
      quantity: 10, unit: 'pcs', minLevel: 2 }
  });
  assert.equal(item.status, 201, JSON.stringify(item.body));
  const r2 = await request('POST', '/api/stock-requests', {
    ...SCI_B, body: { stockItemId: item.body.id, quantity: 3 }
  });
  assert.equal(r2.status, 201, JSON.stringify(r2.body));
  await request('PATCH', '/api/stock-requests/' + r2.body.id,
    { ...ADMIN, body: { status: 'approved' } });
  const done = await request('PATCH', '/api/stock-requests/' + r2.body.id,
    { ...ADMIN, body: { status: 'fulfilled' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await rowsFor('sci-b', 'stock_request_fulfilled')).length, 1);
  assert.equal((await rowsFor('sci-a', 'stock_request_fulfilled')).length, 0);
  // Idempotent re-fulfil does not re-bell.
  await request('PATCH', '/api/stock-requests/' + r2.body.id,
    { ...ADMIN, body: { status: 'fulfilled' } });
  assert.equal((await rowsFor('sci-b', 'stock_request_fulfilled')).length, 1);
});

test('low-stock and expiry bells are department-scoped and deduped', async () => {
  const soon = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const item = await request('POST', '/api/stock', {
    ...SCI_A, body: { department: 'Laboratory', name: 'Demo Low Reagent',
      quantity: 3, unit: 'pcs', minLevel: 5, expiryDate: soon }
  });
  assert.equal(item.status, 201, JSON.stringify(item.body));
  // Laboratory staff + admins hear it; Sonography/Radiography do not.
  for (const id of ['sci-a', 'sci-b', 'admin-a', 'admin-b']) {
    assert.equal((await rowsFor(id, 'stock_low'))
      .filter(r => r.title.includes('Demo Low Reagent')).length, 1, id + ' low bell');
    assert.equal((await rowsFor(id, 'stock_expiring_soon'))
      .filter(r => r.title.includes('Demo Low Reagent')).length, 1, id + ' expiry bell');
  }
  for (const id of ['sono-a', 'radg-a', 'recep-a']) {
    assert.equal((await rowsFor(id, 'stock_low'))
      .filter(r => r.title.includes('Demo Low Reagent')).length, 0, id + ' must not hear Lab stock');
  }
  const lowRow = (await rowsFor('admin-a', 'stock_low'))
    .find(r => r.title.includes('Demo Low Reagent'));
  assert.match(lowRow.link, /^\/stock\.html\?/);

  // Summary sweep + another movement same day: deduped, still one each.
  await request('GET', '/api/stock/summary?department=Laboratory', SCI_A);
  await request('POST', '/api/stock/' + item.body.id + '/movements',
    { ...SCI_A, body: { type: 'issue', quantity: 1 } });
  await request('GET', '/api/stock/summary', ADMIN);
  await request('GET', '/api/stock?department=Laboratory', SCI_B);
  assert.equal((await rowsFor('admin-a', 'stock_low'))
    .filter(r => r.title.includes('Demo Low Reagent')).length, 1, 'deduped per day');
  assert.equal((await rowsFor('sci-a', 'stock_expiring_soon'))
    .filter(r => r.title.includes('Demo Low Reagent')).length, 1, 'expiry deduped');
});

/* ---------- (3) audit allowlist ---------- */

test('audit: legitimate UI events allowed as client.* and sanitised', async () => {
  for (const event of ['report.printed', 'report.saved_pdf', 'label.printed',
    'attachment.print_preview', 'result.validated', 'critical.acked',
    'specimen.received', 'receipt.printed']) {
    const r = await request('POST', '/api/audit', {
      ...SCI_A, body: { event, entity: 'order',
        entityId: 'Full Blood Count (FBC)@VIS-DEMO-1',
        patientId: 'PAT-DEMO-1', visitId: 'VIS-DEMO-1',
        patientName: 'Should Not Store (Demo)',
        before: { secret: 'x' }, after: { status: 'Validated' },
        note: 'ok\nwith\tcontrols ' + 'x'.repeat(600) }
    });
    assert.equal(r.status, 200, event);
    const row = await db.prepare(
      'SELECT * FROM audit_log WHERE event = ? ORDER BY id DESC LIMIT 1')
      .get('client.' + event);
    assert.ok(row, event + ' stored namespaced');
    assert.equal(row.entity, 'order');
    assert.equal(row.entity_id, 'Full Blood Count (FBC)@VIS-DEMO-1');
    assert.equal(row.patient_name, '', 'client patientName ignored');
    assert.equal(row.before_json, null, 'client before snapshot ignored');
    assert.equal(row.after_json, null, 'client after snapshot ignored');
    assert.ok(row.note.length <= 500, 'note capped');
    assert.doesNotMatch(row.note, /[\n\t]/, 'note controls collapsed');
  }
  // Markup entity / id dropped to null, event still recorded.
  const r = await request('POST', '/api/audit', {
    ...SCI_A, body: { event: 'report.viewed', entity: '<script>alert(1)</script>',
      entityId: '"><svg onload=alert(1)>', patientId: 'PAT 1; DROP', note: 'viewed' }
  });
  assert.equal(r.status, 200);
  const row = await db.prepare(
    "SELECT * FROM audit_log WHERE event = 'client.report.viewed' ORDER BY id DESC LIMIT 1").get();
  assert.equal(row.entity, '');
  assert.equal(row.entity_id, '');
  assert.equal(row.patient_id, '');
});

test('audit: sensitive events cannot be client-forged', async () => {
  const forged = [
    'staff.created', 'staff.updated', 'staff.deleted', 'staff.disabled',
    'staff.enabled', 'staff.pin_reset', 'price.changed', 'session.login',
    'session.logout', 'settings.updated', 'settings.reset',
    'ranges.seeded_urinalysis', 'backup.completed', 'backup.restored',
    'security.alert', 'refund.completed', 'bill.paid', 'patient.registered',
    'deletion.request.approved', 'stock_request.approved',
    'client.report.printed', 'REPORT.PRINTED', ''
  ];
  for (const event of forged) {
    const r = await request('POST', '/api/audit',
      { ...ADMIN, body: { event, entity: 'staff', entityId: 'sci-a', note: 'forged' } });
    assert.equal(r.status, 403, event || '(empty)');
    if (event) {
      const row = await db.prepare(
        'SELECT COUNT(*) AS n FROM audit_log WHERE event = ?').get('client.' + event);
      assert.equal(Number(row.n), 0, event + ' not stored');
    }
  }
});

test('audit: every frontend caller is allowed or deliberately sensitive', () => {
  const auditRoute = require('../routes/audit');
  const allowed = auditRoute.CLIENT_AUDIT_EVENTS;
  assert.ok(allowed instanceof Set);
  // Sensitive categories never in the allowlist.
  for (const event of allowed) {
    assert.doesNotMatch(event,
      /^(staff|price|session|settings|ranges|backup|security|refund|billing)\./, event);
  }
  const sensitiveCallers = new Set([
    'staff.created', 'staff.updated', 'staff.pin_reset', 'staff.disabled',
    'staff.enabled', 'staff.deleted', 'price.changed',
    'session.login', 'session.logout', 'settings.updated', 'settings.reset'
  ]);
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'labcore-backend') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|html)$/.test(entry.name)) files.push(full);
    }
  };
  walk(root);
  const seen = new Set();
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:lcAudit|auditLog|audit)\('([a-z][a-z0-9._-]*)'/g)) {
      seen.add(m[1]);
    }
    // Ternary callers: report.saved_word/pdf, result.draft/prelim/submitted.
    for (const line of src.split('\n')) {
      if (!/(lcAudit|auditLog|\baudit\()/.test(line)) continue;
      for (const m of line.matchAll(/'((?:report|result)\.[a-z_]+)'/g)) seen.add(m[1]);
    }
  }
  assert.ok(seen.size >= 30, 'frontend callers found: ' + seen.size);
  for (const event of seen) {
    assert.ok(allowed.has(event) || sensitiveCallers.has(event),
      'frontend audit event neither allowed nor known-sensitive: ' + event);
  }
});
