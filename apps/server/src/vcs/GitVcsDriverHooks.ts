/**
 * Fork add-on(serve-efficiency): checksum-gated cache for >1 MB index staged-only
 * `git diff --cached` fallback checks during checkpoint capture.
 *
 * @module vcs/GitVcsDriverHooks
 */
import * as Effect from "effect/Effect";

import type * as VcsDriver from "./VcsDriver.ts";

export interface GitVcsDriverHooksDeps {
  readonly execute: VcsDriver.VcsDriver["Service"]["execute"];
  readonly checksum: (indexPath: string) => Effect.Effect<string | null>;
  readonly resolveDirectIndexPath: (cwd: string) => Effect.Effect<string | null>;
  readonly setBounded: <A>(cache: Map<string, A>, key: string, value: A) => void;
}

export const make = (deps: GitVcsDriverHooksDeps) => {
  const { execute, checksum, resolveDirectIndexPath, setBounded } = deps;
  const stagedAdditionsCache = new Map<string, boolean>();

  /**
   * Cache the Git fallback by (cwd, headCommit, indexChecksum, excludedPathsKey) when head is
   * explicit and index checksum is unchanged across the command.
   */
  const hasStagedAdditions = Effect.fnUntraced(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly indexPath: string | null | undefined;
    readonly head: string | undefined;
    readonly excludePaths: ReadonlyArray<string> | undefined;
    readonly excludedPathspecs: ReadonlyArray<string>;
  }) {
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

  return { hasStagedAdditions };
};
