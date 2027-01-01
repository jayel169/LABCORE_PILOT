/* shared/labcore-cancel-refund.js — v8.9.36 combined Cancel test + refund.
   One modal used by Diagnostic Requests (Edit tests) and the Payments
   preview drawer. The preview is always server-computed; this file
   never derives money from client-side order objects.
   window.lcCancelRefund.open({ patientId, visitId, orderId, onDone }) */
(function () {
  'use strict';
  if (window.lcCancelRefund) return;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) {
    return 'GHS ' + (Number(n) || 0).toLocaleString(undefined,
      { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function toast(msg, type) {
    if (window.lcToast) window.lcToast(msg, type || 'info');
  }

  var state = null;

  function close() {
    var el = document.getElementById('lcCancelRefundModal');
    if (el) el.remove();
    document.removeEventListener('keydown', onKey, true);
    if (state && state.returnFocus && state.returnFocus.focus) {
      try { state.returnFocus.focus(); } catch (e) {}
    }
    state = null;
  }
  function onKey(e) {
    if (e.key === 'Escape' && state && !state.busy) { e.preventDefault(); close(); }
  }

  function row(label, value, strong) {
    return '<div style="display:flex;justify-content:space-between;gap:14px;padding:6px 0;' +
      'border-bottom:1px solid #f0eef6;font-size:14px">' +
      '<span style="color:#5F5B75">' + esc(label) + '</span>' +
      '<span style="text-align:right;' + (strong ? 'font-weight:700' : '') + '">' +
      esc(value) + '</span></div>';
  }

  function render(p) {
    var body = document.getElementById('lcCrBody');
    var foot = document.getElementById('lcCrFoot');
    if (!body || !foot) return;
    var html = '';
    html += row('Patient', p.patientName || p.patientId, true);
    html += row('Visit ID', p.visitId);
    html += row('Test', p.item, true);
    html += row('Order ID', p.orderId);
    if (p.specimenId) html += row('Specimen / sample ID', p.specimenId);
    if (p.accessionNumber) html += row('Accession number', p.accessionNumber);
    html += row('Stage', p.stageLabel);
    html += row('Test price', money(p.testAmount));
    html += row('Visit billed', money(p.billed));
    html += row('Visit paid', money(p.paid));
    html += row('Balance now', money(p.balance));
    html += row('Refundable on visit', money(p.refundable));

    if (p.alreadyCancelled) {
      html += '<div role="alert" style="margin-top:14px;padding:12px;border-radius:10px;' +
        'background:#EEF2F7;color:#33475B;font-size:14px">This test is already ' +
        'cancelled. Its visit, specimen and receipt IDs stay reserved and are ' +
        'never given to anyone else.</div>';
      body.innerHTML = html;
      foot.innerHTML = '<button type="button" class="btn" id="lcCrCloseBtn">Close</button>';
      bindClose();
      return;
    }

    if (p.pendingRequestId) {
      html += '<div role="alert" style="margin-top:14px;padding:12px;border-radius:10px;' +
        'background:#FFF4E0;color:#7A4D00;font-size:14px"><strong>Already pending.</strong> ' +
        'A cancel test + refund request is awaiting administrator approval. The test ' +
        'is on hold — the lab must not run or validate it.</div>';
      body.innerHTML = html;
      foot.innerHTML = '<button type="button" class="btn" id="lcCrCloseBtn">Close</button>';
      bindClose();
      return;
    }

    if (p.refundOnly) {
      html += '<div role="alert" style="margin-top:14px;padding:12px;border-radius:10px;' +
        'background:#FFF4E0;color:#7A4D00;font-size:14px"><strong>Validated result — ' +
        'refund only.</strong> ' + esc(p.warning || '') + '</div>';
      html += '<label style="display:block;margin-top:14px;font-size:13px;font-weight:600">' +
        'Refund amount (max ' + money(p.maxRefund) + ')' +
        '<input id="lcCrAmount" type="number" min="0" step="0.01" inputmode="decimal" ' +
        'value="' + Number(p.suggestedRefund || 0).toFixed(2) + '" ' +
        'style="display:block;width:100%;margin-top:6px;padding:10px;border:1px solid #ccc;' +
        'border-radius:8px;font-size:16px"></label>';
      html += reasonField();
      html += confirmField('I understand the result stays ' + p.stage +
        ' and is not cancelled; only a refund is requested and the balance ' +
        'reopens when an administrator approves it.');
      body.innerHTML = html;
      foot.innerHTML =
        '<button type="button" class="btn" id="lcCrCloseBtn">Back</button>' +
        '<button type="button" class="btn btn-primary" id="lcCrSubmitBtn">' +
        'Request refund only</button>';
      bindClose();
      document.getElementById('lcCrSubmitBtn').addEventListener('click', submitRefundOnly);
      return;
    }

    html += row('Bill after cancellation', money(p.billedAfter), true);
    html += row('Suggested refund', money(p.suggestedRefund), true);
    html += row('Balance after suggested refund', money(p.balanceAfterSuggested));
    if (p.overpaymentAfterSuggested > 0) {
      html += row('Still refund-due after that', money(p.overpaymentAfterSuggested));
    }
    html += '<div style="margin-top:14px;padding:12px;border-radius:10px;background:#EEF6F1;' +
      'color:#1E4D33;font-size:14px">On administrator approval the test and specimen ' +
      'are cancelled, the bill line is voided, the lab and reception are notified, ' +
      'and the refund is completed with a credit note. Until approval the test is ' +
      '<strong>on hold</strong> and must not be run or validated. Visit, specimen, ' +
      'receipt and payment IDs stay reserved forever — never reused.</div>';
    html += '<label style="display:block;margin-top:14px;font-size:13px;font-weight:600">' +
      'Refund amount (0 to ' + money(p.maxRefund) + ')' +
      '<input id="lcCrAmount" type="number" min="0" step="0.01" inputmode="decimal" ' +
      'value="' + Number(p.suggestedRefund || 0).toFixed(2) + '" ' +
      'style="display:block;width:100%;margin-top:6px;padding:10px;border:1px solid #ccc;' +
      'border-radius:8px;font-size:16px"></label>' +
      '<div id="lcCrAmountHint" style="font-size:12.5px;color:#5F5B75;margin-top:6px"></div>';
    html += reasonField();
    html += confirmField('I understand this cancels the test and specimen and ' +
      'requests the refund above. Money moves only when an administrator approves ' +
      '(the requester cannot approve their own request).');
    body.innerHTML = html;
    foot.innerHTML =
      '<button type="button" class="btn" id="lcCrCloseBtn">Back</button>' +
      '<button type="button" class="btn btn-primary" id="lcCrSubmitBtn">' +
      'Cancel test &amp; request refund</button>';
    bindClose();
    var amountInput = document.getElementById('lcCrAmount');
    var hint = document.getElementById('lcCrAmountHint');
    function updateHint() {
      var v = Number(amountInput.value) || 0;
      var balanceAfter = Math.max(0, p.billedAfter - (p.paid - v));
      var dueAfter = Math.max(0, (p.paid - v) - p.billedAfter);
      hint.textContent = v <= 0
        ? 'No refund: the test is cancelled immediately and no approval is needed.'
        : 'After approval: balance ' + money(balanceAfter) +
          (dueAfter > 0 ? ' · still refund-due ' + money(dueAfter) : '') +
          (balanceAfter > 0 && v > p.suggestedRefund
            ? ' — refunding more than suggested reopens a balance.' : '');
      document.getElementById('lcCrSubmitBtn').textContent = v <= 0
        ? 'Cancel test (no refund due)' : 'Cancel test & request refund';
    }
    amountInput.addEventListener('input', updateHint);
    updateHint();
    document.getElementById('lcCrSubmitBtn').addEventListener('click', submitCombined);
  }

  function reasonField() {
    return '<label style="display:block;margin-top:14px;font-size:13px;font-weight:600">' +
      'Reason (required)' +
      '<textarea id="lcCrReason" rows="3" placeholder="Why is this test being cancelled / refunded?" ' +
      'style="display:block;width:100%;margin-top:6px;padding:10px;border:1px solid #ccc;' +
      'border-radius:8px;font-size:16px"></textarea></label>';
  }
  function confirmField(text) {
    return '<label style="display:flex;gap:10px;align-items:flex-start;margin-top:14px;' +
      'font-size:13.5px;cursor:pointer"><input id="lcCrConfirm" type="checkbox" ' +
      'style="margin-top:3px;width:18px;height:18px"><span>' + esc(text) + '</span></label>';
  }
  function bindClose() {
    var b = document.getElementById('lcCrCloseBtn');
    if (b) b.addEventListener('click', close);
  }

  function readForm() {
    var amount = Number((document.getElementById('lcCrAmount') || {}).value);
    var reason = String((document.getElementById('lcCrReason') || {}).value || '').trim();
    var confirm = Boolean((document.getElementById('lcCrConfirm') || {}).checked);
    if (!Number.isFinite(amount) || amount < 0) {
      toast('Enter a refund amount of zero or more.', 'error'); return null;
    }
    if (reason.length < 5) {
      toast('Give a reason (at least 5 characters).', 'error'); return null;
    }
    if (!confirm) {
      toast('Tick the confirmation box first.', 'error'); return null;
    }
    return { amount: Math.round(amount * 100) / 100, reason: reason, confirm: true };
  }

  function setBusy(busy) {
    if (!state) return;
    state.busy = busy;
    var btn = document.getElementById('lcCrSubmitBtn');
    if (btn) { btn.disabled = busy; btn.textContent = busy ? 'Sending…' : btn.textContent; }
  }

  async function submitCombined() {
    if (!state || state.busy) return;
    var form = readForm();
    if (!form) return;
    setBusy(true);
    try {
      var out = await window.lcApiFetch('/refunds/cancel-test', {
        method: 'POST',
        body: JSON.stringify({
          patientId: state.patientId, visitId: state.visitId,
          orderId: state.orderId, amount: form.amount,
          reason: form.reason, confirm: true,
          idempotencyKey: state.idempotencyKey
        })
      });
      toast(out.message || 'Cancel test + refund request sent.', 'success');
      var done = state.onDone;
      close();
      if (done) done(out);
    } catch (e) {
      setBusy(false);
      toast(e.message || 'Could not send the cancel test + refund request.', 'error');
    }
  }

  async function submitRefundOnly() {
    if (!state || state.busy) return;
    var form = readForm();
    if (!form) return;
    if (form.amount <= 0) {
      toast('Enter a refund amount above zero.', 'error'); return;
    }
    setBusy(true);
    try {
      var out = await window.lcApiFetch('/refunds', {
        method: 'POST',
        body: JSON.stringify({
          patientId: state.patientId, visitId: state.visitId,
          kind: 'refund', amount: form.amount, reason: form.reason,
          idempotencyKey: state.idempotencyKey
        })
      });
      toast('Refund requested for administrator approval. The validated ' +
        'result stays on the record and is not cancelled.', 'success');
      var done = state.onDone;
      close();
      if (done) done(out);
    } catch (e) {
      setBusy(false);
      toast(e.message || 'Could not request the refund.', 'error');
    }
  }

  async function open(opts) {
    opts = opts || {};
    close();
    state = {
      patientId: opts.patientId, visitId: opts.visitId, orderId: opts.orderId,
      onDone: opts.onDone || null, busy: false,
      returnFocus: document.activeElement,
      idempotencyKey: 'cancel-refund-' + opts.orderId + '-' +
        Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
    };
    var wrap = document.createElement('div');
    wrap.id = 'lcCancelRefundModal';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'lcCrTitle');
    wrap.style.cssText = 'position:fixed;inset:0;background:rgba(20,18,40,.55);' +
      'z-index:21000;overflow:auto;padding:14px;box-sizing:border-box';
    wrap.innerHTML =
      '<div style="background:#fff;border-radius:14px;max-width:620px;width:100%;' +
      'margin:18px auto;box-shadow:0 18px 50px rgba(0,0,0,.25);box-sizing:border-box">' +
      '<div style="display:flex;justify-content:space-between;align-items:flex-start;' +
      'gap:12px;padding:18px 20px 0">' +
      '<div><h2 id="lcCrTitle" style="margin:0;font-size:19px">Cancel test + refund</h2>' +
      '<p style="margin:4px 0 0;color:#666;font-size:13px">Check the exact test, ' +
      'stage and money before sending.</p></div>' +
      '<button type="button" class="btn btn-sm" id="lcCrXBtn" aria-label="Close">Close</button></div>' +
      '<div id="lcCrBody" style="padding:14px 20px;max-height:calc(100dvh - 190px);overflow:auto">' +
      '<p style="color:#666">Loading preview…</p></div>' +
      '<div id="lcCrFoot" style="display:flex;gap:10px;flex-wrap:wrap;justify-content:flex-end;' +
      'padding:14px 20px 18px;border-top:1px solid #eee"></div></div>';
    document.body.appendChild(wrap);
    document.addEventListener('keydown', onKey, true);
    wrap.addEventListener('click', function (e) {
      if (e.target === wrap && state && !state.busy) close();
    });
    document.getElementById('lcCrXBtn').addEventListener('click', function () {
      if (state && !state.busy) close();
    });
    try {
      var p = await window.lcApiFetch('/refunds/cancel-test/preview?patientId=' +
        encodeURIComponent(opts.patientId) + '&visitId=' +
        encodeURIComponent(opts.visitId) + '&orderId=' +
        encodeURIComponent(opts.orderId));
      if (!state) return;
      state.preview = p;
      var title = document.getElementById('lcCrTitle');
      if (title && p.refundOnly) title.textContent = 'Refund only — validated result';
      render(p);
      var first = document.getElementById('lcCrAmount') ||
        document.getElementById('lcCrCloseBtn');
      if (first) first.focus();
    } catch (e) {
      var body = document.getElementById('lcCrBody');
      if (body) {
        body.innerHTML = '<div role="alert" style="padding:12px;border-radius:10px;' +
          'background:#FBE9E7;color:#8F1D17;font-size:14px">' +
          esc(e.message || 'Could not load the preview.') + '</div>';
      }
      var foot = document.getElementById('lcCrFoot');
      if (foot) {
        foot.innerHTML = '<button type="button" class="btn" id="lcCrCloseBtn">Close</button>';
        bindClose();
      }
    }
  }

  window.lcCancelRefund = { open: open, close: close };
})();
