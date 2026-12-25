import {
  coordsToQuadKey,
  groundMetersToMercatorMeters,
  mercatorMetersToGroundMeters,
  wgs84ToMercator,
} from '../src/geo/mercator.ts';
import type { Coords, TreeCandidate } from '../src/geo/types.ts';
import { extractCanopyTreesFromRaster } from './canopySearch.ts';

const CHMV2_HOST = 'dataforgood-fb-data.s3.amazonaws.com';
const CHMV2_BASE_PATH = '/forests/v2/global/dinov3_global_chm_v2_ml3/chm/';
const QUADKEY_PATTERN = /^[0-3]{10}$/;
const INITIAL_HEADER_BYTES = 81_920;
const MAX_HEADER_BYTES = 131_072;
const MAX_COMPRESSED_TILE_BYTES = 524_288;
const MAX_COALESCED_RANGE_BYTES = 1_048_576;
const MAX_RANGE_GAP_BYTES = 4_096;
const MAX_TILES_PER_REQUEST = 9;
const MAX_RASTER_DIM = 1024;
const MAX_IFD_LEVELS = 16;
const UPSTREAM_TIMEOUT_MS = 9_000;
const HEADER_CACHE_TTL_SECONDS = 604_800;

export interface CogMetadata {
  width: number;
  height: number;
  bitsPerSample: number;
  compression: number;
  predictor: number;
  tileWidth: number;
  tileHeight: number;
  tilesAcross: number;
  tilesDown: number;
  tileOffsets: number[];
  tileByteCounts: number[];
  scaleX: number;
  scaleY: number;
  tieX: number;
  tieY: number;
  tieI: number;
  tieJ: number;
}

interface CogLevel extends CogMetadata {
  isOverview: boolean;
}

export interface ChmFetchResult {
  candidates: TreeCandidate[];
  tileFound: boolean;
  effectiveRadiusMeters: number;
}

export interface ChmHeaderCacheOptions {
  edgeCache?: Cache | null;
  ctx?: { waitUntil(promise: Promise<unknown>): void };
}

export function buildAllowedChmUrl(quadKey: string): string {
  if (!QUADKEY_PATTERN.test(quadKey)) {
    throw new RangeError('Invalid CHMv2 quadkey');
  }
  const url = new URL(`https://${CHMV2_HOST}${CHMV2_BASE_PATH}${quadKey}.tif`);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== CHMV2_HOST ||
    !url.pathname.startsWith(CHMV2_BASE_PATH)
  ) {
    throw new Error('Blocked non-allowlisted CHMv2 upstream URL');
  }
  return url.toString();
}

function readUint16(view: DataView, offset: number, littleEndian: boolean): number {
  return view.getUint16(offset, littleEndian);
}

function readUint32(view: DataView, offset: number, littleEndian: boolean): number {
  return view.getUint32(offset, littleEndian);
}

function readUint64AsNumber(view: DataView, offset: number, littleEndian: boolean): number {
  const big = view.getBigUint64(offset, littleEndian);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('TIFF 64-bit value exceeds safe integer range');
  }
  return Number(big);
}

function typeByteSize(fieldType: number): number {
  switch (fieldType) {
    case 1:
    case 2:
    case 6:
    case 7:
      return 1;
    case 3:
    case 8:
      return 2;
    case 4:
    case 9:
    case 11:
      return 4;
    case 5:
    case 10:
    case 12:
    case 16:
    case 17:
      return 8;
    default:
      return 0;
  }
}

function readNumericArray(
  view: DataView,
  byteOffset: number,
  count: number,
  fieldType: number,
  littleEndian: boolean
): number[] {
  const itemSize = typeByteSize(fieldType);
  if (itemSize === 0 || byteOffset < 0 || byteOffset + count * itemSize > view.byteLength) {
    throw new Error('TIFF tag array extends beyond fetched header');
  }
  const values = new Array<number>(count);
  for (let i = 0; i < count; i += 1) {
    const pos = byteOffset + i * itemSize;
    if (fieldType === 3) {
      values[i] = readUint16(view, pos, littleEndian);
    } else if (fieldType === 4) {
      values[i] = readUint32(view, pos, littleEndian);
    } else if (fieldType === 16) {
      values[i] = readUint64AsNumber(view, pos, littleEndian);
    } else if (fieldType === 12) {
      values[i] = view.getFloat64(pos, littleEndian);
    } else {
      throw new Error(`Unsupported TIFF field type: ${String(fieldType)}`);
    }
  }
  return values;
}

interface RawIfdEntry {
  tag: number;
  fieldType: number;
  count: number;
  valueOrOffset: number;
  inlineOffset: number;
}

function parseTiffHeader(view: DataView): {
  littleEndian: boolean;
  isBigTiff: boolean;
  firstIfdOffset: number;
} {
  if (view.byteLength < 8) {
    throw new Error('TIFF header too short');
  }

  const b0 = view.getUint8(0);
  const b1 = view.getUint8(1);
  let littleEndian: boolean;
  if (b0 === 0x49 && b1 === 0x49) {
    littleEndian = true;
  } else if (b0 === 0x4d && b1 === 0x4d) {
    littleEndian = false;
  } else {
    throw new Error('Invalid TIFF byte-order marker');
  }

  const magic = readUint16(view, 2, littleEndian);
  const isBigTiff = magic === 43;
  if (magic !== 42 && !isBigTiff) {
    throw new Error(`Invalid TIFF magic number: ${String(magic)}`);
  }

  if (!isBigTiff) {
    return { littleEndian, isBigTiff, firstIfdOffset: readUint32(view, 4, littleEndian) };
  }

  if (view.byteLength < 16) {
    throw new Error('BigTIFF header too short');
  }
  const offsetSize = readUint16(view, 4, littleEndian);
  if (offsetSize !== 8) {
    throw new Error(`Unsupported BigTIFF offset size: ${String(offsetSize)}`);
  }
  return { littleEndian, isBigTiff, firstIfdOffset: readUint64AsNumber(view, 8, littleEndian) };
}

function parseIfdAtOffset(
  view: DataView,
  ifdOffset: number,
  littleEndian: boolean,
  isBigTiff: boolean
): {
  entries: RawIfdEntry[];
  nextIfdOffset: number;
  requiredHeaderBytes: number;
} {
  const entries: RawIfdEntry[] = [];
  let requiredHeaderBytes = 0;
  let nextIfdOffset = 0;

  if (!isBigTiff) {
    if (ifdOffset <= 0 || ifdOffset + 2 > view.byteLength) {
      throw new Error('TIFF IFD offset extends beyond fetched header');
    }
    const entryCount = readUint16(view, ifdOffset, littleEndian);
    if (entryCount > 256) {
      throw new Error('TIFF IFD entry count exceeds limit');
    }
    const tableEnd = ifdOffset + 2 + entryCount * 12;
    if (tableEnd + 4 > view.byteLength) {
      throw new Error('TIFF IFD entries extend beyond fetched header');
    }
    requiredHeaderBytes = tableEnd + 4;

    for (let i = 0; i < entryCount; i += 1) {
      const pos = ifdOffset + 2 + i * 12;
      const tag = readUint16(view, pos, littleEndian);
      const fieldType = readUint16(view, pos + 2, littleEndian);
      const count = readUint32(view, pos + 4, littleEndian);
      const valueOrOffset = readUint32(view, pos + 8, littleEndian);
      const totalBytes = count * typeByteSize(fieldType);
      if (totalBytes > 4 && (tag === 324 || tag === 325 || tag === 33550 || tag === 33922)) {
        requiredHeaderBytes = Math.max(requiredHeaderBytes, valueOrOffset + totalBytes);
      }
      entries.push({ tag, fieldType, count, valueOrOffset, inlineOffset: pos + 8 });
    }
    nextIfdOffset = readUint32(view, tableEnd, littleEndian);
  } else {
    if (ifdOffset <= 0 || ifdOffset + 8 > view.byteLength) {
      throw new Error('BigTIFF IFD offset extends beyond fetched header');
    }
    const entryCount = readUint64AsNumber(view, ifdOffset, littleEndian);
    if (entryCount > 256) {
      throw new Error('BigTIFF IFD entry count exceeds limit');
    }
    const tableEnd = ifdOffset + 8 + entryCount * 20;
    if (tableEnd + 8 > view.byteLength) {
      throw new Error('BigTIFF IFD entries extend beyond fetched header');
    }
    requiredHeaderBytes = tableEnd + 8;

    for (let i = 0; i < entryCount; i += 1) {
      const pos = ifdOffset + 8 + i * 20;
      const tag = readUint16(view, pos, littleEndian);
      const fieldType = readUint16(view, pos + 2, littleEndian);
      const count = readUint64AsNumber(view, pos + 4, littleEndian);
      const valueOrOffset = readUint64AsNumber(view, pos + 12, littleEndian);
      const totalBytes = count * typeByteSize(fieldType);
      if (totalBytes > 8 && (tag === 324 || tag === 325 || tag === 33550 || tag === 33922)) {
        requiredHeaderBytes = Math.max(requiredHeaderBytes, valueOrOffset + totalBytes);
      }
      entries.push({ tag, fieldType, count, valueOrOffset, inlineOffset: pos + 12 });
    }
    nextIfdOffset = readUint64AsNumber(view, tableEnd, littleEndian);
  }

  return { entries, nextIfdOffset, requiredHeaderBytes };
}

function getRequiredHeaderLength(buffer: ArrayBuffer): number {
  const view = new DataView(buffer);
  const { littleEndian, isBigTiff, firstIfdOffset } = parseTiffHeader(view);
  const { requiredHeaderBytes } = parseIfdAtOffset(view, firstIfdOffset, littleEndian, isBigTiff);
  return requiredHeaderBytes;
}

function buildEntryReaders(
  view: DataView,
  entries: RawIfdEntry[],
  littleEndian: boolean,
  isBigTiff: boolean
) {
  const inlineLimit = isBigTiff ? 8 : 4;
  const byTag = new Map<number, RawIfdEntry>();
  for (const entry of entries) {
    byTag.set(entry.tag, entry);
  }

  const readSingle = (tag: number, fallback?: number): number => {
    const entry = byTag.get(tag);
    if (!entry) {
      if (fallback !== undefined) return fallback;
      throw new Error(`Missing required TIFF tag ${String(tag)}`);
    }
    if (entry.fieldType === 3) {
      return readUint16(view, entry.inlineOffset, littleEndian);
    }
    if (entry.fieldType === 4) {
      return readUint32(view, entry.inlineOffset, littleEndian);
    }
    if (entry.fieldType === 16) {
      return readUint64AsNumber(view, entry.inlineOffset, littleEndian);
    }
    return entry.valueOrOffset;
  };

  const readArray = (tag: number): number[] => {
    const entry = byTag.get(tag);
    if (!entry) {
      throw new Error(`Missing required TIFF tag ${String(tag)}`);
    }
    const byteSize = entry.count * typeByteSize(entry.fieldType);
    const offset = byteSize <= inlineLimit ? entry.inlineOffset : entry.valueOrOffset;
    return readNumericArray(view, offset, entry.count, entry.fieldType, littleEndian);
  };

  return { readSingle, readArray };
}

function parseIfdMetadata(
  view: DataView,
  entries: RawIfdEntry[],
  littleEndian: boolean,
  isBigTiff: boolean,
  baseIfd?: CogMetadata
): CogMetadata {
  const { readSingle, readArray } = buildEntryReaders(view, entries, littleEndian, isBigTiff);

  const width = readSingle(256);
  const height = readSingle(257);
  const bitsPerSample = readSingle(258, 8);
  const compression = readSingle(259, 1);
  const samplesPerPixel = readSingle(277, 1);
  const predictor = readSingle(317, 1);
  const tileWidth = readSingle(322);
  const tileHeight = readSingle(323);

  if (bitsPerSample !== 8 || samplesPerPixel !== 1) {
    throw new Error(
      `Unsupported CHM pixel format: ${String(bitsPerSample)}b x ${String(samplesPerPixel)}`
    );
  }
  if (tileWidth <= 0 || tileHeight <= 0 || tileWidth > 2048 || tileHeight > 2048) {
    throw new Error('Invalid TIFF tile dimensions');
  }
  if (width <= 0 || height <= 0) {
    throw new Error('Invalid TIFF image dimensions');
  }

  const tileOffsets = readArray(324);
  const tileByteCounts = readArray(325);
  const tilesAcross = Math.ceil(width / tileWidth);
  const tilesDown = Math.ceil(height / tileHeight);
  const expectedTiles = tilesAcross * tilesDown;

  if (tileOffsets.length !== expectedTiles || tileByteCounts.length !== expectedTiles) {
    throw new Error('TIFF tile offset/count array length mismatch');
  }

  let scaleX: number;
  let scaleY: number;
  let tieI: number;
  let tieJ: number;
  let tieX: number;
  let tieY: number;

  if (baseIfd) {
    scaleX = baseIfd.scaleX * (baseIfd.width / width);
    scaleY = baseIfd.scaleY * (baseIfd.height / height);
    tieI = baseIfd.tieI * (width / baseIfd.width);
    tieJ = baseIfd.tieJ * (height / baseIfd.height);
    tieX = baseIfd.tieX;
    tieY = baseIfd.tieY;
  } else {
    const pixelScale = readArray(33550);
    const tiepoint = readArray(33922);
    if (pixelScale.length < 2 || tiepoint.length < 6) {
      throw new Error('Missing GeoTIFF ModelPixelScale or ModelTiepoint');
    }
    scaleX = pixelScale[0] ?? 0;
    scaleY = pixelScale[1] ?? 0;
    tieI = tiepoint[0] ?? 0;
    tieJ = tiepoint[1] ?? 0;
    tieX = tiepoint[3] ?? 0;
    tieY = tiepoint[4] ?? 0;
  }

  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) {
    throw new Error('Invalid GeoTIFF pixel scale');
  }

  return {
    width,
    height,
    bitsPerSample,
    compression,
    predictor,
    tileWidth,
    tileHeight,
    tilesAcross,
    tilesDown,
    tileOffsets,
    tileByteCounts,
    scaleX,
    scaleY,
    tieI,
    tieJ,
    tieX,
    tieY,
  };
}

export function parseCogMetadata(buffer: ArrayBuffer): CogMetadata {
  const view = new DataView(buffer);
  const { littleEndian, isBigTiff, firstIfdOffset } = parseTiffHeader(view);
  const { entries } = parseIfdAtOffset(view, firstIfdOffset, littleEndian, isBigTiff);
  return parseIfdMetadata(view, entries, littleEndian, isBigTiff);
}

function parseCogLevels(buffer: ArrayBuffer): CogLevel[] {
  const view = new DataView(buffer);
  const { littleEndian, isBigTiff, firstIfdOffset } = parseTiffHeader(view);
  const firstIfd = parseIfdAtOffset(view, firstIfdOffset, littleEndian, isBigTiff);
  const ifd0 = parseIfdMetadata(view, firstIfd.entries, littleEndian, isBigTiff);
  const levels: CogLevel[] = [{ ...ifd0, isOverview: false }];

  let nextOffset = firstIfd.nextIfdOffset;
  let seen = 1;
  while (nextOffset > 0 && seen < MAX_IFD_LEVELS) {
    seen += 1;
    try {
      const parsed = parseIfdAtOffset(view, nextOffset, littleEndian, isBigTiff);
      nextOffset = parsed.nextIfdOffset;

      const { readSingle } = buildEntryReaders(view, parsed.entries, littleEndian, isBigTiff);
      const subfileType = readSingle(254, 0);
      // Skip bitmask IFDs (e.g., CHMv2 IFD1 with NewSubfileType=4, 1-bit mask)
      if ((subfileType & 4) !== 0) continue;

      const bps = readSingle(258, 8);
      const spp = readSingle(277, 1);
      const width = readSingle(256, 0);
      const height = readSingle(257, 0);
      if (
        bps !== 8 ||
        spp !== 1 ||
        width <= 0 ||
        height <= 0 ||
        width >= ifd0.width ||
        height >= ifd0.height
      ) {
        continue;
      }

      const ovMeta = parseIfdMetadata(view, parsed.entries, littleEndian, isBigTiff, ifd0);
      levels.push({ ...ovMeta, isOverview: true });
    } catch {
      // Stop walking cleanly if an overview IFD extends past the fetched header buffer
      break;
    }
  }

  // Sort finest-to-coarsest so selection picks the highest resolution that fits MAX_RASTER_DIM
  levels.sort((a, b) => a.scaleX - b.scaleX);
  return levels;
}

function selectCogLevel(levels: CogLevel[], mercRadius: number): CogLevel {
  for (const level of levels) {
    const diameterX = Math.ceil(mercRadius / level.scaleX) * 2 + 2;
    const diameterY = Math.ceil(mercRadius / level.scaleY) * 2 + 2;
    if (diameterX <= MAX_RASTER_DIM && diameterY <= MAX_RASTER_DIM) {
      return level;
    }
  }
  return levels[levels.length - 1] ?? (levels[0] as CogLevel);
}

function undoHorizontalDifferencing(data: Uint8Array, width: number, height: number): void {
  for (let row = 0; row < height; row += 1) {
    const start = row * width;
    for (let col = 1; col < width; col += 1) {
      data[start + col] = ((data[start + col] ?? 0) + (data[start + col - 1] ?? 0)) & 0xff;
    }
  }
}

async function decompressTileBytes(
  compressed: Uint8Array,
  compression: number,
  predictor: number,
  tileWidth: number,
  tileHeight: number
): Promise<Uint8Array> {
  const expectedBytes = tileWidth * tileHeight;
  let output: Uint8Array;

  if (compression === 1) {
    output = new Uint8Array(compressed);
  } else if (compression === 8 || compression === 32946) {
    const copy = new Uint8Array(compressed);
    const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate'));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > expectedBytes + 1024) {
        await reader.cancel();
        throw new Error('Decompressed tile exceeds expected size');
      }
      chunks.push(value);
    }

    output = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    throw new Error(`Unsupported TIFF compression: ${String(compression)}`);
  }

  if (output.byteLength < expectedBytes) {
    throw new Error('Decompressed tile is shorter than expected dimensions');
  }

  const trimmed = output.subarray(0, expectedBytes);
  if (predictor === 2) {
    undoHorizontalDifferencing(trimmed, tileWidth, tileHeight);
  } else if (predictor !== 1) {
    throw new Error(`Unsupported TIFF predictor: ${String(predictor)}`);
  }

  return trimmed;
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number
): Promise<ArrayBuffer> {
  const contentLengthHeader = response.headers.get('Content-Length');
  if (contentLengthHeader) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new Error('Upstream COG response exceeds Range byte limit');
    }
  }

  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new Error('Upstream COG response exceeds Range byte limit');
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error('Upstream COG ignored Range bounds');
    }
    chunks.push(value);
  }

  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

async function fetchRangeBytes(
  url: string,
  start: number,
  endInclusive: number,
  fetchImpl: typeof fetch
): Promise<{ status: number; buffer: ArrayBuffer }> {
  const response = await fetchImpl(url, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      Range: `bytes=${String(start)}-${String(endInclusive)}`,
    },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (response.status === 404) {
    return { status: 404, buffer: new ArrayBuffer(0) };
  }
  // Reject 200 OK for non-zero byte offsets so TIFF header bytes are never decoded as tile data
  if (start > 0 && response.status !== 206) {
    throw new Error(`Upstream COG Range request returned HTTP ${String(response.status)}`);
  }
  if (response.status !== 206 && response.status !== 200) {
    throw new Error(`Upstream COG Range request failed with HTTP ${String(response.status)}`);
  }

  const maxExpected = endInclusive - start + 1;
  const buffer = await readBoundedResponseBytes(response, maxExpected);
  return { status: response.status, buffer };
}

interface SelectedTile {
  tx: number;
  ty: number;
  byteOffset: number;
  byteCount: number;
}

interface RangeRun {
  start: number;
  endInclusive: number;
  tiles: SelectedTile[];
}

function coalesceTileRanges(tiles: SelectedTile[]): RangeRun[] {
  if (tiles.length === 0) return [];
  const sorted = [...tiles].sort((a, b) => a.byteOffset - b.byteOffset);
  const runs: RangeRun[] = [];

  for (const tile of sorted) {
    const tileEnd = tile.byteOffset + tile.byteCount;
    const current = runs[runs.length - 1];
    if (current) {
      const currentEnd = current.endInclusive + 1;
      const gap = tile.byteOffset - currentEnd;
      const mergedLength = tileEnd - current.start;
      if (gap >= 0 && gap <= MAX_RANGE_GAP_BYTES && mergedLength <= MAX_COALESCED_RANGE_BYTES) {
        current.endInclusive = tileEnd - 1;
        current.tiles.push(tile);
        continue;
      }
    }
    runs.push({
      start: tile.byteOffset,
      endInclusive: tileEnd - 1,
      tiles: [tile],
    });
  }

  return runs;
}

function clampCenteredWindow(
  minIdx: number,
  maxIdx: number,
  centerFloat: number,
  maxDim: number,
  limit: number
): { origin: number; size: number } {
  const clampedMin = Math.max(0, minIdx);
  const clampedMax = Math.min(limit - 1, maxIdx);
  if (clampedMax - clampedMin + 1 <= maxDim) {
    return { origin: clampedMin, size: clampedMax - clampedMin + 1 };
  }
  const half = maxDim / 2;
  const origin = Math.max(0, Math.min(limit - maxDim, Math.floor(centerFloat - half)));
  return { origin, size: Math.min(maxDim, limit) };
}

async function loadCogHeaderBuffer(
  quadKey: string,
  url: string,
  fetchImpl: typeof fetch,
  cacheOptions?: ChmHeaderCacheOptions
): Promise<{ status: number; buffer: ArrayBuffer }> {
  const edgeCache = cacheOptions?.edgeCache ?? null;
  const headerCacheKey = edgeCache
    ? new Request(`https://treefinder-cog-cache.internal/chmv2/header/v1/${quadKey}`, {
        method: 'GET',
      })
    : null;

  if (edgeCache && headerCacheKey) {
    const cachedHeader = await edgeCache.match(headerCacheKey);
    if (cachedHeader) {
      const cachedBuf = await cachedHeader.arrayBuffer();
      if (cachedBuf.byteLength >= 8) {
        return { status: 200, buffer: cachedBuf };
      }
    }
  }

  let headerResult = await fetchRangeBytes(url, 0, INITIAL_HEADER_BYTES - 1, fetchImpl);
  if (headerResult.status === 404) {
    return headerResult;
  }

  const requiredBytes = getRequiredHeaderLength(headerResult.buffer);
  if (requiredBytes > MAX_HEADER_BYTES) {
    throw new Error('COG header exceeds maximum allowed size');
  }
  if (requiredBytes > headerResult.buffer.byteLength) {
    headerResult = await fetchRangeBytes(url, 0, requiredBytes - 1, fetchImpl);
    if (headerResult.status === 404) {
      return headerResult;
    }
  }

  // Workers Cache API does not cache 206 responses; store the header buffer as 200.
  if (edgeCache && headerCacheKey) {
    const putPromise = edgeCache
      .put(
        headerCacheKey,
        new Response(headerResult.buffer.slice(0), {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': `public, max-age=${String(HEADER_CACHE_TTL_SECONDS)}`,
          },
        })
      )
      .catch(() => {
        // Non-fatal edge cache write failure
      });
    if (cacheOptions?.ctx) {
      cacheOptions.ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  return headerResult;
}

export async function fetchChmTrees(
  center: Coords,
  radiusMeters: number,
  fetchImpl: typeof fetch = fetch,
  cacheOptions?: ChmHeaderCacheOptions
): Promise<ChmFetchResult> {
  const clampedRadius = Math.max(100, Math.min(1500, radiusMeters));
  const quadKey = coordsToQuadKey(center, 10);
  const url = buildAllowedChmUrl(quadKey);

  const headerResult = await loadCogHeaderBuffer(quadKey, url, fetchImpl, cacheOptions);
  if (headerResult.status === 404) {
    return { candidates: [], tileFound: false, effectiveRadiusMeters: 0 };
  }

  const levels = parseCogLevels(headerResult.buffer);
  const centerMerc = wgs84ToMercator(center);
  const mercRadius = groundMetersToMercatorMeters(clampedRadius, center.lat);
  const level = selectCogLevel(levels, mercRadius);

  const worldColFloat = (centerMerc.x - level.tieX) / level.scaleX + level.tieI;
  const worldRowFloat = (level.tieY - centerMerc.y) / level.scaleY + level.tieJ;
  const colRadius = Math.ceil(mercRadius / level.scaleX);
  const rowRadius = Math.ceil(mercRadius / level.scaleY);

  const rawMinCol = Math.floor(worldColFloat - colRadius);
  const rawMaxCol = Math.ceil(worldColFloat + colRadius);
  const rawMinRow = Math.floor(worldRowFloat - rowRadius);
  const rawMaxRow = Math.ceil(worldRowFloat + rowRadius);

  if (rawMaxCol < 0 || rawMinCol >= level.width || rawMaxRow < 0 || rawMinRow >= level.height) {
    return { candidates: [], tileFound: true, effectiveRadiusMeters: 0 };
  }

  // Tight non-tile-aligned window cropping centered on the cell center so
  // users near tile seams get the full search radius instead of tile-clipped windows.
  const winX = clampCenteredWindow(rawMinCol, rawMaxCol, worldColFloat, MAX_RASTER_DIM, level.width);
  const winY = clampCenteredWindow(rawMinRow, rawMaxRow, worldRowFloat, MAX_RASTER_DIM, level.height);
  let rawOriginCol = winX.origin;
  let rawWidth = winX.size;
  let rawOriginRow = winY.origin;
  let rawHeight = winY.size;

  const tileSpan = () => {
    const startTileX = Math.floor(rawOriginCol / level.tileWidth);
    const endTileX = Math.floor((rawOriginCol + rawWidth - 1) / level.tileWidth);
    const startTileY = Math.floor(rawOriginRow / level.tileHeight);
    const endTileY = Math.floor((rawOriginRow + rawHeight - 1) / level.tileHeight);
    return {
      startTileX,
      endTileX,
      startTileY,
      endTileY,
      count: (endTileX - startTileX + 1) * (endTileY - startTileY + 1),
    };
  };

  let span = tileSpan();
  while (span.count > MAX_TILES_PER_REQUEST && (rawWidth > 1 || rawHeight > 1)) {
    const nextW = Math.max(1, Math.floor(rawWidth * 0.85));
    const nextH = Math.max(1, Math.floor(rawHeight * 0.85));
    rawOriginCol = Math.max(0, Math.min(level.width - nextW, Math.floor(worldColFloat - nextW / 2)));
    rawOriginRow = Math.max(0, Math.min(level.height - nextH, Math.floor(worldRowFloat - nextH / 2)));
    rawWidth = nextW;
    rawHeight = nextH;
    span = tileSpan();
  }

  const selectedTiles: SelectedTile[] = [];
  for (let ty = span.startTileY; ty <= span.endTileY; ty += 1) {
    for (let tx = span.startTileX; tx <= span.endTileX; tx += 1) {
      const tileIndex = ty * level.tilesAcross + tx;
      const byteOffset = level.tileOffsets[tileIndex] ?? 0;
      const byteCount = level.tileByteCounts[tileIndex] ?? 0;
      if (byteOffset <= 0 || byteCount <= 0) continue;
      if (byteCount > MAX_COMPRESSED_TILE_BYTES) {
        throw new Error('COG tile exceeds maximum allowed compressed size');
      }
      selectedTiles.push({ tx, ty, byteOffset, byteCount });
    }
  }

  // Honest effective radius guaranteed within the tight cropped window
  const leftDistMerc = Math.max(0, (worldColFloat - rawOriginCol) * level.scaleX);
  const rightDistMerc = Math.max(0, (rawOriginCol + rawWidth - worldColFloat) * level.scaleX);
  const topDistMerc = Math.max(0, (worldRowFloat - rawOriginRow) * level.scaleY);
  const bottomDistMerc = Math.max(0, (rawOriginRow + rawHeight - worldRowFloat) * level.scaleY);
  const minWindowHalfMerc = Math.min(leftDistMerc, rightDistMerc, topDistMerc, bottomDistMerc);
  const effectiveRadiusMeters = Math.round(
    Math.min(clampedRadius, Math.max(0, mercatorMetersToGroundMeters(minWindowHalfMerc, center.lat)))
  );

  const merged = new Uint8Array(rawWidth * rawHeight);
  const rangeRuns = coalesceTileRanges(selectedTiles);

  await Promise.all(
    rangeRuns.map(async (run) => {
      const runRes = await fetchRangeBytes(url, run.start, run.endInclusive, fetchImpl);
      if (runRes.status === 404) return;
      const runBytes = new Uint8Array(runRes.buffer);

      await Promise.all(
        run.tiles.map(async (tile) => {
          const sliceStart = tile.byteOffset - run.start;
          const sliceEnd = sliceStart + tile.byteCount;
          if (sliceStart < 0 || sliceEnd > runBytes.byteLength) {
            throw new Error('COG coalesced range response is truncated');
          }

          const decoded = await decompressTileBytes(
            runBytes.subarray(sliceStart, sliceEnd),
            level.compression,
            level.predictor,
            level.tileWidth,
            level.tileHeight
          );

          const tileOriginX = tile.tx * level.tileWidth;
          const tileOriginY = tile.ty * level.tileHeight;
          const overlapMinX = Math.max(rawOriginCol, tileOriginX);
          const overlapMaxX = Math.min(rawOriginCol + rawWidth, tileOriginX + level.tileWidth);
          const overlapMinY = Math.max(rawOriginRow, tileOriginY);
          const overlapMaxY = Math.min(rawOriginRow + rawHeight, tileOriginY + level.tileHeight);

          const copyW = overlapMaxX - overlapMinX;
          const copyH = overlapMaxY - overlapMinY;
          if (copyW <= 0 || copyH <= 0) return;

          const srcStartX = overlapMinX - tileOriginX;
          const srcStartY = overlapMinY - tileOriginY;
          const dstStartX = overlapMinX - rawOriginCol;
          const dstStartY = overlapMinY - rawOriginRow;

          for (let r = 0; r < copyH; r += 1) {
            const srcStart = (srcStartY + r) * level.tileWidth + srcStartX;
            const dstStart = (dstStartY + r) * rawWidth + dstStartX;
            merged.set(decoded.subarray(srcStart, srcStart + copyW), dstStart);
          }
        })
      );
    })
  );

  const originMercatorX = level.tieX + (rawOriginCol - level.tieI) * level.scaleX;
  const originMercatorY = level.tieY - (rawOriginRow - level.tieJ) * level.scaleY;

  const candidates = extractCanopyTreesFromRaster(
    merged,
    rawWidth,
    rawHeight,
    originMercatorX,
    originMercatorY,
    level.scaleX,
    level.scaleY,
    center,
    clampedRadius,
    { minClusterPixels: level.isOverview ? 2 : 4 }
  );

  return {
    candidates,
    tileFound: true,
    effectiveRadiusMeters: Math.max(effectiveRadiusMeters, candidates.length > 0 ? 100 : 0),
  };
}
