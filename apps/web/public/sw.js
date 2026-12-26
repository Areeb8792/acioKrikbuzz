/* global self, caches, fetch, Response, URL */
const CACHE_NAME = 'krikbuzz-shell-v3';
const SHELL_ASSETS = ['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png'];

async function cacheShellAndAssets(cache) {
  await cache.addAll(SHELL_ASSETS);
  try {
    const res = await fetch('/');
    if (res.ok) {
      const html = await res.clone().text();
      await cache.put('/', res);
      const assetUrls = new Set();
      const matches = html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g);
      for (const m of matches) {
        if (m[1]) assetUrls.add(m[1]);
      }
      if (assetUrls.size > 0) {
        await Promise.all(
          Array.from(assetUrls).map((u) => cache.add(u).catch(() => {})),
        );
      }
    }
  } catch {
    // Ignore transient shell discovery failure; runtime fetch caches assets opportunistically
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cacheShellAndAssets(cache))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache API, auth, or WebSocket endpoints
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) {
    return;
  }

  // Navigation requests: network-first, fallback to cached shell '/'
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put('/', clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('/').then((r) => r || Response.error())),
    );
    return;
  }

  // Static assets (/assets/*, fonts, css, svg, png): cache-first with background capture
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => {});
        }
        return res;
      });
    }),
  );
});

self.addEventListener('push', (event) => {
  if (!event.data) return;
  let payload = {};
  try {
    payload = event.data.json();
  } catch {
    payload = { title: 'Krikbuzz Live', body: event.data.text() };
  }
  const title = typeof payload.title === 'string' ? payload.title : 'Krikbuzz Match Alert';
  const options = {
    body: typeof payload.body === 'string' ? payload.body : 'Live match update available.',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: typeof payload.tag === 'string' ? payload.tag : 'krikbuzz-match',
    renotify: false,
    data: { url: typeof payload.url === 'string' ? payload.url : '/#top' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
