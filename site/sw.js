/* Kartik Maas service worker: NexOS-style instant cached app-shell startup, static asset cache, and Web Push reminders. */
const CACHE = 'kartik-shell-v121';
const FONT_CACHE = 'kartik-fonts-v1';
const PRECACHE_URLS = [
  '/kartik',
  '/kartik.css?v=20261025-tabs',
  '/kartik.js?v=20261025-tabs',
  '/kartik-manifest.json',
  '/kartik-icon-192.png',
  '/kartik-icon-512.png',
  '/kartik-share-26-oct-2026.png',
  '/kartik-assets/darshan-banner.webp',
  '/kartik-assets/darshan-side.webp',
];
const APP_SHELL_ROUTES = new Set(['/', '/kartik', '/kartik/']);
const CACHE_FIRST_ASSETS = new Set(PRECACHE_URLS.filter((url) => url !== '/kartik'));
const FONT_ORIGINS = new Set(['https://fonts.googleapis.com', 'https://fonts.gstatic.com']);

async function cacheSuccessfulResponse(cacheName, request, response) {
  if (!response) return response;
  if (response.type === 'basic' && response.ok) {
    const cache = await caches.open(cacheName);
    await cache.put(request, response.clone());
  } else if (response.type === 'opaque' || (FONT_ORIGINS.has(new URL(request.url).origin) && response.ok)) {
    const cache = await caches.open(cacheName);
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Bypass stale HTTP disk cache during SW install so updated shell bytes install cleanly.
    await Promise.all(PRECACHE_URLS.map(async (url) => {
      try {
        const response = await fetch(new Request(url, { cache: 'reload' }));
        if (response && response.ok && response.type === 'basic') await cache.put(url, response);
      } catch (_) {}
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => (key.startsWith('kartik-shell-') && key !== CACHE) || (key.startsWith('kartik-fonts-') && key !== FONT_CACHE))
        .map((key) => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Cache Google Fonts stylesheets and font binaries across reloads/offline launches.
  if (FONT_ORIGINS.has(url.origin)) {
    event.respondWith((async () => {
      const cached = await caches.match(req);
      const refresh = fetch(req).then((res) => cacheSuccessfulResponse(FONT_CACHE, req, res)).catch(() => null);
      if (cached) {
        event.waitUntil(refresh);
        return cached;
      }
      const net = await refresh;
      if (net) return net;
      throw new Error('Font network unavailable');
    })());
    return;
  }

  // Never cache authentication, sync, tracker APIs, or the service worker script itself.
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return;

  if (req.mode === 'navigate' && APP_SHELL_ROUTES.has(url.pathname)) {
    const refresh = fetch('/kartik', { cache: 'no-cache' }).then((res) => cacheSuccessfulResponse(CACHE, '/kartik', res));
    event.waitUntil(refresh.then(() => undefined).catch(() => undefined));
    event.respondWith((async () => {
      const cached = await caches.match('/kartik') || await caches.match(req);
      if (cached) return cached;
      try {
        return await refresh;
      } catch (err) {
        const fallback = await caches.match('/kartik');
        if (fallback) return fallback;
        throw err;
      }
    })());
    return;
  }

  // Versioned JS/CSS and bundled artwork/icons: Cache-First in 0 ms.
  if (CACHE_FIRST_ASSETS.has(url.pathname + url.search)) {
    event.respondWith((async () => {
      const cached = await caches.match(req);
      if (cached) return cached;
      const response = await fetch(req);
      return cacheSuccessfulResponse(CACHE, req, response);
    })());
    return;
  }

  // Other same-origin static requests: Network-first with cached offline fallback.
  event.respondWith((async () => {
    try {
      const response = await fetch(req);
      return await cacheSuccessfulResponse(CACHE, req, response);
    } catch (error) {
      const fallback = await caches.match(req) || (req.mode === 'navigate' ? await caches.match('/kartik') : null);
      if (fallback) return fallback;
      throw error;
    }
  })());
});

function pickIcon(data) { return '/kartik-icon-192.png'; }

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {}
  const title = typeof data.title === 'string' ? data.title : 'Damodar Vows';
  const body = typeof data.body === 'string' ? data.body : 'You have vows to complete today.';
  const target = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/';
  event.waitUntil(self.registration.showNotification(title, {
    body,
    icon: pickIcon(data),
    badge: '/kartik-icon-192.png',
    tag: typeof data.tag === 'string' ? data.tag : 'kartik-notification',
    data: { url: target, taskId: data.taskId || null },
    renotify: false,
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const relativeUrl = event.notification.data && event.notification.data.url;
  const target = new URL(typeof relativeUrl === 'string' && relativeUrl.startsWith('/') ? relativeUrl : '/', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin && 'focus' in client) {
        if ('navigate' in client && client.url !== target) await client.navigate(target);
        await client.focus();
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
