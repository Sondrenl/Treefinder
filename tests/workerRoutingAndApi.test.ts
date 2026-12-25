import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { snapToPrivacyGrid } from '../src/geo/mercator.ts';
import worker from '../worker/index.ts';

function createMockAssets(handler: (req: Request) => Response) {
  const fetchMock = vi.fn(async (input: Request | string | URL) => {
    const req = input instanceof Request ? input : new Request(String(input));
    return handler(req);
  });
  return {
    env: { ASSETS: { fetch: fetchMock } },
    fetchMock,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Cloudflare Worker asset routing and security headers', () => {
  it('returns 404 no-store for missing /assets/* including percent-encoded paths and HEAD', async () => {
    const { env } = createMockAssets(
      () =>
        new Response('Not Found', {
          status: 404,
          headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
        })
    );

    const req = new Request('https://treefinder-dev.namlos.studio/assets/stale-chunk.js');
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const encodedHead = new Request('https://treefinder-dev.namlos.studio/%61ssets/missing.js', {
      method: 'HEAD',
    });
    const headRes = await worker.fetch(encodedHead, env);
    expect(headRes.status).toBe(404);
    expect(headRes.headers.get('Cache-Control')).toBe('no-store');
    expect(await headRes.text()).toBe('');
  });

  it('passes through existing /assets/* 200 responses with immutable caching intact', async () => {
    const { env } = createMockAssets(
      () =>
        new Response('export const ok = true;', {
          status: 200,
          headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
        })
    );

    const res = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/assets/app-abc123.js'),
      env
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  });

  it('serves index.html with strict CSP and geolocation=(self) Permissions-Policy on SPA routes', async () => {
    const { env } = createMockAssets((req) => {
      const path = new URL(req.url).pathname;
      if (path === '/') {
        return new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not Found', { status: 404 });
    });

    const res = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/unknown-spa-route'),
      env
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Permissions-Policy')).toContain('geolocation=(self)');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
  });

  it('returns 404 no-store for missing static files and serves versioned manifest when present', async () => {
    const { env } = createMockAssets((req) => {
      const url = new URL(req.url);
      if (url.pathname === '/manifest.json') {
        return new Response('{"name":"Treefinder"}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    });

    const missingSvg = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/favicon.svg'),
      env
    );
    expect(missingSvg.status).toBe(404);
    expect(missingSvg.headers.get('Cache-Control')).toBe('no-store');
    expect(missingSvg.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const encodedSvg = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/favicon.%73vg'),
      env
    );
    expect(encodedSvg.status).toBe(404);
    expect(encodedSvg.headers.get('Cache-Control')).toBe('no-store');
    expect(encodedSvg.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const headMissingIcon = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/apple-touch-icon-precomposed.png', {
        method: 'HEAD',
      }),
      env
    );
    expect(headMissingIcon.status).toBe(404);
    expect(headMissingIcon.headers.get('Cache-Control')).toBe('no-store');
    expect(headMissingIcon.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await headMissingIcon.text()).toBe('');

    const manifestRes = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/manifest.json?v=2'),
      env
    );
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('Content-Type')).toBe('application/json');
    expect(manifestRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const { env: swEnv } = createMockAssets(
      () =>
        new Response('// sw', {
          status: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
        })
    );
    for (const swPath of ['/sw.js', '/%73w.js']) {
      const swRes = await worker.fetch(
        new Request(`https://treefinder-dev.namlos.studio${swPath}`),
        swEnv
      );
      expect(swRes.status).toBe(200);
      expect(swRes.headers.get('Cache-Control')).toBe('no-cache, no-store, must-revalidate');
    }
  });

  it('matches public/_headers policy requirements', () => {
    const headersFile = readFileSync(resolve(process.cwd(), 'public/_headers'), 'utf-8');
    expect(headersFile).toContain('Content-Security-Policy:');
    expect(headersFile).toContain('X-Frame-Options: DENY');
    expect(headersFile).toContain('Strict-Transport-Security:');
    expect(headersFile).toContain('geolocation=(self)');
    expect(headersFile).toContain('immutable');
    expect(headersFile).toContain('no-cache, no-store, must-revalidate');
  });

  it('injects cookie-less Cloudflare Web Analytics beacon only on GET HTML with valid token', async () => {
    const token = '39384d68f08a40f49e423db764c88573';
    const baseHtml = '<!doctype html><html><body><div id="root"></div></body></html>';
    const { env } = createMockAssets(
      () =>
        new Response(baseHtml, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': String(baseHtml.length),
            ETag: '"abc"',
          },
        })
    );

    // Production with valid 32-hex token injects beacon once and strips stale length/ETag
    const prodRes = await worker.fetch(new Request('https://treefinder.namlos.studio/'), {
      ...env,
      CF_WEB_ANALYTICS_TOKEN: token,
    });
    const prodHtml = await prodRes.text();
    expect(prodRes.status).toBe(200);
    expect(prodRes.headers.get('Content-Length')).toBeNull();
    expect(prodRes.headers.get('ETag')).toBeNull();
    expect(prodHtml).toContain('https://static.cloudflareinsights.com/beacon.min.js');
    expect(prodHtml).toContain(`"token":"${token}"`);

    // Dev without token omits beacon
    const devRes = await worker.fetch(new Request('https://treefinder-dev.namlos.studio/'), env);
    expect(await devRes.text()).not.toContain('beacon.min.js');

    // Invalid token format is ignored
    const badTokenRes = await worker.fetch(new Request('https://treefinder.namlos.studio/'), {
      ...env,
      CF_WEB_ANALYTICS_TOKEN: 'not-a-valid-token" onclick="alert(1)',
    });
    expect(await badTokenRes.text()).not.toContain('beacon.min.js');

    // HEAD request skips injection
    const { env: headEnv } = createMockAssets((req) =>
      new Response(req.method === 'HEAD' ? null : baseHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
    );
    const headRes = await worker.fetch(
      new Request('https://treefinder.namlos.studio/', { method: 'HEAD' }),
      { ...headEnv, CF_WEB_ANALYTICS_TOKEN: token }
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');

    // Already-injected HTML is not double-injected
    const preInjected =
      '<!doctype html><html><body><script type="module" src="https://static.cloudflareinsights.com/beacon.min.js"></script></body></html>';
    const { env: preEnv } = createMockAssets(
      () =>
        new Response(preInjected, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
    );
    const idempRes = await worker.fetch(new Request('https://treefinder.namlos.studio/'), {
      ...preEnv,
      CF_WEB_ANALYTICS_TOKEN: token,
    });
    const idempHtml = await idempRes.text();
    expect(idempHtml.match(/beacon\.min\.js/g)).toHaveLength(1);

    // Non-HTML static GET with valid token skips beacon injection
    const { env: jsonEnv } = createMockAssets(
      () =>
        new Response('{"name":"Treefinder"}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const jsonRes = await worker.fetch(new Request('https://treefinder.namlos.studio/manifest.json'), {
      ...jsonEnv,
      CF_WEB_ANALYTICS_TOKEN: token,
    });
    expect(await jsonRes.text()).not.toContain('beacon.min.js');

    // HTML without </body> falls back to appending beacon cleanly
    const bareHtml = '<!doctype html><html><div id="root"></div></html>';
    const { env: bareEnv } = createMockAssets(
      () =>
        new Response(bareHtml, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
    );
    const bareRes = await worker.fetch(new Request('https://treefinder.namlos.studio/'), {
      ...bareEnv,
      CF_WEB_ANALYTICS_TOKEN: token,
    });
    const bareOut = await bareRes.text();
    expect(bareOut).toContain('https://static.cloudflareinsights.com/beacon.min.js');
    expect(bareOut.endsWith('</script>')).toBe(true);
  });
});

describe('Worker /api/trees validation, privacy quantization, and fallback', () => {
  it('rejects non-GET methods and invalid coordinates', async () => {
    const { env } = createMockAssets(() => new Response('nope', { status: 404 }));

    const postRes = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/api/trees?lat=59.9&lon=10.7', {
        method: 'POST',
      }),
      env
    );
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('Allow')).toBe('GET');

    const badLat = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/api/trees?lat=99&lon=10.7'),
      env
    );
    expect(badLat.status).toBe(400);

    const nanLon = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/api/trees?lat=59.9&lon=abc'),
      env
    );
    expect(nanLon.status).toBe(400);
  });

  it('snaps coordinates server-side and falls back to OSM Overpass when CHMv2 returns 404', async () => {
    const rawUser = { lat: 59.9139123, lon: 10.7522456 };
    const expectedCell = snapToPrivacyGrid(rawUser);

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('dataforgood-fb-data.s3.amazonaws.com')) {
        return new Response('Missing', { status: 404 });
      }
      if (url.includes('overpass-api.de')) {
        return new Response(
          JSON.stringify({
            elements: [
              {
                type: 'node',
                id: 101,
                lat: expectedCell.center.lat + 0.0005,
                lon: expectedCell.center.lon,
                tags: { natural: 'tree', height: '11 m' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Unexpected', { status: 500 });
    });

    vi.stubGlobal('fetch', mockFetch);
    const { env } = createMockAssets(() => new Response('nope', { status: 404 }));

    const res = await worker.fetch(
      new Request(
        `https://treefinder-dev.namlos.studio/api/trees?lat=${String(rawUser.lat)}&lon=${String(rawUser.lon)}&r=500`
      ),
      env
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      cellKey: string;
      center: { lat: number; lon: number };
      source: string;
      candidates: Array<{ id: string; heightMeters: number | null }>;
    };

    expect(body.status).toBe('ok');
    expect(body.cellKey).toBe(expectedCell.key);
    expect(body.center).toEqual(expectedCell.center);
    expect(body.source).toBe('osm');
    expect(body.candidates).toHaveLength(1);
    expect(body.candidates[0]?.heightMeters).toBe(11);
  });

  it('returns 504 on upstream timeout and 502 on upstream 429/500 failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const err = new Error('Timed out');
        err.name = 'TimeoutError';
        throw err;
      })
    );
    const { env } = createMockAssets(() => new Response('nope', { status: 404 }));

    const timeoutRes = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/api/trees?lat=59.91&lon=10.75'),
      env
    );
    expect(timeoutRes.status).toBe(504);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Too Many Requests', { status: 429 }))
    );
    const rateRes = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/api/trees?lat=59.91&lon=10.75'),
      env
    );
    expect(rateRes.status).toBe(502);
  });

  it('returns 200 no_trees when CHMv2 covers a cell with zero trees even if Overpass returns 429', async () => {
    const { deflateSync } = await import('node:zlib');
    const center = snapToPrivacyGrid({ lat: 59.91, lon: 10.75 }).center;
    const { wgs84ToMercator } = await import('../src/geo/mercator.ts');
    const centerMerc = wgs84ToMercator(center);
    const width = 32;
    const height = 32;
    const scale = 2.0;
    const compressed = deflateSync(Buffer.alloc(width * height, 0));

    const entryCount = 12;
    const ifdOffset = 8;
    const scaleOffset = ifdOffset + 2 + entryCount * 12 + 4;
    const tieOffset = scaleOffset + 24;
    const tileDataOffset = tieOffset + 48;
    const out = new ArrayBuffer(tileDataOffset + compressed.length);
    const view = new DataView(out);
    view.setUint8(0, 0x49);
    view.setUint8(1, 0x49);
    view.setUint16(2, 42, true);
    view.setUint32(4, ifdOffset, true);
    let pos = ifdOffset;
    view.setUint16(pos, entryCount, true);
    pos += 2;
    const write = (tag: number, type: number, count: number, value: number) => {
      view.setUint16(pos, tag, true);
      view.setUint16(pos + 2, type, true);
      view.setUint32(pos + 4, count, true);
      view.setUint32(pos + 8, value, true);
      pos += 12;
    };
    write(256, 3, 1, width);
    write(257, 3, 1, height);
    write(258, 3, 1, 8);
    write(259, 3, 1, 8);
    write(277, 3, 1, 1);
    write(317, 3, 1, 1);
    write(322, 3, 1, width);
    write(323, 3, 1, height);
    write(324, 4, 1, tileDataOffset);
    write(325, 4, 1, compressed.length);
    write(33550, 12, 3, scaleOffset);
    write(33922, 12, 6, tieOffset);
    view.setUint32(pos, 0, true);
    view.setFloat64(scaleOffset, scale, true);
    view.setFloat64(scaleOffset + 8, scale, true);
    view.setFloat64(tieOffset + 24, centerMerc.x - (width / 2) * scale, true);
    view.setFloat64(tieOffset + 32, centerMerc.y + (height / 2) * scale, true);
    new Uint8Array(out).set(compressed, tileDataOffset);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('dataforgood-fb-data.s3.amazonaws.com')) {
          const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
          const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
          const start = match ? Number(match[1]) : 0;
          const end = match ? Math.min(out.byteLength - 1, Number(match[2])) : out.byteLength - 1;
          return new Response(out.slice(start, end + 1), { status: 206 });
        }
        return new Response('Rate limited', { status: 429 });
      })
    );

    const { env } = createMockAssets(() => new Response('nope', { status: 404 }));
    const res = await worker.fetch(
      new Request('https://treefinder-dev.namlos.studio/api/trees?lat=59.91&lon=10.75'),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; candidates: unknown[] };
    expect(body.status).toBe('no_trees');
    expect(body.candidates).toEqual([]);
  });
});
