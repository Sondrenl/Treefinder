import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { haversineDistanceMeters } from '../src/geo/geodesic.ts';
import {
  coordsToQuadKeysInRadius,
  groundMetersToMercatorMeters,
  mercatorToWgs84,
  wgs84ToMercator,
} from '../src/geo/mercator.ts';
import { extractCanopyTreesFromRaster, mergeAndThinTreeCandidates } from '../worker/canopySearch.ts';
import { buildAllowedChmUrl, fetchChmTrees, parseCogMetadata } from '../worker/cogReader.ts';

function buildValidGeoTiffCog(options: {
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
  tieX: number;
  tieY: number;
  pixels: Uint8Array;
}): Uint8Array {
  const compressed = deflateSync(Buffer.from(options.pixels));
  const entryCount = 12;
  const ifdOffset = 8;
  const ifdSize = 2 + entryCount * 12 + 4;
  const scaleOffset = ifdOffset + ifdSize;
  const tieOffset = scaleOffset + 24;
  const tileDataOffset = tieOffset + 48;

  const out = new ArrayBuffer(tileDataOffset + compressed.length);
  const view = new DataView(out);
  const bytes = new Uint8Array(out);

  view.setUint8(0, 0x49);
  view.setUint8(1, 0x49);
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);

  let pos = ifdOffset;
  view.setUint16(pos, entryCount, true);
  pos += 2;

  const writeShortEntry = (tag: number, value: number) => {
    view.setUint16(pos, tag, true);
    view.setUint16(pos + 2, 3, true);
    view.setUint32(pos + 4, 1, true);
    view.setUint16(pos + 8, value, true);
    pos += 12;
  };
  const writeLongEntry = (tag: number, value: number) => {
    view.setUint16(pos, tag, true);
    view.setUint16(pos + 2, 4, true);
    view.setUint32(pos + 4, 1, true);
    view.setUint32(pos + 8, value, true);
    pos += 12;
  };
  const writeDoubleArrayEntry = (tag: number, count: number, offset: number) => {
    view.setUint16(pos, tag, true);
    view.setUint16(pos + 2, 12, true);
    view.setUint32(pos + 4, count, true);
    view.setUint32(pos + 8, offset, true);
    pos += 12;
  };

  writeShortEntry(256, options.width);
  writeShortEntry(257, options.height);
  writeShortEntry(258, 8);
  writeShortEntry(259, 8); // zlib DEFLATE
  writeShortEntry(277, 1);
  writeShortEntry(317, 1);
  writeShortEntry(322, options.width);
  writeShortEntry(323, options.height);
  writeLongEntry(324, tileDataOffset);
  writeLongEntry(325, compressed.length);
  writeDoubleArrayEntry(33550, 3, scaleOffset);
  writeDoubleArrayEntry(33922, 6, tieOffset);
  view.setUint32(pos, 0, true); // Next IFD = 0

  view.setFloat64(scaleOffset, options.scaleX, true);
  view.setFloat64(scaleOffset + 8, options.scaleY, true);
  view.setFloat64(scaleOffset + 16, 0, true);

  view.setFloat64(tieOffset, 0, true);
  view.setFloat64(tieOffset + 8, 0, true);
  view.setFloat64(tieOffset + 16, 0, true);
  view.setFloat64(tieOffset + 24, options.tieX, true);
  view.setFloat64(tieOffset + 32, options.tieY, true);
  view.setFloat64(tieOffset + 40, 0, true);

  bytes.set(compressed, tileDataOffset);
  return bytes;
}

describe('COG Reader allowlist, parsing, and canopy extraction', () => {
  it('enforces strict HTTPS CHMv2 quadkey allowlist against SSRF', () => {
    expect(buildAllowedChmUrl('1200213112')).toBe(
      'https://dataforgood-fb-data.s3.amazonaws.com/forests/v2/global/dinov3_global_chm_v2_ml3/chm/1200213112.tif'
    );
    expect(() => buildAllowedChmUrl('../secret')).toThrow();
    expect(() => buildAllowedChmUrl('1234567890')).toThrow();
    expect(() => buildAllowedChmUrl('120021')).toThrow();
  });

  it('rejects malformed TIFF headers safely', () => {
    const junk = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]).buffer;
    expect(() => parseCogMetadata(junk)).toThrow();
  });

  it('filters out low shrubs (<3m), nodata (255), and single-pixel noise (<4 connected pixels)', () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    const width = 64;
    const height = 64;
    const scale = 2.0; // Web Mercator meters/pixel (~1 m ground at 60°N)
    const originX = centerMerc.x - (width / 2) * scale;
    const originY = centerMerc.y + (height / 2) * scale;

    const raster = new Uint8Array(width * height);
    // Single-pixel noise right next to center (must be ignored)
    raster[32 * width + 32] = 18;
    // 2-pixel hedge (must be ignored)
    raster[30 * width + 30] = 12;
    raster[30 * width + 31] = 12;
    // Low vegetation (<3m) cluster (must be ignored)
    for (let r = 20; r < 24; r += 1) {
      for (let c = 20; c < 24; c += 1) {
        raster[r * width + c] = 2;
      }
    }
    // Nodata 255 cluster (must be ignored)
    for (let r = 25; r < 29; r += 1) {
      for (let c = 25; c < 29; c += 1) {
        raster[r * width + c] = 255;
      }
    }
    // Real 2x2 tree canopy cluster (4 connected pixels, 15m tall)
    raster[40 * width + 40] = 15;
    raster[40 * width + 41] = 16;
    raster[41 * width + 40] = 14;
    raster[41 * width + 41] = 13;

    const trees = extractCanopyTreesFromRaster(
      raster,
      width,
      height,
      originX,
      originY,
      scale,
      scale,
      center,
      200
    );

    expect(trees).toHaveLength(1);
    const firstTree = trees[0];
    expect(firstTree?.heightMeters).toBeGreaterThanOrEqual(13);
    expect(firstTree?.source).toBe('chmv2');
    if (!firstTree) throw new Error('Expected one detected tree');
    expect(haversineDistanceMeters(center, firstTree.coords)).toBeLessThan(20);
  });

  it('decodes a real deflated GeoTIFF COG via stubbed HTTP Range requests', async () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    const width = 64;
    const height = 64;
    const scale = 2.0;
    const tieX = centerMerc.x - (width / 2) * scale;
    const tieY = centerMerc.y + (height / 2) * scale;

    const pixels = new Uint8Array(width * height);
    pixels[10 * width + 10] = 19;
    pixels[10 * width + 11] = 21;
    pixels[11 * width + 10] = 18;
    pixels[11 * width + 11] = 20;

    const cogBytes = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX,
      tieY,
      pixels,
    });

    const stubFetch: typeof fetch = async (_input, init) => {
      expect(init?.cache).toBe('no-store');
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!match) {
        return new Response('Missing Range', { status: 400 });
      }
      const start = Number(match[1]);
      const end = Math.min(cogBytes.byteLength - 1, Number(match[2]));
      const slice = cogBytes.slice(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${String(start)}-${String(end)}/${String(cogBytes.byteLength)}`,
        },
      });
    };

    const result = await fetchChmTrees(center, 250, stubFetch);
    expect(result.tileFound).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.heightMeters).toBeGreaterThanOrEqual(18);
  });

  it('returns tileFound=false cleanly on 404 without throwing', async () => {
    const stubFetch: typeof fetch = async () => new Response('Not Found', { status: 404 });
    const result = await fetchChmTrees({ lat: 59.9139, lon: 10.7522 }, 500, stubFetch);
    expect(result).toEqual({
      candidates: [],
      tileFound: false,
      effectiveRadiusMeters: 0,
      stats: {
        quadkeysQueried: 1,
        quadkeysFound: 0,
        headerCacheHits: 0,
        headerCacheMisses: 1,
        usedOverview: false,
      },
    });
  });

  it('rejects oversized Range responses and HTTP 200 on non-zero byte offsets', async () => {
    const oversizedFetch: typeof fetch = async () =>
      new Response(new Uint8Array(10), {
        status: 206,
        headers: { 'Content-Length': String(500_000_000) },
      });
    await expect(fetchChmTrees({ lat: 59.9139, lon: 10.7522 }, 500, oversizedFetch)).rejects.toThrow(
      /exceeds Range byte limit/i
    );

    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    const width = 64;
    const height = 64;
    const scale = 2.0;
    const cogBytes = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX: centerMerc.x - (width / 2) * scale,
      tieY: centerMerc.y + (height / 2) * scale,
      pixels: new Uint8Array(width * height),
    });

    const badTileStatusFetch: typeof fetch = async (_input, init) => {
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      if (rangeHeader.startsWith('bytes=0-')) {
        return new Response(new Uint8Array(cogBytes), { status: 206 });
      }
      return new Response(new Uint8Array(cogBytes), { status: 200 });
    };

    await expect(fetchChmTrees(center, 250, badTileStatusFetch)).rejects.toThrow(/HTTP 200/);
  });

  it('distributes candidates across dense forest instead of starving away from cell center', () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    const width = 200;
    const height = 200;
    const scale = 3.0; // ~1.5 m ground at 60°N -> 300 m x 300 m dense forest
    const originX = centerMerc.x - (width / 2) * scale;
    const originY = centerMerc.y + (height / 2) * scale;
    const raster = new Uint8Array(width * height).fill(12);

    const trees = extractCanopyTreesFromRaster(
      raster,
      width,
      height,
      originX,
      originY,
      scale,
      scale,
      center,
      140
    );

    const maxDistance = Math.max(...trees.map((t) => haversineDistanceMeters(center, t.coords)));
    expect(trees.length).toBeGreaterThan(80);
    expect(maxDistance).toBeGreaterThan(100);
  });

  it('selects overview IFD while skipping mask IFD and coalesces adjacent tile ranges', async () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    // IFD0: 2048x2048 at scale 2.0 m/px (diameter for r=1200m at 60°N is ~2400px > MAX_RASTER_DIM=1024)
    // IFD1: mask IFD (NewSubfileType=4, BitsPerSample=1) — MUST be skipped
    // IFD2: 1024x1024 overview (4x 512x512 tiles) at effective scale 4.0 m/px (fits inside 1024px)
    const ifd0W = 2048;
    const ifd0H = 2048;
    const scale0 = 2.0;
    const tieX = centerMerc.x - (ifd0W / 2) * scale0;
    const tieY = centerMerc.y + (ifd0H / 2) * scale0;

    const ovW = 1024;
    const ovH = 1024;
    const tileW = 512;
    const tileH = 512;
    const ovTiles = [0, 1, 2, 3].map((i) => {
      const px = new Uint8Array(tileW * tileH);
      // Place a 2x2 canopy cluster near the center seam in tile 0 (bottom-right corner)
      if (i === 0) {
        px[500 * tileW + 500] = 17;
        px[500 * tileW + 501] = 18;
        px[501 * tileW + 500] = 16;
        px[501 * tileW + 501] = 17;
      }
      return deflateSync(Buffer.from(px));
    });

    const headerReserve = 2048;
    const gap = 68;
    const ovOffsets: number[] = [];
    const ovCounts: number[] = [];
    let cursor = headerReserve;
    for (const tile of ovTiles) {
      ovOffsets.push(cursor);
      ovCounts.push(tile.byteLength);
      cursor += tile.byteLength + gap;
    }

    const totalLen = cursor;
    const out = new ArrayBuffer(totalLen);
    const view = new DataView(out);
    const bytes = new Uint8Array(out);

    view.setUint8(0, 0x49);
    view.setUint8(1, 0x49);
    view.setUint16(2, 42, true);

    const ifd0Off = 8;
    const ifd0Entries = 12;
    const ifd0End = ifd0Off + 2 + ifd0Entries * 12 + 4;
    const scaleOff = ifd0End;
    const tieOff = scaleOff + 24;
    const ifd1Off = tieOff + 48; // mask IFD
    const ifd1Entries = 4;
    const ifd1End = ifd1Off + 2 + ifd1Entries * 12 + 4;
    const ifd2Off = ifd1End; // overview IFD
    const ifd2Entries = 11;
    const ifd2End = ifd2Off + 2 + ifd2Entries * 12 + 4;
    const ifd0TileOffArr = ifd2End; // 16 uint32 entries (4x4)
    const ifd0TileCntArr = ifd0TileOffArr + 16 * 4;
    const ifd2TileOffArr = ifd0TileCntArr + 16 * 4; // 4 uint32 entries (2x2)
    const ifd2TileCntArr = ifd2TileOffArr + 4 * 4;

    view.setUint32(4, ifd0Off, true);

    let pos = ifd0Off;
    const write = (tag: number, type: number, count: number, value: number) => {
      view.setUint16(pos, tag, true);
      view.setUint16(pos + 2, type, true);
      view.setUint32(pos + 4, count, true);
      if (type === 3 && count === 1) {
        view.setUint16(pos + 8, value, true);
      } else {
        view.setUint32(pos + 8, value, true);
      }
      pos += 12;
    };

    // IFD0
    view.setUint16(pos, ifd0Entries, true);
    pos += 2;
    write(256, 3, 1, ifd0W);
    write(257, 3, 1, ifd0H);
    write(258, 3, 1, 8);
    write(259, 3, 1, 8);
    write(277, 3, 1, 1);
    write(317, 3, 1, 1);
    write(322, 3, 1, tileW);
    write(323, 3, 1, tileH);
    write(324, 4, 16, ifd0TileOffArr);
    write(325, 4, 16, ifd0TileCntArr);
    write(33550, 12, 3, scaleOff);
    write(33922, 12, 6, tieOff);
    view.setUint32(pos, ifd1Off, true);

    view.setFloat64(scaleOff, scale0, true);
    view.setFloat64(scaleOff + 8, scale0, true);
    view.setFloat64(tieOff + 24, tieX, true);
    view.setFloat64(tieOff + 32, tieY, true);

    // IFD1 (mask, subfile=4, bps=1)
    pos = ifd1Off;
    view.setUint16(pos, ifd1Entries, true);
    pos += 2;
    write(254, 4, 1, 4);
    write(256, 3, 1, ifd0W);
    write(257, 3, 1, ifd0H);
    write(258, 3, 1, 1);
    view.setUint32(pos, ifd2Off, true);

    // IFD2 (overview 1024x1024, subfile=1, bps=8)
    pos = ifd2Off;
    view.setUint16(pos, ifd2Entries, true);
    pos += 2;
    write(254, 4, 1, 1);
    write(256, 3, 1, ovW);
    write(257, 3, 1, ovH);
    write(258, 3, 1, 8);
    write(259, 3, 1, 8);
    write(277, 3, 1, 1);
    write(317, 3, 1, 1);
    write(322, 3, 1, tileW);
    write(323, 3, 1, tileH);
    write(324, 4, 4, ifd2TileOffArr);
    write(325, 4, 4, ifd2TileCntArr);
    view.setUint32(pos, 0, true);

    for (let i = 0; i < 4; i += 1) {
      view.setUint32(ifd2TileOffArr + i * 4, ovOffsets[i] ?? 0, true);
      view.setUint32(ifd2TileCntArr + i * 4, ovCounts[i] ?? 0, true);
      const tile = ovTiles[i];
      if (tile) bytes.set(tile, ovOffsets[i] ?? 0);
    }

    const rangeRequests: string[] = [];
    const stubFetch: typeof fetch = async (_input, init) => {
      expect(init?.cache).toBe('no-store');
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      rangeRequests.push(rangeHeader);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!match) return new Response('Bad Range', { status: 400 });
      const start = Number(match[1]);
      const end = Math.min(bytes.byteLength - 1, Number(match[2]));
      return new Response(bytes.slice(start, end + 1), { status: 206 });
    };

    const store = new Map<string, Response>();
    const mockCache = {
      match: async (req: RequestInfo | URL) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
        const found = store.get(key);
        return found ? found.clone() : undefined;
      },
      put: async (req: RequestInfo | URL, res: Response) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
        store.set(key, res.clone());
      },
    } as unknown as Cache;

    // First lookup: 1 header Range + 1 coalesced tile Range (all 4 tiles separated by 68-byte gaps)
    const first = await fetchChmTrees(center, 1200, stubFetch, { edgeCache: mockCache });
    expect(first.tileFound).toBe(true);
    expect(first.candidates).toHaveLength(1);
    expect(first.candidates[0]?.heightMeters).toBeGreaterThanOrEqual(16);
    expect(first.effectiveRadiusMeters).toBeGreaterThan(900);
    expect(rangeRequests).toHaveLength(2);

    // Second lookup reuses edge-cached COG header: only 1 coalesced tile Range request
    rangeRequests.length = 0;
    const second = await fetchChmTrees(center, 1200, stubFetch, { edgeCache: mockCache });
    expect(second.tileFound).toBe(true);
    expect(second.candidates).toHaveLength(1);
    expect(rangeRequests).toHaveLength(1);
  });

  it('adaptively thins dense 1024x1024 forest uniformly across the full search radius', () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    const width = 1024;
    const height = 1024;
    const scale = 1.2; // ~0.6 m ground at 60°N -> ~614 m x 614 m dense forest
    const originX = centerMerc.x - (width / 2) * scale;
    const originY = centerMerc.y + (height / 2) * scale;
    const raster = new Uint8Array(width * height).fill(14);

    const trees = extractCanopyTreesFromRaster(
      raster,
      width,
      height,
      originX,
      originY,
      scale,
      scale,
      center,
      290
    );

    const maxDistance = Math.max(...trees.map((t) => haversineDistanceMeters(center, t.coords)));
    expect(trees.length).toBeGreaterThan(100);
    expect(trees.length).toBeLessThanOrEqual(500);
    expect(maxDistance).toBeGreaterThan(240);
  });

  it('rejects truncated coalesced Range responses cleanly', async () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    const width = 64;
    const height = 64;
    const scale = 2.0;
    const cogBytes = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX: centerMerc.x - (width / 2) * scale,
      tieY: centerMerc.y + (height / 2) * scale,
      pixels: new Uint8Array(width * height),
    });

    const truncatedFetch: typeof fetch = async (_input, init) => {
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      if (rangeHeader.startsWith('bytes=0-')) {
        return new Response(new Uint8Array(cogBytes), { status: 206 });
      }
      // Return fewer bytes than tileByteCount
      return new Response(new Uint8Array(2), { status: 206 });
    };

    await expect(fetchChmTrees(center, 250, truncatedFetch)).rejects.toThrow(/truncated/i);
  });

  it('splits tile Range requests when the gap exceeds 4096 bytes and decodes both tiles', async () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    const width = 64;
    const height = 32;
    const tileW = 32;
    const tileH = 32;
    const scale = 2.0;

    const px0 = new Uint8Array(tileW * tileH);
    px0[14 * tileW + 14] = 16;
    px0[14 * tileW + 15] = 17;
    px0[15 * tileW + 14] = 15;
    px0[15 * tileW + 15] = 16;

    const px1 = new Uint8Array(tileW * tileH);
    px1[14 * tileW + 14] = 20;
    px1[14 * tileW + 15] = 21;
    px1[15 * tileW + 14] = 19;
    px1[15 * tileW + 15] = 20;

    const t0 = deflateSync(Buffer.from(px0));
    const t1 = deflateSync(Buffer.from(px1));

    const headerEnd = 512;
    const t0Off = headerEnd;
    const t1Off = t0Off + t0.byteLength + 5000; // > 4096 B gap forces split
    const out = new ArrayBuffer(t1Off + t1.byteLength);
    const view = new DataView(out);
    const bytes = new Uint8Array(out);

    view.setUint8(0, 0x49);
    view.setUint8(1, 0x49);
    view.setUint16(2, 42, true);
    const ifdOff = 8;
    const entries = 12;
    const scaleOff = ifdOff + 2 + entries * 12 + 4;
    const tieOff = scaleOff + 24;
    const offArr = tieOff + 48;
    const cntArr = offArr + 8;

    view.setUint32(4, ifdOff, true);
    let pos = ifdOff;
    const write = (tag: number, type: number, count: number, value: number) => {
      view.setUint16(pos, tag, true);
      view.setUint16(pos + 2, type, true);
      view.setUint32(pos + 4, count, true);
      if (type === 3 && count === 1) view.setUint16(pos + 8, value, true);
      else view.setUint32(pos + 8, value, true);
      pos += 12;
    };
    view.setUint16(pos, entries, true);
    pos += 2;
    write(256, 3, 1, width);
    write(257, 3, 1, height);
    write(258, 3, 1, 8);
    write(259, 3, 1, 8);
    write(277, 3, 1, 1);
    write(317, 3, 1, 1);
    write(322, 3, 1, tileW);
    write(323, 3, 1, tileH);
    write(324, 4, 2, offArr);
    write(325, 4, 2, cntArr);
    write(33550, 12, 3, scaleOff);
    write(33922, 12, 6, tieOff);
    view.setUint32(pos, 0, true);

    view.setFloat64(scaleOff, scale, true);
    view.setFloat64(scaleOff + 8, scale, true);
    view.setFloat64(tieOff + 24, centerMerc.x - (width / 2) * scale, true);
    view.setFloat64(tieOff + 32, centerMerc.y + (height / 2) * scale, true);
    view.setUint32(offArr, t0Off, true);
    view.setUint32(offArr + 4, t1Off, true);
    view.setUint32(cntArr, t0.byteLength, true);
    view.setUint32(cntArr + 4, t1.byteLength, true);
    bytes.set(t0, t0Off);
    bytes.set(t1, t1Off);

    const ranges: string[] = [];
    const stubFetch: typeof fetch = async (_input, init) => {
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      ranges.push(rangeHeader);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!match) return new Response('Bad Range', { status: 400 });
      const start = Number(match[1]);
      const end = Math.min(bytes.byteLength - 1, Number(match[2]));
      return new Response(bytes.slice(start, end + 1), { status: 206 });
    };

    const result = await fetchChmTrees(center, 250, stubFetch);
    expect(result.tileFound).toBe(true);
    expect(result.candidates).toHaveLength(2);
    // 1 header + 2 separate tile Range requests
    expect(ranges).toHaveLength(3);
  });

  it('shrinks window to satisfy MAX_TILES_PER_REQUEST (9) for small-tile COGs', async () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    // 64x64 image split into 4x4 grid of 16x16 tiles (16 tiles total > MAX_TILES_PER_REQUEST=9)
    const width = 64;
    const height = 64;
    const tileW = 16;
    const tileH = 16;
    const scale = 2.0;

    const tileBuffers = Array.from({ length: 16 }, (_, i) => {
      const px = new Uint8Array(tileW * tileH);
      if (i === 5) {
        px[10 * tileW + 10] = 15;
        px[10 * tileW + 11] = 16;
        px[11 * tileW + 10] = 14;
        px[11 * tileW + 11] = 15;
      }
      return deflateSync(Buffer.from(px));
    });

    const headerEnd = 1024;
    const offsets: number[] = [];
    const counts: number[] = [];
    let cursor = headerEnd;
    for (const buf of tileBuffers) {
      offsets.push(cursor);
      counts.push(buf.byteLength);
      // Put large gaps so each fetched tile generates its own Range request
      cursor += buf.byteLength + 5000;
    }

    const out = new ArrayBuffer(cursor);
    const view = new DataView(out);
    const bytes = new Uint8Array(out);
    view.setUint8(0, 0x49);
    view.setUint8(1, 0x49);
    view.setUint16(2, 42, true);
    const ifdOff = 8;
    const entries = 12;
    const scaleOff = ifdOff + 2 + entries * 12 + 4;
    const tieOff = scaleOff + 24;
    const offArr = tieOff + 48;
    const cntArr = offArr + 16 * 4;
    view.setUint32(4, ifdOff, true);
    let pos = ifdOff;
    const write = (tag: number, type: number, count: number, value: number) => {
      view.setUint16(pos, tag, true);
      view.setUint16(pos + 2, type, true);
      view.setUint32(pos + 4, count, true);
      if (type === 3 && count === 1) view.setUint16(pos + 8, value, true);
      else view.setUint32(pos + 8, value, true);
      pos += 12;
    };
    view.setUint16(pos, entries, true);
    pos += 2;
    write(256, 3, 1, width);
    write(257, 3, 1, height);
    write(258, 3, 1, 8);
    write(259, 3, 1, 8);
    write(277, 3, 1, 1);
    write(317, 3, 1, 1);
    write(322, 3, 1, tileW);
    write(323, 3, 1, tileH);
    write(324, 4, 16, offArr);
    write(325, 4, 16, cntArr);
    write(33550, 12, 3, scaleOff);
    write(33922, 12, 6, tieOff);
    view.setUint32(pos, 0, true);

    view.setFloat64(scaleOff, scale, true);
    view.setFloat64(scaleOff + 8, scale, true);
    view.setFloat64(tieOff + 24, centerMerc.x - (width / 2) * scale, true);
    view.setFloat64(tieOff + 32, centerMerc.y + (height / 2) * scale, true);
    for (let i = 0; i < 16; i += 1) {
      view.setUint32(offArr + i * 4, offsets[i] ?? 0, true);
      view.setUint32(cntArr + i * 4, counts[i] ?? 0, true);
      const buf = tileBuffers[i];
      if (buf) bytes.set(buf, offsets[i] ?? 0);
    }

    let tileRequests = 0;
    const stubFetch: typeof fetch = async (_input, init) => {
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      if (!rangeHeader.startsWith('bytes=0-')) tileRequests += 1;
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!match) return new Response('Bad Range', { status: 400 });
      const start = Number(match[1]);
      const end = Math.min(bytes.byteLength - 1, Number(match[2]));
      return new Response(bytes.slice(start, end + 1), { status: 206 });
    };

    const result = await fetchChmTrees(center, 250, stubFetch);
    expect(result.tileFound).toBe(true);
    expect(tileRequests).toBeLessThanOrEqual(9);
  });

  it('skips zero-dimension intermediate IFDs and terminates cleanly on cyclic IFD chains', async () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    const ifd0W = 2048;
    const ifd0H = 2048;
    const scale0 = 2.0;
    const ovW = 1024;
    const ovH = 1024;
    const tileW = 512;
    const tileH = 512;

    const ovTiles = [0, 1, 2, 3].map((i) => {
      const px = new Uint8Array(tileW * tileH);
      if (i === 0) {
        px[500 * tileW + 500] = 17;
        px[500 * tileW + 501] = 18;
        px[501 * tileW + 500] = 16;
        px[501 * tileW + 501] = 17;
      }
      return deflateSync(Buffer.from(px));
    });

    let cursor = 2048;
    const ovOffsets: number[] = [];
    const ovCounts: number[] = [];
    for (const tile of ovTiles) {
      ovOffsets.push(cursor);
      ovCounts.push(tile.byteLength);
      cursor += tile.byteLength + 68;
    }

    const out = new ArrayBuffer(cursor);
    const view = new DataView(out);
    const bytes = new Uint8Array(out);
    view.setUint8(0, 0x49);
    view.setUint8(1, 0x49);
    view.setUint16(2, 42, true);

    const ifd0Off = 8;
    const ifd0Entries = 12;
    const scaleOff = ifd0Off + 2 + ifd0Entries * 12 + 4;
    const tieOff = scaleOff + 24;
    const ifd1Off = tieOff + 48; // zero-dimension invalid IFD
    const ifd1Entries = 3;
    const ifd2Off = ifd1Off + 2 + ifd1Entries * 12 + 4; // valid overview pointing back to ifd1Off (cycle!)
    const ifd2Entries = 11;
    const ifd0TileOffArr = ifd2Off + 2 + ifd2Entries * 12 + 4;
    const ifd0TileCntArr = ifd0TileOffArr + 16 * 4;
    const ifd2TileOffArr = ifd0TileCntArr + 16 * 4;
    const ifd2TileCntArr = ifd2TileOffArr + 4 * 4;

    view.setUint32(4, ifd0Off, true);
    let pos = ifd0Off;
    const write = (tag: number, type: number, count: number, value: number) => {
      view.setUint16(pos, tag, true);
      view.setUint16(pos + 2, type, true);
      view.setUint32(pos + 4, count, true);
      if (type === 3 && count === 1) view.setUint16(pos + 8, value, true);
      else view.setUint32(pos + 8, value, true);
      pos += 12;
    };

    view.setUint16(pos, ifd0Entries, true);
    pos += 2;
    write(256, 3, 1, ifd0W);
    write(257, 3, 1, ifd0H);
    write(258, 3, 1, 8);
    write(259, 3, 1, 8);
    write(277, 3, 1, 1);
    write(317, 3, 1, 1);
    write(322, 3, 1, tileW);
    write(323, 3, 1, tileH);
    write(324, 4, 16, ifd0TileOffArr);
    write(325, 4, 16, ifd0TileCntArr);
    write(33550, 12, 3, scaleOff);
    write(33922, 12, 6, tieOff);
    view.setUint32(pos, ifd1Off, true);

    view.setFloat64(scaleOff, scale0, true);
    view.setFloat64(scaleOff + 8, scale0, true);
    view.setFloat64(tieOff + 24, centerMerc.x - (ifd0W / 2) * scale0, true);
    view.setFloat64(tieOff + 32, centerMerc.y + (ifd0H / 2) * scale0, true);

    // IFD1: zero dimensions (must be skipped, NOT abort overview walk)
    pos = ifd1Off;
    view.setUint16(pos, ifd1Entries, true);
    pos += 2;
    write(256, 3, 1, 0);
    write(257, 3, 1, 0);
    write(258, 3, 1, 8);
    view.setUint32(pos, ifd2Off, true);

    // IFD2: valid overview whose nextIfd cycles back to IFD1
    pos = ifd2Off;
    view.setUint16(pos, ifd2Entries, true);
    pos += 2;
    write(254, 4, 1, 1);
    write(256, 3, 1, ovW);
    write(257, 3, 1, ovH);
    write(258, 3, 1, 8);
    write(259, 3, 1, 8);
    write(277, 3, 1, 1);
    write(317, 3, 1, 1);
    write(322, 3, 1, tileW);
    write(323, 3, 1, tileH);
    write(324, 4, 4, ifd2TileOffArr);
    write(325, 4, 4, ifd2TileCntArr);
    view.setUint32(pos, ifd1Off, true); // cycle!

    for (let i = 0; i < 4; i += 1) {
      view.setUint32(ifd2TileOffArr + i * 4, ovOffsets[i] ?? 0, true);
      view.setUint32(ifd2TileCntArr + i * 4, ovCounts[i] ?? 0, true);
      const tile = ovTiles[i];
      if (tile) bytes.set(tile, ovOffsets[i] ?? 0);
    }

    const stubFetch: typeof fetch = async (_input, init) => {
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (!match) return new Response('Bad Range', { status: 400 });
      const start = Number(match[1]);
      const end = Math.min(bytes.byteLength - 1, Number(match[2]));
      return new Response(bytes.slice(start, end + 1), { status: 206 });
    };

    const result = await fetchChmTrees(center, 1200, stubFetch);
    expect(result.tileFound).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.heightMeters).toBeGreaterThanOrEqual(16);
  });

  it('stitches adjacent Oslo zoom-10 quadkeys across seam to restore full effectiveRadiusMeters', async () => {
    const center = { lat: 59.914436, lon: 10.894429 }; // ~224 m west of 1200213112 / 1200213113 seam
    const seamLon = (543 / 1024) * 360 - 180;
    const seamX = wgs84ToMercator({ lat: center.lat, lon: seamLon }).x;
    const centerMerc = wgs84ToMercator(center);
    const width = 512;
    const height = 512;
    const scale = 6; // 3072 m Mercator span (~1536 m ground at 60°N)
    const tieY = centerMerc.y + (height / 2) * scale;

    // West tile (1200213112): empty
    const westCog = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX: seamX - width * scale,
      tieY,
      pixels: new Uint8Array(width * height),
    });

    // East tile (1200213113): 2x2 canopy cluster just past the seam (~300 m east of center)
    const eastPixels = new Uint8Array(width * height);
    eastPixels[255 * width + 25] = 20;
    eastPixels[255 * width + 26] = 21;
    eastPixels[256 * width + 25] = 19;
    eastPixels[256 * width + 26] = 20;
    const eastCog = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX: seamX,
      tieY,
      pixels: eastPixels,
    });

    const files = new Map<string, Uint8Array>([
      ['1200213112', westCog],
      ['1200213113', eastCog],
    ]);

    const stubFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const qkMatch = /\/([0-3]{10})\.tif$/.exec(url);
      const bytes = qkMatch ? files.get(qkMatch[1] ?? '') : undefined;
      if (!bytes) return new Response('Not Found', { status: 404 });
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(bytes.byteLength - 1, Number(match[2])) : bytes.byteLength - 1;
      return new Response(bytes.slice(start, end + 1), { status: 206 });
    };

    const result = await fetchChmTrees(center, 600, stubFetch);
    expect(result.tileFound).toBe(true);
    expect(result.stats.quadkeysQueried).toBe(2);
    expect(result.stats.quadkeysFound).toBe(2);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.heightMeters).toBeGreaterThanOrEqual(19);
    // Seam clipping (224 m) is eliminated
    expect(result.effectiveRadiusMeters).toBeGreaterThanOrEqual(590);
  });

  it('computes honest inscribed-circle effectiveRadiusMeters for L-shaped 3-of-4 coastal 404 corner', async () => {
    const cornerSeamLon = (543 / 1024) * 360 - 180;
    const cornerMercY = Math.PI * 6_378_137 - (298 / 1024) * (2 * Math.PI * 6_378_137);
    const cornerLat = mercatorToWgs84({ x: 0, y: cornerMercY }).lat;
    const center = { lat: cornerLat + 0.001, lon: cornerSeamLon - 0.0015 }; // NW tile, ~84 m W & ~111 m N of corner
    const centerMerc = wgs84ToMercator(center);
    const cornerX = wgs84ToMercator({ lat: cornerLat, lon: cornerSeamLon }).x;
    const refs = coordsToQuadKeysInRadius(center, 600, 10);
    expect(refs).toHaveLength(4);

    const width = 512;
    const height = 512;
    const scale = 6;
    const files = new Map<string, Uint8Array>();

    // Cover NW, NE, SW; omit SE (coastal 404) so the union is L-shaped
    for (const ref of refs) {
      const qk = ref.quadKey;
      const lastDigit = qk[qk.length - 1];
      if (lastDigit === '3') continue; // drop SE quadrant
      const isEast = lastDigit === '1';
      const isSouth = lastDigit === '2';
      files.set(
        qk,
        buildValidGeoTiffCog({
          width,
          height,
          scaleX: scale,
          scaleY: scale,
          tieX: isEast ? cornerX : cornerX - width * scale,
          tieY: isSouth ? cornerMercY : cornerMercY + height * scale,
          pixels: new Uint8Array(width * height),
        })
      );
    }

    const stubFetch: typeof fetch = async (input, init) => {
      const qkMatch = /\/([0-3]{10})\.tif$/.exec(String(input));
      const bytes = qkMatch ? files.get(qkMatch[1] ?? '') : undefined;
      if (!bytes) return new Response('Not Found', { status: 404 });
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(bytes.byteLength - 1, Number(match[2])) : bytes.byteLength - 1;
      return new Response(bytes.slice(start, end + 1), { status: 206 });
    };

    const result = await fetchChmTrees(center, 600, stubFetch);
    expect(result.tileFound).toBe(true);
    expect(result.stats.quadkeysQueried).toBe(4);
    expect(result.stats.quadkeysFound).toBe(3);
    // Exact distance from center to the missing SE corner must be much less than 600 m
    const expectedMercDist = Math.hypot(cornerX - centerMerc.x, centerMerc.y - cornerMercY);
    expect(result.effectiveRadiusMeters).toBeLessThan(200);
    expect(result.effectiveRadiusMeters).toBeCloseTo(
      expectedMercDist * Math.cos((center.lat * Math.PI) / 180),
      -1
    );
  });

  it('stitches across the antimeridian (±180°) using mercatorXOffset', async () => {
    const center = { lat: 1, lon: 179.999 };
    const seamX = Math.PI * 6_378_137; // +180° in Web Mercator
    const refs = coordsToQuadKeysInRadius(center, 600, 10);
    expect(refs).toHaveLength(2);
    const westRef = refs[0]; // lon ~ +179.999, offset 0
    const eastRef = refs[1]; // lon ~ -179.999, offset +worldSize
    if (!westRef || !eastRef) throw new Error('Expected 2 antimeridian refs');

    const width = 512;
    const height = 512;
    const scale = 4;
    const centerMerc = wgs84ToMercator(center);
    const tieY = centerMerc.y + (height / 2) * scale;

    // West side of antimeridian: empty
    const westCog = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX: seamX - width * scale,
      tieY,
      pixels: new Uint8Array(width * height),
    });

    // East side (stored with negative tieX around -180°): tree cluster ~200 m east across ±180°
    const eastPixels = new Uint8Array(width * height);
    eastPixels[255 * width + 20] = 18;
    eastPixels[255 * width + 21] = 19;
    eastPixels[256 * width + 20] = 17;
    eastPixels[256 * width + 21] = 18;
    const eastCog = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX: -seamX, // native -180° origin, shifted by mercatorXOffset=+worldSize
      tieY,
      pixels: eastPixels,
    });

    const files = new Map<string, Uint8Array>([
      [westRef.quadKey, westCog],
      [eastRef.quadKey, eastCog],
    ]);

    const stubFetch: typeof fetch = async (input, init) => {
      const qkMatch = /\/([0-3]{10})\.tif$/.exec(String(input));
      const bytes = qkMatch ? files.get(qkMatch[1] ?? '') : undefined;
      if (!bytes) return new Response('Not Found', { status: 404 });
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(bytes.byteLength - 1, Number(match[2])) : bytes.byteLength - 1;
      return new Response(bytes.slice(start, end + 1), { status: 206 });
    };

    const result = await fetchChmTrees(center, 600, stubFetch);
    expect(result.tileFound).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.coords.lon).toBeLessThan(-179.9);
    expect(result.effectiveRadiusMeters).toBeGreaterThanOrEqual(590);
  });

  it('returns healthy neighbor candidates on partial error, but throws when 0 candidates and a neighbor failed', async () => {
    const center = { lat: 59.914436, lon: 10.894429 };
    const seamX = wgs84ToMercator({ lat: center.lat, lon: (543 / 1024) * 360 - 180 }).x;
    const centerMerc = wgs84ToMercator(center);
    const width = 512;
    const height = 512;
    const scale = 6;
    const tieY = centerMerc.y + (height / 2) * scale;

    const withTreePixels = new Uint8Array(width * height);
    withTreePixels[255 * width + 450] = 22;
    withTreePixels[255 * width + 451] = 22;
    withTreePixels[256 * width + 450] = 22;
    withTreePixels[256 * width + 451] = 22;

    const withTreeCog = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX: seamX - width * scale,
      tieY,
      pixels: withTreePixels,
    });
    const emptyCog = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX: seamX - width * scale,
      tieY,
      pixels: new Uint8Array(width * height),
    });

    const makePartialErrorFetch = (westCog: Uint8Array): typeof fetch => async (input, init) => {
      const url = String(input);
      if (url.endsWith('1200213113.tif')) {
        return new Response('Upstream error', { status: 503 });
      }
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(westCog.byteLength - 1, Number(match[2])) : westCog.byteLength - 1;
      return new Response(westCog.slice(start, end + 1), { status: 206 });
    };

    const ok = await fetchChmTrees(center, 600, makePartialErrorFetch(withTreeCog));
    expect(ok.candidates).toHaveLength(1);
    expect(ok.effectiveRadiusMeters).toBeLessThan(300);

    await expect(fetchChmTrees(center, 600, makePartialErrorFetch(emptyCog))).rejects.toThrow(
      /HTTP 503/
    );
  });

  it('enforces shared MAX_TOTAL_TILES_PER_REQUEST (12) across adjacent quadkeys', async () => {
    const center = { lat: 59.914436, lon: 10.894429 };
    const seamX = wgs84ToMercator({ lat: center.lat, lon: (543 / 1024) * 360 - 180 }).x;
    const centerMerc = wgs84ToMercator(center);
    const width = 64;
    const height = 64;
    const tileW = 16;
    const tileH = 16;
    const scale = 60; // 3840 m Mercator span
    const tieY = centerMerc.y + (height / 2) * scale;

    const buildTiledCog = (tieX: number) => {
      const tileBuffers = Array.from({ length: 16 }, () => deflateSync(Buffer.alloc(tileW * tileH)));
      const headerEnd = 1024;
      const offsets: number[] = [];
      const counts: number[] = [];
      let cursor = headerEnd;
      for (const buf of tileBuffers) {
        offsets.push(cursor);
        counts.push(buf.byteLength);
        cursor += buf.byteLength + 5000; // force 1 Range request per tile
      }
      const out = new ArrayBuffer(cursor);
      const view = new DataView(out);
      const bytes = new Uint8Array(out);
      view.setUint8(0, 0x49);
      view.setUint8(1, 0x49);
      view.setUint16(2, 42, true);
      const ifdOff = 8;
      const entries = 12;
      const scaleOff = ifdOff + 2 + entries * 12 + 4;
      const tieOff = scaleOff + 24;
      const offArr = tieOff + 48;
      const cntArr = offArr + 16 * 4;
      view.setUint32(4, ifdOff, true);
      let pos = ifdOff;
      const write = (tag: number, type: number, count: number, value: number) => {
        view.setUint16(pos, tag, true);
        view.setUint16(pos + 2, type, true);
        view.setUint32(pos + 4, count, true);
        if (type === 3 && count === 1) view.setUint16(pos + 8, value, true);
        else view.setUint32(pos + 8, value, true);
        pos += 12;
      };
      view.setUint16(pos, entries, true);
      pos += 2;
      write(256, 3, 1, width);
      write(257, 3, 1, height);
      write(258, 3, 1, 8);
      write(259, 3, 1, 8);
      write(277, 3, 1, 1);
      write(317, 3, 1, 1);
      write(322, 3, 1, tileW);
      write(323, 3, 1, tileH);
      write(324, 4, 16, offArr);
      write(325, 4, 16, cntArr);
      write(33550, 12, 3, scaleOff);
      write(33922, 12, 6, tieOff);
      view.setUint32(pos, 0, true);
      view.setFloat64(scaleOff, scale, true);
      view.setFloat64(scaleOff + 8, scale, true);
      view.setFloat64(tieOff + 24, tieX, true);
      view.setFloat64(tieOff + 32, tieY, true);
      for (let i = 0; i < 16; i += 1) {
        view.setUint32(offArr + i * 4, offsets[i] ?? 0, true);
        view.setUint32(cntArr + i * 4, counts[i] ?? 0, true);
        const buf = tileBuffers[i];
        if (buf) bytes.set(buf, offsets[i] ?? 0);
      }
      return bytes;
    };

    const files = new Map<string, Uint8Array>([
      ['1200213112', buildTiledCog(seamX - width * scale)],
      ['1200213113', buildTiledCog(seamX)],
    ]);

    let tileRequests = 0;
    const stubFetch: typeof fetch = async (input, init) => {
      const qkMatch = /\/([0-3]{10})\.tif$/.exec(String(input));
      const bytes = qkMatch ? files.get(qkMatch[1] ?? '') : undefined;
      if (!bytes) return new Response('Not Found', { status: 404 });
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      if (!rangeHeader.startsWith('bytes=0-')) tileRequests += 1;
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(bytes.byteLength - 1, Number(match[2])) : bytes.byteLength - 1;
      return new Response(bytes.slice(start, end + 1), { status: 206 });
    };

    const result = await fetchChmTrees(center, 1200, stubFetch);
    expect(result.tileFound).toBe(true);
    expect(tileRequests).toBeLessThanOrEqual(12);
  });

  it('merges and uniformly thins dense candidates across seams and the antimeridian', () => {
    const center = { lat: 0, lon: 179.999 };
    const centerMerc = wgs84ToMercator(center);
    const radiusMeters = 400;
    const mercRadius = groundMetersToMercatorMeters(radiusMeters, center.lat);
    const candidates = [];

    for (let y = -mercRadius * 0.8; y <= mercRadius * 0.8; y += 18) {
      for (let x = -mercRadius * 0.8; x <= mercRadius * 0.8; x += 18) {
        const coords = mercatorToWgs84({ x: centerMerc.x + x, y: centerMerc.y + y });
        candidates.push({
          id: `t:${String(Math.round(x))},${String(Math.round(y))}`,
          coords,
          heightMeters: 10 + (Math.abs(Math.round(x + y)) % 15),
          source: 'chmv2' as const,
        });
      }
    }

    const thinned = mergeAndThinTreeCandidates(candidates, center, radiusMeters, 250);
    expect(thinned.length).toBeGreaterThan(80);
    expect(thinned.length).toBeLessThanOrEqual(250);
    const maxDist = Math.max(...thinned.map((c) => haversineDistanceMeters(center, c.coords)));
    expect(maxDist).toBeGreaterThan(300);
  });

  it('negative-caches missing CHMv2 S3 404 headers in edgeCache for 24h', async () => {
    const store = new Map<string, Response>();
    const mockCache = {
      match: async (req: RequestInfo | URL) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
        const found = store.get(key);
        return found ? found.clone() : undefined;
      },
      put: async (req: RequestInfo | URL, res: Response) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
        store.set(key, res.clone());
      },
    } as unknown as Cache;

    let s3Calls = 0;
    const stubFetch: typeof fetch = async () => {
      s3Calls += 1;
      return new Response('Not Found', { status: 404 });
    };

    const first = await fetchChmTrees({ lat: 59.9139, lon: 10.7522 }, 600, stubFetch, {
      edgeCache: mockCache,
    });
    expect(first.tileFound).toBe(false);
    expect(first.stats.headerCacheHits).toBe(0);
    expect(first.stats.headerCacheMisses).toBe(1);
    expect(s3Calls).toBe(1);

    // Second lookup hits negative-cache sentinel without touching S3
    const second = await fetchChmTrees({ lat: 59.9139, lon: 10.7522 }, 600, stubFetch, {
      edgeCache: mockCache,
    });
    expect(second.tileFound).toBe(false);
    expect(second.stats.headerCacheHits).toBe(1);
    expect(second.stats.headerCacheMisses).toBe(0);
    expect(s3Calls).toBe(1);
  });

  it('rejects when a referenced COG data range returns HTTP 404 after a valid header load', async () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const centerMerc = wgs84ToMercator(center);
    const width = 64;
    const height = 64;
    const scale = 2.0;
    const cogBytes = buildValidGeoTiffCog({
      width,
      height,
      scaleX: scale,
      scaleY: scale,
      tieX: centerMerc.x - (width / 2) * scale,
      tieY: centerMerc.y + (height / 2) * scale,
      pixels: new Uint8Array(width * height),
    });

    const data404Fetch: typeof fetch = async (_input, init) => {
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      if (rangeHeader.startsWith('bytes=0-')) {
        return new Response(new Uint8Array(cogBytes), { status: 206 });
      }
      return new Response('Not Found', { status: 404 });
    };

    await expect(fetchChmTrees(center, 250, data404Fetch)).rejects.toThrow(/data range.*404/i);
  });

  it('terminates cleanly when mergeAndThinTreeCandidates is called with maxCandidates < 4 across all quadrants', () => {
    const center = { lat: 59.9139, lon: 10.7522 };
    const candidates = [
      { id: 'nw', coords: { lat: center.lat + 0.0005, lon: center.lon - 0.001 }, heightMeters: 12, source: 'chmv2' as const },
      { id: 'ne', coords: { lat: center.lat + 0.0005, lon: center.lon + 0.001 }, heightMeters: 15, source: 'chmv2' as const },
      { id: 'sw', coords: { lat: center.lat - 0.0005, lon: center.lon - 0.001 }, heightMeters: 10, source: 'chmv2' as const },
      { id: 'se', coords: { lat: center.lat - 0.0005, lon: center.lon + 0.001 }, heightMeters: 18, source: 'chmv2' as const },
    ];

    const result = mergeAndThinTreeCandidates(candidates, center, 600, 2);
    expect(result.length).toBeLessThanOrEqual(2);
    expect(result.length).toBe(2);
  });
});
