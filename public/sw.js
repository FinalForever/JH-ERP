const CACHE_NAME = 'jh-erp-static-v4';
const STATIC_ASSETS = ['/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('jh-erp-') && k !== CACHE_NAME).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('message', (event) => {
  if (event.data === 'CLEAR_APP_CACHE') event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('jh-erp-')).map((k) => caches.delete(k)))));
});
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // Only explicitly listed, same-origin immutable/static assets are cache-first. Never cache navigations, API, auth or uploads.
  if (req.method !== 'GET' || url.origin !== self.location.origin || req.mode === 'navigate' || url.pathname.startsWith('/api/') || !STATIC_ASSETS.includes(url.pathname)) return;
  event.respondWith(caches.match(req).then((cached) => cached || fetch(req).then((res) => {
    if (res.ok && res.type === 'basic' && !res.headers.has('Set-Cookie') && !/no-store|private/i.test(res.headers.get('Cache-Control') || '')) {
      const copy = res.clone(); event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)));
    }
    return res;
  })));
});
