import {
  coordsToQuadKeysInRadius,
  groundMetersToMercatorMeters,
  mercatorMetersToGroundMeters,
  wgs84ToMercator,
} from '../src/geo/mercator.ts';
import type { Coords, QuadKeyTileRef, TreeCandidate } from '../src/geo/types.ts';
import { extractCanopyTreesFromRaster, mergeAndThinTreeCandidates } from './canopySearch.ts';

const CHMV2_HOST = 'dataforgood-fb-data.s3.amazonaws.com';
const CHMV2_BASE_PATH = '/forests/v2/global/dinov3_global_chm_v2_ml3/chm/';
const QUADKEY_PATTERN = /^[0-3]{10}$/;
const INITIAL_HEADER_BYTES = 81_920;
const MAX_HEADER_BYTES = 131_072;
const MAX_COMPRESSED_TILE_BYTES = 524_288;
const MAX_COALESCED_RANGE_BYTES = 1_048_576;
const MAX_RANGE_GAP_BYTES = 4_096;
const MAX_TILES_PER_QUADKEY = 9;
const MAX_TOTAL_TILES_PER_REQUEST = 12;
const MAX_RASTER_DIM = 1024;
const MAX_IFD_LEVELS = 16;
const MAX_MERGED_CANDIDATES = 500;
const UPSTREAM_TIMEOUT_MS = 9_000;
const HEADER_CACHE_TTL_SECONDS = 604_800;
const MISSING_HEADER_CACHE_TTL_SECONDS = 86_400;
const MISSING_HEADER_SENTINEL = 'X-CHM-Missing';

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

interface ChmFetchStats {
  quadkeysQueried: number;
  quadkeysFound: number;
  headerCacheHits: number;
  headerCacheMisses: number;
  usedOverview: boolean;
}

export interface ChmFetchResult {
  candidates: TreeCandidate[];
  tileFound: boolean;
  effectiveRadiusMeters: number;
  stats: ChmFetchStats;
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

interface HeaderLoadResult {
  status: number;
  buffer: ArrayBuffer;
  headerCacheHit: boolean;
}

async function loadCogHeaderBuffer(
  quadKey: string,
  url: string,
  fetchImpl: typeof fetch,
  cacheOptions?: ChmHeaderCacheOptions
): Promise<HeaderLoadResult> {
  const edgeCache = cacheOptions?.edgeCache ?? null;
  const headerCacheKey = edgeCache
    ? new Request(`https://treefinder-cog-cache.internal/chmv2/header/v1/${quadKey}`, {
        method: 'GET',
      })
    : null;

  if (edgeCache && headerCacheKey) {
    const cachedHeader = await edgeCache.match(headerCacheKey);
    if (cachedHeader) {
      if (cachedHeader.headers.get(MISSING_HEADER_SENTINEL) === '1') {
        return { status: 404, buffer: new ArrayBuffer(0), headerCacheHit: true };
      }
      const cachedBuf = await cachedHeader.arrayBuffer();
      if (cachedBuf.byteLength >= 8) {
        return { status: 200, buffer: cachedBuf, headerCacheHit: true };
      }
    }
  }

  const cacheMissingHeader = async () => {
    if (!edgeCache || !headerCacheKey) return;
    const putPromise = edgeCache
      .put(
        headerCacheKey,
        new Response(null, {
          status: 200,
          headers: {
            [MISSING_HEADER_SENTINEL]: '1',
            'Cache-Control': `public, max-age=${String(MISSING_HEADER_CACHE_TTL_SECONDS)}`,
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
  };

  let headerResult = await fetchRangeBytes(url, 0, INITIAL_HEADER_BYTES - 1, fetchImpl);
  if (headerResult.status === 404) {
    await cacheMissingHeader();
    return { ...headerResult, headerCacheHit: false };
  }

  const requiredBytes = getRequiredHeaderLength(headerResult.buffer);
  if (requiredBytes > MAX_HEADER_BYTES) {
    throw new Error('COG header exceeds maximum allowed size');
  }
  if (requiredBytes > headerResult.buffer.byteLength) {
    headerResult = await fetchRangeBytes(url, 0, requiredBytes - 1, fetchImpl);
    if (headerResult.status === 404) {
      return { ...headerResult, headerCacheHit: false };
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

  return { ...headerResult, headerCacheHit: false };
}

interface MercatorRect {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function pointToRectMinDistSq(px: number, py: number, rect: MercatorRect): number {
  const dx = px < rect.minX ? rect.minX - px : px > rect.maxX ? px - rect.maxX : 0;
  const dy = py < rect.minY ? rect.minY - py : py > rect.maxY ? py - rect.maxY : 0;
  return dx * dx + dy * dy;
}

function sortUniqueCoords(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const unique: number[] = [];
  for (const v of sorted) {
    const prev = unique[unique.length - 1];
    if (prev === undefined || v - prev > 1e-6) {
      unique.push(v);
    }
  }
  return unique;
}

/**
 * Computes the exact maximum radius of a Mercator circle centered at
 * `centerMerc` (capped at `mercRadius`) that lies completely within the union
 * of `rects`. Partitions `[centerMerc ± mercRadius]` by the rectangle edges
 * (at most 9×9 cells for <=4 quadkeys) so L-shaped coastal 3-of-4 corners
 * never over-report coverage. Bridges <= `seamToleranceMerc` interior slits
 * caused by sub-pixel tiepoint rounding between touching loaded quadkeys
 * without inflating outer edges.
 */
function computeUnionInscribedRadiusMerc(
  centerMerc: { x: number; y: number },
  mercRadius: number,
  rects: MercatorRect[],
  seamToleranceMerc: number
): number {
  if (rects.length === 0 || mercRadius <= 0) return 0;

  const boxMinX = centerMerc.x - mercRadius;
  const boxMaxX = centerMerc.x + mercRadius;
  const boxMinY = centerMerc.y - mercRadius;
  const boxMaxY = centerMerc.y + mercRadius;

  const clipped: MercatorRect[] = [];
  for (const r of rects) {
    const minX = Math.max(boxMinX, r.minX);
    const maxX = Math.min(boxMaxX, r.maxX);
    const minY = Math.max(boxMinY, r.minY);
    const maxY = Math.min(boxMaxY, r.maxY);
    if (maxX > minX && maxY > minY) {
      clipped.push({ minX, maxX, minY, maxY });
    }
  }
  if (clipped.length === 0) return 0;

  const rawXs: number[] = [boxMinX, boxMaxX];
  const rawYs: number[] = [boxMinY, boxMaxY];
  for (const r of clipped) {
    rawXs.push(r.minX, r.maxX);
    rawYs.push(r.minY, r.maxY);
  }
  const xs = sortUniqueCoords(rawXs);
  const ys = sortUniqueCoords(rawYs);

  let minUncoveredDistSq = mercRadius * mercRadius;

  for (let yi = 0; yi < ys.length - 1; yi += 1) {
    const y0 = ys[yi] ?? 0;
    const y1 = ys[yi + 1] ?? 0;
    const cellH = y1 - y0;
    if (cellH <= 0) continue;
    const midY = (y0 + y1) / 2;

    for (let xi = 0; xi < xs.length - 1; xi += 1) {
      const x0 = xs[xi] ?? 0;
      const x1 = xs[xi + 1] ?? 0;
      const cellW = x1 - x0;
      if (cellW <= 0) continue;
      const midX = (x0 + x1) / 2;

      const cellRect: MercatorRect = { minX: x0, maxX: x1, minY: y0, maxY: y1 };
      const distSq = pointToRectMinDistSq(centerMerc.x, centerMerc.y, cellRect);
      if (distSq >= minUncoveredDistSq) continue;

      let covered = false;
      for (const r of clipped) {
        if (midX >= r.minX && midX <= r.maxX && midY >= r.minY && midY <= r.maxY) {
          covered = true;
          break;
        }
      }
      if (covered) continue;

      // Bridge sub-pixel rounding slits strictly between two touching loaded rects.
      if (seamToleranceMerc > 0 && cellW <= seamToleranceMerc) {
        const hasLeft = clipped.some(
          (r) => Math.abs(r.maxX - x0) <= 1e-4 && midY >= r.minY && midY <= r.maxY
        );
        const hasRight = clipped.some(
          (r) => Math.abs(r.minX - x1) <= 1e-4 && midY >= r.minY && midY <= r.maxY
        );
        if (hasLeft && hasRight) continue;
      }
      if (seamToleranceMerc > 0 && cellH <= seamToleranceMerc) {
        const hasBottom = clipped.some(
          (r) => Math.abs(r.maxY - y0) <= 1e-4 && midX >= r.minX && midX <= r.maxX
        );
        const hasTop = clipped.some(
          (r) => Math.abs(r.minY - y1) <= 1e-4 && midX >= r.minX && midX <= r.maxX
        );
        if (hasBottom && hasTop) continue;
      }

      minUncoveredDistSq = distSq;
    }
  }

  return Math.sqrt(Math.max(0, minUncoveredDistSq));
}

interface LoadedQuadKey {
  ref: QuadKeyTileRef;
  url: string;
  level: CogLevel;
  effectiveTieX: number;
  worldColFloat: number;
  worldRowFloat: number;
}

interface PlannedWindow {
  loaded: LoadedQuadKey;
  rawOriginCol: number;
  rawWidth: number;
  rawOriginRow: number;
  rawHeight: number;
  startTileX: number;
  endTileX: number;
  startTileY: number;
  endTileY: number;
  tileCount: number;
  selectedTiles: SelectedTile[];
}

function buildPlannedWindow(loaded: LoadedQuadKey, planMercRadius: number): PlannedWindow | null {
  const { level, worldColFloat, worldRowFloat } = loaded;
  const colRadius = Math.ceil(planMercRadius / level.scaleX);
  const rowRadius = Math.ceil(planMercRadius / level.scaleY);

  const rawMinCol = Math.floor(worldColFloat - colRadius);
  const rawMaxCol = Math.ceil(worldColFloat + colRadius);
  const rawMinRow = Math.floor(worldRowFloat - rowRadius);
  const rawMaxRow = Math.ceil(worldRowFloat + rowRadius);

  if (rawMaxCol < 0 || rawMinCol >= level.width || rawMaxRow < 0 || rawMinRow >= level.height) {
    return null;
  }

  const winX = clampCenteredWindow(rawMinCol, rawMaxCol, worldColFloat, MAX_RASTER_DIM, level.width);
  const winY = clampCenteredWindow(rawMinRow, rawMaxRow, worldRowFloat, MAX_RASTER_DIM, level.height);

  const startTileX = Math.floor(winX.origin / level.tileWidth);
  const endTileX = Math.floor((winX.origin + winX.size - 1) / level.tileWidth);
  const startTileY = Math.floor(winY.origin / level.tileHeight);
  const endTileY = Math.floor((winY.origin + winY.size - 1) / level.tileHeight);
  const tileCount = (endTileX - startTileX + 1) * (endTileY - startTileY + 1);

  return {
    loaded,
    rawOriginCol: winX.origin,
    rawWidth: winX.size,
    rawOriginRow: winY.origin,
    rawHeight: winY.size,
    startTileX,
    endTileX,
    startTileY,
    endTileY,
    tileCount,
    selectedTiles: [],
  };
}

function pickPreferredError(errors: unknown[]): Error {
  let firstError: Error | null = null;
  for (const err of errors) {
    const normalized = err instanceof Error ? err : new Error(String(err));
    if (normalized.name === 'TimeoutError') {
      return normalized;
    }
    if (!firstError) {
      firstError = normalized;
    }
  }
  return firstError ?? new Error('CHMv2 lookup failed');
}

function collectSelectedTiles(plan: PlannedWindow): SelectedTile[] {
  const { level } = plan.loaded;
  const selectedTiles: SelectedTile[] = [];
  for (let ty = plan.startTileY; ty <= plan.endTileY; ty += 1) {
    for (let tx = plan.startTileX; tx <= plan.endTileX; tx += 1) {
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
  return selectedTiles;
}

async function fetchAndExtractQuadKeyWindow(
  plan: PlannedWindow,
  center: Coords,
  clampedRadius: number,
  fetchImpl: typeof fetch
): Promise<{ candidates: TreeCandidate[]; rect: MercatorRect; scale: number }> {
  const { level, effectiveTieX, url } = plan.loaded;
  const merged = new Uint8Array(plan.rawWidth * plan.rawHeight);
  const rangeRuns = coalesceTileRanges(plan.selectedTiles);

  await Promise.all(
    rangeRuns.map(async (run) => {
      const runRes = await fetchRangeBytes(url, run.start, run.endInclusive, fetchImpl);
      if (runRes.status === 404) {
        throw new Error('COG tile data range returned HTTP 404');
      }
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
          const overlapMinX = Math.max(plan.rawOriginCol, tileOriginX);
          const overlapMaxX = Math.min(plan.rawOriginCol + plan.rawWidth, tileOriginX + level.tileWidth);
          const overlapMinY = Math.max(plan.rawOriginRow, tileOriginY);
          const overlapMaxY = Math.min(plan.rawOriginRow + plan.rawHeight, tileOriginY + level.tileHeight);

          const copyW = overlapMaxX - overlapMinX;
          const copyH = overlapMaxY - overlapMinY;
          if (copyW <= 0 || copyH <= 0) return;

          const srcStartX = overlapMinX - tileOriginX;
          const srcStartY = overlapMinY - tileOriginY;
          const dstStartX = overlapMinX - plan.rawOriginCol;
          const dstStartY = overlapMinY - plan.rawOriginRow;

          for (let r = 0; r < copyH; r += 1) {
            const srcStart = (srcStartY + r) * level.tileWidth + srcStartX;
            const dstStart = (dstStartY + r) * plan.rawWidth + dstStartX;
            merged.set(decoded.subarray(srcStart, srcStart + copyW), dstStart);
          }
        })
      );
    })
  );

  const originMercatorX = effectiveTieX + (plan.rawOriginCol - level.tieI) * level.scaleX;
  const originMercatorY = level.tieY - (plan.rawOriginRow - level.tieJ) * level.scaleY;

  const candidates = extractCanopyTreesFromRaster(
    merged,
    plan.rawWidth,
    plan.rawHeight,
    originMercatorX,
    originMercatorY,
    level.scaleX,
    level.scaleY,
    center,
    clampedRadius,
    { minClusterPixels: level.isOverview ? 2 : 4 }
  );

  const rect: MercatorRect = {
    minX: originMercatorX,
    maxX: originMercatorX + plan.rawWidth * level.scaleX,
    minY: originMercatorY - plan.rawHeight * level.scaleY,
    maxY: originMercatorY,
  };

  return { candidates, rect, scale: Math.max(level.scaleX, level.scaleY) };
}

export async function fetchChmTrees(
  center: Coords,
  radiusMeters: number,
  fetchImpl: typeof fetch = fetch,
  cacheOptions?: ChmHeaderCacheOptions
): Promise<ChmFetchResult> {
  const clampedRadius = Math.max(100, Math.min(1500, radiusMeters));
  const quadKeyRefs = coordsToQuadKeysInRadius(center, clampedRadius, 10);
  const validatedRefs = quadKeyRefs.map((ref) => ({
    ref,
    url: buildAllowedChmUrl(ref.quadKey),
  }));

  const stats: ChmFetchStats = {
    quadkeysQueried: validatedRefs.length,
    quadkeysFound: 0,
    headerCacheHits: 0,
    headerCacheMisses: 0,
    usedOverview: false,
  };

  const centerMerc = wgs84ToMercator(center);
  const mercRadius = groundMetersToMercatorMeters(clampedRadius, center.lat);

  const headerOutcomes = await Promise.allSettled(
    validatedRefs.map(({ ref, url }) =>
      loadCogHeaderBuffer(ref.quadKey, url, fetchImpl, cacheOptions)
    )
  );

  const loadedQuadKeys: LoadedQuadKey[] = [];
  const errors: unknown[] = [];

  for (let i = 0; i < headerOutcomes.length; i += 1) {
    const outcome = headerOutcomes[i];
    const target = validatedRefs[i];
    if (!outcome || !target) continue;

    if (outcome.status === 'rejected') {
      errors.push(outcome.reason);
      continue;
    }

    if (outcome.value.headerCacheHit) {
      stats.headerCacheHits += 1;
    } else {
      stats.headerCacheMisses += 1;
    }

    if (outcome.value.status === 404) {
      continue;
    }

    try {
      const levels = parseCogLevels(outcome.value.buffer);
      const level = selectCogLevel(levels, mercRadius);
      const effectiveTieX = level.tieX + target.ref.mercatorXOffset;
      const worldColFloat = (centerMerc.x - effectiveTieX) / level.scaleX + level.tieI;
      const worldRowFloat = (level.tieY - centerMerc.y) / level.scaleY + level.tieJ;
      if (level.isOverview) {
        stats.usedOverview = true;
      }
      loadedQuadKeys.push({
        ref: target.ref,
        url: target.url,
        level,
        effectiveTieX,
        worldColFloat,
        worldRowFloat,
      });
    } catch (err) {
      errors.push(err);
    }
  }

  stats.quadkeysFound = loadedQuadKeys.length;

  if (loadedQuadKeys.length === 0) {
    if (errors.length > 0) {
      throw pickPreferredError(errors);
    }
    return { candidates: [], tileFound: false, effectiveRadiusMeters: 0, stats };
  }

  // Shrink a single shared Mercator radius across all overlapping quadkeys so
  // seam edges stay aligned while enforcing both per-quadkey (9) and total (12) tile caps.
  let planMercRadius = mercRadius;
  let activePlans: PlannedWindow[] = [];

  for (let attempt = 0; attempt < 24; attempt += 1) {
    const candidatePlans: PlannedWindow[] = [];
    let totalTiles = 0;
    let exceedsPerQuadkey = false;

    for (const loaded of loadedQuadKeys) {
      const plan = buildPlannedWindow(loaded, planMercRadius);
      if (!plan) continue;
      candidatePlans.push(plan);
      totalTiles += plan.tileCount;
      if (plan.tileCount > MAX_TILES_PER_QUADKEY) {
        exceedsPerQuadkey = true;
      }
    }

    activePlans = candidatePlans;
    if (!exceedsPerQuadkey && totalTiles <= MAX_TOTAL_TILES_PER_REQUEST) {
      break;
    }
    planMercRadius *= 0.85;
  }

  // If shrinking alone cannot satisfy the shared tile cap (e.g., 4-way corner with tiny tiles),
  // drop lowest-priority non-primary quadkeys while keeping the primary quadkey intact.
  let totalPlannedTiles = activePlans.reduce((sum, p) => sum + p.tileCount, 0);
  while (activePlans.length > 1 && totalPlannedTiles > MAX_TOTAL_TILES_PER_REQUEST) {
    const dropped = activePlans.pop();
    if (dropped) {
      totalPlannedTiles -= dropped.tileCount;
    }
  }

  if (activePlans.length === 0) {
    if (errors.length > 0) {
      throw pickPreferredError(errors);
    }
    return { candidates: [], tileFound: true, effectiveRadiusMeters: 0, stats };
  }

  const fetchablePlans: PlannedWindow[] = [];
  for (const plan of activePlans) {
    try {
      plan.selectedTiles = collectSelectedTiles(plan);
      fetchablePlans.push(plan);
    } catch (err) {
      errors.push(err);
    }
  }

  const fetchOutcomes = await Promise.allSettled(
    fetchablePlans.map((plan) => fetchAndExtractQuadKeyWindow(plan, center, clampedRadius, fetchImpl))
  );

  const succeeded: Array<{ candidates: TreeCandidate[]; rect: MercatorRect; scale: number }> = [];
  for (const outcome of fetchOutcomes) {
    if (outcome.status === 'rejected') {
      errors.push(outcome.reason);
      continue;
    }
    succeeded.push(outcome.value);
  }

  if (succeeded.length === 0) {
    if (errors.length > 0) {
      throw pickPreferredError(errors);
    }
    return { candidates: [], tileFound: true, effectiveRadiusMeters: 0, stats };
  }

  let candidates: TreeCandidate[];
  if (succeeded.length === 1) {
    candidates = succeeded[0]?.candidates ?? [];
  } else {
    const mergedCandidates: TreeCandidate[] = [];
    for (const item of succeeded) {
      for (const candidate of item.candidates) {
        mergedCandidates.push(candidate);
      }
    }
    candidates = mergeAndThinTreeCandidates(
      mergedCandidates,
      center,
      clampedRadius,
      MAX_MERGED_CANDIDATES
    );
  }

  if (candidates.length === 0 && errors.length > 0) {
    throw pickPreferredError(errors);
  }

  const maxScale = succeeded.reduce((acc, s) => Math.max(acc, s.scale), 0);
  const coveredRadiusMerc = computeUnionInscribedRadiusMerc(
    centerMerc,
    mercRadius,
    succeeded.map((s) => s.rect),
    succeeded.length > 1 ? maxScale : 0
  );
  const effectiveRadiusMeters = Math.round(
    Math.min(clampedRadius, Math.max(0, mercatorMetersToGroundMeters(coveredRadiusMerc, center.lat)))
  );

  return {
    candidates,
    tileFound: true,
    effectiveRadiusMeters: Math.max(effectiveRadiusMeters, candidates.length > 0 ? 100 : 0),
    stats,
  };
}
