// shared/labcore-settings.js
// LabCore Facility Settings
// Stores facility identity, contact, location, signatory, report defaults,
// workflow defaults, and theme colors. Nothing about the facility is
// hardcoded anywhere in the app — every printed document reads from here.
(function () {
  'use strict';

  if (window.__lcSettingsLoaded) return;
  window.__lcSettingsLoaded = true;

  var STORAGE_KEY = 'labcore_settings_v1';

  /* =========================================================
     DEFAULTS — everything the operator must fill in is blank.
     Only truly neutral workflow defaults are pre-set.
     ========================================================= */
  var DEFAULTS = {
    // Identity
    facilityName: '',
    facilityShort: '',
    logoDataUrl: '',

    // Contact
    phonePrimary: '',
    phoneSecondary: '',
    email: '',
    website: '',

    // Location
    addressLine1: '',
    addressLine2: '',
    city: '',
    region: '',
    country: '',

    // Lab director / signatory
    directorName: '',
    signatureDataUrl: '',

    // Report defaults
    reportFooter: '',
    reportValidityNote: '',
    confidentialityNote: '',

      // Workflow
    currency: 'GHS',
    defaultTatHours: 24,
    dateFormat: 'DD/MM/YYYY',
    timeFormat: '24h',

    // Per-panel TAT SLAs — map of panelCode -> hours
    // e.g. { "FBC": 2, "CULT": 48 }
    panelTatSla: {},

    // Theme
    brandPrimary: '#0E6B61',
    brandAccent: '#B8892E',
    sidebarStyle: 'dark',
    density: 'comfortable',
    pageBg: '#F4F7F6',
    sidebarColor: '#072925',
    textSize: 'normal',
    radius: 'rounded',

    // Operations
    licenceNumber: '',
    requirePrice: true,
    sessionTimeoutMin: 30,
    autoPrintReceipt: true,
    showQrOnReports: true,
    defaultPriority: 'Routine',
    receiptPaper: 'a5',
    receiptWidth: '148mm',
    receiptHeight: '210mm',
    receiptPaperDefaultVersion: '8.9.49-a5',
    labelTemplate: null,
    receiptFooter: '',
    taxRate: 0,
    openingHours: '',
    allowPartialPrint: true,

    // Diagnostic payment controls
    payEnforce: true,
    payRequireBeforeSpecimens: true,
    payRequireBeforeResults: true,
    payRequireBeforeImaging: true,
    payAllowStat: false,
    payAllowEmergency: false,
    payAllowInsured: false,
    payZeroBilledIsPaid: false,
    payListDays: 30
  };

  /* =========================================================
     STORAGE
     ========================================================= */
  function readRaw() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      return (obj && typeof obj === 'object') ? obj : null;
    } catch (e) { return null; }
  }

  function writeRaw(obj) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
      return true;
    } catch (e) {
      console.warn('lcSettings: write failed', e);
      return false;
    }
  }

  /* =========================================================
     MIGRATION — pull legacy facility fields from the old
     receipt facility store (labcore_receipt_facility) so
     existing installs don't lose their name/address/phone.
     ========================================================= */
  function migrateLegacy() {
    if (readRaw()) return;   // already have settings — don't touch
    try {
      var legacyRaw = localStorage.getItem('labcore_receipt_facility');
      if (!legacyRaw) return;
      var legacy = JSON.parse(legacyRaw);
      if (!legacy || typeof legacy !== 'object') return;

      var seed = Object.assign({}, DEFAULTS);
      if (legacy.name)     seed.facilityName  = legacy.name;
      if (legacy.phone)    seed.phonePrimary  = legacy.phone;
      if (legacy.email)    seed.email         = legacy.email;
      if (legacy.address)  seed.addressLine1  = legacy.address;
      if (legacy.footer)   seed.reportFooter  = legacy.footer;

      writeRaw(seed);
      console.log('🌱 lcSettings: migrated legacy facility fields');
    } catch (e) {}
  }

  migrateLegacy();

  /* =========================================================
     GET / SET
     ========================================================= */
  function current(key) {
    var stored = readRaw() || {};
    var merged = Object.assign({}, DEFAULTS, stored);
    if (merged.idFormats && merged.idFormats.visit &&
        /\-ENC\-|\{?ENC\}?/i.test(String(merged.idFormats.visit.pattern || ''))) {
      merged.idFormats.visit.pattern =
        '{facilityShort}-{YYYY}{MM}{DD}-{seq:4}';
      writeRaw(merged);
    }
    // v8.7.1: lcSettings.get('facilityName') must return the value, not the
    // whole object — callers in auth/report-centre relied on the key form
    // and silently got an object (facility name never showed).
    if (typeof key === 'string' && key) return merged[key];
    return merged;
  }

  function set(key, value) {
    if (!key) return false;
    var obj = current();
    obj[key] = value;
    return writeRaw(obj);
  }

  function setAll(patch) {
    if (!patch || typeof patch !== 'object') return false;
    var obj = current();
    Object.keys(patch).forEach(function (k) { obj[k] = patch[k]; });
    return writeRaw(obj);
  }

  function reset() {
    return writeRaw(Object.assign({}, DEFAULTS));
  }

  async function syncFromServer() {
    if (typeof window.lcApiFetch !== 'function' ||
        (typeof window.lcGetToken === 'function' && !window.lcGetToken())) {
      return { source: 'local' };
    }
    var serverSettings = await window.lcApiFetch('/settings');
    if (!serverSettings || typeof serverSettings !== 'object' || Array.isArray(serverSettings)) {
      throw new Error('The server returned invalid facility settings.');
    }
    var merged = Object.assign({}, DEFAULTS, serverSettings);
    if (!writeRaw(merged)) {
      throw new Error('Facility settings were loaded but could not be cached in this browser.');
    }
    // v8.7.1: the server copy wins over stale browser prefs, so an admin's
    // saved sidebar style / facility name reaches every browser (a leftover
    // lc_sidebar_style preview used to override the saved style forever).
    try {
      if (merged.sidebarStyle) localStorage.setItem('lc_sidebar_style', merged.sidebarStyle);
      if (merged.facilityName) localStorage.setItem('lc_facility_name', merged.facilityName);
      if (merged.facilityShort) localStorage.setItem('lc_facility_short', merged.facilityShort);
      // v8.9.49: facility receipt default wins over a stale device paper
      // preference. Explicit choices still work in the open receipt modal,
      // but the next receipt opens at the facility default (A5 unless an
      // admin later changes it in Settings).
      var receiptPaper = ['a4','a5','a6','58mm','80mm','custom'].includes(merged.receiptPaper)
        ? merged.receiptPaper : 'a5';
      localStorage.setItem('printPaperPreference', JSON.stringify({
        paper: receiptPaper,
        orientation: 'portrait',
        customWidthMm: parseFloat(merged.receiptWidth) || 148,
        customHeightMm: parseFloat(merged.receiptHeight) || 210
      }));
    } catch (e) {}
    applyTheme();
    try {
      window.dispatchEvent(new CustomEvent('lc-settings-updated', { detail: merged }));
    } catch (e) {}
    return { source: 'server', settings: merged };
  }

  /* =========================================================
     RELOAD — force `current()` to re-read from localStorage.
     `current()` already reads fresh from storage on every call,
     so reload() is a no-op passthrough, but we expose it for
     cross-tab sync listeners that expect a reload() method.
     ========================================================= */
  function reload() {
    return current();
  }

  /* =========================================================
     CONVENIENCE HELPERS — used by print / receipt / label
     modules. Each returns a string that is safe to display
     even when the operator hasn't configured the field yet.
     ========================================================= */

  function valOr(key, fallback) {
    var v = current()[key];
    return (v != null && String(v).trim() !== '') ? String(v) : (fallback || '');
  }

  // v8.8 white-label: patient/client-facing outputs use facility settings;
  // neutral fallback, never the software name.
  function facilityName()  { return valOr('facilityName',  'Diagnostic Centre'); }
  function facilitySlug() {
    var base = valOr('facilityShort', '') || valOr('facilityName', '') || 'Diagnostic Centre';
    return base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'diagnostic-centre';
  }
  function facilityPrefix() {
    var base = valOr('facilityShort', '') || valOr('facilityName', '');
    var clean = base.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    return clean || 'DC';
  }
  function facilityShort() { return valOr('facilityShort', ''); }

  function phoneLine() {
    var c = current();
    var parts = [];
    if (c.phonePrimary)   parts.push(c.phonePrimary);
    if (c.phoneSecondary) parts.push(c.phoneSecondary);
    return parts.join(' / ');
  }

  function locationLine() {
    var c = current();
    var parts = [];
    [c.city, c.region, c.country].forEach(function (p) {
      if (p && String(p).trim()) parts.push(String(p).trim());
    });
    return parts.join(', ');
  }

  function addressBlock() {
    var c = current();
    return [c.addressLine1, c.addressLine2, locationLine()]
      .filter(function (s) { return s && String(s).trim(); })
      .join('\n');
  }

  function reportFooter() {
    return valOr('reportFooter', '');
  }

  function currency()  { return valOr('currency',  'GHS'); }
  function dateFormat() { return valOr('dateFormat', 'DD/MM/YYYY'); }
  function timeFormat() { return valOr('timeFormat', '24h'); }
  function defaultTatHours() {
    var n = Number(current().defaultTatHours);
    return (n > 0) ? n : 24;
  }

  function logoDataUrl()      { return current().logoDataUrl || ''; }
  function signatureDataUrl() { return current().signatureDataUrl || ''; }

  /* =========================================================
     APPLY THEME — writes brand colors into CSS variables
     on :root so the whole app picks them up.
     ========================================================= */
  function applyTheme() {
    var c = current();
    /* v8.9.9 design system: the old shipped defaults (navy/pink) migrate to
       the teal/gold identity; a facility-chosen colour is kept as-is. */
    var primary = ['#0B2E4F', '#2A2656'].indexOf((c.brandPrimary || '').toUpperCase()) !== -1 ? DEFAULTS.brandPrimary : c.brandPrimary;
    var accent  = ['#0E7C7B', '#C23B6A'].indexOf((c.brandAccent  || '').toUpperCase()) !== -1 ? DEFAULTS.brandAccent  : c.brandAccent;
    try {
      document.documentElement.style.setProperty('--lc-brand-primary', primary || DEFAULTS.brandPrimary);
      document.documentElement.style.setProperty('--lc-brand-accent',  accent  || DEFAULTS.brandAccent);
      if (c.headingColor) document.documentElement.style.setProperty('--lc-heading', c.headingColor);
      if (c.sidebarColor) document.documentElement.style.setProperty('--lc-sidebar', c.sidebarColor);
      var localSidebar=null; try{localSidebar=localStorage.getItem('lc_sidebar_style');}catch(e){} document.documentElement.setAttribute('data-sidebar', localSidebar || c.sidebarStyle || 'dark');
      document.documentElement.setAttribute('data-density', c.density || 'comfortable');
      document.documentElement.setAttribute('data-text', c.textSize || 'normal');
      document.documentElement.setAttribute('data-radius', c.radius || 'rounded');
    } catch (e) {}
  }

  /* =========================================================
     FORMAT HELPERS — honor the operator's date/time prefs
     ========================================================= */
  function formatDate(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    var dd = String(d.getDate()).padStart(2, '0');
    var mm = String(d.getMonth() + 1).padStart(2, '0');
    var yyyy = d.getFullYear();
    if (dateFormat() === 'MM/DD/YYYY') return mm + '/' + dd + '/' + yyyy;
    return dd + '/' + mm + '/' + yyyy;
  }

  function formatTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    var hh = d.getHours();
    var mm = String(d.getMinutes()).padStart(2, '0');
    if (timeFormat() === '12h') {
      var suffix = hh >= 12 ? 'PM' : 'AM';
      var h12 = hh % 12; if (h12 === 0) h12 = 12;
      return h12 + ':' + mm + ' ' + suffix;
    }
    return String(hh).padStart(2, '0') + ':' + mm;
  }

  /* =========================================================
     PUBLIC API
     ========================================================= */
  window.lcSettings = {
    DEFAULTS: DEFAULTS,
    get: current,
    set: set,
    setAll: setAll,
    reset: reset,
    reload: reload,
    syncFromServer: syncFromServer,
    applyTheme: applyTheme,

    // Convenience string helpers for print modules
    facilityName: facilityName,
    facilityShort: facilityShort,
    facilitySlug: facilitySlug,
    facilityPrefix: facilityPrefix,
    phoneLine: phoneLine,
    locationLine: locationLine,
    addressBlock: addressBlock,
    reportFooter: reportFooter,
            currency: currency,
    dateFormat: dateFormat,
    timeFormat: timeFormat,
    defaultTatHours: defaultTatHours,

    // TAT SLA helpers
    panelTatSla: function () {
      var m = current().panelTatSla;
      return (m && typeof m === 'object') ? m : {};
    },
    setPanelTatSla: function (code, hours) {
      if (!code) return false;
      var map = Object.assign({}, window.lcSettings.panelTatSla());
      var n = Number(hours);
      if (!n || n <= 0) {
        delete map[code];              // clearing removes the override
      } else {
        map[code] = n;
      }
      return set('panelTatSla', map);
    },
    tatForPanel: function (code) {
      if (code) {
        var m = window.lcSettings.panelTatSla();
        if (m[code] && Number(m[code]) > 0) return Number(m[code]);
      }
      return defaultTatHours();
    },
    logoDataUrl: logoDataUrl,
    signatureDataUrl: signatureDataUrl,

    // Formatters
    formatDate: formatDate,
    formatTime: formatTime
  };

  window.lcSettings.ready = syncFromServer().catch(function (error) {
    console.warn('[settings] server sync failed; using browser cache:', error.message);
    return { source: 'local', error: error };
  });

  /* Apply theme colors as soon as the module loads */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyTheme);
  } else {
    applyTheme();
  }

  console.log('⚙️  LabCore Settings loaded — facility name:',
    (current().facilityName || '(not configured)'));

  /* =========================================================
     CROSS-TAB + SAME-TAB SETTINGS SYNC
     ---------------------------------------------------------
     When settings are saved in `settings.html`, that page:
       - writes `labcore_settings_v1` (the data)
       - writes `labcore_settings_changed` (a timestamp marker)
       - dispatches `lc-settings-updated` in its own tab

     Browser `storage` events fire in EVERY OTHER TAB but
     NOT in the tab that made the change. So:
       - other tabs react to the `storage` event
       - the current tab reacts to its own dispatched event

     Either path ends with `lc-settings-updated` being
     dispatched on `window`, so pages can just listen for
     that one event and re-render.
     ========================================================= */
  (function () {
    if (typeof window === 'undefined' || !window.addEventListener) return;

    function broadcastUpdate(reason) {
      var latest = current();
      try { applyTheme(); } catch (e) {}

      try {
        window.dispatchEvent(new CustomEvent('lc-settings-updated', {
          detail: { reason: reason, settings: latest }
        }));
      } catch (e) {
        console.warn('[settings] could not dispatch lc-settings-updated:', e.message);
      }
    }

    // ---- Cross-tab: `storage` fires in OTHER tabs only ----
    window.addEventListener('storage', function (e) {
      if (!e || !e.key) return;
      if (e.key !== 'labcore_settings_changed' && e.key !== 'labcore_settings_v1') return;
      console.log('[settings] change detected in another tab — reloading');
      broadcastUpdate('storage:' + e.key);
    });

    // ---- Same-tab: `settings.html` dispatches this after save ----
    // The save handler already applied theme & data, so nothing to do
    // except ensure any downstream listeners (label designer, etc.) see it.
    // (We don't re-dispatch here — that would loop.)
  })();
})();
window.lcFacilityName = function(){ return window.lcSettings ? window.lcSettings.facilityName() : 'Diagnostic Centre'; };
window.lcFacilitySlug = function(){ return window.lcSettings && window.lcSettings.facilitySlug ? window.lcSettings.facilitySlug() : 'diagnostic-centre'; };
window.lcFacilityPrefix = function(){ return window.lcSettings && window.lcSettings.facilityPrefix ? window.lcSettings.facilityPrefix() : 'DC'; };
