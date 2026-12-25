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
const INITIAL_HEADER_BYTES = 36_864;
const MAX_HEADER_BYTES = 131_072;
const MAX_COMPRESSED_TILE_BYTES = 524_288;
const MAX_RASTER_DIM = 1024;
const UPSTREAM_TIMEOUT_MS = 9_000;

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

export interface ChmFetchResult {
  candidates: TreeCandidate[];
  tileFound: boolean;
  effectiveRadiusMeters: number;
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

function parseIfdEntries(view: DataView): {
  littleEndian: boolean;
  isBigTiff: boolean;
  entries: RawIfdEntry[];
  requiredHeaderBytes: number;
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

  const entries: RawIfdEntry[] = [];
  let requiredHeaderBytes = 0;

  if (!isBigTiff) {
    const ifdOffset = readUint32(view, 4, littleEndian);
    if (ifdOffset + 2 > view.byteLength) {
      throw new Error('TIFF IFD0 offset extends beyond fetched header');
    }
    const entryCount = readUint16(view, ifdOffset, littleEndian);
    if (entryCount > 256) {
      throw new Error('TIFF IFD0 entry count exceeds limit');
    }
    const tableEnd = ifdOffset + 2 + entryCount * 12;
    if (tableEnd > view.byteLength) {
      throw new Error('TIFF IFD0 entries extend beyond fetched header');
    }
    requiredHeaderBytes = tableEnd;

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
  } else {
    if (view.byteLength < 16) {
      throw new Error('BigTIFF header too short');
    }
    const offsetSize = readUint16(view, 4, littleEndian);
    if (offsetSize !== 8) {
      throw new Error(`Unsupported BigTIFF offset size: ${String(offsetSize)}`);
    }
    const ifdOffset = readUint64AsNumber(view, 8, littleEndian);
    if (ifdOffset + 8 > view.byteLength) {
      throw new Error('BigTIFF IFD0 offset extends beyond fetched header');
    }
    const entryCount = readUint64AsNumber(view, ifdOffset, littleEndian);
    if (entryCount > 256) {
      throw new Error('BigTIFF IFD0 entry count exceeds limit');
    }
    const tableEnd = ifdOffset + 8 + entryCount * 20;
    if (tableEnd > view.byteLength) {
      throw new Error('BigTIFF IFD0 entries extend beyond fetched header');
    }
    requiredHeaderBytes = tableEnd;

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
  }

  return { littleEndian, isBigTiff, entries, requiredHeaderBytes };
}

function getRequiredHeaderLength(buffer: ArrayBuffer): number {
  const { requiredHeaderBytes } = parseIfdEntries(new DataView(buffer));
  return requiredHeaderBytes;
}

export function parseCogMetadata(buffer: ArrayBuffer): CogMetadata {
  const view = new DataView(buffer);
  const { littleEndian, isBigTiff, entries } = parseIfdEntries(view);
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

  const pixelScale = readArray(33550);
  const tiepoint = readArray(33922);
  if (pixelScale.length < 2 || tiepoint.length < 6) {
    throw new Error('Missing GeoTIFF ModelPixelScale or ModelTiepoint');
  }

  const scaleX = pixelScale[0] ?? 0;
  const scaleY = pixelScale[1] ?? 0;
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
    tieI: tiepoint[0] ?? 0,
    tieJ: tiepoint[1] ?? 0,
    tieX: tiepoint[3] ?? 0,
    tieY: tiepoint[4] ?? 0,
  };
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

export async function fetchChmTrees(
  center: Coords,
  radiusMeters: number,
  fetchImpl: typeof fetch = fetch
): Promise<ChmFetchResult> {
  const clampedRadius = Math.max(100, Math.min(1500, radiusMeters));
  const quadKey = coordsToQuadKey(center, 10);
  const url = buildAllowedChmUrl(quadKey);

  let headerResult = await fetchRangeBytes(url, 0, INITIAL_HEADER_BYTES - 1, fetchImpl);
  if (headerResult.status === 404) {
    return { candidates: [], tileFound: false, effectiveRadiusMeters: 0 };
  }

  const requiredBytes = getRequiredHeaderLength(headerResult.buffer);
  if (requiredBytes > MAX_HEADER_BYTES) {
    throw new Error('COG header exceeds maximum allowed size');
  }
  if (requiredBytes > headerResult.buffer.byteLength) {
    headerResult = await fetchRangeBytes(url, 0, requiredBytes - 1, fetchImpl);
    if (headerResult.status === 404) {
      return { candidates: [], tileFound: false, effectiveRadiusMeters: 0 };
    }
  }

  const meta = parseCogMetadata(headerResult.buffer);
  const centerMerc = wgs84ToMercator(center);
  const mercRadius = groundMetersToMercatorMeters(clampedRadius, center.lat);

  const worldColFloat = (centerMerc.x - meta.tieX) / meta.scaleX + meta.tieI;
  const worldRowFloat = (meta.tieY - centerMerc.y) / meta.scaleY + meta.tieJ;
  const colRadius = Math.ceil(mercRadius / meta.scaleX);
  const rowRadius = Math.ceil(mercRadius / meta.scaleY);

  const minCol = Math.max(0, Math.floor(worldColFloat - colRadius));
  const maxCol = Math.min(meta.width - 1, Math.ceil(worldColFloat + colRadius));
  const minRow = Math.max(0, Math.floor(worldRowFloat - rowRadius));
  const maxRow = Math.min(meta.height - 1, Math.ceil(worldRowFloat + rowRadius));

  if (minCol > maxCol || minRow > maxRow) {
    return { candidates: [], tileFound: true, effectiveRadiusMeters: 0 };
  }

  // Always select a contiguous tile span (up to 2x2) centered on the user's sub-tile
  // position so no fetched tile is ever silently clipped by MAX_RASTER_DIM.
  const maxTilesX = Math.max(1, Math.floor(MAX_RASTER_DIM / meta.tileWidth));
  const maxTilesY = Math.max(1, Math.floor(MAX_RASTER_DIM / meta.tileHeight));
  const spanX = Math.min(
    maxTilesX,
    Math.min(meta.tilesAcross, Math.floor(maxCol / meta.tileWidth) - Math.floor(minCol / meta.tileWidth) + 1)
  );
  const spanY = Math.min(
    maxTilesY,
    Math.min(meta.tilesDown, Math.floor(maxRow / meta.tileHeight) - Math.floor(minRow / meta.tileHeight) + 1)
  );

  const centerTileX = worldColFloat / meta.tileWidth;
  const centerTileY = worldRowFloat / meta.tileHeight;

  const startTileX = Math.max(
    0,
    Math.min(meta.tilesAcross - spanX, Math.floor(centerTileX - spanX / 2 + 0.5))
  );
  const startTileY = Math.max(
    0,
    Math.min(meta.tilesDown - spanY, Math.floor(centerTileY - spanY / 2 + 0.5))
  );

  const selectedTiles: Array<{ tx: number; ty: number }> = [];
  for (let ty = startTileY; ty < startTileY + spanY; ty += 1) {
    for (let tx = startTileX; tx < startTileX + spanX; tx += 1) {
      selectedTiles.push({ tx, ty });
    }
  }

  const rawOriginCol = startTileX * meta.tileWidth;
  const rawOriginRow = startTileY * meta.tileHeight;
  const rawWidth = Math.min(MAX_RASTER_DIM, spanX * meta.tileWidth);
  const rawHeight = Math.min(MAX_RASTER_DIM, spanY * meta.tileHeight);

  // Honest effective radius guaranteed within the contiguous tile window
  const leftDistMerc = Math.max(0, (worldColFloat - rawOriginCol) * meta.scaleX);
  const rightDistMerc = Math.max(0, (rawOriginCol + rawWidth - worldColFloat) * meta.scaleX);
  const topDistMerc = Math.max(0, (worldRowFloat - rawOriginRow) * meta.scaleY);
  const bottomDistMerc = Math.max(0, (rawOriginRow + rawHeight - worldRowFloat) * meta.scaleY);
  const minWindowHalfMerc = Math.min(leftDistMerc, rightDistMerc, topDistMerc, bottomDistMerc);
  const effectiveRadiusMeters = Math.round(
    Math.min(clampedRadius, Math.max(0, mercatorMetersToGroundMeters(minWindowHalfMerc, center.lat)))
  );

  const merged = new Uint8Array(rawWidth * rawHeight);

  await Promise.all(
    selectedTiles.map(async ({ tx, ty }) => {
      const tileIndex = ty * meta.tilesAcross + tx;
      const byteOffset = meta.tileOffsets[tileIndex] ?? 0;
      const byteCount = meta.tileByteCounts[tileIndex] ?? 0;
      if (byteOffset <= 0 || byteCount <= 0) return;
      if (byteCount > MAX_COMPRESSED_TILE_BYTES) {
        throw new Error('COG tile exceeds maximum allowed compressed size');
      }

      const tileRes = await fetchRangeBytes(url, byteOffset, byteOffset + byteCount - 1, fetchImpl);
      if (tileRes.status === 404) return;

      const decoded = await decompressTileBytes(
        new Uint8Array(tileRes.buffer),
        meta.compression,
        meta.predictor,
        meta.tileWidth,
        meta.tileHeight
      );

      const destStartX = tx * meta.tileWidth - rawOriginCol;
      const destStartY = ty * meta.tileHeight - rawOriginRow;
      if (destStartX < 0 || destStartY < 0 || destStartX >= rawWidth || destStartY >= rawHeight) {
        return;
      }

      const copyW = Math.min(meta.tileWidth, rawWidth - destStartX);
      const copyH = Math.min(meta.tileHeight, rawHeight - destStartY);
      for (let r = 0; r < copyH; r += 1) {
        const srcStart = r * meta.tileWidth;
        const dstStart = (destStartY + r) * rawWidth + destStartX;
        merged.set(decoded.subarray(srcStart, srcStart + copyW), dstStart);
      }
    })
  );

  const originMercatorX = meta.tieX + (rawOriginCol - meta.tieI) * meta.scaleX;
  const originMercatorY = meta.tieY - (rawOriginRow - meta.tieJ) * meta.scaleY;

  const candidates = extractCanopyTreesFromRaster(
    merged,
    rawWidth,
    rawHeight,
    originMercatorX,
    originMercatorY,
    meta.scaleX,
    meta.scaleY,
    center,
    clampedRadius
  );

  return {
    candidates,
    tileFound: true,
    effectiveRadiusMeters: Math.max(effectiveRadiusMeters, candidates.length > 0 ? 100 : 0),
  };
}
