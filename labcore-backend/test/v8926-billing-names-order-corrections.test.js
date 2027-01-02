// v8.9.26 — Jacob: registered patient names not visible in Billing;
// "where's my order correction where the admin can see requests made
// to delete items etc".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('billing reads server encounters, shows new patient names', () => {
  const billing = read('billing.html');
  assert.ok(billing.includes('patient.encounters || patient.visits'),
    'billing normalises encounters/visits');
  assert.ok(!billing.includes('if (!hasCharges && !hasOrders) return;'),
    'no-charge newly registered visit still listed');
  assert.ok(billing.includes('patient.fullName || patient.name'),
    'name fallback present');
  assert.ok(billing.includes('[b.patientName, b.patientId, b.visitId, b.service]'),
    'search null-safe');
});

test('order corrections discoverable in Admin & Management', () => {
  const tabs = read('shared/labcore-admin-tabs.js');
  assert.ok(tabs.includes("'Order Corrections', 'admin-orders.html'"),
    'admin tab present');
  assert.ok(tabs.includes("'deletion_approvals'"),
    'delegated tick key wired');
  const hub = read('admin-management.html');
  assert.ok(hub.includes("'Order Corrections', 'admin-orders.html'"),
    'hub card present');
  const page = read('admin-orders.html');
  assert.ok(page.includes('Order Corrections &amp; Deletion Requests'),
    'page heading clear');
  assert.ok(!page.includes('using demo data'),
    'no fake demo requests on load failure');
  assert.ok(page.includes('/deletion-requests?status=all'),
    'queue reads real requests');
});

test('version bumped to 8.9.36', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.46'));
  assert.ok(read('billing.html').includes('?v=8.9.46'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.46"));
});
