/**
 * Fork add-on(serve-efficiency): bounded epoch-and-TTL LRU cache for
 * `TaskFolderStore.findContaining` to avoid repeated `realPath` and SQLite reads.
 */
import type { TaskFolder, TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const TASK_FOLDER_LOOKUP_TTL_MS = 30_000;
const TASK_FOLDER_LOOKUP_MAX_ENTRIES = 256;

interface CachedTaskFolderLookup {
  readonly epoch: number;
  readonly cachedAtMs: number;
  readonly expiresAtMs: number;
  readonly value: TaskFolder | null;
}

export function wrapFindContainingWithCache(
  findContaining: (target: string) => Effect.Effect<TaskFolder | null, TaskFolderError>,
  state: {
    readonly getEpoch: () => number;
    readonly getPendingWrites: () => number;
  },
): (target: string) => Effect.Effect<TaskFolder | null, TaskFolderError> {
  const cache = new Map<string, CachedTaskFolderLookup>();
  let lastEpoch = state.getEpoch();

  const syncEpoch = (currentEpoch: number): void => {
    if (currentEpoch !== lastEpoch) {
      cache.clear();
      lastEpoch = currentEpoch;
    }
  };

  return Effect.fnUntraced(function* (target: string) {
    const startEpoch = state.getEpoch();
    syncEpoch(startEpoch);
    if (state.getPendingWrites() === 0) {
      const cached = cache.get(target);
      if (cached !== undefined && cached.epoch === startEpoch) {
        const nowMs = yield* Clock.currentTimeMillis;
        if (nowMs >= cached.cachedAtMs && nowMs < cached.expiresAtMs) {
          cache.delete(target);
          cache.set(target, cached);
          return cached.value;
        }
        cache.delete(target);
      }
    }
    const value = yield* findContaining(target);
    const endEpoch = state.getEpoch();
    syncEpoch(endEpoch);
    if (state.getPendingWrites() === 0 && endEpoch === startEpoch) {
      const nowMs = yield* Clock.currentTimeMillis;
      cache.delete(target);
      cache.set(target, {
        epoch: endEpoch,
        cachedAtMs: nowMs,
        expiresAtMs: nowMs + TASK_FOLDER_LOOKUP_TTL_MS,
        value,
      });
      if (cache.size > TASK_FOLDER_LOOKUP_MAX_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
    }
    return value;
  });
}
