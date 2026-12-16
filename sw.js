// Bump this version string whenever you change any app file. The app's footer shows it too.
const CACHE = 'OXLSP - v317';
const ART_CACHE = 'oxlsp-art'; // playlist covers for the lock screen, written by the page and kept across versions
const ASSETS = ['./', './index.html', './manifest.webmanifest', './icon-180.png', './icon-512.png'];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the browser's HTTP cache so we never store stale copies
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      Promise.all(ASSETS.map((a) =>
        fetch(new Request(a, { cache: 'reload' })).then((r) => {
          if (!r.ok) throw new Error('Failed to fetch ' + a);
          return c.put(a, r);
        })
      ))
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== ART_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network-first (fresh files whenever online), falling back to the cache offline.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // lock-screen artwork: always answered from the art cache (never the network), with the app icon as a fallback so it is never blank
  if (new URL(req.url).pathname.includes('/__art/')) {
    e.respondWith(
      caches.open(ART_CACHE).then((c) => c.match(req.url)).then((hit) => hit || caches.match('./icon-512.png'))
    );
    return;
  }
  e.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html')))
  );
});
