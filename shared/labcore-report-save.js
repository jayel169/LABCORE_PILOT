/* labcore-report-save.js — Save a finished report as PDF or Word.
 *
 * v8.9.32 (Jacob: "Save as PDF and Save as Word" wherever reports
 * are printed/previewed).
 *
 * - PDF: a real A4 .pdf file generated in the browser from the exact
 *   facility-branded one-patient report content; nothing is uploaded.
 * - Word: a real editable .docx (Office Open XML) built in the
 *   browser — headings, paragraphs, tables, lists, bold/italic/
 *   underline, comments, flags, amended originals and rich imaging
 *   text are carried over as editable Word content.
 * - One patient only: callers pass the already-built one-patient
 *   report HTML; this module never merges patients.
 * - No patient data is written to localStorage/sessionStorage.
 *   Files are generated in memory and downloaded immediately.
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

  /* Parse a full report document (or a body fragment) once. */
  function parseReport(html) {
    var doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    return doc;
  }

  function stripUnsafe(root) {
    Array.prototype.slice.call(
      root.querySelectorAll('script, iframe, object, embed, form, link, meta, base')
    ).forEach(function (n) { n.remove(); });
    Array.prototype.slice.call(root.querySelectorAll('*')).forEach(function (n) {
      Array.prototype.slice.call(n.attributes || []).forEach(function (a) {
        var name = a.name.toLowerCase();
        if (name.indexOf('on') === 0) n.removeAttribute(a.name);
        if ((name === 'href' || name === 'src') &&
            /^\s*(javascript|vbscript|data:text\/html)/i.test(a.value)) {
          n.removeAttribute(a.name);
        }
      });
    });
    Array.prototype.slice.call(root.querySelectorAll('.no-print')).forEach(function (n) {
      n.remove();
    });
    return root;
  }

  /* ---------------- PDF ---------------- */

  var html2pdfPromise = null;
  function loadHtml2Pdf() {
    if (window.html2pdf) return Promise.resolve(window.html2pdf);
    if (html2pdfPromise) return html2pdfPromise;
    html2pdfPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      /* Resolve beside this script so print-preview windows and
         sub-path deployments find the local bundle. */
      var here = '';
      try {
        var scripts = document.getElementsByTagName('script');
        for (var i = scripts.length - 1; i >= 0; i--) {
          if (/labcore-report-save\.js/.test(scripts[i].src || '')) {
            here = scripts[i].src.replace(/labcore-report-save\.js.*$/, '');
            break;
          }
        }
      } catch (e) {}
      s.src = (here || 'shared/') + 'vendor/html2pdf.bundle.min.js';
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

  function pdfEscape(t) {
    return String(t == null ? '' : t)
      .replace(/[^\x20-\x7E]/g, function (c) {
        return ({ '₵':'GHS ','—':'-','–':'-','‘':"'",'’':"'",'“':'"','”':'"','•':'-','×':'x','≤':'<=','≥':'>=','µ':'u' })[c] || '';
      })
      .replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  }
  function reportTextLines(html) {
    var doc = parseReport(html); stripUnsafe(doc.body);
    var lines = [];
    function push(text, size, bold) {
      text = String(text || '').replace(/\s+/g, ' ').trim();
      if (!text) return;
      var max = size >= 15 ? 62 : size >= 12 ? 78 : 96;
      while (text.length > max) {
        var cut = text.lastIndexOf(' ', max);
        if (cut < 30) cut = max;
        lines.push({ text: text.slice(0, cut), size: size, bold: !!bold });
        text = text.slice(cut).trim();
      }
      lines.push({ text: text, size: size, bold: !!bold });
    }
    Array.prototype.forEach.call(doc.body.querySelectorAll('h1,h2,h3,h4,p,li,tr,div'), function (el) {
      if (el.tagName === 'TR') {
        var cells = Array.prototype.map.call(el.querySelectorAll('th,td'), function (c) {
          return c.textContent.replace(/\s+/g, ' ').trim();
        }).filter(Boolean);
        if (cells.length) push(cells.join('  |  '), 9, el.querySelector('th') != null);
      } else if (el.tagName === 'DIV' &&
          (el.closest('table') || el.querySelector('h1,h2,h3,h4,p,li,table,div'))) {
        /* container div: its leaf children are emitted separately */
      } else if (!el.closest('table')) {
        push(el.textContent, el.tagName === 'H1' ? 16 : el.tagName === 'H2' ? 13 :
          el.tagName === 'H3' || el.tagName === 'H4' ? 11 : 10,
          /^H/.test(el.tagName));
      }
    });
    if (!lines.length) push(doc.body.textContent, 10, false);
    return lines;
  }
  function buildPdfBlob(html) {
    var lines = reportTextLines(html);
    var pages = []; var cur = []; var y = 790;
    lines.forEach(function (l) {
      var h = l.size + 5;
      if (y - h < 48) { pages.push(cur); cur = []; y = 790; }
      cur.push({ text: l.text, size: l.size, bold: l.bold, y: y }); y -= h;
    });
    pages.push(cur);
    var objects = [];
    function addObj(body) { objects.push(body); return objects.length; }
    var fontReg = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    var fontBold = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    var pageIds = [];
    pages.forEach(function (pageLines, idx) {
      var stream = pageLines.map(function (l) {
        return 'BT /' + (l.bold ? 'F2' : 'F1') + ' ' + l.size + ' Tf 42 ' + l.y +
          ' Td (' + pdfEscape(l.text) + ') Tj ET';
      }).join('\n') +
        '\nBT /F1 8 Tf 42 30 Td (Page ' + (idx + 1) + ' of ' + pages.length + ') Tj ET';
      var contentId = addObj('<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream');
      pageIds.push(addObj('<< /Type /Page /Parent PAGES_REF /MediaBox [0 0 595 842] ' +
        '/Resources << /Font << /F1 ' + fontReg + ' 0 R /F2 ' + fontBold + ' 0 R >> >> ' +
        '/Contents ' + contentId + ' 0 R >>'));
    });
    var pagesId = addObj('<< /Type /Pages /Kids [' +
      pageIds.map(function (id) { return id + ' 0 R'; }).join(' ') +
      '] /Count ' + pageIds.length + ' >>');
    var catalogId = addObj('<< /Type /Catalog /Pages ' + pagesId + ' 0 R >>');
    var out = '%PDF-1.4\n'; var offsets = [0];
    objects.forEach(function (body, i) {
      offsets.push(out.length);
      out += (i + 1) + ' 0 obj\n' + body.replace('PAGES_REF', pagesId + ' 0 R') + '\nendobj\n';
    });
    var xref = out.length;
    out += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
    for (var i = 1; i <= objects.length; i++) {
      out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    }
    out += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root ' + catalogId +
      ' 0 R >>\nstartxref\n' + xref + '\n%%EOF';
    return new Blob([out], { type: 'application/pdf' });
  }
  function savePdf(html, filename) {
    var name = safeFilename(filename, 'pdf');
    try {
      downloadBlob(buildPdfBlob(html), name);
      toast('Saved as PDF: ' + name, 'success');
      return Promise.resolve(true);
    } catch (err) {
      toast('Could not save PDF: ' + (err && err.message ? err.message : err), 'error');
      return Promise.resolve(false);
    }
  }

  /* ---------------- Word (.docx) ----------------
     Minimal Office Open XML writer: stored (uncompressed) ZIP
     entries, which Word/LibreOffice/Google Docs all open. No
     external library, no upload. */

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
    /* files: [{name, data:Uint8Array}] → Blob (application/zip) */
    var enc = new TextEncoder();
    var chunks = [];
    var central = [];
    var offset = 0;
    files.forEach(function (f) {
      var nameBytes = enc.encode(f.name);
      var crc = crc32(f.data);
      var local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);          // version needed
      local.setUint16(6, 0x0800, true);      // UTF-8 names
      local.setUint16(8, 0, true);           // stored
      local.setUint16(10, 0, true);          // time
      local.setUint16(12, 0x21, true);       // date 1980-01-01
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
      /* XML 1.0 cannot carry most control characters. */
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  }

  function runXml(text, fmt) {
    if (!text) return '';
    var rPr = '';
    if (fmt.bold) rPr += '<w:b/>';
    if (fmt.italic) rPr += '<w:i/>';
    if (fmt.underline) rPr += '<w:u w:val="single"/>';
    if (fmt.strike) rPr += '<w:strike/>';
    if (fmt.size) rPr += '<w:sz w:val="' + fmt.size + '"/>';
    if (fmt.color) rPr += '<w:color w:val="' + fmt.color + '"/>';
    return '<w:r>' + (rPr ? '<w:rPr>' + rPr + '</w:rPr>' : '') +
      '<w:t xml:space="preserve">' + xesc(text) + '</w:t></w:r>';
  }

  /* Inline content → Word runs, keeping emphasis. */
  function inlineXml(node, fmt) {
    var out = '';
    Array.prototype.forEach.call(node.childNodes, function (child) {
      if (child.nodeType === 3) {
        out += runXml(child.textContent.replace(/\s+/g, ' '), fmt);
        return;
      }
      if (child.nodeType !== 1) return;
      var tag = child.tagName;
      if (tag === 'BR') { out += '<w:r><w:br/></w:r>'; return; }
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IMG' || tag === 'SVG') return;
      var next = Object.assign({}, fmt);
      if (tag === 'STRONG' || tag === 'B' || tag === 'TH') next.bold = true;
      if (tag === 'EM' || tag === 'I') next.italic = true;
      if (tag === 'U') next.underline = true;
      if (tag === 'S' || tag === 'DEL' || tag === 'STRIKE') next.strike = true;
      var cls = String(child.className || '');
      if (/\bflag\b/.test(cls)) { next.bold = true; }
      if (/flag-(A|LL|HH|critical)/.test(cls)) next.color = 'B3261E';
      else if (/flag-(L|H)\b/.test(cls)) next.color = '9A5B00';
      else if (/flag-N/.test(cls)) next.color = '23714C';
      out += inlineXml(child, next);
    });
    return out;
  }

  function paraXml(node, opts) {
    opts = opts || {};
    var runs = inlineXml(node, opts.fmt || {});
    if (!runs && !opts.keepEmpty) return '';
    var pPr = '';
    if (opts.style) pPr += '<w:pStyle w:val="' + opts.style + '"/>';
    if (opts.align) pPr += '<w:jc w:val="' + opts.align + '"/>';
    pPr += '<w:spacing w:after="' + (opts.after == null ? 80 : opts.after) + '"/>';
    return '<w:p><w:pPr>' + pPr + '</w:pPr>' + runs + '</w:p>';
  }

  function tableXml(table) {
    var rows = Array.prototype.slice.call(table.querySelectorAll(':scope > thead > tr, :scope > tbody > tr, :scope > tr'));
    if (!rows.length) rows = Array.prototype.slice.call(table.querySelectorAll('tr'));
    if (!rows.length) return '';
    var cols = 0;
    rows.forEach(function (r) {
      var n = 0;
      Array.prototype.forEach.call(r.children, function (c) {
        n += Math.max(1, parseInt(c.getAttribute('colspan') || '1', 10) || 1);
      });
      cols = Math.max(cols, n);
    });
    var width = Math.floor(9360 / Math.max(1, cols)); // twips, A4 text width
    var out = '<w:tbl><w:tblPr><w:tblW w:w="9360" w:type="dxa"/>' +
      '<w:tblBorders>' +
      ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(function (b) {
        return '<w:' + b + ' w:val="single" w:sz="4" w:color="DFE3E8"/>';
      }).join('') +
      '</w:tblBorders></w:tblPr>';
    rows.forEach(function (r) {
      out += '<w:tr>';
      Array.prototype.forEach.call(r.children, function (c) {
        if (c.tagName !== 'TD' && c.tagName !== 'TH') return;
        var span = Math.max(1, parseInt(c.getAttribute('colspan') || '1', 10) || 1);
        var shade = c.tagName === 'TH'
          ? '<w:shd w:fill="F5F7FA"/>' : '';
        var cellParas = blockXml(c, true);
        if (!cellParas) cellParas = paraXml(c, { keepEmpty: true, after: 0 });
        out += '<w:tc><w:tcPr><w:tcW w:w="' + (width * span) + '" w:type="dxa"/>' +
          (span > 1 ? '<w:gridSpan w:val="' + span + '"/>' : '') + shade +
          '</w:tcPr>' + cellParas + '</w:tc>';
      });
      out += '</w:tr>';
    });
    return out + '</w:tbl>' + paraXml(document.createElement('p'), { keepEmpty: true, after: 40 });
  }

  var BLOCK_TAGS = {
    P: 1, DIV: 1, SECTION: 1, ARTICLE: 1, HEADER: 1, FOOTER: 1,
    H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
    UL: 1, OL: 1, TABLE: 1, BLOCKQUOTE: 1, HR: 1, PRE: 1
  };

  function blockXml(node, inCell) {
    var out = '';
    Array.prototype.forEach.call(node.childNodes, function (child) {
      if (child.nodeType === 3) {
        var t = child.textContent.replace(/\s+/g, ' ').trim();
        if (t) out += '<w:p><w:pPr><w:spacing w:after="80"/></w:pPr>' + runXml(t, {}) + '</w:p>';
        return;
      }
      if (child.nodeType !== 1) return;
      var tag = child.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IMG' || tag === 'SVG' ||
          tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (String(child.className || '').indexOf('no-print') !== -1) return;

      if (tag === 'TABLE') { out += tableXml(child); return; }
      if (tag === 'UL' || tag === 'OL') {
        Array.prototype.forEach.call(child.children, function (li, i) {
          if (li.tagName !== 'LI') return;
          var marker = tag === 'OL' ? (i + 1) + '. ' : '• ';
          out += '<w:p><w:pPr><w:ind w:left="360" w:hanging="180"/>' +
            '<w:spacing w:after="40"/></w:pPr>' + runXml(marker, {}) +
            inlineXml(li, {}) + '</w:p>';
        });
        return;
      }
      if (/^H[1-6]$/.test(tag)) {
        var level = Math.min(3, Number(tag[1]));
        out += paraXml(child, { style: 'Heading' + level, after: 100 });
        return;
      }
      if (tag === 'HR') {
        out += '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:color="DFE3E8"/></w:pBdr></w:pPr></w:p>';
        return;
      }
      if (tag === 'PRE') {
        String(child.textContent || '').split(/\r?\n/).forEach(function (line) {
          out += '<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>' + runXml(line, {}) + '</w:p>';
        });
        return;
      }
      if (tag === 'P' || tag === 'BLOCKQUOTE') {
        out += paraXml(child, { after: inCell ? 0 : 80 });
        return;
      }
      /* Containers (letterhead, patient card, panel blocks, rich
         report sections…): walk through so every text block,
         comment, flag and amended original is kept, in order. */
      var hasBlockChild = Array.prototype.some.call(child.children, function (c) {
        return BLOCK_TAGS[c.tagName];
      });
      if (hasBlockChild) {
        out += blockXml(child, inCell);
      } else {
        var text = child.textContent.replace(/\s+/g, ' ').trim();
        if (text) {
          var cls = String(child.className || '');
          var fmt = {};
          if (/pt-name|pn\b|doc-title|panel-head|letterhead/.test(cls)) fmt.bold = true;
          out += paraXml(child, { after: inCell ? 0 : 60, fmt: fmt });
        }
      }
    });
    return out;
  }

  function docxBlob(html, title) {
    var doc = parseReport(html);
    stripUnsafe(doc.body);
    var body = blockXml(doc.body, false);
    if (!body) throw new Error('There is no report content to save.');

    var enc = new TextEncoder();
    var documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body>' + body +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
      '<w:pgMar w:top="794" w:right="794" w:bottom="907" w:left="794" ' +
      'w:header="454" w:footer="454"/></w:sectPr>' +
      '</w:body></w:document>';
    var stylesXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:docDefaults><w:rPrDefault><w:rPr>' +
      '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>' +
      '<w:sz w:val="22"/><w:szCs w:val="22"/>' +
      '</w:rPr></w:rPrDefault></w:docDefaults>' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
      '<w:name w:val="Normal"/></w:style>' +
      [1, 2, 3].map(function (n) {
        var sizes = { 1: 36, 2: 30, 3: 26 };
        return '<w:style w:type="paragraph" w:styleId="Heading' + n + '">' +
          '<w:name w:val="heading ' + n + '"/><w:basedOn w:val="Normal"/>' +
          '<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/></w:pPr>' +
          '<w:rPr><w:b/><w:sz w:val="' + sizes[n] + '"/></w:rPr></w:style>';
      }).join('') +
      '</w:styles>';
    var contentTypes =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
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
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
    var core =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/">' +
      '<dc:title>' + xesc(title || 'Report') + '</dc:title>' +
      '<dc:creator></dc:creator></cp:coreProperties>';

    return zipStore([
      { name: '[Content_Types].xml', data: enc.encode(contentTypes) },
      { name: '_rels/.rels', data: enc.encode(rels) },
      { name: 'word/document.xml', data: enc.encode(documentXml) },
      { name: 'word/styles.xml', data: enc.encode(stylesXml) },
      { name: 'word/_rels/document.xml.rels', data: enc.encode(docRels) },
      { name: 'docProps/core.xml', data: enc.encode(core) }
    ]);
  }

  function saveWord(html, filename) {
    var name = safeFilename(filename, 'docx');
    try {
      var blob = docxBlob(html, name.replace(/\.docx$/i, ''));
      downloadBlob(blob, name);
      toast('Saved as Word: ' + name, 'success');
      return Promise.resolve(true);
    } catch (err) {
      toast('Could not save Word file: ' + (err && err.message ? err.message : err), 'error');
      return Promise.resolve(false);
    }
  }

  /* Save the report currently shown in a print-preview window.
     The preview window carries its one-patient HTML on
     window.__lcReportHtml / __lcReportFilename (set by the print
     module); nothing is persisted. */
  function saveCurrent(kind) {
    var html = window.__lcReportHtml;
    var filename = window.__lcReportFilename || document.title || 'Report';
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
    _docxBlob: docxBlob,
    _crc32: crc32
  };
  window.lcSaveReportPdf = savePdf;
  window.lcSaveReportWord = saveWord;
})();
