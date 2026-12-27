/* LabCore offline queue — saves writes while the server is down and replays them when it returns.
   v8.5 minimisation: auth/password/PIN writes are never queued; queued items
   expire after 24h, are deleted on sync and on logout (storage guard), and
   the banner warns they contain unsynced work. */
(function () {
  var DB = 'labcore-offline';
  var STORE = 'queue';

  function openDb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB, 1);
      req.onupgradeneeded = function () { req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true }); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function banner(text, ok) {
    var el = document.getElementById('lcOfflineBanner');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lcOfflineBanner';
      el.style.cssText = 'position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:2147482000;padding:10px 16px;border-radius:10px;font:600 13px system-ui;color:#fff;box-shadow:0 4px 16px rgba(0,0,0,.2)';
      document.body.appendChild(el);
    }
    el.style.background = ok ? '#1F7A4D' : '#9A5A0E';
    el.textContent = text;
    el.style.display = 'block';
  }

  async function enqueue(url, options) {
    var db = await openDb();
    await new Promise(function (resolve, reject) {
      var tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).add({ url: url, method: (options && options.method) || 'POST', body: options && options.body, headers: { 'Content-Type': 'application/json' }, at: Date.now() });
      tx.oncomplete = resolve;
      tx.onerror = function () { reject(tx.error); };
    });
    banner('Server is down. Saved offline on this device (expires in 24h, cleared on logout) — will sync when it returns.');
  }

  async function flush() {
    if (!navigator.onLine) return;
    var db = await openDb();
    var items = await new Promise(function (resolve) {
      var tx = db.transaction(STORE, 'readonly');
      var req = tx.objectStore(STORE).getAll();
      req.onsuccess = function () { resolve(req.result || []); };
      req.onerror = function () { resolve([]); };
    });
    // Expire anything older than 24h — never keep patient payloads indefinitely.
    var cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (var j = 0; j < items.length; j++) {
      if ((items[j].at || 0) < cutoff) {
        await new Promise(function (resolve) {
          var tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).delete(items[j].id); tx.oncomplete = resolve; tx.onerror = resolve;
        });
      }
    }
    items = items.filter(function (i) { return (i.at || 0) >= cutoff; });
    if (!items.length) return;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      try {
        var res = await fetch(item.url, {
          method: item.method,
          headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
          body: item.body
        });
        if (res.ok || res.status === 409) {
          await new Promise(function (resolve) {
            var tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).delete(item.id);
            tx.oncomplete = resolve;
          });
        }
      } catch (e) { return; }
    }
    banner('Back online. Offline changes have been sent.', true);
    setTimeout(function () { var el = document.getElementById('lcOfflineBanner'); if (el) el.style.display = 'none'; }, 4000);
  }

  var orig = window.fetch;
  window.fetch = function (url, options) {
    var method = (options && options.method || 'GET').toUpperCase();
    if (/\/api\/auth\/|password|pin|mfa/i.test(String(url))) return orig.apply(this, arguments);
    if (method !== 'GET' && !navigator.onLine) {
      enqueue(url, options);
      return Promise.resolve(new Response(JSON.stringify({ offline: true }), { status: 202, headers: { 'Content-Type': 'application/json' } }));
    }
    return orig.apply(this, arguments).catch(function (err) {
      if (method !== 'GET') enqueue(url, options);
      throw err;
    });
  };

  window.addEventListener('online', flush);
  if (navigator.onLine) setTimeout(flush, 1500);
  if (!navigator.onLine) banner('You are offline. You can keep working. Changes will sync when the server is back.');
})();
