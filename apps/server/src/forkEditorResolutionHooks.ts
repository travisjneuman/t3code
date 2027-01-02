/**
 * Fork add-on(serve-efficiency): bounded 15-minute TTL caches for macOS `/Applications`
 * directory listings and `(command, mtimeMs)` editor `--version` probes.
 */
import type { EditorResolutionHooksService } from "@t3tools/shared/editor";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

export const FORK_EDITOR_RESOLUTION_CACHE_TTL_MS = 15 * 60_000;
export const FORK_APP_DIR_CACHE_MAX_ENTRIES = 32;
export const FORK_EDITOR_PROBE_CACHE_MAX_ENTRIES = 256;

interface AppDirCacheEntry {
  readonly entries: ReadonlyArray<string>;
  readonly expiresAtMs: number;
}

interface EditorProbeCacheEntry {
  readonly mtimeMs: number;
  readonly accepted: boolean;
  readonly expiresAtMs: number;
}

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

export function makeForkEditorResolutionHooks(
  ttlMs: number = FORK_EDITOR_RESOLUTION_CACHE_TTL_MS,
): EditorResolutionHooksService {
  const appDirCache = new Map<string, AppDirCacheEntry>();
  const probeCache = new Map<string, EditorProbeCacheEntry>();

  const readApplicationDirectory: EditorResolutionHooksService["readApplicationDirectory"] =
    Effect.fnUntraced(function* <R>(
      root: string,
      read: () => Effect.Effect<ReadonlyArray<string>, never, R>,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const cached = appDirCache.get(root);
      if (cached !== undefined && now < cached.expiresAtMs) {
        setBoundedLru(appDirCache, root, cached, FORK_APP_DIR_CACHE_MAX_ENTRIES);
        return cached.entries;
      }
      const entries = yield* read();
      setBoundedLru(
        appDirCache,
        root,
        { entries, expiresAtMs: now + ttlMs },
        FORK_APP_DIR_CACHE_MAX_ENTRIES,
      );
      return entries;
    });

  const memoizeEditorCommandProbe: EditorResolutionHooksService["memoizeEditorCommandProbe"] =
    Effect.fnUntraced(function* <R>(
      command: string,
      isZed: boolean,
      probe: () => Effect.Effect<boolean, never, R>,
    ) {
      const fs = yield* FileSystem.FileSystem;
      const info = yield* fs.stat(command).pipe(Effect.option);
      const mtimeMs = Option.flatMap(info, (file) => file.mtime).pipe(
        Option.map((date) => date.getTime()),
        Option.getOrNull,
      );
      if (mtimeMs === null) return yield* probe();

      const now = yield* Clock.currentTimeMillis;
      const key = `${command}\u0000${isZed ? "1" : "0"}`;
      const cached = probeCache.get(key);
      if (cached !== undefined && cached.mtimeMs === mtimeMs && now < cached.expiresAtMs) {
        setBoundedLru(probeCache, key, cached, FORK_EDITOR_PROBE_CACHE_MAX_ENTRIES);
        return cached.accepted;
      }
      const accepted = yield* probe();
      setBoundedLru(
        probeCache,
        key,
        { mtimeMs, accepted, expiresAtMs: now + ttlMs },
        FORK_EDITOR_PROBE_CACHE_MAX_ENTRIES,
      );
      return accepted;
    });

  return { readApplicationDirectory, memoizeEditorCommandProbe };
}
