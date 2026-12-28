// Repeat visits paint from the cache, then quietly check for a new build.
// Only the static shell and the hashed assets are stored; API answers are not.
// The build id comes from the file names at build time, so a new deploy is a
// new set of caches and the old shell can never be served for ever.
const BUILD = '__COVE_BUILD__';
const SHELL_CACHE = `cove-shell-${BUILD}`;
const ASSET_CACHE = `cove-assets-${BUILD}`;
const SHELL = '/';
// Only app addresses may replace the offline shell. Public pages, downloads
// and server pages must never be stored as the app or cached as a 122 MB file.
const APP_SHELL_PATH =
  /^\/(?:app|reset|friends|dms|bots|admin|settings(?:\/.*)?|g\/[0-9a-fA-F-]{36}\/[0-9a-fA-F-]{36}|dm\/[0-9a-fA-F-]{36})?\/?$/;

function isAppShellPath(pathname) {
  return pathname === '/' || APP_SHELL_PATH.test(pathname);
}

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
      // Open tabs are not reloaded on purpose: a deploy must not interrupt a
      // message or a call. The next visit loads the new shell.
      await self.clients.claim();
    })(),
  );
});

// Hashed Vite assets under /assets/ never change their contents, so a cached
// copy is served at once on a repeat visit. The network branch fills the cache
// on the first load and keeps it ready for offline use.
async function assetFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  try {
    const response = await fetch(request);
    if (response.ok) void cache.put(request, response.clone()).catch(() => undefined);
    return response;
  } catch {
    return Response.error();
  }
}

// The Rust client serves unhashed app.js and app.css. Use the network first so
// a deploy reaches open tabs on the next load, and keep the cache for offline.
async function assetFromNetwork(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response.ok) void cache.put(request, response.clone()).catch(() => undefined);
    return response;
  } catch {
    const fallback = await cache.match(request);
    return fallback || Response.error();
  }
}

// Pages come from the network first. A cached page can point at a script that
// a later deploy removed, which looked like a button that needed a refresh.
// The cache is only a fallback for when the network is gone, and only an app
// page may fill the offline shell.
async function pageFromNetwork(request) {
  const url = new URL(request.url);
  const cacheable = isAppShellPath(url.pathname);
  let response;
  try {
    response = await fetch(request);
  } catch {
    if (!cacheable) return Response.error();
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(SHELL);
    return cached || Response.error();
  }
  if (
    response.ok &&
    cacheable &&
    String(response.headers.get('content-type') || '')
      .toLowerCase()
      .includes('text/html')
  ) {
    const cache = await caches.open(SHELL_CACHE);
    void cache.put(SHELL, response.clone()).catch(() => undefined);
  }
  return response;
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

function sameOriginTarget(raw) {
  try {
    const url = new URL(String(raw || '/'), self.location.origin);
    if (url.origin !== self.location.origin) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = sameOriginTarget(event.notification.data && event.notification.data.url) || '/';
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
    // Every Vite asset name has a content hash, so cache first is safe. The
    // shell is still fetched from the network; a new deploy gets new hashes.
    event.respondWith(assetFirst(request, ASSET_CACHE));
    return;
  }

  if (/\.(?:js|css|png|webp|svg|ico)$/.test(url.pathname)) {
    event.respondWith(assetFromNetwork(request, ASSET_CACHE));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(pageFromNetwork(request));
  }
});
