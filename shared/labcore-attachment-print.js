// LabCore attachment printing (v8.9.49, Jacob: "every document we
// upload in the result section can be printed?").
// PDF / image / text / CSV / DOCX open an authenticated print preview
// in a new tab with a Print button. Legacy DOC and spreadsheets get a
// clear Open/Download-then-print path — never a dead button.
// Originals are never modified; no public file URL is created.
(function () {
  'use strict';
  if (window.__lcAttachmentPrint) return;
  window.__lcAttachmentPrint = true;

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function extOf(name, type) {
    var m = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
    if (m) return m[1];
    if (/pdf/.test(type || '')) return 'pdf';
    if (/wordprocessingml/.test(type || '')) return 'docx';
    if (/msword/.test(type || '')) return 'doc';
    if (/^image\//.test(type || '')) return 'image';
    if (/text\/plain/.test(type || '')) return 'txt';
    if (/csv/.test(type || '')) return 'csv';
    return '';
  }
  function kindOf(name, type) {
    var ext = extOf(name, type);
    if (ext === 'pdf') return 'pdf';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'image'].indexOf(ext) !== -1 ||
        /^image\//.test(type || '')) return 'image';
    if (ext === 'docx') return 'docx';
    if (ext === 'doc') return 'doc';
    if (ext === 'txt' || ext === 'log') return 'text';
    if (ext === 'csv') return 'csv';
    if (['xls', 'xlsx', 'ods'].indexOf(ext) !== -1) return 'sheet';
    if (ext === 'dcm' || ext === 'dicom') return 'dicom';
    return 'other';
  }
  window.lcAttachmentKind = kindOf;
  window.lcAttachmentPrintLabel = function (name, type) {
    var k = kindOf(name, type);
    return (k === 'doc' || k === 'sheet' || k === 'other')
      ? 'Open / Download to print' : 'Print';
  };

  function shell(win, name, kind) {
    win.document.open();
    win.document.write(
      '<!doctype html><html><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>' + esc(name) + '</title><style>' +
      'body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#eef2f0;color:#1c2b28}' +
      '.bar{position:sticky;top:0;display:flex;flex-wrap:wrap;gap:10px;align-items:center;' +
      'padding:12px 16px;background:#fff;border-bottom:1px solid #d8e2de;z-index:5}' +
      '.bar strong{flex:1;min-width:180px;overflow-wrap:anywhere}' +
      '.bar button,.bar a{height:42px;padding:0 18px;border-radius:9px;border:1px solid #cfd8d3;' +
      'background:#fff;color:#1c2b28;font:700 14px inherit;cursor:pointer;display:inline-flex;align-items:center;text-decoration:none}' +
      '.bar .primary{background:#0E6B61;border-color:#0E6B61;color:#fff}' +
      '.page{background:#fff;max-width:820px;margin:18px auto;padding:28px;box-shadow:0 2px 14px rgba(0,0,0,.12);' +
      'line-height:1.6;overflow-wrap:anywhere}' +
      '.page img{max-width:100%;height:auto;display:block;margin:auto}' +
      'pre{white-space:pre-wrap;font:13px/1.6 ui-monospace,monospace}' +
      'table{border-collapse:collapse;width:100%}td,th{border:1px solid #d8e2de;padding:6px 8px;text-align:left}' +
      'iframe{width:100%;height:calc(100dvh - 67px);border:0;display:block;background:#fff}' +
      '@media print{.bar{display:none!important}body{background:#fff}.page{box-shadow:none;margin:0;max-width:none;padding:0}' +
      'iframe{height:auto}}' +
      '</style></head><body>' +
      '<div class="bar"><strong>' + esc(name) + '</strong>' +
      '<span style="font-size:12px;color:#667085">' + esc(kind.toUpperCase()) + ' attachment</span>' +
      '<a id="dl" href="#" download="' + esc(name) + '">Download original</a>' +
      '<button type="button" class="primary" id="printBtn">Print</button></div>' +
      '<div id="host"><div class="page">Loading document…</div></div>' +
      '</body></html>');
    win.document.close();
    win.document.getElementById('printBtn').addEventListener('click', function () { win.print(); });
    return win.document.getElementById('host');
  }

  async function blobOf(opts) {
    if (opts.blob) return opts.blob;
    if (opts.dataUrl) {
      var comma = opts.dataUrl.indexOf(',');
      var meta = opts.dataUrl.slice(0, comma);
      var mime = (meta.match(/^data:([^;]+)/) || [])[1] || opts.type || 'application/octet-stream';
      var binary = atob(opts.dataUrl.slice(comma + 1));
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Blob([bytes], { type: mime });
    }
    if (opts.url) {
      var r = await fetch(opts.url, { credentials: 'same-origin' });
      if (!r.ok) throw new Error('Could not load the document (HTTP ' + r.status + ').');
      return r.blob();
    }
    throw new Error('No document was supplied.');
  }

  /* Minimal DOCX reader: unzip word/document.xml (stored/deflate via
     DecompressionStream) and render paragraphs + tables as text.
     Formatting is simplified; the original file stays downloadable. */
  async function docxHtml(blob) {
    var buf = new Uint8Array(await blob.arrayBuffer());
    var view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    var entries = {};
    var i = 0;
    while (i + 30 <= buf.length) {
      var sig = view.getUint32(i, true);
      if (sig !== 0x04034b50) break;
      var method = view.getUint16(i + 8, true);
      var compSize = view.getUint32(i + 18, true);
      var nameLen = view.getUint16(i + 26, true);
      var extraLen = view.getUint16(i + 28, true);
      var name = new TextDecoder().decode(buf.slice(i + 30, i + 30 + nameLen));
      var dataStart = i + 30 + nameLen + extraLen;
      entries[name] = { method: method, data: buf.slice(dataStart, dataStart + compSize) };
      i = dataStart + compSize;
    }
    var entry = entries['word/document.xml'];
    if (!entry) throw new Error('This Word file could not be read for preview.');
    var xmlBytes = entry.data;
    if (entry.method === 8) {
      var stream = new Blob([entry.data]).stream()
        .pipeThrough(new DecompressionStream('deflate-raw'));
      xmlBytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    var xml = new TextDecoder().decode(xmlBytes);
    var doc = new DOMParser().parseFromString(xml, 'text/xml');
    function textOf(node) {
      var out = '';
      node.childNodes.forEach(function (n) {
        if (n.localName === 't') out += n.textContent;
        else if (n.localName === 'tab') out += '\t';
        else if (n.localName === 'br') out += '\n';
        else if (n.childNodes) out += textOf(n);
      });
      return out;
    }
    var html = '';
    var body = doc.getElementsByTagNameNS('*', 'body')[0];
    if (!body) throw new Error('This Word file has no readable body.');
    Array.prototype.forEach.call(body.children, function (node) {
      if (node.localName === 'p') {
        var t = textOf(node).trim();
        if (t) html += '<p>' + esc(t) + '</p>';
      } else if (node.localName === 'tbl') {
        html += '<table>';
        Array.prototype.forEach.call(node.getElementsByTagNameNS('*', 'tr'), function (tr) {
          html += '<tr>';
          Array.prototype.forEach.call(tr.children, function (tc) {
            if (tc.localName === 'tc') html += '<td>' + esc(textOf(tc).trim()) + '</td>';
          });
          html += '</tr>';
        });
        html += '</table>';
      }
    });
    return html || '<p>(No readable text in this document.)</p>';
  }

  function csvHtml(text) {
    var rows = text.split(/\r?\n/).filter(function (r) { return r.trim(); }).slice(0, 500);
    return '<table>' + rows.map(function (r) {
      return '<tr>' + r.split(',').map(function (c) {
        return '<td>' + esc(c.replace(/^"|"$/g, '')) + '</td>';
      }).join('') + '</tr>';
    }).join('') + '</table>';
  }

  /* opts: {name, type, dataUrl | blob | url} — url must be an
     authenticated same-origin endpoint; it is fetched with the
     session cookie, never exposed as a public link. */
  window.lcPrintAttachment = async function (opts) {
    opts = opts || {};
    var name = opts.name || 'Attachment';
    var kind = kindOf(name, opts.type);
    var win = window.open('', '_blank');
    if (!win) {
      if (window.lcToast) window.lcToast('Popup blocked — allow popups to print the attachment.', 'warning');
      return false;
    }
    var host = shell(win, name, kind);
    try {
      var blob = await blobOf(opts);
      var objectUrl = URL.createObjectURL(blob);
      var dl = win.document.getElementById('dl');
      if (dl) dl.href = objectUrl;
      if (kind === 'pdf') {
        host.innerHTML = '<iframe title="' + esc(name) + '" src="' + objectUrl + '"></iframe>' +
          '<div class="page" style="margin-top:0">If the PDF preview is blank on this device, ' +
          'use <strong>Download original</strong> above, open it, then print from there.</div>';
      } else if (kind === 'image') {
        host.innerHTML = '<div class="page"><img alt="' + esc(name) + '" src="' + objectUrl + '"></div>';
      } else if (kind === 'docx') {
        host.innerHTML = '<div class="page">' + await docxHtml(blob) +
          '<hr><p style="font-size:12px;color:#667085">Print preview of the uploaded Word document. ' +
          'Formatting is simplified — Download original for the exact file.</p></div>';
      } else if (kind === 'text') {
        host.innerHTML = '<div class="page"><pre>' + esc(await blob.text()) + '</pre></div>';
      } else if (kind === 'csv') {
        host.innerHTML = '<div class="page">' + csvHtml(await blob.text()) + '</div>';
      } else {
        host.innerHTML = '<div class="page"><h2 style="margin-top:0">Open this file to print it</h2>' +
          '<p>' + esc(name) + ' is a ' + esc(kind === 'doc' ? 'legacy Word (.doc)' :
            kind === 'sheet' ? 'spreadsheet' : kind === 'dicom' ? 'DICOM' : 'document') +
          ' file, so LabCore cannot render an exact print preview in the browser.</p>' +
          '<p>Click <strong>Download original</strong> above, open it in ' +
          (kind === 'sheet' ? 'Excel / Sheets' : kind === 'dicom' ? 'the DICOM viewer' : 'Word') +
          ', then print from there. The original file is unchanged.</p></div>';
        var btn = win.document.getElementById('printBtn');
        if (btn) btn.style.display = 'none';
      }
      if (window.lcAudit) {
        try {
          window.lcAudit('attachment.print_preview', {
            entity: 'attachment', note: name + ' (' + kind + ')'
          });
        } catch (e) {}
      }
      return true;
    } catch (err) {
      host.innerHTML = '<div class="page"><h2 style="margin-top:0">Could not open this document</h2>' +
        '<p>' + esc(err.message || err) + '</p>' +
        '<p>Nothing was printed. Try Download original, or ask an administrator if it keeps failing.</p></div>';
      return false;
    }
  };

  /* Imaging file helper: authenticated endpoint, print audit flag. */
  window.lcPrintImagingFile = function (studyId, file) {
    var fileId = file.fileId || file.id;
    return window.lcPrintAttachment({
      name: file.filename || file.originalName || 'Imaging file',
      type: file.mimeType || file.mime_type || '',
      url: '/api/imaging/studies/' + encodeURIComponent(studyId) +
        '/files/' + encodeURIComponent(fileId) + '?print=1'
    });
  };

  window.lcDownloadImagingFile = async function (studyId, file) {
    var fileId = file.fileId || file.id;
    var r = await fetch('/api/imaging/studies/' + encodeURIComponent(studyId) +
      '/files/' + encodeURIComponent(fileId), { credentials: 'same-origin' });
    if (!r.ok) throw new Error('Download failed (HTTP ' + r.status + ').');
    var blob = await r.blob();
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = file.filename || file.originalName || 'attachment';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  };

  /* Render Print + Download buttons for a file list and bind them.
     files: imaging file rows; studyId: owning study. */
  window.lcAttachmentButtonsHtml = function (file, index) {
    var label = window.lcAttachmentPrintLabel(
      file.filename || file.originalName, file.mimeType || file.mime_type);
    return '<span style="display:inline-flex;gap:6px;flex-wrap:wrap;margin-left:8px">' +
      '<button type="button" class="btn btn-sm lc-btn lc-btn--sm" data-lc-print-file="' + index + '">' +
        esc(label) + '</button>' +
      '<button type="button" class="btn btn-sm lc-btn lc-btn--sm" data-lc-download-file="' + index +
        '">Download</button></span>';
  };
  window.lcBindAttachmentButtons = function (root, studyId, files) {
    if (!root) return;
    root.querySelectorAll('[data-lc-print-file]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        window.lcPrintImagingFile(studyId, files[Number(btn.getAttribute('data-lc-print-file'))]);
      });
    });
    root.querySelectorAll('[data-lc-download-file]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        window.lcDownloadImagingFile(studyId, files[Number(btn.getAttribute('data-lc-download-file'))])
          .catch(function (e) { if (window.lcToast) window.lcToast(e.message, 'error'); });
      });
    });
  };
})();
