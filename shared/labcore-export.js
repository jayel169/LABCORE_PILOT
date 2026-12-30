/* shared/labcore-export.js — v8.9.12 unified Export (PDF / Excel / CSV)
 *
 * One "Export" button opens a small format menu. Callers supply ONLY the
 * rows/columns that are currently filtered on screen — this helper never
 * scrapes the whole page:
 *
 *   <button onclick="exportThing(event)">Export</button>
 *   function exportThing(event) {
 *     window.lcExportMenu(event, function () {
 *       return {
 *         title: 'Income',                       // heading on the PDF
 *         filename: 'income-2026-12-01-to-2026-12-27', // no extension
 *         subtitle: 'Period: … · Status: paid',  // filters line (PDF/Excel)
 *         columns: ['Date', 'Patient', 'Amount'],// or [{key,label}, …]
 *         rows: [ ['2026-12-01', '…', 50], … ]   // arrays or objects
 *       };
 *     });
 *   }
 *
 * The supplier may instead return { sheets: [{name, columns, rows}, …] }
 * for multi-table exports, may be async (fetch first, then return data),
 * or may accept the chosen format — supplier(format) — and do the export
 * itself (server-generated exports), returning nothing.
 *
 * Formats:
 *   PDF   — print window containing only the supplied table(s), with
 *           title, filters line and row count. Save as PDF from print.
 *   Excel — real .xlsx via the vendored SheetJS (lazy-loaded on first
 *           use if the page did not load it). If the library cannot be
 *           loaded, a CSV is downloaded instead and the user is told.
 *   CSV   — UTF-8 with BOM, quoted/escaped, formula-injection safe.
 */
(function () {
  'use strict';
  if (window.lcExportMenu) return;

  var scriptEl = document.currentScript;
  var baseDir = scriptEl && scriptEl.src
    ? scriptEl.src.replace(/[^/]*$/, '')
    : 'shared/';

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function toast(msg, kind) {
    if (window.lcToast) window.lcToast(msg, kind || 'info');
    else if (kind === 'warning' || kind === 'error') window.alert(msg);
  }
  function cellText(v) {
    if (v == null) return '';
    if (v instanceof Date) return isNaN(v) ? '' : v.toISOString().slice(0, 19).replace('T', ' ');
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    if (typeof v === 'object') {
      try { return JSON.stringify(v); } catch (e) { return String(v); }
    }
    return v; // keep numbers numeric for Excel
  }
  function csvCell(v) {
    if (window.lcCsvCell) return window.lcCsvCell(cellText(v));
    var s = String(cellText(v));
    if (/^[\s]*[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }
  function safeFilename(name, fallback) {
    var s = String(name || fallback || 'labcore-export')
      .replace(/\.(pdf|xlsx|xls|csv|doc)$/i, '')
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    return s || 'labcore-export';
  }
  function sheetName(name, used) {
    var s = String(name || 'Sheet').replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || 'Sheet';
    var base = s, n = 2;
    while (used[s.toLowerCase()]) { s = base.slice(0, 28) + ' ' + (n++); }
    used[s.toLowerCase()] = true;
    return s;
  }

  /* Normalise caller data into [{name, columns:[labels], rows:[[cells]]}] */
  function normalizeSheets(data) {
    if (!data) return [];
    var raw = Array.isArray(data.sheets) && data.sheets.length
      ? data.sheets
      : [{ name: data.sheetName || data.title || 'Export', columns: data.columns, rows: data.rows }];
    return raw.map(function (sheet) {
      var rows = Array.isArray(sheet.rows) ? sheet.rows : [];
      var cols = sheet.columns;
      if (!cols || !cols.length) {
        cols = [];
        rows.forEach(function (r) {
          if (r && typeof r === 'object' && !Array.isArray(r)) {
            Object.keys(r).forEach(function (k) { if (cols.indexOf(k) === -1) cols.push(k); });
          }
        });
        if (!cols.length && rows.length && Array.isArray(rows[0])) {
          cols = rows[0].map(function (_, i) { return 'Column ' + (i + 1); });
        }
      }
      var keys = cols.map(function (c) {
        return (c && typeof c === 'object') ? (c.key != null ? c.key : c.label) : c;
      });
      var labels = cols.map(function (c) {
        return String((c && typeof c === 'object') ? (c.label != null ? c.label : c.key) : c);
      });
      var outRows = rows.map(function (r) {
        if (Array.isArray(r)) return keys.map(function (_, i) { return cellText(r[i]); });
        return keys.map(function (k) { return cellText(r ? r[k] : ''); });
      });
      return { name: sheet.name || 'Export', columns: labels, rows: outRows };
    }).filter(function (s) { return s.columns.length; });
  }

  function download(filename, mime, content) {
    var blob = content instanceof Blob ? content : new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function stampLines(data, sheets) {
    var total = sheets.reduce(function (n, s) { return n + s.rows.length; }, 0);
    var user = null;
    try { user = JSON.parse(localStorage.getItem('labcore_current_user') || 'null'); } catch (e) {}
    var facility = window.lcFacilityName ? window.lcFacilityName() : '';
    var lines = [
      '# ' + (data.title || 'Export'),
      '# Facility: ' + (facility || 'Diagnostic centre'),
      '# Exported by: ' + ((user && user.name) || 'Unknown') +
        ((user && user.role) ? ' (' + user.role + ')' : ''),
      '# Exported at: ' + new Date().toLocaleString('en-GB'),
      '# Rows: ' + total
    ];
    if (data.subtitle) lines.push('# Filters: ' + data.subtitle);
    if (Array.isArray(data.filters)) {
      data.filters.filter(Boolean).forEach(function (f) { lines.push('# Filter: ' + f); });
    }
    return lines;
  }

  function toCsv(sheets, data) {
    var lines = (data && data.noStamp) ? [] : stampLines(data || {}, sheets);
    sheets.forEach(function (sheet, idx) {
      if (sheets.length > 1) {
        if (idx) lines.push('');
        lines.push(csvCell(sheet.name));
      }
      lines.push(sheet.columns.map(csvCell).join(','));
      sheet.rows.forEach(function (r) { lines.push(r.map(csvCell).join(',')); });
    });
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }

  var xlsxPromise = null;
  function ensureXlsx() {
    if (window.XLSX && window.XLSX.utils) return Promise.resolve(true);
    if (xlsxPromise) return xlsxPromise;
    xlsxPromise = new Promise(function (resolve) {
      var s = document.createElement('script');
      var done = false;
      function finish(ok) { if (!done) { done = true; resolve(ok); } }
      s.src = baseDir + 'vendor/xlsx.full.min.js';
      s.onload = function () { finish(!!(window.XLSX && window.XLSX.utils)); };
      s.onerror = function () { finish(false); };
      setTimeout(function () { finish(!!(window.XLSX && window.XLSX.utils)); }, 15000);
      document.head.appendChild(s);
    });
    return xlsxPromise;
  }

  function metaLines(data, sheets) {
    return stampLines(data || {}, sheets).map(function (l) {
      return l.replace(/^# /, '');
    });
  }

  function exportPdf(data, sheets, filename) {
    var w = window.open('', '_blank');
    if (!w) { toast('Allow pop-ups to open the PDF print view.', 'warning'); return false; }
    var facility = window.lcFacilityName ? window.lcFacilityName() : '';
    var title = data.title || 'Export';
    var wide = sheets.some(function (s) { return s.columns.length > 7; });
    var body = sheets.map(function (sheet) {
      var head = sheet.columns.map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('');
      var rows = sheet.rows.map(function (r) {
        return '<tr>' + r.map(function (c) { return '<td>' + esc(c) + '</td>'; }).join('') + '</tr>';
      }).join('');
      return (sheets.length > 1 ? '<h2>' + esc(sheet.name) + '</h2>' : '') +
        '<table><thead><tr>' + head + '</tr></thead><tbody>' +
        (rows || '<tr><td colspan="' + sheet.columns.length + '">No rows.</td></tr>') +
        '</tbody></table>';
    }).join('');
    w.document.write(
      '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(filename) + '</title><style>' +
      '@page{margin:12mm' + (wide ? ';size:A4 landscape' : '') + '}' +
      'body{font:11px Arial,sans-serif;color:#172334;margin:0}' +
      'h1{font-size:18px;margin:0 0 2px}h2{font-size:13px;margin:16px 0 6px}' +
      '.facility{font-size:12px;color:#536273;margin:0 0 8px}' +
      '.meta{font-size:11px;color:#536273;margin:0 0 12px;white-space:pre-line}' +
      'table{border-collapse:collapse;width:100%;margin-bottom:10px}' +
      'th,td{border:1px solid #b9c4d0;padding:5px 6px;text-align:left;vertical-align:top;overflow-wrap:anywhere}' +
      'th{background:#eef2f7;font-size:10px;text-transform:uppercase;letter-spacing:.03em}' +
      'thead{display:table-header-group}tr{page-break-inside:avoid}' +
      '.watermark{position:fixed;top:45%;left:0;right:0;text-align:center;' +
      'font-size:44px;font-weight:700;color:rgba(23,35,52,.07);' +
      'transform:rotate(-24deg);pointer-events:none;z-index:0}' +
      '.stamp-footer{margin-top:14px;border-top:1px solid #b9c4d0;padding-top:6px;' +
      'font-size:10px;color:#536273;white-space:pre-line}' +
      '</style></head><body>' +
      '<div class="watermark">' + esc(facility || title) + '</div>' +
      '<h1>' + esc(title) + '</h1>' +
      (facility ? '<p class="facility">' + esc(facility) + '</p>' : '') +
      '<p class="meta">' + esc(metaLines(data, sheets).join('\n')) + '</p>' +
      body +
      '<p class="stamp-footer">' + esc(metaLines(data, sheets).join('\n')) + '</p>' +
      '<script>window.onload=function(){setTimeout(function(){window.focus();window.print();},150);};<\/script>' +
      '</body></html>');
    w.document.close();
    return true;
  }

  /* Export supplied data in one format. Returns a Promise<boolean>. */
  function exportData(format, data) {
    format = String(format || 'csv').toLowerCase();
    if (format === 'xlsx' || format === 'xls') format = 'excel';
    var sheets = normalizeSheets(data || {});
    var total = sheets.reduce(function (n, s) { return n + s.rows.length; }, 0);
    if (!sheets.length || (!total && !(data && data.allowEmpty))) {
      toast('Nothing to export — no rows match the current filters.', 'warning');
      return Promise.resolve(false);
    }
    var filename = safeFilename(data && data.filename, data && data.title);
    // v8.9.23: audit every export server-side; large exports alert
    // admins and may need second-admin approval before downloading.
    var proceed = function () { return exportDataChecked(format, data, sheets, total, filename); };
    if (window.lcApiFetch) {
      return window.lcApiFetch('/export-check', {
        method: 'POST',
        body: JSON.stringify({ rows: total, title: (data && data.title) || 'Export',
          format: format, patientId: (data && data.patientId) || '' })
      }).then(proceed).catch(function (err) {
        toast(err && err.message ? err.message : 'Export was not approved.', 'warning');
        return false;
      });
    }
    return proceed();
  }

  function exportDataChecked(format, data, sheets, total, filename) {
    if (format === 'pdf') return Promise.resolve(exportPdf(data || {}, sheets, filename));
    if (format === 'csv') {
      download(filename + '.csv', 'text/csv;charset=utf-8', toCsv(sheets, data));
      toast('CSV exported (' + total + ' row' + (total === 1 ? '' : 's') + ').', 'success');
      return Promise.resolve(true);
    }
    if (format === 'excel') {
      return ensureXlsx().then(function (ok) {
        if (!ok) {
          download(filename + '.csv', 'text/csv;charset=utf-8', toCsv(sheets, data));
          toast('Excel library could not be loaded, so a CSV was downloaded instead.', 'warning');
          return true;
        }
        var wb = window.XLSX.utils.book_new();
        var used = {};
        sheets.forEach(function (sheet) {
          var aoa = [sheet.columns].concat(sheet.rows);
          window.XLSX.utils.book_append_sheet(
            wb, window.XLSX.utils.aoa_to_sheet(aoa), sheetName(sheet.name, used));
        });
        if (!(data && data.noStamp)) {
          var about = [[data.title || 'Export']]
            .concat(metaLines(data, sheets).map(function (l) { return [l]; }));
          window.XLSX.utils.book_append_sheet(
            wb, window.XLSX.utils.aoa_to_sheet(about), sheetName('About', used));
        }
        window.XLSX.writeFile(wb, filename + '.xlsx');
        toast('Excel exported (' + total + ' row' + (total === 1 ? '' : 's') + ').', 'success');
        return true;
      });
    }
    toast('Unknown export format: ' + format, 'error');
    return Promise.resolve(false);
  }

  /* ---------- format menu ---------- */
  var openMenuEl = null;
  function closeMenu() {
    if (openMenuEl) { openMenuEl.remove(); openMenuEl = null; }
    document.removeEventListener('mousedown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
  }
  function onOutside(e) {
    if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu();
  }
  function onKey(e) {
    if (e.key === 'Escape') closeMenu();
  }

  function menuCss() {
    if (document.getElementById('lc-export-menu-css')) return;
    var style = document.createElement('style');
    style.id = 'lc-export-menu-css';
    style.textContent =
      '.lc-export-menu{position:fixed;z-index:100000;min-width:190px;max-width:calc(100vw - 16px);' +
      'background:var(--lc-surface,#fff);color:var(--lc-text,#172334);border:1px solid var(--lc-border,#d7e0ea);' +
      'border-radius:10px;box-shadow:0 12px 32px rgba(15,35,55,.22);padding:6px;font:14px Arial,sans-serif}' +
      '.lc-export-menu button{display:flex;justify-content:space-between;gap:18px;width:100%;box-sizing:border-box;' +
      'border:0;background:transparent;color:inherit;padding:10px 12px;border-radius:7px;cursor:pointer;' +
      'font:inherit;text-align:left}' +
      '.lc-export-menu button:hover,.lc-export-menu button:focus{background:var(--lc-surface-2,#eef2f7);outline:none}' +
      '.lc-export-menu small{color:var(--lc-text-muted,#687789)}';
    document.head.appendChild(style);
  }

  /* lcExportMenu(eventOrElement, supplier)
     supplier(format) -> data object | Promise<data> | undefined (handled). */
  function exportMenu(eventOrEl, supplier) {
    if (eventOrEl && eventOrEl.preventDefault) eventOrEl.preventDefault();
    closeMenu();
    menuCss();
    var anchor = null;
    if (eventOrEl && eventOrEl.currentTarget) anchor = eventOrEl.currentTarget;
    else if (eventOrEl && eventOrEl.target && eventOrEl.target.closest) {
      anchor = eventOrEl.target.closest('button,a') || eventOrEl.target;
    } else if (eventOrEl && eventOrEl.nodeType === 1) anchor = eventOrEl;
    if (anchor && anchor.setAttribute) anchor.setAttribute('aria-haspopup', 'menu');

    var menu = document.createElement('div');
    menu.className = 'lc-export-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Export format');
    [['pdf', 'PDF', '.pdf'], ['excel', 'Excel', '.xlsx'], ['csv', 'CSV', '.csv']]
      .forEach(function (item) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('role', 'menuitem');
        btn.innerHTML = '<span>' + item[1] + '</span><small>' + item[2] + '</small>';
        btn.addEventListener('click', function () {
          closeMenu();
          Promise.resolve()
            .then(function () { return supplier(item[0]); })
            .then(function (data) {
              if (data) return exportData(item[0], data);
              return true; // supplier handled the export itself
            })
            .catch(function (err) {
              toast('Export failed: ' + (err && err.message ? err.message : err), 'error');
            });
        });
        menu.appendChild(btn);
      });
    document.body.appendChild(menu);
    openMenuEl = menu;

    var rect = anchor && anchor.getBoundingClientRect
      ? anchor.getBoundingClientRect()
      : { left: window.innerWidth / 2 - 95, bottom: window.innerHeight / 3, right: window.innerWidth / 2 + 95 };
    var mw = menu.offsetWidth, mh = menu.offsetHeight;
    var left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - mw - 8));
    var top = rect.bottom + 6;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 6);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';

    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    var first = menu.querySelector('button');
    if (first) first.focus();
    return menu;
  }

  /* ---------- table extraction (explicit tables only) ---------- */
  function tableData(table, opts) {
    opts = opts || {};
    if (!table) return { name: opts.name || 'Export', columns: [], rows: [] };
    var headCells = Array.prototype.slice.call(
      table.querySelectorAll('thead th, thead td'));
    if (!headCells.length) {
      var firstRow = table.querySelector('tr');
      headCells = firstRow ? Array.prototype.slice.call(firstRow.querySelectorAll('th,td')) : [];
    }
    var skip = {};
    (opts.skipColumns || []).forEach(function (i) { skip[i] = true; });
    var keep = [];
    var columns = [];
    headCells.forEach(function (th, i) {
      var label = (th.innerText || th.textContent || '').replace(/\s+/g, ' ').trim();
      if (skip[i]) return;
      if (!opts.keepActionColumns && /^(action|actions|)$/i.test(label)) return;
      keep.push(i);
      columns.push(label || ('Column ' + (i + 1)));
    });
    var bodyRows = table.querySelectorAll('tbody tr');
    if (!bodyRows.length) {
      bodyRows = Array.prototype.slice.call(table.querySelectorAll('tr')).slice(1);
    }
    var rows = [];
    Array.prototype.forEach.call(bodyRows, function (tr) {
      if (tr.style && tr.style.display === 'none') return;
      var cells = tr.querySelectorAll('th,td');
      if (!cells.length) return;
      if (cells.length === 1 && Number(cells[0].getAttribute('colspan') || 1) > 1) return;
      rows.push(keep.map(function (i) {
        var cell = cells[i];
        if (!cell) return '';
        var field = cell.querySelector('input,select,textarea');
        if (field && cell.querySelectorAll('input,select,textarea').length === 1 &&
            !(cell.innerText || '').replace(/\s+/g, ' ').trim()) {
          return field.value;
        }
        return (cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim();
      }));
    });
    return { name: opts.name || table.getAttribute('aria-label') || 'Export', columns: columns, rows: rows };
  }

  function tablesData(container, opts) {
    opts = opts || {};
    var tables = [];
    if (!container) tables = [];
    else if (container.tagName === 'TABLE') tables = [container];
    else if (container.length != null && !container.querySelectorAll) {
      tables = Array.prototype.slice.call(container);
    } else tables = Array.prototype.slice.call(container.querySelectorAll('table'));
    return {
      title: opts.title || 'Export',
      filename: opts.filename,
      subtitle: opts.subtitle,
      sheets: tables.map(function (table, i) {
        return tableData(table, {
          name: (opts.names && opts.names[i]) || ('Table ' + (i + 1)),
          skipColumns: opts.skipColumns,
          keepActionColumns: opts.keepActionColumns
        });
      }).filter(function (s) { return s.columns.length; })
    };
  }

  /* Parse CSV text (e.g. a server-generated, audit-logged export) back
     into columns/rows so it can be re-emitted as Excel or PDF. */
  function parseCsv(text) {
    var rows = [], row = [], cur = '', quoted = false;
    var s = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      if (quoted) {
        if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(cur); cur = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && s[i + 1] === '\n') i++;
        row.push(cur); cur = '';
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      } else cur += ch;
    }
    row.push(cur);
    if (row.length > 1 || row[0] !== '') rows.push(row);
    if (!rows.length) return { columns: [], rows: [] };
    return { columns: rows[0], rows: rows.slice(1) };
  }

  window.lcExportMenu = exportMenu;
  window.lcExportData = exportData;
  window.lcExportTableData = tableData;
  window.lcExportTablesData = tablesData;
  window.lcExport = {
    menu: exportMenu,
    data: exportData,
    tableData: tableData,
    tablesData: tablesData,
    parseCsv: parseCsv,
    closeMenu: closeMenu
  };
})();
