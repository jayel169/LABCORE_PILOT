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
    var doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
    doc.querySelectorAll('script,style,iframe,object,embed,link,meta').forEach(function (n) { n.remove(); });
    doc.querySelectorAll('*').forEach(function (n) {
      Array.prototype.slice.call(n.attributes).forEach(function (a) {
        if (/^on/i.test(a.name) || (/^(href|src)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) n.removeAttribute(a.name);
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
      return fetch(url, { headers: { 'Authorization': 'Bearer ' + window.lcGetToken() } });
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
