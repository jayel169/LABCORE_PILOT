// v8.8.2: Email/WhatsApp in-progress mask (Jacob: setup still in
// progress, mask both pages). Default in-progress per channel; patient
// sends blocked with reason in_progress; automatic scan paused (no
// historical blast on go-live); queued non-test mail paused; admin
// test sends still enqueue; marking live unblocks. Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const root = path.join(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v882-'));
process.env.DB_PATH = path.join(tempDir, 'v882.sqlite');
delete process.env.DATABASE_URL;
process.env.EMAIL_WORKER_DISABLED = 'true';
process.env.WHATSAPP_WORKER_DISABLED = 'true';
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    JWT_SECRET: 'test',
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: 'test-' + role, name: 'Test ' + role, role };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'Forbidden' });
    },
    requireStepUp(req, _res, next) { next(); }
  }
};
const email = require('../utils/email');
const wa = require('../utils/whatsapp');
const app = express();
app.use(express.json());
app.use('/api/settings', require('../routes/settings'));
app.use('/api/email', require('../routes/email'));
app.use('/api/whatsapp', require('../routes/whatsapp'));
let server; let base;
test.before(async () => {
  await db.ready;
  await db.prepare(
    'INSERT OR IGNORE INTO staff (id, name, role, pin_hash, password_hash, status, created_at, is_owner, is_builder_admin) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('test-admin', 'Test admin', 'admin', 'x', 'hash', 'active', new Date().toISOString(), 1, 1);
  const now = new Date().toISOString();
  await db.prepare('INSERT INTO patients (id, full_name, email, mobile, created_at, updated_at) VALUES (?,?,?,?,?,?)')
    .run('PAT-DEMO', 'Demo Patient', 'demo@example.test', '0244123456', now, now);
  await email.setOptin({ patientId: 'PAT-DEMO', email: 'demo@example.test', optedIn: true, source: 'test', updatedBy: 'test' });
  await wa.setOptin({ patientId: 'PAT-DEMO', phone: '0244123456', optedIn: true, source: 'test', updatedBy: 'test' });
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => {
  if (server) await new Promise(r => server.close(r));
  await db.close();
});
async function req(method, route, role, body) {
  const r = await fetch(base + route, {
    method, headers: { 'content-type': 'application/json', 'x-test-role': role || 'admin' },
    body: body == null ? undefined : JSON.stringify(body)
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

test('defaults: both channels in progress; status endpoint readable by scientist', async () => {
  assert.equal((await email.publicConfig(false)).inProgress, true);
  assert.equal((await wa.publicConfig(false)).inProgress, true);
  const s = await req('GET', '/api/settings/messaging-status', 'scientist');
  assert.equal(s.status, 200);
  assert.deepEqual(s.body, {
    email: { live: false, inProgress: true },
    whatsapp: { live: false, inProgress: true }
  });
});

test('patient sends blocked in_progress; admin test sends still enqueue', async () => {
  const e = await email.enqueueTemplate({ template: 'sample_received', patientId: 'PAT-DEMO' });
  assert.deepEqual({ queued: e.queued, reason: e.reason }, { queued: false, reason: 'in_progress' });
  const w = await wa.enqueueTemplate({ template: 'sample_received', patientId: 'PAT-DEMO' });
  assert.deepEqual({ queued: w.queued, reason: w.reason }, { queued: false, reason: 'in_progress' });
  const et = await email.enqueueTemplate({ template: 'test_message', email: 'demo@example.test' });
  assert.equal(et.queued, true);
  const wt = await wa.enqueueTemplate({ template: 'test_message', phone: '0244123456' });
  assert.equal(wt.queued, true);
  const manual = await req('POST', '/api/email/send', 'receptionist',
    { template: 'sample_received', patientId: 'PAT-DEMO' });
  // v8.9.10: receptionist blocked from messaging until channel live
  assert.equal(manual.status, 403);
  assert.match(manual.body.message, /in progress/);
});

test('automatic scan paused; queued non-test mail paused in processOutbox', async () => {
  assert.equal((await email.scanEvents()).reason, 'in_progress');
  assert.equal((await wa.scanEvents()).reason, 'in_progress');
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO email_outbox (id, patient_id, template, email, subject, body, status, provider, attempts, next_attempt_at, created_at, updated_at) VALUES ('EM-PAUSED','PAT-DEMO','sample_received','demo@example.test','s','b','queued','not_connected',0,?,?,?)")
    .run(now, now, now);
  const summary = await email.processOutbox({ sendImpl: async () => { throw new Error('must not send'); } });
  assert.equal(summary.paused >= 1, true);
  const row = await db.prepare("SELECT status FROM email_outbox WHERE id='EM-PAUSED'").get();
  assert.equal(row.status, 'queued');
});

test('marking live per channel unblocks only that channel', async () => {
  const put = await req('PUT', '/api/email/settings', 'admin', { live: true });
  assert.equal(put.status, 200);
  assert.equal(put.body.config.live, true);
  assert.equal(put.body.config.inProgress, false);
  const e = await email.enqueueTemplate({ template: 'sample_received', patientId: 'PAT-DEMO', dedupeKey: 'v882-live' });
  assert.equal(e.queued, true);
  const w = await wa.enqueueTemplate({ template: 'sample_received', patientId: 'PAT-DEMO' });
  assert.equal(w.reason, 'in_progress', 'whatsapp still masked');
  const s = await req('GET', '/api/settings/messaging-status', 'receptionist');
  assert.equal(s.body.email.live, true);
  assert.equal(s.body.whatsapp.inProgress, true);
  // non-admin cannot unmask
  const denied = await req('PUT', '/api/whatsapp/settings', 'receptionist', { live: true });
  assert.equal(denied.status, 403);
});

test('UI markers: nav badge, banners, toggles, mask helper, SW version', () => {
  assert.ok(read('shared/labcore-nav.js').includes('data-messaging-badge'));
  assert.ok(read('shared/labcore-nav.css').includes('.lc-nav-badge'));
  const helper = read('shared/labcore-messaging.js');
  assert.ok(helper.includes('in progress') && helper.includes('messaging-status'));
  for (const p of ['email.html', 'whatsapp.html']) {
    const html = read(p);
    assert.ok(html.includes('in progress'), p + ' banner');
    assert.ok(html.includes('id="setLive"'), p + ' live toggle');
    assert.ok(html.includes('manualSendCard'), p + ' non-admin manual card mask');
  }
  assert.ok(read('email.html').includes('Mark email live'));
  assert.ok(read('whatsapp.html').includes('Mark WhatsApp live'));
  for (const p of ['diagnostic-reports.html', 'radiologist-console.html', 'result-entry.html', 'sonographer.html']) {
    assert.ok(read(p).includes('labcore-messaging.js'), p + ' includes mask helper');
  }
  assert.ok(read('service-worker.js').includes('labcore-v8.9'));
});
