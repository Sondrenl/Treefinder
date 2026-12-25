import { haversineDistanceMeters, isValidCoords } from '../geo/geodesic.ts';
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

function isValidTreeSource(value: unknown): value is TreeSource {
  return value === 'chmv2' || value === 'osm';
}

function parseCachedTreeCell(raw: unknown): CachedTreeCell | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Partial<CachedTreeCell>;

  if (typeof record.cellKey !== 'string' || record.cellKey.length === 0) return null;
  if (!record.center || !isValidCoords(record.center)) return null;
  if (
    typeof record.searchRadiusMeters !== 'number' ||
    !Number.isFinite(record.searchRadiusMeters) ||
    record.searchRadiusMeters <= 0
  ) {
    return null;
  }
  if (typeof record.fetchedAt !== 'number' || !Number.isFinite(record.fetchedAt)) return null;
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) return null;
  if (record.source !== null && !isValidTreeSource(record.source)) return null;
  if (!Array.isArray(record.candidates)) return null;

  const candidates: TreeCandidate[] = [];
  for (const item of record.candidates) {
    if (!item || typeof item !== 'object') return null;
    const candidate = item as Partial<TreeCandidate>;
    if (typeof candidate.id !== 'string') return null;
    if (!candidate.coords || !isValidCoords(candidate.coords)) return null;
    if (
      candidate.heightMeters !== null &&
      (typeof candidate.heightMeters !== 'number' || !Number.isFinite(candidate.heightMeters))
    ) {
      return null;
    }
    if (!isValidTreeSource(candidate.source)) return null;
    candidates.push({
      id: candidate.id,
      coords: { lat: candidate.coords.lat, lon: candidate.coords.lon },
      heightMeters: candidate.heightMeters,
      source: candidate.source,
    });
  }

  const effectiveRadiusMeters =
    typeof record.effectiveRadiusMeters === 'number' &&
    Number.isFinite(record.effectiveRadiusMeters) &&
    record.effectiveRadiusMeters > 0
      ? record.effectiveRadiusMeters
      : record.searchRadiusMeters;

  return {
    cellKey: record.cellKey,
    center: { lat: record.center.lat, lon: record.center.lon },
    searchRadiusMeters: record.searchRadiusMeters,
    effectiveRadiusMeters,
    candidates,
    source: record.source,
    fetchedAt: record.fetchedAt,
    expiresAt: record.expiresAt,
  };
}

function openCacheDb(onInvalidate: () => void): Promise<IDBDatabase | null> {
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
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          try {
            db.close();
          } catch {
            // Ignore close errors on orphaned handle
          }
          return;
        }
        db.onversionchange = () => {
          onInvalidate();
          try {
            db.close();
          } catch {
            // Ignore close errors during version change
          }
        };
        db.onclose = () => {
          onInvalidate();
        };
        finish(db);
      };
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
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
      let pending: Promise<IDBDatabase | null>;
      const invalidate = () => {
        if (this.dbPromise === pending) {
          this.dbPromise = null;
        }
      };
      pending = openCacheDb(invalidate).then((db) => {
        if (!db) invalidate();
        return db;
      });
      this.dbPromise = pending;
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

    const dbPromise = this.getDb();
    const db = await dbPromise;
    if (!db) return null;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: CachedTreeCell | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(entryKey);
        tx.onerror = () => finish(null);
        tx.onabort = () => finish(null);
        req.onsuccess = () => {
          const validated = parseCachedTreeCell(req.result);
          if (validated) {
            const existing = this.memory.get(entryKey);
            if (existing && existing.fetchedAt >= validated.fetchedAt) {
              this.touchLru(entryKey, existing);
              finish(existing);
              return;
            }
            this.touchLru(entryKey, validated);
            finish(validated);
            return;
          }
          finish(null);
        };
        req.onerror = () => finish(null);
      } catch {
        if (this.dbPromise === dbPromise) {
          this.dbPromise = null;
        }
        finish(null);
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

    const dbPromise = this.getDb();
    const db = await dbPromise;
    if (db) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };

        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          tx.oncomplete = () => finish();
          tx.onerror = () => finish();
          tx.onabort = () => finish();

          const putReq = store.put(entry, entryKey);
          putReq.onerror = () => {};

          const countReq = store.count();
          countReq.onerror = () => {};
          countReq.onsuccess = () => {
            if (countReq.result <= this.maxCells) return;

            const entries: Array<{ key: IDBValidKey; fetchedAt: number; expired: boolean }> = [];
            const cursorReq = store.openCursor();
            cursorReq.onerror = () => {};
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (cursor) {
                const value = cursor.value as Partial<CachedTreeCell> | undefined;
                const expired =
                  typeof value?.expiresAt === 'number' && Number.isFinite(value.expiresAt)
                    ? nowMs >= value.expiresAt
                    : true;
                entries.push({
                  key: cursor.key,
                  fetchedAt:
                    typeof value?.fetchedAt === 'number' && Number.isFinite(value.fetchedAt)
                      ? value.fetchedAt
                      : 0,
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

              if (active.length > this.maxCells) {
                active.sort((a, b) => a.fetchedAt - b.fetchedAt);
                const overflow = active.length - this.maxCells;
                for (let i = 0; i < overflow; i += 1) {
                  const item = active[i];
                  if (item) {
                    store.delete(item.key);
                  }
                }
              }
            };
          };
        } catch {
          if (this.dbPromise === dbPromise) {
            this.dbPromise = null;
          }
          finish();
        }
      });
    }

    return entry;
  }
}
