import { isValidCoords } from '../src/geo/geodesic.ts';
import type { Coords, TreeCandidate } from '../src/geo/types.ts';
import { mergeAndThinTreeCandidates } from './canopySearch.ts';

const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const OVERPASS_TIMEOUT_MS = 6_500;
const MAX_CANDIDATES = 250;
const MIN_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 120_000;
const DEFAULT_COOLDOWN_429_MS = 45_000;
const DEFAULT_COOLDOWN_5XX_MS = 30_000;
const OVERPASS_REMARK_ERROR_RE = /runtime error|timed out|out of memory/i;
const OVERPASS_REMARK_TIMEOUT_RE = /timed out/i;

let overpassCooldownUntilMs = 0;

export class OverpassCooldownError extends Error {
  constructor(remainingMs: number) {
    super(`OSM Overpass is cooling down (${String(Math.ceil(remainingMs / 1000))}s remaining)`);
    this.name = 'OverpassCooldownError';
  }
}

function parseRetryAfterMs(header: string | null, fallbackMs: number, nowMs: number): number {
  if (!header) return fallbackMs;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isFinite(seconds)) {
      return Math.max(MIN_COOLDOWN_MS, Math.min(MAX_COOLDOWN_MS, seconds * 1000));
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs;
    return Math.max(MIN_COOLDOWN_MS, Math.min(MAX_COOLDOWN_MS, delta));
  }
  return fallbackMs;
}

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
  remark?: string;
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
  const nowMs = Date.now();
  if (nowMs < overpassCooldownUntilMs) {
    throw new OverpassCooldownError(overpassCooldownUntilMs - nowMs);
  }

  const clampedRadius = Math.max(100, Math.min(1500, radiusMeters));
  const rStr = String(Math.round(clampedRadius));
  const latStr = center.lat.toFixed(5);
  const lonStr = center.lon.toFixed(5);

  // Single antimeridian-safe geodesic circle query:
  // 1. Prioritize tagged tree nodes (with height metadata)
  // 2. Extract in-radius boundary vertices of woods, forests, and tree rows (compact skel)
  // 3. Keep way centers only as a low-priority fallback
  const query = [
    '[out:json][timeout:6];',
    `node["natural"="tree"](around:${rStr},${latStr},${lonStr});`,
    'out body qt 400;',
    `(way["natural"="wood"](around:${rStr},${latStr},${lonStr});way["landuse"="forest"](around:${rStr},${latStr},${lonStr});way["natural"="tree_row"](around:${rStr},${latStr},${lonStr});)->.woods;`,
    `node(w.woods)(around:${rStr},${latStr},${lonStr});`,
    'out skel qt 250;',
    '.woods out center qt 40;',
  ].join('');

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
    if (response.status === 429 || response.status === 503 || response.status === 504) {
      const defaultCooldown =
        response.status === 429 ? DEFAULT_COOLDOWN_429_MS : DEFAULT_COOLDOWN_5XX_MS;
      const cooldownMs = parseRetryAfterMs(
        response.headers.get('Retry-After'),
        defaultCooldown,
        Date.now()
      );
      overpassCooldownUntilMs = Math.max(overpassCooldownUntilMs, Date.now() + cooldownMs);
    }
    throw new Error(`OSM Overpass request failed with HTTP ${String(response.status)}`);
  }

  const payload = (await response.json()) as OverpassResponse;
  if (typeof payload?.remark === 'string' && OVERPASS_REMARK_ERROR_RE.test(payload.remark)) {
    const err = new Error(`OSM Overpass remark error: ${payload.remark}`);
    if (OVERPASS_REMARK_TIMEOUT_RE.test(payload.remark)) {
      overpassCooldownUntilMs = Math.max(
        overpassCooldownUntilMs,
        Date.now() + DEFAULT_COOLDOWN_5XX_MS
      );
      err.name = 'TimeoutError';
    }
    throw err;
  }
  if (!payload || !Array.isArray(payload.elements)) {
    return [];
  }

  const seen = new Set<string>();
  const rawCandidates: TreeCandidate[] = [];

  for (const el of payload.elements) {
    const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
    const lon = typeof el.lon === 'number' ? el.lon : el.center?.lon;
    if (typeof lat !== 'number' || typeof lon !== 'number') continue;

    const coords: Coords = { lat, lon };
    if (!isValidCoords(coords)) continue;

    // Preserve first occurrence so tagged node["natural"="tree"] entries win over untagged out skel vertices.
    const idKey = `${el.type ?? 'el'}:${String(el.id ?? `${lat.toFixed(6)},${lon.toFixed(6)}`)}`;
    if (seen.has(idKey)) continue;
    seen.add(idKey);

    rawCandidates.push({
      id: `osm:${idKey}`,
      coords: {
        lat: Number(lat.toFixed(6)),
        lon: Number(lon.toFixed(6)),
      },
      heightMeters: parseHeightTag(el.tags?.height),
      source: 'osm',
    });
  }

  return mergeAndThinTreeCandidates(rawCandidates, center, clampedRadius, MAX_CANDIDATES);
}
