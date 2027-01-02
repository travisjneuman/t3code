/**
 * Fork add-on(serve-efficiency): bounded TTL favicon cache (30m positive, 10m negative/missing-root)
 * and top-level candidate pre-filtering.
 * @module project/forkFaviconCacheHooks
 */
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

export const FORK_FAVICON_CACHE_MAX_ENTRIES = 512;
export const FORK_FAVICON_POSITIVE_CACHE_TTL_MS = 30 * 60 * 1000;
export const FORK_FAVICON_NEGATIVE_CACHE_TTL_MS = 10 * 60 * 1000;
export const FORK_FAVICON_CACHE_TTL_MS = FORK_FAVICON_POSITIVE_CACHE_TTL_MS;

const isWorkspaceRootNotExistsError = Schema.is(WorkspacePaths.WorkspaceRootNotExistsError);

function isMissingWorkspaceRootError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { readonly operation?: unknown; readonly cause?: unknown };
  return (
    candidate.operation === "normalize-workspace" && isWorkspaceRootNotExistsError(candidate.cause)
  );
}

type FaviconCacheEntry<E> =
  | {
      readonly kind: "value";
      readonly cwd: string;
      readonly value: string | null;
      readonly expiresAtMs: number;
    }
  | {
      readonly kind: "error";
      readonly cwd: string;
      readonly error: E;
      readonly expiresAtMs: number;
    };

export interface ForkFaviconCache<E = never> {
  readonly get: (key: string) => Effect.Effect<Option.Option<string | null>>;
  readonly getError: (key: string) => Effect.Effect<Option.Option<E>>;
  readonly set: (key: string, cwd: string, value: string | null) => Effect.Effect<void>;
  readonly setError: (key: string, cwd: string, error: E) => Effect.Effect<void>;
  readonly deleteKey: (key: string) => Effect.Effect<void>;
  readonly invalidateCwd: (cwd: string) => Effect.Effect<void>;
}

export function makeForkFaviconCache<E = never>(
  maxEntries = FORK_FAVICON_CACHE_MAX_ENTRIES,
  positiveTtlMs = FORK_FAVICON_POSITIVE_CACHE_TTL_MS,
  negativeTtlMs = FORK_FAVICON_NEGATIVE_CACHE_TTL_MS,
): ForkFaviconCache<E> {
  const entries = new Map<string, FaviconCacheEntry<E>>();

  const evictIfNeeded = () => {
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  };

  const getEntry = Effect.fnUntraced(function* (
    key: string,
  ): Effect.fn.Return<FaviconCacheEntry<E> | undefined> {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    const now = yield* Clock.currentTimeMillis;
    if (now >= entry.expiresAtMs) {
      entries.delete(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  });

  const get = Effect.fnUntraced(function* (
    key: string,
  ): Effect.fn.Return<Option.Option<string | null>> {
    const entry = yield* getEntry(key);
    return entry?.kind === "value" ? Option.some(entry.value) : Option.none();
  });

  const getError = Effect.fnUntraced(function* (key: string): Effect.fn.Return<Option.Option<E>> {
    const entry = yield* getEntry(key);
    return entry?.kind === "error" ? Option.some(entry.error) : Option.none();
  });

  const set = Effect.fnUntraced(function* (
    key: string,
    cwd: string,
    value: string | null,
  ): Effect.fn.Return<void> {
    const ttlMs = value === null ? negativeTtlMs : positiveTtlMs;
    const expiresAtMs = (yield* Clock.currentTimeMillis) + ttlMs;
    entries.delete(key);
    entries.set(key, { kind: "value", cwd, value, expiresAtMs });
    evictIfNeeded();
  });

  const setError = Effect.fnUntraced(function* (
    key: string,
    cwd: string,
    error: E,
  ): Effect.fn.Return<void> {
    const expiresAtMs = (yield* Clock.currentTimeMillis) + negativeTtlMs;
    entries.delete(key);
    entries.set(key, { kind: "error", cwd, error, expiresAtMs });
    evictIfNeeded();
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

  return { get, getError, set, setError, deleteKey, invalidateCwd };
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
  const forkFaviconCache = makeForkFaviconCache<E>();

  const loadAndCache = (key: string, cwd: string) =>
    Cache.get(input.faviconCache, key).pipe(
      Effect.tap((resolved) => forkFaviconCache.set(key, cwd, resolved)),
      Effect.tapError((error) =>
        isMissingWorkspaceRootError(error)
          ? forkFaviconCache.setError(key, cwd, error)
          : Effect.void,
      ),
    );

  const resolvePath = Effect.fn("ProjectFaviconResolver.resolvePath")(function* (
    cwd: string,
    faviconPath?: string,
  ): Effect.fn.Return<string | null, E> {
    const key = input.faviconCacheKey(cwd, faviconPath);
    const cachedError = yield* forkFaviconCache.getError(key);
    if (Option.isSome(cachedError)) {
      return yield* Effect.fail(cachedError.value);
    }
    const fastCached = yield* forkFaviconCache.get(key);
    const cached = Option.isSome(fastCached) ? fastCached.value : yield* loadAndCache(key, cwd);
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
    return yield* loadAndCache(key, cwd);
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
