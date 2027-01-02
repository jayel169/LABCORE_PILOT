// shared/labcore-messages.js — v8.9.50 global toast layer (Jacob redesign).
// ONE stack for every toast: lcMessage/lcToast call sites, notification
// toasts and critical alerts. API compatible: lcMessage(msg,type[,ms])
// and lcToast(msg,type[,ms]) still work; the third argument may instead
// be {title, action:{label,fn|href}, duration, persistent, dedupeKey,
// onDismiss}. Cards: icon + title + message, progress bar, pause on
// hover/touch/focus, 44px dismiss, max 4 visible + queue + dedupe,
// aria-live polite (assertive for critical), reduced-motion respected.
// Toasts sit above modals on one z-scale (see --lc-z-* below); on phones
// they anchor to the top safe-area so bottom action bars stay tappable.
(function () {
  'use strict';
  if (window.__lcMessagesLoaded) return;
  window.__lcMessagesLoaded = true;

  var MAX_VISIBLE = 4;
  var TYPES = {
    success:  { title: 'Done',        icon: '✓', accent: '#1E7A46', soft: '#E7F4EC' },
    info:     { title: 'Notice',      icon: 'i', accent: '#2F6690', soft: '#EAF2F8' },
    warning:  { title: 'Please check',icon: '!', accent: '#9A6200', soft: '#FBF0DA' },
    error:    { title: 'Not saved',   icon: '✕', accent: '#B3261E', soft: '#FBE9E7' },
    danger:   { title: 'Not saved',   icon: '✕', accent: '#B3261E', soft: '#FBE9E7' },
    critical: { title: 'Critical result', icon: '⚠', accent: '#8C1C16', soft: '#FBE9E7' }
  };
  var DEFAULT_MS = { success: 4500, info: 5500, warning: 8000, error: 9000, danger: 9000, critical: 0 };

  var queue = [];        // waiting entries (FIFO, critical jumps ahead)
  var visible = [];      // entries currently on screen
  var seq = 0;

  function injectStyle() {
    if (document.getElementById('lc-toast-style')) return;
    var st = document.createElement('style');
    st.id = 'lc-toast-style';
    st.textContent =
      ':root{--lc-z-modal:2147481000;--lc-z-mini-login:2147482000;--lc-z-toast:2147483000}' +
      '#lc-message-layer{position:fixed;z-index:var(--lc-z-toast);top:calc(12px + env(safe-area-inset-top,0px));' +
      'right:calc(12px + env(safe-area-inset-right,0px));width:min(400px,calc(100vw - 24px));' +
      'display:flex;flex-direction:column;gap:10px;pointer-events:none;font-family:inherit}' +
      '@media(max-width:640px){#lc-message-layer{left:calc(12px + env(safe-area-inset-left,0px));right:calc(12px + env(safe-area-inset-right,0px));width:auto}}' +
      '.lc-message-card{pointer-events:auto;position:relative;overflow:hidden;box-sizing:border-box;background:#fff;color:#14201d;' +
      'border:1px solid #d8e2de;border-left:6px solid var(--lc-toast-accent);border-radius:14px;' +
      'box-shadow:0 18px 44px rgba(10,30,26,.28);padding:12px 8px 14px 12px;display:flex;gap:10px;align-items:flex-start;' +
      'opacity:0;transform:translateY(-10px) scale(.98);transition:opacity .24s ease,transform .24s ease}' +
      '.lc-message-card.lc-in{opacity:1;transform:none}' +
      '.lc-message-card.lc-out{opacity:0;transform:translateY(-8px) scale(.98)}' +
      '.lc-message-critical{background:#FFF6F5;border-color:#e5a49e;border-left-width:8px}' +
      '.lc-toast-icon{flex:0 0 auto;width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center;' +
      'font-weight:800;font-size:17px;background:var(--lc-toast-soft);color:var(--lc-toast-accent)}' +
      '.lc-toast-main{flex:1 1 auto;min-width:0;padding-top:1px}' +
      '.lc-toast-title{font-size:14px;font-weight:800;line-height:1.3;color:#10201c}' +
      '.lc-toast-count{font-size:11px;font-weight:800;background:var(--lc-toast-soft);color:var(--lc-toast-accent);' +
      'border-radius:999px;padding:1px 7px;margin-left:6px;vertical-align:2px}' +
      '.lc-toast-body{font-size:13.5px;line-height:1.45;color:#33463f;margin-top:2px;overflow-wrap:anywhere;white-space:pre-line}' +
      '.lc-toast-action{margin-top:9px;min-height:40px;padding:8px 16px;border:0;border-radius:9px;cursor:pointer;' +
      'background:var(--lc-toast-accent);color:#fff;font:700 13.5px inherit}' +
      '.lc-toast-close{flex:0 0 auto;width:44px;height:44px;border:0;border-radius:10px;background:transparent;' +
      'color:#52665f;font-size:22px;line-height:1;cursor:pointer;padding:0}' +
      '.lc-toast-close:hover,.lc-toast-close:focus-visible{background:#eef3f1;outline:2px solid var(--lc-toast-accent)}' +
      '.lc-toast-progress{position:absolute;left:0;bottom:0;height:4px;width:100%;transform-origin:left;' +
      'background:var(--lc-toast-accent);opacity:.75}' +
      '@media(prefers-reduced-motion:reduce){.lc-message-card{transition:none;transform:none}}';
    (document.head || document.documentElement).appendChild(st);
  }

  function layer() {
    injectStyle();
    var el = document.getElementById('lc-message-layer');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lc-message-layer';
      el.setAttribute('aria-live', 'polite');
      el.setAttribute('aria-atomic', 'false');
    }
    if (document.body) {
      // Re-append last so a later modal cannot paint over toasts.
      if (document.body.lastElementChild !== el) document.body.appendChild(el);
    }
    return el;
  }

  function normalize(message, type, opts) {
    var o = {};
    if (message && typeof message === 'object') {
      o = message; message = o.message || o.body || o.text || '';
      type = o.type || type;
    }
    if (typeof opts === 'number') o.duration = opts;
    else if (opts && typeof opts === 'object') o = Object.assign({}, o, opts);
    type = TYPES[type] ? type : 'info';
    var text = String(message == null ? '' : message).trim();
    var persistent = !!o.persistent || type === 'critical' || o.duration === 0;
    var duration = persistent ? 0
      : (Number(o.duration) > 0 ? Number(o.duration) : DEFAULT_MS[type]);
    return {
      id: ++seq, type: type, text: text,
      title: o.title || TYPES[type].title,
      action: o.action || null, duration: duration, persistent: persistent,
      dedupeKey: o.dedupeKey || o.id || (type + '|' + (o.title || '') + '|' + text),
      onDismiss: typeof o.onDismiss === 'function' ? o.onDismiss : null,
      count: 1, remaining: duration, timer: null, startedAt: 0, paused: false, card: null, gone: false
    };
  }

  function findDuplicate(entry) {
    var all = visible.concat(queue);
    for (var i = 0; i < all.length; i++) {
      if (!all[i].gone && all[i].dedupeKey === entry.dedupeKey) return all[i];
    }
    return null;
  }

  function startTimer(entry) {
    if (entry.persistent || entry.gone || entry.paused) return;
    stopTimer(entry);
    entry.startedAt = Date.now();
    entry.timer = setTimeout(function () { dismiss(entry, 'timeout'); }, entry.remaining);
    paintProgress(entry);
  }
  function stopTimer(entry) {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  }
  function paintProgress(entry) {
    var bar = entry.card && entry.card.querySelector('.lc-toast-progress');
    if (!bar) return;
    if (entry.persistent) { bar.style.display = 'none'; return; }
    var frac = Math.max(0, Math.min(1, entry.remaining / entry.duration));
    bar.style.transition = 'none';
    bar.style.transform = 'scaleX(' + frac + ')';
    if (!entry.paused && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      // Force reflow, then shrink over the remaining time.
      void bar.offsetWidth;
      bar.style.transition = 'transform ' + entry.remaining + 'ms linear';
      bar.style.transform = 'scaleX(0)';
    }
  }
  function pause(entry) {
    if (entry.paused || entry.persistent || entry.gone) return;
    entry.paused = true;
    entry.remaining = Math.max(0, entry.remaining - (Date.now() - entry.startedAt));
    stopTimer(entry);
    paintProgress(entry);
  }
  function resume(entry) {
    if (!entry.paused || entry.gone) return;
    entry.paused = false;
    startTimer(entry);
  }

  function dismiss(entry, reason) {
    if (!entry || entry.gone) return;
    entry.gone = true;
    stopTimer(entry);
    visible = visible.filter(function (e) { return e !== entry; });
    queue = queue.filter(function (e) { return e !== entry; });
    var card = entry.card;
    if (card) {
      card.classList.remove('lc-in');
      card.classList.add('lc-out');
      setTimeout(function () { card.remove(); }, 240);
    }
    if (entry.onDismiss) { try { entry.onDismiss(reason || 'dismissed'); } catch (e) {} }
    pump();
  }

  function render(entry) {
    var host = layer();
    var meta = TYPES[entry.type];
    var card = document.createElement('div');
    card.className = 'lc-message-card lc-message-' + entry.type;
    card.setAttribute('role', entry.type === 'critical' || entry.type === 'error' || entry.type === 'danger' ? 'alert' : 'status');
    card.setAttribute('aria-live', entry.type === 'critical' ? 'assertive' : 'polite');
    card.setAttribute('data-lc-text', entry.text);
    card.style.setProperty('--lc-toast-accent', meta.accent);
    card.style.setProperty('--lc-toast-soft', meta.soft);

    var icon = document.createElement('span');
    icon.className = 'lc-toast-icon'; icon.setAttribute('aria-hidden', 'true');
    icon.textContent = meta.icon;

    var main = document.createElement('div'); main.className = 'lc-toast-main';
    var title = document.createElement('div'); title.className = 'lc-toast-title';
    title.textContent = entry.title;
    var count = document.createElement('span');
    count.className = 'lc-toast-count'; count.style.display = 'none';
    title.appendChild(count);
    entry._countEl = count;
    main.appendChild(title);
    if (entry.text && entry.text !== entry.title) {
      var body = document.createElement('div');
      body.className = 'lc-toast-body'; body.textContent = entry.text;
      main.appendChild(body);
    }
    if (entry.action && entry.action.label) {
      var act = document.createElement('button');
      act.type = 'button'; act.className = 'lc-toast-action';
      act.textContent = entry.action.label;
      act.addEventListener('click', function () {
        var fn = entry.action.fn || entry.action.onClick;
        if (entry.action.href) window.location.href = entry.action.href;
        if (fn) { try { fn(); } catch (e) {} }
        if (!entry.action.keepOpen) dismiss(entry, 'action');
      });
      main.appendChild(act);
    }

    var btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'lc-toast-close';
    btn.setAttribute('aria-label', 'Dismiss: ' + entry.title);
    btn.textContent = '×';
    btn.addEventListener('click', function () { dismiss(entry, 'close'); });

    var bar = document.createElement('div');
    bar.className = 'lc-toast-progress'; bar.setAttribute('aria-hidden', 'true');

    card.appendChild(icon); card.appendChild(main); card.appendChild(btn); card.appendChild(bar);
    entry.card = card;
    ['mouseenter', 'touchstart', 'focusin'].forEach(function (ev) {
      card.addEventListener(ev, function () { pause(entry); }, { passive: true });
    });
    ['mouseleave', 'touchend', 'focusout'].forEach(function (ev) {
      card.addEventListener(ev, function () { resume(entry); }, { passive: true });
    });
    host.appendChild(card);
    requestAnimationFrame(function () { card.classList.add('lc-in'); });
    startTimer(entry);
    return card;
  }

  function pump() {
    while (visible.length < MAX_VISIBLE && queue.length) {
      var entry = queue.shift();
      visible.push(entry);
      render(entry);
    }
  }

  window.lcMessage = function (message, type, opts) {
    var entry = normalize(message, type, opts);
    if (!entry.text && !entry.title) return null;
    var dup = findDuplicate(entry);
    if (dup) {
      dup.count += 1;
      if (dup._countEl) {
        dup._countEl.textContent = '×' + dup.count;
        dup._countEl.style.display = '';
      }
      if (!dup.persistent && dup.card) { // restart its clock, don't stack
        dup.remaining = dup.duration; dup.paused = false; startTimer(dup);
      }
      return dup.card;
    }
    if (entry.type === 'critical') queue.unshift(entry); else queue.push(entry);
    pump();
    return entry.card;
  };
  window.lcToast = function (message, type, opts) {
    return window.lcMessage(message, type || 'info', opts);
  };
  window.lcDismissToasts = function () {
    visible.concat(queue).forEach(function (e) { dismiss(e, 'clear'); });
  };

  /* ---- adopt legacy page toast containers into the same stack ---- */
  function adoptContainer(el) {
    if (!el || el.__lcAdopted) return;
    el.__lcAdopted = true;
    el.style.setProperty('display', 'none', 'important');
    new MutationObserver(function () {
      Array.prototype.slice.call(el.children).forEach(function (child) {
        var text = (child.innerText || child.textContent || '').trim();
        var cls = String(child.className || '');
        child.remove();
        if (!text) return;
        var t = /critical/i.test(cls) ? 'critical'
          : /danger|error|err/i.test(cls) ? 'error'
          : /warn/i.test(cls) ? 'warning'
          : /success|ok/i.test(cls) ? 'success' : 'info';
        window.lcMessage(text, t);
      });
    }).observe(el, { childList: true });
  }
  function adoptAll() {
    document.querySelectorAll(
      '#toastContainer,.toast-container,#lc-toast-container,#lc-notif-toasts'
    ).forEach(adoptContainer);
  }

  /* ---- mirror inline page banners while a modal is open ---- */
  function modalOpen() {
    var nodes = document.querySelectorAll(
      '.modal-bg.show,.lc-modal-bg.show,.modal-overlay.show,.modal-overlay.active,' +
      '.rc-ov[style*="flex"],#lcUiBackdrop[style*="flex"]');
    for (var i = 0; i < nodes.length; i++) {
      var cs = getComputedStyle(nodes[i]);
      if (cs.display !== 'none' && cs.visibility !== 'hidden') return true;
    }
    return false;
  }
  function bannerType(el) {
    var cls = (el.className || '') + ' ' +
      ((el.firstElementChild && el.firstElementChild.className) || '');
    if (/critical/i.test(cls)) return 'critical';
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
    if (text === lastMirrored || !modalOpen()) return;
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


  /* ---- clear (×) button on main search/filter inputs ---- */
  function isSearchInput(el) {
    if (!el || el.tagName !== 'INPUT' || el.__lcClearDone) return false;
    var type = (el.type || 'text').toLowerCase();
    if (['text', 'search', ''].indexOf(type) < 0) return false;
    if (el.closest('#lc-message-layer,#lcUiBackdrop,.lc-cmdk-overlay')) return false;
    if (el.hasAttribute('data-no-clear') || el.list ||
        el.getAttribute('aria-autocomplete')) return false;
    var hint = (el.id + ' ' + el.className + ' ' + (el.placeholder || '') + ' ' +
      (el.getAttribute('aria-label') || '')).toLowerCase();
    return type === 'search' || /search|filter|find patient|look up/.test(hint);
  }
  function enhanceSearch(el) {
    if (!isSearchInput(el) || !el.parentNode) return;
    el.__lcClearDone = true;
    var parent = el.parentNode;
    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lc-search-clear';
    btn.setAttribute('aria-label', 'Clear search');
    btn.textContent = '×';
    btn.style.cssText = 'position:absolute;' +
      'width:44px;height:44px;border:0;border-radius:8px;background:transparent;' +
      'color:#52665f;font-size:22px;line-height:1;cursor:pointer;display:none;z-index:2;padding:0';
    if (!el.style.paddingRight) el.style.paddingRight = '46px';
    parent.appendChild(btn);
    // Position over THIS input's right edge (filter rows have other
    // controls beside the search box — never cover those).
    function place() {
      btn.style.left = (el.offsetLeft + el.offsetWidth - 46) + 'px';
      btn.style.top = (el.offsetTop + Math.max(0, (el.offsetHeight - 44) / 2)) + 'px';
    }
    function sync() { btn.style.display = el.value ? 'block' : 'none'; if (el.value) place(); }
    window.addEventListener('resize', sync);
    setTimeout(sync, 300);
    el.addEventListener('input', sync);
    btn.addEventListener('click', function () {
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      sync();
      el.focus();
    });
    sync();
  }
  function enhanceAllSearches(root) {
    (root || document).querySelectorAll('input').forEach(enhanceSearch);
  }
  window.lcEnhanceSearchClear = enhanceAllSearches;

  function init() { layer(); adoptAll(); watchBanners(); enhanceAllSearches(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else init();

  new MutationObserver(function (mutations) {
    for (var i = 0; i < mutations.length; i++) {
      var added = mutations[i].addedNodes;
      for (var j = 0; j < added.length; j++) {
        var n = added[j];
        if (n.nodeType !== 1) continue;
        if (n.id === 'lc-message-layer' || (n.classList && n.classList.contains('lc-message-card'))) continue;
        if (n.id === 'toastContainer' || n.id === 'lc-toast-container' ||
            n.id === 'lc-notif-toasts' || (n.classList && n.classList.contains('toast-container'))) {
          adoptContainer(n);
        } else if (n.querySelector &&
            n.querySelector('#toastContainer,.toast-container,#lc-notif-toasts')) {
          adoptAll();
        }
        if (n.id === 'pageAlert') watchBanners();
        if (n.tagName === 'INPUT') enhanceSearch(n);
        else if (n.querySelector) enhanceAllSearches(n);
        if (n.classList && (n.classList.contains('toast') || n.classList.contains('lc-toast')) &&
            !n.closest('#lc-message-layer,#toastContainer,.toast-container,#lc-toast-container,#lc-notif-toasts') &&
            modalOpen()) {
          var t = (n.innerText || n.textContent || '').trim();
          if (t && t !== lastMirrored) { lastMirrored = t; window.lcMessage(t, bannerType(n)); }
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
