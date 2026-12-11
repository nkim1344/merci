const SHELL_CACHE = 'merci-shell-v2';
const DATA_CACHE = 'merci-data-v2';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(['/']).catch(() => {})),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== SHELL_CACHE && key !== DATA_CACHE)
          .map((key) => caches.delete(key)),
      ),
    ),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache admin auth/status endpoints
  if (url.pathname.startsWith('/api/admin')) return;

  // Immutable hashed build assets (/assets/*) -> Cache-First
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const fresh = await fetch(req);
        if (fresh.ok) {
          cache.put(req, fresh.clone()).catch(() => {});
        }
        return fresh;
      }),
    );
    return;
  }

  // Versioned PDF chunks & immutable PDFs -> Cache-First
  if (
    (url.pathname.endsWith('/pdf-chunk') || url.pathname.endsWith('/pdf')) &&
    url.searchParams.has('v')
  ) {
    event.respondWith(
      caches.open(DATA_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const fresh = await fetch(req);
        if (fresh.ok) {
          cache.put(req, fresh.clone()).catch(() => {});
        }
        return fresh;
      }),
    );
    return;
  }

  // /api/catalogs & HTML document navigations -> Stale-While-Revalidate (instant open even while Render wakes)
  if (req.mode === 'navigate' || url.pathname === '/api/catalogs') {
    const targetCacheName = url.pathname === '/api/catalogs' ? DATA_CACHE : SHELL_CACHE;
    const cacheKey = req.mode === 'navigate' ? '/' : req;
    event.respondWith(
      caches.open(targetCacheName).then(async (cache) => {
        const cached = await cache.match(cacheKey);
        const networkPromise = fetch(req)
          .then((res) => {
            if (res.ok) {
              cache.put(cacheKey, res.clone()).catch(() => {});
            }
            return res;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkPromise);
          return cached;
        }
        const net = await networkPromise;
        return net || new Response('Offline', {status: 503});
      }),
    );
  }
});
