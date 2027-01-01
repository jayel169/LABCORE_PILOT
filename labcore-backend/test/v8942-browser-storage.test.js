// v8.9.43 — Jacob: fix localStorage issue first. No sensitive data in
// browser localStorage/sessionStorage. Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

function frontendFiles() {
  const out = [];
  for (const name of fs.readdirSync(root)) {
    if (name.endsWith('.html')) out.push(name);
  }
  for (const dir of ['shared', 'shared/pages']) {
    for (const name of fs.readdirSync(path.join(root, dir))) {
      if (name.endsWith('.js')) out.push(dir + '/' + name);
    }
  }
  return out;
}

test('no patient-cache or client-audit storage access remains', () => {
  for (const f of frontendFiles()) {
    const src = read(f);
    assert.ok(!/localStorage\.(getItem|setItem)\(['"]hms_(patients_v3|lab_orders)/.test(src), f);
    assert.ok(!/sessionStorage\.(getItem|setItem)\(['"]hms_/.test(src), f);
    if (f !== 'shared/labcore-storage-guard.js') {
      assert.ok(!src.includes("'labcore_audit_log'") || f === 'shared/labcore-staff.js' && src.includes('derived from'),
        f + ' still references labcore_audit_log');
    }
  }
  const audit = read('shared/labcore-audit.js');
  assert.ok(!audit.includes('localStorage'), 'audit bus must be memory-only');
  assert.ok(audit.includes('lcAuditEntries'));
});

test('legacy role-PIN code removed from labcore-auth', () => {
  const auth = read('shared/labcore-auth.js');
  for (const bad of ['hashPin', 'defaultPin', 'labcore_pin_', 'lcVerifyRolePin', 'lcSetRolePin', 'lcAttemptLogin']) {
    assert.ok(!auth.includes(bad), 'auth still contains ' + bad);
  }
  assert.ok(auth.includes('lcRefreshUserFromServer'));
  assert.ok(auth.includes('/api/auth/me'));
});

test('every literal storage key is guard-covered or an allowlisted preference', () => {
  const guard = read('shared/labcore-storage-guard.js');
  const allowed = new Set([...guard.matchAll(/(\w+): 1/g)].map(m => m[1]));
  for (const f of frontendFiles()) {
    const src = read(f);
    for (const m of src.matchAll(/(?:localStorage|sessionStorage)\.setItem\(['"]([^'"]+)['"]/g)) {
      const key = m[1];
      const covered = allowed.has(key) || /^(hms_|labcore_|lc_)/.test(key);
      assert.ok(covered, f + ' writes uncovered key ' + key);
    }
  }
  // Every page loads the guard.
  for (const f of frontendFiles().filter(f => f.endsWith('.html'))) {
    assert.ok(read(f).includes('labcore-storage-guard.js?v=8.9.43'), f + ' missing guard');
  }
});

/* Behavioural: run the guard in a VM with fake storages. */
function makeStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: i => [...map.keys()][i] ?? null,
    clear: () => map.clear(),
    _map: map
  };
}
function loadGuard(seedLocal, seedSession) {
  const local = makeStorage(); const session = makeStorage();
  Object.entries(seedLocal || {}).forEach(([k, v]) => local._map.set(k, v));
  Object.entries(seedSession || {}).forEach(([k, v]) => session._map.set(k, v));
  class Storage {}
  // Route prototype methods to the instance's backing map via `this`.
  Storage.prototype.setItem = function (k, v) { this._map.set(String(k), String(v)); };
  Storage.prototype.getItem = function (k) { return this._map.has(String(k)) ? this._map.get(String(k)) : null; };
  Storage.prototype.removeItem = function (k) { this._map.delete(String(k)); };
  Object.setPrototypeOf(local, Storage.prototype);
  Object.setPrototypeOf(session, Storage.prototype);
  const window = {
    Storage, localStorage: local, sessionStorage: session,
    addEventListener: () => {}
  };
  window.window = window;
  const ctx = vm.createContext({ window, localStorage: local, sessionStorage: session, Storage, console });
  vm.runInContext(read('shared/labcore-storage-guard.js'), ctx);
  return { window, local, session };
}

test('guard purges seeded legacy sensitive keys, keeps prefs + sanitized profile', () => {
  const { local, session } = loadGuard(
    { hms_patients_v3: '[{"name":"Demo Patient"}]', labcore_audit_log: '[{"patientName":"Demo"}]',
      labcore_token: 'secret', labcore_pin_admin: 'h123', lc_invoices: '[]',
      labcore_theme: 'dark', lc_sidebar_style: 'rail' },
    { labcore_current_user: JSON.stringify({ role: 'admin', name: 'Demo Admin', id: 'STF-1',
        employeeId: 'EMP-9', department: 'Lab', wardIds: ['W1'], pinHash: 'h9' }),
      labcore_label_preselect: '["SPC-1"]' });
  for (const k of ['hms_patients_v3', 'labcore_audit_log', 'labcore_token', 'labcore_pin_admin', 'lc_invoices']) {
    assert.equal(local._map.has(k), false, k + ' not purged');
  }
  assert.equal(local._map.get('labcore_theme'), 'dark');
  assert.equal(session._map.has('labcore_label_preselect'), false);
  const profile = JSON.parse(session._map.get('labcore_current_user'));
  assert.equal(profile.role, 'admin');
  assert.ok(!('employeeId' in profile) && !('department' in profile) &&
    !('wardIds' in profile) && !('pinHash' in profile), 'profile not sanitized');
});

test('guard diverts sensitive writes to memory in both storages', () => {
  const { window, local, session } = loadGuard({}, {});
  local.setItem('hms_patients_v3', '[{"name":"Demo Patient"}]');
  session.setItem('labcore_receipts', '[{"total":100}]');
  local.setItem('labcore_staff_v1', '[{"pinHash":"h1"}]');
  assert.equal(local._map.size, 0);
  assert.equal(session._map.size, 0);
  assert.equal(local.getItem('hms_patients_v3'), '[{"name":"Demo Patient"}]'); // page memory
  window.lcMemSetPatients([{ id: 'PAT-DEMO-1', name: 'Demo Patient' }]);
  assert.equal(window.lcMemPatients()[0].name, 'Demo Patient');
  assert.equal(local._map.size, 0);
  window.lcPurgeSensitiveStorage();
  assert.equal(window.lcMemPatients().length, 0);
  assert.equal(local.getItem('hms_patients_v3'), null);
});

test('version wiring v8.9.43', () => {
  assert.ok(read('service-worker.js').includes('labcore-v8.9.43'));
  assert.match(read('package.json'), /"version": "8\.9\.43"/);
  assert.ok(read('dashboard.html').includes("What's new in v8.9.43"));
  assert.ok(read('dashboard.html').includes('Browser storage cleaned up'));
});
