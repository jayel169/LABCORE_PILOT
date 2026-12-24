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
    if (bell) return bell;
    var header = document.querySelector('.lc-top-header, .top-header, .topbar, header');
    bell = document.createElement('div');
    bell.className = 'lc-notif-bell';
    bell.style.cssText = header
      ? 'position:relative;display:inline-flex;align-items:center;cursor:pointer;margin-left:12px;z-index:10001'
      : 'position:fixed;top:12px;right:12px;display:inline-flex;align-items:center;cursor:pointer;z-index:10001;background:#fff;border:1px solid #ddd;border-radius:999px;padding:7px 10px;';
    bell.innerHTML =
      '<span class="lc-notif-icon" style="font-size:18px;">🔔</span>' +
      '<span class="lc-notif-badge" style="position:absolute;top:-4px;right:-6px;' +
      'background:#B3261E;color:#fff;border-radius:999px;font-size:9px;font-weight:700;' +
      'padding:1px 5px;display:none;min-width:16px;text-align:center;">0</span>';
    (header || document.body).appendChild(bell);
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
    panel.style.cssText =
      'position:absolute;top:100%;right:0;margin-top:8px;width:360px;max-height:480px;overflow-y:auto;' +
      'background:#fff;border:1px solid var(--lc-border,#D3DCDC);border-radius:10px;' +
      'box-shadow:0 12px 32px rgba(0,0,0,0.15);z-index:999;font-family:inherit;font-size:13px;';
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
    var bell = ensureBellDom();
    if (!bell) return;
    bell.addEventListener('click', renderPanel);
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