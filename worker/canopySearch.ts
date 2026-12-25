import { haversineDistanceMeters, isValidCoords } from '../src/geo/geodesic.ts';
import {
  groundMetersToMercatorMeters,
  mercatorMetersToGroundMeters,
  mercatorToWgs84,
  wgs84ToMercator,
} from '../src/geo/mercator.ts';
import type { Coords, TreeCandidate } from '../src/geo/types.ts';

const HALF_WORLD_MERCATOR = Math.PI * 6_378_137;
const WORLD_MERCATOR = 2 * HALF_WORLD_MERCATOR;
const MIN_CANOPY_HEIGHT_METERS = 3;
const MIN_CLUSTER_PIXELS = 4;
const NODATA_VALUE = 255;
const BASE_DEDUP_CELL_METERS = 10;
const MAX_CANDIDATES = 500;

export interface CanopyExtractOptions {
  minClusterPixels?: number;
}

function isCanopyPixel(value: number): boolean {
  return value >= MIN_CANOPY_HEIGHT_METERS && value !== NODATA_VALUE;
}

/**
 * Zero-allocation 4-connected cluster test checking whether the pixel at
 * (row, col) belongs to a canopy component of at least `minCluster` pixels.
 * Uses an O(1) immediate-neighbor fast path that resolves all interior forest
 * pixels and all `minCluster <= 2` pixels without running BFS.
 */
function hasMinClusterPixels(
  raster: Uint8Array,
  width: number,
  height: number,
  row: number,
  col: number,
  minCluster: number,
  miniQueue: Int32Array
): boolean {
  if (minCluster <= 1) return true;

  const idx = row * width + col;
  let neighbors = 0;
  let head = 0;
  let tail = 1;
  miniQueue[0] = idx;

  if (row > 0) {
    const up = idx - width;
    if (isCanopyPixel(raster[up] ?? 0)) {
      neighbors += 1;
      if (tail < minCluster) miniQueue[tail++] = up;
    }
  }
  if (row + 1 < height) {
    const down = idx + width;
    if (isCanopyPixel(raster[down] ?? 0)) {
      neighbors += 1;
      if (tail < minCluster) miniQueue[tail++] = down;
    }
  }
  if (col > 0) {
    const left = idx - 1;
    if (isCanopyPixel(raster[left] ?? 0)) {
      neighbors += 1;
      if (tail < minCluster) miniQueue[tail++] = left;
    }
  }
  if (col + 1 < width) {
    const right = idx + 1;
    if (isCanopyPixel(raster[right] ?? 0)) {
      neighbors += 1;
      if (tail < minCluster) miniQueue[tail++] = right;
    }
  }

  if (neighbors === 0) return false;
  if (neighbors + 1 >= minCluster) return true;

  head = 1;
  while (head < tail && tail < minCluster) {
    const cur = miniQueue[head++] ?? 0;
    const r = Math.floor(cur / width);
    const c = cur - r * width;

    const tryPush = (next: number) => {
      if (tail >= minCluster) return;
      if (!isCanopyPixel(raster[next] ?? 0)) return;
      for (let i = 0; i < tail; i += 1) {
        if (miniQueue[i] === next) return;
      }
      miniQueue[tail++] = next;
    };

    if (r > 0) tryPush(cur - width);
    if (r + 1 < height) tryPush(cur + width);
    if (c > 0) tryPush(cur - 1);
    if (c + 1 < width) tryPush(cur + 1);
  }

  return tail >= minCluster;
}

/**
 * Extracts validated tree/canopy candidates from a Web Mercator uint8 canopy
 * height raster window. Applies:
 *   1. Tight search-circle bounding box scan
 *   2. Height threshold (>= 3 m, excluding nodata 255)
 *   3. Fast O(1)-path 4-connected cluster filter (>= minClusterPixels)
 *   4. Flat typed-array spatial bucketing (10 m ground cells) with adaptive
 *      uniform thinning so dense forests cover the full search radius without
 *      starving users standing away from the grid center or blowing CPU budgets.
 */
export function extractCanopyTreesFromRaster(
  raster: Uint8Array,
  width: number,
  height: number,
  originMercatorX: number,
  originMercatorY: number,
  scaleX: number,
  scaleY: number,
  searchCenter: Coords,
  maxRadiusMeters: number,
  options?: CanopyExtractOptions
): TreeCandidate[] {
  if (width <= 0 || height <= 0 || raster.length < width * height) {
    return [];
  }
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) {
    return [];
  }

  const minCluster = Math.max(1, Math.round(options?.minClusterPixels ?? MIN_CLUSTER_PIXELS));
  const centerMerc = wgs84ToMercator(searchCenter);
  const centerCol = (centerMerc.x - originMercatorX) / scaleX;
  const centerRow = (originMercatorY - centerMerc.y) / scaleY;
  const mercRadius = groundMetersToMercatorMeters(maxRadiusMeters, searchCenter.lat);
  const mercRadiusWithMargin = mercRadius * 1.05;
  const maxMercDistSq = mercRadiusWithMargin * mercRadiusWithMargin;

  const colRadius = Math.ceil(mercRadiusWithMargin / scaleX);
  const rowRadius = Math.ceil(mercRadiusWithMargin / scaleY);
  const scanMinCol = Math.max(0, Math.floor(centerCol - colRadius));
  const scanMaxCol = Math.min(width - 1, Math.ceil(centerCol + colRadius));
  const scanMinRow = Math.max(0, Math.floor(centerRow - rowRadius));
  const scanMaxRow = Math.min(height - 1, Math.ceil(centerRow + rowRadius));

  if (scanMinCol > scanMaxCol || scanMinRow > scanMaxRow) {
    return [];
  }

  const dedupStepPxX = Math.max(
    1,
    Math.round(
      BASE_DEDUP_CELL_METERS / Math.max(0.05, mercatorMetersToGroundMeters(scaleX, searchCenter.lat))
    )
  );
  const dedupStepPxY = Math.max(
    1,
    Math.round(
      BASE_DEDUP_CELL_METERS / Math.max(0.05, mercatorMetersToGroundMeters(scaleY, searchCenter.lat))
    )
  );

  const bucketsX = Math.ceil(width / dedupStepPxX);
  const bucketsY = Math.ceil(height / dedupStepPxY);
  const numBuckets = bucketsX * bucketsY;

  const bucketHeight = new Uint8Array(numBuckets);
  const bucketCol = new Int32Array(numBuckets);
  const bucketRow = new Int32Array(numBuckets);
  const bucketDistSq = new Float64Array(numBuckets);
  const populated: number[] = [];
  const miniQueue = new Int32Array(Math.max(4, minCluster));

  for (let row = scanMinRow; row <= scanMaxRow; row += 1) {
    const dyMerc = (row + 0.5 - centerRow) * scaleY;
    const dyMercSq = dyMerc * dyMerc;
    if (dyMercSq > maxMercDistSq) continue;

    const rowOffset = row * width;
    const byOffset = Math.floor(row / dedupStepPxY) * bucketsX;

    for (let col = scanMinCol; col <= scanMaxCol; col += 1) {
      const pxHeight = raster[rowOffset + col] ?? 0;
      if (!isCanopyPixel(pxHeight)) continue;

      const dxMerc = (col + 0.5 - centerCol) * scaleX;
      const distMercSq = dxMerc * dxMerc + dyMercSq;
      if (distMercSq > maxMercDistSq) continue;

      const bx = Math.floor(col / dedupStepPxX);
      const bucketIdx = byOffset + bx;
      const existingHeight = bucketHeight[bucketIdx] ?? 0;

      // Fast skip before cluster BFS if this pixel cannot beat the bucket's current best
      if (
        existingHeight > 0 &&
        (pxHeight < existingHeight ||
          (pxHeight === existingHeight && distMercSq >= (bucketDistSq[bucketIdx] ?? Infinity)))
      ) {
        continue;
      }

      if (!hasMinClusterPixels(raster, width, height, row, col, minCluster, miniQueue)) {
        continue;
      }

      if (existingHeight === 0) {
        populated.push(bucketIdx);
      }
      bucketHeight[bucketIdx] = pxHeight;
      bucketCol[bucketIdx] = col;
      bucketRow[bucketIdx] = row;
      bucketDistSq[bucketIdx] = distMercSq;
    }
  }

  let survivors = populated;

  // Adaptively collapse populated buckets onto a coarser uniform grid when a
  // dense forest exceeds MAX_CANDIDATES so coverage stays uniform to the edge.
  if (survivors.length > MAX_CANDIDATES) {
    let stride = Math.ceil(Math.sqrt(survivors.length / MAX_CANDIDATES));
    while (survivors.length > MAX_CANDIDATES) {
      const coarseX = Math.ceil(bucketsX / stride);
      const coarseMap = new Map<number, number>();

      for (let i = 0; i < populated.length; i += 1) {
        const bIdx = populated[i] ?? 0;
        const by = Math.floor(bIdx / bucketsX);
        const bx = bIdx - by * bucketsX;
        const cIdx = Math.floor(by / stride) * coarseX + Math.floor(bx / stride);

        const prevIdx = coarseMap.get(cIdx);
        if (prevIdx === undefined) {
          coarseMap.set(cIdx, bIdx);
          continue;
        }
        const hCur = bucketHeight[bIdx] ?? 0;
        const hPrev = bucketHeight[prevIdx] ?? 0;
        if (
          hCur > hPrev ||
          (hCur === hPrev && (bucketDistSq[bIdx] ?? Infinity) < (bucketDistSq[prevIdx] ?? Infinity))
        ) {
          coarseMap.set(cIdx, bIdx);
        }
      }

      survivors = Array.from(coarseMap.values());
      if (survivors.length <= MAX_CANDIDATES) break;
      stride += 1;
    }
  }

  // Convert only surviving representatives to WGS84 and filter by exact geodesic distance
  const verified: Array<{
    col: number;
    row: number;
    heightMeters: number;
    coords: Coords;
    distanceMeters: number;
  }> = [];

  for (let i = 0; i < survivors.length; i += 1) {
    const bIdx = survivors[i] ?? 0;
    const col = bucketCol[bIdx] ?? 0;
    const row = bucketRow[bIdx] ?? 0;
    const heightMeters = bucketHeight[bIdx] ?? 0;
    const mercX = originMercatorX + (col + 0.5) * scaleX;
    const mercY = originMercatorY - (row + 0.5) * scaleY;
    const coords = mercatorToWgs84({ x: mercX, y: mercY });
    const distanceMeters = haversineDistanceMeters(searchCenter, coords);
    if (distanceMeters <= maxRadiusMeters) {
      verified.push({ col, row, heightMeters, coords, distanceMeters });
    }
  }

  verified.sort((a, b) => a.distanceMeters - b.distanceMeters);

  return verified.slice(0, MAX_CANDIDATES).map(({ heightMeters, coords }) => {
    const idLat = coords.lat.toFixed(6);
    const idLon = coords.lon.toFixed(6);
    return {
      id: `chmv2:${idLat},${idLon}`,
      coords: {
        lat: Number(idLat),
        lon: Number(idLon),
      },
      heightMeters,
      source: 'chmv2' as const,
    };
  });
}

function compareCandidatePriority(
  a: { candidate: TreeCandidate; distanceMeters: number },
  b: { candidate: TreeCandidate; distanceMeters: number }
): number {
  const hA = a.candidate.heightMeters ?? -1;
  const hB = b.candidate.heightMeters ?? -1;
  if (hA !== hB) return hB - hA;
  if (a.distanceMeters !== b.distanceMeters) return a.distanceMeters - b.distanceMeters;
  return a.candidate.id.localeCompare(b.candidate.id);
}

/**
 * Merges, validates, deduplicates (10 m ground grid), and uniformly thins
 * tree candidates around `searchCenter` with antimeridian-safe Mercator delta
 * wrapping. Used both for stitching multi-quadkey CHMv2 seams and for thinning
 * OSM Overpass fallback candidates so users near the privacy-cell edge are
 * never starved.
 */
export function mergeAndThinTreeCandidates(
  candidates: TreeCandidate[],
  searchCenter: Coords,
  maxRadiusMeters: number,
  maxCandidates = MAX_CANDIDATES
): TreeCandidate[] {
  if (candidates.length === 0 || maxCandidates <= 0 || !Number.isFinite(maxRadiusMeters)) {
    return [];
  }

  const centerMerc = wgs84ToMercator(searchCenter);
  const gridMap = new Map<
    string,
    { candidate: TreeCandidate; distanceMeters: number; gx: number; gy: number }
  >();

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (!candidate || !isValidCoords(candidate.coords)) continue;

    const distanceMeters = haversineDistanceMeters(searchCenter, candidate.coords);
    if (distanceMeters > maxRadiusMeters) continue;

    const merc = wgs84ToMercator(candidate.coords);
    let dxMerc = merc.x - centerMerc.x;
    if (dxMerc > HALF_WORLD_MERCATOR) dxMerc -= WORLD_MERCATOR;
    else if (dxMerc <= -HALF_WORLD_MERCATOR) dxMerc += WORLD_MERCATOR;
    const dyMerc = merc.y - centerMerc.y;

    const groundX = mercatorMetersToGroundMeters(dxMerc, searchCenter.lat);
    const groundY = mercatorMetersToGroundMeters(dyMerc, searchCenter.lat);
    const gx = Math.floor(groundX / BASE_DEDUP_CELL_METERS);
    const gy = Math.floor(groundY / BASE_DEDUP_CELL_METERS);
    const key = `${String(gx)},${String(gy)}`;

    const existing = gridMap.get(key);
    const item = { candidate, distanceMeters, gx, gy };
    if (!existing || compareCandidatePriority(item, existing) < 0) {
      gridMap.set(key, item);
    }
  }

  let survivors = Array.from(gridMap.values());

  if (survivors.length > maxCandidates) {
    const baseEntries = survivors;
    let stride = Math.ceil(Math.sqrt(baseEntries.length / maxCandidates));
    const maxAttempts = 64;
    for (let attempt = 0; attempt < maxAttempts && survivors.length > maxCandidates; attempt += 1) {
      const coarseMap = new Map<
        string,
        { candidate: TreeCandidate; distanceMeters: number; gx: number; gy: number }
      >();

      for (let i = 0; i < baseEntries.length; i += 1) {
        const item = baseEntries[i];
        if (!item) continue;
        const cx = Math.floor(item.gx / stride);
        const cy = Math.floor(item.gy / stride);
        const cKey = `${String(cx)},${String(cy)}`;

        const prev = coarseMap.get(cKey);
        if (!prev || compareCandidatePriority(item, prev) < 0) {
          coarseMap.set(cKey, item);
        }
      }

      const nextSurvivors = Array.from(coarseMap.values());
      if (nextSurvivors.length <= maxCandidates) {
        survivors = nextSurvivors;
        break;
      }
      if (nextSurvivors.length <= 4 && maxCandidates < 4) {
        survivors = nextSurvivors;
        break;
      }
      survivors = nextSurvivors;
      stride += 1;
    }
  }

  survivors.sort((a, b) => {
    if (a.distanceMeters !== b.distanceMeters) return a.distanceMeters - b.distanceMeters;
    return a.candidate.id.localeCompare(b.candidate.id);
  });

  return survivors.slice(0, maxCandidates).map((item) => item.candidate);
}
