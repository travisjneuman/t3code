/**
 * Fork add-on(serve-efficiency): checksum-gated cache for >1 MB index staged-only
 * `git diff --cached` fallback checks during checkpoint capture.
 */
import * as Effect from "effect/Effect";

import type * as VcsDriver from "./VcsDriver.ts";

export interface GitVcsDriverHooksDeps {
  readonly execute: VcsDriver.VcsDriver["Service"]["execute"];
  readonly checksum: (indexPath: string) => Effect.Effect<string | null>;
  readonly resolveDirectIndexPath: (cwd: string) => Effect.Effect<string | null>;
  readonly setBounded: <A>(cache: Map<string, A>, key: string, value: A) => void;
}

export interface StagedAdditionsCheckInput {
  readonly operation: string;
  readonly cwd: string;
  readonly indexPath: string | null | undefined;
  readonly head: string | undefined;
  readonly excludePaths: ReadonlyArray<string> | undefined;
  readonly excludedPathspecs: ReadonlyArray<string>;
}

const stagedAdditionsCaches = new WeakMap<
  VcsDriver.VcsDriver["Service"]["execute"],
  Map<string, boolean>
>();

const runHasStagedAdditions = Effect.fnUntraced(function* (
  deps: GitVcsDriverHooksDeps,
  stagedAdditionsCache: Map<string, boolean>,
  input: StagedAdditionsCheckInput,
) {
  const { execute, checksum, resolveDirectIndexPath, setBounded } = deps;
  const userIndex = input.indexPath ?? (yield* resolveDirectIndexPath(input.cwd));
  const checksumBefore =
    input.head !== undefined && userIndex !== null ? yield* checksum(userIndex) : null;
  const cacheKey =
    input.head !== undefined && checksumBefore !== null
      ? `${input.cwd}\0${input.head}\0${checksumBefore}\0${(input.excludePaths ?? []).join("\0")}`
      : null;
  if (cacheKey !== null) {
    const cached = stagedAdditionsCache.get(cacheKey);
    if (cached !== undefined) {
      setBounded(stagedAdditionsCache, cacheKey, cached);
      return cached;
    }
  }
  const staged = yield* execute({
    operation: input.operation,
    cwd: input.cwd,
    args: [
      "-c",
      "core.quotePath=true",
      // Not --no-relative, which Git before 2.28 rejects.
      "-c",
      "diff.relative=false",
      "diff",
      "--cached",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--ignore-submodules=none",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--ita-visible-in-index",
      "--diff-filter=A",
      ...(input.head === undefined ? [] : [input.head]),
      "--",
      ".",
      ...input.excludedPathspecs,
    ],
    env: { GIT_OPTIONAL_LOCKS: "0" },
    maxOutputBytes: 1,
    outputMode: "truncate",
  });
  const hasStaged = staged.stdout.length > 0;
  if (cacheKey !== null && userIndex !== null) {
    const checksumAfter = yield* checksum(userIndex);
    if (checksumAfter === checksumBefore) {
      setBounded(stagedAdditionsCache, cacheKey, hasStaged);
    }
  }
  return hasStaged;
});

/** Check staged-only additions using a per-driver checksum-gated cache. */
export const hasStagedAdditions = Effect.fnUntraced(function* (
  input: GitVcsDriverHooksDeps & StagedAdditionsCheckInput,
) {
  let cache = stagedAdditionsCaches.get(input.execute);
  if (cache === undefined) {
    cache = new Map<string, boolean>();
    stagedAdditionsCaches.set(input.execute, cache);
  }
  return yield* runHasStagedAdditions(input, cache, input);
});

export const make = (deps: GitVcsDriverHooksDeps) => {
  const stagedAdditionsCache = new Map<string, boolean>();
  return {
    hasStagedAdditions: (input: StagedAdditionsCheckInput) =>
      runHasStagedAdditions(deps, stagedAdditionsCache, input),
  };
};
