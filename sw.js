/* Service worker: makes the dashboard installable and lets the app shell open instantly (offline, showing the sign-in/last shell).
 * Live data is never cached: Firebase/Google requests are not handled here. Bump CACHE when shipping new files. */
const CACHE = 'phone-activity-v11';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'config.js', 'manifest.webmanifest', 'share.html', 'share.js', 'icons/icon-192.png', 'icons/icon-512.png'];

function reportServiceWorkerFailure(feature, error) {
  const record = {
    id: 'SW-' + Date.now().toString(36),
    layer: 'service-worker',
    feature,
    at: new Date().toISOString(),
    error: String((error && error.name) || 'Error'),
    message: String((error && error.message) || error || 'Unknown failure').slice(0, 700),
    cause: String((error && error.cause && error.cause.message) || (error && error.message) || error || 'Unknown failure').slice(0, 700)
  };
  console.error('[ActivityTracker service worker failure]', record, error);
  self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
    clients.forEach(client => client.postMessage({ type: 'AT_SERVICE_WORKER_FAILURE', failure: record }));
  }).catch(clientError => console.error('[ActivityTracker service worker] Could not notify clients:', clientError));
}

self.addEventListener('error', event => {
  reportServiceWorkerFailure('service-worker.error', event.error || new Error(event.message || 'Service worker error'));
});
self.addEventListener('unhandledrejection', event => {
  reportServiceWorkerFailure('service-worker.unhandledrejection', event.reason || new Error('Promise rejected without a reason'));
});

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(error => {
        reportServiceWorkerFailure('service-worker.install', error);
        throw error;
      })
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
      .catch(error => {
        reportServiceWorkerFailure('service-worker.activate', error);
        throw error;
      })
  );
});

self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.search) return; // never cache token-bearing/query URLs; external requests pass through
  event.respondWith(
    fetch(request).then(response => {
      const copy = response.clone();
      caches.open(CACHE)
        .then(cache => cache.put(request, copy))
        .catch(error => reportServiceWorkerFailure('service-worker.cacheResponse', error));
      return response;
    }).catch(async networkError => {
      try {
        const cached = await caches.match(request) || await caches.match('index.html');
        if (cached) return cached;
        reportServiceWorkerFailure('service-worker.offlineFallback', networkError);
        return new Response('Activity Tracker is offline and no cached app shell is available.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      } catch (cacheError) {
        reportServiceWorkerFailure('service-worker.offlineFallback', cacheError);
        return new Response('Activity Tracker could not load the cached app shell: ' + String(cacheError.message || cacheError), {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    })
  );
});
