import { haversineDistanceMeters } from '../geo/geodesic.ts';
import type { Coords, TreeCandidate, TreeSource } from '../geo/types.ts';

export interface CachedTreeCell {
  cellKey: string;
  center: Coords;
  searchRadiusMeters: number;
  effectiveRadiusMeters: number;
  candidates: TreeCandidate[];
  source: TreeSource | null;
  fetchedAt: number;
  expiresAt: number;
}

const DB_NAME = 'treefinder_spatial_cache_v1';
const STORE_NAME = 'cells';
const MAX_CACHED_CELLS = 32;
const TTL_FOUND_MS = 24 * 60 * 60 * 1000;
const TTL_EMPTY_MS = 15 * 60 * 1000;
const REFETCH_BOUNDARY_RATIO = 0.7;

export function makeCacheEntryKey(cellKey: string, searchRadiusMeters: number): string {
  return `${cellKey}@${String(searchRadiusMeters)}`;
}

export function shouldRefetchForPosition(
  userCoords: Coords,
  cached: CachedTreeCell,
  nowMs = Date.now()
): boolean {
  if (nowMs >= cached.expiresAt) {
    return true;
  }
  const distanceFromCenter = haversineDistanceMeters(userCoords, cached.center);
  const boundaryRadius = Math.min(
    cached.searchRadiusMeters,
    Math.max(150, cached.effectiveRadiusMeters)
  );
  return distanceFromCenter > boundaryRadius * REFETCH_BOUNDARY_RATIO;
}

function buildEntry(
  cellKey: string,
  center: Coords,
  searchRadiusMeters: number,
  effectiveRadiusMeters: number,
  candidates: TreeCandidate[],
  source: TreeSource | null,
  nowMs: number
): CachedTreeCell {
  const ttl = candidates.length > 0 ? TTL_FOUND_MS : TTL_EMPTY_MS;
  return {
    cellKey,
    center,
    searchRadiusMeters,
    effectiveRadiusMeters,
    candidates,
    source,
    fetchedAt: nowMs,
    expiresAt: nowMs + ttl,
  };
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      resolve(db);
    };

    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function pruneIndexedDb(db: IDBDatabase, maxCells: number, nowMs: number): void {
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const entries: Array<{ key: IDBValidKey; fetchedAt: number; expired: boolean }> = [];
    const cursorReq = store.openCursor();

    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        const value = cursor.value as Partial<CachedTreeCell> | undefined;
        const expired = typeof value?.expiresAt === 'number' ? nowMs >= value.expiresAt : true;
        entries.push({
          key: cursor.key,
          fetchedAt: typeof value?.fetchedAt === 'number' ? value.fetchedAt : 0,
          expired,
        });
        cursor.continue();
        return;
      }

      const active: Array<{ key: IDBValidKey; fetchedAt: number }> = [];
      for (const item of entries) {
        if (item.expired) {
          store.delete(item.key);
        } else {
          active.push({ key: item.key, fetchedAt: item.fetchedAt });
        }
      }

      if (active.length > maxCells) {
        active.sort((a, b) => a.fetchedAt - b.fetchedAt);
        const overflow = active.length - maxCells;
        for (let i = 0; i < overflow; i += 1) {
          const item = active[i];
          if (item) {
            store.delete(item.key);
          }
        }
      }
    };
  } catch {
    // Non-fatal cache pruning failure
  }
}

export class SpatialTreeCache {
  private readonly memory = new Map<string, CachedTreeCell>();
  private readonly maxCells: number;
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  constructor(maxCells = MAX_CACHED_CELLS) {
    this.maxCells = maxCells;
  }

  private getDb(): Promise<IDBDatabase | null> {
    if (!this.dbPromise) {
      this.dbPromise = openCacheDb();
    }
    return this.dbPromise;
  }

  private touchLru(entryKey: string, entry: CachedTreeCell): void {
    this.memory.delete(entryKey);
    this.memory.set(entryKey, entry);
    while (this.memory.size > this.maxCells) {
      const oldestKey = this.memory.keys().next().value;
      if (oldestKey === undefined) break;
      this.memory.delete(oldestKey);
    }
  }

  async get(entryKey: string): Promise<CachedTreeCell | null> {
    const inMemory = this.memory.get(entryKey);
    if (inMemory) {
      this.touchLru(entryKey, inMemory);
      return inMemory;
    }

    const db = await this.getDb();
    if (!db) return null;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(entryKey);
        req.onsuccess = () => {
          const result = req.result as CachedTreeCell | undefined;
          if (result && typeof result.cellKey === 'string' && Array.isArray(result.candidates)) {
            const normalized: CachedTreeCell = {
              ...result,
              effectiveRadiusMeters:
                typeof result.effectiveRadiusMeters === 'number' &&
                Number.isFinite(result.effectiveRadiusMeters)
                  ? result.effectiveRadiusMeters
                  : result.searchRadiusMeters,
            };
            this.touchLru(entryKey, normalized);
            resolve(normalized);
            return;
          }
          resolve(null);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async set(
    cellKey: string,
    center: Coords,
    searchRadiusMeters: number,
    candidates: TreeCandidate[],
    source: TreeSource | null,
    nowMs = Date.now(),
    effectiveRadiusMeters = searchRadiusMeters
  ): Promise<CachedTreeCell> {
    const entry = buildEntry(
      cellKey,
      center,
      searchRadiusMeters,
      effectiveRadiusMeters,
      candidates,
      source,
      nowMs
    );
    const entryKey = makeCacheEntryKey(cellKey, searchRadiusMeters);
    this.touchLru(entryKey, entry);

    const db = await this.getDb();
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).put(entry, entryKey);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
      pruneIndexedDb(db, this.maxCells, nowMs);
    }

    return entry;
  }
}
