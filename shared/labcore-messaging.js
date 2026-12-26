/* v8.8.2: Email/WhatsApp in-progress mask.
   While a channel is not marked live by an admin, patient-facing send
   buttons show "… — in progress" and are disabled (with tooltip)
   instead of failing. Admin setup/test on the channel pages is NOT
   masked. Status comes from GET /api/settings/messaging-status. */
(function () {
  'use strict';
  var statusPromise = null;
  var status = null;

  window.lcMessagingStatus = function () {
    if (!statusPromise) {
      statusPromise = (window.lcApiFetch
        ? window.lcApiFetch('/settings/messaging-status')
        : Promise.reject(new Error('api not ready')))
        .then(function (s) { status = s; return s; })
        .catch(function () {
          // Fail masked: never offer a send we cannot confirm is live.
          status = { email: { live: false, inProgress: true }, whatsapp: { live: false, inProgress: true } };
          return status;
        });
    }
    return statusPromise;
  };

  function channelOf(el) {
    var ch = el.getAttribute && (el.getAttribute('data-ch') || el.getAttribute('data-channel'));
    if (ch === 'whatsapp' || ch === 'email') return ch;
    var id = (el.id || '').toLowerCase();
    if (id.indexOf('whatsapp') >= 0) return 'whatsapp';
    if (id.indexOf('email') >= 0) return 'email';
    var t = (el.textContent || '').toLowerCase();
    if (/send.*whatsapp|whatsapp.*send/.test(t)) return 'whatsapp';
    if (/send.*e-?mail|e-?mail.*send/.test(t)) return 'email';
    return null;
  }

  function maskButton(el, channel) {
    if (el.dataset.lcMasked) return;
    el.dataset.lcMasked = channel;
    var label = channel === 'whatsapp' ? 'WhatsApp' : 'Email';
    el.dataset.lcOriginalText = el.textContent;
    if (el.classList.contains('channel-card')) {
      var desc = el.querySelector('.desc');
      if (desc) desc.textContent = 'In progress — not sending yet';
      el.style.pointerEvents = 'none';
    } else {
      el.textContent = label + ' — in progress';
    }
    el.title = label + ' sending is still in progress — setup is not finished yet, so messages are not sending. An administrator can mark ' + label + ' live once connected.';
    el.setAttribute('aria-disabled', 'true');
    if ('disabled' in el) el.disabled = true;
    el.classList.add('lc-in-progress-btn');
    el.style.opacity = '.55';
    el.style.cursor = 'not-allowed';
  }

  function applyMask(root) {
    if (!status) return;
    var scope = root && root.querySelectorAll ? root : document;
    scope.querySelectorAll('button, .channel-card, [data-ch]').forEach(function (el) {
      // Never mask the admin channel pages' own setup/test controls.
      if (/^(email|whatsapp)\.html$/.test(location.pathname.split('/').pop())) return;
      var ch = channelOf(el);
      if (ch && status[ch] && status[ch].inProgress) maskButton(el, ch);
    });
  }
  window.lcApplyMessagingMask = applyMask;

  function init() {
    window.lcMessagingStatus().then(function () {
      applyMask(document);
      // Dynamic buttons (sonographer/report centre) appear later.
      var obs = new MutationObserver(function () { applyMask(document); });
      obs.observe(document.body, { childList: true, subtree: true });
      setTimeout(function () { obs.disconnect(); }, 60000);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
