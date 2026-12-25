import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  makeCacheEntryKey,
  shouldRefetchForPosition,
  SpatialTreeCache,
} from '../src/data/spatialCache.ts';
import { TreeDataClient } from '../src/data/treeClient.ts';
import { snapToPrivacyGrid } from '../src/geo/mercator.ts';
import { createFakeIndexedDb } from './helpers/fakeIndexedDb.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

describe('SpatialTreeCache IndexedDB hardening', () => {
  const sampleCoords = { lat: 59.9139, lon: 10.7522 };
  const sampleCandidate = {
    id: 'tree-1',
    coords: { lat: 59.9141, lon: 10.7523 },
    heightMeters: 14,
    source: 'chmv2' as const,
  };

  it('persists entries across separate SpatialTreeCache instances', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);

    const writer = new SpatialTreeCache();
    const cell = snapToPrivacyGrid(sampleCoords);
    await writer.set(cell.key, cell.center, 600, [sampleCandidate], 'chmv2', 1_000);

    const reader = new SpatialTreeCache();
    const loaded = await reader.get(makeCacheEntryKey(cell.key, 600));
    expect(loaded).not.toBeNull();
    expect(loaded?.cellKey).toBe(cell.key);
    expect(loaded?.candidates).toEqual([sampleCandidate]);
  });

  it('recovers after db.onclose, db.onversionchange, and synchronous InvalidStateError', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);

    const cache = new SpatialTreeCache();
    const cell = snapToPrivacyGrid(sampleCoords);
    await cache.set(cell.key, cell.center, 600, [sampleCandidate], 'chmv2', 1_000);
    expect(fakeIdb.openCount).toBe(1);

    // Simulate iOS closing idle connection
    fakeIdb.triggerClose();
    const readerKey = makeCacheEntryKey('other', 600);
    await cache.get(readerKey);
    expect(fakeIdb.openCount).toBe(2);

    // Simulate versionchange invalidating and closing the handle
    fakeIdb.triggerVersionChange();
    expect(fakeIdb.closedCount).toBe(1);
    await cache.get(readerKey);
    expect(fakeIdb.openCount).toBe(3);

    // Simulate synchronous InvalidStateError before onclose fires
    fakeIdb.throwOnNextTransaction = true;
    expect(await cache.get(readerKey)).toBeNull();
    await cache.get(readerKey);
    expect(fakeIdb.openCount).toBe(4);
  });

  it('closes orphaned handle if onsuccess arrives after onblocked and reopens later', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);

    fakeIdb.blockNextOpen = true;
    const cache = new SpatialTreeCache();
    expect(await cache.get('g450:1:1@600')).toBeNull();
    expect(fakeIdb.openCount).toBe(1);

    // Late open success must be closed immediately
    fakeIdb.fireLateBlockedSuccess?.();
    expect(fakeIdb.closedCount).toBe(1);

    // Subsequent operation must retry open instead of memoizing null forever
    const cell = snapToPrivacyGrid(sampleCoords);
    await cache.set(cell.key, cell.center, 600, [sampleCandidate], 'chmv2', 1_000);
    expect(fakeIdb.openCount).toBe(2);
  });

  it('resolves to null when a read transaction aborts so TreeDataClient can proceed to fetch', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);

    const cache = new SpatialTreeCache();
    const cell = snapToPrivacyGrid(sampleCoords);
    fakeIdb.abortNextRead = true;

    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            status: 'ok',
            cellKey: cell.key,
            center: cell.center,
            searchRadiusMeters: 600,
            effectiveRadiusMeters: 600,
            source: 'chmv2',
            candidates: [sampleCandidate],
          }),
          { status: 200 }
        )
    );

    const client = new TreeDataClient({ cache, fetchImpl: fetchMock, nowFn: () => 2_000 });
    const res = await client.lookup(sampleCoords, { radiusMeters: 600 });
    expect(res?.fromCache).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps entry in memory when IndexedDB throws QuotaExceededError', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);

    const cache = new SpatialTreeCache();
    const cell = snapToPrivacyGrid(sampleCoords);
    fakeIdb.quotaErrorOnNextWrite = true;

    await cache.set(cell.key, cell.center, 600, [sampleCandidate], 'chmv2', 1_000);
    const inMemory = await cache.get(makeCacheEntryKey(cell.key, 600));
    expect(inMemory?.candidates).toEqual([sampleCandidate]);
    expect(fakeIdb.stores.get('cells')?.size ?? 0).toBe(0);
  });

  it('rejects corrupt IndexedDB records instead of returning invalid coordinates', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);

    const baseStore = new Map<string, unknown>();
    fakeIdb.stores.set('cells', baseStore);
    const cell = snapToPrivacyGrid(sampleCoords);
    const validBase = {
      cellKey: cell.key,
      center: cell.center,
      searchRadiusMeters: 600,
      effectiveRadiusMeters: 600,
      candidates: [sampleCandidate],
      source: 'chmv2',
      fetchedAt: 1_000,
      expiresAt: 100_000,
    };

    const corruptEntries: Record<string, unknown> = {
      badCenter: { ...validBase, center: { lat: 999, lon: 10 } },
      badRadius: { ...validBase, searchRadiusMeters: Number.NaN },
      badExpires: { ...validBase, expiresAt: Number.POSITIVE_INFINITY },
      badCandidate: {
        ...validBase,
        candidates: [{ ...sampleCandidate, coords: { lat: Number.NaN, lon: 10 } }],
      },
      badSource: { ...validBase, source: 'unknown' },
    };

    for (const [key, val] of Object.entries(corruptEntries)) {
      baseStore.set(key, val);
    }

    const cache = new SpatialTreeCache();
    for (const key of Object.keys(corruptEntries)) {
      expect(await cache.get(key)).toBeNull();
    }
  });

  it('skips cursor scan while count <= maxCells and prunes expired then oldest entries when overflowing', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);

    const cache = new SpatialTreeCache(2);
    const cell = snapToPrivacyGrid(sampleCoords);

    await cache.set('c1', cell.center, 600, [sampleCandidate], 'chmv2', 1_000);
    await cache.set('c2', cell.center, 600, [], 'chmv2', 2_000); // expires at 2_000 + 15m
    expect(fakeIdb.openCursorCalls).toBe(0);

    // At now = 1_000_000 (past 15m empty TTL for c2, before 24h TTL for c1),
    // adding c3 triggers prune: expired c2 is deleted, c1 and c3 remain.
    await cache.set('c3', cell.center, 600, [sampleCandidate], 'chmv2', 1_000_000);
    expect(fakeIdb.openCursorCalls).toBe(1);
    const store = fakeIdb.stores.get('cells');
    expect(store?.has('c1@600')).toBe(true);
    expect(store?.has('c2@600')).toBe(false);
    expect(store?.has('c3@600')).toBe(true);

    // Adding c4 while c1 and c3 are still unexpired evicts oldest fetchedAt (c1).
    await cache.set('c4', cell.center, 600, [sampleCandidate], 'chmv2', 1_005_000);
    expect(fakeIdb.openCursorCalls).toBe(2);
    expect(store?.has('c1@600')).toBe(false);
    expect(store?.has('c3@600')).toBe(true);
    expect(store?.has('c4@600')).toBe(true);
  });

  it('does not let a slow concurrent get() overwrite a newer in-memory set()', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);

    const cell = snapToPrivacyGrid(sampleCoords);
    const entryKey = makeCacheEntryKey(cell.key, 600);
    const olderCandidate = { ...sampleCandidate, id: 'older' };
    const newerCandidate = { ...sampleCandidate, id: 'newer' };

    // Seed IndexedDB with V1 (fetchedAt: 1_000) via a separate writer
    const writer = new SpatialTreeCache();
    await writer.set(cell.key, cell.center, 600, [olderCandidate], 'chmv2', 1_000);

    // Cold reader starts get() reading V1, deferred before req.onsuccess
    const reader = new SpatialTreeCache();
    fakeIdb.deferNextRead = true;
    const pendingGet = reader.get(entryKey);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Newer write V2 (fetchedAt: 5_000) updates memory before V1 read completes
    await reader.set(cell.key, cell.center, 600, [newerCandidate], 'chmv2', 5_000);
    fakeIdb.flushDeferredRead?.();

    const readResult = await pendingGet;
    expect(readResult?.candidates[0]?.id).toBe('newer');
    const afterResult = await reader.get(entryKey);
    expect(afterResult?.candidates[0]?.id).toBe('newer');
  });

  it('handles open throw/error, write abort/InvalidStateError, bad heightMeters, and effectiveRadius fallback', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);

    const cell = snapToPrivacyGrid(sampleCoords);
    const cache = new SpatialTreeCache();

    // open() throwing synchronously does not reject or permanently memoize null
    fakeIdb.failNextOpen = 'throw';
    expect(await cache.get('missing@600')).toBeNull();
    // open() firing onerror recovers cleanly on next call
    fakeIdb.failNextOpen = 'error';
    expect(await cache.get('missing@600')).toBeNull();
    await cache.set(cell.key, cell.center, 600, [sampleCandidate], 'chmv2', 1_000);
    expect(fakeIdb.openCount).toBe(3);

    // Write tx.onabort resolves cleanly while keeping entry in memory
    fakeIdb.abortNextWrite = true;
    await cache.set('aborted', cell.center, 600, [sampleCandidate], 'chmv2', 2_000);
    expect((await cache.get('aborted@600'))?.candidates[0]?.id).toBe('tree-1');

    // Write InvalidStateError invalidates handle and recovers
    fakeIdb.throwOnNextTransaction = true;
    await cache.set('invalid-state', cell.center, 600, [sampleCandidate], 'chmv2', 3_000);
    expect((await cache.get('invalid-state@600'))?.candidates[0]?.id).toBe('tree-1');

    // Validate candidate heightMeters rejection and effectiveRadiusMeters <= 0 fallback
    const baseStore = fakeIdb.stores.get('cells');
    const validBase = {
      cellKey: cell.key,
      center: cell.center,
      searchRadiusMeters: 600,
      source: 'chmv2',
      fetchedAt: 1_000,
      expiresAt: 100_000,
    };
    baseStore?.set('badHeightNan', {
      ...validBase,
      effectiveRadiusMeters: 600,
      candidates: [{ ...sampleCandidate, heightMeters: Number.NaN }],
    });
    baseStore?.set('badHeightUndef', {
      ...validBase,
      effectiveRadiusMeters: 600,
      candidates: [{ ...sampleCandidate, heightMeters: undefined }],
    });
    baseStore?.set('zeroEffectiveRadius', {
      ...validBase,
      effectiveRadiusMeters: 0,
      candidates: [sampleCandidate],
    });

    expect(await cache.get('badHeightNan')).toBeNull();
    expect(await cache.get('badHeightUndef')).toBeNull();
    expect((await cache.get('zeroEffectiveRadius'))?.effectiveRadiusMeters).toBe(600);
  });
});
