// shared/labcore-connectivity.js
// Online/offline banner + live connectivity indicator.
// v8.9.25: /api/health is the reachability source of truth. Queue
// counts (/api/golive/connectivity) are fetched separately and their
// failure NEVER marks the server unreachable — an expired session
// (401), a permission limit (403, e.g. delegated admin without that
// section) or a counts error (500) each get their own honest label.
// "Server unreachable" is shown only when the health check itself
// fails at network/timeout level after the waking retry window.
(function () {
  'use strict';
  if (window.__lcConnectivityLoaded) return;
  window.__lcConnectivityLoaded = true;
  var banner = null, pill = null, lastSyncAt = null;
  var failingSince = null, retryTimer = null, polling = false;
  var currentState = null, downPos = null;

  function ensureBanner() {
    if (banner) return banner;
    banner = document.createElement('div');
    banner.id = 'lcOfflineBanner';
    banner.style.cssText =
      'position:fixed;top:0;left:0;right:0;z-index:2147482000;' +
      'background:#b08a2e;color:#fff;text-align:center;' +
      'padding:6px 16px;font-size:12px;font-weight:600;' +
      'letter-spacing:0.02em;box-shadow:0 2px 6px rgba(0,0,0,0.15);' +
      'transform:translateY(-100%);transition:transform 0.25s ease;pointer-events:none;';
    banner.textContent = 'Offline — changes you save will wait encrypted on this device and sync when you are back online. They are not saved on the server yet.';
    document.body.appendChild(banner);
    return banner;
  }

  function ensurePill() {
    if (pill) return pill;
    pill = document.createElement('div');
    pill.id = 'lcConnectivityPill';
    pill.style.cssText =
      'position:fixed;right:12px;bottom:12px;z-index:9990;max-width:calc(100vw - 24px);' +
      'background:rgba(255,255,255,0.95);color:#444;border:1px solid #e6e4e0;' +
      'border-radius:20px;padding:9px 14px;min-height:40px;font-size:12px;font-weight:600;display:flex;align-items:center;' +
      'box-shadow:0 2px 6px rgba(0,0,0,0.12);display:none;cursor:pointer;';
    pill.title = 'Tap to recheck · drag to move · double-tap to reset';
    pill.setAttribute('aria-label', 'Connection status — tap to recheck, drag to move');
    pill.setAttribute('role', 'status');
    document.body.appendChild(pill);
    makeDraggable(pill);
    pill.addEventListener('pointerdown', function (e) { downPos = { x: e.clientX, y: e.clientY }; });
    pill.addEventListener('click', function (e) {
      if (downPos && Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 6) return;
      if (currentState === 'session') {
        // Mini-login over this page — never lose the page/form.
        if (window.lcShowSessionLogin) window.lcShowSessionLogin('expired');
        else window.location.href = 'login.html';
        return;
      }
      poll(true);
    });
    return pill;
  }

  function makeDraggable(el) {
    if (window.lcMakeDraggable) { window.lcMakeDraggable(el, { key: 'lc_pill_pos' }); return; }
    el.style.touchAction = 'none';
  }
  window.lcResetConnectivityPill = function () {
    var el = document.getElementById('lcConnectivityPill');
    if (el && el.lcDragReset) el.lcDragReset();
    try { localStorage.removeItem('lc_pill_pos'); } catch (e) {}
  };

  function timeOf(date) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function syncSuffix() {
    var st = window.lcOfflineQueueState ? window.lcOfflineQueueState() : null;
    if (!st) return '';
    var attention = (st.failed || 0) + (st.conflict || 0) + (st.expired || 0);
    if (st.syncing) return ' · Syncing…';
    if (attention) return ' · Sync failed/conflict (' + attention + ')';
    if (st.pending) return ' · Waiting to sync (' + st.pending + ')';
    return ' · Synced';
  }
  window.addEventListener('lc-sync-state', function () {
    if (currentState) renderPill(currentState);
  });
  function renderPill(state, data) {
    currentState = state;
    var el = ensurePill();
    var dot = state === 'online' ? '#15803d'
      : (state === 'offline' || state === 'unreachable') ? '#b3261e' : '#b45309';
    var text;
    if (state === 'offline') {
      text = 'Offline' + syncSuffix() + (lastSyncAt ? ' · last sync ' + timeOf(lastSyncAt) : '');
    } else if (state === 'waking') {
      text = 'Server waking up… (free hosting sleeps when idle)';
    } else if (state === 'unreachable') {
      text = 'Server down — retrying' + syncSuffix() + (lastSyncAt ? ' · last sync ' + timeOf(lastSyncAt) : '');
    } else if (state === 'session') {
      text = 'Session expired — tap to sign in again';
    } else if (state === 'permission') {
      text = 'Online · limited access for your account';
    } else if (state === 'server-error') {
      text = 'Server down — retrying' + syncSuffix();
    } else {
      var queues = [];
      if (data && data.whatsappQueued > 0) queues.push('WhatsApp queue ' + data.whatsappQueued);
      if (data && data.analyserPending != null && data.analyserPending > 0) {
        queues.push('analyser waiting ' + data.analyserPending);
      }
      if (data && data.backupAlert) queues.push('backup warning');
      text = 'Online' + syncSuffix() + (queues.length ? ' · ' + queues.join(' · ') : '');
    }
    el.title = text + ' — tap to recheck, drag to move, double-tap to reset';
    el.innerHTML = '<span class="lc-drag-grip" aria-hidden="true">⠿</span>' +
      '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' +
      dot + ';margin-right:6px;flex-shrink:0"></span><span>' + text + '</span>';
    el.style.display = 'flex';
  }

  function fetchWithTimeout(url, ms) {
    var ctrl = ('AbortController' in window) ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, ms) : null;
    return fetch(url, {
      credentials: 'include', cache: 'no-store', headers: {},
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      return res;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  function scheduleRetry(ms) {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(function () { poll(true); }, ms);
  }

  async function poll(force) {
    if (polling && !force) return;
    if (!navigator.onLine) {
      ensureBanner().style.transform = 'translateY(0)';
      renderPill('offline');
      return;
    }
    if (banner) banner.style.transform = 'translateY(-100%)';
    var user = null;
    try { user = JSON.parse(localStorage.getItem('labcore_current_user') || 'null'); } catch (e) { /* ignore */ }
    if (!user) return;
    if (document.hidden && !force) return;
    var base = window.LABCORE_API_BASE || (window.location.origin + '/api');
    polling = true;
    try {
      var health;
      try {
        health = await fetchWithTimeout(base + '/health', 10000);
      } catch (netErr) {
        if (!failingSince) failingSince = Date.now();
        if (Date.now() - failingSince < 90000) {
          renderPill('waking'); scheduleRetry(5000);
        } else {
          renderPill('unreachable'); scheduleRetry(15000);
        }
        return;
      }
      if (health.status === 502 || health.status === 503 || health.status === 504) {
        if (!failingSince) failingSince = Date.now();
        if (Date.now() - failingSince < 90000) {
          renderPill('waking'); scheduleRetry(5000);
        } else {
          renderPill('server-error'); scheduleRetry(15000);
        }
        return;
      }
      if (!health.ok) {
        failingSince = null;
        renderPill('server-error'); scheduleRetry(15000);
        return;
      }
      var healthData = null;
      try { healthData = await health.json(); } catch (e) { /* non-JSON still proves reachability */ }
      if (healthData && healthData.ok === false) {
        renderPill('server-error'); scheduleRetry(15000);
        return;
      }
      failingSince = null;
      lastSyncAt = new Date();
      // v8.9.39: server-health recovery flushes the offline queue.
      if (window.lcFlushOfflineQueue) {
        try { window.lcFlushOfflineQueue(); } catch (e) {}
      }
      var role = user.role || '';
      var moneyRole = ['admin', 'billing', 'receptionist'].indexOf(role) >= 0;
      if (!moneyRole) { renderPill('online'); return; }
      try {
        var res = await fetchWithTimeout(base + '/golive/connectivity', 10000);
        if (res.status === 401) { renderPill('session'); return; }
        if (res.status === 403) { renderPill('permission'); return; }
        if (!res.ok) { renderPill('online'); return; }
        var data = await res.json();
        renderPill('online', data);
      } catch (countsErr) {
        renderPill('online');
      }
    } finally {
      polling = false;
    }
  }
  window.lcRecheckConnectivity = function () { poll(true); };

  function start() {
    ensureBanner();
    poll(true);
    setInterval(function () { poll(false); }, 60000);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else { start(); }

  window.addEventListener('online', function () { failingSince = null; poll(true); });
  window.addEventListener('offline', function () { poll(true); });
  window.addEventListener('focus', function () { poll(true); });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) poll(true);
  });
})();
