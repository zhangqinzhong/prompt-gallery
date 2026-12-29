const CACHE_NAME = 'pg-static-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin) return;
  if (!/\/works\.js$/.test(u.pathname) || !u.searchParams.get('v')) return;
  e.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(req).then((hit) => {
        if (hit) return hit;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            cache.keys().then((keys) => keys.forEach((k) => {
              if (/\/works\.js/.test(new URL(k.url).pathname) && k.url !== req.url) cache.delete(k);
            }));
            cache.put(req, res.clone()).catch(() => {});
          }
          return res;
        });
      })
    )
  );
});
