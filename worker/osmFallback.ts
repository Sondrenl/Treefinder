import { haversineDistanceMeters, isValidCoords } from '../src/geo/geodesic.ts';
import type { Coords, TreeCandidate } from '../src/geo/types.ts';

const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const OVERPASS_TIMEOUT_MS = 6_500;
const MAX_CANDIDATES = 80;
const METERS_PER_LAT_DEGREE = 111_320;
const DEG_TO_RAD = Math.PI / 180;

interface OverpassElement {
  type?: string;
  id?: number;
  lat?: number;
  lon?: number;
  center?: {
    lat?: number;
    lon?: number;
  };
  tags?: Record<string, string | undefined>;
}

interface OverpassResponse {
  elements?: OverpassElement[];
}

function parseHeightTag(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = /^(\d+(?:\.\d+)?)\s*(?:m)?$/i.exec(raw.trim());
  if (!match) return null;
  const val = Number.parseFloat(match[1] ?? '');
  if (!Number.isFinite(val) || val < 1 || val > 150) return null;
  return Math.round(val);
}

export async function fetchOsmFallbackTrees(
  center: Coords,
  radiusMeters: number,
  fetchImpl: typeof fetch = fetch
): Promise<TreeCandidate[]> {
  const clampedRadius = Math.max(100, Math.min(1500, radiusMeters));
  const latDelta = clampedRadius / METERS_PER_LAT_DEGREE;
  const lonCos = Math.max(0.15, Math.cos(center.lat * DEG_TO_RAD));
  const lonDelta = latDelta / lonCos;

  const south = Math.max(-85, center.lat - latDelta).toFixed(5);
  const north = Math.min(85, center.lat + latDelta).toFixed(5);
  const west = Math.max(-180, center.lon - lonDelta).toFixed(5);
  const east = Math.min(180, center.lon + lonDelta).toFixed(5);

  const bbox = `${south},${west},${north},${east}`;
  const query = `[out:json][timeout:6];(node["natural"="tree"](${bbox});way["natural"="wood"](${bbox});way["landuse"="forest"](${bbox}););out center ${String(MAX_CANDIDATES)};`;

  const response = await fetchImpl(OVERPASS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'User-Agent': 'Treefinder/0.1 (+https://treefinder.namlos.studio)',
    },
    body: `data=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(OVERPASS_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`OSM Overpass request failed with HTTP ${String(response.status)}`);
  }

  const payload = (await response.json()) as OverpassResponse;
  if (!payload || !Array.isArray(payload.elements)) {
    return [];
  }

  const seen = new Set<string>();
  const results: Array<{ candidate: TreeCandidate; distance: number }> = [];

  for (const el of payload.elements) {
    const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
    const lon = typeof el.lon === 'number' ? el.lon : el.center?.lon;
    if (typeof lat !== 'number' || typeof lon !== 'number') continue;

    const coords: Coords = { lat, lon };
    if (!isValidCoords(coords)) continue;

    const distance = haversineDistanceMeters(center, coords);
    if (distance > clampedRadius) continue;

    const idKey = `${el.type ?? 'el'}:${String(el.id ?? `${lat.toFixed(6)},${lon.toFixed(6)}`)}`;
    if (seen.has(idKey)) continue;
    seen.add(idKey);

    results.push({
      candidate: {
        id: `osm:${idKey}`,
        coords: {
          lat: Number(lat.toFixed(6)),
          lon: Number(lon.toFixed(6)),
        },
        heightMeters: parseHeightTag(el.tags?.height),
        source: 'osm',
      },
      distance,
    });
  }

  return results
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_CANDIDATES)
    .map((item) => item.candidate);
}
