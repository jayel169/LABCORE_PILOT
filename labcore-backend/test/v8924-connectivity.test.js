// v8.9.25 — connectivity pill false "Server unreachable" (Jacob photo,
// Receipts page, while /api/health returned 200). Health is the
// reachability source of truth; queue-count failures never mark the
// server unreachable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('v8.9.25 connectivity: health first, honest states', () => {
  const src = read('shared/labcore-connectivity.js');
  assert.ok(src.includes("fetchWithTimeout(base + '/health'"), 'health polled');
  assert.ok(src.includes("cache: 'no-store'"), 'no-store');
  assert.ok(src.includes("credentials: 'include'"), 'credentials include');
  assert.ok(src.includes('AbortController'), 'timeout via abort');
  assert.ok(src.includes("res.status === 401") && src.includes("renderPill('session')"), '401 = session expired');
  assert.ok(src.includes("res.status === 403") && src.includes("renderPill('permission')"), '403 = limited access');
  assert.ok(src.includes('Session expired — tap to sign in again'));
  assert.ok(src.includes('Online · limited access'));
  assert.ok(src.includes("window.addEventListener('focus'"), 'recheck on focus');
  assert.ok(src.includes("window.addEventListener('online'"), 'recheck on online');
  assert.ok(src.includes('lcRecheckConnectivity'), 'manual recheck exposed');
  // counts failure falls back to online, never unreachable
  assert.ok(/catch \(countsErr\) \{\s*renderPill\('online'\)/.test(src));
  assert.ok(read('service-worker.js').includes('labcore-v8.9.52'), 'SW bumped');
  assert.ok(read('receipts.html').includes('?v=8.9.52'), 'receipts assets bumped');
});
