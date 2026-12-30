/* labcore-rich-report.js v8.9.22 — rich-text imaging report editor.
   Paste from Microsoft Word preserving headings/bold/italic/underline,
   paragraphs, lists, alignment and tables; Word/MSO junk and unsafe
   HTML are stripped client-side (server sanitizes again). */
(function () {
  'use strict';
  var ALLOWED = { P:1, BR:1, STRONG:1, B:1, EM:1, I:1, U:1, S:1, UL:1, OL:1, LI:1,
    TABLE:1, THEAD:1, TBODY:1, TFOOT:1, TR:1, TD:1, TH:1, H1:1, H2:1, H3:1, H4:1,
    H5:1, H6:1, BLOCKQUOTE:1, DIV:1, SPAN:1, HR:1, SUP:1, SUB:1 };
  var DROP = { SCRIPT:1, STYLE:1, HEAD:1, TITLE:1, IFRAME:1, OBJECT:1, EMBED:1,
    NOSCRIPT:1, FORM:1, SVG:1, MATH:1, TEMPLATE:1, LINK:1, META:1, IMG:1, A:1 };

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function sanitize(html) {
    var doc = new DOMParser().parseFromString('<body>' + String(html || '') + '</body>', 'text/html');
    Array.prototype.slice.call(doc.body.querySelectorAll('*')).forEach(function (n) {
      if (DROP[n.tagName] && n.tagName !== 'A') { n.remove(); return; }
      if (!ALLOWED[n.tagName]) {
        n.replaceWith.apply(n, Array.prototype.slice.call(n.childNodes));
        return;
      }
      var align = '';
      var style = n.getAttribute && n.getAttribute('style');
      var m = style && /text-align\s*:\s*(left|center|right|justify)/i.exec(style);
      if (m) align = m[1].toLowerCase();
      var a = n.getAttribute && n.getAttribute('align');
      if (!align && a && /^(left|center|right|justify)$/i.test(a)) align = a.toLowerCase();
      var cs = n.getAttribute && n.getAttribute('colspan');
      var rs = n.getAttribute && n.getAttribute('rowspan');
      Array.prototype.slice.call(n.attributes).forEach(function (at) { n.removeAttribute(at.name); });
      if (align && /^(P|DIV|H1|H2|H3|H4|H5|H6|TD|TH|LI)$/.test(n.tagName)) {
        n.setAttribute('style', 'text-align:' + align);
      }
      if ((n.tagName === 'TD' || n.tagName === 'TH')) {
        if (cs && /^\d{1,2}$/.test(cs)) n.setAttribute('colspan', cs);
        if (rs && /^\d{1,2}$/.test(rs)) n.setAttribute('rowspan', rs);
      }
    });
    // Remove empty Word paragraphs.
    Array.prototype.slice.call(doc.body.querySelectorAll('p')).forEach(function (p) {
      if (!p.textContent.trim() && !p.querySelector('br')) p.remove();
    });
    return doc.body.innerHTML.trim();
  }

  function toText(html) {
    var d = document.createElement('div');
    d.innerHTML = sanitize(html).replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h1|h2|h3|h4|h5|h6|li|tr|blockquote)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '• ');
    return (d.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  }

  function paras(text) {
    return String(text || '').split(/\n{2,}/).map(function (block) {
      return '<p>' + esc(block).replace(/\n/g, '<br>') + '</p>';
    }).join('');
  }
  var LABELS = { clinicalHistory: 'Clinical Indication', technique: 'Technique',
    findings: 'Findings', impression: 'Impression', recommendation: 'Recommendation' };
  function structuredToHtml(r) {
    if (!r) return '';
    return ['clinicalHistory', 'technique', 'findings', 'impression', 'recommendation']
      .filter(function (k) { return r[k] && String(r[k]).trim(); })
      .map(function (k) { return '<h3>' + LABELS[k] + '</h3>' + paras(r[k]); }).join('');
  }
  function templateToHtml(t) {
    if (!t) return '';
    var parts = [];
    ['technique', 'findings', 'impression', 'recommendation'].forEach(function (k) {
      if (t[k] && String(t[k]).trim()) parts.push('<h3>' + LABELS[k] + '</h3>' + paras(t[k]));
    });
    return parts.join('');
  }
  function reportHtml(r) {
    if (r && r.richHtml && toText(r.richHtml)) return sanitize(r.richHtml);
    return structuredToHtml(r || {});
  }

  var CSS_ID = 'lc-rich-report-css';
  function ensureCss() {
    if (document.getElementById(CSS_ID)) return;
    var st = document.createElement('style');
    st.id = CSS_ID;
    st.textContent =
      '.lc-rich{border:1px solid var(--lc-img-line,#cbd5e1);border-radius:10px;overflow:hidden;background:#fff}' +
      '.lc-rich-bar{display:flex;flex-wrap:wrap;gap:4px;padding:6px;background:#f1f5f9;border-bottom:1px solid #e2e8f0}' +
      '.lc-rich-bar button{min-width:36px;min-height:36px;padding:4px 9px;border:1px solid #cbd5e1;border-radius:7px;background:#fff;cursor:pointer;font-size:13px}' +
      '.lc-rich-bar button[aria-pressed="true"]{background:#0f766e;color:#fff;border-color:#0f766e}' +
      '.lc-rich-bar select{min-height:36px;border:1px solid #cbd5e1;border-radius:7px;background:#fff;padding:4px}' +
      '.lc-rich-body{min-height:300px;max-height:60vh;overflow:auto;padding:16px 18px;line-height:1.6;font-size:15px;outline:none;color:#0f172a}' +
      '.lc-rich-body:empty:before{content:attr(data-placeholder);color:#94a3b8}' +
      '.lc-rich-body table{border-collapse:collapse;width:100%;margin:10px 0}' +
      '.lc-rich-body td,.lc-rich-body th{border:1px solid #cbd5e1;padding:6px 8px;text-align:left}' +
      '.lc-rich-body h1{font-size:22px}.lc-rich-body h2{font-size:19px}.lc-rich-body h3{font-size:16px;margin:14px 0 6px}' +
      '.lc-rich-help{font-size:12px;color:#64748b;margin:6px 2px 10px}' +
      '@media(max-width:640px){.lc-rich-body{min-height:240px;padding:12px;font-size:16px}}';
    document.head.appendChild(st);
  }

  function mount(host, opts) {
    opts = opts || {};
    ensureCss();
    host.innerHTML =
      '<div class="lc-rich">' +
      (opts.locked ? '' :
        '<div class="lc-rich-bar" role="toolbar" aria-label="Report formatting">' +
        '<select data-rich-block aria-label="Paragraph style"><option value="P">Paragraph</option>' +
        '<option value="H2">Heading</option><option value="H3">Sub-heading</option></select>' +
        '<button type="button" data-cmd="bold" title="Bold"><b>B</b></button>' +
        '<button type="button" data-cmd="italic" title="Italic"><i>I</i></button>' +
        '<button type="button" data-cmd="underline" title="Underline"><u>U</u></button>' +
        '<button type="button" data-cmd="insertUnorderedList" title="Bullet list">• List</button>' +
        '<button type="button" data-cmd="insertOrderedList" title="Numbered list">1. List</button>' +
        '<button type="button" data-cmd="justifyLeft" title="Align left">Left</button>' +
        '<button type="button" data-cmd="justifyCenter" title="Align centre">Centre</button>' +
        '<button type="button" data-cmd="justifyRight" title="Align right">Right</button>' +
        '<button type="button" data-cmd="undo" title="Undo">Undo</button>' +
        '<button type="button" data-cmd="redo" title="Redo">Redo</button>' +
        '<button type="button" data-cmd="removeFormat" title="Clear formatting">Clear format</button>' +
        '<button type="button" data-rich-plain aria-pressed="false" title="Next paste as plain text">Paste plain</button>' +
        '</div>') +
      '<div class="lc-rich-body" data-rich-body ' + (opts.locked ? '' : 'contenteditable="true"') +
      ' role="textbox" aria-multiline="true" aria-label="Report editor" ' +
      'data-placeholder="Type the report here, or copy from Microsoft Word and paste (Ctrl+V). Headings, bold, lists and tables are kept."></div>' +
      '</div>' +
      '<p class="lc-rich-help">Paste from Word is welcome — formatting, lists and tables are kept; unsafe content is removed. Use Template inserts a ready-made normal report you can edit.</p>';
    var body = host.querySelector('[data-rich-body]');
    body.innerHTML = sanitize(opts.html || '');
    var plainNext = false;
    function emit() { if (opts.onInput) opts.onInput(api.getHtml(), api.getText()); }
    var api = {
      el: body,
      getHtml: function () { return sanitize(body.innerHTML); },
      getText: function () { return toText(body.innerHTML); },
      setHtml: function (html) { body.innerHTML = sanitize(html || ''); },
      insertHtml: function (html) {
        body.focus();
        document.execCommand('insertHTML', false, sanitize(html));
        emit();
      },
      appendHtml: function (html) {
        body.innerHTML = sanitize(body.innerHTML + sanitize(html));
        emit();
      },
      focus: function () { body.focus(); }
    };
    host._lcRich = api;
    if (!opts.locked) {
      body.addEventListener('input', emit);
      body.addEventListener('paste', function (e) {
        e.preventDefault();
        var cd = e.clipboardData || window.clipboardData;
        var text = cd ? cd.getData('text/plain') : '';
        var html = cd ? cd.getData('text/html') : '';
        if (plainNext || !html) {
          document.execCommand('insertText', false, text || '');
          plainNext = false;
          var pb = host.querySelector('[data-rich-plain]');
          if (pb) pb.setAttribute('aria-pressed', 'false');
        } else {
          document.execCommand('insertHTML', false, sanitize(html));
        }
        emit();
      });
      Array.prototype.forEach.call(host.querySelectorAll('[data-cmd]'), function (btn) {
        btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
        btn.addEventListener('click', function () {
          body.focus();
          document.execCommand(btn.getAttribute('data-cmd'), false, null);
          emit();
        });
      });
      var sel = host.querySelector('[data-rich-block]');
      if (sel) sel.addEventListener('change', function () {
        body.focus();
        document.execCommand('formatBlock', false, sel.value);
        emit();
      });
      var plainBtn = host.querySelector('[data-rich-plain]');
      if (plainBtn) plainBtn.addEventListener('click', function () {
        plainNext = !plainNext;
        plainBtn.setAttribute('aria-pressed', plainNext ? 'true' : 'false');
        body.focus();
      });
    }
    return api;
  }

  window.LcRichReport = { sanitize: sanitize, toText: toText, esc: esc,
    structuredToHtml: structuredToHtml, templateToHtml: templateToHtml,
    reportHtml: reportHtml, mount: mount };
})();
