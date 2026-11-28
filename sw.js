/* Service worker: makes the dashboard installable and lets the app shell open instantly (and offline, showing the sign-in/last shell).
 * Live data is never cached: Firebase/Google requests are not handled here. Bump CACHE when shipping new files. */
const CACHE = 'phone-activity-v11';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'config.js', 'manifest.webmanifest', 'share.html', 'share.js', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.search) return; // never cache token-bearing/query URLs; external requests pass through
  e.respondWith(fetch(req).then(res => {                                     // network first so updates show up, cache as fallback
    const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); return res;
  }).catch(() => caches.match(req).then(r => r || caches.match('index.html'))));
});
