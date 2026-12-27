const CACHE_NAME = 'labcore-v8.9.12';
const ASSETS = [
  '/shared/labcore-theme-boot.js',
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
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS).catch(() => {})));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (new URL(req.url).pathname.startsWith('/api/')) return; // never cache patient data
  event.respondWith(
    fetch(req).then(response => {
      // Only static shared assets are cached — never HTML (CSP nonces)
      // and never API/patient data.
      if (response && response.status === 200 && response.type === 'basic' &&
          new URL(req.url).pathname.startsWith('/shared/')) {
        const clone = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(req, clone));
      }
      return response;
    }).catch(() => caches.match(req).then(cached => cached || Response.error()))
  );
});
