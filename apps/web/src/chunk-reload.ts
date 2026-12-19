const CHUNK_RELOAD_KEY = "versionstead:chunk-reload-at";
export const CHUNK_RELOAD_COOLDOWN_MS = 5 * 60 * 1000;

export interface ReloadStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/**
 * Decides whether a failed dynamic import (`vite:preloadError`) should trigger a reload.
 * Stores a timestamp in sessionStorage with a 5-minute cooldown: permanently missing lazy chunks
 * reload at most once so the error boundary stays visible, while a long-lived tray window can
 * still recover automatically after a later app upgrade.
 */
export function claimChunkReload(
  storage: ReloadStorage | null | undefined,
  options: { key?: string; now?: number; cooldownMs?: number } = {},
): boolean {
  if (!storage) return false;
  const key = options.key ?? CHUNK_RELOAD_KEY;
  const now = options.now ?? Date.now();
  const cooldownMs = options.cooldownMs ?? CHUNK_RELOAD_COOLDOWN_MS;
  try {
    const raw = storage.getItem(key);
    if (raw !== null) {
      const previous = Number(raw);
      // Fail closed on unparseable markers or any reload within the cooldown window.
      if (!Number.isFinite(previous) || now - previous < cooldownMs) return false;
    }
    storage.setItem(key, String(now));
    return true;
  } catch {
    return false;
  }
}

/** Installs a cooldown-bounded reload guard for stale lazy chunks after an app upgrade. */
export function installChunkReloadGuard(target: Window = window): () => void {
  const onPreloadError = (event: Event) => {
    let storage: ReloadStorage | null = null;
    try {
      storage = target.sessionStorage;
    } catch {
      storage = null;
    }
    if (!claimChunkReload(storage)) return;
    event.preventDefault();
    target.location.reload();
  };
  target.addEventListener("vite:preloadError", onPreloadError);
  return () => target.removeEventListener("vite:preloadError", onPreloadError);
}
