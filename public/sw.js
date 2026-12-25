const SHELL_CACHE = 'treefinder-shell-v3';
const SHELL_ASSETS = [
  '/',
  '/manifest.json?v=2',
  '/favicon.ico?v=2',
  '/favicon-32x32.png?v=2',
  '/apple-touch-icon.png?v=2',
  '/icon-192.png?v=2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== SHELL_CACHE).map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function decodePathname(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function isCacheableShellResponse(response) {
  if (!response.ok || response.type !== 'basic') return false;
  const cacheControl = response.headers.get('Cache-Control') || '';
  return !cacheControl.toLowerCase().includes('no-store');
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const pathname = decodePathname(url.pathname);

  // Never cache /api/* responses in the app-shell service worker;
  // SpatialTreeCache handles grid-quantized caching in IndexedDB.
  if (pathname.startsWith('/api/')) return;

  // Pass /assets/* straight through so missing chunks return honest 404s.
  if (pathname.startsWith('/assets/')) return;

  // Never intercept or cache the service worker script itself.
  if (pathname === '/sw.js') return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (isCacheableShellResponse(response)) {
            const copy = response.clone();
            event.waitUntil(
              caches.open(SHELL_CACHE).then((cache) => cache.put('/', copy)).catch(() => {})
            );
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match('/');
          return cached || new Response('Offline', { status: 503 });
        })
    );
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (isCacheableShellResponse(response)) {
          const copy = response.clone();
          event.waitUntil(
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy)).catch(() => {})
          );
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        return cached || new Response('Offline', { status: 503 });
      })
  );
});
