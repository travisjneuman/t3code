/**
 * Fork add-on(serve-efficiency): bounded 5-minute (root, mtimeMs) cache for folder discovery
 * and heavy build/artifact directory filtering for depth-2 scans.
 */
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

export const FORK_DISCOVER_FOLDERS_TTL_MS = 5 * 60_000;
export const FORK_DISCOVER_FOLDERS_MAX_ENTRIES = 512;

export const FORK_SKIPPED_DISCOVERY_DIRS: ReadonlySet<string> = new Set([
  "dist",
  "build",
  "target",
  "vendor",
  ".next",
  ".turbo",
  "out",
  "coverage",
]);

export const isSkippedDiscoveryDirectory = (name: string): boolean =>
  FORK_SKIPPED_DISCOVERY_DIRS.has(name);

interface DiscoverCacheEntry {
  readonly mtimeMs: number;
  readonly t3JsonMtimeMs: number | null;
  readonly expiresAtMs: number;
  readonly folders: ReadonlyArray<ProjectTrackedFolder>;
}

const cachesByFileSystem = new WeakMap<FileSystem.FileSystem, Map<string, DiscoverCacheEntry>>();

function cacheForFileSystem(fileSystem: FileSystem.FileSystem): Map<string, DiscoverCacheEntry> {
  let cache = cachesByFileSystem.get(fileSystem);
  if (cache === undefined) {
    cache = new Map();
    cachesByFileSystem.set(fileSystem, cache);
  }
  return cache;
}

const readMtimeMs = Effect.fnUntraced(function* (
  statTarget: (target: string) => Effect.Effect<FileSystem.File.Info | undefined>,
  target: string,
) {
  const info = yield* statTarget(target);
  if (info === undefined) return null;
  return Option.match(info.mtime, { onNone: () => null, onSome: (date) => date.getTime() });
});

export const cachedDiscoverFolders = Effect.fnUntraced(function* <R>(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly root: string;
  readonly statTarget: (target: string) => Effect.Effect<FileSystem.File.Info | undefined>;
  readonly compute: Effect.Effect<ReadonlyArray<ProjectTrackedFolder>, never, R>;
  readonly ttlMs?: number;
}) {
  const rootMtimeMs = yield* readMtimeMs(input.statTarget, input.root);
  if (rootMtimeMs === null) return yield* input.compute;

  const t3JsonMtimeMs = yield* readMtimeMs(
    input.statTarget,
    input.path.join(input.root, T3_PROJECT_FILE_NAME),
  );
  const now = yield* Clock.currentTimeMillis;
  const cache = cacheForFileSystem(input.fileSystem);
  const cached = cache.get(input.root);
  if (
    cached !== undefined &&
    now < cached.expiresAtMs &&
    cached.mtimeMs === rootMtimeMs &&
    cached.t3JsonMtimeMs === t3JsonMtimeMs
  ) {
    cache.delete(input.root);
    cache.set(input.root, cached);
    return cached.folders;
  }

  const folders = yield* input.compute;
  cache.delete(input.root);
  if (cache.size >= FORK_DISCOVER_FOLDERS_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(input.root, {
    mtimeMs: rootMtimeMs,
    t3JsonMtimeMs,
    expiresAtMs: now + (input.ttlMs ?? FORK_DISCOVER_FOLDERS_TTL_MS),
    folders,
  });
  return folders;
});
