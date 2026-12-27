// shared/labcore-messages.js — v8.9.13 global message layer.
//
// Jacob (2026-12-27): "The messages are still showing behind the modal
// box." The v8.9.12 fix only raised the shared toast container's
// z-index in labcore-polish.css. That was not enough because:
//   1. shared CSS was served with a 1-hour cache, so his phone kept
//      the old stylesheet (toast z-index 90, under modal overlays);
//   2. several pages show messages as inline banners (#pageAlert) in
//      the page flow — a modal overlay always covers those;
//   3. page toast containers lived wherever the page put them, with
//      page-specific positioning the polish layer only partly fixed.
//
// This module is the ONE top layer for messages. It is loaded on every
// page (versioned URL, so it can never be a stale cached copy) and:
//   - owns #lc-message-layer, appended to <body> and re-appended last
//     on every message, position:fixed, z-index near the CSS maximum,
//     so no modal overlay/box, sidebar, pill or stacking context in
//     the page can cover it;
//   - provides window.lcMessage / window.lcToast (labcore-utils
//     delegates here) with a dismiss button, readable on phones,
//     pointer-events only on the message itself so it never blocks
//     modal controls, and auto-dismiss;
//   - adopts existing page toast containers (#toastContainer,
//     .toast-container, #lc-toast-container, #lc-notif-toasts) by
//     moving them to <body> and forcing top-layer positioning inline
//     (inline styles cannot be defeated by a stale stylesheet);
//   - mirrors inline #pageAlert banners into the top layer whenever
//     a modal is open, so an error raised from inside a modal is
//     seen immediately instead of hiding behind the overlay.
// Native alert()/confirm() are browser dialogs and cannot render
// behind page content; they are left as they are.
(function () {
  'use strict';
  if (window.__lcMessagesLoaded) return;
  window.__lcMessagesLoaded = true;

  var TOP_Z = 2147483000;
  var COLORS = {
    success: '#2B7A4B', error: '#B3261E', danger: '#B3261E',
    warning: '#9A6200', info: '#37688c'
  };

  function layer() {
    var el = document.getElementById('lc-message-layer');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lc-message-layer';
      el.setAttribute('aria-live', 'polite');
      el.style.cssText =
        'position:fixed;top:calc(10px + env(safe-area-inset-top,0px));' +
        'left:12px;right:12px;z-index:' + TOP_Z + ';display:flex;' +
        'flex-direction:column;align-items:center;gap:8px;' +
        'pointer-events:none;font-family:inherit;';
    }
    // Always the last element in <body>: even an equal z-index modal
    // appended later cannot paint over a message shown after it.
    if (document.body && el.parentNode !== document.body) document.body.appendChild(el);
    else if (document.body && document.body.lastElementChild !== el) document.body.appendChild(el);
    return el;
  }

  function dismiss(card) {
    if (!card || card.__lcGone) return;
    card.__lcGone = true;
    card.style.opacity = '0';
    card.style.transform = 'translateY(-6px)';
    setTimeout(function () { card.remove(); }, 220);
  }

  window.lcMessage = function (message, type, duration) {
    type = COLORS[type] ? type : 'info';
    var text = String(message == null ? '' : message).trim();
    if (!text) return null;
    var host = layer();
    // De-duplicate identical messages already on screen (the inline
    // banner mirror + a direct toast for the same event).
    var existing = host.querySelectorAll('.lc-message-card');
    for (var i = 0; i < existing.length; i++) {
      if (existing[i].getAttribute('data-lc-text') === text) return existing[i];
    }
    var card = document.createElement('div');
    card.className = 'lc-message-card lc-message-' + type;
    card.setAttribute('role', type === 'error' || type === 'danger' ? 'alert' : 'status');
    card.setAttribute('data-lc-text', text);
    card.style.cssText =
      'pointer-events:auto;width:min(520px,100%);box-sizing:border-box;' +
      'background:' + COLORS[type] + ';color:#fff;border-radius:10px;' +
      'padding:12px 14px;font-size:14px;font-weight:600;line-height:1.4;' +
      'box-shadow:0 14px 36px rgba(0,0,0,.32);display:flex;gap:10px;' +
      'align-items:flex-start;overflow-wrap:anywhere;opacity:1;' +
      'transition:opacity .2s ease,transform .2s ease;';
    var span = document.createElement('span');
    span.style.cssText = 'flex:1 1 auto;min-width:0;';
    span.textContent = text;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Dismiss message');
    btn.textContent = '×';
    btn.style.cssText =
      'flex:0 0 auto;background:rgba(255,255,255,.18);color:#fff;border:none;' +
      'border-radius:999px;width:28px;height:28px;font-size:17px;line-height:1;' +
      'cursor:pointer;padding:0;';
    btn.addEventListener('click', function () { dismiss(card); });
    card.appendChild(span);
    card.appendChild(btn);
    host.appendChild(card);
    var ms = Number(duration) > 0 ? Number(duration)
      : (type === 'error' || type === 'danger' ? 7000 : 4500);
    setTimeout(function () { dismiss(card); }, ms);
    return card;
  };

  // Shared toast entry point. labcore-utils.js delegates here too, so
  // load order between the two files does not matter.
  window.lcToast = function (message, type, duration) {
    return window.lcMessage(message, type || 'info', duration);
  };

  /* ---- adopt page toast containers into the top layer ---- */
  function adoptContainer(el) {
    if (!el || el.__lcAdopted) return;
    el.__lcAdopted = true;
    if (document.body && el.parentNode !== document.body) document.body.appendChild(el);
    // Inline !important-equivalent positioning: a stale cached
    // stylesheet cannot push these back under a modal.
    el.style.setProperty('position', 'fixed', 'important');
    el.style.setProperty('z-index', String(TOP_Z - 10), 'important');
    el.style.setProperty('top', 'calc(84px + env(safe-area-inset-top,0px))', 'important');
    el.style.setProperty('bottom', 'auto', 'important');
    el.style.setProperty('left', '12px', 'important');
    el.style.setProperty('right', '12px', 'important');
    el.style.setProperty('max-width', 'calc(100vw - 24px)', 'important');
    el.style.setProperty('pointer-events', 'none', 'important');
    el.style.setProperty('display', 'flex', 'important');
    el.style.setProperty('flex-direction', 'column', 'important');
    el.style.setProperty('align-items', 'center', 'important');
    el.style.setProperty('gap', '8px', 'important');
  }
  function adoptAll() {
    document.querySelectorAll(
      '#toastContainer,.toast-container,#lc-toast-container,#lc-notif-toasts'
    ).forEach(adoptContainer);
  }

  /* ---- mirror inline page banners while a modal is open ---- */
  function modalOpen() {
    var sels = '.modal-bg.show,.lc-modal-bg.show,.modal-overlay.show,' +
      '.modal-overlay.active,.rc-ov[style*="flex"],#lcUiBackdrop[style*="flex"]';
    var nodes = document.querySelectorAll(sels);
    for (var i = 0; i < nodes.length; i++) {
      var cs = getComputedStyle(nodes[i]);
      if (cs.display !== 'none' && cs.visibility !== 'hidden') return true;
    }
    return false;
  }
  function bannerType(el) {
    var cls = (el.className || '') + ' ' +
      ((el.firstElementChild && el.firstElementChild.className) || '');
    if (/danger|error/i.test(cls)) return 'error';
    if (/warning/i.test(cls)) return 'warning';
    if (/success/i.test(cls)) return 'success';
    return 'info';
  }
  var lastMirrored = '';
  function mirrorBanner(el) {
    if (!el) return;
    var text = (el.innerText || el.textContent || '').trim();
    if (!text) { lastMirrored = ''; return; }
    if (text === lastMirrored) return;
    if (!modalOpen()) return; // inline banner is visible on the page
    lastMirrored = text;
    window.lcMessage(text, bannerType(el));
  }
  function watchBanners() {
    document.querySelectorAll('#pageAlert').forEach(function (el) {
      if (el.__lcWatched) return;
      el.__lcWatched = true;
      new MutationObserver(function () { mirrorBanner(el); })
        .observe(el, { childList: true, subtree: true, characterData: true });
    });
  }

  function init() { layer(); adoptAll(); watchBanners(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else init();

  // Containers/banners created later (notification toasts, page code)
  // are adopted/mirrored as they appear.
  new MutationObserver(function (mutations) {
    var needAdopt = false;
    for (var i = 0; i < mutations.length; i++) {
      var added = mutations[i].addedNodes;
      for (var j = 0; j < added.length; j++) {
        var n = added[j];
        if (n.nodeType !== 1) continue;
        if (n.id === 'lc-message-layer' || n.classList.contains('lc-message-card')) continue;
        if (n.id === 'toastContainer' || n.id === 'lc-toast-container' ||
            n.id === 'lc-notif-toasts' || n.classList.contains('toast-container')) {
          adoptContainer(n);
        } else if (n.querySelector &&
            n.querySelector('#toastContainer,.toast-container,#lc-notif-toasts')) {
          needAdopt = true;
        }
        if (n.id === 'pageAlert') watchBanners();
        // A toast/alert element dropped straight into a modal or page
        // container (not a known container) still gets lifted: if a
        // modal is open and the element is not inside the top layer,
        // mirror its text above the modal.
        if ((n.classList.contains('toast') || n.classList.contains('lc-toast')) &&
            !n.closest('#lc-message-layer,#toastContainer,.toast-container,' +
              '#lc-toast-container,#lc-notif-toasts') && modalOpen()) {
          var t = (n.innerText || n.textContent || '').trim();
          if (t && t !== lastMirrored) {
            lastMirrored = t;
            window.lcMessage(t, bannerType(n));
          }
        }
      }
    }
    if (needAdopt) adoptAll();
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
