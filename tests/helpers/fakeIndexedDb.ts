interface FakeRequest<T = unknown> {
  result: T;
  error: Error | null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}

interface FakeOpenRequest extends FakeRequest<FakeDatabase> {
  onupgradeneeded: (() => void) | null;
  onblocked: (() => void) | null;
}

interface FakeCursor {
  key: IDBValidKey;
  value: unknown;
  continue: () => void;
}

interface FakeDatabase {
  objectStoreNames: { contains: (name: string) => boolean };
  createObjectStore: (name: string) => void;
  transaction: (storeName: string, mode: IDBTransactionMode) => FakeTransaction;
  close: () => void;
  onclose: (() => void) | null;
  onversionchange: (() => void) | null;
  readonly isClosed: boolean;
}

interface FakeTransaction {
  objectStore: (name: string) => FakeObjectStore;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
}

interface FakeObjectStore {
  get: (key: IDBValidKey) => FakeRequest<unknown>;
  put: (value: unknown, key: IDBValidKey) => FakeRequest<IDBValidKey>;
  delete: (key: IDBValidKey) => FakeRequest<undefined>;
  count: () => FakeRequest<number>;
  openCursor: () => FakeRequest<FakeCursor | null>;
}

export interface FakeIndexedDbController {
  factory: IDBFactory;
  stores: Map<string, Map<string, unknown>>;
  openCount: number;
  closedCount: number;
  openCursorCalls: number;
  lastDb: FakeDatabase | null;
  abortNextRead: boolean;
  abortNextWrite: boolean;
  quotaErrorOnNextWrite: boolean;
  throwOnNextTransaction: boolean;
  blockNextOpen: boolean;
  failNextOpen: 'error' | 'throw' | null;
  deferNextRead: boolean;
  flushDeferredRead: (() => void) | null;
  fireLateBlockedSuccess: (() => void) | null;
  triggerClose: () => void;
  triggerVersionChange: () => void;
}

function keyToString(key: IDBValidKey): string {
  return String(key);
}

export function createFakeIndexedDb(): FakeIndexedDbController {
  const stores = new Map<string, Map<string, unknown>>();

  const controller: FakeIndexedDbController = {
    factory: undefined as unknown as IDBFactory,
    stores,
    openCount: 0,
    closedCount: 0,
    openCursorCalls: 0,
    lastDb: null,
    abortNextRead: false,
    abortNextWrite: false,
    quotaErrorOnNextWrite: false,
    throwOnNextTransaction: false,
    blockNextOpen: false,
    failNextOpen: null,
    deferNextRead: false,
    flushDeferredRead: null,
    fireLateBlockedSuccess: null,
    triggerClose() {
      controller.lastDb?.onclose?.();
    },
    triggerVersionChange() {
      controller.lastDb?.onversionchange?.();
    },
  };

  function makeDb(): FakeDatabase {
    let closed = false;

    const db: FakeDatabase = {
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
      },
      createObjectStore: (name: string) => {
        if (!stores.has(name)) {
          stores.set(name, new Map<string, unknown>());
        }
      },
      close: () => {
        if (!closed) {
          closed = true;
          controller.closedCount += 1;
        }
      },
      onclose: null,
      onversionchange: null,
      get isClosed() {
        return closed;
      },
      transaction: (_storeName: string, mode: IDBTransactionMode) => {
        if (closed || controller.throwOnNextTransaction) {
          controller.throwOnNextTransaction = false;
          const err = new Error('InvalidStateError: database connection is closing');
          err.name = 'InvalidStateError';
          throw err;
        }

        let pendingOps = 0;
        let finished = false;
        let failed = false;
        let commitScheduled = false;

        const tx: FakeTransaction = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: (name: string) => {
            let storeMap = stores.get(name);
            if (!storeMap) {
              storeMap = new Map<string, unknown>();
              stores.set(name, storeMap);
            }
            const activeStore = storeMap;

            const scheduleCommitCheck = () => {
              if (commitScheduled || finished || failed) return;
              commitScheduled = true;
              queueMicrotask(() => {
                commitScheduled = false;
                if (finished || failed) return;
                if (pendingOps === 0) {
                  finished = true;
                  tx.oncomplete?.();
                }
              });
            };

            const finishOp = () => {
              pendingOps = Math.max(0, pendingOps - 1);
              scheduleCommitCheck();
            };

            const objectStore: FakeObjectStore = {
              get: (key: IDBValidKey) => {
                pendingOps += 1;
                const req: FakeRequest<unknown> = {
                  result: undefined,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => {
                  if (failed || finished) return;
                  if (mode === 'readonly' && controller.abortNextRead) {
                    controller.abortNextRead = false;
                    failed = true;
                    finished = true;
                    tx.onabort?.();
                    return;
                  }
                  const captured = activeStore.get(keyToString(key));
                  const deliver = () => {
                    if (failed || finished) return;
                    req.result = captured;
                    req.onsuccess?.();
                    finishOp();
                  };
                  if (mode === 'readonly' && controller.deferNextRead) {
                    controller.deferNextRead = false;
                    controller.flushDeferredRead = deliver;
                    return;
                  }
                  deliver();
                });
                return req;
              },

              put: (value: unknown, key: IDBValidKey) => {
                pendingOps += 1;
                const req: FakeRequest<IDBValidKey> = {
                  result: key,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => {
                  if (failed || finished) return;
                  if (controller.abortNextWrite) {
                    controller.abortNextWrite = false;
                    failed = true;
                    finished = true;
                    tx.onabort?.();
                    return;
                  }
                  if (controller.quotaErrorOnNextWrite) {
                    controller.quotaErrorOnNextWrite = false;
                    const err = new Error('QuotaExceededError');
                    err.name = 'QuotaExceededError';
                    req.error = err;
                    req.onerror?.();
                    failed = true;
                    finished = true;
                    tx.onerror?.();
                    return;
                  }
                  activeStore.set(keyToString(key), value);
                  req.onsuccess?.();
                  finishOp();
                });
                return req;
              },

              delete: (key: IDBValidKey) => {
                pendingOps += 1;
                const req: FakeRequest<undefined> = {
                  result: undefined,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => {
                  if (failed || finished) return;
                  activeStore.delete(keyToString(key));
                  req.onsuccess?.();
                  finishOp();
                });
                return req;
              },

              count: () => {
                pendingOps += 1;
                const req: FakeRequest<number> = {
                  result: 0,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => {
                  if (failed || finished) return;
                  req.result = activeStore.size;
                  req.onsuccess?.();
                  finishOp();
                });
                return req;
              },

              openCursor: () => {
                controller.openCursorCalls += 1;
                pendingOps += 1;
                const req: FakeRequest<FakeCursor | null> = {
                  result: null,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                const snapshot = Array.from(activeStore.entries());
                let index = 0;

                const step = () => {
                  if (failed || finished) return;
                  if (index >= snapshot.length) {
                    req.result = null;
                    req.onsuccess?.();
                    finishOp();
                    return;
                  }
                  const entry = snapshot[index];
                  index += 1;
                  if (!entry) {
                    req.result = null;
                    req.onsuccess?.();
                    finishOp();
                    return;
                  }
                  const [k, v] = entry;
                  req.result = {
                    key: k,
                    value: v,
                    continue: () => {
                      queueMicrotask(step);
                    },
                  };
                  req.onsuccess?.();
                };

                queueMicrotask(step);
                return req;
              },
            };

            return objectStore;
          },
        };

        return tx;
      },
    };

    return db;
  }

  const factory = {
    open: (_name: string, _version?: number) => {
      controller.openCount += 1;
      if (controller.failNextOpen === 'throw') {
        controller.failNextOpen = null;
        throw new Error('SecurityError');
      }
      const db = makeDb();
      const req: FakeOpenRequest = {
        result: db,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };

      if (controller.failNextOpen === 'error') {
        controller.failNextOpen = null;
        queueMicrotask(() => {
          req.error = new Error('UnknownError');
          req.onerror?.();
        });
      } else if (controller.blockNextOpen) {
        controller.blockNextOpen = false;
        controller.fireLateBlockedSuccess = () => {
          controller.fireLateBlockedSuccess = null;
          req.onupgradeneeded?.();
          req.onsuccess?.();
        };
        queueMicrotask(() => {
          req.onblocked?.();
        });
      } else {
        queueMicrotask(() => {
          controller.lastDb = db;
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
      }

      return req;
    },
  };

  controller.factory = factory as unknown as IDBFactory;
  return controller;
}
