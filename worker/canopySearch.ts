import { haversineDistanceMeters } from '../src/geo/geodesic.ts';
import {
  groundMetersToMercatorMeters,
  mercatorMetersToGroundMeters,
  mercatorToWgs84,
  wgs84ToMercator,
} from '../src/geo/mercator.ts';
import type { Coords, TreeCandidate } from '../src/geo/types.ts';

const MIN_CANOPY_HEIGHT_METERS = 3;
const MIN_CLUSTER_PIXELS = 4;
const NODATA_VALUE = 255;
const DEDUP_CELL_METERS = 20;
const MAX_CANDIDATES = 400;

interface PixelSample {
  col: number;
  row: number;
  heightMeters: number;
  distSqPx: number;
}

function isCanopyPixel(value: number): boolean {
  return value >= MIN_CANOPY_HEIGHT_METERS && value !== NODATA_VALUE;
}

/**
 * Extracts validated tree/canopy candidates from a Web Mercator uint8 canopy
 * height raster window. Applies:
 *   1. Height threshold (>= 3 m, excluding nodata 255)
 *   2. 4-connected cluster filter (>= 4 pixels) to remove single-pixel noise
 *   3. Fast Mercator-space circle pre-filter + 20 m ground-meter cell bucketing
 *      so dense forests cover the full ~450 m privacy cell without starving
 *      users standing away from the grid center or blowing Worker CPU budgets.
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
  maxRadiusMeters: number
): TreeCandidate[] {
  if (width <= 0 || height <= 0 || raster.length < width * height) {
    return [];
  }
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) {
    return [];
  }

  const visited = new Uint8Array(width * height);
  const centerMerc = wgs84ToMercator(searchCenter);
  const centerCol = (centerMerc.x - originMercatorX) / scaleX;
  const centerRow = (originMercatorY - centerMerc.y) / scaleY;
  const mercRadius = groundMetersToMercatorMeters(maxRadiusMeters, searchCenter.lat);
  const mercRadiusWithMargin = mercRadius * 1.05;
  const maxMercDistSq = mercRadiusWithMargin * mercRadiusWithMargin;

  const dedupStepPxX = Math.max(
    1,
    Math.round(
      DEDUP_CELL_METERS / Math.max(0.05, mercatorMetersToGroundMeters(scaleX, searchCenter.lat))
    )
  );
  const dedupStepPxY = Math.max(
    1,
    Math.round(
      DEDUP_CELL_METERS / Math.max(0.05, mercatorMetersToGroundMeters(scaleY, searchCenter.lat))
    )
  );

  // Map deduplicated ground cell -> best (closest-to-cell-center, tallest tiebreak) valid pixel
  const cellRepresentatives = new Map<string, PixelSample>();
  const queue = new Int32Array(width * height);

  for (let startRow = 0; startRow < height; startRow += 1) {
    const rowOffset = startRow * width;
    for (let startCol = 0; startCol < width; startCol += 1) {
      const startIdx = rowOffset + startCol;
      if (visited[startIdx] !== 0) continue;
      if (!isCanopyPixel(raster[startIdx] ?? 0)) continue;

      let head = 0;
      let tail = 0;
      visited[startIdx] = 1;
      queue[tail++] = startIdx;

      while (head < tail) {
        const idx = queue[head++] ?? 0;
        const r = Math.floor(idx / width);
        const c = idx - r * width;

        if (r > 0) {
          const up = idx - width;
          if (visited[up] === 0 && isCanopyPixel(raster[up] ?? 0)) {
            visited[up] = 1;
            queue[tail++] = up;
          }
        }
        if (r + 1 < height) {
          const down = idx + width;
          if (visited[down] === 0 && isCanopyPixel(raster[down] ?? 0)) {
            visited[down] = 1;
            queue[tail++] = down;
          }
        }
        if (c > 0) {
          const left = idx - 1;
          if (visited[left] === 0 && isCanopyPixel(raster[left] ?? 0)) {
            visited[left] = 1;
            queue[tail++] = left;
          }
        }
        if (c + 1 < width) {
          const right = idx + 1;
          if (visited[right] === 0 && isCanopyPixel(raster[right] ?? 0)) {
            visited[right] = 1;
            queue[tail++] = right;
          }
        }
      }

      if (tail < MIN_CLUSTER_PIXELS) {
        continue;
      }

      for (let i = 0; i < tail; i += 1) {
        const idx = queue[i] ?? 0;
        const row = Math.floor(idx / width);
        const col = idx - row * width;

        const dxMerc = (col + 0.5 - centerCol) * scaleX;
        const dyMerc = (row + 0.5 - centerRow) * scaleY;
        const distMercSq = dxMerc * dxMerc + dyMerc * dyMerc;
        if (distMercSq > maxMercDistSq) {
          continue;
        }

        const pxHeight = raster[idx] ?? 0;
        const bucketKey = `${Math.floor(col / dedupStepPxX)}:${Math.floor(row / dedupStepPxY)}`;
        const existing = cellRepresentatives.get(bucketKey);
        if (
          !existing ||
          pxHeight > existing.heightMeters ||
          (pxHeight === existing.heightMeters && distMercSq < existing.distSqPx)
        ) {
          cellRepresentatives.set(bucketKey, {
            col,
            row,
            heightMeters: pxHeight,
            distSqPx: distMercSq,
          });
        }
      }
    }
  }

  // Convert only deduplicated cell representatives to WGS84 and filter by exact geodesic distance
  const verified: Array<{ sample: PixelSample; coords: Coords; distanceMeters: number }> = [];
  for (const sample of cellRepresentatives.values()) {
    const mercX = originMercatorX + (sample.col + 0.5) * scaleX;
    const mercY = originMercatorY - (sample.row + 0.5) * scaleY;
    const coords = mercatorToWgs84({ x: mercX, y: mercY });
    const distanceMeters = haversineDistanceMeters(searchCenter, coords);
    if (distanceMeters <= maxRadiusMeters) {
      verified.push({ sample, coords, distanceMeters });
    }
  }

  verified.sort((a, b) => a.distanceMeters - b.distanceMeters);

  return verified.slice(0, MAX_CANDIDATES).map(({ sample, coords }) => {
    const idLat = coords.lat.toFixed(6);
    const idLon = coords.lon.toFixed(6);
    return {
      id: `chmv2:${idLat},${idLon}`,
      coords: {
        lat: Number(idLat),
        lon: Number(idLon),
      },
      heightMeters: sample.heightMeters,
      source: 'chmv2' as const,
    };
  });
}
