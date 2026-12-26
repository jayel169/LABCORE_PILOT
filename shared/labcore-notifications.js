// shared/labcore-notifications.js
// Backend-backed notification bell.
// Polls GET /api/notifications every 30s, renders into .lc-notif-* DOM,
// falls back to localStorage if the backend is unreachable.
(function () {
  'use strict';
  if (window.__lcNotificationsLoaded) return;
  window.__lcNotificationsLoaded = true;

  var POLL_MS = 30000;
  var cache = [];
  var lastFetch = 0;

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

  async function fetchUnreadCount() {
    if (!hasToken()) return 0;
    try {
      var res = await fetch(apiBase() + '/notifications', {
        headers: {}
      });
      if (!res.ok) return 0;
      var data = await res.json();
      return Array.isArray(data) ? data.filter(function (n) { return !n.read; }).length : 0;
    } catch (e) { return 0; }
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
        '<span class="lc-notif-icon" aria-hidden="true">🔔</span>' +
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
    var badge = document.querySelector('.lc-notif-badge');
    if (!badge) return;
    if (count > 0) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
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
      var icon = n.icon || (n.type === 'success' ? '✅' : n.type === 'warning' ? '⚠️' : n.type === 'danger' ? '🚨' : '🔔');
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
      item.addEventListener('click', async function () {
        var id = item.getAttribute('data-id');
        if (id) {
          try {
            await fetch(apiBase() + '/notifications/' + id + '/read', {
              method: 'POST',
              headers: {}
            });
          } catch (e) {}
        }
        var found = list.find(function (x) { return x.id === id; });
        if (found && found.link && /^\/[A-Za-z0-9._~%/-]+(\?[A-Za-z0-9._~%=&/-]*)?$/.test(found.link)) window.location.href = found.link;
        else panel.remove();
        refresh();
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
    var count = await fetchUnreadCount();
    updateBadge(count);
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
    setInterval(refresh, POLL_MS);
  }

  window.lcNotificationsRefresh = refresh;
  window.lcNotificationsShow = renderPanel;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();