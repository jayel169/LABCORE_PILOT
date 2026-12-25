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

  function ensureBanner() {
    if (banner) return banner;
    banner = document.createElement('div');
    banner.id = 'lcOfflineBanner';
    banner.style.cssText =
      'position:fixed;top:0;left:0;right:0;z-index:9999;' +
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
      'border-radius:20px;padding:5px 12px;font-size:11px;font-weight:600;' +
      'box-shadow:0 2px 6px rgba(0,0,0,0.12);display:none;';
    pill.title = 'Drag to move · double-click to reset';
    pill.setAttribute('role','status');
    document.body.appendChild(pill);
    restorePillPos(); makeDraggable(pill);
    return pill;
  }


  function clampPill(x,y){ var r=pill.getBoundingClientRect(); return {x:Math.max(8,Math.min(x,innerWidth-r.width-8)),y:Math.max(8,Math.min(y,innerHeight-r.height-8))}; }
  function restorePillPos(){ try{ var s=JSON.parse(localStorage.getItem('lc_pill_pos')||'null'); if(s&&isFinite(s.x)&&isFinite(s.y)){ var c=clampPill(s.x,s.y); pill.style.left=c.x+'px'; pill.style.top=c.y+'px'; pill.style.right='auto'; pill.style.bottom='auto'; pill.dataset.moved='1'; } }catch(e){} }
  function makeDraggable(el){
    var start=null,moved=false;
    el.addEventListener('pointerdown',function(e){ var r=el.getBoundingClientRect(); start={id:e.pointerId,dx:e.clientX-r.left,dy:e.clientY-r.top,sx:e.clientX,sy:e.clientY}; moved=false; el.setPointerCapture(e.pointerId); });
    el.addEventListener('pointermove',function(e){ if(!start||e.pointerId!==start.id)return; var x=e.clientX-start.dx,y=e.clientY-start.dy; if(Math.abs(e.clientX-start.sx)+Math.abs(e.clientY-start.sy)>4)moved=true; if(!moved)return; el.classList.add('lc-dragging'); var c=clampPill(x,y); el.style.left=c.x+'px'; el.style.top=c.y+'px'; el.style.right='auto'; el.style.bottom='auto'; el.dataset.moved='1'; });
    function end(e){ if(!start||e.pointerId!==start.id)return; start=null; el.classList.remove('lc-dragging'); if(moved){ var r=el.getBoundingClientRect(); var snapX=(r.left+r.width/2<innerWidth/2)?8:innerWidth-r.width-8; var c=clampPill(snapX,r.top); el.style.transition='left .25s cubic-bezier(.22,1,.36,1),top .25s'; el.style.left=c.x+'px'; el.style.top=c.y+'px'; try{localStorage.setItem('lc_pill_pos',JSON.stringify(c));}catch(err){} setTimeout(function(){el.style.transition='';},280); } }
    el.addEventListener('pointerup',end); el.addEventListener('pointercancel',end);
    el.addEventListener('dblclick',function(){ try{localStorage.removeItem('lc_pill_pos');}catch(e){} el.style.left='auto';el.style.top='auto';el.style.right='12px';el.style.bottom='12px';delete el.dataset.moved; });
    addEventListener('resize',function(){ if(el.style.left&&el.style.left!=='auto'){var r=el.getBoundingClientRect();var c=clampPill(r.left,r.top);el.style.left=c.x+'px';el.style.top=c.y+'px';} });
  }

  function timeOf(date) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function renderPill(state, data) {
    var el = ensurePill();
    var dot = state === 'online' ? '#15803d' : state === 'offline' ? '#b3261e' : '#b45309';
    var text;
    if (state === 'offline') {
      text = 'Offline' + (lastSyncAt ? ' · last sync ' + timeOf(lastSyncAt) : '');
    } else if (state === 'unreachable') {
      text = 'Server unreachable' + (lastSyncAt ? ' · last sync ' + timeOf(lastSyncAt) : '');
    } else {
      var queues = [];
      if (data && data.whatsappQueued != null) queues.push('WhatsApp queue ' + data.whatsappQueued);
      if (data && data.analyserPending != null && data.analyserPending > 0) {
        queues.push('analyser waiting ' + data.analyserPending);
      }
      if (data && data.backupAlert) queues.push('backup warning');
      text = 'Online · synced ' + timeOf(lastSyncAt || new Date()) +
        (queues.length ? ' · ' + queues.join(' · ') : '');
    }
    el.innerHTML = '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' +
      dot + ';margin-right:6px"></span>' + text;
    el.style.display = '';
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
      lastSyncAt = new Date();
      renderPill(data && data.ok ? 'online' : 'unreachable', data);
    } catch (e) {
      renderPill('unreachable');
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
