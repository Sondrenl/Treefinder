import { assertValidCoords } from './geodesic.ts';
import type { Coords, MercatorPoint, PrivacyGridCell, QuadKeyTileRef } from './types.ts';

const EARTH_RADIUS_MERCATOR = 6_378_137;
const HALF_WORLD_MERCATOR = Math.PI * EARTH_RADIUS_MERCATOR;
const MAX_MERCATOR_LAT = 85.05112877980659;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const METERS_PER_LAT_DEGREE = 111_320;
const MIN_COS_LAT = 0.08;

function mercatorCosLat(lat: number): number {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  return Math.max(MIN_COS_LAT, Math.cos(clamped * DEG_TO_RAD));
}

export function wgs84ToMercator(coords: Coords): MercatorPoint {
  assertValidCoords(coords);
  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, coords.lat));
  const latRad = clampedLat * DEG_TO_RAD;
  const x = EARTH_RADIUS_MERCATOR * (coords.lon * DEG_TO_RAD);
  const y = EARTH_RADIUS_MERCATOR * Math.log(Math.tan(Math.PI / 4 + latRad / 2));
  return { x, y };
}

export function mercatorToWgs84(point: MercatorPoint): Coords {
  const lon = (point.x / EARTH_RADIUS_MERCATOR) * RAD_TO_DEG;
  const lat = (2 * Math.atan(Math.exp(point.y / EARTH_RADIUS_MERCATOR)) - Math.PI / 2) * RAD_TO_DEG;
  const wrappedLon = ((((lon + 180) % 360) + 360) % 360) - 180;
  return {
    lat: Math.max(-90, Math.min(90, lat)),
    lon: wrappedLon,
  };
}

export function groundMetersToMercatorMeters(groundMeters: number, lat: number): number {
  return groundMeters / mercatorCosLat(lat);
}

export function mercatorMetersToGroundMeters(mercatorMeters: number, lat: number): number {
  return mercatorMeters * mercatorCosLat(lat);
}

function tileXYToQuadKey(tileX: number, tileY: number, zoom: number): string {
  let quadKey = '';
  for (let i = zoom; i > 0; i -= 1) {
    let digit = 0;
    const mask = 1 << (i - 1);
    if ((tileX & mask) !== 0) digit += 1;
    if ((tileY & mask) !== 0) digit += 2;
    quadKey += String(digit);
  }
  return quadKey;
}

export function coordsToQuadKey(coords: Coords, zoom: number): string {
  assertValidCoords(coords);
  if (!Number.isInteger(zoom) || zoom < 1 || zoom > 23) {
    throw new RangeError(`Invalid quadkey zoom level: ${String(zoom)}`);
  }

  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, coords.lat));
  const point = wgs84ToMercator({ lat: clampedLat, lon: coords.lon });
  const worldSize = 2 * HALF_WORLD_MERCATOR;
  const n = 2 ** zoom;

  const tileX = Math.max(
    0,
    Math.min(n - 1, Math.floor(((point.x + HALF_WORLD_MERCATOR) / worldSize) * n))
  );
  const tileY = Math.max(
    0,
    Math.min(n - 1, Math.floor(((HALF_WORLD_MERCATOR - point.y) / worldSize) * n))
  );

  return tileXYToQuadKey(tileX, tileY, zoom);
}

/**
 * Returns all Web Mercator quadkeys overlapping a ground-meter search circle
 * around `center` at the given zoom level (default 10 for CHMv2). Wraps tileX
 * across the antimeridian with `mercatorXOffset` shifted to match `center`'s
 * continuous Mercator space, clamps tileY at Web Mercator limits, and orders
 * the center-containing primary quadkey first.
 */
export function coordsToQuadKeysInRadius(
  center: Coords,
  radiusMeters: number,
  zoom = 10
): QuadKeyTileRef[] {
  assertValidCoords(center);
  if (!Number.isInteger(zoom) || zoom < 1 || zoom > 23) {
    throw new RangeError(`Invalid quadkey zoom level: ${String(zoom)}`);
  }
  if (!Number.isFinite(radiusMeters) || radiusMeters < 0) {
    throw new RangeError(`Invalid quadkey search radius: ${String(radiusMeters)}`);
  }
  if (radiusMeters === 0) {
    return [{ quadKey: coordsToQuadKey(center, zoom), mercatorXOffset: 0 }];
  }

  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, center.lat));
  const point = wgs84ToMercator({ lat: clampedLat, lon: center.lon });
  const mercRadius = groundMetersToMercatorMeters(radiusMeters, clampedLat);
  const worldSize = 2 * HALF_WORLD_MERCATOR;
  const n = 2 ** zoom;
  const tileSize = worldSize / n;

  const centerRawTileX = Math.floor((point.x + HALF_WORLD_MERCATOR) / tileSize);
  const centerTileY = Math.max(
    0,
    Math.min(n - 1, Math.floor((HALF_WORLD_MERCATOR - point.y) / tileSize))
  );
  const primaryWrap = Math.floor(centerRawTileX / n);
  const primaryWrappedX = Math.max(0, Math.min(n - 1, centerRawTileX - primaryWrap * n));
  const primaryQuadKey = tileXYToQuadKey(primaryWrappedX, centerTileY, zoom);

  const minRawTileX = Math.floor((point.x - mercRadius + HALF_WORLD_MERCATOR) / tileSize);
  const maxRawTileX = Math.floor((point.x + mercRadius + HALF_WORLD_MERCATOR) / tileSize);
  const minTileY = Math.max(
    0,
    Math.min(n - 1, Math.floor((HALF_WORLD_MERCATOR - (point.y + mercRadius)) / tileSize))
  );
  const maxTileY = Math.max(
    0,
    Math.min(n - 1, Math.floor((HALF_WORLD_MERCATOR - (point.y - mercRadius)) / tileSize))
  );

  const byQuadKey = new Map<string, { ref: QuadKeyTileRef; distSq: number; isPrimary: boolean }>();

  for (let ty = minTileY; ty <= maxTileY; ty += 1) {
    const tileCenterY = HALF_WORLD_MERCATOR - (ty + 0.5) * tileSize;
    const dy = tileCenterY - point.y;
    for (let rawTx = minRawTileX; rawTx <= maxRawTileX; rawTx += 1) {
      const wrapCount = Math.floor(rawTx / n);
      const wrappedTx = rawTx - wrapCount * n;
      const mercatorXOffset = wrapCount * worldSize;
      const quadKey = tileXYToQuadKey(wrappedTx, ty, zoom);

      const tileCenterX = -HALF_WORLD_MERCATOR + (rawTx + 0.5) * tileSize;
      const dx = tileCenterX - point.x;
      const distSq = dx * dx + dy * dy;
      const isPrimary = quadKey === primaryQuadKey && wrapCount === primaryWrap;

      const existing = byQuadKey.get(quadKey);
      if (!existing || (isPrimary && !existing.isPrimary) || (!existing.isPrimary && distSq < existing.distSq)) {
        byQuadKey.set(quadKey, {
          ref: { quadKey, mercatorXOffset },
          distSq,
          isPrimary,
        });
      }
    }
  }

  return Array.from(byQuadKey.values())
    .sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.distSq - b.distSq;
    })
    .map((entry) => entry.ref);
}

/**
 * Quantizes exact WGS84 coordinates onto a coarse privacy-preserving grid
 * cell center (~450 m default). Exact coordinates are never included in the
 * returned cell key or center.
 */
export function snapToPrivacyGrid(coords: Coords, cellSizeMeters = 450): PrivacyGridCell {
  assertValidCoords(coords);
  const safeCellSize = Math.max(100, Math.min(2000, cellSizeMeters));
  const latStep = safeCellSize / METERS_PER_LAT_DEGREE;
  const latIndex = Math.floor((coords.lat + 90) / latStep);
  const centerLat = Math.max(-84.99, Math.min(84.99, (latIndex + 0.5) * latStep - 90));

  const lonCos = Math.max(0.15, Math.cos(centerLat * DEG_TO_RAD));
  const lonStep = latStep / lonCos;
  const lonCount = Math.max(1, Math.round(360 / lonStep));
  const normalizedLonStep = 360 / lonCount;
  const rawLonIndex = Math.floor((coords.lon + 180) / normalizedLonStep);
  const lonIndex = ((rawLonIndex % lonCount) + lonCount) % lonCount;
  const centerLon = Math.max(-180, Math.min(180, (lonIndex + 0.5) * normalizedLonStep - 180));

  return {
    key: `g${safeCellSize}:${latIndex}:${lonIndex}`,
    center: {
      lat: Number(centerLat.toFixed(6)),
      lon: Number(centerLon.toFixed(6)),
    },
    cellSizeMeters: safeCellSize,
  };
}
