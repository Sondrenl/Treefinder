import type { CardinalDirection, Coords, NearestTreeResult, TreeCandidate } from './types.ts';

const EARTH_RADIUS_METERS = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

const CARDINALS: readonly CardinalDirection[] = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

export function isValidCoords(coords: Coords): boolean {
  return (
    Number.isFinite(coords.lat) &&
    Number.isFinite(coords.lon) &&
    coords.lat >= -90 &&
    coords.lat <= 90 &&
    coords.lon >= -180 &&
    coords.lon <= 180
  );
}

export function assertValidCoords(coords: Coords): void {
  if (!isValidCoords(coords)) {
    throw new RangeError(
      `Invalid WGS84 coordinates: lat=${String(coords.lat)}, lon=${String(coords.lon)}`
    );
  }
}

export function haversineDistanceMeters(from: Coords, to: Coords): number {
  assertValidCoords(from);
  assertValidCoords(to);

  if (from.lat === to.lat && from.lon === to.lon) {
    return 0;
  }

  const lat1 = from.lat * DEG_TO_RAD;
  const lat2 = to.lat * DEG_TO_RAD;
  const dLat = (to.lat - from.lat) * DEG_TO_RAD;
  let dLonDeg = to.lon - from.lon;
  if (dLonDeg > 180) dLonDeg -= 360;
  if (dLonDeg < -180) dLonDeg += 360;
  const dLon = dLonDeg * DEG_TO_RAD;

  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const a = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));

  return EARTH_RADIUS_METERS * c;
}

export function initialBearingDegrees(from: Coords, to: Coords): number {
  assertValidCoords(from);
  assertValidCoords(to);

  if (from.lat === to.lat && from.lon === to.lon) {
    return 0;
  }

  const lat1 = from.lat * DEG_TO_RAD;
  const lat2 = to.lat * DEG_TO_RAD;
  let dLonDeg = to.lon - from.lon;
  if (dLonDeg > 180) dLonDeg -= 360;
  if (dLonDeg < -180) dLonDeg += 360;
  const dLon = dLonDeg * DEG_TO_RAD;

  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const raw = Math.atan2(y, x) * RAD_TO_DEG;

  return ((raw % 360) + 360) % 360;
}

export function bearingToCardinal(degrees: number): CardinalDirection {
  const normalized = ((degrees % 360) + 360) % 360;
  const index = Math.round(normalized / 45) % 8;
  return CARDINALS[index] ?? 'N';
}

export function formatDistanceMeters(meters: number): {
  value: string;
  unit: 'm' | 'km';
  label: string;
  spoken: string;
} {
  const safe = Math.max(0, Number.isFinite(meters) ? meters : 0);
  const rounded = Math.round(safe);
  if (rounded >= 1000) {
    const km = (Math.round((safe / 1000) * 10) / 10).toFixed(1);
    return {
      value: km,
      unit: 'km',
      label: `${km} km`,
      spoken: `${km} kilometers`,
    };
  }
  return {
    value: String(rounded),
    unit: 'm',
    label: `${rounded} m`,
    spoken: `${rounded} meters`,
  };
}

export function findNearestTree(
  user: Coords,
  candidates: readonly TreeCandidate[]
): NearestTreeResult | null {
  assertValidCoords(user);
  let bestTree: TreeCandidate | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    if (!isValidCoords(candidate.coords)) continue;
    const distance = haversineDistanceMeters(user, candidate.coords);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestTree = candidate;
    }
  }

  if (!bestTree) return null;

  const bearingDegrees = initialBearingDegrees(user, bestTree.coords);
  return {
    tree: bestTree,
    distanceMeters: bestDistance,
    bearingDegrees,
    cardinal: bearingToCardinal(bearingDegrees),
  };
}
