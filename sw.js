// Nearu's service worker. It must sit next to index.html, named sw.js. It does two things:
// 1. Keeps a copy of the app (page, icons) so Nearu opens without internet. When online, the newest
//    version is always loaded first; the copy is only used when the network can't be reached.
// 2. Shows notifications sent by the Nearu server, even when the app is closed, and opens the app when one is tapped.

const CACHE = 'nearu-app-v2';
const APP_FILES = ['./', 'index.html', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(APP_FILES)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

// Only the app's own files. Requests to the Nearu server and news sites go straight to the network.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  // Only the page itself and the files listed above; anything else (like a server on the same address) is left alone.
  const file = new URL(req.url).pathname.split('/').pop() || './';
  if (req.mode !== 'navigate' && !APP_FILES.includes(file)) return;
  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    } catch (e) {
      const cache = await caches.open(CACHE);
      return (await cache.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' && (await cache.match('index.html'))) || Response.error();
    }
  })());
});

self.addEventListener('push', (event) => {
  let msg = { title: 'Nearu', body: 'Something new near your people.' };
  try { if (event.data) msg = { ...msg, ...event.data.json() }; } catch (e) {}
  event.waitUntil(self.registration.showNotification(msg.title, {
    body: msg.body,
    tag: msg.tag || 'nearu',
    renotify: true,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    data: { url: self.registration.scope },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || self.registration.scope;
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of open) if (c.url.startsWith(url)) return c.focus();
    return self.clients.openWindow(url);
  })());
});
