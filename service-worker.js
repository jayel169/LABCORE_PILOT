// v8.9.13: versioned asset URLs (?v=8.9.29) + no-store network-first
// fetches, so a phone can never keep running a previous version's
// CSS/JS after a deploy (Jacob: messages still behind the modal box
// because his phone held the pre-fix stylesheet in cache).
const CACHE_NAME = 'labcore-v8.9.29';
const V = '?v=8.9.29';
const ASSETS = [
  '/shared/labcore-theme-boot.js',
  '/shared/labcore-messages.js',
  '/shared/labcore-animations.js',
  '/shared/labcore-nav.css',
  '/shared/labcore-nav.js',
  '/shared/labcore-export.js',
  '/shared/labcore-responsive.css',
  '/shared/labcore-polish.css',
  '/shared/labcore-api.js',
  '/shared/labcore-auth.js',
  '/shared/labcore-settings.js',
  '/shared/labcore-notifications.js',
  '/shared/labcore-connectivity.js',
  '/shared/labcore-storage-guard.js',
  '/shared/vendor/fuse.min.js',
  '/shared/vendor/JsBarcode.all.min.js',
  '/shared/vendor/qrcode.min.js',
  '/manifest.json'
].map(u => u + V);

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => Promise.all(ASSETS.map(u =>
        fetch(u, { cache: 'no-store' })
          .then(r => { if (r && r.ok) return cache.put(u, r); })
          .catch(() => {})
      )))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/')) return; // never cache patient data
  // Network-first, bypassing the HTTP cache for our own code so a new
  // deploy is picked up on the next page load; cache is offline-only.
  const fresh = url.pathname.startsWith('/shared/') ||
    url.pathname.endsWith('.html') || url.pathname === '/service-worker.js';
  event.respondWith(
    fetch(req, fresh ? { cache: 'no-store' } : undefined).then(response => {
      if (response && response.status === 200 && response.type === 'basic' &&
          url.pathname.startsWith('/shared/')) {
        const clone = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(req, clone));
      }
      return response;
    }).catch(() => caches.match(req, { ignoreSearch: true })
      .then(cached => cached || Response.error()))
  );
});
