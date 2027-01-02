/* LabCore storage guard (v8.5, hardened v8.9.43) — Jacob's rule:
   NO sensitive data in browser localStorage/sessionStorage: patients,
   visits, invoices/payments, specimens, results, audit entries with
   identifiers, staff records, PIN/password hashes, tokens/sessions,
   commission, imaging/report data.
   - Writes to sensitive keys go to an in-memory map that dies with the
     page; the server is the source of truth and re-fetches on load.
   - Both localStorage AND sessionStorage are intercepted (v8.9.43).
   - The only exception is a minimal signed-in profile in
     sessionStorage (role/name/own email for the mini re-login/sidebar ticks/timestamps + staff id for
     offline-queue binding; never a token, PIN, employee id, department
     or ward list). It dies with the tab and is cleared on logout.
     The full profile is refreshed from GET /api/auth/me into memory.
   - Only harmless UI preferences persist in localStorage.
   - Legacy sensitive keys left by older versions are purged from both
     storages on every page load (incl. login) and on logout.
   - The encrypted, user-bound IndexedDB offline queue/drafts are the
     approved secure design and are deliberately preserved. */
(function () {
  'use strict';
  if (window.__lcStorageGuard) return; window.__lcStorageGuard = true;
  var ALLOWED = {
    labcore_theme: 1, lc_dark_mode: 1, lc_nav_collapsed: 1,
    re_view: 1, re_after2: 1, labcore_label_template: 1, lc_pill_pos: 1, lc_bell_pos: 1, lc_nav_rail: 1, lc_sidebar_style: 1,
    lc_facility_name: 1, lc_facility_short: 1, printPaperPreference: 1
  };
  var LEGACY_KEYS = [
    'hms_patients_v3', 'hms_lab_orders', 'labcore_audit_log',
    'labcore_token', 'labcore_staff_v1', 'labcore_receipts',
    'lc_invoices', 'labcore_specimens', 'labcore_shares',
    'labcore_deliveries', 'labcore_merge_undo', 'labcore_label_preselect',
    'labcore_label_print_log', 'labcore_critical_seen_v1'
  ];
  var SENSITIVE_PREFIX = /^(hms_|labcore_|lc_)/;
  var mem = Object.create(null);
  var proto = window.Storage && Storage.prototype;
  if (!proto) return;
  var rawSet = proto.setItem, rawGet = proto.getItem, rawRemove = proto.removeItem;
  function isSensitive(key) {
    key = String(key);
    if (ALLOWED[key]) return false;
    if (LEGACY_KEYS.indexOf(key) !== -1) return true;
    if (/draft|pin|token|password|patient|invoice|receipt|specimen|audit|staff|user|session|result|share|deliver|commission|payment|visit|order|report|imaging|dicom/i.test(key)) return true;
    return SENSITIVE_PREFIX.test(key);
  }
  function sessionKey(key) { return key === 'labcore_current_user' || key === 'labcore_current_session'; }
  var PROFILE_FIELDS = ['role', 'roleLabel', 'customRoleName', 'name', 'email', 'id', 'staffId',
    'sidebarPages', 'isOwner', 'isBuilderAdmin', 'delegatedAdmin', 'adminPermissions',
    'permissions', 'effectiveRoles', 'loggedInAt', 'lastActivityAt'];
  function sanitizeProfile(value) {
    try {
      var u = JSON.parse(value);
      if (!u || typeof u !== 'object') return value;
      var out = {};
      PROFILE_FIELDS.forEach(function (f) { if (u[f] !== undefined) out[f] = u[f]; });
      return JSON.stringify(out);
    } catch (e) { return value; }
  }
  function purgeStorage(store, keepSessionProfile) {
    try {
      var kill = [];
      for (var i = 0; i < store.length; i++) {
        var k = store.key(i);
        if (!k) continue;
        if (keepSessionProfile && sessionKey(k)) continue;
        if (isSensitive(k)) kill.push(k);
      }
      kill.forEach(function (k) { rawRemove.call(store, k); });
      return kill.length;
    } catch (e) { return 0; }
  }
  function purgeLegacy() {
    var n = purgeStorage(localStorage, false);
    n += purgeStorage(sessionStorage, true);
    try {
      var raw = rawGet.call(sessionStorage, 'labcore_current_user');
      if (raw) rawSet.call(sessionStorage, 'labcore_current_user', sanitizeProfile(raw));
    } catch (e) {}
    return n;
  }
  proto.setItem = function (key, value) {
    var k = String(key);
    if (isSensitive(k)) {
      if (sessionKey(k)) {
        try { rawSet.call(sessionStorage, k, sanitizeProfile(String(value))); } catch (e) {}
        return;
      }
      mem[k] = String(value); return;
    }
    return rawSet.apply(this, arguments);
  };
  proto.getItem = function (key) {
    var k = String(key);
    if (isSensitive(k)) {
      if (sessionKey(k)) { try { return rawGet.call(sessionStorage, k); } catch (e) { return null; } }
      return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null;
    }
    return rawGet.apply(this, arguments);
  };
  proto.removeItem = function (key) {
    var k = String(key);
    if (isSensitive(k)) {
      delete mem[k];
      try { rawRemove.call(sessionStorage, k); } catch (e) {}
      try { rawRemove.call(localStorage, k); } catch (e) {}
      return;
    }
    return rawRemove.apply(this, arguments);
  };
  /* Memory-only patient/order cache (v8.9.43): replaces every former
     hms_patients_v3 / hms_lab_orders localStorage access. Data lives
     only for this page; the server re-fetches on navigation/reload. */
  function clone(v) { try { return v == null ? v : JSON.parse(JSON.stringify(v)); } catch (e) { return v; } }
  window.lcMemPatients = function () { return clone(mem.__lcPatients || []); };
  window.lcMemPatientsOrNull = function () { return mem.__lcPatients ? clone(mem.__lcPatients) : null; };
  window.lcMemSetPatients = function (list) { mem.__lcPatients = clone(Array.isArray(list) ? list : []); };
  window.lcMemLabOrders = function () { return clone(mem.__lcLabOrders || []); };
  window.lcMemSetLabOrders = function (list) { mem.__lcLabOrders = clone(Array.isArray(list) ? list : []); };
  purgeLegacy();
  window.lcPurgeSensitiveStorage = function () {
    Object.keys(mem).forEach(function (k) { delete mem[k]; });
    purgeStorage(localStorage, false);
    try { sessionStorage.clear(); } catch (e) {}
    // The offline queue is encrypted + user-bound and is deliberately
    // PRESERVED across logout/session expiry so unsynced work is never
    // silently deleted. It replays only for its owner.
  };
  window.addEventListener('beforeunload', function () { purgeLegacy(); });
})();
