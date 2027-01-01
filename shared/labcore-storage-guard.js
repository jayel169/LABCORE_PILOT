/* LabCore storage guard (v8.5) — Jacob's localStorage audit fix.
   Sensitive data (patients, results, invoices, specimens, audit, staff,
   tokens, PINs, prices/panels/settings caches) is NEVER persisted to
   localStorage. Writes to those keys go to an in-memory map that dies with
   the page; the server is the source of truth and re-fetches on each load.
   Only non-sensitive UI preferences persist. Legacy sensitive keys left by
   older versions are purged on every page load (incl. login/logout). */
(function () {
  'use strict';
  if (window.__lcStorageGuard) return; window.__lcStorageGuard = true;
  var ALLOWED = {
    labcore_theme: 1, lc_dark_mode: 1, lc_nav_collapsed: 1,
    re_view: 1, re_after2: 1, labcore_label_template: 1, lc_pill_pos: 1, lc_bell_pos: 1, lc_nav_rail: 1, lc_sidebar_style: 1,
    lc_facility_name: 1, lc_facility_short: 1
  };
  var SENSITIVE_PREFIX = /^(hms_|labcore_|lc_)/;
  var mem = Object.create(null);
  var proto = window.Storage && Storage.prototype;
  if (!proto) return;
  var rawSet = proto.setItem, rawGet = proto.getItem, rawRemove = proto.removeItem;
  function isSensitive(key) {
    key = String(key);
    if (ALLOWED[key]) return false;
    if (/draft|pin|token|password|patient|invoice|receipt|specimen|audit|staff|user|session|result|share|deliver/i.test(key)) return true;
    return SENSITIVE_PREFIX.test(key);
  }
  function purgeLegacy() {
    try {
      var kill = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && isSensitive(k)) kill.push(k);
      }
      kill.forEach(function (k) { rawRemove.call(localStorage, k); });
      return kill.length;
    } catch (e) { return 0; }
  }
  // Minimal signed-in profile (name/role/timestamps, never a token) may live
  // in sessionStorage so page navigation keeps the session; it dies with the
  // tab and is cleared on logout. Everything else sensitive: memory only.
  function sessionKey(key) { return key === 'labcore_current_user' || key === 'labcore_current_session'; }
  proto.setItem = function (key, value) {
    if (this === window.localStorage && isSensitive(key)) {
      if (sessionKey(String(key))) { try { rawSet.call(sessionStorage, key, value); } catch (e) {} return; }
      mem[String(key)] = String(value); return;
    }
    return rawSet.apply(this, arguments);
  };
  proto.getItem = function (key) {
    if (this === window.localStorage && isSensitive(key)) {
      if (sessionKey(String(key))) { try { return rawGet.call(sessionStorage, key); } catch (e) { return null; } }
      return Object.prototype.hasOwnProperty.call(mem, String(key)) ? mem[String(key)] : null;
    }
    return rawGet.apply(this, arguments);
  };
  proto.removeItem = function (key) {
    if (this === window.localStorage && isSensitive(key)) {
      delete mem[String(key)];
      try { rawRemove.call(sessionStorage, key); } catch (e) {}
    }
    return rawRemove.apply(this, arguments);
  };
  purgeLegacy();
  window.lcPurgeSensitiveStorage = function () {
    Object.keys(mem).forEach(function (k) { delete mem[k]; });
    purgeLegacy();
    try { sessionStorage.clear(); } catch (e) {}
    // v8.9.38: the offline queue is encrypted + user-bound and is
    // deliberately PRESERVED across logout/session expiry so unsynced
    // work is never silently deleted. It replays only for its owner.
  };
  window.addEventListener('beforeunload', function () { purgeLegacy(); });
})();
