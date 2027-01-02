// shared/labcore-report-centre.js
// One window for reading, printing and sending a finished report.
//   lcReportCentre.open({ kind: 'lab' | 'scan', patientId, visitId, studyId, patientName, mobile, email })
//
// - Opening it only READS. It never creates a link, a PIN or a delivery record.
// - Print            : plain print using the same print module the lab uses (report type, style, tests).
// - Print with QR    : creates a secure link (7 days), then prints the report with its QR code.
// - Send             : creates a secure PIN-protected link, then opens WhatsApp / Telegram,
//                      or queues a server email (opted-in patients only). Either way the
//                      PIN is shown here once, before sending, and is never put in the
//                      message — the patient is given it separately.
// - Tell patient     : opens WhatsApp with a "your results are ready" note. No link, no results in it.
// Secure links cover laboratory reports. Scan reports can be read and printed.
(function () {
  'use strict';
  if (window.lcReportCentre) return;

  var CSS =
    '.rc-ov{position:fixed;inset:0;z-index:900;background:rgba(20,18,50,.55);backdrop-filter:blur(3px);display:none;align-items:center;justify-content:center;padding:18px}' +
    '.rc-ov.show{display:flex}' +
    '.rc-box{background:#fff;border-radius:18px;width:min(1180px,100%);height:min(860px,100%);display:flex;flex-direction:column;box-shadow:0 30px 80px -20px rgba(20,18,50,.6);overflow:hidden;animation:rcIn .22s ease}' +
    '@keyframes rcIn{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:none}}' +
    '.rc-head{display:flex;align-items:flex-start;gap:12px;padding:16px 20px;border-bottom:1px solid #E7E6F2}' +
    '.rc-head h2{margin:0;font-size:17px}.rc-head p{margin:3px 0 0;font-size:12px;color:#6B6890}' +
    '.rc-ro{display:inline-block;margin-left:8px;font-size:10px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;background:#EEF0FB;color:#3A3577;padding:3px 8px;border-radius:20px;vertical-align:middle}' +
    '.rc-x{margin-left:auto;border:none;background:#F1F0FA;border-radius:10px;width:34px;height:34px;font-size:18px;cursor:pointer}' +
    '.rc-main{flex:1;display:grid;grid-template-columns:290px minmax(0,1fr);min-height:0}' +
    '.rc-side{border-right:1px solid #E7E6F2;padding:16px 18px;overflow:auto;background:#FAFAFE}' +
    '.rc-side label.t{display:block;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:#6B6890;margin:14px 0 6px}' +
    '.rc-side label.t:first-child{margin-top:0}' +
    '.rc-side select,.rc-side input[type=text],.rc-side input[type=number]{width:100%;box-sizing:border-box;font:inherit;font-size:13px;padding:8px 10px;border:1px solid #D9D8EA;border-radius:9px;background:#fff}' +
    '.rc-test{display:flex;gap:8px;align-items:flex-start;font-size:13px;padding:6px 0;border-bottom:1px solid #EEEDF7;cursor:pointer}' +
    '.rc-prev{background:#E9E8F2;min-width:0;min-height:0;position:relative}' +
    '.rc-prev iframe{width:100%;height:100%;border:0;background:#fff}' +
    '.rc-msg{position:absolute;inset:0;display:grid;place-items:center;color:#6B6890;font-size:14px;padding:20px;text-align:center}' +
    '.rc-foot{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:12px 20px;border-top:1px solid #E7E6F2;background:#fff}' +
    '.rc-b{font:inherit;font-size:13px;font-weight:700;padding:9px 16px;min-height:42px;border-radius:10px;border:1px solid #D9D8EA;background:#fff;color:#2B2766;cursor:pointer;white-space:nowrap;flex:0 0 auto;box-sizing:border-box}' +
    '.rc-b:hover{filter:brightness(.97)}.rc-b:disabled{opacity:.5;cursor:not-allowed}' +
    '.rc-b.p{background:#3E3891;border-color:#3E3891;color:#fff}.rc-b.g{background:#1F7A4D;border-color:#1F7A4D;color:#fff}' +
    '.rc-sp{flex:1}' +
    '.rc-send{display:none;border-top:1px solid #E7E6F2;background:#F6FBF8;padding:14px 20px}.rc-send.show{display:block}' +
    '.rc-row{display:grid;grid-template-columns:repeat(3,minmax(0,1fr)) auto;gap:10px;align-items:end}' +
    '.rc-row label{font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:#4A6B58;display:block;margin-bottom:4px}' +
    '.rc-row input,.rc-row select{width:100%;box-sizing:border-box;font:inherit;font-size:13px;padding:8px 10px;border:1px solid #BFD8C9;border-radius:9px;background:#fff}' +
    '.rc-pin{display:flex;gap:14px;align-items:center;flex-wrap:wrap}' +
    '.rc-pin b{font-size:30px;letter-spacing:.2em;font-variant-numeric:tabular-nums;color:#1F7A4D}' +
    '.rc-pin span{font-size:12px;color:#3C5E4A;max-width:520px}' +
    '@media(max-width:860px){.rc-ov{padding:0}.rc-box{height:100%;border-radius:0}.rc-main{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(260px,1fr)}.rc-side{border-right:none;border-bottom:1px solid #E7E6F2;max-height:34vh}.rc-row{grid-template-columns:minmax(0,1fr)}.rc-foot{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding:12px}.rc-foot .rc-b{width:100%;min-width:0}.rc-sp{display:none}}';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function toast(m, t) { try { window.lcToast && window.lcToast(m, t || 'info'); } catch (e) {} }
  function audit(action, extra) { try { window.auditLog && window.auditLog(action, extra); } catch (e) {} }
  function isValidated(o) {
    if (!o || o.deletedAt || o.deleted) return false;
    var rs = String(o.resultStatus || '').toLowerCase();
    var s = String(o.status || '').toLowerCase();
    if (s === 'deleted' || s === 'cancelled' || rs === 'deleted' || rs === 'cancelled') return false;
    return (!o.type || o.type === 'Laboratory') &&
      (rs === 'validated' || rs === 'delivered' || s === 'validated' || s === 'completed' || s === 'delivered');
  }

  /* v8.9.31 (Jacob: validated results said "Visit not found"): the
     visit id reaches this window in many shapes — order.encounterId
     vs visitId, legacy encounters keyed by id, snapshot-only visits
     (no encounters row), and callers that lost the id entirely
     (undefined / "undefined") but know the order. Resolve all of
     them; only a visit that is truly gone/deleted errors, plainly. */
  function normId(v) {
    if (v == null) return '';
    var s = String(v).trim();
    return (s === '' || s === 'undefined' || s === 'null' || s === 'NaN') ? '' : s;
  }
  function encVisitId(e) {
    return e ? normId(e.visitId || e.encounterId || e.id) : '';
  }
  function plainError(message, code) {
    var err = new Error(message); err.code = code; return err;
  }
  async function resolveLabVisit(opts) {
    opts = opts || {};
    var patient = opts.patient || {};
    var patientId = normId(opts.patientId || patient.id);
    var visitId = normId(opts.visitId);
    var orderId = normId(opts.orderId);
    var serverEncs = Array.isArray(opts.encounters) ? opts.encounters : [];
    var snapEncs = [].concat(patient.encounters || [], patient.visits || []);
    var all = serverEncs.concat(snapEncs);

    function byVisit(list, id) {
      return list.find(function (e) { return encVisitId(e) === id; }) || null;
    }
    function byOrder(list, id) {
      return list.find(function (e) {
        return (e.orders || []).some(function (o) { return normId(o && o.id) === id; });
      }) || null;
    }

    var encounter = null;
    if (visitId) encounter = byVisit(serverEncs, visitId) || byVisit(snapEncs, visitId);
    if (!encounter && orderId) encounter = byOrder(all, orderId);
    if (!encounter && visitId && typeof opts.fetchEncounter === 'function') {
      try { encounter = await opts.fetchEncounter(visitId); } catch (e) { encounter = null; }
    }
    if (!encounter) {
      throw plainError(
        'This visit could not be found, so its report cannot be printed. ' +
        'Open the patient to check the visit, then try again.',
        'visit_not_found');
    }

    var resolvedVisitId = encVisitId(encounter) || visitId;
    if (!resolvedVisitId) {
      throw plainError(
        'This visit could not be found, so its report cannot be printed. ' +
        'Open the patient to check the visit, then try again.',
        'visit_not_found');
    }
    if (encounter.deletedAt || encounter.deleted ||
        /^(deleted|cancelled)$/i.test(String(encounter.status || ''))) {
      throw plainError(
        'This visit was deleted or cancelled, so its report cannot be printed. ' +
        'Open the patient to check what happened to the visit.',
        'visit_deleted');
    }

    // Orders: server encounter first, snapshot copy as fallback when
    // the row copy is empty (legacy/migrated snapshots).
    var orders = (encounter.orders || []).filter(isValidated);
    if (!orders.length) {
      var snap = byVisit(snapEncs, resolvedVisitId);
      if (snap && snap !== encounter) orders = (snap.orders || []).filter(isValidated);
    }
    // One patient only: never print another patient's orders under
    // this patient, whatever shape the ids arrived in.
    if (patientId) {
      var foreign = orders.some(function (o) {
        return o.patientId && normId(o.patientId) !== patientId;
      });
      var encPatient = normId(encounter.patientId);
      if (foreign || (encPatient && encPatient !== patientId && !orders.length)) {
        throw plainError(
          'This visit belongs to a different patient, so it cannot be ' +
          'printed from here. Open the patient and choose their own visit.',
          'visit_patient_mismatch');
      }
      orders = orders.filter(function (o) {
        return !o.patientId || normId(o.patientId) === patientId;
      });
    }
    if (!orders.length) {
      throw plainError('No validated results for this visit yet.', 'no_validated_results');
    }
    var outEncounter = Object.assign({}, encounter, {
      visitId: resolvedVisitId, encounterId: resolvedVisitId,
      patientId: encounter.patientId || patientId, orders: encounter.orders || orders
    });
    return { encounter: outEncounter, orders: orders, visitId: resolvedVisitId };
  }

  var ov = null, st = null;

  function build() {
    if (ov) return;
    var style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
    ov = document.createElement('div');
    ov.className = 'rc-ov';
    ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', 'Report');
    ov.innerHTML =
      '<div class="rc-box">' +
        '<div class="rc-head"><div><h2 id="rcTitle">Report<span class="rc-ro">Read only</span></h2><p id="rcSub"></p></div><button class="rc-x" id="rcClose" aria-label="Close">×</button></div>' +
        '<div class="rc-main">' +
          '<div class="rc-side" id="rcSide"></div>' +
          '<div class="rc-prev"><iframe id="rcFrame" title="Report preview" sandbox="allow-same-origin"></iframe><div class="rc-msg" id="rcMsg">Loading report…</div></div>' +
        '</div>' +
        '<div class="rc-send" id="rcSend"></div>' +
        '<div class="rc-foot" id="rcFoot"></div>' +
      '</div>';
    document.body.appendChild(ov);
    ov.querySelector('#rcClose').addEventListener('click', close);
    ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && ov.classList.contains('show')) close(); });
  }

  function close() { if (!ov) return; ov.classList.remove('show'); document.body.style.overflow = ''; st = null; ov.querySelector('#rcFrame').srcdoc = ''; }
  function $(id) { return ov.querySelector('#' + id); }

  /* ---------- building the report context ---------- */
  function selectedOrders() {
    var boxes = ov.querySelectorAll('.rc-chk'); var out = [];
    Array.prototype.forEach.call(boxes, function (b) { if (b.checked) out.push(st.orders[Number(b.getAttribute('data-i'))]); });
    return out;
  }
  function template() { var s = $('rcTemplate'); return s ? s.value : 'standard'; }
  function theme() { var s = $('rcTheme'); return s && s.value ? s.value : undefined; }
  function ctxFor(extra) {
    var c = { patient: st.patient, encounter: st.encounter, orders: selectedOrders(), theme: theme() };
    return Object.assign(c, extra || {});
  }

  function refreshPreview() {
    if (!st) return;
    var frame = $('rcFrame'), msg = $('rcMsg');
    try {
      var html;
      if (st.kind === 'scan') {
        html = window.lcPrintPreviewHTML('imaging', { patient: st.patient, encounter: { visitId: st.study.visitId, consultant: st.study.requestingDoctor || st.study.consultant, requestingDoctor: st.study.requestingDoctor || st.study.consultant }, study: st.study, report: st.report, theme: theme() });
      } else if (template() === 'cumulative') {
        html = window.lcPrintPreviewHTML('cumulative', { patient: st.patient, theme: theme() });
      } else {
        var orders = selectedOrders();
        if (!orders.length) { frame.srcdoc = ''; msg.style.display = 'grid'; msg.textContent = 'Tick at least one test to see the report.'; return; }
        html = window.lcPrintPreviewHTML('standard', ctxFor());
      }
      msg.style.display = 'none';
      frame.srcdoc = html;
    } catch (e) {
      msg.style.display = 'grid'; msg.textContent = 'Could not build the preview: ' + e.message;
    }
  }

  /* ---------- actions ---------- */
  /* v8.9.18: printing or sending a validated report marks it Delivered
     (who/when/channel on the server). Preview/opening never does. */
  async function markDelivered(channel) {
    if (!st || !window.lcApiFetch) return;
    try {
      if (st.kind === 'scan') {
        if (st.studyId) await window.lcApiFetch('/imaging/studies/' + encodeURIComponent(st.studyId) + '/delivered',
          { method: 'POST', body: JSON.stringify({ channel: channel }) });
      } else {
        // Cumulative prints every validated order on the visit.
        var orders = template() === 'cumulative' ? (st.orders || []) : selectedOrders();
        for (var i = 0; i < orders.length; i++) {
          if (!orders[i].id || !st.visitId) continue;
          await window.lcApiFetch('/encounters/' + encodeURIComponent(st.visitId) +
            '/orders/' + encodeURIComponent(orders[i].id) + '/delivered',
            { method: 'POST', body: JSON.stringify({ channel: channel }) });
          orders[i].status = 'Delivered'; orders[i].resultStatus = 'Delivered';
        }
      }
      if (typeof st.onChange === 'function') st.onChange();
    } catch (e) { /* delivery marking must never block printing/sending */ }
  }


  function printPlain() {
    if (!st) return;
    try {
      var ok;
      if (st.kind === 'scan') ok = window.lcPrintImagingReport(st.study, st.report);
      else if (template() === 'cumulative') ok = window.lcPrintOpen('cumulative', { patient: st.patient, theme: theme() });
      else {
        var orders = selectedOrders();
        if (!orders.length) { toast('Tick at least one test to print', 'warning'); return; }
        try { window.lcSetPrintTitle && window.lcSetPrintTitle(st.patient, st.encounter.visitId); } catch (e) {}
        ok = window.lcPrintOpen('standard', ctxFor());
      }
      // Only an actually-opened print window counts as delivered:
      // a blocked popup (ok === false) must not mark anything.
      if (ok === false) { toast('Allow popups to print. Nothing was marked delivered.', 'warning'); return ok; }
      audit('report.printed', { entity: 'encounter', entityId: st.visitId, patientId: st.patientId, visitId: st.visitId, note: 'Printed from report window (' + (st.kind === 'scan' ? 'scan' : template()) + ')' });
      markDelivered('print');
      return ok;
    } catch (e) { toast('Could not print: ' + e.message, 'error'); }
  }

  /* v8.9.32: Save as PDF / Word — the same one-patient report
     that prints. Saving a file on this computer is NOT delivery
     to the patient, so it never marks Delivered; it is audited. */
  async function savePlain(kind, btn) {
    if (!st) return;
    var save = kind === 'word' ? window.lcPrintSaveWord : window.lcPrintSavePdf;
    if (typeof save !== 'function') { toast('Save is not available on this page yet. Refresh and try again.', 'error'); return; }
    if (btn) btn.disabled = true;
    try {
      var ok;
      if (st.kind === 'scan') {
        ok = await save('imaging', {
          patient: st.patient,
          encounter: { visitId: st.study.visitId, consultant: st.study.requestingDoctor || st.study.consultant, requestingDoctor: st.study.requestingDoctor || st.study.consultant },
          study: st.study, report: st.report, theme: theme()
        });
      } else if (template() === 'cumulative') {
        ok = await save('cumulative', { patient: st.patient, theme: theme() });
      } else {
        var orders = selectedOrders();
        if (!orders.length) { toast('Tick at least one test to save', 'warning'); return; }
        ok = await save('standard', ctxFor());
      }
      if (ok) {
        audit(kind === 'word' ? 'report.saved_word' : 'report.saved_pdf',
          { entity: 'encounter', entityId: st.visitId, patientId: st.patientId, visitId: st.visitId,
            note: 'Saved as ' + (kind === 'word' ? 'Word' : 'PDF') + ' from report window (' + (st.kind === 'scan' ? 'scan' : template()) + ')' });
      }
    } catch (e) { toast('Could not save: ' + e.message, 'error'); }
    finally { if (btn) btn.disabled = false; }
  }

  async function printWithQr() {
    if (!st || st.kind !== 'lab') return;
    var orders = selectedOrders();
    if (!orders.length) { toast('Tick at least one test to print', 'warning'); return; }
    if (template() === 'cumulative') { toast('The QR code is added to the standard report. Switch the report type to Standard.', 'warning'); return; }
    var btn = $('rcQr'); btn.disabled = true;
    try {
      var qrOk = await window.lcPrintStandardWithSecureQr(ctxFor());
      if (qrOk === false) { toast('Allow popups to print. Nothing was marked delivered.', 'warning'); return; }
      audit('report.printed', { entity: 'encounter', entityId: st.visitId, patientId: st.patientId, visitId: st.visitId, note: 'Printed with secure QR from report window' });
      markDelivered('print-qr');
    } catch (e) { toast('Could not print with QR: ' + e.message, 'error'); }
    finally { btn.disabled = false; }
  }

  function openSend(channel) {
    var box = $('rcSend');
    if (channel === 'email') {
      st.channel = 'email';
      box.innerHTML =
        '<div class="rc-row">' +
          '<div><label>Email address on file</label><input id="rcTo" type="text" value="' + esc(st.email || '') + '" placeholder="patient@example.com" readonly></div>' +
          '<div><label>Link stays valid for</label><select id="rcTtl"><option value="24">24 hours</option><option value="48">48 hours</option><option value="72">3 days</option><option value="168">7 days</option></select></div>' +
          '<div><label>Note (optional)</label><input id="rcNote" type="text" placeholder="Internal note"></div>' +
          '<div><button class="rc-b g" id="rcGo">Check opt-in &amp; create secure link</button></div>' +
        '</div>' +
        '<div style="font-size:12px;color:#3C5E4A;margin-top:8px">The email goes to the address the patient opted in with (change it on the Email Messages page). ' +
        'The PIN is shown here once, before anything is sent — copy it and give it to the patient separately. ' +
        'The email contains the secure link only: no results, no PIN.</div>' +
        '<div id="rcEmailMsg" style="font-size:12px;font-weight:700;color:#BE3428;margin-top:8px"></div>';
      box.classList.add('show');
      $('rcGo').addEventListener('click', createAndSend);
      return;
    }
    var ph = { whatsapp: '+233244123456', email: 'patient@example.com', telegram: 'Recipient label (you choose the chat in Telegram)' }[channel];
    var pre = channel === 'whatsapp' ? (st.mobile || '') : channel === 'email' ? (st.email || '') : (st.patientName || '');
    var name = { whatsapp: 'WhatsApp', email: 'Email', telegram: 'Telegram' }[channel];
    st.channel = channel;
    box.innerHTML =
      '<div class="rc-row">' +
        '<div><label>' + name + ' ' + (channel === 'email' ? 'address' : channel === 'whatsapp' ? 'number' : 'label') + '</label><input id="rcTo" type="text" value="' + esc(pre) + '" placeholder="' + esc(ph) + '"></div>' +
        '<div><label>Link stays valid for</label><select id="rcTtl"><option value="24">24 hours</option><option value="48">48 hours</option><option value="72">3 days</option><option value="168">7 days</option></select></div>' +
        '<div><label>Note (optional)</label><input id="rcNote" type="text" placeholder="Internal note"></div>' +
        '<div><button class="rc-b g" id="rcGo">Create secure link</button></div>' +
      '</div>' +
      '<div style="font-size:12px;color:#3C5E4A;margin-top:8px">This creates a PIN-protected link for ' + (selectedOrders().length || 'the selected') + ' test(s). The PIN is shown here once — copy it before opening ' + name + '. The message contains the link only: no results, no PIN. You press Send yourself.</div>';
    box.classList.add('show');
    $('rcGo').addEventListener('click', createAndSend);
    $('rcTo').focus();
  }

  async function createAndSend() {
    var to = ($('rcTo').value || '').trim();
    if (!to && st.channel !== 'email') { toast('Enter who to send it to', 'warning'); return; }
    var orders = selectedOrders();
    if (!orders.length) { toast('Tick at least one test to send', 'warning'); return; }
    var go = $('rcGo'); go.disabled = true;
    if (st.channel === 'email') {
      // Opt-in first: never create a link/PIN for a patient who has not
      // agreed to email, and never email an address they did not opt in with.
      var emailMsg = $('rcEmailMsg');
      function emailBlocked(text) {
        if (emailMsg) emailMsg.textContent = text;
        toast(text, 'warning');
        go.disabled = false;
      }
      try {
        var optData = await window.lcApiFetch('/email/optins?search=' + encodeURIComponent(st.patientId));
        var optRows = (optData && (optData.patients || optData.optins || optData.items)) || [];
        var optin = optRows.find(function (r) { return r.patientId === st.patientId; });
        if (!optin || !optin.optedIn) {
          emailBlocked('This patient has not opted in to email notifications, so no email was sent and no link was created. ' +
            'With the patient\'s permission, opt them in on the Email Messages page (or tick Email notifications at registration), then try again.');
          return;
        }
        to = String(optin.email || to || '').trim();
        if (!to) {
          emailBlocked('This patient opted in to email but has no email address on file. Add one on the Email Messages page, then try again.');
          return;
        }
      } catch (e) {
        emailBlocked(e && e.status === 403
          ? 'Email sending is available to administrators, reception and billing staff only. Ask front desk to send it, or use WhatsApp instead.'
          : 'Could not check the patient\'s email opt-in: ' + (((e.data || {}).message) || e.message) + ' No link was created.');
        return;
      }
    }
    try {
      var d = await window.lcCreateDelivery({
        reportRef: 'LAB-' + st.visitId + '-' + new Date().toISOString().slice(0, 10),
        patientId: st.patientId, visitId: st.visitId, channel: st.channel, recipient: to,
        recipientName: st.patientName || '', ttlHours: Number($('rcTtl').value) || 24, note: ($('rcNote').value || '').trim()
      });
      // PIN first, channel second: staff copy the PIN before any tab opens,
      // and a blocked pop-up can never lose it.
      var isEmail = st.channel === 'email';
      var channelName = { whatsapp: 'WhatsApp', email: 'Gmail', telegram: 'Telegram' }[st.channel] || st.channel;
      $('rcSend').innerHTML =
        '<div class="rc-pin"><div><div style="font-size:11px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#4A6B58">PIN for the patient — shown once, copy it now</div><b>' + esc(d.pin) + '</b></div>' +
        '<span>1) Copy the PIN. 2) ' + (isEmail
          ? 'Queue the email to ' + esc(to) + ' (secure link only — no results, no PIN in the email).'
          : 'Open ' + channelName + ' and press Send (link only — no results, no PIN in that message).') +
        ' 3) Give the patient the PIN separately, e.g. by phone/SMS. If the PIN is lost, reissue from Delivery History — the old link stops working.</span>' +
        '<button class="rc-b" id="rcCopyPin">Copy PIN</button>' +
        '<button class="rc-b" id="rcCopy">Copy link</button>' +
        '<button class="rc-b" id="rcCopyMsg">Copy message</button>' +
        (isEmail ? '<button class="rc-b g" id="rcQueueEmail">Queue email to patient</button>' : '') +
        '<button class="rc-b' + (isEmail ? '' : ' g') + '" id="rcOpen">' + (isEmail ? 'Open Gmail instead' : 'Open ' + channelName) + '</button></div>' +
        '<div id="rcSendNote" style="font-size:12px;color:#3C5E4A;margin-top:8px"></div>';
      function copyText(text, label) {
        function done() { toast(label + ' copied', 'success'); }
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { toast('Could not copy — select and copy manually', 'warning'); });
        else toast('Copy not available — select and copy manually', 'warning');
      }
      $('rcCopyPin').addEventListener('click', function () { copyText(d.pin, 'PIN'); });
      $('rcCopy').addEventListener('click', function () { copyText(window.lcDeliveryViewerURL(d.id), 'Link'); });
      $('rcCopyMsg').addEventListener('click', function () { copyText(window.lcDeliveryMessageText(d), 'Message (link only)'); });
      $('rcOpen').addEventListener('click', function () {
        var opened = false;
        try {
          if (st.channel === 'whatsapp') opened = window.lcSendWhatsAppDelivery(d);
          else if (st.channel === 'email') opened = window.lcSendEmailDelivery(d);
          else opened = window.lcSendTelegramDelivery(d);
        } catch (e) { opened = false; }
        audit('report.sent', { entity: 'encounter', entityId: st.visitId, patientId: st.patientId, visitId: st.visitId, note: 'Secure link composer opened via ' + st.channel });
        // Delivered only once the channel actually opens (creating
        // the link/PIN alone delivers nothing).
        if (opened) markDelivered(st.channel || 'secure-link');
        $('rcSendNote').textContent = opened
          ? channelName + ' is open in a new tab. Press Send there, then give the patient the PIN separately.'
          : 'Your browser blocked the new tab. The PIN above is still valid — use Copy message and paste it yourself, or allow pop-ups and click Open again.';
      });
      var queueBtn = $('rcQueueEmail');
      if (queueBtn) {
        var queuePatientId = st.patientId, queueVisitId = st.visitId, queueTo = to;
        queueBtn.addEventListener('click', async function () {
          queueBtn.disabled = true;
          try {
            var expires = d.expiresAt
              ? new Date(d.expiresAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
              : 'soon';
            // Link + expiry only. The PIN is never put in the email.
            var r = await window.lcApiFetch('/email/send', {
              method: 'POST',
              body: JSON.stringify({
                template: 'results_ready',
                patientId: queuePatientId,
                visitId: queueVisitId,
                deliveryId: d.id,
                vars: { link: window.lcDeliveryViewerURL(d.id), expiresAt: expires }
              })
            });
            var msg = (r && (r.message || r.email)) || r || {};
            audit('report.sent', { entity: 'encounter', entityId: queueVisitId, patientId: queuePatientId, visitId: queueVisitId, note: 'Results-ready email queued (secure link only; PIN given separately)' });
            queueBtn.textContent = 'Email queued';
            var note = $('rcSendNote');
            if (note) note.textContent = 'Email ' + (msg.status || 'queued') + ' to ' + queueTo +
              '. Give the patient the PIN separately — it is not in the email.';
            toast('Email ' + (msg.status || 'queued') + ' to ' + queueTo, 'success');
            markDelivered('email');
          } catch (e) {
            queueBtn.disabled = false;
            var detail = ((e.data || {}).message) || e.message || 'unknown error';
            var failNote = $('rcSendNote');
            if (failNote) failNote.textContent = e && e.status === 403
              ? 'Your role cannot queue email (administrators, reception and billing only). The PIN above is still valid — copy the message or open Gmail instead.'
              : 'Email not queued: ' + detail + ' The PIN above is still valid — copy the message or open Gmail instead.';
            toast('Email not queued: ' + detail, 'error');
          }
        });
      }
      // Not delivered yet: the link exists, nothing has been sent.
      // markDelivered runs when the channel opens / email queues.
      if (typeof st.onChange === 'function') st.onChange();
    } catch (e) { toast('Could not create the link: ' + e.message, 'error'); go.disabled = false; }
  }

  function tellPatient() {
    var phone = String(st.mobile || '').replace(/\D/g, '');
    var facility = '';
    try { facility = (window.lcSettings && window.lcSettings.get('facilityName')) || ''; } catch (e) {}
    var msg = 'Hello ' + (st.patientName || '') + ', your ' + (st.kind === 'scan' ? 'scan report' : 'results') + ' from ' + (facility || 'the centre') + ' are ready. Please come for collection.';
    var url = 'https://wa.me/' + phone + '?text=' + encodeURIComponent(msg);
    if (!phone) { toast('No phone number on file. WhatsApp will ask you to choose a contact.', 'info'); url = 'https://wa.me/?text=' + encodeURIComponent(msg); }
    window.open(url, '_blank');
  }

  /* ---------- opening ---------- */
  async function open(opts) {
    build();
    opts = opts || {};
    st = { kind: opts.kind === 'scan' ? 'scan' : 'lab', patientId: normId(opts.patientId),
      visitId: normId(opts.visitId || opts.encounterId), orderId: normId(opts.orderId),
      studyId: opts.studyId,
      patientName: opts.patientName || '', mobile: opts.mobile || '', email: opts.email || '', onChange: opts.onChange, orders: [] };
    var mine = st;
    $('rcTitle').innerHTML = (st.kind === 'scan' ? 'Scan report' : 'Laboratory report') + '<span class="rc-ro">Read only</span>';
    $('rcSub').textContent = (st.patientName ? st.patientName + ' · ' : '') + (st.visitId || '');
    $('rcSide').innerHTML = '';
    $('rcSend').classList.remove('show'); $('rcSend').innerHTML = '';
    $('rcFoot').innerHTML = '<button class="rc-b" id="rcCancel">Close</button>';
    $('rcCancel').addEventListener('click', close);
    $('rcMsg').style.display = 'grid'; $('rcMsg').textContent = 'Loading report…';
    $('rcFrame').srcdoc = '';
    ov.classList.add('show'); document.body.style.overflow = 'hidden';

    try {
      if (!window.lcPrintPreviewHTML) throw new Error('Print module is not loaded on this page.');
      var patient = await window.lcApiGetPatient(st.patientId);
      if (st !== mine) return;
      if (!patient) {
        throw plainError('This patient could not be found, so the report cannot be printed. Refresh the page and try again.', 'patient_not_found');
      }
      st.patient = patient;
      if (!st.patientName) { st.patientName = patient.fullName || ''; $('rcSub').textContent = st.patientName + ' · ' + (st.visitId || ''); }
      if (!st.mobile) st.mobile = patient.mobile || '';
      if (!st.email) st.email = patient.email || '';

      if (st.kind === 'scan') {
        var detail = await window.lcApiFetch('/activity/scan/' + encodeURIComponent(st.studyId));
        if (st !== mine) return;
        st.study = detail.study;
        st.report = detail.report;
        if (!st.report) throw new Error('This study has no report yet.');
        var lcLabel = st.study.lifecycleLabel ||
          (window.LcImagingSync ? window.LcImagingSync.lifecycleLabel(st.study) : st.study.status || '');
        var rs = st.study.reportState || {};
        $('rcSide').innerHTML = '<label class="t">Study</label><div style="font-size:13px;font-weight:600">' + esc(st.study.studyDescription || st.study.modality || 'Scan') + '</div>' +
          '<div style="font-size:12px;color:#6B6890;margin-top:4px">' + esc(lcLabel) +
          (rs.version ? ' · report v' + esc(rs.version) : '') +
          (st.study.accessionNumber ? ' · Acc ' + esc(st.study.accessionNumber) : '') +
          (st.study.counts ? ' · ' + esc(st.study.counts.images || 0) + ' image(s)' : '') + '</div>' +
          ((st.study.imageCount === 0 || (st.study.counts && Number(st.study.counts.images || 0) === 0))
            ? '<div data-no-image-banner="1" style="background:#FBF0DA;color:#6B4300;border:1px solid #EBD3A0;border-left:5px solid #C98A12;border-radius:8px;padding:8px 10px;margin-top:8px;font-size:12px"><strong>⚠ No image attached</strong><br>Internal note only — this warning is not printed on the patient report.</div>'
            : '') +
          '<div style="font-size:12px;color:#6B6890;margin-top:4px">Signed by ' + esc(st.report.signedByName || st.study.reportedByName || '') +
          (st.report.signedAt ? ' · ' + esc(new Date(st.report.signedAt).toLocaleString('en-GB')) : '') +
          (st.report.amendedReason ? '<br>Amendment: ' + esc(st.report.amendedReason) : '') + '</div>' + styleBlock() +
          '<div style="font-size:12px;color:#6B6890;margin-top:14px">Scan reports can be read and printed here. Secure links currently cover laboratory results only.</div>';
      } else {
        var encs = [];
        try { encs = await window.lcApiGetEncounters(st.patientId) || []; } catch (e) { encs = []; }
        if (st !== mine) return;
        var resolved = await resolveLabVisit({
          patient: st.patient, patientId: st.patientId,
          encounters: encs, visitId: st.visitId, orderId: st.orderId,
          fetchEncounter: window.lcApiGetEncounter
            ? function (id) { return window.lcApiGetEncounter(id); }
            : null
        });
        if (st !== mine) return;
        st.encounter = resolved.encounter;
        st.visitId = resolved.visitId;
        st.orders = resolved.orders;
        // Cumulative preview reads patient.encounters: prefer the
        // server list, but keep snapshot visits the server missed.
        st.patient.encounters = encs.length ? encs : (st.patient.encounters || []);
        $('rcSub').textContent = (st.patientName ? st.patientName + ' · ' : '') + st.visitId;
        $('rcSide').innerHTML =
          '<label class="t">Report type</label><select id="rcTemplate"><option value="standard">Standard report (this visit)</option><option value="cumulative">Cumulative report (all results)</option></select>' +
          '<label class="t">Tests in this report</label><div id="rcTests">' + st.orders.map(function (o, i) {
            return '<label class="rc-test"><input type="checkbox" class="rc-chk" data-i="' + i + '" checked><span>' + esc(o.item || 'Test') + '</span></label>';
          }).join('') + '</div>' + styleBlock();
        $('rcSide').addEventListener('change', refreshPreview);
      }

      var foot = '<button class="rc-b" id="rcCancel2">Close</button><span class="rc-sp"></span>' +
        '<button class="rc-b" id="rcTell" title="Opens WhatsApp with a short note. No results or link in it.">Tell patient it is ready</button>';
      if (st.kind === 'lab') {
        foot += '<button class="rc-b" data-ch="whatsapp">Send by WhatsApp</button><button class="rc-b" data-ch="email">Send via Email</button><button class="rc-b" data-ch="telegram">Telegram</button>' +
          '<button class="rc-b" id="rcQr">Print with secure QR</button>';
      }
      foot += '<button class="rc-b" id="rcDelivered" title="Patient collected it another way">Mark delivered</button>' +
        '<button class="rc-b" id="rcSavePdf" title="Download this report as a PDF file">Save as PDF</button>' +
        '<button class="rc-b" id="rcSaveWord" title="Download this report as an editable Word file">Save as Word</button>' +
        '<button class="rc-b p" id="rcPrint">Print</button>';
      $('rcFoot').innerHTML = foot;
      $('rcCancel2').addEventListener('click', close);
      $('rcTell').addEventListener('click', tellPatient);
      $('rcPrint').addEventListener('click', printPlain);
      $('rcSavePdf').addEventListener('click', function (e) { savePlain('pdf', e.currentTarget); });
      $('rcSaveWord').addEventListener('click', function (e) { savePlain('word', e.currentTarget); });
      $('rcDelivered').addEventListener('click', async function () { await markDelivered('manual'); toast('Marked as delivered to the patient', 'success'); });
      var qr = $('rcQr'); if (qr) qr.addEventListener('click', printWithQr);
      Array.prototype.forEach.call(ov.querySelectorAll('[data-ch]'), function (b) { b.addEventListener('click', function () { openSend(b.getAttribute('data-ch')); }); });
      refreshPreview();
      audit('report.viewed', { entity: 'encounter', entityId: st.visitId, patientId: st.patientId, visitId: st.visitId, note: 'Opened in report window (read only)' });
    } catch (e) {
      if (st !== mine) return;
      var msg = $('rcMsg');
      msg.style.display = 'grid';
      msg.innerHTML = '<div><p style="margin:0 0 14px">' +
        esc(e.message || 'Could not load the report.') + '</p>' +
        (st.patientId
          ? '<a class="rc-b p" style="text-decoration:none" href="patient-registration.html?profile=' +
            encodeURIComponent(st.patientId) + '">Open patient</a> '
          : '') +
        '<button class="rc-b" id="rcErrClose">Close</button></div>';
      var errClose = $('rcErrClose');
      if (errClose) errClose.addEventListener('click', close);
    }
  }

  function styleBlock() {
    var themes = [];
    try { themes = window.lcPrintThemes ? window.lcPrintThemes() : []; } catch (e) {}
    if (!themes.length) return '';
    var cur = ''; try { cur = (window.lcSettings && window.lcSettings.get('printTheme')) || ''; } catch (e) {}
    return '<label class="t">Print style</label><select id="rcTheme">' + themes.map(function (t) {
      return '<option value="' + esc(t.id) + '"' + (t.id === cur ? ' selected' : '') + '>' + esc(t.label) + '</option>';
    }).join('') + '</select>';
  }

  window.lcReportCentre = { open: open, close: close, resolveLabVisit: resolveLabVisit };
  document.addEventListener('change', function (e) { if (ov && ov.contains(e.target) && e.target.id === 'rcTheme') refreshPreview(); });
})();
