/**
 * Fork add-on(serve-efficiency): bounded LRU caches for immutable `git diff-tree`
 * listings and checksum-gated staged-only `git diff --cached` checks in checkpoint capture.
 *
 * @module vcs/checkpointCaptureIndexHooks
 */
import * as Effect from "effect/Effect";

import type * as VcsDriver from "./VcsDriver.ts";

const DIFF_TREE_CACHE_MAX_ENTRIES = 128;
const DIFF_TREE_CACHE_MAX_ENTRY_BYTES = 512 * 1024;
const DIFF_TREE_CACHE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const STAGED_ADDITIONS_CACHE_MAX_ENTRIES = 128;
const STAGED_ADDITIONS_CACHE_MAX_STDOUT_BYTES = 64 * 1024;
const GIT_OBJECT_ID_PATTERN = /^[0-9a-f]{40,64}$/;

export interface CheckpointCaptureIndexHooksDeps {
  readonly execute: VcsDriver.VcsDriver["Service"]["execute"];
  readonly checksum: (indexPath: string) => Effect.Effect<string | null>;
  readonly operation: string;
  readonly listMaxOutputBytes: number;
  readonly listingMaxBytes: number;
}

export const make = (deps: CheckpointCaptureIndexHooksDeps) => {
  const { execute, checksum, operation, listMaxOutputBytes, listingMaxBytes } = deps;

  // Bounded LRU for immutable (tree, head, cwd) diff-tree listings.
  const diffTreeCache = new Map<string, Uint8Array>();
  let diffTreeCacheBytes = 0;

  const getDiffTreeCache = (key: string): Uint8Array | undefined => {
    const cached = diffTreeCache.get(key);
    if (cached === undefined) return undefined;
    diffTreeCache.delete(key);
    diffTreeCache.set(key, cached);
    return cached;
  };

  const setDiffTreeCache = (key: string, value: Uint8Array): void => {
    if (value.byteLength > DIFF_TREE_CACHE_MAX_ENTRY_BYTES) return;
    const existing = diffTreeCache.get(key);
    if (existing !== undefined) {
      diffTreeCacheBytes -= existing.byteLength;
      diffTreeCache.delete(key);
    }
    diffTreeCache.set(key, value);
    diffTreeCacheBytes += value.byteLength;
    while (
      diffTreeCache.size > DIFF_TREE_CACHE_MAX_ENTRIES ||
      diffTreeCacheBytes > DIFF_TREE_CACHE_MAX_TOTAL_BYTES
    ) {
      const oldestKey = diffTreeCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = diffTreeCache.get(oldestKey);
      diffTreeCache.delete(oldestKey);
      if (oldest !== undefined) diffTreeCacheBytes -= oldest.byteLength;
    }
  };

  // Bounded LRU for >1 MB index staged-only checks in `unchanged`.
  const stagedAdditionsCache = new Map<string, string>();

  const getStagedAdditionsCache = (key: string): string | undefined => {
    const cached = stagedAdditionsCache.get(key);
    if (cached === undefined) return undefined;
    stagedAdditionsCache.delete(key);
    stagedAdditionsCache.set(key, cached);
    return cached;
  };

  const setStagedAdditionsCache = (key: string, value: string): void => {
    stagedAdditionsCache.delete(key);
    stagedAdditionsCache.set(key, value);
    if (stagedAdditionsCache.size > STAGED_ADDITIONS_CACHE_MAX_ENTRIES) {
      const oldestKey = stagedAdditionsCache.keys().next().value;
      if (oldestKey !== undefined) stagedAdditionsCache.delete(oldestKey);
    }
  };

  /** Reuse cached diff-tree chunks for immutable (tree, head, cwd) pairs; null when over limit. */
  const readDiffTreeChunks = Effect.fnUntraced(function* (
    topLevel: string,
    tree: string,
    head: string,
  ) {
    const diffTreeKey =
      GIT_OBJECT_ID_PATTERN.test(tree) && GIT_OBJECT_ID_PATTERN.test(head)
        ? `${topLevel}\0${tree}\0${head}`
        : null;
    const cachedDiffTree = diffTreeKey === null ? undefined : getDiffTreeCache(diffTreeKey);
    if (cachedDiffTree !== undefined) {
      return cachedDiffTree.length > 0 ? [cachedDiffTree] : [];
    }
    const chunks: Uint8Array[] = [];
    let listingBytes = 0;
    yield* execute({
      operation,
      cwd: topLevel,
      args: ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", tree, head],
      maxOutputBytes: 4_096,
      outputMode: "truncate",
      onStdoutChunk: (chunk) => {
        listingBytes += chunk.length;
        if (listingBytes <= listingMaxBytes) chunks.push(chunk);
        else chunks.length = 0;
      },
    });
    if (listingBytes > listingMaxBytes) return null;
    if (diffTreeKey !== null && listingBytes <= DIFF_TREE_CACHE_MAX_ENTRY_BYTES) {
      setDiffTreeCache(diffTreeKey, chunks.length === 0 ? new Uint8Array(0) : Buffer.concat(chunks));
    }
    return chunks;
  });

  /** Cache staged-only diff output by (cwd, headCommit, indexChecksum, excludedPathsKey). */
  const readStagedAdditions = Effect.fnUntraced(function* (input: {
    readonly location: { readonly cwd: string };
    readonly head: string;
    readonly userIndexPath: string;
    readonly excludePaths: ReadonlyArray<string>;
  }) {
    const explicitHead = GIT_OBJECT_ID_PATTERN.test(input.head) ? input.head : undefined;
    const checksumBefore =
      explicitHead !== undefined ? yield* checksum(input.userIndexPath) : null;
    const cacheKey =
      explicitHead !== undefined && checksumBefore !== null
        ? `${input.location.cwd}\0${explicitHead}\0${checksumBefore}\0${input.excludePaths.join("\0")}`
        : null;
    const cached = cacheKey === null ? undefined : getStagedAdditionsCache(cacheKey);
    if (cached !== undefined) return { stdout: cached };
    const additions = yield* execute({
      operation,
      cwd: input.location.cwd,
      args: [
        "-c",
        "diff.relative=false",
        "diff",
        "--cached",
        "--name-only",
        "-z",
        "--no-renames",
        "--ignore-submodules=none",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--ita-visible-in-index",
        "--diff-filter=A",
        ...(explicitHead === undefined ? [] : [explicitHead]),
        "--",
        ".",
        ...input.excludePaths.map((relativePath) => `:(exclude,literal)${relativePath}`),
      ],
      env: { GIT_OPTIONAL_LOCKS: "0" },
      maxOutputBytes: listMaxOutputBytes,
      outputMode: "error",
    });
    if (
      cacheKey !== null &&
      additions.stdout.length <= STAGED_ADDITIONS_CACHE_MAX_STDOUT_BYTES
    ) {
      const checksumAfter = yield* checksum(input.userIndexPath);
      if (checksumAfter === checksumBefore) {
        setStagedAdditionsCache(cacheKey, additions.stdout);
      }
    }
    return { stdout: additions.stdout };
  });

  return { readDiffTreeChunks, readStagedAdditions };
};
