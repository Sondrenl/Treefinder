import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { haversineDistanceMeters } from '../src/geo/geodesic.ts';
import { wgs84ToMercator } from '../src/geo/mercator.ts';
import { extractCanopyTreesFromRaster } from '../worker/canopySearch.ts';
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
    expect(result).toEqual({ candidates: [], tileFound: false, effectiveRadiusMeters: 0 });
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
});
