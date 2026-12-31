// shared/labcore-print-preview.js
// LabCore Print Preview — shows report in a modal before printing
// Requires: shared/labcore-print.js (for lcPrintBuildHtml / lcPrintPreviewHTML)
(function () {
  'use strict';

  if (window.__lcPrintPreviewLoaded) return;
  window.__lcPrintPreviewLoaded = true;

  var overlay = null;
  var currentHtml = '';
  var currentTitle = '';
  var currentSub = '';
  var currentOnPrint = null;
  var currentTemplate = '';
  var currentData = null;

  function buildOverlay() {
    if (overlay) return;
    /* Self-contained styles: this modal must look right on every
       page that loads it, phone to desktop (v8.9.32). */
    var style = document.createElement('style');
    style.textContent =
      '.lc-pp-overlay{position:fixed;inset:0;z-index:1200;background:rgba(20,18,50,.55);' +
      'backdrop-filter:blur(3px);display:none;align-items:center;justify-content:center;padding:16px}' +
      '.lc-pp-overlay.show{display:flex}' +
      '.lc-pp-box{background:#fff;border-radius:16px;width:min(980px,100%);max-height:100%;' +
      'display:flex;flex-direction:column;overflow:hidden;box-shadow:0 30px 80px -20px rgba(20,18,50,.6);' +
      'animation:lcPpIn .2s ease}' +
      '@keyframes lcPpIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}' +
      '.lc-pp-head{display:flex;align-items:flex-start;gap:12px;padding:16px 20px;border-bottom:1px solid #E7E6F2}' +
      '.lc-pp-head h2{margin:0;font-size:17px}.lc-pp-head p{margin:3px 0 0;font-size:12px;color:#6B6890}' +
      '.lc-pp-close{margin-left:auto;border:none;background:#F1F0FA;border-radius:10px;width:36px;height:36px;font-size:16px;cursor:pointer;flex:none}' +
      '.lc-pp-body{overflow:auto;padding:18px 20px;background:#E9E8F2;min-height:180px}' +
      '.lc-pp-body>*{background:#fff;padding:18px;border-radius:6px;max-width:820px;margin:0 auto}' +
      '.lc-pp-foot{display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:12px 20px;border-top:1px solid #E7E6F2;background:#fff}' +
      '.lc-pp-opts{font-size:13px;margin-right:auto}' +
      '.lc-pp-actions{display:flex;flex-wrap:wrap;gap:8px}' +
      '.lc-pp-btn{font:inherit;font-size:13px;font-weight:700;padding:9px 16px;min-height:42px;border-radius:10px;white-space:nowrap;flex:0 0 auto;' +
      'border:1px solid #D9D8EA;background:#fff;color:#2B2766;cursor:pointer;transition:filter .15s ease,transform .15s ease}' +
      '.lc-pp-btn:hover{filter:brightness(.97)}.lc-pp-btn:active{transform:translateY(1px)}' +
      '.lc-pp-btn:disabled{opacity:.55;cursor:not-allowed}' +
      '.lc-pp-btn-primary{background:#3E3891;border-color:#3E3891;color:#fff}' +
      '@media(max-width:640px){.lc-pp-overlay{padding:0}.lc-pp-box{height:100%;border-radius:0}' +
      '.lc-pp-actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));width:100%}.lc-pp-actions .lc-pp-btn{width:100%;min-width:0}.lc-pp-body{padding:10px}.lc-pp-foot{padding:12px}}' +
      '@media(prefers-reduced-motion:reduce){.lc-pp-box{animation:none}.lc-pp-btn{transition:none}}';
    document.head.appendChild(style);
    overlay = document.createElement('div');
    overlay.className = 'lc-pp-overlay';
    overlay.innerHTML =
      '<div class="lc-pp-box">' +
        '<div class="lc-pp-head">' +
          '<div>' +
            '<h2 id="lcPpTitle">Print Preview</h2>' +
            '<p id="lcPpSub">Verify contents before printing</p>' +
          '</div>' +
          '<button class="lc-pp-close" title="Close">✕</button>' +
        '</div>' +
        '<div class="lc-pp-body" id="lcPpBody"></div>' +
        '<div class="lc-pp-foot">' +
          '<div class="lc-pp-opts">' +
            '<label><input type="checkbox" id="lcPpCopiesOpt"> Print 2 copies</label>' +
          '</div>' +
          '<div class="lc-pp-actions">' +
            '<button class="lc-pp-btn" id="lcPpCancel">Cancel</button>' +
            '<button class="lc-pp-btn" id="lcPpSavePdf">Save as PDF</button>' +
            '<button class="lc-pp-btn" id="lcPpSaveWord">Save as Word</button>' +
            '<button class="lc-pp-btn lc-pp-btn-primary" id="lcPpConfirm">Print</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);

    overlay.querySelector('.lc-pp-close').addEventListener('click', close);
    overlay.querySelector('#lcPpCancel').addEventListener('click', close);
    overlay.querySelector('#lcPpConfirm').addEventListener('click', confirm);
    overlay.querySelector('#lcPpSavePdf').addEventListener('click', function (e) { saveAs('pdf', e.currentTarget); });
    overlay.querySelector('#lcPpSaveWord').addEventListener('click', function (e) { saveAs('word', e.currentTarget); });
    overlay.addEventListener('mousedown', function (e) {
      if (e.target === overlay) close();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && overlay.classList.contains('show')) close();
    });
  }

  function open(html, title, sub) {
    buildOverlay();
    currentHtml = html;
    currentTitle = title || 'Print Preview';
    currentSub = sub || 'Verify contents before printing';

    // Copies are a fresh explicit choice every time.
    overlay.querySelector('#lcPpCopiesOpt').checked = false;
    overlay.querySelector('#lcPpTitle').textContent = currentTitle;
    overlay.querySelector('#lcPpSub').textContent = currentSub;

    var body = overlay.querySelector('#lcPpBody');
    body.innerHTML = html;

    var style = document.createElement('style');
    style.textContent = (window.__lcPrintStyles || '');
    body.appendChild(style);

    var isReceipt = currentTemplate === 'receipt' || currentTemplate === 'invoice';
    overlay.querySelector('#lcPpSavePdf').style.display = isReceipt ? 'none' : '';
    overlay.querySelector('#lcPpSaveWord').style.display = isReceipt ? 'none' : '';
    overlay.classList.add('show');
    document.body.style.overflow = 'hidden';
  }

  /* v8.9.32: save the previewed one-patient report as PDF/Word.
     Saving is not delivery to the patient. */
  function saveAs(kind, btn) {
    var save = kind === 'word' ? window.lcPrintSaveWord : window.lcPrintSavePdf;
    if (typeof save !== 'function' || !currentTemplate) {
      if (window.lcToast) window.lcToast('Save is not available here yet. Refresh and try again.', 'error');
      return;
    }
    if (btn) btn.disabled = true;
    Promise.resolve(save(currentTemplate, currentData || {})).then(function () {
      if (btn) btn.disabled = false;
    }, function () { if (btn) btn.disabled = false; });
  }

  function close() {
    if (!overlay) return;
    currentOnPrint = null;
    currentTemplate = '';
    currentData = null;
    currentHtml = '';
    overlay.classList.remove('show');
    document.body.style.overflow = '';
    overlay.querySelector('#lcPpBody').innerHTML = '';
  }

  function confirm() {
    var copies = overlay.querySelector('#lcPpCopiesOpt').checked ? 2 : 1;
    var onPrint = currentOnPrint;
    // Delivered marking hooks run only if the print window opened.
    if (doPrint(currentHtml, copies) && typeof onPrint === 'function') {
      try { onPrint(); } catch (e) {}
    }
    close();
  }

  function doPrint(html, copies) {
    var win = window.open('', '_blank', 'width=900,height=1000');
    if (!win) {
      if (window.lcToast) window.lcToast('Popup blocked — allow popups to print', 'warning');
      return false;
    }
    var doc = win.document;
    doc.open();
    doc.write('<!DOCTYPE html><html><head><meta charset="UTF-8">' +
      '<title>LabCore Print</title>' +
      '<style>' +
        'html { color-scheme: light; }' +
        'body { background: #ffffff; color: #1a1a1a; margin: 0; padding: 0; }' +
        '*, body, body * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }' +
        '.no-print { display: none !important; }' +
        '@media print { .no-print { display: none !important; } }' +
        (window.__lcPrintStyles || '') +
      '</style>' +
      '</head><body>' + html + '</body></html>');
    doc.close();

    setTimeout(function () {
      try {
        win.focus();
        for (var i = 0; i < copies; i++) win.print();
      } catch (e) { console.warn('print failed:', e); }
    }, 500);
    return true;
  }

  window.lcPrintPreviewOpen = function (templateId, data) {
    var html;
    try {
      if (typeof window.lcPrintBuildHtml === 'function') {
        html = window.lcPrintBuildHtml(templateId, data);
      } else if (typeof window.lcPrintPreviewHTML === 'function') {
        var full = window.lcPrintPreviewHTML(templateId, data);
        var m = full.match(/<body[^>]*>([\s\S]*)<\/body>/i);
        html = m ? m[1] : full;
      } else {
        if (window.lcToast) window.lcToast('Print module not loaded', 'error');
        return false;
      }
    } catch (err) {
      if (window.lcToast) window.lcToast('Preview failed: ' + err.message, 'error');
      return false;
    }
    var titles = {
      standard: ['Standard Lab Report', 'Per-encounter report'],
      cumulative: ['Cumulative Patient Report', 'All validated results'],
      criticalAlert: ['Critical Alert Notice', 'Urgent clinical notification'],
      rejection: ['Specimen Rejection Slip', 'Re-sample required'],
      referral: ['External Referral Form', 'Outsourced investigation'],
      receipt: ['Payment Receipt', 'One person only']
    };
    var t = titles[templateId] || ['Print Preview', ''];
    currentOnPrint = data && typeof data.onPrint === 'function' ? data.onPrint : null;
    currentTemplate = templateId || '';
    currentData = data || null;
    open(html, t[0], t[1]);
    return true;
  };

  console.log('🖨️ LabCore Print Preview loaded');
})();