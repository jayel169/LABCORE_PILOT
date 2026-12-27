// shared/labcore-notifications.js
// Backend-backed notification bell (v8.9.3).
// Polls GET /api/notifications every 15s, keeps the unread badge current,
// and pops a toast for each newly arrived unread notification (never for
// the ones already there on first load). Clicking a toast or a bell-panel
// item marks it read and follows its deep link. Seen ids live in memory
// only — nothing notification-related is written to localStorage.
(function () {
  'use strict';
  if (window.__lcNotificationsLoaded) return;
  window.__lcNotificationsLoaded = true;

  var POLL_MS = 15000;
  var MAX_TOASTS = 3;
  var TOAST_MS = 9000;
  var cache = [];
  var seenIds = new Set();   // memory only — never persisted
  var primed = false;        // first successful load never toasts
  var unreadCount = 0;
  var refreshing = false;

  function apiBase() {
    var base = window.LABCORE_API_BASE || '';
    if (base && base.endsWith('/api')) return base;
    if (base) return base.replace(/\/+$/, '') + '/api';
    return '/api';
  }

  function hasToken() {
    return !!(window.lcGetToken && window.lcGetToken());
  }

  async function fetchNotifications() {
    if (!hasToken() || !window.fetch) return null;
    try {
      var res = await fetch(apiBase() + '/notifications', {
        headers: {}
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var data = await res.json();
      return Array.isArray(data) ? data : [];
    } catch (err) {
      console.warn('[notifications] backend fetch failed:', err.message);
      return null;
    }
  }

  function ensureBellDom() {
    var bell = document.querySelector('.lc-notif-bell, #notifBell, [data-lc-notifications]');
    if (bell && bell.dataset.lcDraggable) return bell;
    if (!bell) {
      bell = document.createElement('div');
      bell.className = 'lc-notif-bell';
      document.body.appendChild(bell);
    }
    /* v8.7: the bell is a floating, draggable button on every page
       (Jacob: "The notification icon can't be moved anywhere" — it had
       no drag code and was docked in headers/sidebar). Tap opens the
       panel; drag moves it; double-tap or Settings resets it. */
    bell.classList.add('lc-notif-bell--float');
    bell.removeAttribute('style');
    bell.setAttribute('role', 'button');
    bell.setAttribute('aria-label', 'Notifications — tap to open, drag to move');
    bell.title = 'Notifications · drag to move · double-tap to reset';
    if (!bell.querySelector('.lc-notif-icon')) {
      bell.innerHTML =
        '<span class="lc-drag-grip" aria-hidden="true">⠿</span>' +
        '<span class="lc-notif-icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg></span>' +
        '<span class="lc-notif-badge" style="display:none">0</span>';
    } else if (!bell.querySelector('.lc-drag-grip')) {
      var grip = document.createElement('span');
      grip.className = 'lc-drag-grip'; grip.setAttribute('aria-hidden', 'true'); grip.textContent = '⠿';
      bell.insertBefore(grip, bell.firstChild);
    }
    if (window.lcMakeDraggable) window.lcMakeDraggable(bell, { key: 'lc_bell_pos' });
    return bell;
  }

  function updateBadge(count) {
    unreadCount = Math.max(0, count || 0);
    var badge = document.querySelector('.lc-notif-badge');
    if (!badge) return;
    if (unreadCount > 0) {
      badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  }


  /* Deep links from the backend come in several shapes: '/billing.html?…',
     'results-ready.html?patientId=…&visitId=…', 'page.html#section' and
     bare '#section'. Accept those same-origin shapes only — never
     '//host', 'javascript:' or anything with quotes/spaces/backslashes.
     Parentheses are allowed in the query/fragment: generated order ids
     embed item names like "Full Blood Count (FBC)". */
  function safeNotificationLink(link) {
    var href = String(link == null ? '' : link).trim();
    if (!href || /[\s\\<>"']/.test(href)) return null;
    if (/^#[A-Za-z0-9._~%/-]+$/.test(href)) return href;
    if (/^\/?[A-Za-z0-9._~%-]+(?:\/[A-Za-z0-9._~%-]+)*\.html(?:\?[A-Za-z0-9._~%=&+\/:@,()-]*)?(?:#[A-Za-z0-9._~%\/()-]*)?$/.test(href)) return href;
    if (/^\/[A-Za-z0-9._~%-]+(?:\/[A-Za-z0-9._~%-]+)*(?:\?[A-Za-z0-9._~%=&+\/:@,()-]*)?(?:#[A-Za-z0-9._~%\/()-]*)?$/.test(href)) return href;
    return null;
  }

  function notifKey(n) {
    return String((n && n.id) || ((n && n.title) || '') + '|' + ((n && n.at) || ''));
  }

  function markNotificationRead(n) {
    if (!n || !n.id) return Promise.resolve();
    if (!n.read) { n.read = true; updateBadge(unreadCount - 1); }
    return fetch(apiBase() + '/notifications/' + encodeURIComponent(n.id) + '/read', {
      method: 'POST',
      headers: {},
      keepalive: true   // survive the page change that usually follows
    }).catch(function () {});
  }

  /* Click behaviour shared by toasts and bell-panel items. */
  async function openNotification(n, panel) {
    if (panel) panel.remove();
    var href = safeNotificationLink(n && n.link);
    await markNotificationRead(n);
    if (href && href.charAt(0) === '#') {
      window.location.hash = href.slice(1);
      refresh();
    } else if (href) {
      window.location.href = href;
    } else {
      refresh();
    }
  }

  function ensureToastHost() {
    var host = document.getElementById('lc-notif-toasts');
    if (host) return host;
    host = document.createElement('div');
    host.id = 'lc-notif-toasts';
    host.setAttribute('aria-live', 'polite');
    host.style.cssText =
      'position:fixed;top:14px;right:14px;z-index:100020;display:flex;' +
      'flex-direction:column;gap:10px;width:min(360px,calc(100vw - 28px));' +
      'pointer-events:none;font-family:inherit;';
    document.body.appendChild(host);
    return host;
  }

  function notifIcon(n) {
    return (n && n.icon) || (n && n.type === 'success' ? '✓'
      : n && (n.type === 'warning' || n.type === 'critical') ? '⚠'
      : n && n.type === 'danger' ? '⚠' : 'i');
  }

  function showToastCard(n, extraCount) {
    var host = ensureToastHost();
    var accent = n.type === 'success' ? '#2B7A4B'
      : (n.type === 'warning' || n.type === 'critical') ? '#9A6200'
      : n.type === 'danger' ? '#B3261E' : '#3A3577';
    var href = safeNotificationLink(n.link);
    var card = document.createElement('div');
    card.className = 'lc-notif-toast';
    card.setAttribute('role', 'alert');
    card.style.cssText =
      'pointer-events:auto;background:#fff;color:#11201F;border:1px solid var(--lc-border,#D3DCDC);' +
      'border-left:5px solid ' + accent + ';border-radius:12px;padding:12px 14px;cursor:pointer;' +
      'box-shadow:0 12px 32px rgba(0,0,0,0.22);font-size:13px;';
    card.innerHTML =
      '<div style="display:flex;gap:9px;align-items:flex-start;">' +
        '<span style="font-size:18px;flex-shrink:0;" aria-hidden="true">' + escapeHtml(notifIcon(n)) + '</span>' +
        '<div style="flex:1;min-width:0;">' +
          '<div style="font-weight:700;font-size:13px;">' + escapeHtml(n.title || 'Notification') + '</div>' +
          (n.body ? '<div style="font-size:12px;color:#526767;margin-top:2px;">' + escapeHtml(n.body) + '</div>' : '') +
          '<div style="font-size:11px;color:#8A869C;margin-top:5px;">' +
            (extraCount ? 'Tap to open notifications' : href ? 'Tap to open' : 'Tap to mark read') +
          '</div>' +
        '</div>' +
        '<button type="button" class="lc-notif-toast-close" aria-label="Dismiss" ' +
          'style="border:0;background:none;font-size:16px;line-height:1;cursor:pointer;color:#777;padding:2px;">×</button>' +
      '</div>';
    host.appendChild(card);

    var timer = setTimeout(dismiss, TOAST_MS);
    function dismiss() {
      clearTimeout(timer);
      if (card.parentNode) card.parentNode.removeChild(card);
    }
    card.addEventListener('mouseenter', function () { clearTimeout(timer); });
    card.addEventListener('mouseleave', function () { timer = setTimeout(dismiss, 4000); });
    card.querySelector('.lc-notif-toast-close').addEventListener('click', function (e) {
      e.stopPropagation();
      dismiss();   // dismissing only hides the popup; it stays unread in the bell
    });
    card.addEventListener('click', function () {
      dismiss();
      if (extraCount) { markNotificationRead(n); renderPanel(); }
      else openNotification(n, null);
    });
  }

  function toastNewNotifications(fresh) {
    fresh.slice(0, MAX_TOASTS).forEach(function (n) { showToastCard(n, 0); });
    if (fresh.length > MAX_TOASTS) {
      showToastCard({
        title: '+' + (fresh.length - MAX_TOASTS) + ' more new notifications',
        body: fresh[MAX_TOASTS].title || '',
        icon: 'i', type: 'info'
      }, fresh.length - MAX_TOASTS);
    }
  }

  async function renderPanel() {
    var bell = ensureBellDom();
    if (!bell) return;
    var existing = document.getElementById('lc-notif-panel');
    if (existing) { existing.remove(); return; }

    var panel = document.createElement('div');
    panel.id = 'lc-notif-panel';
    var br = bell.getBoundingClientRect();
    var pw = Math.min(360, window.innerWidth - 24);
    var px = Math.max(12, Math.min(br.right - pw, window.innerWidth - pw - 12));
    var below = br.bottom + 8;
    var topCss = (below + 320 < window.innerHeight)
      ? 'top:' + below + 'px;'
      : 'bottom:' + Math.max(12, window.innerHeight - br.top + 8) + 'px;';
    panel.style.cssText =
      'position:fixed;' + topCss + 'left:' + px + 'px;width:' + pw + 'px;max-height:min(480px,calc(100dvh - 96px));overflow-y:auto;' +
      'background:#fff;border:1px solid var(--lc-border,#D3DCDC);border-radius:14px;' +
      'box-shadow:0 12px 32px rgba(0,0,0,0.18);z-index:10002;font-family:inherit;font-size:13px;';
    panel.innerHTML =
      '<div style="padding:12px 14px;border-bottom:1px solid var(--lc-border,#D3DCDC);' +
      'display:flex;justify-content:space-between;align-items:center;font-weight:700;">' +
        '<span>Notifications</span>' +
        '<button type="button" class="lc-notif-close" style="border:0;background:none;font-size:16px;cursor:pointer;color:#777;">×</button>' +
      '</div>' +
      '<div id="lc-notif-list" style="padding:6px 0;">' +
        '<div style="padding:16px;text-align:center;color:#8A869C;">Loading…</div>' +
      '</div>';

    document.body.appendChild(panel);
    panel.querySelector('.lc-notif-close').addEventListener('click', function () { panel.remove(); });

    var list = await fetchNotifications();
    if (Array.isArray(list)) {
      cache = list;
      list.forEach(function (n) { seenIds.add(notifKey(n)); });
      primed = true;   // shown in the panel — no toast for these later
      updateBadge(list.filter(function (n) { return !n.read; }).length);
    }
    var listEl = document.getElementById('lc-notif-list');
    if (!listEl) return;
    if (list === null) {
      listEl.innerHTML = '<div style="padding:16px;text-align:center;color:#B3261E;">' +
        'Could not load notifications. Check that the backend is running.</div>';
      return;
    }
    if (!list.length) {
      listEl.innerHTML = '<div style="padding:16px;text-align:center;color:#8A869C;">No notifications yet.</div>';
      return;
    }
    listEl.innerHTML = list.map(function (n) {
      var icon = notifIcon(n);
      var unread = !n.read;
      var bg = unread ? '#F1F5F5' : '#fff';
      return '<div class="lc-notif-item" data-id="' + escapeAttr(n.id) + '" style="' +
        'padding:10px 14px;border-bottom:1px solid #eee;background:' + bg + ';cursor:pointer;">' +
        '<div style="display:flex;gap:8px;align-items:flex-start;">' +
          '<span style="font-size:16px;flex-shrink:0;">' + escapeHtml(icon) + '</span>' +
          '<div style="flex:1;min-width:0;">' +
            '<div style="font-weight:600;font-size:12px;color:#11201F;">' + escapeHtml(n.title || 'Notification') + '</div>' +
            (n.body ? '<div style="font-size:11px;color:#526767;margin-top:2px;">' + escapeHtml(n.body) + '</div>' : '') +
            '<div style="font-size:10px;color:#8A869C;margin-top:4px;">' + formatAgo(n.at) + '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
    }).join('');

    listEl.querySelectorAll('.lc-notif-item').forEach(function (item) {
      item.addEventListener('click', function () {
        var id = item.getAttribute('data-id');
        var found = list.find(function (x) { return String(x.id) === String(id); });
        if (found) openNotification(found, panel);
        else panel.remove();
      });
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function escapeAttr(s) { return escapeHtml(s); }

  function formatAgo(iso) {
    if (!iso) return '';
    var sec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (sec < 60) return 'just now';
    if (sec < 3600) return Math.floor(sec / 60) + ' min ago';
    if (sec < 86400) return Math.floor(sec / 3600) + ' h ago';
    return Math.floor(sec / 86400) + ' d ago';
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      var list = await fetchNotifications();
      if (!Array.isArray(list)) return;   // backend down: keep badge, stay unprimed
      cache = list;
      updateBadge(list.filter(function (n) { return !n.read; }).length);
      var fresh = list.filter(function (n) { return !n.read && !seenIds.has(notifKey(n)); });
      list.forEach(function (n) { seenIds.add(notifKey(n)); });
      if (seenIds.size > 1000) {   // bound memory; current page of ids is enough
        seenIds = new Set(list.map(notifKey));
      }
      if (primed && fresh.length) toastNewNotifications(fresh);
      primed = true;
    } finally {
      refreshing = false;
    }
  }

  function init() {
    if (/login\.html|report-viewer\.html/.test(location.pathname)) return;
    var bell = ensureBellDom();
    if (!bell) return;
    document.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('.lc-mobile-toggle')) {
        var p = document.getElementById('lc-notif-panel'); if (p) p.remove();
      }
    }, true);
    bell.addEventListener('click', function () {
      if (bell.dataset.lcJustDragged) return;
      renderPanel();
    });
    refresh();
    setInterval(function () { if (!document.hidden) refresh(); }, POLL_MS);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refresh();
    });
  }

  window.lcNotificationsRefresh = refresh;
  window.lcNotificationsShow = renderPanel;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();