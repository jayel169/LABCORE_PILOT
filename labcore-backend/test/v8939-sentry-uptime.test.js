// v8.9.39 — Jacob chose Sentry + uptime alerts. Env-gated, strict
// privacy scrubbing, honest health endpoint. Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
delete process.env.SENTRY_DSN;
const sentry = require('../utils/sentry');

test('disabled cleanly without DSN; capture never throws', async () => {
  assert.equal(sentry.isEnabled(), false);
  const r = await sentry.captureException(new Error('boom'), { method: 'GET', path: '/api/patients' });
  assert.equal(r.sent, false);
  const r2 = await sentry.captureClientError({ message: 'x' }, 'admin');
  assert.equal(r2.sent, false);
});

test('scrubbing removes fictional patient/secret details', () => {
  const { scrub, scrubPath, buildEvent } = sentry._test;
  const dirty = 'Failed for Demo Patient PAT-DEMO-99 email demo@example.com ' +
    'phone 0244000000 result 12.5 password=Hunter2Demo token abcdefghijklmnopqrstuvwxyz0123456789 ' +
    'visit VIS-DEMO-1234 https://example.com/patients/PAT-DEMO-99?pin=1234';
  const clean = scrub(dirty);
  for (const leak of ['demo@example.com', '0244000000', 'Hunter2Demo',
    'PAT-DEMO-99', 'VIS-DEMO-1234', 'example.com', 'abcdefghijklmnopqrstuvwxyz']) {
    assert.ok(!clean.includes(leak), 'leaked: ' + leak + ' in ' + clean);
  }
  assert.equal(scrubPath('/api/patients/PAT-DEMO-99/orders/ORD-DEMO-1?x=1'),
    '/api/patients/:id/orders/:id');
  const event = buildEvent({
    name: 'Error', message: dirty,
    stack: 'Error: x\n at handler (/app/labcore-backend/routes/patients.js:10:5)',
    tags: { source: 'backend', role: 'scientist' },
    request: { method: 'POST', path: '/api/patients/PAT-DEMO-99' }
  });
  const serialized = JSON.stringify(event);
  for (const leak of ['demo@example.com', 'PAT-DEMO-99', 'Hunter2Demo', '0244000000']) {
    assert.ok(!serialized.includes(leak), 'event leaked ' + leak);
  }
  assert.equal(event.environment, 'production');
  assert.match(event.release, /^labcore@8\.9\.44$/);
  assert.ok(!('user' in event) && !('breadcrumbs' in event));
  assert.equal(event.request.url, '/api/patients/:id');
});

test('DSN parsing accepts Sentry shape, rejects junk', () => {
  const { parseDsn } = sentry._test;
  const ok = parseDsn('https://abc123@o123.ingest.sentry.io/456789');
  assert.equal(ok.projectId, '456789');
  assert.equal(ok.envelopeUrl, 'https://o123.ingest.sentry.io/api/456789/envelope/');
  assert.equal(parseDsn('not a dsn'), null);
  assert.equal(parseDsn(''), null);
});

test('static wiring: health, client-errors, frontend, version', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.44'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.44"));
  const server = read('labcore-backend/server.js');
  assert.match(server, /\/api\/client-errors/);
  assert.match(server, /clientErrorLimiter/);
  assert.match(server, /status\(ok \? 200 : 503\)/);
  assert.match(server, /healthCache/);
  assert.match(server, /captureException\(err, req\)/);
  const front = read('shared/labcore-sentry.js');
  assert.match(front, /unhandledrejection/);
  assert.doesNotMatch(front, /localStorage\./);
  assert.match(read('shared/labcore-nav.js'), /labcore-sentry\.js/);
  // Prior work preserved.
  assert.match(read('price-management.html'), /Sonography/);
  assert.doesNotMatch(read('price-management.html'), /Imaging \/ Radiology/);
  assert.match(read('shared/labcore-offline.js'), /Waiting to sync/);
  assert.match(read('amendment-requests.html'), /requester or the approver may revalidate/);
  assert.match(read('dashboard.html'), /p\.encounters \|\| p\.visits/);
});
