const CHUNK_RELOAD_STORAGE_KEY = 'treefinder_last_chunk_reload';
const CHUNK_RELOAD_COOLDOWN_MS = 20_000;

function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  let message = '';
  if (typeof error === 'string') {
    message = error;
  } else if (typeof error === 'object' && error !== null && 'message' in error) {
    const raw = (error as { message: unknown }).message;
    message = typeof raw === 'string' ? raw : String(raw);
  }
  return (
    /failed to fetch dynamically imported module/i.test(message) ||
    /error loading dynamically imported module/i.test(message) ||
    /importing a module script failed/i.test(message) ||
    /unable to preload css/i.test(message) ||
    /loading chunk .* failed/i.test(message)
  );
}

function handleChunkLoadFailure(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  try {
    const lastReloadStr = window.sessionStorage?.getItem(CHUNK_RELOAD_STORAGE_KEY);
    const now = Date.now();
    if (lastReloadStr) {
      const lastReloadTime = Number.parseInt(lastReloadStr, 10);
      if (!Number.isNaN(lastReloadTime) && now - lastReloadTime < CHUNK_RELOAD_COOLDOWN_MS) {
        return false;
      }
    }
    try {
      window.sessionStorage?.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
    } catch {
      return false;
    }
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

export function initChunkResilience(): () => void {
  if (typeof window === 'undefined') return () => {};

  try {
    const lastReloadStr = window.sessionStorage?.getItem(CHUNK_RELOAD_STORAGE_KEY);
    if (lastReloadStr) {
      const lastReloadTime = Number.parseInt(lastReloadStr, 10);
      if (!Number.isNaN(lastReloadTime) && Date.now() - lastReloadTime > CHUNK_RELOAD_COOLDOWN_MS) {
        window.sessionStorage?.removeItem(CHUNK_RELOAD_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage read errors
  }

  const onPreloadError = (event: Event) => {
    event.preventDefault();
    handleChunkLoadFailure();
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    if (isChunkLoadError(event.reason)) {
      event.preventDefault();
      handleChunkLoadFailure();
    }
  };

  window.addEventListener('vite:preloadError', onPreloadError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);

  return () => {
    window.removeEventListener('vite:preloadError', onPreloadError);
    window.removeEventListener('unhandledrejection', onUnhandledRejection);
  };
}
