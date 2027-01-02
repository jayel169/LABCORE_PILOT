// shared/labcore-labels.js
// LabCore — Label & Barcode Engine
(function () {
  'use strict';

  const TEMPLATE_KEY = 'labcore_label_template';
  const REGISTRY_KEY = 'labcore_specimens';
  const PRINT_LOG_KEY = 'labcore_label_print_log';

  // ---------- DEFAULT TEMPLATE ----------
  // Built dynamically so it always reflects the Settings page.
  // v8.9 white-label: patient-facing label header is the facility short
  // code, else neutral Diagnostic Centre — never the software name.
  function facilityShort() {
    var s = window.lcSettings || {};
    return (s.facilityShort && s.facilityShort()) || '';
  }
  function isSoftwareHeader(text) {
    return /^(labcore|lc)$/i.test(String(text || '').trim());
  }
  function labelHeaderText(tpl) {
    var header = tpl && tpl.headerText ? String(tpl.headerText) : '';
    if (!header || isSoftwareHeader(header)) return facilityShort() || 'DIAGNOSTIC CENTRE';
    return header;
  }
  window.lcLabelHeaderText = labelHeaderText;

  function buildDefaultTemplate() {
    var shortName = facilityShort() || 'DIAGNOSTIC CENTRE';
    return {
      sizeId: '50x30',
      widthMm: 50,
      heightMm: 30,
      showLogo: false,
      showPatientName: true,
      showPatientId: true,
      showVisitId: false,
      showTests: true,
      showContainer: true,
      showSpecimenType: true,
      showDate: true,
      showPriority: true,
      encodeTestsInBarcode: false,
      barcodeHeightMm: 8,
      headerText: shortName,
      copiesPerSpecimen: 1,
      orientation: 'landscape',
      gapMm: 0,
      insetMm: 1.5,
      fontScale: 1,
      barcodeScale: 1
    };
  }
  const DEFAULT_TEMPLATE = buildDefaultTemplate();

  const SIZE_PRESETS = {
    '50x25': { widthMm: 50, heightMm: 25, label: '50 × 25 mm — blood tube (thermal)' },
    '50x30': { widthMm: 50, heightMm: 30, label: '50 × 30 mm — blood tube, default (thermal)' },
    '40x25': { widthMm: 40, heightMm: 25, label: '40 × 25 mm — blood tube (thermal)' },
    '38x25': { widthMm: 38, heightMm: 25, label: '38 × 25 mm — blood tube (thermal)' },
    '30x20': { widthMm: 30, heightMm: 20, label: '30 × 20 mm (small thermal)' },
    '58x40': { widthMm: 58, heightMm: 40, label: '58 × 40 mm (58 mm roll)' },
    '80x50': { widthMm: 80, heightMm: 50, label: '80 × 50 mm (80 mm roll)' },
    '60x40': { widthMm: 60, heightMm: 40, label: '60 × 40 mm (thermal)' },
    'custom': { widthMm: 50, heightMm: 30, label: 'Custom width × height (mm)' },
    'a4sheet': { widthMm: 48.5, heightMm: 25.4, label: 'Optional A4 label sheet 4×10 (48.5 × 25.4 mm)' }
  };
  function clampNum(v, min, max, fallback) {
    var n = Number(v);
    return isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  }
  function normalizeTemplate(tpl) {
    var out = Object.assign({}, buildDefaultTemplate(), tpl || {});
    out.widthMm = clampNum(out.widthMm, 20, 120, 50);
    out.heightMm = clampNum(out.heightMm, 12, 120, 30);
    out.copiesPerSpecimen = Math.round(clampNum(out.copiesPerSpecimen, 1, 10, 1));
    out.barcodeHeightMm = clampNum(out.barcodeHeightMm, 4, 25, 8);
    out.gapMm = clampNum(out.gapMm, 0, 10, 0);
    out.insetMm = clampNum(out.insetMm, 0.5, 5, 1.5);
    out.fontScale = clampNum(out.fontScale, 0.7, 1.4, 1);
    out.barcodeScale = clampNum(out.barcodeScale, 0.7, 1.5, 1);
    if (['landscape', 'portrait', 'rotate90'].indexOf(out.orientation) < 0) out.orientation = 'landscape';
    if (!SIZE_PRESETS[out.sizeId]) out.sizeId = 'custom';
    return out;
  }
  function pageDimensions(tpl) {
    var t = normalizeTemplate(tpl);
    if (t.sizeId === 'a4sheet') return { widthMm: 210, heightMm: 297, labelWidthMm: t.widthMm, labelHeightMm: t.heightMm, a4Sheet: true };
    var swapped = t.orientation === 'portrait' || t.orientation === 'rotate90';
    return {
      widthMm: swapped ? t.heightMm : t.widthMm,
      heightMm: (swapped ? t.widthMm : t.heightMm) + t.gapMm,
      labelWidthMm: swapped ? t.heightMm : t.widthMm,
      labelHeightMm: swapped ? t.widthMm : t.heightMm,
      contentWidthMm: t.orientation === 'portrait' ? t.heightMm : t.widthMm,
      contentHeightMm: t.orientation === 'portrait' ? t.widthMm : t.heightMm,
      a4Sheet: false
    };
  }
  window.lcLabelNormalizeTemplate = normalizeTemplate;
  window.lcLabelPageDimensions = pageDimensions;

  // ---------- TEMPLATE STORE ----------
 window.lcLabelGetTemplate = function () {
  var facility = {};
  try {
    facility = (window.lcSettings && window.lcSettings.get &&
      window.lcSettings.get('labelTemplate')) || {};
  } catch (e) {}
  try {
    const raw = localStorage.getItem(TEMPLATE_KEY);
    if (raw) {
      const saved = normalizeTemplate(Object.assign({}, DEFAULT_TEMPLATE, facility, JSON.parse(raw)));
      var liveShort = facilityShort();
      if (isSoftwareHeader(saved.headerText)) {
        saved.headerText = liveShort || 'DIAGNOSTIC CENTRE';
      } else if (liveShort && !saved.headerText) {
        saved.headerText = liveShort;
      }
      return saved;
    }
  } catch (e) {}
  return normalizeTemplate(Object.assign({}, buildDefaultTemplate(), facility));
};

  window.lcLabelSaveTemplate = function (tpl) {
    var clean = normalizeTemplate(tpl);
    try { localStorage.setItem(TEMPLATE_KEY, JSON.stringify(clean)); return true; }
    catch (e) { return false; }
  };
  // Facility default (server settings) + harmless local printer preference.
  window.lcLabelSaveFacilityTemplate = async function (tpl) {
    var clean = normalizeTemplate(tpl);
    window.lcLabelSaveTemplate(clean);
    var user = (window.lcGetUser && window.lcGetUser()) || {};
    var isAdmin = user.role === 'admin' || user.hasAdminPower;
    if (!isAdmin || !window.lcApiFetch) return { local: true, facility: false };
    await window.lcApiFetch('/settings', {
      method: 'PUT', body: JSON.stringify({ labelTemplate: clean })
    });
    if (window.lcSettings && window.lcSettings.set) window.lcSettings.set('labelTemplate', clean);
    return { local: true, facility: true };
  };

  window.lcLabelSizePresets = SIZE_PRESETS;
  window.lcLabelDefaultTemplate = DEFAULT_TEMPLATE;
  window.lcLabelBuildDefaultTemplate = buildDefaultTemplate;

  // ---------- SPECIMEN REGISTRY ----------
  function readRegistry() {
    try { return JSON.parse(localStorage.getItem(REGISTRY_KEY) || '[]'); }
    catch (e) { return []; }
  }
  function writeRegistry(list) {
    try { localStorage.setItem(REGISTRY_KEY, JSON.stringify(list)); return true; }
    catch (e) { return false; }
  }

  // Register a specimen in the local label registry. With a
  // server-issued specimenId this is synchronous (existing callers).
  // Without one, the ID is omitted on save, the server issues the
  // permanent number, and the returned ID is what gets registered —
  // labels must only ever print that returned number. Returns a
  // Promise for the record in the omitted-ID case.
  window.lcSpecimenRegister = function (spec) {
    if (!spec) return false;
    if (!String(spec.specimenId || '').trim()) {
      if (!window.lcApiSaveSpecimen) return Promise.resolve(false);
      var payload = Object.assign({}, spec);
      delete payload.specimenId;
      return window.lcApiSaveSpecimen(payload).then(function (res) {
        var issued = res && res.specimens && res.specimens[0] &&
          res.specimens[0].specimenId;
        if (!issued) throw new Error('The server did not issue a specimen number.');
        return window.lcSpecimenRegister(
          Object.assign({}, spec, { specimenId: issued })) &&
          Object.assign({}, spec, { specimenId: issued });
      }).catch(function (e) {
        var plain = window.lcReservedIdMessage && window.lcReservedIdMessage(e);
        if (window.lcToast) {
          window.lcToast(plain || ('Specimen not registered: ' + e.message), 'error');
        }
        throw e;
      });
    }
    const list = readRegistry();
    const i = list.findIndex(s => s.specimenId === spec.specimenId);
    const record = {
      specimenId: spec.specimenId,
      patientId: spec.patientId || '',
      patientName: spec.patientName || '',
      visitId: spec.visitId || '',
      tests: Array.isArray(spec.tests) ? spec.tests : [],
      container: spec.container || '',
      specimenType: spec.specimenType || '',
      priority: spec.priority || 'Routine',
      receivedAt: spec.receivedAt || new Date().toISOString(),
      receivedBy: spec.receivedBy || (window.lcCurrentUserName ? window.lcCurrentUserName() : 'User'),
      labelPrinted: false,
      labelPrintedAt: null,
      labelPrintedBy: null
    };
    if (i >= 0) list[i] = Object.assign(list[i], record);
    else list.push(record);
    // Push to server too (fire-and-forget). A 409 here means this
    // number belongs to a different patient/visit: say so plainly
    // instead of silently keeping a mislabelled local record.
    if (window.lcApiSaveSpecimen) {
      try {
        var pushed = window.lcApiSaveSpecimen(record);
        if (pushed && pushed.catch) pushed.catch(function (e) {
          var plain = window.lcReservedIdMessage && window.lcReservedIdMessage(e);
          if (plain && window.lcToast) window.lcToast(plain, 'error');
        });
      } catch (e) {}
    }

    return writeRegistry(list);
  };

  window.lcSpecimenAll = function () { return readRegistry(); };

  window.lcSpecimenUnprinted = function (sinceIso) {
    const list = readRegistry().filter(s => !s.labelPrinted);
    if (!sinceIso) return list;
    return list.filter(s => s.receivedAt >= sinceIso);
  };

  window.lcSpecimenByPatient = function (patientId) {
    return readRegistry().filter(s => s.patientId === patientId);
  };

  window.lcSpecimenMarkPrinted = function (specimenId, by) {
    const list = readRegistry();
    const i = list.findIndex(s => s.specimenId === specimenId);
    if (i < 0) return false;
    list[i].labelPrinted = true;
    list[i].labelPrintedAt = new Date().toISOString();
    list[i].labelPrintedBy = by || (window.lcCurrentUserName ? window.lcCurrentUserName() : 'User');

    const ok = writeRegistry(list);
    if (ok && window.lcApiMarkSpecimenPrinted) {
      try { window.lcApiMarkSpecimenPrinted(specimenId); } catch (e) {}
    }
    return ok;
  };

  window.lcSpecimenMarkPrintedBulk = function (specimenIds, by) {
    const list = readRegistry();
    let n = 0;
    const now = new Date().toISOString();
    const who = by || (window.lcCurrentUserName ? window.lcCurrentUserName() : 'User');
    list.forEach(s => {
      if (specimenIds.indexOf(s.specimenId) >= 0 && !s.labelPrinted) {
        s.labelPrinted = true;
        s.labelPrintedAt = now;
        s.labelPrintedBy = who;
        n++;
      }
    });
    writeRegistry(list);

    // Push each marked specimen to the server
    if (window.lcApiMarkSpecimenPrinted) {
      (specimenIds || []).forEach(function (id) {
        try { window.lcApiMarkSpecimenPrinted(id); } catch (e) {}
      });
    }

    return n;
  };

  // ---------- PRINT LOG ----------
  window.lcLabelLogPrint = function (specimenIds, templateSizeId) {
    try {
      const log = JSON.parse(localStorage.getItem(PRINT_LOG_KEY) || '[]');
      log.push({
        at: new Date().toISOString(),
        by: window.lcCurrentUserName ? window.lcCurrentUserName() : 'User',
        specimenIds: specimenIds || [],
        count: (specimenIds || []).length,
        size: templateSizeId || '50x30'
      });
      const trimmed = log.slice(-500);
      localStorage.setItem(PRINT_LOG_KEY, JSON.stringify(trimmed));
    } catch (e) {}
  };

  // ---------- BARCODE RENDERING ----------
  /**
   * Renders a CODE128 barcode on a canvas.
   * @param {string} text  Value to encode
   * @param {object} opts  { width, height, displayValue, fontSize, margin }
   * @returns {HTMLCanvasElement|null}
   */
  window.lcRenderBarcodeCanvas = function (text, opts) {
    if (!text) return null;
    opts = opts || {};
    if (typeof JsBarcode === 'undefined') {
      console.warn('JsBarcode not loaded');
      return null;
    }
    const canvas = document.createElement('canvas');
    try {
      JsBarcode(canvas, String(text), {
        format: 'CODE128',
        width: opts.width || 1.4,
        height: opts.height || 40,
        displayValue: opts.displayValue !== false,
        fontSize: opts.fontSize || 11,
        font: 'monospace',
        textMargin: 2,
        margin: opts.margin == null ? 4 : opts.margin,
        background: '#ffffff',
        lineColor: '#000000'
      });
      return canvas;
    } catch (e) {
      console.warn('Barcode failed:', e);
      return null;
    }
  };

  window.lcRenderBarcodeDataUrl = function (text, opts) {
    const c = window.lcRenderBarcodeCanvas(text, opts);
    return c ? c.toDataURL('image/png') : null;
  };

  // ---------- ZPL BUILDER ----------
  /**
   * Build ZPL for a batch of specimens (203 dpi by default).
   * Layout: 50 × 30 mm label at 203 dpi = 400 × 240 dots.
   */
  window.lcBuildZPL = function (specimens, tpl) {
    tpl = tpl || window.lcLabelGetTemplate();
    const dpi = 203;
    const mmToDots = mm => Math.round(mm * dpi / 25.4);
    const W = mmToDots(tpl.widthMm);
    const H = mmToDots(tpl.heightMm);

    let zpl = '';
    (specimens || []).forEach(s => {
      zpl += '^XA\n';
      zpl += '^CI28\n'; // UTF-8
      zpl += '^PW' + W + '\n';
      zpl += '^LL' + H + '\n';
      zpl += '^LH0,0\n';
      let y = 8;

      // Header text (acts as logo)
      var headerText = tpl.headerText ? labelHeaderText(tpl) : '';
      if (headerText) {
        zpl += '^FO10,' + y + '^A0N,20,20^FD' + zplText(headerText) + '^FS\n';
        zpl += '^FO' + (W - 10 - mmToDots(8)) + ',' + y + '^A0N,16,16^FD' + String(s.priority || 'Routine').replace(/[\^~]/g, '') + '^FS\n';
        y += 22;
      }

      // Barcode
      const barcodeValue = zplText(tpl.encodeTestsInBarcode
        ? (s.specimenId + ' ' + (s.tests || []).join(','))
        : s.specimenId);
      zpl += '^FO10,' + y + '^BY1.6,2.0,' + mmToDots(tpl.barcodeHeightMm) + '^BCN,,' + (tpl.showTests ? 'N' : 'Y') + ',N,N^FD' + barcodeValue + '^FS\n';
      y += mmToDots(tpl.barcodeHeightMm) + (tpl.showTests ? 4 : 22);

      // Human-readable ID (only if barcode does not display value)
      if (tpl.showTests) {
        zpl += '^FO10,' + y + '^A0N,18,18^FD' + zplText(s.specimenId) + '^FS\n';
        y += 20;
      }

      if (tpl.showPatientName && s.patientName) {
        zpl += '^FO10,' + y + '^A0N,15,15^FD' + zplText(truncate(s.patientName, 28)) + '^FS\n';
        y += 16;
      }
      if (tpl.showPatientId || tpl.showVisitId) {
        const line = [];
        if (tpl.showPatientId) line.push(s.patientId);
        if (tpl.showVisitId) line.push(s.visitId);
        zpl += '^FO10,' + y + '^A0N,13,13^FD' + zplText(line.join(' · ')) + '^FS\n';
        y += 14;
      }
      if (tpl.showTests && s.tests && s.tests.length) {
        const txt = truncate(s.tests.join(', '), 42);
        zpl += '^FO10,' + y + '^A0N,13,13^FD' + zplText(txt) + '^FS\n';
        y += 14;
      }
      if (tpl.showContainer || tpl.showSpecimenType || tpl.showDate) {
        const parts = [];
        if (tpl.showContainer && s.container) parts.push(s.container);
        if (tpl.showSpecimenType && s.specimenType) parts.push(s.specimenType);
        if (tpl.showDate && s.receivedAt) parts.push(new Date(s.receivedAt).toLocaleString('en-GB',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}));
        zpl += '^FO10,' + y + '^A0N,11,11^FD' + zplText(truncate(parts.join(' · '), 48)) + '^FS\n';
      }

      zpl += '^XZ\n';
    });
    return zpl;
  };

  function zplText(str) {
    return String(str == null ? '' : str).replace(/[\^~]/g, '');
  }

  function truncate(str, n) {
    str = String(str || '');
    return str.length <= n ? str : str.slice(0, n - 1) + '…';
  }

  window.lcDownloadText = function (filename, text, mime) {
    const blob = new Blob([text], { type: mime || 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  console.log('🏷️ LabCore Labels engine loaded');
})();