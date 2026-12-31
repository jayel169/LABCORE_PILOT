/* =========================================================
   labcore-print.js — LabCore print engine (v4.3)
   Public surface:
     window.lcPrintOpen(templateId, context)
     window.lcPrintTemplates()
     window.lcPrintThemes()
     window.lcPrintPreviewHTML(templateId, context) → string
     window.lcPrintBuildHtml(templateId, context) → string
     window.lcParametersForOrder(orderItem)

   Templates: standard, cumulative, criticalAlert, rejection, referral, receipt

   v4.3 changelog (ISO 15189:2022 §7.4.1.6):
     - parametersForOrder() now carries resultMode, codedOptions,
       numericRange, primaryMode from the panel config, so the
       renderer can distinguish numeric from coded branches.
     - renderPanel() reads the analyst's recorded mode (result.mode)
       and prints the unit only for numeric, the qualifier only for
       coded. Never both. Never a unit next to a coded value.
     - renderPanel() composes the reference text from the same branch
       the analyst used. Numeric → "0 – 4 /HPF"; Coded → "Normal: …".
     - renderCumulative() inherits the same rules so screen and paper
       and the cumulative report all agree.
   ========================================================= */
(function () {
  'use strict';

  var esc = function (s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  };

  function setting(key, fallback) {
    try {
      if (window.lcSettings && typeof window.lcSettings.get === 'function') {
        var all = window.lcSettings.get() || {}
  function safeDim(v, dflt) { return /^\d+(\.\d+)?(mm|cm|in)$/.test(String(v || '')) ? String(v) : dflt; };
        var v = all[key];
        if (v != null && String(v).trim() !== '') return v;
      }
    } catch (e) {}
    return fallback;
  }

  function fmtDate(d, withTime) {
    if (!d) return '—';
    var dt = new Date(d);
    if (isNaN(dt.getTime())) return esc(d);
    return withTime ? dt.toLocaleString() : dt.toLocaleDateString();
  }

  function money(n, cur) {
    var v = Number(n);
    if (isNaN(v)) v = 0;
    return (cur || '') + ' ' + v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /* =========================================================
     Code 39 barcode (inline SVG, no libraries)
     ========================================================= */
  var C39 = {
    '0':'nnnwwnwnn','1':'wnnwnnnnw','2':'nnwwnnnnw','3':'wnwwnnnnn','4':'nnnwwnnnw',
    '5':'wnnwwnnnn','6':'nnwwwnnnn','7':'nnnwnnwnw','8':'wnnwnnwnn','9':'nnwwnnwnn',
    'A':'wnnnnwnnw','B':'nnwnnwnnw','C':'wnwnnwnnn','D':'nnnnwwnnw','E':'wnnnwwnnn',
    'F':'nnwnwwnnn','G':'nnnnnwwnw','H':'wnnnnwwnn','I':'nnwnnwwnn','J':'nnnnwwwnn',
    'K':'wnnnnnnww','L':'nnwnnnnww','M':'wnwnnnnwn','N':'nnnnwnnww','O':'wnnnwnnwn',
    'P':'nnwnwnnwn','Q':'nnnnnnwww','R':'wnnnnnwwn','S':'nnwnnnwwn','T':'nnnnwnwwn',
    'U':'wwnnnnnnw','V':'nwwnnnnnw','W':'wwwnnnnnn','X':'nwnnwnnnw','Y':'wwnnwnnnn',
    'Z':'nwwnwnnnn','-':'nwnnnnwnw','.':'wwnnnnwnn',' ':'nwwnnnwnn','*':'nwnnwnwnn'
  };

  function barcodeSVG(text, height) {
    var clean = String(text == null ? '' : text).toUpperCase().replace(/[^0-9A-Z\-. ]/g, '');
    if (!clean) return '';
    var data = '*' + clean + '*';
    var N = 1, W = 2.6, gap = 1.4, x = 0, bars = '';
    for (var i = 0; i < data.length; i++) {
      var pat = C39[data.charAt(i)];
      for (var j = 0; j < 9; j++) {
        var w = pat.charAt(j) === 'w' ? W : N;
        if (j % 2 === 0) bars += '<rect x="' + x.toFixed(2) + '" y="0" width="' + w + '" height="' + height + '"/>';
        x += w;
      }
      x += gap;
    }
    x -= gap;
    return '<svg class="barcode" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + x.toFixed(2) + ' ' + height +
      '" preserveAspectRatio="none" style="height:' + (height * 0.6) + 'px;width:' + Math.min(170, Math.max(90, x * 0.55)).toFixed(0) + 'px;" fill="#000">' +
      bars + '</svg>';
  }

  /* =========================================================
     QR generator — served locally with the backend, so printing
     does not depend on a third-party CDN being available.
     ========================================================= */
  var __qrLibPromise = null;

  function loadQrLib() {
    if (window.qrcode) return Promise.resolve(window.qrcode);
    if (__qrLibPromise) return __qrLibPromise;
    __qrLibPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      var apiBase = String(window.LABCORE_API_BASE || (window.location.origin + '/api'));
      var appBase = apiBase.replace(/\/api\/?$/, '');
      s.src = appBase + '/shared/vendor/qrcode-generator/qrcode.js';
      s.async = true;
      s.onload = function () {
        if (window.qrcode) resolve(window.qrcode);
        else reject(new Error('qrcode-generator loaded but global missing'));
      };
      s.onerror = function () {
        __qrLibPromise = null;
        reject(new Error('Could not load the local QR generator. Confirm the backend is running and try again.'));
      };
      document.head.appendChild(s);
    });
    return __qrLibPromise;
  }

  function qrSvgFromLib(qrcodeFn, text, pxSize) {
    var qr = qrcodeFn(0, 'M');
    qr.addData(String(text));
    qr.make();
    var n = qr.getModuleCount();
    var QUIET = 4;
    var total = n + QUIET * 2;
    var path = '';
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (qr.isDark(r, c)) {
          path += 'M' + (c + QUIET) + ',' + (r + QUIET) + 'h1v1h-1z';
        }
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total +
      '" style="width:' + pxSize + 'px;height:' + pxSize + 'px;display:block;background:#fff;" ' +
      'shape-rendering="crispEdges">' +
      '<rect width="' + total + '" height="' + total + '" fill="#fff"/>' +
      '<path d="' + path + '" fill="#000"/>' +
      '</svg>';
  }

  function qrSVG(text, pxSize) {
    if (!text) return '';
    pxSize = pxSize || 130;
    if (!window.qrcode) return '';
    try {
      return qrSvgFromLib(window.qrcode, text, pxSize);
    } catch (e) {
      console.warn('[print] QR render failed:', e.message);
      return '';
    }
  }

  /* =========================================================
     parametersForOrder()  — v4.3
     Carries dual-mode metadata (resultMode, codedOptions,
     numericRange, primaryMode) from the panel config so that
     renderPanel() can print the correct reference text and
     suppress the unit for coded values.
     ========================================================= */
  function parametersForOrder(orderItem) {
    try {
      if (typeof window.getParametersForOrder === 'function') {
        var fromApp = window.getParametersForOrder(orderItem);
        if (Array.isArray(fromApp) && fromApp.length) {
          // Even when the app returns params, ensure each carries the
          // full dual shape. Look up each sub-test in the panel config
          // and merge the dual fields.
          try {
            var panelsForMerge = JSON.parse(localStorage.getItem('labcore_panels') || '[]');
            var panelForMerge = panelsForMerge.find(function (p) {
              return (p.name || '').toLowerCase() === String(orderItem || '').toLowerCase() ||
                     (p.code || '').toLowerCase() === String(orderItem || '').toLowerCase() ||
                     (p.id || '').toLowerCase() === String(orderItem || '').toLowerCase();
            });
            if (panelForMerge) {
              fromApp = fromApp.map(function (t) {
                var cfg = (panelForMerge.tests || []).find(function (x) {
                  return (x.name || '').toLowerCase() === String(t.name || '').toLowerCase() ||
                         (x.code || '').toLowerCase() === String(t.code || '').toLowerCase();
                });
                if (!cfg) return t;
                return Object.assign({}, t, {
                  resultMode: cfg.resultMode || t.resultMode,
                  primaryMode: cfg.primaryMode || t.primaryMode,
                  codedOptions: cfg.codedOptions || t.codedOptions,
                  numericRange: cfg.numericRange || t.numericRange,
                  unit: cfg.unit != null ? cfg.unit : t.unit
                });
              });
            }
          } catch (e) {}
          return fromApp;
        }
      }
    } catch (e) {}
    try {
      var panels = JSON.parse(localStorage.getItem('labcore_panels') || '[]');
      var n = String(orderItem || '').toLowerCase().trim();
      for (var i = 0; i < panels.length; i++) {
        var panel = panels[i];
        if ((panel.name || '').toLowerCase() === n || (panel.code || '').toLowerCase() === n || (panel.id || '').toLowerCase() === n) {
          return (panel.tests || []).map(function (t) {
            return {
              name: t.name, code: t.code || '', unit: t.unit || t.units || '',
              resultType: t.resultType || panel.resultType || 'quantitative',
              resultMode: t.resultMode || null,
              primaryMode: t.primaryMode || null,
              codedOptions: t.codedOptions || null,
              numericRange: t.numericRange || null,
              allowedValues: t.allowedValues || null,
              possibleValues: t.possibleValues || null,
              normalValues: t.normalValues || null
            };
          });
        }
        var sub = (panel.tests || []).find(function (t) {
          return (t.name || '').toLowerCase() === n || (t.code || '').toLowerCase() === n;
        });
        if (sub) {
          return [{
            name: sub.name, code: sub.code || '', unit: sub.unit || sub.units || '',
            resultType: sub.resultType || panel.resultType || 'quantitative',
            resultMode: sub.resultMode || null,
            primaryMode: sub.primaryMode || null,
            codedOptions: sub.codedOptions || null,
            numericRange: sub.numericRange || null,
            allowedValues: sub.allowedValues || null,
            possibleValues: sub.possibleValues || null,
            normalValues: sub.normalValues || null
          }];
        }
      }
    } catch (e) {}
    return [];
  }

  /* =========================================================
     Helper: format a numeric range  "0 – 4 /HPF"
     ========================================================= */
  function formatNumericRangeText(nr, unit) {
    if (!nr) return '—';
    var min = nr.min != null ? Number(nr.min) : null;
    var max = nr.max != null ? Number(nr.max) : null;
    var u = unit ? ' ' + unit : '';
    if (min != null && max != null) return min + ' – ' + max + u;
    if (min != null) return '≥ ' + min + u;
    if (max != null) return '≤ ' + max + u;
    return '—';
  }

  /* =========================================================
     Helper: format a coded list  "Normal: None / Occasional / Few"
     ========================================================= */
  function formatCodedRangeText(codedOptions) {
    var list = Array.isArray(codedOptions) ? codedOptions : [];
    var normals = list.filter(function (o) { return o && o.role === 'normal'; })
      .map(function (o) { return o.value; });
    if (!normals.length) return '—';
    return 'Normal: ' + normals.join(' / ');
  }

  /* =========================================================
     CSS
     ========================================================= */
  var chosenPaper = null;
  var chosenPaperOpts = null;

  // Receipt paper sizes: normal printing is one person (A4 by
  // default). Two-patient A4 is an explicit Billing action in the
  // receipt engine; this template downgrades any stored/settings
  // two-up choice to its one-person equivalent. The spec comes from
  // the receipt engine when it is loaded; the fallback below
  // keeps this template correct on pages without it. The last
  // chosen size persists as a harmless preference (paper id,
  // orientation, custom millimetres only — no patient data).
  function receiptPaperSpec(input) {
    if (window.lcReceiptPaperSpec) return window.lcReceiptPaperSpec(input);
    var opts = typeof input === 'string' ? { paper: input } : (input || {});
    var presets = {
      'a4-2up': [210, 297, 'a4-2up'], 'a4': [210, 297, 'sheet'],
      'a5': [148, 210, 'sheet'], 'a5-2up': [297, 210, 'a5-2up'],
      'a6': [105, 148, 'sheet'], '58mm': [58, null, 'thermal'],
      '80mm': [80, null, 'thermal'], 'custom': [null, null, 'custom']
    };
    var id = String(opts.paper || opts.size || opts.id || 'a4').toLowerCase();
    if (!presets[id]) id = 'a4';
    var spec = {
      id: id, widthMm: presets[id][0], heightMm: presets[id][1],
      layout: presets[id][2], orientation: opts.orientation === 'landscape' ? 'landscape' : 'portrait',
      customWidthMm: parseFloat(opts.customWidthMm != null ? opts.customWidthMm : opts.widthMm) || null,
      customHeightMm: parseFloat(opts.customHeightMm != null ? opts.customHeightMm : opts.heightMm) || null,
      valid: true, error: ''
    };
    if (id === 'custom') {
      var w = spec.customWidthMm, h = spec.customHeightMm;
      if (!w || !h || w < 40 || w > 420 || h < 40 || h > 420) {
        spec.valid = false;
        spec.error = 'Custom paper must be between 40mm and 420mm on each side.';
        w = 148; h = 210;
      }
      spec.widthMm = w; spec.heightMm = h;
      spec.orientation = w > h ? 'landscape' : 'portrait';
      spec.layout = w < 100 ? 'thermal' : 'sheet';
    } else if (spec.layout === 'sheet' && spec.orientation === 'landscape') {
      var t = spec.widthMm; spec.widthMm = spec.heightMm; spec.heightMm = t;
    }
    spec.thermal = spec.layout === 'thermal';
    spec.pageSizeCss = spec.heightMm == null
      ? spec.widthMm + 'mm auto' : spec.widthMm + 'mm ' + spec.heightMm + 'mm';
    return spec;
  }

  function currentReceiptSpec() {
    var input = chosenPaper;
    if (!input) {
      try {
        var saved = localStorage.getItem('printPaperPreference');
        if (saved) input = JSON.parse(saved);
      } catch (e) {}
    }
    if (!input) {
      input = {
        paper: setting('receiptPaper', 'a4'),
        customWidthMm: parseFloat(setting('receiptWidth', '148mm')) || 148,
        customHeightMm: parseFloat(setting('receiptHeight', '210mm')) || 210
      };
    }
    if (typeof input === 'string' && chosenPaperOpts) {
      input = Object.assign({ paper: input }, chosenPaperOpts);
    } else if (input && typeof input === 'object' && chosenPaperOpts) {
      input = Object.assign({}, input, chosenPaperOpts);
    }
    var spec = receiptPaperSpec(input);
    if (spec.layout === 'a4-2up') return receiptPaperSpec('a4');
    if (spec.layout === 'a5-2up') return receiptPaperSpec('a5');
    return spec;
  }

  function setChosenPaper(ctx) {
    chosenPaper = (ctx && ctx.paper) || null;
    chosenPaperOpts = ctx ? {
      orientation: ctx.orientation,
      customWidthMm: ctx.customWidthMm,
      customHeightMm: ctx.customHeightMm
    } : null;
    if (chosenPaperOpts && !chosenPaperOpts.orientation &&
        chosenPaperOpts.customWidthMm == null &&
        chosenPaperOpts.customHeightMm == null) chosenPaperOpts = null;
  }

  function baseStyles(templateId, accent) {
    var isReceipt = templateId === 'receipt' || templateId === 'invoice';
    var spec = isReceipt ? currentReceiptSpec() : null;
    var page = isReceipt
      ? '@page { size: ' + spec.pageSizeCss + '; margin: 0; }\n'
      : '@page { size: A4 portrait; margin: 14mm 14mm 16mm 14mm;\n' +
        '  @bottom-center { content: "Page " counter(page) " of " counter(pages); font-size: 9px; color: #7d8a95; } }\n';

    var base =
      ':root { --accent: ' + accent + '; --ink: #1a1a1a; --muted: #5F6B7A; --line: #dfe3e8; --soft: #f5f7fa; --danger: #B3261E; }\n' +
      '* { box-sizing: border-box; }\n' +
      '* { -webkit-print-color-adjust: exact; print-color-adjust: exact; }\n' +
      "html { color-scheme: light; width: 100%; max-width: 100%; }\n" +
      "body { font-family: 'Segoe UI', Roboto, Arial, sans-serif; color: var(--ink); background: #ffffff; font-size: 11px; line-height: 1.45; margin: 0; width: 100%; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }\n" +
      'h1, h2, h3 { margin: 0; overflow-wrap: anywhere; }\n' +
      'p, li, div, span, td, th { overflow-wrap: anywhere; word-break: break-word; }\n' +
      'img, svg { max-width: 100%; }\n' +
      'pre, code { white-space: pre-wrap; overflow-wrap: anywhere; }\n' +
      'table { width: 100%; max-width: 100%; border-collapse: collapse; }\n' +
      'thead { display: table-header-group; } tfoot { display: table-footer-group; }\n' +
      'tr { break-inside: avoid; page-break-inside: avoid; }\n' +
      'td, th { vertical-align: top; min-width: 0; }\n' +
      '.rep-exam { display: flex; flex-wrap: wrap; gap: 6px 26px; border: 1px solid var(--line); background: var(--soft); padding: 9px 12px; margin: 10px 0 14px; border-radius: 4px; }\n' +
      '.rep-exam .t { flex: 1 1 100%; font-size: 13px; font-weight: 700; }\n' +
      '.rep-exam label { display: block; font-size: 8px; text-transform: uppercase; letter-spacing: .6px; color: var(--muted); font-weight: 700; }\n' +
      '.rep-sec { margin: 0 0 13px; break-inside: auto; page-break-inside: auto; }\n' +
      '.rep-sec h3 { break-after: avoid; page-break-after: avoid; }\n' +
      '.rep-sec h3 { font-size: 10px; text-transform: uppercase; letter-spacing: 1px; color: var(--accent); border-bottom: 1px solid var(--line); padding-bottom: 3px; margin-bottom: 5px; }\n' +
      '.rep-sec .body { font-size: 12px; line-height: 1.65; }\n' +
      '.rep-sec.impression { border: 1px solid var(--accent); background: var(--soft); padding: 8px 12px; border-radius: 4px; }\n' +
      '.rep-docx { font-size: 12px; line-height: 1.5; }\n' +
      '.rep-docx p { margin: 0 0 7px; } .rep-docx h1, .rep-docx h2, .rep-docx h3 { margin: 12px 0 5px; font-size: 13px; }\n' +
      '.rep-docx { max-width: 100%; overflow-wrap: anywhere; } .rep-docx table { border-collapse: collapse; width: 100%; max-width: 100%; table-layout: fixed; margin: 6px 0; } .rep-docx td, .rep-docx th { border: 1px solid var(--line); padding: 4px 6px; vertical-align: top; }\n' +
      '.rep-docx img { max-width: 100%; height: auto; } .rep-docx ul, .rep-docx ol { margin: 0 0 7px 20px; }\n' +
      '.draft-mark { position: fixed; top: 38%; left: 0; right: 0; text-align: center; font-size: 72px; max-width: 100%; overflow: hidden; font-weight: 800; letter-spacing: 10px; color: rgba(179,38,30,.10); transform: rotate(-30deg); pointer-events: none; }\n';

    if (isReceipt) {
      var padMm = spec.thermal ? 3 : spec.widthMm <= 120 ? 5 : spec.widthMm <= 160 ? 7 : 10;
      return page + base +
        'body { font-size: ' + (spec.widthMm <= 120 ? 10.5 : 11.5) + 'px; width: ' +
          spec.widthMm + 'mm; margin: 0 auto; font-family: ' +
          (spec.thermal ? '"Courier New", ui-monospace, monospace' : '"Segoe UI", Arial, sans-serif') + '; }\n' +
        '.r-center { text-align: center; }\n' +
        '.r-fac { font-size: ' + (spec.widthMm >= 160 ? 17 : 14) + 'px; font-weight: 800; text-transform: uppercase; color: #1a3a5c; }\n' +
        '.r-logo { max-height: 16mm; max-width: 60%; object-fit: contain; }\n' +
        '.r-sheet { width: 100%; box-sizing: border-box; padding: ' + padMm + 'mm; position: relative;' +
          (spec.heightMm != null && spec.layout === 'sheet'
            ? ' min-height: ' + Math.max(0, spec.heightMm - 1) + 'mm;' : '') + ' }\n' +
        '.r-thermal { width: 100%; box-sizing: border-box; padding: 2mm 3mm 4mm; }\n' +
        '.r-thermal-cut { text-align: center; font-size: 9px; color: #444; margin-top: 6px; overflow: hidden; white-space: nowrap; }\n' +
        '.a5-sheet { display: flex; flex-direction: column; gap: 4mm; }\n' +
        '.a5 { width: 100%; min-height: 140mm; max-height: 145mm; overflow: hidden; border: 1px dashed #ccc; padding: 4mm; box-sizing: border-box; }\n' +
        '@media print { .a5 { border: none; } }\n' +
        (spec.layout === 'a4-2up' ?
          'body { width: 210mm; height: 297mm; overflow: hidden; }\n' +
          '.a4-sheet { height: 297mm; padding: 5mm 0; box-sizing: border-box; overflow: hidden; }\n' +
          '.a4-half { height: 141mm; max-height: 141mm; overflow: hidden; padding: 4mm 9mm 3mm; box-sizing: border-box; position: relative; font-size: 11.5px; }\n' +
          '.r-copy { position: absolute; top: 3mm; right: 9mm; font-size: 9px; font-weight: 800; letter-spacing: 1.2px; color: #245b86; border: 1px solid #245b86; border-radius: 3px; padding: 2px 7px; }\n' +
          '.r-cut { height: 5mm; margin: 0 8mm; border-top: 1.5px dashed #666; text-align: center; font-size: 9px; color: #555; }\n' +
          '.a4-half .r-items td { padding: 3px 0; font-size: 11.5px; }\n'
          : '') +
        (spec.layout === 'a5-2up' ?
          'body { width: 297mm; height: 210mm; overflow: hidden; }\n' +
          '.a5-2up-sheet { width: 297mm; height: 210mm; display: flex; align-items: stretch; overflow: hidden; box-sizing: border-box; }\n' +
          '.a5-2up-sheet .r-sheet { width: 148.5mm; height: 210mm; max-height: 210mm; overflow: hidden; flex: none; padding: 6mm 7mm; }\n' +
          '.r-cut-v { width: 0; border-left: 1.5px dashed #666; position: relative; flex: none; }\n' +
          '.r-cut-v span { position: absolute; top: 50%; left: -7px; background: #fff; padding: 4px 0; font-size: 9px; color: #555; }\n' +
          '.r-copy { position: absolute; top: 3mm; right: 7mm; font-size: 9px; font-weight: 800; letter-spacing: 1.2px; color: #245b86; border: 1px solid #245b86; border-radius: 3px; padding: 2px 7px; }\n'
          : '') +
        '.r-sub { font-size: 10px; color: #444; }\n' +
        '.r-rule { border-top: 1px dashed #000; margin: 6px 0; }\n' +
        '.r-title { font-weight: 800; letter-spacing: 2px; text-align: center; margin: 4px 0; color: #1a3a5c; }\n' +
        '.r-reprint { text-align: center; font-weight: 800; color: #b74b43; letter-spacing: 1px; font-size: 10px; }\n' +
        '.r-row { display: flex; justify-content: space-between; gap: 8px; padding: 1px 0; }\n' +
        '.r-row span:last-child { text-align: right; font-variant-numeric: tabular-nums; word-break: break-word; }\n' +
        '.r-items td { padding: 2px 0; font-size: 11px; }\n' +
        '.r-items td.num { text-align: right; white-space: nowrap; }\n' +
        '.r-total { font-size: 13px; font-weight: 800; }\n' +
        '.r-balance { font-size: 13px; font-weight: 800; }\n' +
        '.r-paid { text-align: center; font-weight: 800; font-size: 14px; border: 2px solid #000; padding: 3px; margin: 6px 0; letter-spacing: 3px; }\n' +
        '.r-foot { text-align: center; font-size: 10px; margin-top: 8px; }\n' +
        '.no-print { display: none !important; }\n' +
        '@media print { body { background: #fff; margin: 0; } .no-print { display: none !important; } }\n';
    }

    return page + base +
      '.letterhead { display: flex; align-items: center; gap: 14px; padding-bottom: 10px; border-bottom: 3px solid var(--accent); }\n' +
      '.letterhead .logo { height: 54px; width: auto; max-width: 120px; object-fit: contain; }\n' +
      '.letterhead .lh-main { flex: 1; }\n' +
      '.letterhead h1 { font-size: 20px; color: var(--accent); letter-spacing: 0.2px; }\n' +
      '.letterhead .lh-contact { font-size: 10px; color: var(--muted); margin-top: 2px; }\n' +
      '.letterhead .lh-meta { text-align: right; font-size: 10px; color: var(--muted); line-height: 1.5; }\n' +
      '.letterhead .lh-meta strong { color: var(--ink); }\n' +
      '.doc-title { margin: 12px 0 10px; display: flex; align-items: center; justify-content: space-between; }\n' +
      '.doc-title h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 1.5px; color: var(--accent); }\n' +
      '.doc-title .tag { font-size: 9px; font-weight: 700; padding: 2px 8px; border-radius: 10px; background: var(--soft); color: var(--muted); border: 1px solid var(--line); }\n' +
      '.pt-card { display: grid; grid-template-columns: 1.15fr 1fr; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; margin-bottom: 14px; }\n' +
      '.pt-card.single { grid-template-columns: 1fr; }\n' +
      '.pt-left { padding: 10px 14px; background: var(--soft); }\n' +
      '.pt-right { padding: 10px 14px; border-left: 1px solid var(--line); display: flex; flex-direction: column; justify-content: space-between; gap: 6px; }\n' +
      '.pt-name { font-size: 17px; font-weight: 700; color: var(--ink); margin-bottom: 6px; }\n' +
      '.pt-fields { display: grid; grid-template-columns: repeat(3, auto); justify-content: start; gap: 4px 22px; }\n' +
      '.pt-fields.two { grid-template-columns: repeat(2, 1fr); }\n' +
      '.pt-fields .f label { display: block; font-size: 8px; text-transform: uppercase; letter-spacing: 0.7px; color: var(--muted); }\n' +
      '.pt-fields .f span { font-size: 11px; font-weight: 600; }\n' +
      '.bc { display: flex; align-items: center; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }\n' +
      '.bc svg { flex-shrink: 0; }\n' +
      '.bc .bc-txt { width: 100%; text-align: right; font-size: 9px; color: var(--muted); letter-spacing: 0.4px; }\n' +
      '.barcode { display: block; }\n' +
      '.qr-missing { border: 1px dashed var(--line); padding: 8px; font-size: 9px; color: var(--muted); }\n' +
      '.crit-banner { border: 2px solid var(--danger); background: #FEF3F2; border-radius: 6px; padding: 8px 12px; margin-bottom: 14px; }\n' +
      '.crit-banner .ttl { color: var(--danger); font-weight: 800; letter-spacing: 1px; font-size: 11px; margin-bottom: 4px; }\n' +
      '.crit-banner ul { margin: 0; padding-left: 16px; }\n' +
      '.crit-banner li { font-size: 11px; }\n' +
      '.panel-block { margin-bottom: 16px; }\n' +
      '.panel-head { display: flex; align-items: baseline; justify-content: space-between; background: #efeef7; background: color-mix(in srgb, var(--accent) 9%, white); color: var(--accent); padding: 6px 10px; border-left: 4px solid var(--accent); border-radius: 4px 4px 0 0; }\n' +
      '.panel-head .pn { font-size: 12.5px; font-weight: 700; letter-spacing: 0.3px; }\n' +
      '.panel-head .pm { font-size: 9.5px; color: var(--muted); }\n' +
      '.result-table { border: 1px solid var(--line); border-top: none; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: inset 3px 0 0 var(--danger); }\n' +
      '.result-table th { font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; text-align: left; padding: 5px 8px; background: var(--soft); color: var(--muted); border-bottom: 1px solid var(--line); }\n' +
      '.result-table td { padding: 5px 8px; border-bottom: 1px solid #eef0f3; }\n' +
      '.result-table tbody tr:nth-child(even) td { background: #fbfcfd; }\n' +
      '.result-table tr.abn td { background: #FFF6F5 !important; }\n' +
      '.result-table td.val { font-weight: 700; font-size: 12px; }\n' +
      '.result-table td.val.abn { color: var(--danger); }\n' +
      '.result-table td.muted { color: var(--muted); }\n' +
      '.result-table th.c, .result-table td.c { text-align: center; }\n' +
      '.panel-note { margin-top: 6px; padding: 6px 10px; border-left: 3px solid var(--accent); background: var(--soft); font-size: 11px; }\n' +
      '.panel-valid { margin-top: 4px; font-size: 9.5px; color: var(--muted); text-align: right; }\n' +
      '.enc-divider { margin: 14px 0 8px; padding: 4px 10px; background: var(--soft); border-left: 4px solid var(--accent); font-size: 11px; font-weight: 600; color: var(--accent); }\n' +
      '.enc-divider span { font-weight: 400; color: var(--muted); }\n' +
      '.flag { display: inline-block; min-width: 22px; padding: 1px 6px; border-radius: 3px; font-size: 10px; font-weight: 700; text-align: center; }\n' +
      '.flag-N { background: #E5F1EA; color: #23714c; }\n' +
      '.flag-A { background: #FBE9E7; color: #B3261E; }\n' +
      '.flag-L, .flag-H { background: #FBF0DA; color: #9a5b00; }\n' +
      '.flag-LL, .flag-HH { background: #FBE9E7; color: #B3261E; }\n' +
      '.flag-delta { background: #FBF0DA; color: #e65100; }\n' +
      '.flag-critical { display: inline-block; padding: 2px 7px; border-radius: 3px; font-size: 9px; font-weight: 800; background: var(--danger); color: #fff; letter-spacing: 0.5px; }\n' +
      '.legend { font-size: 9px; color: var(--muted); margin: 4px 0 14px; }\n' +
      '.legend .flag { margin: 0 2px 0 8px; }\n' +
      '.notice { border: 2px solid var(--danger); border-radius: 6px; overflow: hidden; margin-bottom: 14px; }\n' +
      '.notice.info { border-color: var(--accent); }\n' +
      '.notice .n-head { background: var(--danger); color: #fff; padding: 8px 14px; font-size: 14px; font-weight: 800; letter-spacing: 1px; }\n' +
      '.notice.info .n-head { background: var(--accent); }\n' +
      '.notice .n-body { padding: 10px 14px; }\n' +
      '.kv td { padding: 5px 8px; font-size: 12px; border-bottom: 1px solid #eef0f3; }\n' +
      '.kv td.k { width: 130px; color: var(--muted); text-transform: uppercase; font-size: 9.5px; letter-spacing: 0.5px; }\n' +
      '.kv .big { font-size: 18px; font-weight: 800; color: var(--danger); }\n' +
      '.notice .n-action { margin-top: 10px; padding: 8px 10px; background: #FEF3F2; border-radius: 4px; font-size: 11px; }\n' +
      '.ack { margin-top: 18px; display: flex; gap: 24px; }\n' +
      '.ack .line { flex: 1; border-top: 1px solid #888; padding-top: 3px; font-size: 9.5px; color: var(--muted); }\n' +
      '.signoff { margin-top: 22px; display: flex; justify-content: space-between; gap: 30px; page-break-inside: avoid; }\n' +
      '.signoff .sig { flex: 1; }\n' +
      '.signoff .sig .space { height: 34px; border-bottom: 1px solid #888; }\n' +
      '.signoff .sig .who { font-size: 11px; font-weight: 600; margin-top: 3px; }\n' +
      '.signoff .sig .role { font-size: 9.5px; color: var(--muted); }\n' +
      '.print-footer { margin-top: 18px; padding-top: 6px; border-top: 1px solid var(--line); font-size: 9.5px; color: #7d8a95; display: flex; justify-content: space-between; gap: 12px; }\n' +
      '.end-mark { text-align: center; font-size: 9.5px; letter-spacing: 3px; color: var(--muted); margin: 14px 0 0; text-transform: uppercase; }\n' +
      /* v8.9.29 A4 flow: long panels/sections must break across pages,
         never be pushed/clipped outside the sheet. */
      '.letterhead { flex-wrap: wrap; } .letterhead .lh-main { flex: 1 1 260px; min-width: 0; } .letterhead .lh-meta { flex: 0 1 190px; min-width: 0; }\n' +
      '.doc-title { flex-wrap: wrap; gap: 6px 12px; } .doc-title h2 { min-width: 0; }\n' +
      '.pt-card { grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); } .pt-left, .pt-right { min-width: 0; }\n' +
      '.pt-fields { grid-template-columns: repeat(3, minmax(0, 1fr)); } .pt-fields.two { grid-template-columns: repeat(2, minmax(0, 1fr)); } .pt-fields .f { min-width: 0; }\n' +
      '.crit-banner, .notice, .panel-block { break-inside: auto; page-break-inside: auto; }\n' +
      '.panel-head { flex-wrap: wrap; gap: 2px 12px; break-after: avoid; page-break-after: avoid; } .panel-head .pn, .panel-head .pm { min-width: 0; }\n' +
      '.result-table, .kv { table-layout: fixed; }\n' +
      '.signoff { flex-wrap: wrap; } .signoff .sig { flex: 1 1 200px; min-width: 0; }\n' +
      '.ack { flex-wrap: wrap; } .ack .line { flex: 1 1 160px; min-width: 0; }\n' +
      '.print-footer { flex-wrap: wrap; } .print-footer span { flex: 1 1 220px; min-width: 0; }\n' +
      '.rep-exam > div { min-width: 0; max-width: 100%; }\n' +
      '@media print { html, body { width: 100%; max-width: 100%; background: #fff; } .no-print { display: none !important; } }\n';
  }

  /* =========================================================
     Themes
     ========================================================= */
  var THEMES = {
    classic: { label: 'Classic', accent: '#3A3577', css: '' },

    clinical: { label: 'Clinical (black & white)', accent: '#111111', css:
      '.letterhead { border-bottom: 1px solid #111; }\n' +
      '.letterhead h1 { color: #111; font-size: 18px; text-transform: uppercase; letter-spacing: 2px; }\n' +
      '.doc-title h2 { color: #111; letter-spacing: 3px; font-size: 13px; }\n' +
      '.doc-title .tag { display: none; }\n' +
      '.pt-card { border: 1px solid #111; border-radius: 0; }\n' +
      '.pt-left { background: #fff; }\n' +
      '.pt-right { border-left: 1px solid #111; }\n' +
      '.panel-head { background: #fff; color: #111; border-left: 0; border-top: 1px solid #111; border-bottom: 2px solid #111; border-radius: 0; padding-left: 2px; }\n' +
      '.panel-head .pm { color: #444; }\n' +
      '.result-table { border: none; }\n' +
      '.result-table th { background: #fff; color: #111; border-bottom: 1px solid #111; }\n' +
      '.result-table td { border-bottom: 1px solid #ddd; }\n' +
      '.result-table tbody tr:nth-child(even) td, .result-table tr.abn td { background: #fff !important; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: none; font-weight: 700; }\n' +
      '.result-table td.val.abn { color: #111; text-decoration: underline; }\n' +
      '.flag, .flag-critical { background: #fff !important; color: #111 !important; border: 1px solid #111; }\n' +
      '.panel-note { background: #fff; border-left: 2px solid #111; }\n' +
      '.crit-banner { background: #fff; border-color: #111; } .crit-banner .ttl { color: #111; }\n'
    },

    modern: { label: 'Modern (teal band)', accent: '#0F766E', css:
      '.letterhead { background: var(--accent); color: #fff; padding: 14px 18px; border-radius: 10px; border-bottom: none; }\n' +
      '.letterhead h1 { color: #fff; }\n' +
      '.letterhead .lh-contact, .letterhead .lh-meta { color: #d4efeb; }\n' +
      '.letterhead .lh-meta strong { color: #fff; }\n' +
      '.letterhead .logo { background: #fff; border-radius: 6px; padding: 3px; }\n' +
      '.doc-title { margin-top: 14px; }\n' +
      '.pt-card { border-radius: 12px; border-color: #cfe6e3; }\n' +
      '.pt-left { background: #f0f9f8; }\n' +
      '.panel-head { background: var(--accent); color: #fff; border-left: 0; border-radius: 8px 8px 0 0; }\n' +
      '.panel-head .pm { color: #d4efeb; }\n' +
      '.result-table { border-radius: 0 0 8px 8px; }\n' +
      '.result-table th { background: #f0f9f8; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: none; }\n' +
      '.flag { border-radius: 10px; padding: 1px 9px; }\n' +
      '.panel-note { border-left-color: var(--accent); background: #f0f9f8; }\n'
    },

    compact: { label: 'Compact (fits more per page)', accent: '#1F4E79', css:
      'body { font-size: 10px; line-height: 1.3; }\n' +
      '.letterhead { padding-bottom: 6px; border-bottom-width: 2px; }\n' +
      '.letterhead h1 { font-size: 16px; }\n' +
      '.letterhead .logo { height: 38px; }\n' +
      '.doc-title { margin: 8px 0 6px; } .doc-title h2 { font-size: 12px; }\n' +
      '.pt-card { margin-bottom: 8px; border-radius: 4px; }\n' +
      '.pt-left, .pt-right { padding: 6px 10px; }\n' +
      '.pt-name { font-size: 14px; margin-bottom: 3px; }\n' +
      '.panel-block { margin-bottom: 8px; }\n' +
      '.panel-head { padding: 3px 8px; }\n' +
      '.panel-head .pn { font-size: 11px; }\n' +
      '.result-table th { padding: 3px 6px; }\n' +
      '.result-table td { padding: 2px 6px; }\n' +
      '.result-table td.val { font-size: 11px; }\n' +
      '.crit-banner { padding: 5px 10px; margin-bottom: 8px; }\n' +
      '.signoff { margin-top: 12px; } .signoff .sig .space { height: 22px; }\n' +
      '.print-footer { margin-top: 10px; } .legend { margin: 2px 0 6px; }\n'
    },

    elegant: { label: 'Elegant (navy & gold, serif)', accent: '#1B2A4A', css:
      "h1, h2, .pt-name, .panel-head .pn { font-family: Georgia, 'Times New Roman', serif; }\n" +
      '.letterhead { flex-direction: column; text-align: center; gap: 4px; border-bottom: 4px double #B08D3C; padding-bottom: 12px; }\n' +
      '.letterhead .lh-main { flex: none; }\n' +
      '.letterhead h1 { font-size: 24px; letter-spacing: 1.5px; }\n' +
      '.letterhead .lh-meta { text-align: center; }\n' +
      '.doc-title { justify-content: center; margin: 14px 0 12px; }\n' +
      '.doc-title h2 { letter-spacing: 4px; font-size: 13px; font-weight: 400; }\n' +
      '.doc-title .tag { display: none; }\n' +
      '.pt-card { border: 1px solid #B08D3C; border-radius: 0; background: #fffdf8; }\n' +
      '.pt-left { background: #fffdf8; }\n' +
      '.pt-right { border-left: 1px solid #B08D3C; }\n' +
      '.panel-head { background: none; border-left: 0; border-bottom: 1px solid #B08D3C; border-radius: 0; padding-left: 2px; text-transform: uppercase; letter-spacing: 1.5px; }\n' +
      '.result-table { border: none; }\n' +
      '.result-table th { background: none; border-bottom: 1px solid #B08D3C; color: #7a6330; }\n' +
      '.result-table tbody tr:nth-child(even) td { background: none; }\n' +
      '.result-table tr.abn td { background: #fff7f5 !important; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: none; }\n' +
      '.panel-note { background: #fffdf8; border-left-color: #B08D3C; }\n' +
      '.end-mark { color: #B08D3C; }\n'
    },

    bold: { label: 'Bold (dark header, solid flags)', accent: '#1E3A8A', css:
      '.letterhead { background: #0f172a; color: #fff; padding: 14px 18px; border-bottom: 5px solid var(--accent); }\n' +
      '.letterhead h1 { color: #fff; font-size: 22px; }\n' +
      '.letterhead .lh-contact, .letterhead .lh-meta { color: #cbd5e1; }\n' +
      '.letterhead .lh-meta strong { color: #fff; }\n' +
      '.letterhead .logo { background: #fff; border-radius: 4px; padding: 3px; }\n' +
      '.doc-title h2 { font-size: 16px; letter-spacing: 2px; }\n' +
      '.pt-card { border: 2px solid #0f172a; border-radius: 6px; }\n' +
      '.pt-left { background: #eef2ff; }\n' +
      '.pt-right { border-left: 2px solid #0f172a; }\n' +
      '.panel-head { background: var(--accent); color: #fff; border-left: 0; border-radius: 4px 4px 0 0; }\n' +
      '.panel-head .pm { color: #dbe4ff; }\n' +
      '.result-table th { background: #e2e8f0; color: #0f172a; }\n' +
      '.result-table tr.abn td { background: #fef2f2 !important; }\n' +
      '.flag-N { background: #23714c; color: #fff; }\n' +
      '.flag-L, .flag-H { background: #c27a00; color: #fff; }\n' +
      '.flag-A, .flag-LL, .flag-HH { background: #B3261E; color: #fff; }\n' +
      '.flag-delta { background: #e65100; color: #fff; }\n' +
      '.legend .flag { color: #fff; }\n'
    },

    ledger: { label: 'Ledger (full grid lines)', accent: '#2F3E46', css:
      '.letterhead { border: 1.5px solid var(--accent); padding: 10px 14px; border-radius: 0; }\n' +
      '.letterhead h1 { color: var(--accent); }\n' +
      '.doc-title { margin: 10px 0 8px; }\n' +
      '.pt-card { border: 1.5px solid var(--accent); border-radius: 0; }\n' +
      '.pt-left { background: #f1f3f4; }\n' +
      '.pt-right { border-left: 1.5px solid var(--accent); }\n' +
      '.panel-head { background: var(--accent); color: #fff; border-left: 0; border-radius: 0; }\n' +
      '.panel-head .pm { color: #d5dde0; }\n' +
      '.result-table { border: 1.5px solid var(--accent); border-top: none; }\n' +
      '.result-table th { background: #e5e9eb; color: #111; border: 1px solid #9aa5aa; }\n' +
      '.result-table td { border: 1px solid #b8c1c5; }\n' +
      '.result-table tbody tr:nth-child(even) td { background: #fff; }\n' +
      '.result-table tr.abn td { background: #fff1ef !important; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: none; }\n' +
      '.panel-note { border: 1px solid #b8c1c5; border-left: 4px solid var(--accent); background: #fff; }\n'
    },

    minimal: { label: 'Minimal (light, airy)', accent: '#334155', css:
      '.letterhead { border-bottom: 1px solid #cbd5e1; padding-bottom: 8px; }\n' +
      '.letterhead h1 { font-weight: 300; font-size: 22px; letter-spacing: 1px; color: #0f172a; }\n' +
      '.doc-title h2 { font-weight: 400; letter-spacing: 3px; color: #64748b; font-size: 12px; }\n' +
      '.doc-title .tag { display: none; }\n' +
      '.pt-card { border: none; border-bottom: 1px solid #e2e8f0; border-radius: 0; margin-bottom: 18px; }\n' +
      '.pt-left { background: #fff; padding-left: 0; }\n' +
      '.pt-right { border-left: none; }\n' +
      '.pt-name { font-weight: 500; }\n' +
      '.panel-head { background: none; border-left: 0; border-radius: 0; padding: 4px 0; color: #0f172a; border-bottom: 1px solid #0f172a; }\n' +
      '.panel-head .pn { font-weight: 600; }\n' +
      '.result-table { border: none; }\n' +
      '.result-table th { background: none; border-bottom: 1px solid #e2e8f0; padding-left: 0; }\n' +
      '.result-table td { border-bottom: 1px solid #f1f5f9; padding-left: 0; padding-top: 7px; padding-bottom: 7px; }\n' +
      '.result-table tbody tr:nth-child(even) td, .result-table tr.abn td { background: #fff !important; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: none; }\n' +
      '.flag { background: none !important; border: 1px solid currentColor; }\n' +
      '.panel-note { background: none; border-left: 2px solid #cbd5e1; }\n' +
      '.crit-banner { background: #fff; }\n'
    },

    forest: { label: 'Forest (green, health)', accent: '#166534', css:
      '.letterhead { border-bottom: 3px solid var(--accent); }\n' +
      '.letterhead h1 { color: var(--accent); }\n' +
      '.doc-title h2 { color: var(--accent); }\n' +
      '.pt-card { border-color: #bbdcc6; border-radius: 10px; }\n' +
      '.pt-left { background: #f0faf3; }\n' +
      '.pt-right { border-left-color: #bbdcc6; }\n' +
      '.panel-head { background: #dcf2e3; color: #14532d; border-left: 5px solid var(--accent); }\n' +
      '.result-table { border-color: #bbdcc6; }\n' +
      '.result-table th { background: #f0faf3; color: #166534; border-bottom-color: #bbdcc6; }\n' +
      '.result-table td { border-bottom-color: #e4f3e9; }\n' +
      '.result-table tbody tr:nth-child(even) td { background: #fafdfb; }\n' +
      '.panel-note { background: #f0faf3; border-left-color: var(--accent); }\n' +
      '.end-mark { color: var(--accent); }\n'
    },

    royal: { label: 'Royal (burgundy, formal)', accent: '#7F1D3A', css:
      "h1, .pt-name { font-family: Georgia, 'Times New Roman', serif; }\n" +
      '.letterhead { border-bottom: 3px solid var(--accent); }\n' +
      '.letterhead h1 { font-size: 22px; }\n' +
      '.doc-title h2 { letter-spacing: 3px; }\n' +
      '.pt-card { border: 1.5px solid var(--accent); border-radius: 3px; }\n' +
      '.pt-left { background: #fbf4f6; }\n' +
      '.pt-right { border-left: 1.5px solid var(--accent); }\n' +
      '.panel-head { background: var(--accent); color: #fff; border-left: 0; border-radius: 3px 3px 0 0; }\n' +
      '.panel-head .pm { color: #f3d6de; }\n' +
      '.result-table th { background: #f6e8ec; color: #7F1D3A; }\n' +
      '.result-table tbody tr:nth-child(even) td { background: #fdf9fa; }\n' +
      '.result-table tr.abn td { background: #fff3e0 !important; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: inset 3px 0 0 #b45309; }\n' +
      '.panel-note { background: #fbf4f6; border-left-color: var(--accent); }\n'
    },

    sunset: { label: 'Sunset (warm orange)', accent: '#C2410C', css:
      '.letterhead { border-bottom: 4px solid var(--accent); }\n' +
      '.letterhead h1 { color: var(--accent); }\n' +
      '.doc-title h2 { color: #7c2d12; }\n' +
      '.pt-card { border: none; background: #fff7ed; border-radius: 10px; }\n' +
      '.pt-left { background: transparent; }\n' +
      '.pt-right { border-left: 1px dashed #fdba74; }\n' +
      '.panel-head { background: #ffedd5; color: #9a3412; border-left: 5px solid var(--accent); }\n' +
      '.result-table { border-color: #fed7aa; }\n' +
      '.result-table th { background: #fff7ed; color: #9a3412; border-bottom-color: #fed7aa; }\n' +
      '.result-table td { border-bottom-color: #ffedd5; }\n' +
      '.result-table tbody tr:nth-child(even) td { background: #fffbf5; }\n' +
      '.result-table tr.abn td { background: #fef2f2 !important; }\n' +
      '.panel-note { background: #fff7ed; border-left-color: var(--accent); }\n'
    },

    zebra: { label: 'Zebra (striped rows)', accent: '#1D4ED8', css:
      '.letterhead { border-bottom: 3px solid var(--accent); }\n' +
      '.panel-head { background: var(--accent); color: #fff; border-left: 0; border-radius: 0; }\n' +
      '.panel-head .pm { color: #dbe7ff; }\n' +
      '.result-table { border: none; }\n' +
      '.result-table th { background: #1e293b; color: #fff; border: none; }\n' +
      '.result-table td { border-bottom: none; padding-top: 6px; padding-bottom: 6px; }\n' +
      '.result-table tbody tr:nth-child(odd) td { background: #eef2ff; }\n' +
      '.result-table tbody tr:nth-child(even) td { background: #fff; }\n' +
      '.result-table tr.abn td { background: #fee2e2 !important; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: none; }\n' +
      '.pt-card { border-radius: 0; }\n'
    },

    large: { label: 'Large print (easy to read)', accent: '#1F2937', css:
      'body { font-size: 13px; line-height: 1.5; }\n' +
      '.letterhead h1 { font-size: 24px; }\n' +
      '.pt-name { font-size: 20px; }\n' +
      '.pt-fields .f span { font-size: 13px; }\n' +
      '.pt-fields .f label { font-size: 9px; }\n' +
      '.panel-head { background: #e5e7eb; color: #111827; border-left: 6px solid var(--accent); }\n' +
      '.panel-head .pn { font-size: 15px; }\n' +
      '.result-table th { font-size: 10.5px; padding: 7px 10px; background: #f3f4f6; }\n' +
      '.result-table td { padding: 9px 10px; font-size: 13px; }\n' +
      '.result-table td.val { font-size: 16px; }\n' +
      '.flag { font-size: 12px; padding: 2px 9px; }\n' +
      '.crit-banner li { font-size: 13px; }\n' +
      '.panel-note { font-size: 13px; }\n' +
      '.legend { font-size: 10.5px; }\n'
    },

    mono: { label: 'Mono (technical / analyser style)', accent: '#111827', css:
      "body, h1, h2, .pt-name, .panel-head .pn, .result-table td, .result-table th { font-family: 'Courier New', ui-monospace, Menlo, monospace; }\n" +
      '.letterhead { border-bottom: 2px solid #111827; }\n' +
      '.letterhead h1 { font-size: 17px; text-transform: uppercase; letter-spacing: 1px; }\n' +
      '.doc-title h2 { letter-spacing: 2px; }\n' +
      '.pt-card { border: 1px solid #111827; border-radius: 0; }\n' +
      '.pt-left { background: #fff; }\n' +
      '.pt-right { border-left: 1px dashed #111827; }\n' +
      '.panel-head { background: #111827; color: #fff; border-left: 0; border-radius: 0; }\n' +
      '.panel-head .pm { color: #d1d5db; }\n' +
      '.result-table { border: 1px solid #111827; border-top: none; }\n' +
      '.result-table th { background: #fff; color: #111827; border-bottom: 1px dashed #111827; }\n' +
      '.result-table td { border-bottom: 1px dotted #9ca3af; }\n' +
      '.result-table tbody tr:nth-child(even) td, .result-table tr.abn td { background: #fff !important; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: none; }\n' +
      '.result-table td.val.abn { background: #111827 !important; color: #fff; }\n' +
      '.flag { border-radius: 0; background: #fff !important; color: #111827 !important; border: 1px solid #111827; }\n' +
      '.panel-note { background: #fff; border: 1px dashed #111827; }\n'
    },

    ribbon: { label: 'Ribbon (side accent bars)', accent: '#6D28D9', css:
      '.letterhead { border-bottom: none; border-left: 10px solid var(--accent); padding: 6px 0 6px 14px; background: linear-gradient(90deg, #f5f3ff, #fff 70%); }\n' +
      '.letterhead h1 { color: #2e1065; }\n' +
      '.doc-title h2 { color: var(--accent); }\n' +
      '.pt-card { border: none; border-left: 10px solid var(--accent); border-radius: 0; background: #f5f3ff; }\n' +
      '.pt-left { background: transparent; }\n' +
      '.pt-right { border-left: 1px solid #ddd6fe; }\n' +
      '.panel-block { border-left: 10px solid var(--accent); }\n' +
      '.panel-head { background: #f5f3ff; color: #2e1065; border-left: 0; border-radius: 0; }\n' +
      '.result-table { border: none; border-bottom: 1px solid #ddd6fe; }\n' +
      '.result-table th { background: #fff; color: var(--accent); border-bottom: 2px solid #ddd6fe; }\n' +
      '.result-table tbody tr:nth-child(even) td { background: #fff; }\n' +
      '.result-table tr.abn td:first-child { box-shadow: none; }\n' +
      '.panel-note { margin-left: 0; background: #f5f3ff; }\n'
    },

    sky: { label: 'Sky (light blue)', accent: '#2B7BB9', css:
      '.letterhead { border-bottom: 3px solid #9CCBEF; }\n' +
      '.letterhead h1 { color: #1E5F94; }\n' +
      '.doc-title h2 { color: #2B7BB9; }\n' +
      '.doc-title .tag { background: #EAF4FC; border-color: #BFDDF4; color: #2B7BB9; }\n' +
      '.pt-card { border-color: #BFDDF4; border-radius: 12px; }\n' +
      '.pt-left { background: #EFF7FD; }\n' +
      '.pt-right { border-left-color: #BFDDF4; background: #fff; }\n' +
      '.pt-name { color: #14476F; }\n' +
      '.panel-head { background: #DCEEFA; color: #1E5F94; border-left: 5px solid #5AA9E0; border-radius: 6px 6px 0 0; }\n' +
      '.panel-head .pm { color: #5E7F99; }\n' +
      '.result-table { border-color: #CFE5F6; }\n' +
      '.result-table th { background: #F4F9FE; color: #3F7FAF; border-bottom-color: #CFE5F6; }\n' +
      '.result-table td { border-bottom-color: #E6F1FA; }\n' +
      '.result-table tbody tr:nth-child(even) td { background: #FAFCFE; }\n' +
      '.result-table tr.abn td { background: #FFF4F2 !important; }\n' +
      '.panel-note { background: #EFF7FD; border-left-color: #5AA9E0; }\n' +
      '.signoff .sig .space { border-bottom-color: #9CCBEF; }\n' +
      '.print-footer { border-top-color: #CFE5F6; }\n' +
      '.end-mark { color: #5AA9E0; }\n'
    }
  };

  function currentTheme(ctx) {
    var t = (ctx && ctx.theme) || setting('printTheme', 'classic');
    return THEMES[t] ? t : 'classic';
  }

  function buildStyles(templateId, themeId) {
    var theme = THEMES[themeId] || THEMES.classic;
    var accent = /^#[0-9a-fA-F]{3,8}$/.test(String(setting('printAccent', theme.accent))) ? setting('printAccent', theme.accent) : theme.accent;
    var css = baseStyles(templateId, accent);
    if (templateId !== 'receipt') css += theme.css;
    // labcore-print-preview.js reads the current print styles
    // from here so its modal preview matches the printed page.
    window.__lcPrintStyles = css;
    return css;
  }

  function lcPrintThemes() {
    return Object.keys(THEMES).map(function (k) { return { id: k, label: THEMES[k].label }; });
  }

  /* =========================================================
     Shared header / footer
     ========================================================= */
  function renderLetterhead(opts) {
    opts = opts || {};
    var facility = opts.facilityName || setting('facilityName', '') || 'Laboratory';
    var address = [
      setting('addressLine1', ''),
      setting('addressLine2', ''),
      [setting('city', ''), setting('region', ''), setting('country', '')].filter(Boolean).join(', ')
    ].filter(Boolean).join(', ');
    var addr = setting('facilityAddress', '') || address;
    var phone = [setting('phonePrimary', ''), setting('phoneSecondary', '')].filter(Boolean).join(' / ');
    var email = setting('email', '');
    var website = setting('website', '');
    var logo = setting('facilityLogo', '') || setting('logoDataUrl', '');
    var contact = [addr, phone, email, website].filter(Boolean).join('  ·  ');

    var html = '<div class="letterhead">';
    if (logo) html += '<img class="logo" src="' + esc(logo) + '" alt="">';
    html += '<div class="lh-main"><h1>' + esc(facility) + '</h1>';
    if (contact) html += '<div class="lh-contact">' + esc(contact) + '</div>';
    html += '</div>';
    html += '<div class="lh-meta">';
    if (opts.visitId) html += 'Visit: <strong>' + esc(opts.visitId) + '</strong><br>';
    html += 'Printed: ' + new Date().toLocaleString();
    html += '</div></div>';
    return html;
  }

  function patientAge(patient) {
    var dob = patient && (patient.dob || patient.dateOfBirth || patient.birthDate);
    if (!dob) return '';
    try {
      if (window.lcAgeFromDob && window.lcAgeFromDob(dob) != null) {
        return window.lcAgeFromDob(dob) + ' yrs';
      }
    } catch (e) {}
    // Imaging pages do not all load labcore-utils: compute here so the
    // Age field never prints the date of birth itself.
    var b = new Date(dob), t = new Date();
    if (isNaN(b.getTime())) return '';
    var a = t.getFullYear() - b.getFullYear();
    var m = t.getMonth() - b.getMonth();
    if (m < 0 || (m === 0 && t.getDate() < b.getDate())) a--;
    if (a < 0 || a > 130) return '';
    return a + ' yrs';
  }

  function field(label, value, wide) {
    return '<div class="f' + (wide ? ' wide' : '') + '"><label>' + esc(label) + '</label><span>' +
      esc(value == null || value === '' ? '—' : value) + '</span></div>';
  }

  function renderHeader(patient, encounter, opts) {
    opts = opts || {};
    patient = patient || {};
    encounter = encounter || {};

    var html = renderLetterhead({ facilityName: opts.facilityName, visitId: encounter.visitId });

    html += '<div class="doc-title"><h2>' + esc(opts.title || 'Laboratory Report') + '</h2>';
    if (opts.tag) html += '<span class="tag">' + esc(opts.tag) + '</span>';
    html += '</div>';

    html += '<div class="pt-card' + (opts.compact ? ' single' : '') + '">';
    html += '<div class="pt-left"><div class="pt-name">' + esc(patient.fullName || '—') + '</div><div class="pt-fields">';
    html += field('Patient ID', patient.id);
    html += field('Sex', patient.sex || patient.gender);
    html += field('Age', patientAge(patient));
    html += '</div></div>';

    if (!opts.compact) {
      html += '<div class="pt-right"><div class="pt-fields two">';
      if (opts.rightFields) {
        opts.rightFields.forEach(function (f) { html += field(f[0], f[1]); });
      } else {
        html += field('Visit', encounter.visitId || encounter.encounterId || encounter.id);
        html += field('Requested by', encounter.consultant || encounter.requestingDoctor || encounter.doctor || encounter.referringDoctorName || encounter.referringDoctor);
        html += field('Collected', encounter.collectedAt ? fmtDate(encounter.collectedAt, true) : (encounter.date ? fmtDate(encounter.date) : ''));
        html += field('Specimen', opts.specimenId);
      }
      html += '</div>';

      if (opts.reportUrl) {
        var qrMarkup = qrSVG(opts.reportUrl, 112);
        html += '<div class="bc"><span class="bc-txt">Scan to open the secure test-results report</span>';
        html += qrMarkup || '<div class="qr-missing">QR could not be generated. Reopen the report and print again.</div>';
        html += '</div>';
      }

      html += '</div>';
    }

    html += '</div>';
    return html;
  }

  function renderFooter(opts) {
    opts = opts || {};
    var defaultLeft = setting('confidentialityNote', '') ||
      setting('reportFooter', '') ||
      'This report contains confidential patient information. If received in error, please notify the laboratory.';
    var defaultRight = setting('reportValidityNote', '');
    var html = '<div class="print-footer">';
    html += '<span>' + esc(opts.left || defaultLeft) + '</span>';
    html += '<span>' + esc(opts.right || defaultRight) + '</span>';
    html += '</div>';
    return html;
  }

  /* =========================================================
     Critical results / legend / signoff
     ========================================================= */
  function collectCriticals(orders) {
    var out = [];
    (orders || []).forEach(function (order) {
      var res = order.results || {};
      Object.keys(res).forEach(function (name) {
        var r = res[name] || {};
        var f = String(r.flag || '').toUpperCase();
        if (r.manualCritical || f === 'LL' || f === 'HH') {
          out.push({ panel: order.item, param: name, value: r.value, unit: r.unit || '', flag: f });
        }
      });
    });
    return out;
  }

  function renderCriticalBanner(orders) {
    var crit = collectCriticals(orders);
    if (!crit.length) return '';
    var html = '<div class="crit-banner"><div class="ttl">⚠ CRITICAL RESULTS — CLINICAL REVIEW REQUIRED</div><ul>';
    crit.forEach(function (c) {
      html += '<li><strong>' + esc(c.param) + '</strong>: ' + esc(c.value == null ? '—' : c.value) + ' ' + esc(c.unit) +
        ' <span style="color:#5F6B7A;">(' + esc(c.panel || '') + ')</span></li>';
    });
    html += '</ul></div>';
    return html;
  }

  function renderLegend() {
    return '<div class="legend">Flags:' +
      '<span class="flag flag-N">N</span>Normal' +
      '<span class="flag flag-L">L</span>Low' +
      '<span class="flag flag-H">H</span>High' +
      '<span class="flag flag-LL">LL</span><span class="flag flag-HH">HH</span>Critical low / high' +
      '<span class="flag flag-A">A</span>Abnormal' +
      '<span class="flag flag-delta">Δ</span>Delta change</div>';
  }

  function renderSignoff(orders) {
    var names = [];
    var latest = null;
    (orders || []).forEach(function (o) {
      if (o.validatedBy && names.indexOf(o.validatedBy) === -1) names.push(o.validatedBy);
      if (o.validatedAt) {
        var t = new Date(o.validatedAt).getTime();
        if (!isNaN(t) && (latest == null || t > latest)) latest = t;
      }
    });
    var signatory = setting('signatoryName', '');
    var title = setting('signatoryTitle', 'Authorised Signatory');

    var html = '<div class="signoff">';
    html += '<div class="sig"><div class="space"></div><div class="who">' +
      esc(names.length ? names.join(', ') : '—') + '</div><div class="role">Validated by' +
      (latest ? ' · ' + esc(new Date(latest).toLocaleString()) : '') + '</div></div>';
    html += '<div class="sig"><div class="space"></div><div class="who">' + esc(signatory || ' ') + '</div><div class="role">' +
      esc(title) + '</div></div>';
    html += '</div>';
    return html;
  }

  /* =========================================================
     Panel renderer  — v4.3
     ISO 15189:2022 §7.4.1.6(g)/(h):
       - unit prints only when the analyst recorded numeric mode
       - qualifier prints only when the analyst recorded coded mode
       - reference text comes from the same branch the analyst used
     ========================================================= */
  function renderPanel(order, patient, encounter, opts) {
    opts = opts || {};
    var params = parametersForOrder(order.item);
    var results = order.results || {};
    if (!params.length && results && typeof results === 'object') {
      // Fresh browser / panel config not cached yet: never print a blank
      // report — fall back to the recorded result parameters themselves.
      params = Object.keys(results).filter(function (k) {
        return results[k] && typeof results[k] === 'object';
      }).map(function (k) {
        var r = results[k] || {};
        return { name: k, code: r.code || '', unit: r.unit || '',
          resultType: r.resultType || (r.mode === 'coded' ? 'qualitative' : 'quantitative'),
          resultMode: r.mode || null, codedOptions: r.codedOptions || null,
          numericRange: r.numericRange || null };
      });
    }

    var html = '<div class="panel-block">';

    html += '<div class="panel-head"><span class="pn">' + esc(order.item || '') + '</span><span class="pm">';
    var meta = [];
    if (order.instrument || order.analyser) meta.push(esc(order.instrument || order.analyser));
    if (order.specimenId) meta.push('Specimen ' + esc(order.specimenId));
    if (order.priority && order.priority !== 'Routine') meta.push(esc(order.priority));
    html += meta.join(' · ');
    html += '</span></div>';

    html += '<table class="result-table"><thead><tr>' +
      '<th style="width:28%;">Parameter</th>' +
      '<th style="width:18%;">Result</th>' +
      '<th style="width:10%;">Unit</th>' +
      '<th style="width:30%;">Reference range</th>' +
      '<th class="c" style="width:14%;">Flag</th>' +
      '</tr></thead><tbody>';

    if (!params.length) {
      html += '<tr><td colspan="5" class="muted" style="text-align:center;padding:10px;">No parameters configured for this test.</td></tr>';
    }

    params.forEach(function (p) {
      var r = results[p.name] || {};
      var valueText = (r.value != null && String(r.value).trim() !== '') ? String(r.value) : '—';

      // The analyst's recorded mode wins. Fall back to the config's
      // resultMode, then to a sensible default. ISO 15189:2022
      // §7.4.1.1(a): never infer the mode from the string.
      var mode = r.mode
              || p.resultMode
              || (p.resultType === 'qualitative' || p.resultType === 'categorical' ? 'coded' : 'numeric');
      if (mode === 'freeText') mode = 'freeText';
      if (mode === 'dual') mode = (r.mode === 'coded' ? 'coded' : 'numeric');

      // Unit only for numeric branch. A coded value has no unit.
      var unitText = (mode === 'numeric') ? (r.unit || p.unit || '') : '';

      // Reference text from the SAME branch the analyst used.
      var refText = '';
      if (mode === 'numeric') {
        refText = r.refText
               || (p.numericRange ? formatNumericRangeText(p.numericRange, p.unit || '') : '')
               || (p.min != null || p.max != null
                    ? formatNumericRangeText({ min: p.min, max: p.max }, p.unit || '')
                    : '');
      } else if (mode === 'coded') {
        var coded = p.codedOptions || p.allowedValues;
        if (!coded && Array.isArray(p.possibleValues)) {
          coded = p.possibleValues.map(function (v) {
            return {
              value: v,
              role: (Array.isArray(p.normalValues) && p.normalValues.indexOf(v) >= 0) ? 'normal' : 'abnormal'
            };
          });
        }
        refText = r.refText || formatCodedRangeText(coded);
      } else if (mode === 'freeText') {
        var normals = Array.isArray(p.normalValues) ? p.normalValues : [];
        refText = normals.length ? 'Normal: ' + normals.join(', ') : '—';
      }

      var flagCode = String(r.flag || '').toUpperCase();
      var flagHtml = '—';
      if (flagCode === 'N') flagHtml = '<span class="flag flag-N">N</span>';
      else if (flagCode === 'A') flagHtml = '<span class="flag flag-A">A</span>';
      else if (flagCode === 'L') flagHtml = '<span class="flag flag-L">L</span>';
      else if (flagCode === 'H') flagHtml = '<span class="flag flag-H">H</span>';
      else if (flagCode === 'LL') flagHtml = '<span class="flag flag-LL">LL</span>';
      else if (flagCode === 'HH') flagHtml = '<span class="flag flag-HH">HH</span>';
      else if (flagCode === 'DELTA' || flagCode === 'DELTA*') flagHtml = '<span class="flag flag-delta">Δ</span>';

      if (r.manualCritical) flagHtml = '<span class="flag-critical">CRITICAL</span>';

      var abnormal = (flagCode === 'A' || flagCode === 'H' || flagCode === 'HH' ||
                      flagCode === 'L' || flagCode === 'LL' || !!r.manualCritical);

      html += '<tr' + (abnormal ? ' class="abn"' : '') + '>' +
        '<td>' + esc(p.name) + '</td>' +
        '<td class="val' + (abnormal ? ' abn' : '') + '">' + esc(valueText) + '</td>' +
        '<td class="muted">' + esc(unitText || '—') + '</td>' +
        '<td class="muted">' + esc(refText || '—') + '</td>' +
        '<td class="c">' + flagHtml + '</td>' +
      '</tr>';
    });

    html += '</tbody></table>';

    if (order.panelComment && String(order.panelComment).trim() !== '' && String(order.panelComment).trim() !== '-') {
      html += '<div class="panel-note"><strong>Comment:</strong> ' + esc(order.panelComment) + '</div>';
    }

    if (order.validatedBy) {
      html += '<div class="panel-valid">Validated ' +
        (order.validatedAt ? esc(new Date(order.validatedAt).toLocaleString()) : '—') +
        ' by ' + esc(order.validatedBy) + '</div>';
    }

    // v8.9.18: amended reports carry a copy of the ORIGINAL result.
    if (Array.isArray(order.amendments) && order.amendments.length) {
      var amend = order.amendments[order.amendments.length - 1] || {};
      var before = amend.before || order.previousValidation || {};
      var beforeResults = before.results || {};
      html += '<div style="margin-top:8px;border:1px solid #e0b566;background:#FFFBEB;border-radius:6px;padding:8px 10px;">';
      html += '<div style="font-weight:700;font-size:11px;color:#9a5b00;">AMENDED RESULT — copy of the original</div>';
      html += '<div style="font-size:10.5px;color:#5F5B75;margin:3px 0 6px;">Originally validated' +
        (before.validatedBy ? ' by ' + esc(before.validatedBy) : '') +
        (before.validatedAt ? ' · ' + esc(new Date(before.validatedAt).toLocaleString()) : '') +
        ' · Amended' + ((amend.amendedBy || amend.by) ? ' by ' + esc(amend.amendedBy || amend.by) : '') +
        ((amend.amendedAt || amend.at) ? ' · ' + esc(new Date(amend.amendedAt || amend.at).toLocaleString()) : '') +
        (amend.reason ? '<br>Reason: ' + esc(amend.reason) : '') + '</div>';
      html += '<table class="result-table"><colgroup><col style="width:34%"><col style="width:33%"><col style="width:33%"></colgroup><thead><tr><th>Parameter</th><th>Original</th><th>Amended</th></tr></thead><tbody>';
      var keys = {};
      Object.keys(beforeResults).forEach(function (k) { keys[k] = 1; });
      Object.keys(results).forEach(function (k) { keys[k] = 1; });
      Object.keys(keys).forEach(function (k) {
        var bv = beforeResults[k] || {}; var av = results[k] || {};
        var bText = bv.value != null && String(bv.value).trim() !== '' ? String(bv.value) + (bv.unit ? ' ' + bv.unit : '') + (bv.flag ? ' (' + bv.flag + ')' : '') : '—';
        var aText = av.value != null && String(av.value).trim() !== '' ? String(av.value) + (av.unit ? ' ' + av.unit : '') + (av.flag ? ' (' + av.flag + ')' : '') : '—';
        html += '<tr><td>' + esc(k) + '</td><td>' + esc(bText) + '</td><td><strong>' + esc(aText) + '</strong></td></tr>';
      });
      html += '</tbody></table>';
      if (before.panelComment || before.comment) {
        html += '<div style="font-size:10.5px;margin-top:5px;"><strong>Original comment:</strong> ' + esc(before.panelComment || before.comment) + '</div>';
      }
      html += '</div>';
    }

    html += '</div>';
    return html;
  }

  /* =========================================================
     Template renderers
     ========================================================= */
  function renderStandard(ctx) {
    ctx = ctx || {};
    var patient = ctx.patient || {};
    var orders = Array.isArray(ctx.orders) ? ctx.orders : [];
    // One patient per report, always: drop any order that belongs to
    // a different patient (a lost visit id once grouped print
    // siblings across patients).
    if (patient.id) {
      orders = orders.filter(function (o) {
        return o && (!o.patientId || String(o.patientId) === String(patient.id));
      });
    }
    // Some callers pass only a top-level visitId (and a full patient with
    // encounters) instead of an encounter object. Resolve the encounter
    // from the patient record so Visit / Requested by / Collected do not
    // print blank when the data exists. Legacy shapes: ctx.visit,
    // patient.visits, encounter keyed by id/encounterId, and a lost
    // visit id arriving as the string "undefined".
    function cleanVisitId(v) {
      var s = v == null ? '' : String(v).trim();
      return (s === 'undefined' || s === 'null' || s === 'NaN') ? '' : s;
    }
    var encounter = ctx.encounter || ctx.visit || {};
    var wantedVisit = cleanVisitId(encounter.visitId || encounter.encounterId || encounter.id) ||
      cleanVisitId(ctx.visitId) ||
      cleanVisitId(orders[0] && (orders[0].encounterId || orders[0].visitId));
    var patientEncs = [].concat(patient.encounters || [], patient.visits || []);
    if (wantedVisit && patientEncs.length) {
      var found = patientEncs.filter(function (e) {
        return e && cleanVisitId(e.visitId || e.encounterId || e.id) === wantedVisit;
      })[0];
      if (found) encounter = Object.assign({}, found, encounter);
    }
    encounter = Object.assign({}, encounter, { visitId: wantedVisit || cleanVisitId(encounter.visitId) });
    if (!encounter.consultant) {
      encounter = Object.assign({}, encounter, {
        consultant: encounter.referringDoctorName || encounter.referringDoctor ||
          (orders[0] && (orders[0].consultant || orders[0].requestingDoctor || orders[0].doctor)) || ''
      });
    }
    if (!encounter.collectedAt) {
      var collectedTimes = orders.map(function (o) {
        if (o.specimenCollectedAt || o.collectedAt || o.specimenReceivedAt || o.receivedAt) {
          return o.specimenCollectedAt || o.collectedAt || o.specimenReceivedAt || o.receivedAt;
        }
        var d = o.specimenCollectedDate || o.specimenReceivedDate || o.collectedDate;
        var t = o.specimenCollectedTime || o.specimenReceivedTime || o.collectedTime;
        return d ? (t ? d + 'T' + t : d) : '';
      }).filter(Boolean).sort();
      if (collectedTimes.length) {
        encounter = Object.assign({}, encounter, { collectedAt: collectedTimes[0] });
      } else if (!encounter.date && orders[0]) {
        encounter = Object.assign({}, encounter, {
          date: orders[0].encounterDate || orders[0].orderedAt || ''
        });
      }
    }

    var uniqueSpecimens = [];
    orders.forEach(function (o) {
      if (o.specimenId && uniqueSpecimens.indexOf(o.specimenId) < 0) {
        uniqueSpecimens.push(o.specimenId);
      }
    });
    // Show the actual specimen number(s), not the visit ID.
    var specimenDisplay = uniqueSpecimens.join(', ');

    var html = renderHeader(patient, encounter, {
      title: 'Laboratory Report',
      tag: 'Final report',
      specimenId: specimenDisplay,
      reportUrl: ctx.reportUrl
    });
    html += renderCriticalBanner(orders);
    orders.forEach(function (order) { html += renderPanel(order, patient, encounter); });
    html += renderLegend();
    html += renderSignoff(orders);
    html += '<div class="end-mark">— End of report —</div>';
    html += renderFooter({});
    return html;
  }

  /* =========================================================
     IMAGING REPORT (radiology / ultrasound)
     ctx: { patient, encounter, study, report }
     Same letterhead, patient card, sign-off and footer as the lab report.
     ========================================================= */
  function repText(value) {
    return esc(value).replace(/\r?\n/g, '<br>');
  }

  function repSection(title, value, cls) {
    if (value == null || String(value).trim() === '') return '';
    return '<div class="rep-sec' + (cls ? ' ' + cls : '') + '"><h3>' + esc(title) + '</h3><div class="body">' +
      repText(value) + '</div></div>';
  }

  function renderImaging(ctx) {
    ctx = ctx || {};
    var patient = ctx.patient || {};
    var encounter = ctx.encounter || {};
    var study = ctx.study || {};
    var report = ctx.report || {};
    var isUS = String(study.modality || '').toUpperCase() === 'US';
    var signed = !!report.signedAt || ['Reported', 'Released', 'Verified'].indexOf(study.status) >= 0;

    // Header data may arrive on the study DTO, the encounter, or both.
    if (!patient.sex && study.sex) patient = Object.assign({}, patient, { sex: study.sex });
    if (!patient.dob && study.dob) patient = Object.assign({}, patient, { dob: study.dob });
    if (!patient.fullName && study.patientName) patient = Object.assign({}, patient, { fullName: study.patientName });
    if (!patient.id && study.patientId) patient = Object.assign({}, patient, { id: study.patientId });
    var requestedBy = encounter.requestingDoctor || encounter.consultant ||
      encounter.referringDoctorName || encounter.referringDoctor ||
      study.requestingDoctor || study.consultant || '';
    var html = '';
    if (!signed) html += '<div class="draft-mark">DRAFT</div>';
    html += renderHeader(patient, encounter, {
      title: isUS ? 'Ultrasound Report' : 'Radiology Report',
      tag: signed ? 'Final report' : 'Draft — not signed',
      rightFields: [
        ['Visit', encounter.visitId || study.visitId],
        ['Accession', study.accessionNumber || study.accession || ''],
        ['Requested by', requestedBy],
        ['Examined', (study.performedAt || study.acquiredAt || study.createdAt) ? fmtDate(study.performedAt || study.acquiredAt || study.createdAt, true) : ''],
        ['Modality', study.modality]
      ]
    });
    if (report.amendedReason || Number(report.version) > 1) {
      html += '<div class="crit-banner" style="background:#FBF0DA;border-color:#e0b566;color:#9a5b00;">' +
        '<div class="ttl">AMENDED REPORT' + (report.version ? ' — version ' + esc(report.version) : '') + '</div>' +
        (report.amendedReason ? '<div>Reason: ' + repText(report.amendedReason) +
          '. The previous signed version is preserved in the study history.</div>' : '') +
        '</div>';
    }

    html += '<div class="rep-exam"><div class="t">' + esc(study.studyDescription || 'Imaging study') + '</div>';
    if (study.bodyPart) html += '<div><label>Body part</label>' + esc(study.bodyPart) + '</div>';
    if (study.priority) html += '<div><label>Priority</label>' + esc(study.priority) + '</div>';
    if (study.performedByName) html += '<div><label>Performed by</label>' + esc(study.performedByName) + '</div>';
    html += '</div>';

    if (report.criticalFlag) {
      html += '<div class="crit-banner"><div class="ttl">⚠ CRITICAL FINDING — CLINICAL REVIEW REQUIRED</div>' +
        (report.criticalNote ? '<div>' + repText(report.criticalNote) + '</div>' : '') + '</div>';
    }

    if (report.richHtml && window.LcRichReport && window.LcRichReport.toText(report.richHtml)) {
      html += '<div class="rep-sec"><div class="body rep-docx">' +
        window.LcRichReport.sanitize(report.richHtml) + '</div></div>';
    } else if (ctx.docHtml) {
      // A Word document uploaded as the report: its content is printed inside
      // the lab report layout (header, patient block, sign-off, footer).
      html += '<div class="rep-sec"><div class="body rep-docx">' + ctx.docHtml + '</div></div>';
    } else {
      html += repSection('Clinical history', report.clinicalHistory);
      html += repSection('Technique', report.technique);
      html += repSection('Findings', report.findings);
      html += repSection('Impression', report.impression, 'impression');
      html += repSection('Recommendation', report.recommendation);
    }

    var signer = report.signedByName || report.writtenByName || '';
    var when = report.signedAt || report.writtenAt;
    html += '<div class="signoff">';
    html += '<div class="sig"><div class="space"></div><div class="who">' + esc(study.performedByName || '—') +
      '</div><div class="role">' + (isUS ? 'Scanned by' : 'Images acquired by') +
      (study.performedAt ? ' · ' + esc(fmtDate(study.performedAt, true)) : '') + '</div></div>';
    html += '<div class="sig"><div class="space"></div><div class="who">' + esc(signer || '—') +
      '</div><div class="role">' + (signed ? 'Reported and signed by' : 'Prepared by (not yet signed)') +
      (when ? ' · ' + esc(fmtDate(when, true)) : '') + '</div></div>';
    html += '</div>';

    html += '<div class="end-mark">— End of report —</div>';
    html += renderFooter({});
    return html;
  }

  /* =========================================================
     CUMULATIVE REPORT — ISO 15189:2022 compliant
     ========================================================= */
  function renderCumulative(ctx) {
    ctx = ctx || {};
    var patient = ctx.patient || {};
    var encounters = [].concat(patient.encounters || [], patient.visits || [])
      .map(function (e) {
        return e && !e.visitId && (e.encounterId || e.id)
          ? Object.assign({}, e, { visitId: e.encounterId || e.id }) : e;
      });

    encounters.sort(function (a, b) {
      return new Date(a.date || 0) - new Date(b.date || 0);
    });

    var html = renderHeader(patient, { visitId: 'Cumulative' }, {
      title: 'Cumulative Laboratory Report',
      tag: 'All visits · oldest first',
      compact: true
    });

    var earliest = null;
    var latest = null;
    encounters.forEach(function (e) {
      var d = e.date || e.createdAt;
      if (!d) return;
      var t = new Date(d).getTime();
      if (isNaN(t)) return;
      if (!earliest || t < earliest) earliest = t;
      if (!latest || t > latest) latest = t;
    });
    var periodText = (earliest && latest)
      ? fmtDate(new Date(earliest).toISOString()) + ' — ' + fmtDate(new Date(latest).toISOString())
      : '—';
    var compiledAt = new Date().toISOString();
    var compiledBy = (window.lcCurrentUserName && window.lcCurrentUserName()) || '—';

    html += '<div style="'
      + 'background:#f8fafc;border:1px solid #DAD8E3;border-radius:6px;'
      + 'padding:8px 12px;margin:8px 0 14px;font-size:10px;color:#4A4660;line-height:1.6;">'
      + '<strong style="color:#1a3a5c;">Compilation record</strong><br>'
      + 'Period covered: <strong>' + esc(periodText) + '</strong> · '
      + 'Compiled: <strong>' + esc(new Date(compiledAt).toLocaleString()) + '</strong> · '
      + 'Compiled by: <strong>' + esc(compiledBy) + '</strong>'
      + '</div>';

    var anyPanel = false;
    var anyRevised = false;

    encounters.forEach(function (enc) {
      var orders = (enc.orders || []).filter(function (o) {
        return o.type === 'Laboratory' &&
          (o.resultStatus === 'Validated' || o.status === 'Validated' || o.status === 'Completed' || o.resultStatus === 'Delivered' || o.status === 'Delivered');
      });
      if (!orders.length) return;

      html += '<div class="enc-divider">'
        + esc(fmtDate(enc.date)) + ' <span>· ' + esc(enc.visitId || '')
        + (enc.consultant ? ' · ' + esc(enc.consultant) : '')
        + '</span></div>';

      orders.forEach(function (order) {
        var revised = Array.isArray(order.amendments) && order.amendments.length > 0;
        if (revised) anyRevised = true;
        anyPanel = true;

        html += '<div style="position:relative;">';
        if (revised) {
          var lastAmend = order.amendments[order.amendments.length - 1];
          html += '<div style="'
            + 'background:#FBF0DA;border:1px solid #e0b566;color:#9a5b00;'
            + 'border-radius:4px;padding:5px 10px;margin-bottom:4px;font-size:10px;'
            + 'font-weight:700;letter-spacing:0.3px;">'
            + '⚠ REVISED RESULT — original value superseded'
            + (lastAmend && lastAmend.at
                ? ' on ' + esc(new Date(lastAmend.at).toLocaleString())
                : '')
            + (lastAmend && lastAmend.reason
                ? ' · reason: ' + esc(String(lastAmend.reason).slice(0, 200))
                : '')
            + '</div>';
        }
        html += renderPanel(order, patient, enc);
        html += '</div>';
      });
    });

    if (!anyPanel) {
      html += '<p style="text-align:center;color:#5F6B7A;margin:30px 0;">'
        + 'No validated laboratory results on record.</p>';
    }

    html += '<div class="signoff" style="margin-top:24px;">'
      + '<div class="sig"><div class="space"></div>'
        + '<div class="who">' + esc(compiledBy) + '</div>'
        + '<div class="role">Compiled by · ' + esc(new Date(compiledAt).toLocaleString()) + '</div>'
      + '</div>'
      + '<div class="sig"><div class="space"></div>'
        + '<div class="who">' + esc(setting('signatoryName', '') || ' ') + '</div>'
        + '<div class="role">' + esc(setting('signatoryTitle', 'Authorised Signatory')) + '</div>'
      + '</div>'
    + '</div>';

    html += renderLegend();
    if (anyRevised) {
      html += '<div style="margin-top:8px;font-size:10px;color:#9a5b00;">'
        + '⚠ This report includes revised results. Revisions are retained in accordance with '
        + 'ISO 15189:2022 §7.4.1.7 and superseded values remain available in the audit trail.'
        + '</div>';
    }
    html += '<div class="end-mark">— End of report —</div>';
    html += renderFooter({});
    return html;
  }

  function renderCriticalAlert(ctx) {
    ctx = ctx || {};
    var patient = ctx.patient || {};
    var encounter = ctx.encounter || {};
    var order = ctx.order || {};
    var param = ctx.param || '';
    var r = (order.results && order.results[param]) || {};

    var html = renderHeader(patient, encounter, { title: 'Critical Result Notification', tag: 'Urgent', compact: true });
    html += '<div class="notice"><div class="n-head">⚠ CRITICAL RESULT ALERT</div><div class="n-body">';
    html += '<table class="kv">';
    html += '<tr><td class="k">Patient</td><td><strong>' + esc(patient.fullName || '—') + '</strong> (' + esc(patient.id || '—') + ')</td></tr>';
    html += '<tr><td class="k">Test</td><td><strong>' + esc(param) + '</strong></td></tr>';
    html += '<tr><td class="k">Result</td><td class="big">' + esc(r.value || '—') + ' ' + esc(r.unit || '') + '</td></tr>';
    html += '<tr><td class="k">Reference</td><td>' + esc(r.refText || '—') + '</td></tr>';
    html += '<tr><td class="k">Panel</td><td>' + esc(order.item || '—') + '</td></tr>';
    html += '<tr><td class="k">Visit</td><td>' + esc(encounter.visitId || '—') + '</td></tr>';
    html += '</table>';
    html += '<div class="n-action"><strong>Action required:</strong> Immediate clinical review. Contact the requesting clinician or the on-call physician and record the time of notification below.</div>';
    html += '<div class="ack"><div class="line">Notified to (name / role)</div><div class="line">Notified by</div><div class="line">Date &amp; time</div></div>';
    html += '</div></div>';
    html += renderFooter({});
    return html;
  }

  function renderRejection(ctx) {
    ctx = ctx || {};
    var patient = ctx.patient || {};
    var encounter = ctx.encounter || {};
    var order = ctx.order || {};
    var reason = ctx.reason || order.rejectReason || '—';

    var html = renderHeader(patient, encounter, { title: 'Sample Rejection Notice', tag: 'Recollection needed', compact: true });
    html += '<div class="notice"><div class="n-head">SAMPLE REJECTED</div><div class="n-body">';
    html += '<table class="kv">';
    html += '<tr><td class="k">Patient</td><td><strong>' + esc(patient.fullName || '—') + '</strong></td></tr>';
    html += '<tr><td class="k">Specimen</td><td>' + esc(order.specimenId || '—') + '</td></tr>';
    html += '<tr><td class="k">Panel</td><td>' + esc(order.item || '—') + '</td></tr>';
    html += '<tr><td class="k">Reason</td><td><strong style="color:#B3261E;">' + esc(reason) + '</strong></td></tr>';
    html += '</table>';
    html += '<div class="n-action">Please arrange for a fresh sample to be collected and sent to the laboratory.</div>';
    html += '<div class="ack"><div class="line">Rejected by</div><div class="line">Date &amp; time</div></div>';
    html += '</div></div>';
    html += renderFooter({});
    return html;
  }

  function renderReferral(ctx) {
    ctx = ctx || {};
    var patient = ctx.patient || {};
    var encounter = ctx.encounter || {};
    var order = ctx.order || {};
    var referralLab = ctx.referralLab || 'External Laboratory';

    var html = renderHeader(patient, encounter, { title: 'Referral Request', tag: 'External lab', compact: true });
    html += '<div class="notice info"><div class="n-head">Referral to ' + esc(referralLab) + '</div><div class="n-body">';
    html += '<table class="kv">';
    html += '<tr><td class="k">Patient</td><td><strong>' + esc(patient.fullName || '—') + '</strong></td></tr>';
    html += '<tr><td class="k">Test</td><td>' + esc(order.item || '—') + '</td></tr>';
    html += '<tr><td class="k">Specimen</td><td>' + esc(order.specimenId || '—') + '</td></tr>';
    html += '<tr><td class="k">Visit</td><td>' + esc(encounter.visitId || '—') + '</td></tr>';
    if (ctx.clinicalNotes) html += '<tr><td class="k">Clinical notes</td><td>' + esc(ctx.clinicalNotes) + '</td></tr>';
    html += '</table>';
    html += '<div class="ack"><div class="line">Referred by</div><div class="line">Date &amp; time</div></div>';
    html += '</div></div>';
    html += renderFooter({});
    return html;
  }

  /* ---------- Receipt (A4/A5/A6/thermal/custom paper) ---------- */
  function renderReceipt(ctx) {
    ctx = ctx || {};
    var patient = ctx.patient || {};
    var encounter = ctx.encounter || {};
    var cur = ctx.currency || setting('currency', 'GH₵');

    var items = Array.isArray(ctx.items) ? ctx.items : [];
    if (!items.length && Array.isArray(ctx.orders)) {
      items = ctx.orders.map(function (o) {
        return { description: o.item, qty: 1, amount: o.price || o.amount || 0 };
      });
    }

    var subtotal = 0;
    items.forEach(function (it) { subtotal += (Number(it.qty) || 1) * (Number(it.amount) || 0); });
    var discount = Number(ctx.discount) || 0;
    var tax = Number(ctx.tax) || 0;
    var total = subtotal - discount + tax;

    var payments = Array.isArray(ctx.payments) ? ctx.payments : [];
    var paid = 0;
    payments.forEach(function (p) { paid += Number(p.amount) || 0; });
    var balance = total - paid;

    var facility = setting('facilityName', 'Laboratory');
    var addr = setting('facilityAddress', '') || setting('addressLine1', '');
    var phone = [setting('facilityPhone', '') || setting('phonePrimary', ''),
      setting('phoneSecondary', '')].filter(Boolean).join(' / ');
    var email = setting('email', '');
    var logo = setting('logoDataUrl', '');

    function row(l, r, cls) {
      return '<div class="r-row ' + (cls || '') + '"><span>' + esc(l) + '</span><span>' + esc(r) + '</span></div>';
    }

    var html = '<div class="r-center">';
    if (logo) html += '<div><img class="r-logo" src="' + esc(logo) + '" alt="logo"></div>';
    html += '<div class="r-fac">' + esc(facility) + '</div>';
    if (addr) html += '<div class="r-sub">' + esc(addr) + '</div>';
    if (phone) html += '<div class="r-sub">Tel: ' + esc(phone) + '</div>';
    if (email) html += '<div class="r-sub">' + esc(email) + '</div>';
    html += '</div><div class="r-rule"></div>';
    html += '<div class="r-title">PAYMENT RECEIPT</div>';
    if (ctx.isReprint) html += '<div class="r-reprint">REPRINT</div>';
    html += row('Receipt #', ctx.receiptNo || '—');
    html += row('Date', fmtDate(ctx.date || new Date(), true));
    html += row('Patient', patient.fullName || '—');
    if (patient.id) html += row('Patient ID', patient.id);
    if (encounter.visitId) html += row('Visit', encounter.visitId);
    html += '<div class="r-rule"></div>';

    html += '<table class="r-items"><thead><tr><td><strong>Item</strong></td><td class="num"><strong>Qty</strong></td><td class="num"><strong>Amount</strong></td></tr></thead><tbody>';
    if (!items.length) html += '<tr><td colspan="3" style="text-align:center;">No items</td></tr>';
    items.forEach(function (it) {
      var q = Number(it.qty) || 1;
      html += '<tr><td>' + esc(it.description || it.item || '') + '</td><td class="num">' + q + '</td><td class="num">' +
        esc(money(q * (Number(it.amount) || 0), '')) + '</td></tr>';
    });
    html += '</tbody></table><div class="r-rule"></div>';

    // Server-issued totals win when supplied; otherwise the
    // totals are derived from items/payments as before. Amount
    // paid, balance and payment method are always shown, at
    // every paper size.
    var totalCharged = ctx.totalCharged != null ? Number(ctx.totalCharged) || 0 : total;
    var previousPaid = ctx.previousPaid != null ? Number(ctx.previousPaid) || 0 : null;
    var paidNow = ctx.amountPaid != null ? Number(ctx.amountPaid) || 0 : paid;
    var balanceDue = ctx.balanceRemaining != null
      ? Number(ctx.balanceRemaining) || 0
      : totalCharged - (previousPaid || 0) - paidNow;

    html += row('Subtotal', money(subtotal, cur));
    if (discount) html += row('Discount', '- ' + money(discount, cur));
    if (tax) html += row('Tax', money(tax, cur));
    html += row('TOTAL CHARGED', money(totalCharged, cur), 'r-total');
    if (previousPaid != null) html += row('Previously Paid', money(previousPaid, cur));
    html += '<div class="r-rule"></div>';

    if (payments.length) {
      payments.forEach(function (p) {
        html += row('Method: ' + (p.method || 'Payment') + (p.ref ? ' (' + p.ref + ')' : ''), money(p.amount, cur));
      });
    } else {
      html += row('Payment Method', ctx.paymentMethod || '—');
    }
    html += row(previousPaid != null ? 'Amount Paid Now' : 'Paid', money(paidNow, cur), 'r-total');
    if (balanceDue > 0.004) html += row('BALANCE DUE', money(balanceDue, cur), 'r-balance');
    else {
      html += row('Balance Remaining', money(Math.max(0, balanceDue), cur), 'r-balance');
      if (paidNow > totalCharged + 0.004 && previousPaid == null) {
        html += row('Change', money(paidNow - totalCharged, cur));
      }
    }

    if (balanceDue <= 0.004 && totalCharged > 0) html += '<div class="r-paid">PAID</div>';

    if (ctx.cashier) html += '<div class="r-sub" style="margin-top:6px;">Served by: ' + esc(ctx.cashier) + '</div>';
    html += '<div class="r-rule"></div>';
    if (ctx.receiptNo) html += '<div style="display:flex;justify-content:center;margin-top:8px;">' + barcodeSVG(ctx.receiptNo, 34) + '</div>';
    html += '<div class="r-foot">Thank you. Please keep this receipt.<br>Results are released on presentation of this receipt or patient ID.</div>';

    var spec = currentReceiptSpec();
    if (spec.layout === 'a4-2up') {
      // One receipt = top half of A4; two-patient sheets are printed
      // from Billing (lcPrintTwoReceipts) with a second patient's receipt.
      return '<div class="a4-sheet">' +
        '<div class="a4-half">' + html + '</div>' +
        '<div class="r-cut">✂ Cut here</div>' +
        '<div class="a4-half"></div></div>';
    }
    if (spec.layout === 'a5-2up') {
      // Defensive only: currentReceiptSpec downgrades two-up, so a
      // normal print never duplicates the same person as a COPY.
      return '<div class="a5-2up-sheet">' +
        '<div class="r-sheet">' + html + '</div>' +
        '<div class="r-cut-v"><span>✂</span></div>' +
        '<div class="r-sheet"></div></div>';
    }
    if (spec.layout === 'thermal') {
      // Single column, cut-friendly end for the roll.
      return '<div class="r-thermal">' + html +
        '<div class="r-thermal-cut">✂ - - - - - - - - - - - - - - - -</div>' +
        '<div style="height:6mm"></div></div>';
    }
    return '<div class="r-sheet">' + html + '</div>';
  }

  /* =========================================================
     Template registry
     ========================================================= */
  function lcPrintTemplates() {
    return [
      { id: 'standard',      label: 'Standard report' },
      { id: 'cumulative',    label: 'Cumulative report' },
      { id: 'criticalAlert', label: 'Critical result alert' },
      { id: 'rejection',     label: 'Sample rejection notice' },
      { id: 'referral',      label: 'Referral to external lab' },
      { id: 'receipt',       label: 'Payment receipt' }
    ];
  }

  function render(templateId, ctx) {
    switch (templateId) {
      case 'imaging':       return renderImaging(ctx);
      case 'cumulative':    return renderCumulative(ctx);
      case 'criticalAlert': return renderCriticalAlert(ctx);
      case 'rejection':     return renderRejection(ctx);
      case 'referral':      return renderReferral(ctx);
      case 'receipt':       return renderReceipt(ctx);
      case 'standard':
      default:              return renderStandard(ctx);
    }
  }

  function lcPrintPreviewHTML(templateId, ctx) {
    setChosenPaper(ctx || {});
    var body = render(templateId, ctx || {});
    return '<!DOCTYPE html><html><head><meta charset="utf-8">' +
           '<title>Print Preview — ' + esc(setting('facilityName', 'Laboratory')) + '</title>' +
           '<style>' + buildStyles(templateId, currentTheme(ctx)) + '</style>' +
           '</head><body>' + body + '</body></html>';
  }

  /* =========================================================
     Save as PDF / Word (v8.9.32) + public entry lcPrintOpen
     ========================================================= */
  function reportDocTitle(templateId, ctx) {
    ctx = ctx || {};
    var patient = ctx.patient || {};
    var encounter = ctx.encounter || ctx.visit || {};
    var pid = patient.id || 'unknown-patient';
    var vid = encounter.visitId || encounter.encounterId || ctx.visitId ||
      (ctx.orders && ctx.orders[0] && (ctx.orders[0].encounterId || ctx.orders[0].visitId)) || '';
    if (vid === 'undefined' || vid === 'null') vid = '';
    var datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    var typeLabel = {
      'standard': 'Standard', 'imaging': 'Imaging-Report',
      'cumulative': 'Cumulative', 'criticalAlert': 'Critical-Alert',
      'rejection': 'Rejection', 'referral': 'Referral', 'receipt': 'Receipt'
    }[templateId] || templateId;
    var parts = [setting('facilityShort', '') || setting('facilityName', '') || 'LABORATORY'];
    if (templateId === 'receipt' && ctx.receiptNo) parts.push(ctx.receiptNo);
    else { parts.push(pid); if (vid) parts.push(vid); }
    parts.push(datePart); parts.push(typeLabel);
    return parts.join('_');
  }

  var reportSavePromise = null;
  function loadReportSave() {
    if (window.lcReportSave) return Promise.resolve(window.lcReportSave);
    if (reportSavePromise) return reportSavePromise;
    reportSavePromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      var here = '';
      try {
        var scripts = document.getElementsByTagName('script');
        for (var i = scripts.length - 1; i >= 0; i--) {
          if (/labcore-print\.js/.test(scripts[i].src || '')) {
            here = scripts[i].src.replace(/labcore-print\.js.*$/, '');
            break;
          }
        }
      } catch (e) {}
      s.src = (here || 'shared/') + 'labcore-report-save.js?v=8.9.32';
      s.onload = function () {
        if (window.lcReportSave) resolve(window.lcReportSave);
        else reject(new Error('Report saver did not load.'));
      };
      s.onerror = function () {
        reportSavePromise = null;
        reject(new Error('Report saver could not be loaded. Check your connection and try again.'));
      };
      document.head.appendChild(s);
    });
    return reportSavePromise;
  }

  function saveReportAs(kind, templateId, ctx) {
    ctx = ctx || {};
    setChosenPaper(ctx);
    var html = lcPrintPreviewHTML(templateId, ctx);
    var name = reportDocTitle(templateId, ctx);
    return loadReportSave().then(function (saver) {
      return kind === 'word' ? saver.saveWord(html, name) : saver.savePdf(html, name);
    }).catch(function (err) {
      try { window.lcToast && window.lcToast(err.message || 'Could not save the report.', 'error'); } catch (e) {}
      return false;
    });
  }

  function withSaveToolbar(html, docTitle) {
    var payload = JSON.stringify({ html: html, filename: docTitle })
      .replace(/</g, '\\u003c');
    var toolbar =
      '<div class="no-print" style="position:sticky;top:0;z-index:9999;display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 14px;background:#0E6B61;color:#fff;font-family:system-ui,sans-serif">' +
      '<strong style="flex:1 1 160px;overflow-wrap:anywhere">Report preview</strong>' +
      '<button type="button" onclick="window.print()" style="font:inherit;font-weight:700;padding:9px 14px;border:0;border-radius:9px;background:#fff;color:#0E6B61;cursor:pointer">Print</button>' +
      '<button type="button" onclick="lcToolbarSave(\'pdf\')" style="font:inherit;font-weight:700;padding:9px 14px;border:1px solid #fff;border-radius:9px;background:transparent;color:#fff;cursor:pointer">Save as PDF</button>' +
      '<button type="button" onclick="lcToolbarSave(\'word\')" style="font:inherit;font-weight:700;padding:9px 14px;border:1px solid #fff;border-radius:9px;background:transparent;color:#fff;cursor:pointer">Save as Word</button>' +
      '<button type="button" onclick="window.close()" style="font:inherit;font-weight:700;padding:9px 14px;border:1px solid #fff;border-radius:9px;background:transparent;color:#fff;cursor:pointer">Close</button>' +
      '</div>' +
      '<script>window.__lcReport=' + payload + ';' +
      'function lcToolbarSave(kind){var s=document.createElement("script");' +
      's.src="' + 'shared/labcore-report-save.js?v=8.9.32' + '";' +
      's.onload=function(){if(kind==="word")window.lcReportSave.saveWord(window.__lcReport.html,window.__lcReport.filename);else window.lcReportSave.savePdf(window.__lcReport.html,window.__lcReport.filename);};' +
      's.onerror=function(){alert("Report saver could not be loaded. Check your connection and try again.");};' +
      'document.head.appendChild(s);}<\/script>';
    if (/<body[^>]*>/i.test(html)) return html.replace(/<body[^>]*>/i, function (m) { return m + toolbar; });
    return toolbar + html;
  }

  function lcPrintOpen(templateId, ctx) {
    ctx = ctx || {};
    setChosenPaper(ctx);
    if (templateId === 'receipt' || templateId === 'invoice') {
      var spec = currentReceiptSpec();
      if (!spec.valid) {
        try { window.lcToast && window.lcToast(spec.error, 'warning'); } catch (e) {}
        return false;
      }
      // Remember an explicitly chosen size as the harmless
      // paper preference for the next receipt.
      if (ctx.paper && !ctx.keepPaperPref) {
        if (window.lcSaveReceiptPaperPref) window.lcSaveReceiptPaperPref(spec);
        else {
          try {
            localStorage.setItem('printPaperPreference', JSON.stringify({
              paper: spec.id, orientation: spec.orientation,
              customWidthMm: spec.customWidthMm, customHeightMm: spec.customHeightMm
            }));
          } catch (e) {}
        }
      }
    }
    if (templateId === 'standard' && ctx.reportUrl && !window.qrcode) {
      var preparingWindow = ctx.printWindow || window.open('', '_blank', 'width=900,height=800');
      if (!preparingWindow) {
        try { window.lcToast && window.lcToast('Allow popups to prepare the secure print preview.', 'warning'); } catch (e) {}
        return false;
      }
      preparingWindow.document.open();
      preparingWindow.document.write('<!doctype html><title>Preparing secure report</title><p>Preparing secure QR code…</p>');
      preparingWindow.document.close();
      return loadQrLib().then(function () {
        return lcPrintOpen(templateId, Object.assign({}, ctx, { printWindow: preparingWindow }));
      }).catch(function (error) {
        try { preparingWindow.close(); } catch (e) {}
        try { window.lcToast && window.lcToast(error.message || 'Secure QR could not be generated.', 'error'); } catch (e) {}
        return false;
      });
    }
    var html = lcPrintPreviewHTML(templateId, ctx);
    if (templateId === 'standard' && ctx.reportUrl && html.indexOf('qr-missing') !== -1) {
      try { window.lcToast && window.lcToast('Secure QR could not be generated. Wait and try printing again.', 'error'); } catch (e) {}
      return false;
    }

    var docTitle = reportDocTitle(templateId, ctx);

    var size = templateId === 'receipt'
      ? 'width=' + Math.min(950, Math.max(360,
          Math.round(currentReceiptSpec().widthMm * 96 / 25.4) + 40)) + ',height=800'
      : 'width=900,height=800';
    var w = ctx.printWindow || window.open('', '_blank', size);
    if (!w) {
      try { window.lcToast && window.lcToast('Allow popups to open the print preview.', 'warning'); } catch (e) {}
      return false;
    }
    var withTitle = html.replace(/<title>[^<]*<\/title>/i, '<title>' + esc(docTitle) + '</title>');
    if (templateId !== 'receipt' && templateId !== 'invoice') {
      withTitle = withSaveToolbar(withTitle, docTitle);
    }
    w.document.open();
    w.document.write(withTitle);
    w.document.close();
    try {
      setTimeout(function () { w.focus(); w.print(); }, 500);
    } catch (e) {}
    return true;
  }

  /* =========================================================
     Expose on window
     ========================================================= */
  window.lcPrintOpen          = lcPrintOpen;
  // Alias: older callers (invoice printing) call window.lcPrint.
  window.lcPrint              = lcPrintOpen;
  window.lcPrintTemplates     = lcPrintTemplates;
  window.lcPrintThemes        = lcPrintThemes;
  window.lcPrintPreviewHTML   = lcPrintPreviewHTML;
  window.lcPrintBuildHtml     = function (id, ctx) {
    setChosenPaper(ctx || {});
    var html = render(id, ctx || {});
    buildStyles(id, currentTheme(ctx || {}));
    return html;
  };
  window.lcParametersForOrder = parametersForOrder;
  window.lcPrintSavePdf  = function (templateId, ctx) { return saveReportAs('pdf', templateId, ctx); };
  window.lcPrintSaveWord = function (templateId, ctx) { return saveReportAs('word', templateId, ctx); };
  window.lcReportFilenameFor = reportDocTitle;

  // Print an imaging report in the lab's report layout.
  //   study  — study DTO from /api/imaging/studies/:id
  //   report — report DTO (current version) or an unsaved draft object
  window.lcPrintImagingReport = function (study, report, docHtml) {
    if (!study || (!report && !docHtml)) {
      try { window.lcToast && window.lcToast('There is no report to print yet.', 'warning'); } catch (e) {}
      return false;
    }
    return lcPrintOpen('imaging', {
      patient: { id: study.patientId, fullName: study.patientName, sex: study.sex, dob: study.dob },
      encounter: {
        visitId: study.visitId,
        consultant: study.requestingDoctor || study.consultant,
        requestingDoctor: study.requestingDoctor || study.consultant
      },
      study: study,
      report: report || {},
      docHtml: docHtml || ''
    });
  };

  window.lcRenderPanel         = renderPanel;
  window.lcRenderStandard      = renderStandard;
  window.lcRenderImaging       = renderImaging;
  window.lcRenderCumulative    = renderCumulative;
  window.lcRenderCriticalAlert = renderCriticalAlert;
  window.lcRenderRejection     = renderRejection;
  window.lcRenderReferral      = renderReferral;
  window.lcRenderReceipt       = renderReceipt;

  // Pre-load the local QR library so secure print requests are ready promptly.
  if (typeof document !== 'undefined') {
    loadQrLib().then(function () {
      console.log('[print] local QR generator ready');
    }).catch(function (e) {
      console.warn('[print] local QR generator could not load:', e.message);
    });
  }
  console.log('🖨 LabCore print engine loaded (v4.3 — dual-mode aware, ISO 15189:2022 §7.4.1.6)');
})();