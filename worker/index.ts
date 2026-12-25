import { snapToPrivacyGrid } from '../src/geo/mercator.ts';
import type { TreeLookupResponse, TreeSource } from '../src/geo/types.ts';
import { fetchChmTrees } from './cogReader.ts';
import { fetchOsmFallbackTrees, OverpassCooldownError } from './osmFallback.ts';

export interface AssetsBinding {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}

interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface WorkerEnv {
  ASSETS: AssetsBinding;
  CF_WEB_ANALYTICS_TOKEN?: string;
  TREES_RATE_LIMITER?: RateLimitBinding;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

const DEFAULT_RADIUS_METERS = 600;
const EXPANDED_RADIUS_METERS = 1200;
const MAX_CACHE_SECONDS_FOUND = 86400;
const MAX_CACHE_SECONDS_EMPTY = 300;
const CF_ANALYTICS_TOKEN_RE = /^[a-f0-9]{32}$/i;
const CF_BEACON_URL = 'https://static.cloudflareinsights.com/beacon.min.js';

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self' https://cloudflareinsights.com; img-src 'self' data: blob:; media-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests;",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy':
    'camera=(), microphone=(), payment=(), usb=(), geolocation=(self), gyroscope=(self), magnetometer=(self), accelerometer=(self)',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
};

const API_SECURITY_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

const NOT_FOUND_HEADERS: Record<string, string> = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function decodePathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function isAssetPath(pathname: string): boolean {
  const decoded = decodePathname(pathname);
  return decoded === '/assets' || decoded.startsWith('/assets/');
}

function isApiPath(pathname: string): boolean {
  const decoded = decodePathname(pathname);
  return decoded === '/api' || decoded.startsWith('/api/');
}

const STATIC_FILE_EXTENSION_RE =
  /\.(?:ico|png|svg|webp|jpg|jpeg|gif|json|webmanifest|js|mjs|css|map|woff2?|txt|xml)$/i;

function hasStaticFileExtension(pathname: string): boolean {
  return STATIC_FILE_EXTENSION_RE.test(decodePathname(pathname));
}

function createNotFoundResponse(method: string): Response {
  return new Response(method === 'HEAD' ? null : 'Not Found', {
    status: 404,
    headers: NOT_FOUND_HEADERS,
  });
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
  method = 'GET'
): Response {
  return new Response(method === 'HEAD' ? null : JSON.stringify(body), {
    status,
    headers: {
      ...API_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function withSecurityHeaders(response: Response, pathname: string): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }
  if (decodePathname(pathname) === '/sw.js') {
    headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function injectWebAnalytics(
  response: Response,
  token: string | undefined,
  method: string
): Promise<Response> {
  if (method !== 'GET' || response.status !== 200 || !token) {
    return response;
  }
  const trimmedToken = token.trim();
  if (!CF_ANALYTICS_TOKEN_RE.test(trimmedToken)) {
    return response;
  }
  const contentType = response.headers.get('Content-Type') ?? '';
  if (!contentType.toLowerCase().includes('text/html')) {
    return response;
  }

  const html = await response.text();
  if (html.includes(CF_BEACON_URL)) {
    const headers = new Headers(response.headers);
    headers.delete('Content-Length');
    return new Response(html, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const snippet = `<script type="module" src="${CF_BEACON_URL}" data-cf-beacon='{"token":"${trimmedToken}"}'></script>`;
  const injected = /<\/body>/i.test(html)
    ? html.replace(/<\/body>/i, `${snippet}</body>`)
    : `${html}${snippet}`;

  const headers = new Headers(response.headers);
  headers.delete('Content-Length');
  headers.delete('ETag');
  return new Response(injected, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function withAssetCacheHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function parseFiniteParam(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function getEdgeCache(): Cache | null {
  if (typeof caches === 'undefined' || !('default' in caches)) {
    return null;
  }
  return (caches as CacheStorage & { default: Cache }).default;
}

function snapRadiusTier(rawRadius: number): number {
  return rawRadius <= DEFAULT_RADIUS_METERS ? DEFAULT_RADIUS_METERS : EXPANDED_RADIUS_METERS;
}

async function handleTreesApi(
  request: Request,
  url: URL,
  env: WorkerEnv,
  ctx?: WorkerExecutionContext
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET' }, request.method);
  }

  const fetchSite = request.headers.get('Sec-Fetch-Site')?.trim().toLowerCase();
  if (fetchSite === 'cross-site') {
    return jsonResponse({ error: 'Cross-site requests are not allowed.' }, 403);
  }

  const lat = parseFiniteParam(url.searchParams.get('lat'));
  const lon = parseFiniteParam(url.searchParams.get('lon'));
  if (lat === null || lon === null || lat < -85 || lat > 85 || lon < -180 || lon > 180) {
    return jsonResponse(
      { error: 'Invalid query parameters. Provide finite lat (-85..85) and lon (-180..180).' },
      400
    );
  }

  const rawRadius = url.searchParams.get('r');
  let searchRadiusMeters = DEFAULT_RADIUS_METERS;
  if (rawRadius !== null && rawRadius.trim() !== '') {
    const parsedRadius = parseFiniteParam(rawRadius);
    if (parsedRadius === null || parsedRadius <= 0) {
      return jsonResponse({ error: 'Invalid search radius parameter.' }, 400);
    }
    searchRadiusMeters = snapRadiusTier(parsedRadius);
  }

  // Immediately quantize coordinates on the edge so raw user GPS never reaches
  // upstream hosts, cache keys, or logs.
  const cell = snapToPrivacyGrid({ lat, lon });
  const cacheUrl = new URL('/api/trees', url.origin);
  cacheUrl.searchParams.set('cell', cell.key);
  cacheUrl.searchParams.set('r', String(searchRadiusMeters));
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

  const edgeCache = getEdgeCache();
  if (edgeCache) {
    const cached = await edgeCache.match(cacheKey);
    if (cached) {
      return cached;
    }
  }

  // Apply per-IP rate limiting strictly on Edge Cache misses so legitimate
  // users behind shared NAT hitting cached cells are never blocked.
  if (env.TREES_RATE_LIMITER) {
    const clientIp = request.headers.get('CF-Connecting-IP')?.trim() || 'unknown';
    let allowed = true;
    try {
      const limitResult = await env.TREES_RATE_LIMITER.limit({ key: clientIp });
      allowed = limitResult.success;
    } catch {
      // Fail open if rate-limit infrastructure throws unexpectedly
      allowed = true;
    }
    if (!allowed) {
      return jsonResponse(
        { error: 'Too many requests. Please try again shortly.' },
        429,
        { 'Retry-After': '60' }
      );
    }
  }

  const lookupStartMs = Date.now();
  let chmFailed = false;
  let chmTimedOut = false;
  let chmTileFound = false;
  let chmEffectiveRadius = 0;
  let chmMs = 0;
  let chmQuadkeys = 0;
  let chmQuadkeysFound = 0;
  let chmHeaderHits = 0;
  let chmHeaderMisses = 0;
  let chmUsedOverview = false;
  let osmFailed = false;
  let osmTimedOut = false;
  let osmMs = 0;
  let osmCoolingDown = false;

  let candidates: TreeLookupResponse['candidates'] = [];
  let source: TreeSource | null = null;
  let effectiveRadiusMeters = searchRadiusMeters;

  const chmStartMs = Date.now();
  try {
    const chmResult = await fetchChmTrees(cell.center, searchRadiusMeters, fetch, {
      edgeCache,
      ctx,
    });
    chmTileFound = chmResult.tileFound;
    chmEffectiveRadius = chmResult.effectiveRadiusMeters;
    chmQuadkeys = chmResult.stats.quadkeysQueried;
    chmQuadkeysFound = chmResult.stats.quadkeysFound;
    chmHeaderHits = chmResult.stats.headerCacheHits;
    chmHeaderMisses = chmResult.stats.headerCacheMisses;
    chmUsedOverview = chmResult.stats.usedOverview;
    if (chmResult.candidates.length > 0) {
      candidates = chmResult.candidates;
      source = 'chmv2';
      effectiveRadiusMeters = chmResult.effectiveRadiusMeters;
    }
  } catch (error) {
    chmFailed = true;
    chmTimedOut = error instanceof Error && error.name === 'TimeoutError';
    console.warn(
      JSON.stringify({
        event: 'chm_lookup_failed',
        cellKey: cell.key,
        radiusMeters: searchRadiusMeters,
        timeout: chmTimedOut,
        reason: error instanceof Error ? error.message : 'unknown',
      })
    );
  } finally {
    chmMs = Math.max(0, Date.now() - chmStartMs);
  }

  if (candidates.length === 0) {
    const osmStartMs = Date.now();
    try {
      const osmCandidates = await fetchOsmFallbackTrees(cell.center, searchRadiusMeters);
      if (osmCandidates.length > 0) {
        candidates = osmCandidates;
        source = 'osm';
        effectiveRadiusMeters = searchRadiusMeters;
      } else if (chmTileFound && chmEffectiveRadius > 0) {
        effectiveRadiusMeters = searchRadiusMeters;
      }
    } catch (error) {
      osmFailed = true;
      osmTimedOut = error instanceof Error && error.name === 'TimeoutError';
      osmCoolingDown = error instanceof OverpassCooldownError;
      console.warn(
        JSON.stringify({
          event: 'osm_fallback_failed',
          cellKey: cell.key,
          radiusMeters: searchRadiusMeters,
          timeout: osmTimedOut,
          coolingDown: osmCoolingDown,
          reason: error instanceof Error ? error.message : 'unknown',
        })
      );
    } finally {
      osmMs = Math.max(0, Date.now() - osmStartMs);
    }
  }

  // Only report upstream error when we have no valid CHMv2 coverage result AND upstream failed.
  // If CHMv2 covered the cell cleanly and found zero trees, return an honest no_trees response.
  if (candidates.length === 0 && !chmTileFound && (chmFailed || osmFailed)) {
    const timedOut = (chmFailed && chmTimedOut) || (osmFailed && osmTimedOut);
    const httpStatus = timedOut ? 504 : 502;
    console.log(
      JSON.stringify({
        event: 'trees_lookup',
        cellKey: cell.key,
        httpStatus,
        status: 'error',
        source: null,
        r: searchRadiusMeters,
        effR: 0,
        clipped: false,
        count: 0,
        chmMs,
        osmMs,
        totalMs: Math.max(0, Date.now() - lookupStartMs),
        chmQuadkeys,
        chmQuadkeysFound,
        chmTileFound,
        chmHeaderHits,
        chmHeaderMisses,
        chmUsedOverview,
        osmCoolingDown,
      })
    );
    return jsonResponse(
      { error: timedOut ? 'Upstream tree data timed out.' : 'Tree data is temporarily unavailable.' },
      httpStatus
    );
  }

  if (candidates.length === 0 && chmTileFound && osmFailed && chmEffectiveRadius > 0) {
    effectiveRadiusMeters = chmEffectiveRadius;
  }

  const status = candidates.length > 0 ? 'ok' : 'no_trees';
  const payload: TreeLookupResponse = {
    status,
    cellKey: cell.key,
    center: cell.center,
    searchRadiusMeters,
    effectiveRadiusMeters,
    source,
    candidates,
  };

  console.log(
    JSON.stringify({
      event: 'trees_lookup',
      cellKey: cell.key,
      httpStatus: 200,
      status,
      source,
      r: searchRadiusMeters,
      effR: effectiveRadiusMeters,
      clipped: effectiveRadiusMeters < searchRadiusMeters,
      count: candidates.length,
      chmMs,
      osmMs,
      totalMs: Math.max(0, Date.now() - lookupStartMs),
      chmQuadkeys,
      chmQuadkeysFound,
      chmTileFound,
      chmHeaderHits,
      chmHeaderMisses,
      chmUsedOverview,
      osmCoolingDown,
    })
  );

  const maxAge = candidates.length > 0 ? MAX_CACHE_SECONDS_FOUND : MAX_CACHE_SECONDS_EMPTY;
  const response = jsonResponse(payload, 200, {
    'Cache-Control': `public, max-age=${String(maxAge)}, stale-while-revalidate=86400`,
  });

  if (edgeCache && ctx) {
    ctx.waitUntil(
      edgeCache.put(cacheKey, response.clone()).catch(() => {
        // Non-fatal edge cache write failure
      })
    );
  }

  return response;
}

async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  ctx?: WorkerExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  const decodedPath = decodePathname(url.pathname);

  if (decodedPath === '/api/trees') {
    return handleTreesApi(request, url, env, ctx);
  }

  if (isApiPath(url.pathname)) {
    return jsonResponse({ error: 'Not found' }, 404, undefined, request.method);
  }

  if (isAssetPath(url.pathname)) {
    const assetResponse = await env.ASSETS.fetch(request);
    if (assetResponse.status === 404) {
      return createNotFoundResponse(request.method);
    }
    return withAssetCacheHeaders(assetResponse);
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return createNotFoundResponse(request.method);
  }

  // Serve root static files directly when present (manifest, icons, sw.js, favicon)
  if (url.pathname !== '/' && url.pathname !== '/index.html') {
    const staticAttempt = await env.ASSETS.fetch(request);
    if (staticAttempt.status !== 404) {
      const withAnalytics = await injectWebAnalytics(
        staticAttempt,
        env.CF_WEB_ANALYTICS_TOKEN,
        request.method
      );
      return withSecurityHeaders(withAnalytics, url.pathname);
    }
    if (hasStaticFileExtension(url.pathname)) {
      return createNotFoundResponse(request.method);
    }
  }

  const indexRequest = new Request(new URL('/', request.url), {
    method: request.method,
    headers: request.headers,
  });
  const indexResponse = await env.ASSETS.fetch(indexRequest);
  const indexWithAnalytics = await injectWebAnalytics(
    indexResponse,
    env.CF_WEB_ANALYTICS_TOKEN,
    request.method
  );
  return withSecurityHeaders(indexWithAnalytics, '/');
}

export default {
  fetch(request: Request, env: WorkerEnv, ctx?: WorkerExecutionContext): Promise<Response> {
    return handleWorkerRequest(request, env, ctx);
  },
};
