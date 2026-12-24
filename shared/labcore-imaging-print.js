/* labcore-imaging-print.js — one print entry point for imaging reports.
 *
 *   lcPrintImagingStudy(study, reports, files)
 *
 * - Prints the structured report (history, technique, findings, impression…)
 *   in the lab report layout.
 * - If a Word (.docx) report document is attached to the study, its content is
 *   converted in the browser and printed inside the same layout instead.
 */
(function () {
  'use strict';

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (window.mammoth) return resolve();
      var s = document.createElement('script');
      s.src = src; s.onload = resolve;
      s.onerror = function () { reject(new Error('Could not load the Word reader.')); };
      document.head.appendChild(s);
    });
  }

  function clean(html) {
    // Allowlist sanitiser for Word-converted HTML (mXSS defence):
    // only structural/text tags survive, no forms, no foreign content
    // (svg/math), no style, hrefs only http/https/mailto, images only
    // data:image or same-origin paths.
    var ALLOWED = { P:1, BR:1, STRONG:1, B:1, EM:1, I:1, U:1, S:1, UL:1, OL:1, LI:1,
      TABLE:1, THEAD:1, TBODY:1, TR:1, TD:1, TH:1, H1:1, H2:1, H3:1, H4:1, H5:1, H6:1,
      BLOCKQUOTE:1, SPAN:1, DIV:1, A:1, IMG:1, HR:1, SUP:1, SUB:1 };
    var doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
    Array.prototype.slice.call(doc.body.querySelectorAll('*')).forEach(function (n) {
      if (!ALLOWED[n.tagName]) {
        n.replaceWith.apply(n, Array.prototype.slice.call(n.childNodes));
        return;
      }
      Array.prototype.slice.call(n.attributes).forEach(function (a) {
        var name = a.name.toLowerCase();
        var keep = false;
        if (n.tagName === 'A' && name === 'href' && /^\s*(https?:|mailto:)/i.test(a.value)) keep = true;
        if (n.tagName === 'IMG' && name === 'src' &&
            /^\s*(data:image\/(png|jpeg|gif|webp);base64,|\/)/i.test(a.value)) keep = true;
        if ((n.tagName === 'TD' || n.tagName === 'TH') &&
            (name === 'colspan' || name === 'rowspan') && /^\d{1,2}$/.test(a.value)) keep = true;
        if (!keep) n.removeAttribute(a.name);
      });
    });
    return doc.body.innerHTML;
  }

  function newestDocx(files) {
    var docs = (files || []).filter(function (f) {
      return f && f.category === 'report' && /\.docx$/i.test(f.filename || f.fileName || '');
    });
    return docs.length ? docs[docs.length - 1] : null;
  }

  function docxToHtml(studyId, file) {
    return loadScript('shared/vendor/mammoth/mammoth.browser.min.js').then(function () {
      var url = window.lcApiGetImagingFileUrl(studyId, file.id);
      return fetch(url, { headers: {} });
    }).then(function (r) {
      if (!r.ok) throw new Error('Could not open the Word document (HTTP ' + r.status + ').');
      return r.arrayBuffer();
    }).then(function (buf) {
      return window.mammoth.convertToHtml({ arrayBuffer: buf });
    }).then(function (res) { return clean(res.value || ''); });
  }

  function toast(msg, kind) { try { window.lcToast && window.lcToast(msg, kind || 'warning'); } catch (e) {} }

  window.lcPrintImagingStudy = function (study, reports, files) {
    if (!study) return Promise.resolve(false);
    var list = reports || [];
    var current = list.filter(function (r) { return r.isCurrent; })[0] || list[0] || null;
    var docx = newestDocx(files);

    function plain() {
      if (!current) { toast('There is no report to print yet.'); return false; }
      return window.lcPrintImagingReport(study, current);
    }
    if (!docx) return Promise.resolve(plain());

    return docxToHtml(study.id, docx).then(function (html) {
      if (!html.trim()) return plain();
      return window.lcPrintImagingReport(study, current || {}, html);
    }).catch(function (err) {
      toast(err.message + ' Printing the typed report instead.', 'warning');
      return plain();
    });
  };
})();
