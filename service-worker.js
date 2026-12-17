const CACHE_NAME = 'labcore-v3';
const ASSETS = [
  '/login.html',
  '/dashboard.html',
  '/patient-registration.html',
  '/requests.html',
  '/diagnostic-reports.html',
  '/results-ready.html',
  '/billing.html',
  '/price-management.html',
  '/result-entry.html',
  '/lab-reception.html',
  '/settings.html',
  '/my-account.html',
  '/shared/labcore-nav.css',
  '/shared/labcore-nav.js',
  '/shared/labcore-responsive.css',
  '/shared/labcore-polish.css',
  '/shared/labcore-api.js',
  '/shared/labcore-auth.js',
  '/shared/labcore-settings.js',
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
      if (response && response.status === 200 && response.type === 'basic') {
        const clone = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(req, clone));
      }
      return response;
    }).catch(() => caches.match(req).then(cached => cached || caches.match('/dashboard.html')))
  );
});
