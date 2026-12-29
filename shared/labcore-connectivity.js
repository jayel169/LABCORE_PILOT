// shared/labcore-connectivity.js
// Online/offline banner + live connectivity indicator (v7):
// server reachable, last successful sync time, and pending queue counts
// (WhatsApp outbox, analyser results waiting) from
// GET /api/golive/connectivity. Polls every 60s while signed in and the
// tab is visible; failures show "server unreachable" instead of guessing.
(function () {
  'use strict';

  if (window.__lcConnectivityLoaded) return;
  window.__lcConnectivityLoaded = true;

  var banner = null;
  var pill = null;
  var lastSyncAt = null;
  var wakingSince = null;

  function ensureBanner() {
    if (banner) return banner;
    banner = document.createElement('div');
    banner.id = 'lcOfflineBanner';
    banner.style.cssText =
      'position:fixed;top:0;left:0;right:0;z-index:2147482000;' +
      'background:#b08a2e;color:#fff;text-align:center;' +
      'padding:6px 16px;font-size:12px;font-weight:600;' +
      'letter-spacing:0.02em;box-shadow:0 2px 6px rgba(0,0,0,0.15);' +
      'transform:translateY(-100%);transition:transform 0.25s ease;';
    banner.textContent = 'Offline — you can still view cached data. New registrations and payments will sync when you are back online.';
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
      'box-shadow:0 2px 6px rgba(0,0,0,0.12);display:none;';
    pill.title = 'Drag to move · double-tap to reset';
    pill.setAttribute('aria-label', 'Connection status — drag to move');
    pill.setAttribute('role','status');
    document.body.appendChild(pill);
    makeDraggable(pill);
    return pill;
  }


  function makeDraggable(el) {
    /* v8.7: shared drag helper (touch-action:none in CSS stops Android
       scroll from cancelling the drag with pointercancel). */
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

  function renderPill(state, data) {
    var el = ensurePill();
    var dot = state === 'online' ? '#15803d' : state === 'offline' ? '#b3261e' : '#b45309';
    var text;
    if (state === 'offline') {
      text = 'Offline' + (lastSyncAt ? ' · last sync ' + timeOf(lastSyncAt) : '');
    } else if (state === 'waking') {
      text = 'Server waking up… (free hosting sleeps when idle)';
    } else if (state === 'unreachable') {
      text = 'Server unreachable — retrying' + (lastSyncAt ? ' · last sync ' + timeOf(lastSyncAt) : '');
    } else {
      var queues = [];
      if (data && data.whatsappQueued > 0) queues.push('WhatsApp queue ' + data.whatsappQueued);
      if (data && data.analyserPending != null && data.analyserPending > 0) {
        queues.push('analyser waiting ' + data.analyserPending);
      }
      if (data && data.backupAlert) queues.push('backup warning');
      text = 'Online' + (queues.length ? ' · ' + queues.join(' · ') : '');
      el.title = 'Online · synced ' + timeOf(lastSyncAt || new Date()) +
        ' — drag to move, double-tap to reset';
    }
    el.innerHTML = '<span class="lc-drag-grip" aria-hidden="true">⠿</span>' +
      '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' +
      dot + ';margin-right:6px;flex-shrink:0"></span><span>' + text + '</span>';
    el.style.display = 'flex';
  }

  async function poll() {
    if (!navigator.onLine) {
      ensureBanner().style.transform = 'translateY(0)';
      renderPill('offline');
      return;
    }
    if (banner) banner.style.transform = 'translateY(-100%)';
    var token = null;
    try { token = localStorage.getItem('labcore_current_user'); } catch (e) { /* private mode */ }
    if (!token || document.hidden) return;
    var base = window.LABCORE_API_BASE || (window.location.origin + '/api');
    // Clinical roles are money-hidden and /golive is blocked for them by
    // money-policy, so they poll the plain health endpoint instead:
    // reachability + last sync, no queue counts.
    var role = '';
    try {
      role = (JSON.parse(localStorage.getItem('labcore_current_user') || '{}').role) || '';
    } catch (e) { /* ignore */ }
    var moneyRole = ['admin', 'billing', 'receptionist'].indexOf(role) >= 0;
    try {
      var res = await fetch(base + (moneyRole ? '/golive/connectivity' : '/health'), {
        headers: {}
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var data = await res.json();
      lastSyncAt = new Date(); wakingSince = null;
      renderPill(data && data.ok ? 'online' : 'unreachable', data);
    } catch (e) {
      // Browser is online but server did not answer: on free hosting
      // this is usually the server waking from sleep, NOT the user
      // being offline. Show waking, retry quickly a few times.
      if (!wakingSince) wakingSince = Date.now();
      if (Date.now() - wakingSince < 90000) {
        renderPill('waking');
        setTimeout(poll, 5000);
      } else {
        renderPill('unreachable');
      }
    }
  }

  function start() {
    ensureBanner();
    poll();
    setInterval(poll, 60000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }

  window.addEventListener('online', poll);
  window.addEventListener('offline', poll);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) poll();
  });
})();
