/**
 * Fork helpers for lib/storage.ts (debounced localStorage writes & unload flush for tab-merged stores).
 * Fork add-on: serve-efficiency.
 * @module forkStorageHooks
 */
import type { PersistStorage, StorageValue } from "zustand/middleware";

const TAB_MERGED_STORAGE_DEBOUNCE_MS = 200;

/** Wraps a tab-merged storage with 200ms write debouncing and beforeunload/visibility flush. */
export function withDebouncedTabMergedStorage<T>(
  base: PersistStorage<T> & {
    /**
     * Saves what this tab holds for a record key, or for a field with one value, with the next write:
     * also when it did not change here, and also when this tab holds nothing for it. Naming a record
     * field leaves the key's entries in the other fields to the merge.
     */
    claim: (key: string, recordField?: string) => void;
  },
): PersistStorage<T> & {
  claim: (key: string, recordField?: string) => void;
  flush: () => void;
} {
  let pendingWrite: { name: string; value: StorageValue<T> } | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let unloadListenersAttached = false;

  const flushPending = () => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (pendingWrite === null) return;
    const next = pendingWrite;
    pendingWrite = null;
    base.setItem(next.name, next.value);
  };

  const ensureUnloadListeners = () => {
    if (unloadListenersAttached) return;
    unloadListenersAttached = true;
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("beforeunload", flushPending);
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") flushPending();
      });
    }
  };

  return {
    getItem: (name) => {
      flushPending();
      return base.getItem(name);
    },
    setItem: (name, value) => {
      ensureUnloadListeners();
      pendingWrite = { name, value };
      if (flushTimer !== undefined) clearTimeout(flushTimer);
      flushTimer = setTimeout(flushPending, TAB_MERGED_STORAGE_DEBOUNCE_MS);
    },
    removeItem: (name) => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      pendingWrite = null;
      return base.removeItem(name);
    },
    claim: base.claim,
    flush: flushPending,
  };
}
