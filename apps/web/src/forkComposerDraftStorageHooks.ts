/**
 * Fork helpers for composerDraftStore.ts (throttled desktop localStorage flush & unload listeners).
 * Fork add-on: serve-efficiency.
 * @module forkComposerDraftStorageHooks
 */

const COMPOSER_FLUSH_LOCAL_STORAGE_THROTTLE_MS = 8_000;
let lastDesktopStorageFlushAt = -Infinity;
let desktopStorageFlushTimer: ReturnType<typeof setTimeout> | undefined;
let desktopStorageFlushPending = false;

function flushDesktopLocalStorageNow(): void {
  if (desktopStorageFlushTimer !== undefined) {
    clearTimeout(desktopStorageFlushTimer);
    desktopStorageFlushTimer = undefined;
  }
  desktopStorageFlushPending = false;
  if (typeof window === "undefined") return;
  const flush = window.desktopBridge?.flushLocalStorage;
  if (typeof flush !== "function") return;
  lastDesktopStorageFlushAt = Date.now();
  void flush().catch(() => undefined);
}

/** Throttles Electron's flushLocalStorage IPC so rapid draft saves avoid redundant disk flushes. */
export function scheduleDesktopLocalStorageFlush(): void {
  if (
    typeof window === "undefined" ||
    typeof window.desktopBridge?.flushLocalStorage !== "function"
  ) {
    return;
  }
  const elapsed = Date.now() - lastDesktopStorageFlushAt;
  if (elapsed >= COMPOSER_FLUSH_LOCAL_STORAGE_THROTTLE_MS) {
    flushDesktopLocalStorageNow();
    return;
  }
  desktopStorageFlushPending = true;
  if (desktopStorageFlushTimer !== undefined) return;
  desktopStorageFlushTimer = setTimeout(() => {
    desktopStorageFlushTimer = undefined;
    if (desktopStorageFlushPending) {
      flushDesktopLocalStorageNow();
    }
  }, COMPOSER_FLUSH_LOCAL_STORAGE_THROTTLE_MS - elapsed);
}

/** Flushes debounced composer drafts and any pending desktop storage sync on unload, blur, or hide. */
export function registerComposerStorageFlushListeners(flushDebouncedStorage: () => void): void {
  const flushComposerStorageNow = () => {
    flushDebouncedStorage();
    if (desktopStorageFlushPending) {
      flushDesktopLocalStorageNow();
    }
  };
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("beforeunload", flushComposerStorageNow);
    window.addEventListener("blur", flushComposerStorageNow);
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "hidden") return;
      flushComposerStorageNow();
    });
  }
}
