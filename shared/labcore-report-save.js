/* labcore-report-save.js — Save a finished report as PDF or Word.
 *
 * v8.9.33 (Jacob: "Save as PDF and Save as Word should look exactly
 * like how it would do when printing").
 *
 * Both formats are generated from the SAME one-patient report HTML
 * and print CSS that the Print button uses, rendered off-screen at
 * the exact A4 content width (page width minus the report's own
 * @page margins):
 *
 * - PDF: the rendered print layout is rasterised page by page at
 *   high resolution (~290 dpi) into an A4 PDF with the same
 *   margins, letterhead, colours, tables, flags and page numbers
 *   as printing. Trade-off, stated plainly: because pages are
 *   rendered images, PDF text is not selectable/searchable. Print
 *   (or the browser's own Save as PDF) remains the selectable-text
 *   route; this file is the visually identical route.
 * - Word: an editable .docx rebuilt from the rendered layout —
 *   computed fonts, sizes, colours, shading, borders, table column
 *   widths, header/footer and A4 page size/margins are carried
 *   over as real Word paragraphs/tables/images, matching print as
 *   closely as Word's layout engine allows.
 *
 * One patient only: callers pass the already-built one-patient
 * report HTML; this module never merges patients. Nothing is
 * uploaded and no patient data is written to
 * localStorage/sessionStorage. Saving never marks Delivered.
 */
(function () {
  'use strict';
  if (window.lcReportSave) return;

  function toast(msg, kind) {
    try { window.lcToast && window.lcToast(msg, kind || 'info'); } catch (e) {}
  }

  function safeFilename(name, ext) {
    var base = String(name || 'Report')
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120) || 'Report';
    if (ext && base.toLowerCase().slice(-(ext.length + 1)) !== '.' + ext) {
      base += '.' + ext;
    }
    return base;
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      a.remove();
      URL.revokeObjectURL(url);
    }, 4000);
    return true;
  }

  function scriptDir() {
    try {
      var scripts = document.getElementsByTagName('script');
      for (var i = scripts.length - 1; i >= 0; i--) {
        if (/labcore-report-save\.js/.test(scripts[i].src || '')) {
          return scripts[i].src.replace(/labcore-report-save\.js.*$/, '');
        }
      }
    } catch (e) {}
    return 'shared/';
  }

  /* ---------------- render the print layout ---------------- */

  /* The report's own @page margins (mm), so saved files use the
     same sheet geometry as printing. Default is the lab report
     geometry: 14mm sides/top, 16mm bottom (page-number band). */
  function pageMargins(html) {
    var m = /@page\s*\{[^}]*?margin\s*:\s*([^;}]+)/i.exec(String(html || ''));
    var vals = m ? m[1].trim().split(/\s+/).map(function (v) {
      var n = parseFloat(v);
      if (/cm$/i.test(v)) n *= 10;
      if (/in$/i.test(v)) n *= 25.4;
      if (/px$/i.test(v)) n *= 25.4 / 96;
      return isFinite(n) ? n : NaN;
    }).filter(function (n) { return isFinite(n); }) : [];
    var top = 14, right = 14, bottom = 16, left = 14;
    if (vals.length === 1) { top = right = bottom = left = vals[0]; }
    else if (vals.length === 2) { top = bottom = vals[0]; right = left = vals[1]; }
    else if (vals.length === 3) { top = vals[0]; right = left = vals[1]; bottom = vals[2]; }
    else if (vals.length >= 4) { top = vals[0]; right = vals[1]; bottom = vals[2]; left = vals[3]; }
    return { top: top, right: right, bottom: bottom, left: left };
  }

  function sanitiseForRender(html) {
    var doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    Array.prototype.slice.call(
      doc.querySelectorAll('script, iframe, object, embed, form, base, .no-print')
    ).forEach(function (n) { n.remove(); });
    Array.prototype.slice.call(doc.querySelectorAll('*')).forEach(function (n) {
      Array.prototype.slice.call(n.attributes || []).forEach(function (a) {
        var name = a.name.toLowerCase();
        if (name.indexOf('on') === 0) n.removeAttribute(a.name);
        if ((name === 'href' || name === 'src') &&
            /^\s*(javascript|vbscript|data:text\/html)/i.test(a.value)) {
          n.removeAttribute(a.name);
        }
      });
    });
    return doc;
  }

  /* Render the exact print HTML off-screen at A4 content width.
     Resolves {frame, doc, body, margins, contentWidthMm,
     contentHeightMm, cleanup}. */
  function renderPrintLayout(html) {
    var margins = pageMargins(html);
    var contentWidthMm = 210 - margins.left - margins.right;
    var contentHeightMm = 297 - margins.top - margins.bottom;
    var contentWidthPx = Math.round(contentWidthMm * 96 / 25.4);
    var clean = sanitiseForRender(html);
    var base = '';
    try {
      if (/^https?:$/.test(window.location.protocol)) {
        base = '<base href="' + window.location.href.replace(/"/g, '&quot;') + '">';
      }
    } catch (e) {}
    var headHtml = clean.head ? clean.head.innerHTML : '';
    var bodyHtml = clean.body ? clean.body.innerHTML : String(html || '');
    var srcdoc = '<!DOCTYPE html><html><head><meta charset="utf-8">' + base + headHtml +
      '<style>html,body{width:' + contentWidthMm + 'mm;max-width:' + contentWidthMm +
      'mm;margin:0!important;padding:0!important;background:#ffffff!important;}' +
      'body{font-family:"Segoe UI",Roboto,Arial,sans-serif;color:#1a1a1a;font-size:11px;line-height:1.45;}' +
      '*{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;}' +
      '.no-print{display:none!important;}</style></head><body>' + bodyHtml + '</body></html>';

    return new Promise(function (resolve, reject) {
      var frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden', 'true');
      frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:' + contentWidthPx +
        'px;height:1400px;border:0;opacity:0;pointer-events:none;z-index:-1;background:#fff;';
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) { settled = true; cleanup(); reject(new Error('Report layout took too long to render.')); }
      }, 20000);
      function cleanup() {
        clearTimeout(timer);
        try { frame.remove(); } catch (e) {}
      }
      frame.onload = function () {
        try {
          var doc = frame.contentDocument;
          var win = frame.contentWindow;
          var waits = [];
          try {
            if (doc.fonts && doc.fonts.ready) {
              waits.push(Promise.race([doc.fonts.ready,
                new Promise(function (r) { setTimeout(r, 2500); })]));
            }
          } catch (e) {}
          Array.prototype.forEach.call(doc.images || [], function (img) {
            if (!img.complete) {
              waits.push(Promise.race([
                new Promise(function (r) { img.onload = r; img.onerror = r; }),
                new Promise(function (r) { setTimeout(r, 3000); })
              ]));
            }
          });
          Promise.all(waits).then(function () {
            /* Let layout settle after fonts/images. */
            win.requestAnimationFrame(function () {
              win.requestAnimationFrame(function () {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve({
                  frame: frame, doc: doc, win: win, body: doc.body,
                  margins: margins, contentWidthMm: contentWidthMm,
                  contentHeightMm: contentHeightMm,
                  contentWidthPx: contentWidthPx, cleanup: cleanup
                });
              });
            });
          });
        } catch (err) {
          if (!settled) { settled = true; cleanup(); reject(err); }
        }
      };
      frame.srcdoc = srcdoc;
      document.body.appendChild(frame);
    });
  }

  /* ---------------- PDF (print-identical) ---------------- */

  var html2pdfPromise = null;
  function loadHtml2Pdf() {
    if (window.html2pdf) return Promise.resolve(window.html2pdf);
    if (html2pdfPromise) return html2pdfPromise;
    html2pdfPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = scriptDir() + 'vendor/html2pdf.bundle.min.js';
      s.onload = function () {
        if (window.html2pdf) resolve(window.html2pdf);
        else reject(new Error('PDF maker did not load.'));
      };
      s.onerror = function () {
        html2pdfPromise = null;
        reject(new Error('PDF maker could not be loaded. Check your connection and try again.'));
      };
      document.head.appendChild(s);
    });
    return html2pdfPromise;
  }

  function withTimeout(promise, ms, message) {
    return Promise.race([promise,
      new Promise(function (_resolve, reject) {
        setTimeout(function () { reject(new Error(message)); }, ms);
      })]);
  }

  function savePdf(html, filename) {
    var name = safeFilename(filename, 'pdf');
    toast('Making print-identical PDF\u2026', 'info');
    var m = pageMargins(html);
    var contentWidthMm = 210 - m.left - m.right;
    var contentWidthPx = Math.round(contentWidthMm * 96 / 25.4);
    var clean = sanitiseForRender(html);
    /* html2canvas cannot parse color-mix() computed colours; the
       print CSS already declares a fallback colour first. */
    var reportCss = Array.prototype.map.call(
      clean.head ? clean.head.querySelectorAll('style') : [],
      function (n) { return n.textContent; }).join('\n')
      .replace(/[^;{}]*color-mix\([^)]*\)[^;{}]*;?/g, '');
    var bodyHtml = clean.body ? clean.body.innerHTML : String(html || '');

    return loadHtml2Pdf().then(function (html2pdf) {
      /* Render the exact print HTML in this page at A4 content
         width, behind a plain overlay. (html2canvas loses the
         report styles when the element lives in an iframe, and
         absolutely-positioned holders clone blank.) The report
         stylesheet is injected only for the render and removed
         afterwards; nothing is uploaded or stored. */
      var styleEl = document.createElement('style');
      styleEl.textContent = reportCss +
        '\n:where(#lc-report-save-holder) :where(p,h1,h2,h3,h4,h5,h6,ul,ol,table,figure,blockquote){margin:0;}' +
        '\n#lc-report-save-holder td,#lc-report-save-holder th{font-family:inherit;font-size:11px;}' +
        '\n#lc-report-save-holder .result-table th{font-size:9px;}' +
        '\n#lc-report-save-holder .result-table td.val{font-size:12px;}' +
        '\n#lc-report-save-holder p,#lc-report-save-holder li{font-family:inherit;font-size:inherit;}' +
        '\n#lc-report-save-holder table{border-collapse:collapse;}';
      document.head.appendChild(styleEl);
      var overlay = document.createElement('div');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.style.cssText = 'position:fixed;inset:0;background:#ffffff;' +
        'z-index:2147483646;display:flex;align-items:center;' +
        'justify-content:center;font-family:"Segoe UI",Roboto,Arial,sans-serif;' +
        'font-size:15px;color:#3A3577;';
      overlay.textContent = 'Making print-identical PDF\u2026';
      document.body.appendChild(overlay);
      var holder = document.createElement('div');
      holder.id = 'lc-report-save-holder';
      holder.style.cssText = 'width:' + contentWidthPx + 'px;max-width:' +
        contentWidthPx + 'px;margin:0 auto;background:#ffffff;color:#1a1a1a;' +
        'font-family:"Segoe UI",Roboto,Arial,sans-serif;font-size:11px;' +
        'line-height:1.45;';
      holder.innerHTML = bodyHtml;
      document.body.appendChild(holder);
      function cleanup() {
        try { holder.remove(); } catch (e) {}
        try { overlay.remove(); } catch (e) {}
        try { styleEl.remove(); } catch (e) {}
      }
      var waits = [];
      Array.prototype.forEach.call(holder.querySelectorAll('img'), function (img) {
        if (!img.complete) {
          waits.push(Promise.race([
            new Promise(function (r) { img.onload = r; img.onerror = r; }),
            new Promise(function (r) { setTimeout(r, 3000); })
          ]));
        }
      });
      return Promise.all(waits).then(function () {
        return new Promise(function (r) {
          requestAnimationFrame(function () { requestAnimationFrame(r); });
        });
      }).then(function () {
        var worker = html2pdf().set({
          margin: [m.top, m.left, m.bottom, m.right],
          filename: name,
          image: { type: 'jpeg', quality: 0.92 },
          html2canvas: {
            scale: 3, useCORS: true, backgroundColor: '#ffffff',
            logging: false
          },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
          pagebreak: {
            mode: ['css', 'legacy'],
            avoid: ['tr', '.panel-head', '.signoff', '.crit-banner', '.notice',
              '.pt-card', '.letterhead', '.doc-title', '.rep-sec h3',
              '.panel-note', '.print-footer', '.end-mark']
          }
        }).from(holder).toPdf();
        return withTimeout(worker.get('pdf'), 90000,
          'PDF took too long to make. Use Print, then Save as PDF, for this report.');
      }).then(function (pdf) {
        try {
          pdf.setProperties({ title: name.replace(/\.pdf$/i, '') });
          var pages = pdf.internal.getNumberOfPages();
          for (var i = 1; i <= pages; i++) {
            pdf.setPage(i);
            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(9);
            pdf.setTextColor(125, 138, 149);
            pdf.text('Page ' + i + ' of ' + pages, 105,
              297 - Math.max(6, m.bottom / 2), { align: 'center' });
          }
          pdf.save(name);
        } finally {
          cleanup();
        }
        toast('Saved as PDF (looks like printing): ' + name, 'success');
        return true;
      }, function (err) {
        cleanup();
        throw err;
      });
    }).catch(function (err) {
      toast('Could not save PDF: ' + (err && err.message ? err.message : err), 'error');
      return false;
    });
  }

  /* ---------------- Word (.docx, print-matched) ----------------
     Minimal Office Open XML writer: stored (uncompressed) ZIP
     entries, which Word/LibreOffice/Google Docs all open. The
     document is rebuilt from the rendered print layout's computed
     styles, so fonts, colours, shading, borders, table widths and
     A4 geometry match printing as closely as Word allows. */

  var CRC_TABLE = null;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = [];
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        CRC_TABLE[n] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function zipStore(files) {
    var enc = new TextEncoder();
    var chunks = [];
    var central = [];
    var offset = 0;
    files.forEach(function (f) {
      var nameBytes = enc.encode(f.name);
      var crc = crc32(f.data);
      var local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true);
      local.setUint16(8, 0, true);
      local.setUint16(10, 0, true);
      local.setUint16(12, 0x21, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, f.data.length, true);
      local.setUint32(22, f.data.length, true);
      local.setUint16(26, nameBytes.length, true);
      local.setUint16(28, 0, true);
      chunks.push(new Uint8Array(local.buffer), nameBytes, f.data);
      var cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true);
      cen.setUint16(10, 0, true);
      cen.setUint16(12, 0, true);
      cen.setUint16(14, 0x21, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, f.data.length, true);
      cen.setUint32(24, f.data.length, true);
      cen.setUint16(28, nameBytes.length, true);
      cen.setUint32(42, offset, true);
      central.push(new Uint8Array(cen.buffer), nameBytes);
      offset += 30 + nameBytes.length + f.data.length;
    });
    var centralSize = central.reduce(function (s, c) { return s + c.length; }, 0);
    var end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    return new Blob(chunks.concat(central, [new Uint8Array(end.buffer)]),
      { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  }

  function xesc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  }

  /* ---- computed-style helpers (rendered print layout) ---- */
  function cs(win, el) {
    try { return win.getComputedStyle(el); } catch (e) { return {}; }
  }
  function rgbHex(value) {
    var m = /rgba?\(([^)]+)\)/.exec(String(value || ''));
    if (!m) {
      var hex = /^#([0-9a-f]{6})$/i.exec(String(value || '').trim());
      return hex ? hex[1].toUpperCase() : null;
    }
    var parts = m[1].split(',').map(function (v) { return parseFloat(v); });
    if (parts.length > 3 && parts[3] === 0) return null; /* transparent */
    return parts.slice(0, 3).map(function (v) {
      return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    }).join('').toUpperCase();
  }
  function px(value) {
    var n = parseFloat(value);
    return isFinite(n) ? n : 0;
  }
  function twips(pxValue) { return Math.round(pxValue * 15); }
  function halfPoints(pxValue) { return Math.max(2, Math.round(pxValue * 1.5 - 0.01)); }
  function fontName(style) {
    var first = String(style.fontFamily || 'Segoe UI').split(',')[0]
      .replace(/["']/g, '').trim();
    if (!first || /^(sans-serif|system-ui|-apple-system|Segoe UI|Roboto|Arial)$/i.test(first)) return 'Calibri';
    if (/^serif$/i.test(first)) return 'Georgia';
    if (/^(monospace|ui-monospace)$/i.test(first)) return 'Courier New';
    return first;
  }
  function isVisible(win, el) {
    var s = cs(win, el);
    return s.display !== 'none' && s.visibility !== 'hidden';
  }
  function borderXml(style, side) {
    var width = px(style['border' + side + 'Width']);
    var kind = style['border' + side + 'Style'];
    if (!width || !kind || kind === 'none' || kind === 'hidden') {
      return '<w:' + side.toLowerCase() + ' w:val="nil"/>';
    }
    var val = kind === 'dashed' ? 'dashed' : kind === 'dotted' ? 'dotted' :
      kind === 'double' ? 'double' : 'single';
    var sz = Math.max(2, Math.round(width * 6)); /* 1/8 pt units */
    var color = rgbHex(style['border' + side + 'Color']) || 'DFE3E8';
    return '<w:' + side.toLowerCase() + ' w:val="' + val + '" w:sz="' + sz +
      '" w:space="0" w:color="' + color + '"/>';
  }
  function bordersXml(style, tag) {
    return '<' + tag + '>' +
      ['Top', 'Left', 'Bottom', 'Right'].map(function (s) { return borderXml(style, s); }).join('') +
      '</' + tag + '>';
  }
  function hasBox(style) {
    return !!rgbHex(style.backgroundColor) ||
      ['Top', 'Left', 'Bottom', 'Right'].some(function (s) {
        return px(style['border' + s + 'Width']) > 0 &&
          style['border' + s + 'Style'] !== 'none';
      });
  }

  /* ---- images (logo, barcode/QR SVG, rich-report images) ---- */
  function imageToPng(win, el) {
    return new Promise(function (resolve) {
      try {
        var rect = el.getBoundingClientRect();
        var w = Math.max(1, Math.round(rect.width || el.naturalWidth || 120));
        var h = Math.max(1, Math.round(rect.height || el.naturalHeight || 40));
        var scale = 3;
        var canvas = document.createElement('canvas');
        canvas.width = w * scale;
        canvas.height = h * scale;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        function finish() {
          try {
            canvas.toBlob(function (blob) {
              if (!blob) return resolve(null);
              blob.arrayBuffer().then(function (buf) {
                resolve({ data: new Uint8Array(buf), widthPx: w, heightPx: h });
              }, function () { resolve(null); });
            }, 'image/png');
          } catch (e) { resolve(null); }
        }
        if (el.tagName && el.tagName.toLowerCase() === 'svg') {
          var clone = el.cloneNode(true);
          clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
          clone.setAttribute('width', String(w * scale));
          clone.setAttribute('height', String(h * scale));
          var svgText = new XMLSerializer().serializeToString(clone);
          var url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' }));
          var img = new Image();
          img.onload = function () {
            try { ctx.drawImage(img, 0, 0, canvas.width, canvas.height); } catch (e) {}
            URL.revokeObjectURL(url);
            finish();
          };
          img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
          img.src = url;
        } else {
          try {
            ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
            finish();
          } catch (e) { resolve(null); }
        }
      } catch (e) { resolve(null); }
    });
  }

  /* ---- Word conversion context ---- */
  function makeWordContext(rendered) {
    return {
      win: rendered.win,
      doc: rendered.doc,
      contentWidthTwips: Math.round(rendered.contentWidthMm * 1440 / 25.4),
      media: [],
      imageMap: new WeakMap(),
      imageSeq: 0
    };
  }

  function prepareImages(ctx) {
    var els = Array.prototype.slice.call(ctx.doc.querySelectorAll('img, svg'));
    return Promise.all(els.map(function (el) {
      if (!isVisible(ctx.win, el)) return null;
      return imageToPng(ctx.win, el).then(function (png) {
        if (!png) return null;
        ctx.imageSeq += 1;
        var entry = {
          id: 'rIdImg' + ctx.imageSeq,
          name: 'word/media/image' + ctx.imageSeq + '.png',
          data: png.data, widthPx: png.widthPx, heightPx: png.heightPx,
          docPrId: ctx.imageSeq
        };
        ctx.media.push(entry);
        ctx.imageMap.set(el, entry);
        return entry;
      });
    }));
  }

  function imageRunXml(ctx, el) {
    var entry = ctx.imageMap.get(el);
    if (!entry) return '';
    var maxWidthPx = ctx.contentWidthTwips / 15;
    var w = Math.min(entry.widthPx, maxWidthPx);
    var h = entry.heightPx * (w / entry.widthPx);
    var cx = Math.round(w * 9525);
    var cy = Math.round(h * 9525);
    return '<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
      '<wp:extent cx="' + cx + '" cy="' + cy + '"/>' +
      '<wp:docPr id="' + entry.docPrId + '" name="Report image ' + entry.docPrId + '"/>' +
      '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<pic:nvPicPr><pic:cNvPr id="' + entry.docPrId + '" name="image' + entry.docPrId + '.png"/>' +
      '<pic:cNvPicPr/></pic:nvPicPr>' +
      '<pic:blipFill><a:blip r:embed="' + entry.id + '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>' +
      '<a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
      '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm>' +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
      '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  }

  function runXml(ctx, text, style, extra) {
    if (!text) return '';
    extra = extra || {};
    var rPr = '<w:rFonts w:ascii="' + xesc(fontName(style)) + '" w:hAnsi="' +
      xesc(fontName(style)) + '"/>';
    var weight = parseInt(style.fontWeight, 10);
    if (extra.bold || weight >= 600 || style.fontWeight === 'bold') rPr += '<w:b/>';
    if (style.fontStyle === 'italic' || style.fontStyle === 'oblique') rPr += '<w:i/>';
    var deco = String(style.textDecorationLine || style.textDecoration || '');
    if (/underline/.test(deco)) rPr += '<w:u w:val="single"/>';
    if (/line-through/.test(deco)) rPr += '<w:strike/>';
    var color = rgbHex(style.color);
    if (color && color !== '000000') rPr += '<w:color w:val="' + color + '"/>';
    var bg = rgbHex(style.backgroundColor);
    if (bg && extra.shade !== false) rPr += '<w:shd w:val="clear" w:fill="' + bg + '"/>';
    var size = halfPoints(px(style.fontSize) || 11);
    rPr += '<w:sz w:val="' + size + '"/><w:szCs w:val="' + size + '"/>';
    if (style.textTransform === 'uppercase') rPr += '<w:caps/>';
    var spacing = px(style.letterSpacing);
    if (spacing) rPr += '<w:spacing w:val="' + Math.round(spacing * 15) + '"/>';
    var shown = style.textTransform === 'uppercase' ? text.toUpperCase() : text;
    return '<w:r><w:rPr>' + rPr + '</w:rPr><w:t xml:space="preserve">' +
      xesc(shown) + '</w:t></w:r>';
  }

  function inlineXml(ctx, node) {
    var out = '';
    Array.prototype.forEach.call(node.childNodes, function (child) {
      if (child.nodeType === 3) {
        var parentStyle = cs(ctx.win, node);
        out += runXml(ctx, child.textContent.replace(/\s+/g, ' '), parentStyle);
        return;
      }
      if (child.nodeType !== 1) return;
      var tag = child.tagName;
      if (tag === 'BR') { out += '<w:r><w:br/></w:r>'; return; }
      if (tag === 'IMG' || tag.toLowerCase() === 'svg') {
        out += imageRunXml(ctx, child);
        return;
      }
      if (/^(SCRIPT|STYLE|BUTTON|INPUT|SELECT|TEXTAREA|UL|OL)$/.test(tag)) return;
      if (!isVisible(ctx.win, child)) return;
      /* Nested block inside inline context (rich text): flatten
         with a break so no words are lost. */
      if (/^(P|DIV|LI|H[1-6])$/.test(tag) && child.textContent.trim()) {
        out += inlineXml(ctx, child) + '<w:r><w:br/></w:r>';
        return;
      }
      var style = cs(ctx.win, child);
      Array.prototype.forEach.call(child.childNodes, function (grand) {
        if (grand.nodeType === 3) {
          out += runXml(ctx, grand.textContent.replace(/\s+/g, ' '), style);
        } else if (grand.nodeType === 1) {
          var holder = ctx.doc.createElement('span');
          holder.appendChild(grand.cloneNode(true));
          /* Re-walk the real node so computed styles/images map. */
          out += inlineXml(ctx, child === grand ? node : wrapNode(ctx, grand));
        }
      });
    });
    return out;
  }
  /* inlineXml walks children; wrapping keeps one code path. */
  function wrapNode(ctx, el) {
    return { childNodes: [el], tagName: 'SPAN' };
  }

  function paraXml(ctx, el, opts) {
    opts = opts || {};
    var style = cs(ctx.win, el);
    var runs = opts.runs != null ? opts.runs : inlineXml(ctx, el);
    if (!runs && !opts.keepEmpty) return '';
    var pPr = '';
    if (opts.styleId) pPr += '<w:pStyle w:val="' + opts.styleId + '"/>';
    if (opts.keepNext || /^H[1-6]$/.test(el.tagName)) pPr += '<w:keepNext/>';
    if (opts.keepLines) pPr += '<w:keepLines/>';
    if (opts.pageBreakBefore ||
        /^(page|always)$/.test(String(style.breakBefore || style.pageBreakBefore || ''))) {
      pPr += '<w:pageBreakBefore/>';
    }
    if (opts.boxed) {
      pPr += bordersXml(style, 'w:pBdr');
      var bg = rgbHex(style.backgroundColor);
      if (bg) pPr += '<w:shd w:val="clear" w:fill="' + bg + '"/>';
    }
    var before = opts.before != null ? opts.before : twips(px(style.marginTop));
    var after = opts.after != null ? opts.after : twips(px(style.marginBottom));
    var line = px(style.lineHeight);
    var lineRule = line ? ' w:line="' + Math.round(line * 15) +
      '" w:lineRule="atLeast"' : '';
    pPr += '<w:spacing w:before="' + Math.max(0, before) + '" w:after="' +
      Math.max(0, after) + '"' + lineRule + '/>';
    var indent = twips(px(style.marginLeft) +
      (opts.boxed ? px(style.paddingLeft) : 0));
    var indentRight = twips(px(style.marginRight) +
      (opts.boxed ? px(style.paddingRight) : 0));
    if (indent || indentRight) {
      pPr += '<w:ind w:left="' + indent + '" w:right="' + indentRight + '"/>';
    }
    var align = opts.align || style.textAlign;
    if (align === 'center') pPr += '<w:jc w:val="center"/>';
    else if (align === 'right' || align === 'end') pPr += '<w:jc w:val="right"/>';
    else if (align === 'justify') pPr += '<w:jc w:val="both"/>';
    return '<w:p><w:pPr>' + pPr + '</w:pPr>' + runs + '</w:p>';
  }

  function cellXml(ctx, el, widthTwips, opts) {
    opts = opts || {};
    var style = cs(ctx.win, el);
    var tcPr = '<w:tcW w:w="' + Math.max(200, Math.round(widthTwips)) + '" w:type="dxa"/>';
    if (opts.gridSpan > 1) tcPr += '<w:gridSpan w:val="' + opts.gridSpan + '"/>';
    if (opts.vMerge) tcPr += '<w:vMerge w:val="' + opts.vMerge + '"/>';
    var cellBorders = bordersXml(style, 'w:tcBorders');
    if (!/^(<w:tcBorders>(<w:(top|left|bottom|right) w:val="nil"\/>){4}<\/w:tcBorders>)$/.test(cellBorders)) {
      tcPr += cellBorders;
    }
    var bg = rgbHex(style.backgroundColor);
    if (bg) tcPr += '<w:shd w:val="clear" w:fill="' + bg + '"/>';
    tcPr += '<w:tcMar>' +
      '<w:top w:w="' + twips(px(style.paddingTop)) + '" w:type="dxa"/>' +
      '<w:left w:w="' + twips(px(style.paddingLeft)) + '" w:type="dxa"/>' +
      '<w:bottom w:w="' + twips(px(style.paddingBottom)) + '" w:type="dxa"/>' +
      '<w:right w:w="' + twips(px(style.paddingRight)) + '" w:type="dxa"/>' +
      '</w:tcMar>';
    var vAlign = style.verticalAlign;
    if (vAlign === 'middle') tcPr += '<w:vAlign w:val="center"/>';
    else if (vAlign === 'bottom') tcPr += '<w:vAlign w:val="bottom"/>';
    var inner = opts.inner != null ? opts.inner : blockXml(ctx, el, true,
      Math.max(600, widthTwips - twips(px(style.paddingLeft) + px(style.paddingRight))));
    if (!inner) inner = paraXml(ctx, el, { keepEmpty: true, before: 0, after: 0 });
    if (/<\/w:tbl>$/.test(inner)) inner += '<w:p/>';
    return '<w:tc><w:tcPr>' + tcPr + '</w:tcPr>' + inner + '</w:tc>';
  }

  function tableFrameXml(ctx, el, rowsXml, colWidths, opts) {
    opts = opts || {};
    var style = cs(ctx.win, el);
    var total = colWidths.reduce(function (s, w) { return s + w; }, 0) ||
      ctx.contentWidthTwips;
    var grid = colWidths.map(function (w) {
      return '<w:gridCol w:w="' + Math.max(200, Math.round(w)) + '"/>';
    }).join('');
    var tblPr = '<w:tblW w:w="' + Math.round(total) + '" w:type="dxa"/>' +
      '<w:jc w:val="left"/>' +
      '<w:tblBorders>' +
      ['Top', 'Left', 'Bottom', 'Right'].map(function (side) {
        return borderXml(style, side);
      }).join('') +
      '<w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders>';
    var bg = rgbHex(style.backgroundColor);
    if (bg && opts.shadeTable) tblPr += '<w:shd w:val="clear" w:fill="' + bg + '"/>';
    tblPr += '<w:tblLayout w:type="fixed"/>' +
      '<w:tblCellMar><w:top w:w="0" w:type="dxa"/>' +
      '<w:left w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/>' +
      '<w:right w:w="0" w:type="dxa"/></w:tblCellMar>';
    return '<w:tbl><w:tblPr>' + tblPr + '</w:tblPr><w:tblGrid>' + grid +
      '</w:tblGrid>' + rowsXml + '</w:tbl>';
  }

  function realTableXml(ctx, table, widthTwips) {
    var rows = Array.prototype.slice.call(
      table.querySelectorAll(':scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr, :scope > tr'));
    if (!rows.length) rows = Array.prototype.slice.call(table.querySelectorAll('tr'));
    if (!rows.length) return '';
    /* Column widths from the widest rendered row. */
    var colPx = [];
    rows.forEach(function (r) {
      var cells = Array.prototype.filter.call(r.children, function (c) {
        return c.tagName === 'TD' || c.tagName === 'TH';
      });
      var widths = [];
      cells.forEach(function (c) {
        var span = Math.max(1, parseInt(c.getAttribute('colspan') || '1', 10) || 1);
        var w = c.getBoundingClientRect().width / span;
        for (var i = 0; i < span; i++) widths.push(w);
      });
      if (widths.length > colPx.length) colPx = widths;
    });
    var totalPx = colPx.reduce(function (s, w) { return s + w; }, 0) || 1;
    var colTwips = colPx.map(function (w) {
      return Math.max(240, Math.round(w / totalPx * (widthTwips || ctx.contentWidthTwips)));
    });
    var rowsXml = rows.map(function (r) {
      var isHeader = r.parentNode && r.parentNode.tagName === 'THEAD';
      var trPr = '<w:cantSplit/>' + (isHeader ? '<w:tblHeader/>' : '');
      var col = 0;
      var cellsXml = Array.prototype.filter.call(r.children, function (c) {
        return c.tagName === 'TD' || c.tagName === 'TH';
      }).map(function (c) {
        var span = Math.max(1, parseInt(c.getAttribute('colspan') || '1', 10) || 1);
        var rowSpan = Math.max(1, parseInt(c.getAttribute('rowspan') || '1', 10) || 1);
        var width = 0;
        for (var i = 0; i < span; i++) width += colTwips[col + i] || 800;
        col += span;
        return cellXml(ctx, c, width, {
          gridSpan: span,
          vMerge: rowSpan > 1 ? 'restart' : null
        });
      }).join('');
      return '<w:tr><w:trPr>' + trPr + '</w:trPr>' + cellsXml + '</w:tr>';
    }).join('');
    var style = cs(ctx.win, table);
    var out = tableFrameXml(ctx, table, rowsXml, colTwips, {});
    var after = twips(px(style.marginBottom));
    if (true) {
      out += '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="' +
        Math.max(20, after) + '" w:lineRule="atLeast"/>' +
        '<w:rPr><w:sz w:val="2"/></w:rPr></w:pPr></w:p>';
    }
    return out;
  }

  /* Flex/grid rows (letterhead, patient card, panel head, title,
     sign-off, footer, patient-field grids…) become borderless Word
     tables with the same column proportions, shading and borders.
     Wrapped children keep their rendered rows. */
  function layoutTableXml(ctx, el, widthTwips) {
    var style = cs(ctx.win, el);
    var children = Array.prototype.filter.call(el.children, function (c) {
      return isVisible(ctx.win, c) && !/^(SCRIPT|STYLE)$/.test(c.tagName);
    });
    if (children.length < 2) return null;
    widthTwips = widthTwips || ctx.contentWidthTwips;
    /* Group by vertical overlap, not equal tops: centre-aligned
       letterhead/title/panel-head children start at different y
       but belong to the same printed row. */
    var rows = [];
    children.forEach(function (c) {
      var rect = c.getBoundingClientRect();
      var row = rows.filter(function (r) {
        var overlap = Math.min(r.bottom, rect.bottom) - Math.max(r.top, rect.top);
        return overlap > Math.min(r.bottom - r.top, rect.height) * 0.3;
      })[0];
      if (!row) {
        row = { top: rect.top, bottom: rect.bottom, cells: [] };
        rows.push(row);
      }
      row.top = Math.min(row.top, rect.top);
      row.bottom = Math.max(row.bottom, rect.bottom);
      row.cells.push(c);
    });
    rows.sort(function (a, b) { return a.top - b.top; });
    var containerRect = el.getBoundingClientRect();
    var scale = widthTwips / Math.max(1, containerRect.width);
    var rowCells = rows.map(function (r) {
      var cells = [];
      var cursor = containerRect.left;
      r.cells.forEach(function (c) {
        var rect = c.getBoundingClientRect();
        var gap = Math.round((rect.left - cursor) * scale);
        if (gap > 60) cells.push({ spacer: true, width: gap });
        cells.push({ el: c, width: Math.max(240, Math.round(rect.width * scale * 1.12)) });
        cursor = rect.right;
      });
      var tail = Math.round((containerRect.right - cursor) * scale);
      if (tail > 60) cells.push({ spacer: true, width: tail });
      return cells;
    });
    rowCells.forEach(function (cells) {
      var totalW = cells.reduce(function (a, c) { return a + c.width; }, 0);
      var excess = totalW - widthTwips;
      if (excess > 0) {
        cells.forEach(function (c) {
          if (c.spacer && excess > 0) {
            var cut = Math.min(excess, Math.max(0, c.width - 120));
            c.width -= cut; excess -= cut;
          }
        });
      }
    });
    var colTwips = [];
    rowCells.forEach(function (cells) {
      if (cells.length > colTwips.length) {
        colTwips = cells.map(function (c) { return c.width; });
      }
    });
    var rowsXml = rowCells.map(function (cells) {
      var xml = cells.map(function (c) {
        if (c.spacer) {
          return '<w:tc><w:tcPr><w:tcW w:w="' + c.width +
            '" w:type="dxa"/></w:tcPr><w:p/></w:tc>';
        }
        return cellXml(ctx, c.el, c.width);
      });
      for (var i = cells.length; i < colTwips.length; i++) {
        xml.push('<w:tc><w:tcPr><w:tcW w:w="' + colTwips[i] +
          '" w:type="dxa"/></w:tcPr><w:p/></w:tc>');
      }
      return '<w:tr><w:trPr><w:cantSplit/></w:trPr>' + xml.join('') + '</w:tr>';
    }).join('');
    var out = tableFrameXml(ctx, el, rowsXml, colTwips, { shadeTable: true });
    var after = twips(px(style.marginBottom));
    if (true) {
      out += '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="' +
        Math.max(20, after) + '" w:lineRule="atLeast"/>' +
        '<w:rPr><w:sz w:val="2"/></w:rPr></w:pPr></w:p>';
    }
    return out;
  }

  /* A boxed block (comment note, critical banner, impression…)
     becomes a one-cell table so shading/borders/padding survive. */
  function boxedXml(ctx, el, widthTwips) {
    widthTwips = widthTwips || ctx.contentWidthTwips;
    var inner = blockXml(ctx, el, true,
      Math.max(600, widthTwips - twips(px(cs(ctx.win, el).paddingLeft) +
        px(cs(ctx.win, el).paddingRight))));
    if (!inner) inner = paraXml(ctx, el, { keepEmpty: true, before: 0, after: 0 });
    var style = cs(ctx.win, el);
    var out = tableFrameXml(ctx, el,
      '<w:tr><w:trPr><w:cantSplit/></w:trPr>' +
      cellXml(ctx, el, widthTwips, { inner: inner }) + '</w:tr>',
      [widthTwips], { shadeTable: true });
    var after = twips(px(style.marginBottom));
    if (true) {
      out += '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="' +
        Math.max(20, after) + '" w:lineRule="atLeast"/>' +
        '<w:rPr><w:sz w:val="2"/></w:rPr></w:pPr></w:p>';
    }
    return out;
  }

  var BLOCK_TAGS = {
    P: 1, DIV: 1, SECTION: 1, ARTICLE: 1, HEADER: 1, FOOTER: 1,
    H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
    UL: 1, OL: 1, TABLE: 1, BLOCKQUOTE: 1, HR: 1, PRE: 1, FIGURE: 1
  };

  function listXml(ctx, list) {
    var out = '';
    var index = 0;
    Array.prototype.forEach.call(list.children, function (li) {
      if (li.tagName !== 'LI' || !isVisible(ctx.win, li)) return;
      index += 1;
      var marker = list.tagName === 'OL' ? index + '.  ' : '•  ';
      var style = cs(ctx.win, li);
      var nested = Array.prototype.filter.call(li.children, function (c) {
        return c.tagName === 'UL' || c.tagName === 'OL';
      });
      var runs = runXml(ctx, marker, style) + inlineXml(ctx, li);
      out += paraXml(ctx, li, {
        runs: runs,
        before: 0,
        after: Math.min(80, twips(px(style.marginBottom)))
      });
      nested.forEach(function (n) { out += listXml(ctx, n); });
    });
    return out;
  }

  function blockXml(ctx, node, inCell, widthTwips) {
    widthTwips = widthTwips || ctx.contentWidthTwips;
    var out = '';
    var inlineBuffer = '';
    function flushInline() {
      if (inlineBuffer && node.tagName) {
        out += paraXml(ctx, node, {
          runs: inlineBuffer, before: 0, after: inCell ? 0 : 60
        });
      }
      inlineBuffer = '';
    }
    Array.prototype.forEach.call(node.childNodes, function (child) {
      if (child.nodeType === 3) {
        var t = child.textContent.replace(/\s+/g, ' ');
        if (t.trim() && node.tagName) {
          inlineBuffer += runXml(ctx, t, cs(ctx.win, node));
        }
        return;
      }
      if (child.nodeType !== 1) return;
      var tag = child.tagName;
      if (/^(SCRIPT|STYLE|BUTTON|INPUT|SELECT|TEXTAREA|IFRAME)$/.test(tag)) return;
      if (!isVisible(ctx.win, child)) return;
      /* Inline content stays on one Word line (result value + flag,
         label + value, rich-text emphasis…). */
      if (!BLOCK_TAGS[tag] && tag !== 'IMG' && tag.toLowerCase() !== 'svg' &&
          !/^(block|flex|grid|table|list-item)$/.test(
            String(cs(ctx.win, child).display || ''))) {
        var holder = { childNodes: [child], tagName: 'SPAN' };
        inlineBuffer += inlineXml(ctx, holder);
        return;
      }
      flushInline();
      if (tag === 'IMG' || tag.toLowerCase() === 'svg') {
        var imgRun = imageRunXml(ctx, child);
        if (imgRun) {
          out += paraXml(ctx, child, { runs: imgRun, before: 0, after: inCell ? 0 : 60 });
        }
        return;
      }
      if (tag === 'TABLE') { out += realTableXml(ctx, child, widthTwips); return; }
      if (tag === 'UL' || tag === 'OL') { out += listXml(ctx, child); return; }
      if (tag === 'HR') {
        out += '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" ' +
          'w:color="DFE3E8"/></w:pBdr><w:spacing w:after="80"/></w:pPr></w:p>';
        return;
      }
      if (tag === 'PRE') {
        var preStyle = cs(ctx.win, child);
        String(child.textContent || '').split(/\r?\n/).forEach(function (line) {
          out += paraXml(ctx, child, {
            runs: runXml(ctx, line, preStyle), before: 0, after: 0
          });
        });
        return;
      }
      var style = cs(ctx.win, child);
      var display = String(style.display || '');
      var hasBlockChild = Array.prototype.some.call(child.children, function (c) {
        if (!isVisible(ctx.win, c)) return false;
        if (BLOCK_TAGS[c.tagName]) return true;
        /* Label-over-value blocks (.f label{display:block} + span)
           must stack in Word exactly as printed. */
        return /^(block|flex|grid|table|list-item)$/.test(
          String(cs(ctx.win, c).display || ''));
      });
      /* Side-by-side layout → Word table with same proportions. */
      if ((display === 'flex' || display === 'inline-flex' ||
           display === 'grid' || display === 'inline-grid') &&
          child.children.length >= 2) {
        var layout = layoutTableXml(ctx, child, widthTwips);
        if (layout) { out += layout; return; }
      }
      if (/^H[1-6]$/.test(tag) || tag === 'P' || tag === 'BLOCKQUOTE' ||
          tag === 'FIGCAPTION') {
        out += paraXml(ctx, child, {
          boxed: hasBox(style) && (px(style.paddingLeft) > 0 || px(style.paddingTop) > 0)
        });
        return;
      }
      if (hasBlockChild) {
        if (hasBox(style) &&
            (px(style.paddingLeft) > 0 || px(style.paddingTop) > 0) &&
            !/^(panel-block|rep-sec|letterhead)$/.test(String(child.className || ''))) {
          out += boxedXml(ctx, child, widthTwips);
        } else {
          out += blockXml(ctx, child, inCell, widthTwips);
        }
        return;
      }
      /* Leaf block (label/value, note line, rich-text line…). */
      if (child.textContent.trim() || child.querySelector('img,svg')) {
        if (hasBox(style) &&
            (px(style.paddingLeft) > 0 || px(style.paddingTop) > 0)) {
          out += boxedXml(ctx, child, widthTwips);
        } else {
          out += paraXml(ctx, child, {});
        }
      }
    });
    flushInline();
    return out;
  }

  function docxBlobFromRendered(rendered, title) {
    var ctx = makeWordContext(rendered);
    return prepareImages(ctx).then(function () {
      var body = blockXml(ctx, rendered.body, false);
      if (!body) throw new Error('There is no report content to save.');
      var m = rendered.margins;
      var mmTwips = function (mm) { return Math.round(mm * 1440 / 25.4); };
      var enc = new TextEncoder();
      var documentXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<w:body>' + body +
        '<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter"/>' +
        '<w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="' + mmTwips(m.top) + '" w:right="' + mmTwips(m.right) +
        '" w:bottom="' + mmTwips(m.bottom) + '" w:left="' + mmTwips(m.left) +
        '" w:header="454" w:footer="454"/></w:sectPr>' +
        '</w:body></w:document>';
      var footerXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="0"/></w:pPr>' +
        '<w:r><w:rPr><w:rFonts w:ascii="Segoe UI" w:hAnsi="Segoe UI"/>' +
        '<w:color w:val="7D8A95"/><w:sz w:val="14"/></w:rPr>' +
        '<w:t xml:space="preserve">Page </w:t></w:r>' +
        '<w:fldSimple w:instr=" PAGE "><w:r><w:rPr><w:color w:val="7D8A95"/>' +
        '<w:sz w:val="14"/></w:rPr><w:t>1</w:t></w:r></w:fldSimple>' +
        '<w:r><w:rPr><w:color w:val="7D8A95"/><w:sz w:val="14"/></w:rPr>' +
        '<w:t xml:space="preserve"> of </w:t></w:r>' +
        '<w:fldSimple w:instr=" NUMPAGES "><w:r><w:rPr><w:color w:val="7D8A95"/>' +
        '<w:sz w:val="14"/></w:rPr><w:t>1</w:t></w:r></w:fldSimple>' +
        '</w:p></w:ftr>';
      var bodyStyle = cs(rendered.win, rendered.body);
      var stylesXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:docDefaults><w:rPrDefault><w:rPr>' +
        '<w:rFonts w:ascii="' + xesc(fontName(bodyStyle)) + '" w:hAnsi="' +
        xesc(fontName(bodyStyle)) + '"/>' +
        '<w:sz w:val="' + halfPoints(px(bodyStyle.fontSize) || 11) + '"/>' +
        '</w:rPr></w:rPrDefault>' +
        '<w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr></w:pPrDefault>' +
        '</w:docDefaults>' +
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
        '<w:name w:val="Normal"/></w:style>' +
        '<w:style w:type="table" w:default="1" w:styleId="TableNormal">' +
        '<w:name w:val="Normal Table"/><w:tblPr><w:tblCellMar>' +
        '<w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/>' +
        '<w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/>' +
        '</w:tblCellMar></w:tblPr></w:style>' +
        '</w:styles>';
      var contentTypes =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Default Extension="png" ContentType="image/png"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
        '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' +
        '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
        '</Types>';
      var rels =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
        '</Relationships>';
      var docRels =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>' +
        ctx.media.map(function (entry) {
          return '<Relationship Id="' + entry.id +
            '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="' +
            entry.name.replace(/^word\//, '') + '"/>';
        }).join('') +
        '</Relationships>';
      var core =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
        'xmlns:dc="http://purl.org/dc/elements/1.1/">' +
        '<dc:title>' + xesc(title || 'Report') + '</dc:title>' +
        '<dc:creator></dc:creator></cp:coreProperties>';
      var files = [
        { name: '[Content_Types].xml', data: enc.encode(contentTypes) },
        { name: '_rels/.rels', data: enc.encode(rels) },
        { name: 'word/document.xml', data: enc.encode(documentXml) },
        { name: 'word/styles.xml', data: enc.encode(stylesXml) },
        { name: 'word/footer1.xml', data: enc.encode(footerXml) },
        { name: 'word/_rels/document.xml.rels', data: enc.encode(docRels) },
        { name: 'docProps/core.xml', data: enc.encode(core) }
      ].concat(ctx.media.map(function (entry) {
        return { name: entry.name, data: entry.data };
      }));
      return zipStore(files);
    });
  }

  function saveWord(html, filename) {
    var name = safeFilename(filename, 'docx');
    toast('Making print-matched Word file…', 'info');
    return renderPrintLayout(html).then(function (rendered) {
      return docxBlobFromRendered(rendered, name.replace(/\.docx$/i, ''))
        .then(function (blob) {
          rendered.cleanup();
          downloadBlob(blob, name);
          toast('Saved as Word (looks like printing): ' + name, 'success');
          return true;
        }, function (err) {
          rendered.cleanup();
          throw err;
        });
    }).catch(function (err) {
      toast('Could not save Word file: ' + (err && err.message ? err.message : err), 'error');
      return false;
    });
  }

  function saveCurrent(kind) {
    var html = window.__lcReportHtml ||
      (window.__lcReport && window.__lcReport.html);
    var filename = window.__lcReportFilename ||
      (window.__lcReport && window.__lcReport.filename) ||
      document.title || 'Report';
    if (!html) {
      toast('This preview has no report to save.', 'warning');
      return Promise.resolve(false);
    }
    return kind === 'word' ? saveWord(html, filename) : savePdf(html, filename);
  }

  window.lcReportSave = {
    savePdf: savePdf,
    saveWord: saveWord,
    saveCurrent: saveCurrent,
    safeFilename: safeFilename,
    /* Exposed for verification tests. */
    _renderPrintLayout: renderPrintLayout,
    _pageMargins: pageMargins,
    _crc32: crc32
  };
  window.lcSaveReportPdf = savePdf;
  window.lcSaveReportWord = saveWord;
})();
