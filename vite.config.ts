import { createHash } from 'node:crypto';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const SW_SHELL_ASSETS = [
  '/',
  '/manifest.json?v=2',
  '/favicon.ico?v=2',
  '/favicon-16x16.png?v=2',
  '/favicon-32x32.png?v=2',
  '/apple-touch-icon.png?v=2',
  '/icon-192.png?v=2',
];

export function buildServiceWorkerSource(assetUrls: string[]): string {
  const sortedAssets = Array.from(new Set(assetUrls)).sort((a, b) => a.localeCompare(b));
  const precacheAssets = [...SW_SHELL_ASSETS, ...sortedAssets];
  const hash = createHash('sha256')
    .update(`treefinder-sw-v4:${JSON.stringify(precacheAssets)}`)
    .digest('hex')
    .slice(0, 12);
  const cacheName = `treefinder-shell-${hash}`;

  return `const SHELL_CACHE = ${JSON.stringify(cacheName)};
const PRECACHE_ASSETS = ${JSON.stringify(precacheAssets, null, 2)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        cache.addAll(
          PRECACHE_ASSETS.map((url) =>
            url.startsWith('/assets/')
              ? url
              : new Request(new URL(url, self.location.origin).href, { cache: 'no-cache' })
          )
        )
      )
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
  if (response.status !== 200 || response.type !== 'basic') return false;
  const cacheControl = response.headers.get('Cache-Control') || '';
  return !cacheControl.toLowerCase().includes('no-store');
}

function isCacheableAssetResponse(response) {
  if (!isCacheableShellResponse(response)) return false;
  const contentType = response.headers.get('Content-Type') || '';
  return !contentType.toLowerCase().includes('text/html');
}

function offlineResponse() {
  return new Response('Offline', {
    status: 503,
    headers: { 'Cache-Control': 'no-store' },
  });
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

  // Never intercept or cache the service worker script itself.
  if (pathname === '/sw.js') return;

  if (pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request)
          .then((response) => {
            if (isCacheableAssetResponse(response)) {
              const copy = response.clone();
              event.waitUntil(
                caches
                  .open(SHELL_CACHE)
                  .then((cache) => cache.put(request, copy))
                  .catch(() => {})
              );
            }
            return response;
          })
          .catch(() => offlineResponse());
      })
    );
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const contentType = response.headers.get('Content-Type') || '';
          if (isCacheableShellResponse(response) && contentType.toLowerCase().includes('text/html')) {
            const copy = response.clone();
            event.waitUntil(
              caches
                .open(SHELL_CACHE)
                .then((cache) => cache.put('/', copy))
                .catch(() => {})
            );
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match('/');
          return cached || offlineResponse();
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
            caches
              .open(SHELL_CACHE)
              .then((cache) => cache.put(request, copy))
              .catch(() => {})
          );
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        return cached || offlineResponse();
      })
  );
});
`;
}

function serviceWorkerManifestPlugin(): Plugin {
  let base = '/';

  return {
    name: 'service-worker-manifest',
    configResolved(config) {
      base = config.base.endsWith('/') ? config.base : `${config.base}/`;
    },
    generateBundle(_options, bundle) {
      const assetUrls = Object.values(bundle)
        .filter((item) => item.fileName.startsWith('assets/') && !item.fileName.endsWith('.map'))
        .map((item) => `${base}${item.fileName.replace(/^\/+/, '')}`);

      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: buildServiceWorkerSource(assetUrls),
      });
    },
  };
}

function fontPreloadPlugin(): Plugin {
  let base = '/';

  return {
    name: 'font-preload',
    configResolved(config) {
      base = config.base.endsWith('/') ? config.base : `${config.base}/`;
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, ctx) {
        if (!ctx.bundle) return [];
        return Object.values(ctx.bundle)
          .filter((item) => item.type === 'asset' && item.fileName.endsWith('.woff2'))
          .sort((a, b) => a.fileName.localeCompare(b.fileName))
          .map((asset) => {
            const normalizedFileName = asset.fileName.replace(/^\/+/, '');
            return {
              tag: 'link',
              attrs: {
                rel: 'preload',
                href: `${base}${normalizedFileName}`,
                as: 'font',
                type: 'font/woff2',
                crossorigin: '',
              },
              injectTo: 'head' as const,
            };
          });
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), fontPreloadPlugin(), serviceWorkerManifestPlugin()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-icons',
              test: /node_modules[\\/]lucide-react[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
});
