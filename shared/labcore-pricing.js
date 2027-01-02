// labcore-pricing.js - Centralized Pricing Configuration (PATCHED)
(function() {
    'use strict';

    // =========================================================
    // PRICE CONFIGURATION DATABASE
    // =========================================================

    const STORAGE_KEY = 'labcore_prices_v2';
    // v8.9.13 (Jacob): the 9 generic system services (OPD/Emergency/
    // Specialist Consultation, Review/Follow-up, Nursing Procedure,
    // Pharmacy/Radiology/Laboratory/Other Service) are removed from
    // Price Management. Exact default key+code+name rows are filtered
    // out wherever they linger (old browser cache, old server rows);
    // a renamed/customised service Jacob created is preserved.
    const GENERIC_SERVICES = {
        'OPD': ['SVC-OPD', 'OPD Consultation'],
        'ER': ['SVC-ER', 'Emergency Consultation'],
        'Consultation': ['SVC-CONS', 'Specialist Consultation'],
        'Review': ['SVC-REV', 'Review / Follow-up'],
        'Nursing': ['SVC-NRS', 'Nursing Procedure'],
        'Pharmacy': ['SVC-PHARM', 'Pharmacy Service'],
        'Radiology': ['SVC-RAD', 'Radiology Service'],
        'Laboratory': ['SVC-LAB', 'Laboratory Service'],
        'Other': ['SVC-OTHER', 'Other Service']
    };
    function isGenericService(key, value) {
        const g = GENERIC_SERVICES[key];
        return Boolean(g && value && value.code === g[0] && value.name === g[1]);
    }
    function dropGenericServices(services) {
        if (!services || typeof services !== 'object') return {};
        const out = {};
        for (const [key, value] of Object.entries(services)) {
            if (!isGenericService(key, value)) out[key] = value;
        }
        return out;
    }


    // Default prices
    const DEFAULT_PRICES = {
        // No generic default services (v8.9.13): only services Jacob
        // explicitly creates appear here.
        services: {},
        labTests: {},
        imaging: {},
        pharmacy: {}
    };

    // =========================================================
    // PRICE STORAGE
    // =========================================================

    let priceData = null;

    // FIX #23 (part 1): always guarantee a non-null priceData object.
    function emptyPrices() {
        return {
            services: JSON.parse(JSON.stringify(DEFAULT_PRICES.services)),
            labTests: {},
            imaging: {},
            pharmacy: {}
        };
    }

    function loadPrices() {
        try {
            const saved = localStorage.getItem(STORAGE_KEY);
            if (saved) {
                const parsed = JSON.parse(saved);
                priceData = mergePrices(DEFAULT_PRICES, parsed);
                return priceData;
            }
        } catch (e) {
            console.warn('Failed to load prices from localStorage:', e);
        }

        priceData = emptyPrices();
        savePrices();
        return priceData;
    }

    function mergePrices(defaults, custom) {
        const result = emptyPrices();
        // Start from defaults (deep copy of services, empty for the rest)
        if (defaults && defaults.services) {
            result.services = JSON.parse(JSON.stringify(defaults.services));
        }
        if (!custom || typeof custom !== 'object') return result;

        for (const category of ['services', 'labTests', 'imaging', 'pharmacy']) {
            if (custom[category] && typeof custom[category] === 'object') {
                for (const [key, value] of Object.entries(custom[category])) {
                    if (result[category] && result[category][key]) {
                        // Update existing — preserve name if it exists
                        result[category][key].price = Number(value.price) || 0;
                        if (value.code) result[category][key].code = value.code;
                        if (value.category) result[category][key].category = value.category;
                        if (value.name && !result[category][key].name) {
                            result[category][key].name = value.name;
                        }
                    } else {
                        // New item not in defaults
                        result[category][key] = {
                            price: Number(value.price) || 0,
                            code: value.code || key.toUpperCase().replace(/\s+/g, '-'),
                            category: value.category || 'General',
                            name: value.name || key
                        };
                    }
                }
            }
        }
        result.services = dropGenericServices(result.services);
        return result;
    }

    function savePrices() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(priceData));
            return true;
        } catch (e) {
            console.error('Failed to save prices:', e);
            return false;
        }
    }

    function syncPriceToServer(category, key, method, value) {
        if (!window.lcPriceServerSyncEnabled || !window.lcApiSetPrice) return;
        const request = method === 'DELETE'
            ? window.lcApiDeletePrice(category, key)
            : window.lcApiSetPrice(category, key, value);
        request.catch(function(error) {
            console.error('Failed to sync price to server:', category, key, error);
            window.dispatchEvent(new CustomEvent('labcore:price-sync-error', {
                detail: { category: category, key: key, message: error.message }
            }));
        });
    }

    window.lcSavePriceEntry = async function(category, key, data) {
        const allowedCategories = ['services', 'labTests', 'imaging', 'pharmacy'];
        const price = Number(data && data.price);
        if (!allowedCategories.includes(category) || !key || !Number.isFinite(price) || price < 0) {
            throw new Error('A valid category, item key, and non-negative price are required');
        }
        if (!window.lcApiSetPrice) {
            throw new Error('Server pricing is unavailable. Confirm the backend connection and try again.');
        }
        const entry = {
            price: price,
            code: data.code || String(key).toUpperCase().replace(/\s+/g, '-'),
            category: data.category || 'General',
            name: data.name || key
        };
        // v8.9.16: imaging department sorting travels with the price.
        if (data.department) entry.department = data.department;
        if (data.modality) entry.modality = data.modality;
        await window.lcApiSetPrice(category, key, entry);
        ensureLoaded();
        if (!priceData[category]) priceData[category] = {};
        priceData[category][key] = entry;
        dispatchPricesChanged({ category: category, key: key, price: price });
        if (!savePrices()) {
            return { ok: true, cached: false };
        }
        return { ok: true, cached: true };
    };

    window.lcDeletePriceEntry = async function(category, key) {
        if (!window.lcApiDeletePrice) throw new Error('Server pricing is unavailable.');
        await window.lcApiDeletePrice(category, key);
        ensureLoaded();
        if (priceData[category]) delete priceData[category][key];
        savePrices();
        dispatchPricesChanged({ category: category, key: key, price: 0, removed: true });
        return { ok: true };
    };

    // FIX #23 (part 2): guarantee a non-null return even if storage is broken
    function reloadPrices() {
        try {
            const saved = localStorage.getItem(STORAGE_KEY);
            if (saved) {
                const parsed = JSON.parse(saved);
                priceData = mergePrices(DEFAULT_PRICES, parsed);
            } else {
                priceData = emptyPrices();
            }
        } catch (e) {
            console.warn('Failed to reload prices:', e);
            priceData = emptyPrices();
        }
        return priceData;
    }

    // FIX #23 (part 3): safe accessor used by every public API
    function ensureLoaded() {
        if (!priceData || typeof priceData !== 'object') {
            reloadPrices();
        }
        // Also guard against a partially-shaped object
        if (!priceData.services) priceData.services = {};
        priceData.services = dropGenericServices(priceData.services);
        if (!priceData.labTests) priceData.labTests = {};
        if (!priceData.imaging) priceData.imaging = {};
        if (!priceData.pharmacy) priceData.pharmacy = {};
        return priceData;
    }

    // Initialize
    try { loadPrices(); } catch (e) { priceData = emptyPrices(); }

    // =========================================================
    // PUBLIC API
    // =========================================================

    window.lcGetServicePrice = function(serviceId) {
        ensureLoaded();
        return priceData.services[serviceId] || null;
    };

    window.lcGetAllServices = function() {
        ensureLoaded();
        return priceData.services;
    };

    window.lcGetLabTestPrice = function(testName, defaultPrice = 0) {
        ensureLoaded();
        if (!testName) return defaultPrice;
        if (priceData.labTests[testName]) return priceData.labTests[testName].price;
        const lowerName = String(testName).toLowerCase();
        for (const [key, value] of Object.entries(priceData.labTests)) {
            if (key.toLowerCase() === lowerName) return value.price;
        }
        return defaultPrice;
    };

    window.lcGetLabTestPriceObject = function(testName) {
        ensureLoaded();
        if (!testName) return null;
        const lowerName = String(testName).toLowerCase();
        for (const [key, value] of Object.entries(priceData.labTests)) {
            if (key.toLowerCase() === lowerName) return { ...value, name: key };
        }
        return null;
    };

    window.lcGetAllLabTests = function() {
        ensureLoaded();
        return priceData.labTests;
    };

    window.lcGetImagingPrice = function(testName, defaultPrice = 0) {
        ensureLoaded();
        if (!testName) return defaultPrice;
        const lowerName = String(testName).toLowerCase();
        for (const [key, value] of Object.entries(priceData.imaging)) {
            if (key.toLowerCase() === lowerName) return value.price;
        }
        return defaultPrice;
    };

    window.lcGetAllImaging = function() {
        ensureLoaded();
        return priceData.imaging;
    };

    window.lcGetPharmacyPrice = function(drugName, defaultPrice = 0) {
        ensureLoaded();
        if (!drugName) return defaultPrice;
        const lowerName = String(drugName).toLowerCase();
        for (const [key, value] of Object.entries(priceData.pharmacy)) {
            if (key.toLowerCase() === lowerName) return value.price;
        }
        return defaultPrice;
    };

    window.lcGetAllPharmacy = function() {
        ensureLoaded();
        return priceData.pharmacy;
    };

    window.lcGetConsultationCharge = function(serviceType) {
        ensureLoaded();
        const service = priceData.services[serviceType] || priceData.services['OPD'];
        // No hardcoded fallback: a cleared/deleted service price stays cleared (needs-pricing).
        return service ? service.price : 0;
    };

    function dispatchPricesChanged(detail) {
        try { window.dispatchEvent(new CustomEvent('labcore:prices-changed', { detail: detail || {} })); } catch (e) {}
    }
    window.lcDispatchPricesChanged = dispatchPricesChanged;
    window.lcUpdatePrice = function(category, key, newPrice) {
        ensureLoaded();
        if (priceData[category] && priceData[category][key]) {
            priceData[category][key].price = Number(newPrice) || 0;
            const saved = savePrices();
            if (saved) {
                syncPriceToServer(category, key, 'PUT', priceData[category][key]);
                dispatchPricesChanged({ category: category, key: key, price: Number(newPrice) || 0 });
                console.log('💰 Price updated:', category, key, '→', newPrice);
                return true;
            }
            return false;
        }
        console.warn('Price not found:', category, key);
        return false;
    };

    window.lcAddPriceEntry = function(category, key, data) {
        ensureLoaded();
        if (!key) return false;
        if (!priceData[category]) priceData[category] = {};
        const d = data || {};
        priceData[category][key] = {
            price: Number(d.price) || 0,
            code: d.code || String(key).toUpperCase().replace(/\s+/g, '-'),
            category: d.category || 'General',
            name: d.name || key
        };
        savePrices();
        syncPriceToServer(category, key, 'PUT', priceData[category][key]);
        dispatchPricesChanged({ category: category, key: key, price: priceData[category][key].price });
        console.log('💰 Price added:', category, key, '→', priceData[category][key].price);
        return true;
    };

    window.lcRemovePriceEntry = function(category, key) {
        ensureLoaded();
        if (priceData[category] && priceData[category][key]) {
            delete priceData[category][key];
            savePrices();
            syncPriceToServer(category, key, 'DELETE');
            dispatchPricesChanged({ category: category, key: key, price: 0, removed: true });
            console.log('💰 Price removed:', category, key);
            return true;
        }
        return false;
    };

    window.lcResetPrices = function() {
        priceData = emptyPrices();
        savePrices();
        console.log('💰 Prices reset to defaults');
        return true;
    };

    window.lcExportPrices = function() {
        ensureLoaded();
        return JSON.stringify(priceData, null, 2);
    };

    window.lcImportPrices = function(jsonData, skipServerSync) {
        try {
            const data = JSON.parse(jsonData);
            priceData = mergePrices(DEFAULT_PRICES, data);
            savePrices();
            if (!skipServerSync && window.lcApiSyncPrices) {
                window.lcApiSyncPrices(priceData).catch(function(error) {
                    console.error('Failed to import prices to server:', error);
                    window.dispatchEvent(new CustomEvent('labcore:price-sync-error', {
                        detail: { key: 'import', message: error.message }
                    }));
                });
            }
            dispatchPricesChanged({ imported: true });
            console.log('💰 Prices imported successfully');
            return true;
        } catch (e) {
            console.error('Failed to import prices:', e);
            return false;
        }
    };

    window.lcReloadPrices = function() {
        reloadPrices();
        console.log('💰 Prices reloaded from localStorage');
        return priceData;
    };

    window.lcGetPrice = function(category, key) {
        ensureLoaded();
        if (priceData[category] && priceData[category][key]) {
            return priceData[category][key];
        }
        return null;
    };

    // FIX #23 (final): null-safe trailing log so a broken state never
    // throws at module load time.
    console.log('💰 LabCore Pricing Module loaded with',
        priceData && priceData.labTests ? Object.keys(priceData.labTests).length : 0, 'lab tests,',
        priceData && priceData.services ? Object.keys(priceData.services).length : 0, 'services,',
        priceData && priceData.imaging ? Object.keys(priceData.imaging).length : 0, 'imaging tests,',
        priceData && priceData.pharmacy ? Object.keys(priceData.pharmacy).length : 0, 'pharmacy items'
    );
  function normName(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  window.lcResolvePrice = function (name) {
    if (!name) return 0;
    ensureLoaded();
    var n = normName(name);
    if (!n) return 0;
    var sources = [priceData.labTests, priceData.imaging, priceData.pharmacy, priceData.services];
    var best = 0;
    var bestScore = 0;
    for (var s = 0; s < sources.length; s++) {
      var bag = sources[s] || {};
      for (var key in bag) {
        if (!bag.hasOwnProperty(key)) continue;
        var entry = bag[key] || {};
        var price = Number(entry.price) || 0;
        if (!price) continue;
        var candidates = [key, entry.name, entry.code];
        for (var c = 0; c < candidates.length; c++) {
          var k = normName(candidates[c]);
          if (!k) continue;
          if (k === n) return price;
          var score = 0;
          if (k.indexOf(n) >= 0 || n.indexOf(k) >= 0) score = Math.min(k.length, n.length);
          if (score > bestScore) { bestScore = score; best = price; }
        }
      }
    }
    return best;
  };
  // Server prices are the source of truth. A fresh browser has an empty
  // localStorage cache, so fetch them automatically on every page that
  // loads this module instead of relying on Price Management having been
  // visited first (that left Patient Registration showing GHS 0.00 and
  // refusing to add tests). Pages can await window.lcPricesReady or call
  // lcEnsurePricesLoaded() before rendering prices; concurrent calls
  // share one request.
  var pricesLoadPromise = null;
  window.lcRefreshPrices = function () {
    pricesLoadPromise = null;
    return window.lcEnsurePricesLoaded();
  };
  window.lcEnsurePricesLoaded = function () {
    if (pricesLoadPromise) return pricesLoadPromise;
    pricesLoadPromise = (async function () {
      try {
        if (window.lcApiGetPrices) {
          var remote = await window.lcApiGetPrices();
          if (remote && typeof remote === 'object') {
            if (window.lcImportPrices) window.lcImportPrices(JSON.stringify(remote), true);
            else {
              ensureLoaded();
              if (remote.labTests) priceData.labTests = Object.assign(priceData.labTests || {}, remote.labTests);
              if (remote.imaging) priceData.imaging = Object.assign(priceData.imaging || {}, remote.imaging);
            }
          }
        }
      } catch (e) {
        console.warn('price load failed', e);
        pricesLoadPromise = null; // allow a later retry
      }
      ensureLoaded();
      try { window.dispatchEvent(new CustomEvent('labcore:prices-loaded', { detail: priceData })); } catch (e) {}
      return priceData;
    })();
    return pricesLoadPromise;
  };
  window.lcPricesReady = null;
  function autoLoadPrices() {
    if (!window.lcPricesReady) window.lcPricesReady = window.lcEnsurePricesLoaded();
    return window.lcPricesReady;
  }
  // Some pages load this module before labcore-api.js; by DOMContentLoaded
  // both have run, so the API helper exists either way.
  /* v8.9.49: a price set on another page/tab must turn the
     'Needs pricing' tag OFF here immediately — refresh on return. */
  var lastPriceRefresh = 0;
  function refreshPricesOnReturn() {
    if (document.hidden) return;
    var now = Date.now();
    if (now - lastPriceRefresh < 3000) return;
    lastPriceRefresh = now;
    window.lcRefreshPrices();
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', refreshPricesOnReturn);
    if (window.addEventListener) window.addEventListener('focus', refreshPricesOnReturn);
  }
  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoLoadPrices);
  } else {
    autoLoadPrices();
  }
})();
