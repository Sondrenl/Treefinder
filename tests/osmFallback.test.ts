import { afterEach, describe, expect, it, vi } from 'vitest';
import { haversineDistanceMeters } from '../src/geo/geodesic.ts';
import { fetchOsmFallbackTrees, OverpassCooldownError } from '../worker/osmFallback.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('OSM Overpass fallback query, remark errors, cooldown, and uniform thinning', () => {
  it('builds an antimeridian-safe around: query extracting tree nodes, wood/forest/tree_row vertices, and fallback centers', async () => {
    let capturedQuery = '';
    const stubFetch: typeof fetch = async (_input, init) => {
      const body = String(init?.body ?? '');
      const params = new URLSearchParams(body);
      capturedQuery = params.get('data') ?? '';
      return new Response(
        JSON.stringify({
          elements: [
            {
              type: 'node',
              id: 1,
              lat: 0.001,
              lon: 179.999,
              tags: { natural: 'tree', height: '14 m' },
            },
            // Duplicate untagged skeleton vertex from node(w.woods) — tagged entry must win
            {
              type: 'node',
              id: 1,
              lat: 0.001,
              lon: 179.999,
            },
            // Forest boundary vertex near the edge of the search circle
            {
              type: 'node',
              id: 2,
              lat: 0.0015,
              lon: -179.999,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const result = await fetchOsmFallbackTrees({ lat: 0.001, lon: 179.9995 }, 600, stubFetch);

    expect(capturedQuery).toContain('node["natural"="tree"](around:600,0.00100,179.99950);');
    expect(capturedQuery).toContain('out body qt 400;');
    expect(capturedQuery).toContain('way["natural"="wood"](around:600,0.00100,179.99950);');
    expect(capturedQuery).toContain('way["landuse"="forest"](around:600,0.00100,179.99950);');
    expect(capturedQuery).toContain('way["natural"="tree_row"](around:600,0.00100,179.99950);');
    expect(capturedQuery).toContain('node(w.woods)(around:600,0.00100,179.99950);');
    expect(capturedQuery).toContain('out skel qt 250;');
    expect(capturedQuery).toContain('.woods out center qt 40;');

    expect(result).toHaveLength(2);
    const tagged = result.find((c) => c.id === 'osm:node:1');
    expect(tagged?.heightMeters).toBe(14);
    expect(result.some((c) => c.id === 'osm:node:2')).toBe(true);
  });

  it('throws TimeoutError on HTTP 200 remark timeout, triggers cooldown, and throws Error on runtime/OOM remarks', async () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-25T13:30:00Z');
    vi.setSystemTime(baseTime);

    let timeoutCalls = 0;
    const timeoutFetch: typeof fetch = async () => {
      timeoutCalls += 1;
      return new Response(
        JSON.stringify({
          elements: [],
          remark: 'runtime error: Query timed out in "query" at line 1 after 6 seconds.',
        }),
        { status: 200 }
      );
    };

    await expect(
      fetchOsmFallbackTrees({ lat: 59.91, lon: 10.75 }, 600, timeoutFetch)
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(timeoutCalls).toBe(1);

    // Immediate retry hits isolate cooldown without issuing another Overpass request
    vi.setSystemTime(new Date(baseTime.getTime() + 10_000));
    await expect(
      fetchOsmFallbackTrees({ lat: 59.91, lon: 10.75 }, 600, timeoutFetch)
    ).rejects.toBeInstanceOf(OverpassCooldownError);
    expect(timeoutCalls).toBe(1);

    // Advance past 30s cooldown before verifying non-timeout OOM remark
    vi.setSystemTime(new Date(baseTime.getTime() + 31_000));
    const oomFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          elements: [],
          remark: 'runtime error: Query ran out of memory in "around".',
        }),
        { status: 200 }
      );

    await expect(fetchOsmFallbackTrees({ lat: 59.91, lon: 10.75 }, 600, oomFetch)).rejects.toThrow(
      /out of memory/i
    );
  });

  it('enforces Overpass cooldown on 429 honoring Retry-After and recovers after expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T14:00:00Z'));

    let calls = 0;
    const stubFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '15' },
        });
      }
      return new Response(JSON.stringify({ elements: [] }), { status: 200 });
    };

    await expect(fetchOsmFallbackTrees({ lat: 59.91, lon: 10.75 }, 600, stubFetch)).rejects.toThrow(
      /HTTP 429/
    );
    expect(calls).toBe(1);

    // Within 15s cooldown window: throws OverpassCooldownError with zero upstream fetch
    vi.setSystemTime(new Date('2026-12-25T14:00:10Z'));
    await expect(
      fetchOsmFallbackTrees({ lat: 59.91, lon: 10.75 }, 600, stubFetch)
    ).rejects.toBeInstanceOf(OverpassCooldownError);
    expect(calls).toBe(1);

    // After cooldown expires: resumes normally
    vi.setSystemTime(new Date('2026-12-25T14:00:16Z'));
    const recovered = await fetchOsmFallbackTrees({ lat: 59.91, lon: 10.75 }, 600, stubFetch);
    expect(recovered).toEqual([]);
    expect(calls).toBe(2);
  });

  it('uniformly thins dense urban tree responses to <= 250 without starving cell edges', async () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const elements: Array<{
      type: string;
      id: number;
      lat: number;
      lon: number;
      tags: { natural: string; height: string };
    }> = [];
    // 25x25 grid (~625 trees) spanning ~500m in both directions
    for (let dy = -12; dy <= 12; dy += 1) {
      for (let dx = -12; dx <= 12; dx += 1) {
        elements.push({
          type: 'node',
          id: (dy + 12) * 25 + (dx + 12) + 1,
          lat: center.lat + dy * 0.00035,
          lon: center.lon + dx * 0.0007,
          tags: { natural: 'tree', height: '10' },
        });
      }
    }

    const stubFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ elements }), { status: 200 });

    const candidates = await fetchOsmFallbackTrees(center, 600, stubFetch);
    expect(candidates.length).toBeGreaterThan(80);
    expect(candidates.length).toBeLessThanOrEqual(250);
    const maxDistance = Math.max(...candidates.map((c) => haversineDistanceMeters(center, c.coords)));
    expect(maxDistance).toBeGreaterThan(450);
  });

  it('clamps HTTP-date Retry-After headers on 503 responses to [5s, 120s]', async () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-25T15:00:00Z');
    vi.setSystemTime(baseTime);

    let calls = 0;
    const stubFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        // 10 minutes in the future -> must clamp to 120s
        return new Response('Service Unavailable', {
          status: 503,
          headers: { 'Retry-After': new Date(baseTime.getTime() + 600_000).toUTCString() },
        });
      }
      return new Response(JSON.stringify({ elements: [] }), { status: 200 });
    };

    await expect(fetchOsmFallbackTrees({ lat: 59.91, lon: 10.75 }, 600, stubFetch)).rejects.toThrow(
      /HTTP 503/
    );
    expect(calls).toBe(1);

    // At +119s: still cooling down
    vi.setSystemTime(new Date(baseTime.getTime() + 119_000));
    await expect(
      fetchOsmFallbackTrees({ lat: 59.91, lon: 10.75 }, 600, stubFetch)
    ).rejects.toBeInstanceOf(OverpassCooldownError);
    expect(calls).toBe(1);

    // At +121s: recovered because cooldown was clamped to 120s
    vi.setSystemTime(new Date(baseTime.getTime() + 121_000));
    const recovered = await fetchOsmFallbackTrees({ lat: 59.91, lon: 10.75 }, 600, stubFetch);
    expect(recovered).toEqual([]);
    expect(calls).toBe(2);
  });
});
