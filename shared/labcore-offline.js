/* LabCore offline sync — v8.9.39 (Jacob: strengthen offline sync).
 * Honest rules: a queued change is "Waiting to sync", NEVER saved,
 * until the server confirms. Payloads are AES-GCM encrypted in
 * IndexedDB with a non-extractable device key, bound to the staff
 * member who made them; another session cannot replay/read them.
 * No passwords/PINs/tokens queued; auth/step-up/backup/refund/
 * approval/deletion/payout/day-close/upload actions are blocked
 * offline in plain words instead of being faked. Every queueable
 * write carries an idempotency key from the FIRST attempt, so a
 * replay returns the server's original response, never a duplicate.
 * Replay is ordered; conflict/failure pauses the queue and surfaces
 * in the panel — nothing silently discarded. Items expire after
 * 24h into a visible Expired state (warned from 20h). Logout warns
 * and preserves the encrypted queue for the same user. Drafts for
 * key forms are encrypted the same way, never localStorage.
 */
(function () {
  'use strict';
  if (window.__lcOfflineV2) return;
  window.__lcOfflineV2 = true;
  var DB = 'labcore-offline-v2', OLD_DB = 'labcore-offline';
  var QUEUE = 'queue', META = 'meta', DRAFTS = 'drafts';
  var EXPIRY_MS = 24 * 60 * 60 * 1000, WARN_MS = 20 * 60 * 60 * 1000;
  var origFetch = window.fetch.bind(window);
  var flushing = false, flushTimer = null, healthTimer = null, seqCounter = 0;
  var lastState = { pending: 0, failed: 0, conflict: 0, expired: 0, otherUser: 0, syncing: false };

  function currentUser() {
    try {
      var raw = sessionStorage.getItem('labcore_current_user') ||
        localStorage.getItem('labcore_current_user');
      var u = raw ? JSON.parse(raw) : null;
      return u && (u.id || u.staffId) ? u : null;
    } catch (e) { return null; }
  }
  function userId() { var u = currentUser(); return u ? String(u.id || u.staffId) : null; }
  function csrf() {
    var m = document.cookie.match(/(?:^|; )labcore_csrf=([^;]*)/);
    return m ? decodeURIComponent(m[1]) : '';
  }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'lc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function toast(msg, kind) {
    if (!window.lcMessage) return;
    var waiting = /waiting to sync|connection dropped|server unavailable/i.test(msg);
    window.lcMessage(msg, kind || 'warning', waiting
      ? { title: 'Waiting to sync', dedupeKey: 'waiting-to-sync', duration: 10000 }
      : undefined);
  }

  var dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(QUEUE)) db.createObjectStore(QUEUE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
        if (!db.objectStoreNames.contains(DRAFTS)) db.createObjectStore(DRAFTS, { keyPath: 'id' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbPromise;
  }
  function getAll(store) {
    return openDb().then(function (db) {
      return new Promise(function (resolve) {
        var req = db.transaction(store, 'readonly').objectStore(store).getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { resolve([]); };
      });
    });
  }
  function put(store, value) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(store, 'readwrite');
        t.objectStore(store).put(value);
        t.oncomplete = resolve; t.onerror = function () { reject(t.error); };
      });
    });
  }
  function del(store, key) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(store, 'readwrite');
        t.objectStore(store).delete(key);
        t.oncomplete = resolve; t.onerror = function () { reject(t.error); };
      });
    });
  }

  var keyPromise = null;
  function deviceKey() {
    if (keyPromise) return keyPromise;
    keyPromise = (async function () {
      if (!window.crypto || !crypto.subtle) throw new Error('no-webcrypto');
      var rows = await getAll(META);
      var row = rows.filter(function (r) { return r.key === 'deviceKey'; })[0];
      if (row && row.value) return row.value;
      var key = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await put(META, { key: 'deviceKey', value: key });
      return key;
    })();
    return keyPromise;
  }
  function b64(buf) {
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }
  function unb64(s) {
    var bin = atob(s), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  async function encryptText(text) {
    var key = await deviceKey();
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var cipher = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(text));
    return { iv: b64(iv), cipher: b64(cipher) };
  }
  async function decryptText(item) {
    var key = await deviceKey();
    var plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(item.iv) }, key, unb64(item.cipher));
    return new TextDecoder().decode(plain);
  }

  var BLOCKED = [
    [/\/api\/auth\//, 'Sign-in and password actions'],
    [/password|step-up|\/pin\b|mfa/i, 'Password/PIN actions'],
    [/\/api\/backup\//, 'Backups'],
    [/factory-reset|clear-patient|patient-clear/i, 'Data clearing'],
    [/\/api\/refunds/, 'Refunds'],
    [/\/approve|\/reject|\/decision|\/decide/, 'Approvals'],
    [/commission.*payout|payouts/, 'Commission payouts'],
    [/day-close|shift-close|cash-up.*close/, 'Day/shift closing'],
    [/paystack|initialize-payment/, 'Online payment initiation'],
    [/\/api\/staff\b/, 'Staff account changes'],
    [/\/api\/whatsapp\/.*send|\/api\/email\/.*send|send-message/, 'Sending messages']
  ];
  function classify(method, path, body, contentType) {
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return 'pass';
    if (!/\/api\//.test(path)) return 'pass';
    if (body != null && typeof body !== 'string') return 'upload';
    if (/multipart\/form-data/i.test(contentType || '')) return 'upload';
    if (/\/dicom\b|\/upload|\/files\b|\/attachments\b/i.test(path)) return 'upload';
    if (method === 'DELETE') return 'blocked:Deletions';
    for (var i = 0; i < BLOCKED.length; i++) {
      if (BLOCKED[i][0].test(path)) return 'blocked:' + BLOCKED[i][1];
    }
    return 'queue';
  }
  function labelFor(method, path) {
    var p = path.toLowerCase();
    if (/\/patients/.test(p)) return 'Patient registration / record';
    if (/payment|billing.*pay|collect/.test(p)) return 'Payment';
    if (/result|validate/.test(p)) return 'Result / validation';
    if (/specimen/.test(p)) return 'Specimen';
    if (/encounter|order|request/.test(p)) return 'Diagnostic request';
    if (/imaging|radiograph|sonograph|report/.test(p)) return 'Imaging / report';
    if (/price/.test(p)) return 'Price change';
    if (/stock|pharmacy/.test(p)) return 'Stock / pharmacy';
    if (/settings|config|panel|range/.test(p)) return 'Settings / catalogue';
    if (/appointment/.test(p)) return 'Appointment';
    if (/referral/.test(p)) return 'Referral';
    return 'Change (' + method + ')';
  }

  async function refreshState() {
    var items = await getAll(QUEUE);
    var me = userId(), now = Date.now(), changed = false;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if ((it.status === 'pending' || it.status === 'session') && it.expiresAt < now) {
        it.status = 'expired';
        it.lastError = 'Waiting over 24 hours. Extend, retry or discard — it was not sent.';
        await put(QUEUE, it); changed = true;
      }
    }
    if (changed) items = await getAll(QUEUE);
    var mine = items.filter(function (x) { return x.userId === me; });
    lastState = {
      total: items.length,
      pending: mine.filter(function (x) { return x.status === 'pending' || x.status === 'session'; }).length,
      failed: mine.filter(function (x) { return x.status === 'failed'; }).length,
      conflict: mine.filter(function (x) { return x.status === 'conflict'; }).length,
      expired: mine.filter(function (x) { return x.status === 'expired'; }).length,
      expiringSoon: mine.filter(function (x) {
        return x.status === 'pending' && (x.createdAt + WARN_MS) < now;
      }).length,
      otherUser: items.filter(function (x) { return x.userId !== me; }).length,
      syncing: flushing
    };
    renderButton();
    try { window.dispatchEvent(new CustomEvent('lc-sync-state', { detail: lastState })); } catch (e) {}
    return items;
  }
  window.lcOfflineQueueState = function () { return lastState; };
  window.lcOfflinePendingCount = async function () {
    await refreshState();
    return lastState.pending + lastState.failed + lastState.conflict + lastState.expired;
  };

  function renderButton() {
    if (!document.body) return;
    var btn = document.getElementById('lcSyncButton');
    var attention = lastState.failed + lastState.conflict + lastState.expired;
    var waiting = lastState.pending;
    if (!waiting && !attention && !lastState.otherUser && !flushing) {
      if (btn) btn.style.display = 'none';
      return;
    }
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'lcSyncButton'; btn.type = 'button';
      btn.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147481000;' +
        'border:0;border-radius:999px;padding:11px 16px;min-height:44px;max-width:calc(100vw - 24px);' +
        'font:700 13px system-ui;color:#fff;box-shadow:0 4px 16px rgba(0,0,0,.25);cursor:pointer';
      btn.addEventListener('click', openPanel);
      document.body.appendChild(btn);
    }
    btn.style.display = 'block';
    btn.style.background = attention ? '#b3261e' : (flushing ? '#245b86' : '#9a5a0e');
    btn.textContent = flushing ? 'Syncing…'
      : attention ? '⚠ Sync needs attention (' + attention + ')'
      : waiting ? 'Waiting to sync (' + waiting + ')'
      : 'Sync queue (' + lastState.otherUser + ' from another staff member)';
    btn.setAttribute('aria-label', btn.textContent + ' — tap to view the sync queue');
  }
  function statusText(it) {
    return {
      pending: 'Waiting to sync', session: 'Session expired — sign in again',
      failed: 'Failed — needs your action', conflict: 'Conflict — needs your action',
      expired: 'Expired — not sent', syncing: 'Syncing…'
    }[it.status] || it.status;
  }
  async function findItem(id) {
    var items = await getAll(QUEUE);
    return items.filter(function (x) { return x.id === id; })[0] || null;
  }
  async function resetItem(id, extend) {
    var it = await findItem(id);
    if (!it || it.userId !== userId()) return;
    it.status = 'pending'; it.lastError = null;
    if (extend || it.expiresAt < Date.now()) it.expiresAt = Date.now() + EXPIRY_MS;
    await put(QUEUE, it); await refreshState();
  }
  async function discardItem(id) {
    var it = await findItem(id);
    if (!it) return;
    var u = currentUser(), mine = it.userId === userId();
    if (!mine && !(u && (u.role === 'admin' || u.isOwner))) return;
    if (!window.confirm('Discard this waiting change?\n\n' + it.label + ' — ' + statusText(it) +
      '\n\nIt was never saved on the server and cannot be recovered after discarding.')) return;
    await del(QUEUE, id); await refreshState();
    toast('Waiting change discarded. It was never saved on the server.', 'warning');
    try {
      origFetch('/api/audit', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf() },
        body: JSON.stringify({
          event: 'offline.queue.discarded', entity: 'offline_queue', entityId: it.id,
          note: it.label + ' (' + it.method + ' ' + it.path + ') discarded by ' +
            (mine ? 'its owner' : 'an administrator') + '; status was ' + it.status
        })
      }).catch(function () {});
    } catch (e) {}
  }
  async function openPanel() {
    var items = (await refreshState()).slice().sort(function (a, b) { return a.seq - b.seq; });
    var me = userId(), u = currentUser();
    var isAdmin = u && (u.role === 'admin' || u.isOwner);
    var old = document.getElementById('lcSyncPanel');
    if (old) old.remove();
    var wrap = document.createElement('div');
    wrap.id = 'lcSyncPanel';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-label', 'Sync queue');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147481500;background:rgba(20,18,45,.55);' +
      'display:flex;align-items:flex-end;justify-content:center;padding:12px';
    var btnStyle = 'min-height:40px;padding:6px 12px;border-radius:8px;border:1px solid #bdbacb;background:#fff;font-weight:600;cursor:pointer';
    var rows = items.length ? items.map(function (it) {
      var mine = it.userId === me, actions = '';
      if (mine) {
        actions = '<button type="button" data-sync-retry="' + esc(it.id) + '" style="' + btnStyle + '">Retry</button>' +
          (it.status === 'expired'
            ? ' <button type="button" data-sync-extend="' + esc(it.id) + '" style="' + btnStyle + '">Keep 24h more</button>' : '') +
          ' <button type="button" data-sync-discard="' + esc(it.id) + '" style="' + btnStyle + ';border-color:#e5b4b0;color:#b3261e">Discard</button>';
      } else if (isAdmin) {
        actions = '<button type="button" data-sync-discard="' + esc(it.id) + '" style="' + btnStyle + ';border-color:#e5b4b0;color:#b3261e">Discard (admin)</button>';
      }
      return '<div style="border:1px solid #e6e4e0;border-radius:10px;padding:12px;margin-bottom:10px">' +
        '<div style="font-weight:700;font-size:14px">' + esc(it.label) + '</div>' +
        '<div style="font-size:12px;color:#55516e;margin:3px 0">' +
        esc(new Date(it.createdAt).toLocaleString()) +
        (mine ? '' : ' · by ' + esc(it.userName || 'another staff member') + ' (locked to them)') +
        ' · attempts ' + (it.attempts || 0) + '</div>' +
        '<div style="font-size:13px;font-weight:600;color:' +
        (it.status === 'pending' ? '#9a5a0e' : '#b3261e') + '">' + esc(statusText(it)) + '</div>' +
        (it.lastError ? '<div style="font-size:12px;color:#55516e;margin-top:3px">' + esc(it.lastError) + '</div>' : '') +
        (actions ? '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">' + actions + '</div>' : '') +
        '</div>';
    }).join('')
      : '<p style="font-size:14px;color:#55516e">Nothing is waiting. Everything on this device has synced.</p>';
    wrap.innerHTML =
      '<div style="background:#fff;color:#1d1b33;border-radius:14px;max-width:560px;width:100%;' +
      'max-height:88vh;overflow:auto;padding:20px;box-shadow:0 18px 50px rgba(20,18,45,.35);font-family:system-ui">' +
      '<h2 style="margin:0 0 6px;font-size:18px">Sync queue</h2>' +
      '<p style="margin:0 0 14px;font-size:13px;line-height:1.5;color:#55516e">' +
      'These changes are encrypted on this device and are <strong>not saved on the server yet</strong>. ' +
      'They sync in order when the connection returns. Do not issue a final receipt or report from a waiting item.</p>' +
      rows +
      '<div style="display:flex;gap:10px;justify-content:flex-end;margin-top:14px;flex-wrap:wrap">' +
      '<button type="button" id="lcSyncRetryAll" style="min-height:44px;padding:8px 16px;border:0;border-radius:9px;background:#245b86;color:#fff;font-weight:700;cursor:pointer">Retry now</button>' +
      '<button type="button" id="lcSyncClose" style="min-height:44px;padding:8px 16px;border:1px solid #bdbacb;border-radius:9px;background:#fff;font-weight:600;cursor:pointer">Close</button>' +
      '</div></div>';
    document.body.appendChild(wrap);
    wrap.addEventListener('click', async function (e) {
      if (e.target === wrap || e.target.id === 'lcSyncClose') { wrap.remove(); return; }
      if (e.target.id === 'lcSyncRetryAll') { wrap.remove(); flush(true); return; }
      var retryId = e.target.getAttribute && e.target.getAttribute('data-sync-retry');
      var extendId = e.target.getAttribute && e.target.getAttribute('data-sync-extend');
      var discardId = e.target.getAttribute && e.target.getAttribute('data-sync-discard');
      if (retryId) { await resetItem(retryId, false); wrap.remove(); flush(true); }
      if (extendId) { await resetItem(extendId, true); openPanel(); }
      if (discardId) { await discardItem(discardId); openPanel(); }
    });
  }
  window.lcOpenSyncQueue = openPanel;

  async function enqueue(method, path, bodyText, idempotencyKey) {
    var u = currentUser();
    if (!u) throw new Error('no-session');
    var enc = await encryptText(JSON.stringify({ body: bodyText }));
    var now = Date.now();
    var item = {
      id: uuid(), seq: now * 1000 + (seqCounter++ % 1000),
      userId: String(u.id || u.staffId), userName: u.name || '', role: u.role || '',
      method: method, path: path, label: labelFor(method, path),
      idempotencyKey: idempotencyKey, iv: enc.iv, cipher: enc.cipher,
      status: 'pending', attempts: 0, createdAt: now,
      expiresAt: now + EXPIRY_MS, lastError: null, lastAttemptAt: null
    };
    await put(QUEUE, item);
    await refreshState();
    return item;
  }
  function pendingResponse(item) {
    return new Response(JSON.stringify({
      offline: true, pendingSync: true, waitingToSync: true,
      idempotencyKey: item.idempotencyKey, queueId: item.id,
      message: 'Waiting to sync — this is not saved on the server yet.'
    }), { status: 202, headers: { 'Content-Type': 'application/json' } });
  }
  function blockedResponse(kind) {
    var message = kind === 'upload'
      ? 'Uploads cannot be queued offline. Nothing was sent — keep the file on this device and upload it when the connection returns.'
      : kind.replace('blocked:', '') + ' cannot be done offline. Nothing was saved — reconnect and try again.';
    toast(message, 'error');
    return new Response(JSON.stringify({ error: 'offline_blocked', message: message }),
      { status: 503, headers: { 'Content-Type': 'application/json' } });
  }

  function scheduleFlush(ms) {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(function () { flush(false); }, ms || 30000);
  }
  function scheduleHealthCheck() {
    if (healthTimer) return;
    healthTimer = setTimeout(async function () {
      healthTimer = null;
      if (!lastState.pending) return;
      try {
        var res = await origFetch('/api/health', { credentials: 'same-origin', cache: 'no-store' });
        if (res.ok) { flush(true); return; }
      } catch (e) {}
      scheduleHealthCheck();
    }, 20000);
  }
  async function flush(force) {
    if (flushing) return;
    var me = userId();
    if (!me) { await refreshState(); return; }
    var items = (await refreshState())
      .filter(function (x) { return x.userId === me; })
      .sort(function (a, b) { return a.seq - b.seq; });
    if (!items.length || !navigator.onLine) { renderButton(); return; }
    flushing = true; renderButton();
    var synced = 0;
    try {
      for (var idx = 0; idx < items.length; idx++) {
        var it = items[idx];
        if (it.status === 'failed' || it.status === 'conflict' || it.status === 'expired') break;
        var bodyText = null;
        try {
          bodyText = JSON.parse(await decryptText(it)).body;
        } catch (e) {
          it.status = 'failed';
          it.lastError = 'This waiting change could not be read on this device. Discard it and re-enter the change.';
          await put(QUEUE, it); break;
        }
        it.attempts = (it.attempts || 0) + 1;
        it.lastAttemptAt = Date.now();
        await put(QUEUE, it);
        var res = null, data = null;
        try {
          res = await origFetch(it.path, {
            method: it.method, credentials: 'same-origin',
            headers: {
              'Content-Type': 'application/json',
              'x-csrf-token': csrf(),
              'x-idempotency-key': it.idempotencyKey
            },
            body: bodyText == null ? undefined : bodyText
          });
          try { data = await res.clone().json(); } catch (e) {}
        } catch (netErr) {
          it.status = 'pending';
          it.lastError = 'Connection dropped during sync. It will retry automatically.';
          await put(QUEUE, it);
          scheduleFlush(30000); scheduleHealthCheck();
          break;
        }
        if (res.ok && !(data && data.approvalRequired)) {
          await del(QUEUE, it.id); synced++;
          continue;
        }
        var msg = (data && (data.message || data.error)) || ('Server answered ' + res.status);
        if (res.status === 401) {
          it.status = 'session';
          it.lastError = 'Your session expired. Sign in again as the same staff member to sync this.';
          await put(QUEUE, it);
          toast('Session expired — waiting changes are kept encrypted for you. Sign in again to sync.', 'warning');
          break;
        }
        if (res.status === 409 && data && data.error === 'idempotency_in_progress') {
          it.status = 'pending'; it.lastError = msg;
          await put(QUEUE, it); scheduleFlush(15000);
          break;
        }
        if (res.status >= 500) {
          it.status = 'pending';
          it.lastError = 'Server unavailable (' + res.status + '). It will retry automatically.';
          await put(QUEUE, it);
          scheduleFlush(30000); scheduleHealthCheck();
          break;
        }
        if (res.status === 409 || res.status === 422) {
          it.status = 'conflict'; it.lastError = msg;
          await put(QUEUE, it);
          toast('A waiting change conflicts with the server and needs your action. Tap the sync button.', 'error');
          break;
        }
        it.status = 'failed'; it.lastError = msg;
        await put(QUEUE, it);
        toast('A waiting change could not be saved: ' + msg, 'error');
        break;
      }
    } finally {
      flushing = false;
      await refreshState();
      if (synced > 0) {
        toast(synced + ' waiting change' + (synced === 1 ? '' : 's') + ' synced to the server.', 'success');
        try { window.dispatchEvent(new CustomEvent('lc-sync-complete', { detail: { synced: synced } })); } catch (e) {}
      }
      if (lastState.pending > 0) scheduleFlush(30000);
    }
  }
  window.lcFlushOfflineQueue = function () { return flush(true); };

  window.fetch = async function (input, options) {
    options = options || {};
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var method = String(options.method || (input && input.method) || 'GET').toUpperCase();
    var path = url;
    try { path = new URL(url, window.location.origin).pathname; } catch (e) {}
    var body = options.body, headers = {};
    try {
      new Headers(options.headers || {}).forEach(function (v, k) { headers[k.toLowerCase()] = v; });
    } catch (e) {}
    var kind = classify(method, path, body, headers['content-type']);
    if (kind === 'pass') return origFetch(input, options);
    if (!navigator.onLine) {
      if (kind !== 'queue') return blockedResponse(kind);
      try {
        var item = await enqueue(method, path, body == null ? null : String(body), uuid());
        toast('Waiting to sync — not saved on the server yet. Tap the sync button to see the queue.', 'warning');
        return pendingResponse(item);
      } catch (e) {
        return blockedResponse('blocked:Offline saving on this device');
      }
    }
    if (kind !== 'queue') {
      try {
        return await origFetch(input, options);
      } catch (err) {
        toast('Connection dropped — this was NOT saved or queued. Reconnect and try again.', 'error');
        throw err;
      }
    }
    var key = headers['x-idempotency-key'] || uuid();
    var attemptOptions = Object.assign({}, options, {
      headers: Object.assign({}, options.headers || {}, { 'x-idempotency-key': key })
    });
    var res;
    try {
      res = await origFetch(input, attemptOptions);
    } catch (netErr) {
      try {
        var queued = await enqueue(method, path, body == null ? null : String(body), key);
        toast('Connection dropped — change is waiting to sync, not saved yet.', 'warning');
        scheduleFlush(15000); scheduleHealthCheck();
        return pendingResponse(queued);
      } catch (e) { throw netErr; }
    }
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      try {
        var queued2 = await enqueue(method, path, body == null ? null : String(body), key);
        toast('Server unavailable — change is waiting to sync, not saved yet.', 'warning');
        scheduleFlush(15000); scheduleHealthCheck();
        return pendingResponse(queued2);
      } catch (e) { return res; }
    }
    return res;
  };

  var DRAFT_PAGES = {
    'patient-registration.html': 'Patient registration',
    'result-entry.html': 'Result entry',
    'sonographer.html': 'Sonography report',
    'radiographer.html': 'Radiography',
    'radiologist-console.html': 'Radiology report',
    'requests.html': 'Diagnostic request'
  };
  var pageName = (window.location.pathname.split('/').pop() || '').toLowerCase();
  function draftFields() {
    var out = {};
    document.querySelectorAll('input, textarea, select').forEach(function (el) {
      var id = el.id || el.name;
      if (!id) return;
      var type = (el.type || '').toLowerCase();
      if (['password', 'file', 'hidden', 'submit', 'button'].indexOf(type) >= 0) return;
      if (/pin|password|token/i.test(id)) return;
      out[id] = (type === 'checkbox' || type === 'radio')
        ? { checked: Boolean(el.checked), value: el.value }
        : { value: el.value };
    });
    return out;
  }
  var draftTimer = null;
  async function saveDraft() {
    var me = userId();
    if (!me || !DRAFT_PAGES[pageName]) return;
    var fields = draftFields();
    var hasContent = Object.keys(fields).some(function (k) {
      var f = fields[k];
      return f.checked || (f.value && String(f.value).trim().length > 1);
    });
    var id = me + ':' + pageName;
    if (!hasContent) { await del(DRAFTS, id).catch(function () {}); return; }
    try {
      var enc = await encryptText(JSON.stringify(fields));
      await put(DRAFTS, {
        id: id, userId: me, page: pageName, iv: enc.iv, cipher: enc.cipher,
        savedAt: Date.now(), expiresAt: Date.now() + EXPIRY_MS
      });
    } catch (e) {}
  }
  async function offerDraft() {
    var me = userId();
    if (!me || !DRAFT_PAGES[pageName]) return;
    var rows = await getAll(DRAFTS);
    var draft = rows.filter(function (r) { return r.id === me + ':' + pageName; })[0];
    if (!draft) return;
    if (draft.expiresAt < Date.now()) {
      await del(DRAFTS, draft.id);
      toast('An unsaved ' + DRAFT_PAGES[pageName] + ' draft from over 24 hours ago was removed.', 'warning');
      return;
    }
    var bar = document.createElement('div');
    bar.id = 'lcDraftBar';
    bar.style.cssText = 'position:fixed;left:12px;right:12px;bottom:64px;z-index:2147481000;' +
      'background:#fff8e6;border:1px solid #e3c878;color:#5c4303;border-radius:12px;' +
      'padding:12px 14px;font:600 13px system-ui;box-shadow:0 4px 16px rgba(0,0,0,.18);' +
      'display:flex;gap:10px;align-items:center;flex-wrap:wrap';
    bar.innerHTML = '<span style="flex:1;min-width:200px">Unsaved ' + esc(DRAFT_PAGES[pageName]) +
      ' draft from ' + esc(new Date(draft.savedAt).toLocaleString()) +
      ' on this device. Restore it?</span>' +
      '<button type="button" id="lcDraftRestore" style="min-height:40px;padding:6px 14px;border:0;border-radius:8px;background:#9a5a0e;color:#fff;font-weight:700;cursor:pointer">Restore draft</button>' +
      '<button type="button" id="lcDraftDiscard" style="min-height:40px;padding:6px 14px;border:1px solid #c9b98a;border-radius:8px;background:#fff;font-weight:600;cursor:pointer">Discard</button>';
    document.body.appendChild(bar);
    bar.querySelector('#lcDraftDiscard').addEventListener('click', async function () {
      await del(DRAFTS, draft.id); bar.remove();
    });
    bar.querySelector('#lcDraftRestore').addEventListener('click', async function () {
      try {
        var fields = JSON.parse(await decryptText(draft));
        Object.keys(fields).forEach(function (id) {
          var el = document.getElementById(id) ||
            document.querySelector('[name="' + id.replace(/"/g, '') + '"]');
          if (!el) return;
          if (fields[id].checked !== undefined && (el.type === 'checkbox' || el.type === 'radio')) {
            el.checked = fields[id].checked;
          } else if (fields[id].value !== undefined) {
            el.value = fields[id].value;
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        });
        toast('Draft restored. Check every field before saving — it is not saved on the server yet.', 'warning');
      } catch (e) {
        toast('That draft could not be read on this device.', 'error');
      }
      bar.remove();
    });
  }
  if (DRAFT_PAGES[pageName]) {
    document.addEventListener('input', function () {
      if (draftTimer) clearTimeout(draftTimer);
      draftTimer = setTimeout(saveDraft, 800);
    }, true);
    document.addEventListener('submit', function () {
      var me = userId();
      if (me) del(DRAFTS, me + ':' + pageName).catch(function () {});
    }, true);
  }

  async function migrateLegacy() {
    try {
      var legacy = await new Promise(function (resolve) {
        var req = indexedDB.open(OLD_DB, 1);
        req.onsuccess = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains('queue')) { db.close(); resolve([]); return; }
          var get = db.transaction('queue', 'readonly').objectStore('queue').getAll();
          get.onsuccess = function () { var rows = get.result || []; db.close(); resolve(rows); };
          get.onerror = function () { db.close(); resolve([]); };
        };
        req.onerror = function () { resolve([]); };
      });
      if (legacy.length) {
        var me = userId(), u = currentUser();
        for (var i = 0; i < legacy.length; i++) {
          var old = legacy[i], path = String(old.url || '');
          try { path = new URL(path, window.location.origin).pathname; } catch (e) {}
          var enc = await encryptText(JSON.stringify({
            body: old.body == null ? null : String(old.body)
          }));
          await put(QUEUE, {
            id: uuid(), seq: (old.at || Date.now()) * 1000 + i,
            userId: me || 'unknown', userName: u ? u.name : '', role: u ? u.role : '',
            method: old.method || 'POST', path: path,
            label: labelFor(old.method || 'POST', path) + ' (from older version)',
            idempotencyKey: uuid(), iv: enc.iv, cipher: enc.cipher,
            status: 'conflict', attempts: 0,
            createdAt: old.at || Date.now(), expiresAt: Date.now() + EXPIRY_MS,
            lastError: 'Saved by the older offline queue without an owner or duplicate protection. Review before retrying — it may already have reached the server.',
            lastAttemptAt: null
          });
        }
        toast(legacy.length + ' older offline change(s) need review in the sync queue before they can sync.', 'warning');
      }
      indexedDB.deleteDatabase(OLD_DB);
    } catch (e) {}
  }

  window.lcOfflineBeforeLogout = async function () {
    var count = await window.lcOfflinePendingCount();
    if (!count) return true;
    return window.confirm(
      'You have ' + count + ' change(s) waiting to sync on this device.\n\n' +
      'They are NOT saved on the server yet. Signing out keeps them encrypted ' +
      'here for you — sign in again as the same staff member to sync them.\n\n' +
      'Sign out and keep them waiting?');
  };

  window.addEventListener('online', function () { flush(true); });
  window.addEventListener('offline', function () { refreshState(); });
  window.addEventListener('focus', function () { flush(false); });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) flush(false);
  });
  setInterval(function () {
    if (lastState.pending > 0) flush(false);
    else refreshState();
  }, 30000);

  (async function init() {
    await migrateLegacy();
    await refreshState();
    if (lastState.expiringSoon > 0) {
      toast(lastState.expiringSoon + ' waiting change(s) expire within 4 hours. Sync or review them in the sync queue.', 'warning');
    }
    if (lastState.otherUser > 0 && userId()) {
      toast(lastState.otherUser + ' waiting change(s) on this device belong to another staff member and are locked to them.', 'warning');
    }
    offerDraft();
    setTimeout(function () { flush(false); }, 1200);
  })();
})();
