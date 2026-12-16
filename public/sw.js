// Waymark Run Club service worker
// - The page itself: network first, so new versions show straight away; saved copy if offline.
// - Fonts: saved after first use, so the app opens fast.
// - Routing, search, Claude (/api/...) and map tiles: always live, never stored.
const VERSION = 'waymark-v37';
const SHELL = ['/', '/index.html', '/app.js', '/planner.js', '/plan.html', '/plan.js', '/plan-core.js', '/fitness.js', '/account.js', '/privacy.html', '/terms.html', '/data/green.json', '/data/green-manchester.json', '/data/winter.json', '/data/winter-manchester.json', '/cities.js', '/routes.js', '/track.js', '/winter.js', '/races.js', '/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png'];
const STATIC_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin && url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate' || (url.origin === location.origin && SHELL.includes(url.pathname))) {
    e.respondWith(
      fetch(req).then(res => { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); return res; })
        .catch(() => caches.match(req).then(r => r || caches.match('/index.html')))
    );
    return;
  }

  if (STATIC_HOSTS.includes(url.hostname)) {
    e.respondWith(
      caches.match(req).then(hit => hit || fetch(req).then(res => {
        if (res.ok || res.type === 'opaque') { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
        return res;
      }))
    );
  }
  // everything else (routing, search, Claude, map tiles) goes straight to the network
});
