/**
 * Fork add-on(serve-efficiency): raises open-PR lookup cache TTL to 180s and skips
 * background host PR lookups on non-fork repository default branches.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export const FORK_PR_LOOKUP_CACHE_TTL = Duration.millis(180_000);

export function isDefaultBranchName(branch: string, defaultBranch: string | null): boolean {
  return (
    branch === defaultBranch ||
    (defaultBranch === null && (branch === "main" || branch === "master"))
  );
}

export function shouldSkipBackgroundDefaultBranchPrLookup(input: {
  readonly background: boolean;
  readonly branch: string;
  readonly defaultBranch: string | null;
  readonly isCrossRepository: boolean;
}): boolean {
  return (
    input.background &&
    !input.isCrossRepository &&
    isDefaultBranchName(input.branch, input.defaultBranch)
  );
}

export const shouldSkipBackgroundDefaultBranchLookupEarly = Effect.fnUntraced(function* (input: {
  readonly background: boolean;
  readonly branch: string;
  readonly defaultBranch: string | null;
  readonly remoteNames: ReadonlyArray<string>;
  readonly remoteName: string | null;
  readonly defaultRemoteName: string;
  readonly upstreamRef: string | null;
  readonly readGhResolved: () => Effect.Effect<string | null>;
}) {
  if (!input.background || !isDefaultBranchName(input.branch, input.defaultBranch)) return false;
  if (input.remoteNames.length !== 1) return false;
  if (input.remoteName !== null && input.remoteName !== input.defaultRemoteName) return false;
  if (
    input.upstreamRef !== null &&
    input.upstreamRef !== `${input.defaultRemoteName}/${input.branch}`
  ) {
    return false;
  }
  const ghResolved = yield* input.readGhResolved();
  const normalized = ghResolved?.trim().toLowerCase() ?? "";
  return normalized.length === 0 || normalized === "base";
});
