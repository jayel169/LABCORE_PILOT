// shared/labcore-receipts.js
// LabCore Receipt Engine — save, lookup, print, reprint
(function () {
  'use strict';

  if (window.__lcReceiptsLoaded) return;
  window.__lcReceiptsLoaded = true;

  var STORAGE_KEY = 'labcore_receipts';
  var MAX_ENTRIES = 5000;

  /* =========================================================
     FACILITY — always read live from lcSettings
     Receipts reflect the CURRENT facility configuration.
     For reprints of historical receipts, the receipt record's
     `.facility` snapshot (if present) takes precedence so old
     receipts keep showing what the facility was at issue time.
     ========================================================= */
  function buildAddressString(s) {
    if (!s) return '';
    var parts = [];
    if (s.addressLine1) parts.push(s.addressLine1);
    if (s.addressLine2) parts.push(s.addressLine2);
    var loc = [s.city, s.region, s.country].filter(Boolean).join(', ');
    if (loc) parts.push(loc);
    return parts.join(', ');
  }

  function buildFacilityForReceipt(receiptRecord) {
    // 1. Prefer snapshot on the receipt record (historical accuracy)
    if (receiptRecord && receiptRecord.facility && receiptRecord.facility.name) {
      var snap = receiptRecord.facility;
      return {
        name:    snap.name || '',
        tagline: 'Laboratory Information System',
        address: snap.address || '',
        phone:   snap.phone || '',
        email:   snap.email || '',
        logoDataUrl: snap.logoDataUrl || '',
        directorName: snap.directorName || '',
        signatureDataUrl: snap.signatureDataUrl || '',
        footer:  snap.footer || 'Thank you for choosing our laboratory.',
        taxId:   ''
      };
    }

    // 2. Otherwise read live from lcSettings
    var s = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};

    return {
      name:    s.facilityName || 'Diagnostic Centre',
      tagline: 'Laboratory Information System',
      address: buildAddressString(s),
      phone:   [s.phonePrimary, s.phoneSecondary].filter(Boolean).join(' / '),
      email:   s.email || '',
      logoDataUrl: s.logoDataUrl || '',
      directorName: s.directorName || '',
      signatureDataUrl: s.signatureDataUrl || '',
      footer:  s.reportFooter || 'Thank you for choosing our laboratory.',
      taxId:   ''
    };
  }

  // Backwards-compatible API — returns the live facility object
  window.lcReceiptFacility = function (receiptRecord) {
    return buildFacilityForReceipt(receiptRecord);
  };

  // Kept for backward compat — writes into lcSettings instead of a local override
  window.lcReceiptSetFacility = function (opts) {
    if (!opts || typeof opts !== 'object') return;
    if (!window.lcSettings || !window.lcSettings.setAll) {
      console.warn('lcReceiptSetFacility: lcSettings not loaded');
      return;
    }
    var patch = {};
    if (opts.name)    patch.facilityName = opts.name;
    if (opts.address) patch.addressLine1 = opts.address;
    if (opts.phone)   patch.phonePrimary = opts.phone;
    if (opts.email)   patch.email = opts.email;
    if (opts.footer)  patch.reportFooter = opts.footer;
    window.lcSettings.setAll(patch);
  };

  /* =========================================================
     STORAGE
  ========================================================= */
  function loadAll() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); }
    catch (e) { return []; }
  }
  function saveAll(list) {
    if (list.length > MAX_ENTRIES) list = list.slice(list.length - MAX_ENTRIES);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); return true; }
    catch (e) { return false; }
  }
  function actor() {
    var u = (window.lcGetUser && window.lcGetUser()) || null;
    return { name: (u && u.name) || 'Cashier' };
  }

  /* =========================================================
     PAPER SIZES (v8.9.16, Jacob point 7)
     A4, A5, A6, Thermal 58mm, Thermal 80mm and Custom W×H mm,
     plus the established A4 half-page option (two different
     patients on one A4 sheet, cut apart) and A5 two-on-A4.
     Portrait/landscape applies to sheet presets; thermal rolls
     and the two-up sheets have a fixed orientation, and custom
     width/height are exact (orientation follows the numbers).

     The chosen size persists as a harmless UI preference only:
     paper id, orientation and custom millimetres — no patient,
     receipt or payment data. The storage key deliberately
     avoids the sensitive-key patterns in labcore-storage-guard
     (which would otherwise keep it memory-only), because this
     preference contains nothing sensitive and must survive
     page changes and reloads.
  ========================================================= */
  var PAPER_PREF_KEY = 'printPaperPreference';
  var PAPER_MIN_MM = 40;
  var PAPER_MAX_MM = 420;
  // v8.9.29 (Jacob): a normal receipt print is for ONE person.
  // Two-patient sheets remain available only as an explicit option.
  var PAPER_PRESETS = {
    'a4':     { label: 'A4 (210 × 297mm) — one person', widthMm: 210, heightMm: 297, layout: 'sheet' },
    'a5':     { label: 'A5 (148 × 210mm) — one person', widthMm: 148, heightMm: 210, layout: 'sheet' },
    'a4-2up': { label: 'Optional: A4 — two patients on one sheet', widthMm: 210, heightMm: 297, layout: 'a4-2up' },
    'a5-2up': { label: 'Optional: A5 — two patients on one A4 sheet', widthMm: 297, heightMm: 210, layout: 'a5-2up' },
    'a6':     { label: 'A6 (105 × 148mm) — one person', widthMm: 105, heightMm: 148, layout: 'sheet' },
    '58mm':   { label: 'Thermal 58mm', widthMm: 58, heightMm: null, layout: 'thermal' },
    '80mm':   { label: 'Thermal 80mm', widthMm: 80, heightMm: null, layout: 'thermal' },
    'custom': { label: 'Custom size', widthMm: null, heightMm: null, layout: 'custom' }
  };
  window.lcReceiptPaperPresets = PAPER_PRESETS;
  window.lcReceiptPaperBounds = { minMm: PAPER_MIN_MM, maxMm: PAPER_MAX_MM };

  function parseMm(v) {
    if (v == null || v === '') return null;
    var n = parseFloat(String(v).replace(/mm\s*$/i, '').trim());
    return isFinite(n) ? Math.round(n * 10) / 10 : null;
  }

  // Normalise a size argument — a preset id string ('a5', '80mm', …)
  // or an options object { paper, orientation, customWidthMm,
  // customHeightMm } — into a full spec with millimetre dimensions.
  // Invalid custom dimensions set valid:false with a plain error;
  // width/height then fall back to A5 so previews never crash, but
  // the print path refuses until the numbers are fixed.
  function normalizePaper(input) {
    var opts = {};
    if (typeof input === 'string') opts = { paper: input };
    else if (input && typeof input === 'object') opts = input;
    var id = String(opts.paper || opts.size || opts.id || 'a5').toLowerCase();
    if (id === 'thermal-58' || id === 'thermal58') id = '58mm';
    if (id === 'thermal-80' || id === 'thermal80') id = '80mm';
    if (!PAPER_PRESETS[id]) id = 'a5';
    var preset = PAPER_PRESETS[id];
    var orientation = String(opts.orientation || 'portrait').toLowerCase() === 'landscape'
      ? 'landscape' : 'portrait';
    var spec = {
      id: id, label: preset.label, layout: preset.layout,
      orientation: orientation, thermal: preset.layout === 'thermal',
      twoUp: preset.layout === 'a4-2up' || preset.layout === 'a5-2up',
      widthMm: preset.widthMm, heightMm: preset.heightMm,
      customWidthMm: parseMm(opts.customWidthMm != null ? opts.customWidthMm : opts.widthMm),
      customHeightMm: parseMm(opts.customHeightMm != null ? opts.customHeightMm : opts.heightMm),
      valid: true, error: ''
    };
    if (id === 'custom') {
      var w = spec.customWidthMm, h = spec.customHeightMm;
      if (w == null || h == null) {
        spec.valid = false;
        spec.error = 'Enter a custom width and height in millimetres.';
      } else if (w < PAPER_MIN_MM || w > PAPER_MAX_MM ||
                 h < PAPER_MIN_MM || h > PAPER_MAX_MM) {
        spec.valid = false;
        spec.error = 'Custom paper must be between ' + PAPER_MIN_MM +
          'mm and ' + PAPER_MAX_MM + 'mm on each side.';
      }
      spec.widthMm = spec.valid ? w : 148;
      spec.heightMm = spec.valid ? h : 210;
      spec.orientation = spec.widthMm > spec.heightMm ? 'landscape' : 'portrait';
      // A narrow custom roll prints like a thermal receipt:
      // single column, cut-friendly. Wider custom paper uses
      // the sheet layout, compacted to fit its width.
      spec.layout = spec.widthMm < 100 ? 'thermal' : 'sheet';
      spec.thermal = spec.layout === 'thermal';
      spec.label = 'Custom ' + spec.widthMm + ' × ' + spec.heightMm + 'mm';
    } else if (preset.layout === 'sheet' && orientation === 'landscape') {
      spec.widthMm = preset.heightMm;
      spec.heightMm = preset.widthMm;
    } else if (preset.layout === 'a4-2up') {
      spec.orientation = 'portrait';
    } else if (preset.layout === 'a5-2up') {
      spec.orientation = 'landscape';
    } else if (spec.thermal) {
      spec.orientation = 'portrait';
    }
    spec.pageSizeCss = spec.heightMm == null
      ? spec.widthMm + 'mm auto'
      : spec.widthMm + 'mm ' + spec.heightMm + 'mm';
    return spec;
  }
  window.lcReceiptPaperSpec = normalizePaper;

  function paperOptsFromSpec(spec) {
    return {
      paper: spec.id, orientation: spec.orientation,
      customWidthMm: spec.customWidthMm, customHeightMm: spec.customHeightMm
    };
  }

  // Facility ONE-PERSON default wins when a receipt surface opens.
  // v8.9.49: Jacob chose A5. A stale device/browser A4 preference must
  // not silently defeat that facility default. Staff can explicitly
  // choose A4/A6/thermal/custom in the open controls for that print;
  // the next receipt surface opens at the facility default again. An
  // admin changing Settings later changes this opening size for all.
  // Two-up is never restored as the normal default.
  window.lcReceiptPaperPref = function () {
    var facilityOpts = { paper: 'a5', orientation: 'portrait',
      customWidthMm: 148, customHeightMm: 210 };
    try {
      var s = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};
      if (s && s.receiptPaper) {
        var fromSettings = normalizePaper({
          paper: s.receiptPaper,
          customWidthMm: parseMm(s.receiptWidth),
          customHeightMm: parseMm(s.receiptHeight)
        });
        if (fromSettings.valid && !fromSettings.twoUp) {
          facilityOpts = paperOptsFromSpec(fromSettings);
        }
      }
    } catch (e) {}
    try {
      // Replace any stale device choice with the facility default so
      // sibling print fallbacks agree with the controls.
      localStorage.setItem(PAPER_PREF_KEY, JSON.stringify(facilityOpts));
    } catch (e) {}
    return facilityOpts;
  };

  window.lcSaveReceiptPaperPref = function (input) {
    var spec = normalizePaper(input);
    // Two-patient sheets are one-off explicit prints, never the
    // saved normal preference.
    if (!spec.valid || spec.twoUp) return false;
    try {
      // Only the paper choice is stored — nothing about any
      // patient, receipt or payment.
      localStorage.setItem(PAPER_PREF_KEY, JSON.stringify(paperOptsFromSpec(spec)));
      return true;
    } catch (e) { return false; }
  };

  // Resolve a caller-supplied size; no size means the facility
  // one-person default (A5 unless an admin changed Settings).
  function resolvePaper(input) {
    if (input == null || input === '') input = window.lcReceiptPaperPref();
    return normalizePaper(input);
  }

  /* ---------------------------------------------------------
     PAPER CONTROLS + LIVE PREVIEW (shared by Billing + Receipts)
     Markup: paper select, orientation select, custom W/H mm
     inputs and a hint line. Controls wrap on phone widths —
     no sideways scrolling. Errors go through window.lcToast
     (top layer, above modals).
  --------------------------------------------------------- */
  function injectPaperControlStyles() {
    if (document.getElementById('lcPaperControlStyles')) return;
    var style = document.createElement('style');
    style.id = 'lcPaperControlStyles';
    style.textContent =
      '.lc-paper-controls{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;max-width:100%}' +
      '.lc-paper-controls label{display:flex;flex-direction:column;gap:3px;font-size:11px;font-weight:600;color:#555;min-width:0}' +
      '.lc-paper-controls select,.lc-paper-controls input[type=number]{height:36px;border:1px solid #d8dde3;border-radius:6px;padding:0 8px;font-size:12px;background:#fff;color:#1a1a2e;max-width:100%}' +
      '.lc-paper-controls .lc-paper-pick{flex:1 1 180px;min-width:0}' +
      '.lc-paper-controls .lc-paper-orient{flex:0 1 130px;min-width:0}' +
      '.lc-paper-custom{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end}' +
      '.lc-paper-custom input[type=number]{width:86px}' +
      '.lc-paper-hint{flex:1 1 100%;font-size:11px;color:#666}' +
      '.lc-paper-hint.lc-paper-error{color:#b3261e;font-weight:600}' +
      '.lc-paper-preview{margin-top:12px;max-width:100%}' +
      '.lc-paper-preview-viewport{margin:0 auto;overflow:hidden;background:#fff;border:1px solid #d8dde3;border-radius:4px;box-shadow:0 2px 10px rgba(0,0,0,.12);max-width:100%}' +
      '.lc-paper-preview-page{transform-origin:top left;background:#fff}' +
      '.lc-paper-preview-caption{text-align:center;font-size:11px;color:#666;margin-top:6px}' +
      '.lc-paper-preview-empty{border:1px dashed #c9d2dc;border-radius:6px;padding:18px;text-align:center;font-size:12px;color:#666}' +
      '@media (max-width:600px){.lc-paper-controls .lc-paper-pick,.lc-paper-controls .lc-paper-orient{flex:1 1 140px}' +
      '.lc-paper-custom{flex:1 1 100%}.lc-paper-custom label{flex:1 1 110px}.lc-paper-custom input[type=number]{width:100%}}';
    document.head.appendChild(style);
  }

  function paperOptionsHTML() {
    // Normal single-receipt controls list one-person sizes only.
    // Two patients on one A4 is the explicit Billing button.
    return Object.keys(PAPER_PRESETS).filter(function (id) {
      return PAPER_PRESETS[id].layout !== 'a4-2up' &&
        PAPER_PRESETS[id].layout !== 'a5-2up';
    }).map(function (id) {
      var label = PAPER_PRESETS[id].label;
      if (id === '58mm') label = 'Thermal 58mm';
      if (id === '80mm') label = 'Thermal 80mm';
      if (id === 'custom') label = 'Custom size…';
      return '<option value="' + id + '">' + label + '</option>';
    }).join('');
  }

  // Full controls markup. The select id is prefix + 'Pick', so
  // Billing keeps its established #receiptPaperPick.
  window.lcReceiptPaperControlsHTML = function (prefix) {
    return '<div class="lc-paper-controls">' +
      '<label class="lc-paper-pick">Paper' +
        '<select id="' + prefix + 'Pick" aria-label="Receipt paper size">' +
          paperOptionsHTML() + '</select></label>' +
      '<label class="lc-paper-orient">Orientation' +
        '<select id="' + prefix + 'Orientation" aria-label="Paper orientation">' +
          '<option value="portrait">Portrait</option>' +
          '<option value="landscape">Landscape</option></select></label>' +
      '<span class="lc-paper-custom" id="' + prefix + 'CustomWrap" style="display:none">' +
        '<label>Width (mm)<input type="number" id="' + prefix + 'CustomW" min="' +
          PAPER_MIN_MM + '" max="' + PAPER_MAX_MM + '" step="1" inputmode="decimal"></label>' +
        '<label>Height (mm)<input type="number" id="' + prefix + 'CustomH" min="' +
          PAPER_MIN_MM + '" max="' + PAPER_MAX_MM + '" step="1" inputmode="decimal"></label>' +
      '</span>' +
      '<span class="lc-paper-hint" id="' + prefix + 'Hint"></span>' +
    '</div>';
  };

  // Wire controls created by lcReceiptPaperControlsHTML — or adopt
  // an existing select (Billing's #receiptPaperPick) by inserting
  // the orientation/custom controls beside it. Initialises from
  // the saved preference, saves every valid change, and calls
  // onChange(opts) for valid choices, onChange(null, error) for
  // invalid custom numbers. Returns { get, set } or null.
  window.lcBindReceiptPaperControls = function (prefix, onChange) {
    injectPaperControlStyles();
    var pick = document.getElementById(prefix + 'Pick');
    if (!pick) return null;
    if (!document.getElementById(prefix + 'Orientation')) {
      var extra = document.createElement('span');
      extra.innerHTML =
        '<label class="lc-paper-orient">Orientation' +
          '<select id="' + prefix + 'Orientation" aria-label="Paper orientation">' +
            '<option value="portrait">Portrait</option>' +
            '<option value="landscape">Landscape</option></select></label>' +
        '<span class="lc-paper-custom" id="' + prefix + 'CustomWrap" style="display:none">' +
          '<label>Width (mm)<input type="number" id="' + prefix + 'CustomW" min="' +
            PAPER_MIN_MM + '" max="' + PAPER_MAX_MM + '" step="1" inputmode="decimal"></label>' +
          '<label>Height (mm)<input type="number" id="' + prefix + 'CustomH" min="' +
            PAPER_MIN_MM + '" max="' + PAPER_MAX_MM + '" step="1" inputmode="decimal"></label>' +
        '</span>' +
        '<span class="lc-paper-hint" id="' + prefix + 'Hint"></span>';
      var host = pick.parentNode;
      if (host && host.tagName === 'LABEL') host = host.parentNode;
      host.classList.add('lc-paper-controls');
      while (extra.firstChild) host.appendChild(extra.firstChild);
    }
    var orient = document.getElementById(prefix + 'Orientation');
    var customWrap = document.getElementById(prefix + 'CustomWrap');
    var customW = document.getElementById(prefix + 'CustomW');
    var customH = document.getElementById(prefix + 'CustomH');
    var hint = document.getElementById(prefix + 'Hint');

    function readOpts() {
      return {
        paper: pick.value,
        orientation: orient ? orient.value : 'portrait',
        customWidthMm: customW && customW.value !== '' ? Number(customW.value) : null,
        customHeightMm: customH && customH.value !== '' ? Number(customH.value) : null
      };
    }
    function refresh(notify, toastIfInvalid, savePref) {
      var opts = readOpts();
      var spec = normalizePaper(opts);
      var isCustom = spec.id === 'custom';
      if (customWrap) customWrap.style.display = isCustom ? 'flex' : 'none';
      // Orientation only where it makes sense: sheet presets.
      var orientApplies = PAPER_PRESETS[spec.id].layout === 'sheet';
      if (orient) {
        orient.disabled = !orientApplies;
        orient.title = orientApplies ? '' :
          'Orientation is fixed for thermal rolls, two-up sheets and custom sizes';
      }
      if (hint) {
        hint.classList.toggle('lc-paper-error', !spec.valid);
        hint.textContent = !spec.valid ? spec.error
          : (spec.heightMm == null
            ? spec.label + ' · ' + spec.widthMm + 'mm wide roll — single column, cut at the dashed line. '
            : spec.label + ' · ' + spec.widthMm + ' × ' + spec.heightMm + 'mm · ' + spec.orientation + '. ') +
            'Match this size to the paper loaded and the printer/browser paper size. ' +
            (spec.id === 'a4'
              ? 'Printing on A4 paper? Choose A4 — no A5 printer setup is needed. '
              : spec.id === 'a5'
                ? 'Only choose A5 when A5 paper is loaded; also choose A5 in the printer/browser and adjust the tray guides. '
                : spec.thermal
                  ? 'Choose the matching ' + spec.widthMm + 'mm thermal printer/roll. '
                  : 'Load paper of this exact size, or change the LabCore size to the paper you have. ') +
            'Print at Scale 100%, Margins None, Headers/footers off.';
      }
      if (!spec.valid) {
        if (toastIfInvalid && window.lcToast) window.lcToast(spec.error, 'warning');
        if (notify && onChange) onChange(null, spec.error);
        return null;
      }
      // An explicit user change works for this open print surface.
      // It does not replace the facility default for the next receipt.
      if (savePref) window.lcSaveReceiptPaperPref(opts);
      if (notify && onChange) onChange(opts, '');
      return opts;
    }
    function set(opts) {
      opts = opts || window.lcReceiptPaperPref();
      var spec = normalizePaper(opts);
      pick.value = spec.id;
      if (orient) orient.value = spec.orientation;
      if (customW) customW.value = spec.customWidthMm != null ? spec.customWidthMm : 148;
      if (customH) customH.value = spec.customHeightMm != null ? spec.customHeightMm : 210;
      return refresh(false, false);
    }
    [pick, orient].forEach(function (el) {
      if (el) el.addEventListener('change', function () { refresh(true, true, true); });
    });
    [customW, customH].forEach(function (el) {
      if (!el) return;
      el.addEventListener('input', function () { refresh(true, false, true); });
      el.addEventListener('change', function () { refresh(true, true, true); });
    });
    set(window.lcReceiptPaperPref());
    return {
      get: function (toastIfInvalid) { return refresh(false, !!toastIfInvalid); },
      set: set
    };
  };

  // Live preview: renders the real receipt HTML at the real paper
  // width, scaled down (never up) to fit its container, so what
  // is seen matches what prints at every size.
  var previewResizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(previewResizeTimer);
    previewResizeTimer = setTimeout(function () {
      document.querySelectorAll('[data-lc-paper-preview]').forEach(function (el) {
        if (el._lcPreviewArgs && el.offsetParent !== null) {
          window.lcRenderReceiptPreview(el, el._lcPreviewArgs[0], el._lcPreviewArgs[1]);
        }
      });
    }, 150);
  });

  window.lcRenderReceiptPreview = function (container, receipt, input) {
    if (!container) return;
    injectPaperControlStyles();
    container.setAttribute('data-lc-paper-preview', '1');
    container._lcPreviewArgs = [receipt, input];
    var spec = resolvePaper(input);
    if (!spec.valid) {
      container.innerHTML = '<div class="lc-paper-preview-empty">' +
        String(spec.error).replace(/</g, '&lt;') + '</div>';
      return;
    }
    if (!receipt) {
      container.innerHTML = '<div class="lc-paper-preview-empty">' +
        'Select a receipt to preview it at ' + spec.label + ' size.</div>';
      return;
    }
    var pxPerMm = 96 / 25.4;
    var pageWidthPx = Math.round(spec.widthMm * pxPerMm);
    // Screen styles only in the preview: the @media print block
    // (with its @page size) must not leak into the host page.
    var previewCss = window.lcReceiptStyles(spec)
      .replace(/@media print \{[\s\S]*\}$/, '');
    container.innerHTML =
      '<div class="lc-paper-preview-viewport">' +
        '<div class="lc-paper-preview-page"><style>' +
          previewCss + '</style>' +
          window.lcBuildReceiptHTML(receipt, spec) +
        '</div></div>' +
      '<div class="lc-paper-preview-caption">Actual-size page preview (scaled to fit screen) · ' + spec.label +
        (spec.heightMm == null ? ' · ' + spec.widthMm + 'mm roll, length follows receipt'
          : ' · ' + spec.widthMm + ' × ' + spec.heightMm + 'mm · ' + spec.orientation) +
      '</div>';
    var viewport = container.querySelector('.lc-paper-preview-viewport');
    var page = container.querySelector('.lc-paper-preview-page');
    page.style.width = pageWidthPx + 'px';
    if (spec.heightMm != null) {
      page.style.minHeight = Math.round(spec.heightMm * pxPerMm) + 'px';
    }
    var available = container.clientWidth || pageWidthPx;
    var scale = Math.min(1, Math.max(0.1, (available - 2) / pageWidthPx));
    page.style.transform = 'scale(' + scale + ')';
    viewport.style.width = Math.ceil(pageWidthPx * scale) + 'px';
    viewport.style.height = Math.ceil(page.scrollHeight * scale) + 'px';
  };

  /* =========================================================
     RECEIPT NUMBER (v8.9.6: server-issued only)
     Receipt numbers are issued by the server — with the payment
     (billing) or by saving the receipt without a number
     (lcSaveReceiptAsync below). There is deliberately no local
     sequence any more: a browser counter reissues numbers after a
     refund, a cleared browser, or on a second computer, and IDs
     once issued are never reused.
  ========================================================= */

  /* =========================================================
     SAVE
  ========================================================= */
  // Cache/print a receipt whose number the server already issued
  // (e.g. the receipt returned with a payment). For a brand-new
  // receipt use lcSaveReceiptAsync, which omits the number and
  // uses the one the server returns.
  window.lcSaveReceipt = function (opts) {
    opts = opts || {};
    if (!String(opts.receiptNumber || '').trim()) {
      throw new Error('Receipt numbers are issued by the server — ' +
        'use lcSaveReceiptAsync (or the receipt returned with the payment).');
    }
    var now = new Date();
    var dateKey = now.toISOString().slice(0, 10).replace(/-/g, '');
    var built = { number: String(opts.receiptNumber).trim(),
      sequence: opts.sequence || null };

    // Snapshot the facility at issue time so reprints stay accurate
    var facilitySnapshot = (function () {
      var s = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};
      return {
        name:    s.facilityName || '',
        address: buildAddressString(s),
        phone:   [s.phonePrimary, s.phoneSecondary].filter(Boolean).join(' / '),
        email:   s.email || '',
        logoDataUrl: s.logoDataUrl || '',
        directorName: s.directorName || '',
        signatureDataUrl: s.signatureDataUrl || '',
        footer:  s.reportFooter || ''
      };
    })();

    var rec = {
      id: built.number,
      receiptNumber: built.number,
      sequence: built.sequence,
      dateKey: dateKey,
      printedAt: now.toISOString(),
      printedBy: actor().name,

      // Facility snapshot at issue time
      facility: facilitySnapshot,

      // Patient
      patientId: opts.patientId || '',
      patientName: opts.patientName || '',
      patientMobile: opts.patientMobile || '',
      patientSex: opts.patientSex || '',
      patientDob: opts.patientDob || '',

      // Encounter
      visitId: opts.visitId || '',
      service: opts.service || '',
      encounterDate: opts.encounterDate || '',

      // Billing
      items: Array.isArray(opts.items) ? opts.items.slice() : [],
      totalCharged: Number(opts.totalCharged) || 0,
      previousPaid: Number(opts.previousPaid) || 0,
      amountPaid: Number(opts.amountPaid) || 0,
      balanceRemaining: Number(opts.balanceRemaining) || 0,

      // Payment
      paymentMethod: opts.paymentMethod || 'Cash',
      paymentNote: opts.paymentNote || '',

      // Meta
      isReprint: false,
      reprintLog: []
    };

    var list = loadAll();
    list.push(rec);
    saveAll(list);

    if (window.lcAudit) {
      window.lcAudit('receipt.printed', {
        entity: 'receipt',
        entityId: rec.receiptNumber,
        patientId: rec.patientId,
        patientName: rec.patientName,
        visitId: rec.visitId,
        after: { amountPaid: rec.amountPaid, method: rec.paymentMethod },
        note: 'Receipt ' + rec.receiptNumber + ' · GHS ' + rec.amountPaid.toFixed(2)
      });
    }

    return rec;
  };

  // New receipt: omit the number, the server issues the next
  // permanent one and returns it; only that returned number is
  // cached/printed. A 409 reserved_id_conflict is shown plainly.
  window.lcSaveReceiptAsync = async function (opts) {
    opts = opts || {};
    if (!window.lcApiSaveReceipt) {
      throw new Error('Receipt numbers are issued by the server — sign in and try again.');
    }
    var payload = Object.assign({}, opts);
    delete payload.receiptNumber;
    var res;
    try {
      res = await window.lcApiSaveReceipt(payload);
    } catch (e) {
      var plain = window.lcReservedIdMessage && window.lcReservedIdMessage(e);
      if (plain) throw new Error(plain);
      throw e;
    }
    if (!res || !res.receiptNumber) {
      throw new Error('The server did not issue a receipt number.');
    }
    return window.lcSaveReceipt(
      Object.assign({}, opts, { receiptNumber: res.receiptNumber }));
  };

  window.lcCacheReceipt = function (receipt) {
    if (!receipt || !receipt.receiptNumber) throw new Error('receiptNumber is required');
    var list = loadAll();
    var index = list.findIndex(function (item) { return item.receiptNumber === receipt.receiptNumber; });
    if (index >= 0) list[index] = receipt;
    else list.push(receipt);
    saveAll(list);
    return receipt;
  };

  window.lcGetReceipt = function (receiptNumber) {
    return loadAll().find(function (r) { return r.receiptNumber === receiptNumber; }) || null;
  };

  window.lcListReceipts = function (filter) {
    filter = filter || {};
    var list = loadAll();

    if (filter.dateFrom) {
      list = list.filter(function (r) { return r.printedAt >= filter.dateFrom; });
    }
    if (filter.dateTo) {
      list = list.filter(function (r) { return r.printedAt <= filter.dateTo; });
    }
    if (filter.patientId) {
      list = list.filter(function (r) { return r.patientId === filter.patientId; });
    }
    if (filter.visitId) {
      list = list.filter(function (r) { return r.visitId === filter.visitId; });
    }
    if (filter.search) {
      var q = String(filter.search).toLowerCase();
      list = list.filter(function (r) {
        return (r.receiptNumber || '').toLowerCase().indexOf(q) >= 0 ||
               (r.patientName || '').toLowerCase().indexOf(q) >= 0 ||
               (r.patientId || '').toLowerCase().indexOf(q) >= 0 ||
               (r.visitId || '').toLowerCase().indexOf(q) >= 0;
      });
    }

    list.sort(function (a, b) { return String(b.printedAt).localeCompare(String(a.printedAt)); });
    return list;
  };

  window.lcRecordReceiptReprint = function (receiptNumber) {
    var list = loadAll();
    var i = list.findIndex(function (r) { return r.receiptNumber === receiptNumber; });
    if (i < 0) return false;
    list[i].reprintLog = list[i].reprintLog || [];
    list[i].reprintLog.push({
      at: new Date().toISOString(),
      by: actor().name
    });
    saveAll(list);

    if (window.lcAudit) {
      window.lcAudit('receipt.reprinted', {
        entity: 'receipt',
        entityId: receiptNumber,
        patientId: list[i].patientId,
        patientName: list[i].patientName,
        note: 'Reprinted by ' + actor().name
      });
    }
    return true;
  };

  /* =========================================================
     DAILY SUMMARY
  ========================================================= */
  window.lcTodayReceiptsSummary = function () {
    var today = new Date().toISOString().slice(0, 10);
    var list = loadAll().filter(function (r) {
      return (r.printedAt || '').slice(0, 10) === today;
    });

    var byMethod = {};
    var total = 0;
    list.forEach(function (r) {
      byMethod[r.paymentMethod] = (byMethod[r.paymentMethod] || 0) + Number(r.amountPaid || 0);
      total += Number(r.amountPaid || 0);
    });

    return {
      date: today,
      count: list.length,
      total: total,
      byMethod: byMethod,
      receipts: list
    };
  };

  /* =========================================================
     RENDER — RECEIPT HTML
  ========================================================= */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function money(n) {
    n = Number(n) || 0;
    return 'GHS ' + n.toFixed(2);
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }

  window.lcBuildReceiptHTML = function (receipt, size) {
    var spec = resolvePaper(size);
    var r = receipt;
    var f = buildFacilityForReceipt(r);

    if (spec.layout === 'thermal') {
      return buildThermalReceipt(r, spec, f);
    }
    if (spec.layout === 'a4-2up') {
      // Two DIFFERENT patients' receipts on ONE A4 sheet, cut apart.
      // A single receipt occupies the top half; the bottom half stays
      // blank so the sheet can be reused for the next patient.
      var second = r.secondReceipt || null;
      return '<div class="lc-a4-sheet">' +
        buildA4Receipt(r, f, true) +
        '<div class="lc-cut-line"><span>✂ Cut here</span></div>' +
        (second ? buildA4Receipt(second, buildFacilityForReceipt(second), true)
                : '<div class="lc-receipt lc-receipt-a4 lc-receipt-half lc-receipt-blank"></div>') +
        '</div>';
    }
    if (spec.layout === 'a5-2up') {
      // Optional two-patient A5 sheet. With no second patient the
      // other half stays blank — never a surprise duplicate copy.
      var mate = r.secondReceipt || null;
      return '<div class="lc-a5-2up-sheet">' +
        buildSheetReceipt(r, f, { spec: spec, cellWidthMm: 148.5 }) +
        '<div class="lc-cut-line-v"><span>✂</span></div>' +
        (mate ? buildSheetReceipt(mate, buildFacilityForReceipt(mate),
                  { spec: spec, cellWidthMm: 148.5 })
              : '<div class="lc-receipt lc-receipt-sheet lc-receipt-blank" style="width:148.5mm"></div>') +
        '</div>';
    }
    return buildSheetReceipt(r, f, { spec: spec });
  };

  /* ---------------------------------------------------------
     SHEET LAYOUT (A4 / A5 / A6 / custom, portrait or landscape)
     One layout, compacted by paper width so facility branding,
     receipt number, amounts, balance and payment method stay
     clear at every size.
  --------------------------------------------------------- */
  function buildSheetReceipt(r, f, opts) {
    opts = opts || {};
    var spec = opts.spec || normalizePaper('a4');
    var widthMm = opts.cellWidthMm || spec.widthMm;
    var compact = widthMm <= 160 ? ' lc-receipt-compact' : '';
    var narrow = widthMm <= 120 ? ' lc-receipt-narrow' : '';
    return buildA4Receipt(r, f, !!opts.halfPage,
      ' lc-receipt-sheet lc-receipt-' + spec.id + compact + narrow +
      (spec.orientation === 'landscape' ? ' lc-receipt-landscape' : ''),
      opts.copyLabel);
  }

  function buildA4Receipt(r, f, halfPage, extraClass, copyLabel) {
    f = f || buildFacilityForReceipt(r);
    var itemRows = (r.items || []).map(function (it, i) {
      return '<tr>' +
        '<td style="text-align:center;width:30px;">' + (i + 1) + '</td>' +
        '<td>' + esc(it.item || it.name || '') + '</td>' +
        '<td style="text-align:right;white-space:nowrap;">' + money(it.amount || 0) + '</td>' +
      '</tr>';
    }).join('');

    if (!itemRows) {
      itemRows = '<tr><td colspan="3" style="text-align:center;color:#888;font-style:italic;">No charge lines</td></tr>';
    }

    // Logo block — use uploaded logo, or fall back to 2-letter initials
    var logoSnippet = f.logoDataUrl
      ? '<div class="lc-rcpt-logo" style="background:#fff;padding:2px"><img src="' + esc(f.logoDataUrl) + '" alt="logo" style="max-width:100%;max-height:100%;object-fit:contain"></div>'
      : '<div class="lc-rcpt-logo">' + esc((f.name || 'Diagnostic Centre').slice(0, 2).toUpperCase()) + '</div>';

    // Contact line for header
    var contactBits = [];
    if (f.address) contactBits.push(esc(f.address));
    if (f.phone)   contactBits.push(esc(f.phone));
    if (f.email)   contactBits.push(esc(f.email));
    var contactLine = contactBits.join(' · ');

    var many = (r.items || []).length > 14 ? ' lc-many-items lc-very-many-items'
      : (r.items || []).length > 8 ? ' lc-many-items' : '';
    return '' +
    '<div class="lc-receipt lc-receipt-a4' + (halfPage ? ' lc-receipt-half' : '') +
      (extraClass || '') + many + '">' +
      (copyLabel ? '<div class="lc-copy-label">' + esc(copyLabel) + '</div>' : '') +
      // Header
      '<div class="lc-rcpt-header">' +
        '<div class="lc-rcpt-brand">' +
          logoSnippet +
          '<div>' +
            '<div class="lc-rcpt-facility">' + esc(f.name) + '</div>' +
            '<div class="lc-rcpt-tagline">' + esc(f.tagline) + '</div>' +
            (contactLine ? '<div class="lc-rcpt-addr">' + contactLine + '</div>' : '') +
          '</div>' +
        '</div>' +
        '<div class="lc-rcpt-meta">' +
          '<div class="lc-rcpt-title">PAYMENT RECEIPT</div>' +
          (r.isReprint ? '<div class="lc-rcpt-reprint">REPRINT</div>' : '') +
          '<div class="lc-rcpt-num">' + esc(r.receiptNumber) + '</div>' +
          '<div class="lc-rcpt-date">' + fmtDate(r.printedAt) + ' · ' + fmtTime(r.printedAt) + '</div>' +
        '</div>' +
      '</div>' +

      '<div class="lc-rcpt-rule"></div>' +

      // Patient info grid
      '<div class="lc-rcpt-patient">' +
        '<div><span>Patient</span>' + esc(r.patientName) + '</div>' +
        '<div><span>Patient ID</span>' + esc(r.patientId) + '</div>' +
        '<div><span>Encounter</span>' + esc(r.visitId) + '</div>' +
        '<div><span>Sex</span>' + esc(r.patientSex) + '</div>' +
        '<div><span>Mobile</span>' + esc(r.patientMobile) + '</div>' +
        '<div><span>Service</span>' + esc(r.service) + '</div>' +
      '</div>' +

      // Line items
      '<table class="lc-rcpt-items">' +
        '<thead>' +
          '<tr>' +
            '<th style="text-align:center;width:30px;">#</th>' +
            '<th>Item</th>' +
            '<th style="text-align:right;">Amount</th>' +
          '</tr>' +
        '</thead>' +
        '<tbody>' + itemRows + '</tbody>' +
      '</table>' +

      // Totals
      '<div class="lc-rcpt-totals">' +
        '<div class="lc-rcpt-row"><span>Total Charged</span><strong>' + money(r.totalCharged) + '</strong></div>' +
        '<div class="lc-rcpt-row"><span>Previously Paid</span><strong>' + money(r.previousPaid) + '</strong></div>' +
        '<div class="lc-rcpt-row lc-rcpt-highlight"><span>Amount Paid Now</span><strong>' + money(r.amountPaid) + '</strong></div>' +
        '<div class="lc-rcpt-row lc-rcpt-balance"><span>Balance Remaining</span><strong>' + money(r.balanceRemaining) + '</strong></div>' +
      '</div>' +

      // Payment method
      '<div class="lc-rcpt-paymethod">' +
        '<span>Payment Method</span>' +
        '<strong>' + esc(r.paymentMethod) + '</strong>' +
        (r.paymentNote ? '<em> · ' + esc(r.paymentNote) + '</em>' : '') +
      '</div>' +

      // Signatures
      '<div class="lc-rcpt-signatures">' +
        '<div class="lc-rcpt-sign-block">' +
          '<div class="lc-rcpt-sign-line"></div>' +
          '<div>Received by: ' + esc(r.printedBy || '—') + '</div>' +
        '</div>' +
        '<div class="lc-rcpt-sign-block">' +
          '<div class="lc-rcpt-sign-line"></div>' +
          '<div>Patient / Guardian signature</div>' +
        '</div>' +
      '</div>' +

      // Footer
      '<div class="lc-rcpt-footer">' +
        '<div>' + esc(f.footer) + '</div>' +
        '<div class="lc-rcpt-printed">Printed: ' + fmtDate(r.printedAt) + ' · ' + fmtTime(r.printedAt) + '</div>' +
      '</div>' +
    '</div>';
  }

  /* ---------------------------------------------------------
     THERMAL LAYOUT (58mm / 80mm / narrow custom roll)
     Single column, cut-friendly: dashed cut line and feed
     space at the end so the receipt tears off cleanly.
  --------------------------------------------------------- */
  function buildThermalReceipt(r, size, f) {
    f = f || buildFacilityForReceipt(r);
    var spec = normalizePaper(size);
    var wide = spec.widthMm >= 72;

    var itemRows = (r.items || []).map(function (it) {
      var name = it.item || it.name || '';
      return '<div class="lc-th-line">' +
        '<div class="lc-th-name">' + esc(name) + '</div>' +
        '<div class="lc-th-amount">' + money(it.amount || 0) + '</div>' +
      '</div>';
    }).join('');

    if (!itemRows) {
      itemRows = '<div class="lc-th-line"><div class="lc-th-name" style="color:#666;">No charge lines</div><div></div></div>';
    }

    // Logo above facility name on thermal
    var logoSnippet = f.logoDataUrl
      ? '<div class="lc-th-center" style="margin-bottom:3px">' +
          '<img src="' + esc(f.logoDataUrl) + '" alt="logo" style="max-height:' +
            (wide ? '22mm' : '14mm') + ';max-width:' +
            Math.max(30, spec.widthMm - 12) + 'mm;object-fit:contain">' +
        '</div>'
      : '';

    return '' +
    '<div class="lc-receipt lc-receipt-thermal ' +
      (spec.id === 'custom' ? 'lc-receipt-custom-thermal'
        : wide ? 'lc-receipt-80mm' : 'lc-receipt-58mm') +
      '" style="width:' + spec.widthMm + 'mm">' +
      logoSnippet +
      '<div class="lc-th-center lc-th-facility">' + esc(f.name) + '</div>' +
      (f.address ? '<div class="lc-th-center lc-th-addr">' + esc(f.address) + '</div>' : '') +
      (f.phone   ? '<div class="lc-th-center lc-th-addr">Tel: ' + esc(f.phone) + '</div>' : '') +
      (f.email   ? '<div class="lc-th-center lc-th-addr">' + esc(f.email) + '</div>' : '') +
      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-center lc-th-title">PAYMENT RECEIPT</div>' +
      (r.isReprint ? '<div class="lc-th-center lc-th-reprint">*** REPRINT ***</div>' : '') +
      '<div class="lc-th-center lc-th-num">' + esc(r.receiptNumber) + '</div>' +
      '<div class="lc-th-center lc-th-date">' + fmtDate(r.printedAt) + ' ' + fmtTime(r.printedAt) + '</div>' +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-row"><span>Patient:</span><strong>' + esc(r.patientName) + '</strong></div>' +
      '<div class="lc-th-row"><span>Patient ID:</span><strong>' + esc(r.patientId) + '</strong></div>' +
      '<div class="lc-th-row"><span>Encounter:</span><strong>' + esc(r.visitId) + '</strong></div>' +
      (r.patientSex ? '<div class="lc-th-row"><span>Sex:</span><strong>' + esc(r.patientSex) + '</strong></div>' : '') +
      (r.patientMobile ? '<div class="lc-th-row"><span>Mobile:</span><strong>' + esc(r.patientMobile) + '</strong></div>' : '') +
      (r.service ? '<div class="lc-th-row"><span>Service:</span><strong>' + esc(r.service) + '</strong></div>' : '') +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-items">' + itemRows + '</div>' +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-total"><span>Total Charged</span><strong>' + money(r.totalCharged) + '</strong></div>' +
      '<div class="lc-th-total"><span>Prev. Paid</span><strong>' + money(r.previousPaid) + '</strong></div>' +
      '<div class="lc-th-total lc-th-paid"><span>Paid Now</span><strong>' + money(r.amountPaid) + '</strong></div>' +
      '<div class="lc-th-total lc-th-balance"><span>Balance</span><strong>' + money(r.balanceRemaining) + '</strong></div>' +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-row"><span>Method:</span><strong>' + esc(r.paymentMethod) + '</strong></div>' +
      (r.paymentNote ? '<div class="lc-th-row"><span>Reference:</span><strong>' + esc(r.paymentNote) + '</strong></div>' : '') +
      '<div class="lc-th-row"><span>Served by:</span><strong>' + esc(r.printedBy) + '</strong></div>' +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-center lc-th-thanks">Thank you!</div>' +
      '<div class="lc-th-center lc-th-footer">' + esc(f.footer) + '</div>' +
      '<div class="lc-th-cut">✂ - - - - - - - - - - - - - - - -</div>' +
      '<div style="height:6mm;"></div>' +
    '</div>';
  }

  /* =========================================================
     PRINT STYLES
  ========================================================= */
  window.lcReceiptStyles = function (size) {
    var spec = resolvePaper(size);
    var base = '' +
      '.lc-receipt { color: #111; background: #fff; font-family: "Segoe UI", Arial, sans-serif; box-sizing: border-box; }' +
      '.lc-receipt * { box-sizing: border-box; }' +

      /* A4 */
      '.lc-receipt-a4 { width: 100%; max-width: none; margin: 0; padding: 8mm 10mm 16px; font-size: 12px; box-sizing: border-box; }' +
      '.lc-a4-sheet { width: 210mm; height: 297mm; padding: 5mm 0; margin: 0 auto; box-sizing: border-box; overflow: hidden; background: #fff; }' +
      '.lc-receipt-half { height: 141mm; max-height: 141mm; overflow: hidden; padding: 4mm 9mm 3mm; font-size: 11.5px; position: relative; }' +
      '.lc-copy-label { position: absolute; top: 3mm; right: 9mm; font-size: 9px; font-weight: 800; letter-spacing: 1.2px; color: #245b86; border: 1px solid #245b86; border-radius: 3px; padding: 2px 7px; }' +
      '.lc-cut-line { height: 5mm; margin: 0 8mm; border-top: 1.5px dashed #666; text-align: center; }' +
      '.lc-cut-line span { position: relative; top: -8px; background: #fff; padding: 0 8px; font-size: 9px; color: #555; letter-spacing: 1px; }' +
      '.lc-receipt-half .lc-rcpt-logo { width: 34px; height: 34px; font-size: 15px; }' +
      '.lc-receipt-half .lc-rcpt-facility { font-size: 14px; }' +
      '.lc-receipt-half .lc-rcpt-rule { margin: 7px 0 8px; }' +
      '.lc-receipt-half .lc-rcpt-patient { padding: 7px 10px; gap: 5px 14px; margin-bottom: 8px; font-size: 11.5px; }' +
      '.lc-receipt-half .lc-rcpt-items { margin-bottom: 8px; font-size: 11.5px; }' +
      '.lc-receipt-half .lc-rcpt-items th { padding: 5px 8px; }' +
      '.lc-receipt-half .lc-rcpt-items td { padding: 4px 8px; }' +
      '.lc-receipt-half .lc-rcpt-row { padding: 3px 0; font-size: 11.5px; }' +
      '.lc-receipt-half .lc-rcpt-highlight, .lc-receipt-half .lc-rcpt-balance { padding: 5px 8px; margin-top: 4px; font-size: 12px; }' +
      '.lc-receipt-half .lc-rcpt-paymethod { margin-top: 8px; padding: 6px 10px; }' +
      '.lc-receipt-half .lc-rcpt-signatures { margin-top: 16px; }' +
      '.lc-receipt-half .lc-rcpt-sign-line { height: 14px; }' +
      '.lc-receipt-half .lc-rcpt-footer { margin-top: 8px; padding-top: 6px; }' +
      '.lc-many-items .lc-rcpt-items td { padding: 2px 8px; font-size: 11px; }' +
      '.lc-many-items .lc-rcpt-signatures { margin-top: 8px; }' +
      '.lc-very-many-items .lc-rcpt-items td { padding: 1px 8px; font-size: 10px; }' +
      '.lc-very-many-items .lc-rcpt-patient { padding: 5px 10px; margin-bottom: 5px; }' +
      '.lc-very-many-items .lc-rcpt-footer { display: none; }' +
      '.lc-rcpt-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }' +
      '.lc-rcpt-brand { display: flex; gap: 12px; align-items: center; }' +
      '.lc-rcpt-logo { width: 48px; height: 48px; background: #d5b36a; color: #1a3a5c; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 20px; overflow: hidden; }' +
      '.lc-rcpt-facility { font-size: 16px; font-weight: 800; color: #1a3a5c; letter-spacing: 0.4px; }' +
      '.lc-rcpt-tagline { font-size: 10px; color: #6b7a8a; text-transform: uppercase; letter-spacing: 1px; margin-top: 2px; }' +
      '.lc-rcpt-addr { font-size: 10px; color: #6b7a8a; margin-top: 4px; }' +
      '.lc-rcpt-meta { text-align: right; }' +
      '.lc-rcpt-title { font-size: 13px; font-weight: 800; color: #1a3a5c; letter-spacing: 1px; }' +
      '.lc-rcpt-reprint { display: inline-block; background: #b74b43; color: #fff; font-size: 9px; font-weight: 800; padding: 2px 8px; border-radius: 3px; margin-top: 4px; letter-spacing: 1px; }' +
      '.lc-rcpt-num { font-size: 12px; font-weight: 700; color: #1a3a5c; margin-top: 4px; font-family: "Courier New", monospace; }' +
      '.lc-rcpt-date { font-size: 10px; color: #6b7a8a; margin-top: 2px; }' +
      '.lc-rcpt-rule { height: 2px; background: #1a3a5c; margin: 12px 0 14px; }' +
      '.lc-rcpt-patient { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px 16px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px 14px; margin-bottom: 14px; font-size: 12px; }' +
      '.lc-rcpt-patient > div span { display: block; font-size: 8px; text-transform: uppercase; letter-spacing: 0.6px; color: #6b7a8a; font-weight: 700; margin-bottom: 2px; }' +
      '.lc-rcpt-items { width: 100%; border-collapse: collapse; font-size: 12px; margin-bottom: 14px; }' +
      '.lc-rcpt-items th { background: #f1f4f8; padding: 8px 10px; text-align: left; font-size: 9px; text-transform: uppercase; color: #5a6a7a; border-bottom: 1px solid #e2e8f0; }' +
      '.lc-rcpt-items td { padding: 7px 10px; border-bottom: 1px solid #edf0f2; }' +
      '.lc-rcpt-totals { margin-left: auto; width: 320px; max-width: 100%; }' +
      '.lc-rcpt-row { display: flex; justify-content: space-between; padding: 5px 0; font-size: 12px; border-bottom: 1px solid #eee; }' +
      '.lc-rcpt-row strong { font-variant-numeric: tabular-nums; }' +
      '.lc-rcpt-highlight { background: #e8f5ee; padding: 8px 10px; margin-top: 6px; border-radius: 4px; font-size: 13px; border: 1px solid #b6dcc2; }' +
      '.lc-rcpt-highlight strong { color: #2d7a46; }' +
      '.lc-rcpt-balance { background: #fde8e8; padding: 8px 10px; margin-top: 6px; border-radius: 4px; font-size: 13px; border: 1px solid #f0c0c0; }' +
      '.lc-rcpt-balance strong { color: #b74b43; }' +
      '.lc-rcpt-paymethod { margin-top: 14px; padding: 8px 12px; background: #f8fafc; border-left: 3px solid #245b86; font-size: 12px; }' +
      '.lc-rcpt-paymethod span { font-size: 9px; text-transform: uppercase; color: #6b7a8a; font-weight: 700; letter-spacing: 0.5px; display: block; }' +
      '.lc-rcpt-paymethod strong { font-size: 13px; }' +
      '.lc-rcpt-paymethod em { color: #6b7a8a; font-size: 11px; }' +
      '.lc-rcpt-signatures { display: flex; justify-content: space-between; gap: 40px; margin-top: 40px; }' +
      '.lc-rcpt-sign-block { flex: 1; font-size: 11px; color: #6b7a8a; }' +
      '.lc-rcpt-sign-line { border-top: 1px solid #1a1a2e; margin-bottom: 4px; height: 30px; }' +
      '.lc-rcpt-footer { margin-top: 30px; padding-top: 10px; border-top: 1px solid #e2e8f0; font-size: 10px; color: #6b7a8a; text-align: center; }' +
      '.lc-rcpt-printed { font-size: 9px; margin-top: 4px; }' +

      /* THERMAL — base */
      '.lc-receipt-thermal { font-family: "Courier New", monospace; font-size: 11px; line-height: 1.35; padding: 2mm 3mm 4mm; margin: 0 auto; }' +
      '.lc-receipt-58mm { width: 58mm; }' +
      '.lc-receipt-80mm { width: 80mm; font-size: 12px; }' +
      '.lc-th-center { text-align: center; }' +
      '.lc-th-facility { font-weight: 800; font-size: 13px; letter-spacing: 0.5px; }' +
      '.lc-receipt-80mm .lc-th-facility { font-size: 15px; }' +
      '.lc-th-addr { font-size: 9px; }' +
      '.lc-receipt-80mm .lc-th-addr { font-size: 10px; }' +
      '.lc-th-divider { text-align: center; font-size: 10px; color: #000; margin: 4px 0; }' +
      '.lc-th-title { font-weight: 800; font-size: 12px; letter-spacing: 1px; margin-top: 4px; }' +
      '.lc-receipt-80mm .lc-th-title { font-size: 13px; }' +
      '.lc-th-reprint { font-weight: 800; font-size: 11px; color: #b74b43; letter-spacing: 1px; margin-top: 2px; }' +
      '.lc-th-num { font-weight: 700; font-size: 11px; margin-top: 3px; }' +
      '.lc-th-date { font-size: 10px; }' +
      '.lc-th-row { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; padding: 1px 0; }' +
      '.lc-th-row span { color: #555; }' +
      '.lc-th-row strong { text-align: right; word-break: break-word; }' +
      '.lc-th-items { margin-top: 4px; }' +
      '.lc-th-line { display: flex; justify-content: space-between; gap: 6px; font-size: 11px; padding: 1px 0; }' +
      '.lc-th-name { flex: 1; word-break: break-word; }' +
      '.lc-th-amount { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }' +
      '.lc-th-total { display: flex; justify-content: space-between; font-size: 11px; padding: 1px 0; }' +
      '.lc-th-paid { font-weight: 800; font-size: 12px; padding-top: 3px; }' +
      '.lc-th-balance { font-weight: 800; font-size: 12px; }' +
      '.lc-th-thanks { font-weight: 800; margin-top: 3px; font-size: 12px; }' +
      '.lc-th-footer { font-size: 9px; margin-top: 2px; }' +
      '.lc-th-cut { text-align: center; font-size: 9px; color: #444; margin-top: 6px; overflow: hidden; white-space: nowrap; }' +

      /* Sheet sizes — compact (A5 / two-on-A4 cells / small custom)
         and narrow (A6 / narrow custom) keep branding, receipt
         number, totals, balance and method readable. */
      '.lc-receipt-sheet { position: relative; }' +
      '.lc-a5-2up-sheet { width: 297mm; height: 210mm; display: flex; align-items: stretch; margin: 0 auto; box-sizing: border-box; overflow: hidden; background: #fff; }' +
      '.lc-a5-2up-sheet .lc-receipt-sheet { width: 148.5mm; height: 210mm; max-height: 210mm; overflow: hidden; flex: none; }' +
      '.lc-cut-line-v { width: 0; border-left: 1.5px dashed #666; position: relative; flex: none; }' +
      '.lc-cut-line-v span { position: absolute; top: 50%; left: -7px; background: #fff; padding: 4px 0; font-size: 9px; color: #555; }' +
      '.lc-receipt-compact { padding: 6mm 7mm 10px; font-size: 11px; }' +
      '.lc-receipt-compact .lc-rcpt-logo { width: 38px; height: 38px; font-size: 16px; }' +
      '.lc-receipt-compact .lc-rcpt-facility { font-size: 14px; }' +
      '.lc-receipt-compact .lc-rcpt-header { gap: 10px; flex-wrap: wrap; }' +
      '.lc-receipt-compact .lc-rcpt-rule { margin: 8px 0 10px; }' +
      '.lc-receipt-compact .lc-rcpt-patient { padding: 8px 10px; gap: 6px 12px; margin-bottom: 10px; font-size: 11px; }' +
      '.lc-receipt-compact .lc-rcpt-items { margin-bottom: 10px; font-size: 11px; }' +
      '.lc-receipt-compact .lc-rcpt-items th { padding: 5px 7px; }' +
      '.lc-receipt-compact .lc-rcpt-items td { padding: 4px 7px; }' +
      '.lc-receipt-compact .lc-rcpt-row { padding: 3px 0; font-size: 11px; }' +
      '.lc-receipt-compact .lc-rcpt-highlight, .lc-receipt-compact .lc-rcpt-balance { padding: 6px 8px; font-size: 12px; }' +
      '.lc-receipt-compact .lc-rcpt-paymethod { margin-top: 10px; padding: 6px 10px; }' +
      '.lc-receipt-compact .lc-rcpt-signatures { margin-top: 22px; gap: 24px; }' +
      '.lc-receipt-compact .lc-rcpt-sign-line { height: 18px; }' +
      '.lc-receipt-compact .lc-rcpt-footer { margin-top: 14px; padding-top: 7px; }' +
      '.lc-receipt-narrow { padding: 4mm 5mm 8px; font-size: 10.5px; }' +
      '.lc-receipt-narrow .lc-rcpt-header { flex-direction: column; gap: 6px; }' +
      '.lc-receipt-narrow .lc-rcpt-meta { text-align: left; }' +
      '.lc-receipt-narrow .lc-rcpt-logo { width: 32px; height: 32px; font-size: 14px; }' +
      '.lc-receipt-narrow .lc-rcpt-facility { font-size: 13px; }' +
      '.lc-receipt-narrow .lc-rcpt-patient { grid-template-columns: repeat(2, 1fr); }' +
      '.lc-receipt-narrow .lc-rcpt-totals { width: 100%; }' +
      '.lc-receipt-narrow .lc-rcpt-signatures { flex-direction: column; gap: 14px; }';

    // Screen/preview sizing for the chosen paper (the print rules
    // below pin the same dimensions with @page).
    var screen = '';
    if (spec.layout === 'sheet') {
      screen = '.lc-receipt-sheet { width: ' + spec.widthMm + 'mm; min-height: ' +
        Math.max(0, spec.heightMm - 1) + 'mm; margin: 0 auto; }';
    } else if (spec.layout === 'thermal') {
      // Custom narrow paper has a real chosen height — honour it in
      // preview too, not only the width (H4).
      screen = '.lc-receipt-thermal { width: ' + spec.widthMm + 'mm;' +
        (spec.heightMm ? ' min-height: ' + Math.max(0, spec.heightMm - 1) + 'mm;' : '') + ' }';
    }

    var print = '';
    if (spec.layout === 'thermal') {
      // Thermal roll: fixed width, length follows the receipt.
      print = '@page { size: ' + spec.pageSizeCss + '; margin: 0; }' +
        ' html, body { margin: 0 !important; padding: 0 !important; width: ' +
        spec.widthMm + 'mm !important; }' +
        ' .lc-receipt-thermal { width: ' + spec.widthMm + 'mm !important; margin: 0 !important; }';
    } else if (spec.layout === 'a4-2up') {
      print = '@page { size: A4 portrait; margin: 0; } html, body { margin: 0 !important; padding: 0 !important; width: 210mm !important; height: 297mm !important; overflow: hidden !important; } .lc-a4-sheet { width: 210mm !important; height: 297mm !important; } .lc-receipt-a4 { width: 100% !important; max-width: none !important; margin: 0 !important; } .lc-receipt-half { height: 141mm !important; max-height: 141mm !important; padding: 4mm 9mm 3mm !important; }';
    } else if (spec.layout === 'a5-2up') {
      print = '@page { size: 297mm 210mm; margin: 0; }' +
        ' html, body { margin: 0 !important; padding: 0 !important; width: 297mm !important; height: 210mm !important; overflow: hidden !important; }' +
        ' .lc-a5-2up-sheet { width: 297mm !important; height: 210mm !important; }';
    } else {
      // A4 / A5 / A6 / custom sheet, portrait or landscape —
      // exact millimetres so the printer driver gets the size
      // the user picked.
      print = '@page { size: ' + spec.pageSizeCss + '; margin: 0; }' +
        ' html, body { margin: 0 !important; padding: 0 !important; width: ' +
        spec.widthMm + 'mm !important; }' +
        ' .lc-receipt-sheet { width: ' + spec.widthMm + 'mm !important; max-width: none !important; margin: 0 !important; }';
    }

    return base + screen + '@media print { ' + print + ' .no-print { display: none !important; } }';
  };

  /* =========================================================
     PRINT OPEN
  ========================================================= */
 window.lcPrintReceipt = function (receipt, size) {
  var spec = resolvePaper(size);
  // Normal print = exactly one person. A secondReceipt is honoured
  // only on an explicitly chosen two-patient paper; otherwise it is
  // stripped so no other patient can appear on the sheet.
  if (receipt && receipt.secondReceipt && !spec.twoUp) {
    receipt = Object.assign({}, receipt);
    delete receipt.secondReceipt;
  }
  // A two-up size with no second patient is a normal one-person
  // print, so downgrade it instead of leaving a blank/COPY half.
  if (spec.twoUp && !(receipt && receipt.secondReceipt)) {
    spec = normalizePaper(spec.id === 'a5-2up' ? 'a5' : 'a4');
  }
  if (!spec.valid) {
    if (window.lcToast) window.lcToast(spec.error, 'warning');
    return false;
  }
  // Remember the chosen size — except for one-off actions like
  // the two-patients-on-A4 button, which pass keepPaperPref so
  // they do not overwrite the user's usual size.
  if (!(size && size.keepPaperPref)) window.lcSaveReceiptPaperPref(spec);
  var html = window.lcBuildReceiptHTML(receipt, spec);
  var css = window.lcReceiptStyles(spec);

  var popupWidth = Math.min(950, Math.max(360, Math.round(spec.widthMm * 96 / 25.4) + 40));
  var win = window.open('', '_blank', 'width=' + popupWidth + ',height=800');
  if (!win) {
    if (window.lcToast) window.lcToast('Popup blocked — allow popups for printing', 'warning');
    return false;
  }
  var doc = win.document;
  doc.open();
  doc.write('<!DOCTYPE html><html><head><meta charset="UTF-8"><title>' +
    esc(receipt.receiptNumber) + '</title><style>' +
    'html { color-scheme: light; }\n' +
    'html, body { background: #ffffff; margin: 0; padding: 0; width: 100%; }\nbody { display: block; }\n' +
    '*, body, body * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }\n' +
    css +
    '@media print { body { background: #fff; padding: 0; } }\n' +
    '</style></head><body>' +
    html +
    '</body></html>');
  doc.close();

  function contentHeightMm() {
    var hPx = Math.max(doc.body ? doc.body.scrollHeight : 0,
      doc.documentElement ? doc.documentElement.scrollHeight : 0);
    return hPx * 25.4 / 96;
  }
  function warnClipping(detail) {
    var msg = detail + ' Check the print preview carefully — choose a larger paper size if anything is cut off.';
    if (window.lcMessage) {
      window.lcMessage(msg, 'warning', { title: 'Receipt may be clipped', duration: 12000 });
    }
    try {
      var banner = doc.createElement('div');
      banner.className = 'no-print';
      banner.style.cssText = 'background:#FBF0DA;color:#7a4d00;border:1px solid #e0b566;' +
        'padding:10px 12px;font:600 13px system-ui,sans-serif;margin:8px';
      banner.textContent = '⚠ ' + msg;
      doc.body.insertBefore(banner, doc.body.firstChild);
    } catch (e) {}
  }
  function checkClipping() {
    try {
      if (spec.layout === 'a4-2up') {
        var halves = doc.querySelectorAll('.lc-receipt-half:not(.lc-receipt-blank)');
        for (var i = 0; i < halves.length; i++) {
          if (halves[i].scrollHeight * 25.4 / 96 > 142) {
            warnClipping('One receipt is taller than its half of the A4 sheet and may be clipped at the cut line.');
            return;
          }
        }
      } else if (spec.layout === 'a5-2up') {
        if (contentHeightMm() > 211) {
          warnClipping('A receipt is taller than the A5 two-on-A4 sheet and may be clipped.');
        }
      } else if (spec.id === 'custom' && spec.heightMm &&
                 contentHeightMm() > spec.heightMm + 1) {
        warnClipping('This receipt needs about ' + Math.ceil(contentHeightMm()) +
          'mm but the custom paper height is ' + spec.heightMm + 'mm.');
      }
    } catch (e) {}
  }
  function recordReprintsNow() {
    // Audit at print-dialog time, never before: a blocked popup or
    // invalid size must not leave a false "reprinted" record. This
    // records that the dialog opened — not that paper came out.
    [receipt, receipt && receipt.secondReceipt].forEach(function (r) {
      if (r && r.isReprint && r.receiptNumber) {
        window.lcRecordReceiptReprint(r.receiptNumber);
      }
    });
  }
  function openPrintDialog() {
    checkClipping();
    if (spec.thermal) {
      // Chromium ignores `@page { size: 58mm auto }`, so pin the roll
      // page. A custom height is the user's chosen page height and
      // is honoured exactly; preset rolls use the measured receipt length
      // (measured AFTER the logo has loaded, below).
      try {
        var hMm = (spec.id === 'custom' && spec.heightMm)
          ? spec.heightMm
          : Math.max(40, Math.ceil(contentHeightMm()) + 2);
        var st = doc.createElement('style');
        st.textContent = '@media print { @page { size: ' + spec.widthMm + 'mm ' +
          hMm + 'mm; margin: 0; } }';
        doc.head.appendChild(st);
      } catch (e) {}
    }
    recordReprintsNow();
    try { win.focus(); win.print(); } catch (e) { console.warn('print failed', e); }
  }
  // Wait for the logo (and any image) before measuring height —
  // measuring first under-counted thermal length and clipped.
  var imgs = Array.prototype.slice.call(doc.images || []);
  var waits = imgs.filter(function (im) { return !im.complete; }).map(function (im) {
    return new Promise(function (resolve) {
      im.addEventListener('load', resolve, { once: true });
      im.addEventListener('error', resolve, { once: true });
      setTimeout(resolve, 2000);
    });
  });
  if (waits.length) Promise.all(waits).then(function () { setTimeout(openPrintDialog, 60); });
  else setTimeout(openPrintDialog, 350);

  return true; // popup opened; printing itself is the user's dialog choice
};

  window.lcReprintReceipt = function (receiptNumber, size) {
    var r = window.lcGetReceipt(receiptNumber);
    if (!r) {
      if (window.lcToast) window.lcToast('Receipt not found', 'error');
      return false;
    }
    var copy = Object.assign({}, r, { isReprint: true });
    // Reprint is audited by lcPrintReceipt when the dialog opens.
    // No size given: facility one-person default (A5 unless admin changed it).
    return window.lcPrintReceipt(copy, size);
  };

  // Print TWO different patients' receipts together on one A4 sheet.
  // Each receipt is recorded/audited as a reprint individually.
  window.lcPrintTwoReceipts = function (first, second) {
    function resolve(x) {
      if (!x) return null;
      return typeof x === 'string' ? window.lcGetReceipt(x) : x;
    }
    var a = resolve(first), b = resolve(second);
    if (!a || !b) {
      if (window.lcToast) window.lcToast('Select two receipts to print on one A4 sheet', 'warning');
      return false;
    }
    if ((a.receiptNumber && a.receiptNumber === b.receiptNumber) ||
        (a.patientId && b.patientId && a.patientId === b.patientId)) {
      if (window.lcToast) window.lcToast('Choose receipts for two different patients for the optional two-on-one-A4 print', 'warning');
      return false;
    }
    // Both reprints are audited when the print dialog opens.
    var top = Object.assign({}, a, { isReprint: true,
      secondReceipt: Object.assign({}, b, { isReprint: true }) });
    return window.lcPrintReceipt(top, { paper: 'a4-2up', keepPaperPref: true });
  };

  console.log('🧾 LabCore Receipts Engine loaded');
})();