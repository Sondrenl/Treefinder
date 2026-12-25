import { describe, expect, it, vi } from 'vitest';
import { shouldRefetchForPosition, SpatialTreeCache } from '../src/data/spatialCache.ts';
import { TreeDataClient } from '../src/data/treeClient.ts';
import { snapToPrivacyGrid } from '../src/geo/mercator.ts';

describe('SpatialTreeCache and TreeDataClient', () => {
  it('reuses cached cell locally while walking inside 70% radius and refetches near boundary', async () => {
    const cache = new SpatialTreeCache();
    const start = { lat: 59.9139, lon: 10.7522 };
    const cell = snapToPrivacyGrid(start);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://treefinder-dev.namlos.studio');
      expect(url.searchParams.get('lat')).toBe(String(cell.center.lat));
      expect(url.searchParams.get('lon')).toBe(String(cell.center.lon));
      return new Response(
        JSON.stringify({
          status: 'ok',
          cellKey: cell.key,
          center: cell.center,
          searchRadiusMeters: 600,
          source: 'chmv2',
          candidates: [
            {
              id: 't1',
              coords: { lat: cell.center.lat + 0.0002, lon: cell.center.lon },
              heightMeters: 12,
              source: 'chmv2',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const client = new TreeDataClient({ cache, fetchImpl: fetchMock, nowFn: () => 1_000 });
    const first = await client.lookup(start, { radiusMeters: 600 });
    expect(first?.fromCache).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Small walk inside same cell should hit local cache with zero network requests
    const walked = { lat: cell.center.lat + 0.0005, lon: cell.center.lon };
    const second = await client.lookup(walked, { radiusMeters: 600 });
    expect(second?.fromCache).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Farther than 70% of 600m (420m) triggers refetch check
    expect(
      shouldRefetchForPosition(
        { lat: cell.center.lat + 0.005, lon: cell.center.lon },
        {
          cellKey: cell.key,
          center: cell.center,
          searchRadiusMeters: 600,
          effectiveRadiusMeters: 600,
          candidates: [],
          source: null,
          fetchedAt: 1_000,
          expiresAt: 1_000_000,
        },
        2_000
      )
    ).toBe(true);
  });

  it('serves stale cached trees gracefully when upstream returns 503', async () => {
    const cache = new SpatialTreeCache();
    const start = { lat: 59.9139, lon: 10.7522 };
    const cell = snapToPrivacyGrid(start);

    await cache.set(
      cell.key,
      cell.center,
      600,
      [{ id: 'stale-tree', coords: cell.center, heightMeters: 15, source: 'chmv2' }],
      'chmv2',
      1_000
    );

    const failingFetch = vi.fn(async () => new Response('Unavailable', { status: 503 }));
    const client = new TreeDataClient({
      cache,
      fetchImpl: failingFetch,
      nowFn: () => 1_000 + 25 * 60 * 60 * 1000, // expired
    });

    const result = await client.lookup(start, { radiusMeters: 600 });
    expect(result?.fromCache).toBe(true);
    expect(result?.isStale).toBe(true);
    expect(result?.candidates[0]?.id).toBe('stale-tree');
  });

  it('drops out-of-order stale response when a newer request supersedes it', async () => {
    const cache = new SpatialTreeCache();
    const resolvers: Array<(value: Response) => void> = [];

    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        })
    );

    const client = new TreeDataClient({ cache, fetchImpl: fetchMock });
    // Calling back-to-back before cache.get resolves prevents req1 from even starting fetch
    const req1 = client.lookup({ lat: 59.91, lon: 10.75 }, { forceRefresh: true });
    const req2 = client.lookup({ lat: 59.91, lon: 10.75 }, { forceRefresh: true });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resolvers).toHaveLength(1);

    resolvers[0]?.(
      new Response(
        JSON.stringify({
          status: 'ok',
          cellKey: 'new',
          center: { lat: 59.91, lon: 10.75 },
          searchRadiusMeters: 600,
          effectiveRadiusMeters: 600,
          source: 'chmv2',
          candidates: [
            { id: 'fresh', coords: { lat: 59.91, lon: 10.75 }, heightMeters: 10, source: 'chmv2' },
          ],
        }),
        { status: 200 }
      )
    );

    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1).toBeNull();
    expect(res2?.candidates[0]?.id).toBe('fresh');

    // Now start req3, wait until it is in-flight, then supersede with req4
    const req3 = client.lookup({ lat: 59.91, lon: 10.75 }, { forceRefresh: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const req4 = client.lookup({ lat: 59.91, lon: 10.75 }, { forceRefresh: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resolvers).toHaveLength(3);

    resolvers[2]?.(
      new Response(
        JSON.stringify({
          status: 'ok',
          cellKey: 'newest',
          center: { lat: 59.91, lon: 10.75 },
          searchRadiusMeters: 600,
          effectiveRadiusMeters: 600,
          source: 'chmv2',
          candidates: [
            { id: 'newest', coords: { lat: 59.91, lon: 10.75 }, heightMeters: 11, source: 'chmv2' },
          ],
        }),
        { status: 200 }
      )
    );
    resolvers[1]?.(
      new Response(
        JSON.stringify({
          status: 'ok',
          cellKey: 'stale',
          center: { lat: 59.91, lon: 10.75 },
          searchRadiusMeters: 600,
          effectiveRadiusMeters: 600,
          source: 'chmv2',
          candidates: [
            { id: 'stale', coords: { lat: 59.91, lon: 10.75 }, heightMeters: 9, source: 'chmv2' },
          ],
        }),
        { status: 200 }
      )
    );

    const [res3, res4] = await Promise.all([req3, req4]);
    expect(res3).toBeNull();
    expect(res4?.candidates[0]?.id).toBe('newest');
  });

  it('rejects malformed response payloads with out-of-range coordinates', async () => {
    const cache = new SpatialTreeCache();
    const badFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            status: 'ok',
            cellKey: 'bad',
            center: { lat: 999, lon: 10 },
            searchRadiusMeters: 600,
            effectiveRadiusMeters: 600,
            source: 'chmv2',
            candidates: [],
          }),
          { status: 200 }
        )
    );
    const client = new TreeDataClient({ cache, fetchImpl: badFetch });
    await expect(client.lookup({ lat: 59.91, lon: 10.75 })).rejects.toThrow(/Malformed/i);
  });

  it('bypasses SpatialTreeCache and browser HTTP cache when forceRefresh is true', async () => {
    const cache = new SpatialTreeCache();
    const start = { lat: 59.9139, lon: 10.7522 };
    const cell = snapToPrivacyGrid(start);

    await cache.set(
      cell.key,
      cell.center,
      600,
      [{ id: 'cached-tree', coords: cell.center, heightMeters: 10, source: 'chmv2' }],
      'chmv2',
      1_000
    );

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.cache).toBe('no-store');
      return new Response(
        JSON.stringify({
          status: 'ok',
          cellKey: cell.key,
          center: cell.center,
          searchRadiusMeters: 600,
          effectiveRadiusMeters: 600,
          source: 'chmv2',
          candidates: [
            { id: 'fresh-tree', coords: cell.center, heightMeters: 14, source: 'chmv2' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const client = new TreeDataClient({ cache, fetchImpl: fetchMock, nowFn: () => 2_000 });
    const result = await client.lookup(start, { radiusMeters: 600, forceRefresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result?.fromCache).toBe(false);
    expect(result?.candidates[0]?.id).toBe('fresh-tree');

    // Default lookup on uncached radius should omit cache override
    const defaultFetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.cache).toBeUndefined();
      return new Response('Unavailable', { status: 503 });
    });
    const fallbackClient = new TreeDataClient({
      cache,
      fetchImpl: defaultFetchMock,
      nowFn: () => 3_000,
    });
    await expect(
      fallbackClient.lookup(start, { radiusMeters: 1200 })
    ).rejects.toThrow(/HTTP 503/);
    expect(defaultFetchMock).toHaveBeenCalledTimes(1);

    // forceRefresh still falls back to stale SpatialTreeCache on upstream 503
    const staleResult = await fallbackClient.lookup(start, {
      radiusMeters: 600,
      forceRefresh: true,
    });
    expect(staleResult?.fromCache).toBe(true);
    expect(staleResult?.isStale).toBe(true);
    expect(staleResult?.candidates[0]?.id).toBe('fresh-tree');
  });
});
