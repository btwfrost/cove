// Repeat visits paint from the cache, then quietly check for a new build.
// Only the static shell and the hashed assets are stored; API answers are not.
// The build id comes from the file names at build time, so a new deploy is a
// new set of caches and the old shell can never be served for ever.
const BUILD = '__COVE_BUILD__';
const SHELL_CACHE = `cove-shell-${BUILD}`;
const ASSET_CACHE = `cove-assets-${BUILD}`;
const SHELL = '/';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name !== SHELL_CACHE && name !== ASSET_CACHE)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
      // Tell open tabs that a newer build took over, so they can refresh once.
      const windows = await self.clients.matchAll({ type: 'window' });
      for (const client of windows) client.postMessage({ type: 'cove:build', build: BUILD });
    })(),
  );
});

async function fromCacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) cache.put(request, response.clone());
  return response;
}

async function shellFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(SHELL);
  const refresh = fetch(request)
    .then((response) => {
      if (response.ok) cache.put(SHELL, response.clone());
      return response;
    })
    .catch(() => null);

  if (cached) {
    // The stored shell goes up at once; the network reply replaces it for the
    // next visit. A new build is one load behind, never blocking.
    void refresh;
    return cached;
  }
  return (await refresh) || Response.error();
}

// A notice that arrives while Cove is closed. The app subscribes through
// /api/push/subscribe and the server sends these.
self.addEventListener('push', (event) => {
  let payload = { title: 'Cove', body: 'You have a new message.', url: '/', tag: 'cove' };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {
    if (event.data) payload.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || 'Cove', {
      body: payload.body || '',
      tag: payload.tag || 'cove',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: payload.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        await client.focus();
        if ('navigate' in client) {
          try {
            await client.navigate(target);
          } catch {
            // Focus is enough when navigation is refused.
          }
        }
        return;
      }
      await self.clients.openWindow(target);
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(fromCacheFirst(request, ASSET_CACHE));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(shellFirst(request));
  }
});
