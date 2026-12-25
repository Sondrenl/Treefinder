import { isValidCoords } from '../geo/geodesic.ts';
import { snapToPrivacyGrid } from '../geo/mercator.ts';
import type { Coords, TreeCandidate, TreeLookupResponse, TreeSource } from '../geo/types.ts';
import {
  type CachedTreeCell,
  makeCacheEntryKey,
  shouldRefetchForPosition,
  SpatialTreeCache,
} from './spatialCache.ts';

export const DEFAULT_SEARCH_RADIUS_METERS = 600;
export const EXPANDED_SEARCH_RADIUS_METERS = 1200;

export interface TreeFetchResult {
  status: 'ok' | 'no_trees';
  cellKey: string;
  center: Coords;
  searchRadiusMeters: number;
  effectiveRadiusMeters: number;
  source: TreeSource | null;
  candidates: TreeCandidate[];
  expiresAt: number;
  fromCache: boolean;
  isStale: boolean;
}

export interface TreeClientOptions {
  cache?: SpatialTreeCache;
  fetchImpl?: typeof fetch;
  nowFn?: () => number;
}

function toResult(entry: CachedTreeCell, fromCache: boolean, isStale: boolean): TreeFetchResult {
  return {
    status: entry.candidates.length > 0 ? 'ok' : 'no_trees',
    cellKey: entry.cellKey,
    center: entry.center,
    searchRadiusMeters: entry.searchRadiusMeters,
    effectiveRadiusMeters: entry.effectiveRadiusMeters,
    source: entry.source,
    candidates: entry.candidates,
    expiresAt: entry.expiresAt,
    fromCache,
    isStale,
  };
}

export class TreeDataClient {
  private readonly cache: SpatialTreeCache;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private activeController: AbortController | null = null;
  private requestSeq = 0;

  constructor(options: TreeClientOptions = {}) {
    this.cache = options.cache ?? new SpatialTreeCache();
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  abort(): void {
    this.requestSeq += 1;
    if (this.activeController) {
      this.activeController.abort();
      this.activeController = null;
    }
  }

  async lookup(
    userCoords: Coords,
    options: { radiusMeters?: number; forceRefresh?: boolean } = {}
  ): Promise<TreeFetchResult | null> {
    const radiusMeters = options.radiusMeters ?? DEFAULT_SEARCH_RADIUS_METERS;
    const cell = snapToPrivacyGrid(userCoords);
    const entryKey = makeCacheEntryKey(cell.key, radiusMeters);
    const nowMs = this.nowFn();

    // Claim sequence token and abort any prior request BEFORE awaiting async IndexedDB cache reads
    if (this.activeController) {
      this.activeController.abort();
      this.activeController = null;
    }
    const seq = ++this.requestSeq;

    const cached = await this.cache.get(entryKey);
    if (seq !== this.requestSeq) {
      return null;
    }

    if (cached && !options.forceRefresh && !shouldRefetchForPosition(userCoords, cached, nowMs)) {
      return toResult(cached, true, false);
    }

    const controller = new AbortController();
    this.activeController = controller;

    const query = new URLSearchParams({
      lat: String(cell.center.lat),
      lon: String(cell.center.lon),
      r: String(radiusMeters),
    });

    try {
      const response = await this.fetchImpl(`/api/trees?${query.toString()}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        ...(options.forceRefresh ? { cache: 'no-store' as RequestCache } : {}),
        signal: controller.signal,
      });

      if (seq !== this.requestSeq) {
        return null;
      }

      if (!response.ok) {
        if (cached) {
          return toResult(cached, true, true);
        }
        throw new Error(`Tree lookup failed with HTTP ${String(response.status)}`);
      }

      const payload = (await response.json()) as Partial<TreeLookupResponse>;
      if (seq !== this.requestSeq) {
        return null;
      }

      const validPayload =
        payload &&
        Array.isArray(payload.candidates) &&
        (payload.center === undefined || isValidCoords(payload.center)) &&
        (payload.searchRadiusMeters === undefined ||
          (Number.isFinite(payload.searchRadiusMeters) && payload.searchRadiusMeters > 0));

      if (!validPayload) {
        if (cached) {
          return toResult(cached, true, true);
        }
        throw new Error('Malformed tree lookup response');
      }

      const safeCenter = payload.center && isValidCoords(payload.center) ? payload.center : cell.center;
      const safeRadius =
        typeof payload.searchRadiusMeters === 'number' &&
        Number.isFinite(payload.searchRadiusMeters) &&
        payload.searchRadiusMeters > 0
          ? payload.searchRadiusMeters
          : radiusMeters;
      const safeEffectiveRadius =
        typeof payload.effectiveRadiusMeters === 'number' &&
        Number.isFinite(payload.effectiveRadiusMeters) &&
        payload.effectiveRadiusMeters > 0
          ? payload.effectiveRadiusMeters
          : safeRadius;

      const safeCandidates = (payload.candidates ?? []).filter(
        (candidate) => candidate?.coords && isValidCoords(candidate.coords)
      );

      const saved = await this.cache.set(
        typeof payload.cellKey === 'string' && payload.cellKey ? payload.cellKey : cell.key,
        safeCenter,
        safeRadius,
        safeCandidates,
        payload.source ?? null,
        this.nowFn(),
        safeEffectiveRadius
      );

      if (seq !== this.requestSeq) {
        return null;
      }

      return toResult(saved, false, false);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return null;
      }
      if (seq !== this.requestSeq) {
        return null;
      }
      if (cached) {
        return toResult(cached, true, true);
      }
      throw error;
    } finally {
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }
}
