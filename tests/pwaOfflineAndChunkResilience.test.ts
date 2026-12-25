import { afterEach, describe, expect, it, vi } from 'vitest';
import { initChunkResilience } from '../src/utils/chunkResilience.ts';
import { buildServiceWorkerSource } from '../vite.config.ts';

interface SwCacheHarness {
  store: Map<string, Map<string, Response>>;
  listeners: Map<string, (event: unknown) => void>;
  runInstall: () => Promise<void>;
  runActivate: () => Promise<void>;
  dispatchFetch: (request: Request, mode?: RequestMode) => Promise<{
    handled: boolean;
    response: Response | null;
  }>;
  fetchMock: ReturnType<typeof vi.fn>;
  skipWaiting: ReturnType<typeof vi.fn>;
  clientsClaim: ReturnType<typeof vi.fn>;
}

function createSwHarness(source: string, origin = 'https://treefinder.namlos.studio'): SwCacheHarness {
  const store = new Map<string, Map<string, Response>>();
  const listeners = new Map<string, (event: unknown) => void>();
  const skipWaiting = vi.fn(async () => {});
  const clientsClaim = vi.fn(async () => {});
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const req = input instanceof Request ? input : new Request(String(input), { method: 'GET' });
    const url = new URL(req.url, origin);
    const body = url.pathname.endsWith('.js') ? 'export const ok = true;' : '<!doctype html>';
    const contentType = url.pathname.endsWith('.js')
      ? 'application/javascript'
      : 'text/html; charset=utf-8';
    const res = new Response(body, {
      status: 200,
      headers: { 'Content-Type': contentType },
    });
    Object.defineProperty(res, 'type', { value: 'basic' });
    return res;
  });

  const normalizeKey = (input: RequestInfo | URL) => {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw, origin);
    return `${url.pathname}${url.search}`;
  };

  const cachesMock = {
    open: async (name: string) => {
      let bucket = store.get(name);
      if (!bucket) {
        bucket = new Map<string, Response>();
        store.set(name, bucket);
      }
      return {
        addAll: async (urls: string[]) => {
          for (const entry of urls) {
            const res = await fetchMock(new Request(new URL(entry, origin).toString()));
            bucket.set(normalizeKey(entry), res.clone());
          }
        },
        put: async (req: RequestInfo | URL, res: Response) => {
          bucket.set(normalizeKey(req), res.clone());
        },
      };
    },
    match: async (req: RequestInfo | URL) => {
      const key = normalizeKey(req);
      for (const bucket of store.values()) {
        const hit = bucket.get(key);
        if (hit) return hit.clone();
      }
      return undefined;
    },
    keys: async () => Array.from(store.keys()),
    delete: async (name: string) => store.delete(name),
  };

  const selfMock = {
    location: { origin },
    skipWaiting,
    clients: { claim: clientsClaim },
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      listeners.set(type, handler);
    },
  };

  const exec = new Function('self', 'caches', 'fetch', 'URL', 'Response', 'Request', source);
  exec(selfMock, cachesMock, fetchMock, URL, Response, Request);

  const runInstall = async () => {
    const pending: Promise<unknown>[] = [];
    listeners.get('install')?.({
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    await Promise.all(pending);
  };

  const runActivate = async () => {
    const pending: Promise<unknown>[] = [];
    listeners.get('activate')?.({
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    await Promise.all(pending);
  };

  const dispatchFetch = async (request: Request, mode?: RequestMode) => {
    const pending: Promise<unknown>[] = [];
    let responsePromise: Promise<Response> | null = null;
    const reqProxy =
      mode === undefined
        ? request
        : ({
            url: request.url,
            method: request.method,
            mode,
            headers: request.headers,
          } as unknown as Request);

    listeners.get('fetch')?.({
      request: reqProxy,
      respondWith: (p: Promise<Response>) => {
        responsePromise = p;
      },
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
    });

    if (!responsePromise) {
      return { handled: false, response: null };
    }
    const response = await responsePromise;
    await Promise.all(pending);
    return { handled: true, response };
  };

  return {
    store,
    listeners,
    runInstall,
    runActivate,
    dispatchFetch,
    fetchMock,
    skipWaiting,
    clientsClaim,
  };
}

function makeBasicResponse(
  body: string,
  init: { status?: number; contentType?: string; cacheControl?: string; type?: ResponseType } = {}
): Response {
  const headers: Record<string, string> = {};
  if (init.contentType) headers['Content-Type'] = init.contentType;
  if (init.cacheControl) headers['Cache-Control'] = init.cacheControl;
  const res = new Response(body, { status: init.status ?? 200, headers });
  Object.defineProperty(res, 'type', { value: init.type ?? 'basic' });
  return res;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('buildServiceWorkerSource', () => {
  it('emits deterministic content-hashed cache names that change when assets change', () => {
    const swA = buildServiceWorkerSource(['/assets/index-aaa.js', '/assets/index-aaa.css']);
    const swASame = buildServiceWorkerSource(['/assets/index-aaa.css', '/assets/index-aaa.js']);
    const swB = buildServiceWorkerSource(['/assets/index-bbb.js', '/assets/index-aaa.css']);

    const extractName = (src: string) => /const SHELL_CACHE = "([^"]+)";/.exec(src)?.[1];
    expect(extractName(swA)).toMatch(/^treefinder-shell-[a-f0-9]{12}$/);
    expect(extractName(swA)).toBe(extractName(swASame));
    expect(extractName(swA)).not.toBe(extractName(swB));
    expect(swA).toContain('/assets/index-aaa.js');
    expect(swA).toContain('/assets/index-aaa.css');
    expect(swA).toContain('/manifest.json?v=2');
    expect(swA).toContain('/icon-192.png?v=2');
  });

  it('precaches assets on install, prunes old caches on activate, and serves /assets/* cache-first', async () => {
    const source = buildServiceWorkerSource(['/assets/app-123.js', '/assets/app-123.css']);
    const harness = createSwHarness(source);
    harness.store.set('treefinder-shell-old', new Map());

    await harness.runInstall();
    expect(harness.skipWaiting).toHaveBeenCalledTimes(1);

    await harness.runActivate();
    expect(harness.clientsClaim).toHaveBeenCalledTimes(1);
    expect(harness.store.has('treefinder-shell-old')).toBe(false);
    expect(harness.store.size).toBe(1);

    // Cache-first hit on precached asset must not touch the network
    harness.fetchMock.mockClear();
    const hit = await harness.dispatchFetch(
      new Request('https://treefinder.namlos.studio/assets/app-123.js')
    );
    expect(hit.handled).toBe(true);
    expect(hit.response?.status).toBe(200);
    expect(harness.fetchMock).not.toHaveBeenCalled();

    // Missing /assets/* 404 passes straight through without being cached
    harness.fetchMock.mockResolvedValueOnce(
      makeBasicResponse('Not Found', { status: 404, cacheControl: 'no-store' })
    );
    const missing = await harness.dispatchFetch(
      new Request('https://treefinder.namlos.studio/assets/missing.js')
    );
    expect(missing.response?.status).toBe(404);
    const activeBucket = Array.from(harness.store.values())[0];
    expect(activeBucket?.has('/assets/missing.js')).toBe(false);

    // text/html or no-store 200 responses for /assets/* must never be cached
    harness.fetchMock.mockResolvedValueOnce(
      makeBasicResponse('<!doctype html>', { status: 200, contentType: 'text/html' })
    );
    await harness.dispatchFetch(
      new Request('https://treefinder.namlos.studio/assets/bad-html.js')
    );
    expect(activeBucket?.has('/assets/bad-html.js')).toBe(false);

    harness.fetchMock.mockResolvedValueOnce(
      makeBasicResponse('no-store', {
        status: 200,
        contentType: 'application/javascript',
        cacheControl: 'no-store',
      })
    );
    await harness.dispatchFetch(
      new Request('https://treefinder.namlos.studio/assets/no-store.js')
    );
    expect(activeBucket?.has('/assets/no-store.js')).toBe(false);

    // Valid uncached 200 asset response is cached for future offline reads
    harness.fetchMock.mockResolvedValueOnce(
      makeBasicResponse('export const lazy = 1;', {
        status: 200,
        contentType: 'application/javascript',
      })
    );
    const fetched = await harness.dispatchFetch(
      new Request('https://treefinder.namlos.studio/assets/lazy.js')
    );
    expect(fetched.response?.status).toBe(200);
    expect(activeBucket?.has('/assets/lazy.js')).toBe(true);

    // Uncached /assets/* while offline returns 503 no-store
    harness.fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const offlineAsset = await harness.dispatchFetch(
      new Request('https://treefinder.namlos.studio/assets/never-seen.js')
    );
    expect(offlineAsset.response?.status).toBe(503);
    expect(offlineAsset.response?.headers.get('Cache-Control')).toBe('no-store');

    // /api/* and /sw.js bypass the service worker completely
    const api = await harness.dispatchFetch(
      new Request('https://treefinder.namlos.studio/api/trees?lat=59.9&lon=10.7')
    );
    expect(api.handled).toBe(false);
    const sw = await harness.dispatchFetch(new Request('https://treefinder.namlos.studio/sw.js'));
    expect(sw.handled).toBe(false);

    // Offline navigation falls back to precached '/'
    harness.fetchMock.mockRejectedValueOnce(new TypeError('Network error'));
    const nav = await harness.dispatchFetch(
      new Request('https://treefinder.namlos.studio/any-route'),
      'navigate'
    );
    expect(nav.response?.status).toBe(200);
  });
});

describe('initChunkResilience', () => {
  function setupWindow(onLine: boolean) {
    const listeners = new Map<string, (event: unknown) => void>();
    const storage = new Map<string, string>();
    const reload = vi.fn();

    const win = {
      location: { reload },
      sessionStorage: {
        getItem: vi.fn((k: string) => storage.get(k) ?? null),
        setItem: vi.fn((k: string, v: string) => {
          storage.set(k, v);
        }),
        removeItem: vi.fn((k: string) => {
          storage.delete(k);
        }),
      },
      addEventListener: (type: string, handler: (event: unknown) => void) => {
        listeners.set(type, handler);
      },
      removeEventListener: (type: string) => {
        listeners.delete(type);
      },
    };

    vi.stubGlobal('window', win);
    vi.stubGlobal('navigator', { onLine });
    return { listeners, storage, reload, win };
  }

  it('skips reload and preserves cooldown when offline', () => {
    const { listeners, storage, reload, win } = setupWindow(false);
    const cleanup = initChunkResilience();

    listeners.get('vite:preloadError')?.({ preventDefault: vi.fn() });
    expect(reload).not.toHaveBeenCalled();
    expect(win.sessionStorage.setItem).not.toHaveBeenCalled();
    expect(storage.size).toBe(0);

    cleanup();
  });

  it('reloads once and enforces cooldown when online', () => {
    const { listeners, storage, reload } = setupWindow(true);
    const cleanup = initChunkResilience();

    listeners.get('vite:preloadError')?.({ preventDefault: vi.fn() });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.has('treefinder_last_chunk_reload')).toBe(true);

    // Second failure inside cooldown does not reload again
    listeners.get('vite:preloadError')?.({ preventDefault: vi.fn() });
    expect(reload).toHaveBeenCalledTimes(1);

    cleanup();
  });
});
