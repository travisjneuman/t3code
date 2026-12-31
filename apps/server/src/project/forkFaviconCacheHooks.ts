/**
 * Fork add-on(serve-efficiency): bounded TTL favicon cache and top-level candidate pre-filtering.
 * @module project/forkFaviconCacheHooks
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

export const FORK_FAVICON_CACHE_MAX_ENTRIES = 512;
export const FORK_FAVICON_CACHE_TTL_MS = 5 * 60 * 1000;

interface FaviconCacheEntry {
  readonly cwd: string;
  readonly value: string | null;
  readonly expiresAtMs: number;
}

export interface ForkFaviconCache {
  readonly get: (key: string) => Effect.Effect<Option.Option<string | null>>;
  readonly set: (key: string, cwd: string, value: string | null) => Effect.Effect<void>;
  readonly deleteKey: (key: string) => Effect.Effect<void>;
  readonly invalidateCwd: (cwd: string) => Effect.Effect<void>;
}

export function makeForkFaviconCache(
  maxEntries = FORK_FAVICON_CACHE_MAX_ENTRIES,
  ttlMs = FORK_FAVICON_CACHE_TTL_MS,
): ForkFaviconCache {
  const entries = new Map<string, FaviconCacheEntry>();

  const get = Effect.fnUntraced(function* (
    key: string,
  ): Effect.fn.Return<Option.Option<string | null>> {
    const entry = entries.get(key);
    if (entry === undefined) return Option.none();
    const now = yield* Clock.currentTimeMillis;
    if (now >= entry.expiresAtMs) {
      entries.delete(key);
      return Option.none();
    }
    entries.delete(key);
    entries.set(key, entry);
    return Option.some(entry.value);
  });

  const set = Effect.fnUntraced(function* (
    key: string,
    cwd: string,
    value: string | null,
  ): Effect.fn.Return<void> {
    const expiresAtMs = (yield* Clock.currentTimeMillis) + ttlMs;
    entries.delete(key);
    entries.set(key, { cwd, value, expiresAtMs });
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  });

  const deleteKey = (key: string): Effect.Effect<void> =>
    Effect.sync(() => {
      entries.delete(key);
    });

  const invalidateCwd = (cwd: string): Effect.Effect<void> =>
    Effect.sync(() => {
      for (const [key, entry] of entries) {
        if (entry.cwd === cwd) entries.delete(key);
      }
    });

  return { get, set, deleteKey, invalidateCwd };
}

export const readTopLevelEntryNames = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  projectCwd: string,
): Effect.fn.Return<ReadonlySet<string> | undefined> {
  const entries = yield* fileSystem.readDirectory(projectCwd).pipe(Effect.option);
  if (Option.isNone(entries)) return undefined;
  return new Set(entries.value.map((name) => name.toLowerCase()));
});

export function filterCandidatesByTopLevel(
  candidates: ReadonlyArray<string>,
  topLevelNames: ReadonlySet<string> | undefined,
): ReadonlyArray<string> {
  if (topLevelNames === undefined) return candidates;
  return candidates.filter((candidate) => {
    const slash = candidate.indexOf("/");
    const head = slash === -1 ? candidate : candidate.slice(0, slash);
    return topLevelNames.has(head.toLowerCase());
  });
}
