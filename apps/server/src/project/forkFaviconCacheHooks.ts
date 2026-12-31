/**
 * Fork add-on(serve-efficiency): bounded TTL favicon cache and top-level candidate pre-filtering.
 * @module project/forkFaviconCacheHooks
 */
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";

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

// Probe concurrently but join in list order so lower-ranked probes cannot delay a hit.
// Short-circuit 0/1-item lists to avoid spawning fibers when top-level filtering narrows them.
export const firstInOrder = Effect.fnUntraced(function* <A, E, R>(
  items: ReadonlyArray<A>,
  probe: (item: A) => Effect.Effect<string | null, E, R>,
) {
  if (items.length === 0) return null;
  if (items.length === 1) return yield* probe(items[0]!);
  const fibers = yield* Effect.forEach(items, (item) => Effect.forkDetach(probe(item)));
  for (const fiber of fibers) {
    const found = yield* Fiber.join(fiber);
    if (found) {
      return found;
    }
  }
  return null;
});

/** Pre-filter well-known, source-declared, and fallback favicon candidates by top-level directory entries. */
export const resolveFromProjectFiles = Effect.fnUntraced(function* <E>(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly projectCwd: string;
  readonly faviconCandidates: ReadonlyArray<string>;
  readonly iconSourceFiles: ReadonlyArray<string>;
  readonly fallbackCandidates: ReadonlyArray<string>;
  readonly findExistingFile: (
    projectCwd: string,
    relativeCandidates: ReadonlyArray<string>,
    candidateScope: "workspace" | "filesystem",
  ) => Effect.Effect<string | null, E>;
  readonly findIconFromSource: (
    projectCwd: string,
    sourceFile: string,
  ) => Effect.Effect<string | null, E>;
}) {
  const topLevelNames = yield* readTopLevelEntryNames(input.fileSystem, input.projectCwd);

  const wellKnown = yield* firstInOrder(
    filterCandidatesByTopLevel(input.faviconCandidates, topLevelNames),
    (candidate) => input.findExistingFile(input.projectCwd, [candidate], "workspace"),
  );
  if (wellKnown) {
    return wellKnown;
  }

  const sourceDeclared = yield* firstInOrder(
    filterCandidatesByTopLevel(input.iconSourceFiles, topLevelNames),
    (sourceFile) => input.findIconFromSource(input.projectCwd, sourceFile),
  );
  if (sourceDeclared) {
    return sourceDeclared;
  }

  const fallbackCandidates = filterCandidatesByTopLevel(input.fallbackCandidates, topLevelNames);
  return fallbackCandidates.length === 0
    ? null
    : yield* input.findExistingFile(input.projectCwd, fallbackCandidates, "workspace");
});

/** Wrap Effect's favicon cache with the bounded TTL fast cache and invalidation hooks. */
export function makeCachedResolver<E>(input: {
  readonly faviconCache: Cache.Cache<string, string | null, E>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly faviconCacheKey: (cwd: string, faviconPath?: string) => string;
  readonly parseFaviconCacheKey: (key: string) => {
    readonly cwd: string;
    readonly faviconPath?: string;
  };
  readonly optionOnMissing: <A, R>(
    effect: Effect.Effect<A, PlatformError.PlatformError, R>,
  ) => Effect.Effect<Option.Option<A>, PlatformError.PlatformError, R>;
  readonly makeStatError: (cwd: string, absolutePath: string, cause: unknown) => E;
}) {
  const forkFaviconCache = makeForkFaviconCache();

  const resolvePath = Effect.fn("ProjectFaviconResolver.resolvePath")(function* (
    cwd: string,
    faviconPath?: string,
  ): Effect.fn.Return<string | null, E> {
    const key = input.faviconCacheKey(cwd, faviconPath);
    const fastCached = yield* forkFaviconCache.get(key);
    const cached = Option.isSome(fastCached)
      ? fastCached.value
      : yield* Cache.get(input.faviconCache, key).pipe(
          Effect.tap((resolved) => forkFaviconCache.set(key, cwd, resolved)),
        );
    if (cached === null) {
      return null;
    }

    const stats = yield* input
      .optionOnMissing(input.fileSystem.stat(cached))
      .pipe(Effect.mapError((cause) => input.makeStatError(cwd, cached, cause)));
    if (Option.isSome(stats) && stats.value.type === "File") {
      return cached;
    }

    yield* forkFaviconCache.deleteKey(key);
    yield* Cache.invalidate(input.faviconCache, key);
    return yield* Cache.get(input.faviconCache, key).pipe(
      Effect.tap((resolved) => forkFaviconCache.set(key, cwd, resolved)),
    );
  });

  const invalidate = (cwd: string): Effect.Effect<void> =>
    forkFaviconCache.invalidateCwd(cwd).pipe(
      Effect.andThen(
        Cache.keys(input.faviconCache).pipe(
          Effect.flatMap((keys) =>
            Effect.forEach(
              Array.from(keys).filter((key) => input.parseFaviconCacheKey(key).cwd === cwd),
              (key) => Cache.invalidate(input.faviconCache, key),
              { discard: true },
            ),
          ),
        ),
      ),
    );

  return { resolvePath, invalidate };
}
