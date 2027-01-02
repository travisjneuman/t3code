// oxlint-disable effecttsgo/node-builtin-import -- fast non-blocking git numstat check (200 ms timeout) and SHA-256 brief hashing with zero extra Effect service requirements.
/**
 * Fork add-on(agent-instructions): review delegation governor enforcing max 2 rounds,
 * <15-line doc/copy short-circuit, singleflight coalescing, and >=0.88 Jaccard deduplication.
 */
import type { AgentReviewRounds } from "@t3tools/contracts/forkExports";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

/** Server-enforced hard cap on review rounds per scope, even under `"until-clean"`. */
export const FORK_REVIEW_MAX_ROUNDS = 2;

/** Strict upper bound (exclusive) on changed lines for doc/copy-only short-circuiting. */
export const FORK_REVIEW_DOC_SHORT_CIRCUIT_MAX_LINES = 15;

/** Minimum normalized token Jaccard similarity to treat two review briefs as duplicates. */
export const FORK_REVIEW_FUZZY_JACCARD_THRESHOLD = 0.88;

const MAX_TRACKED_SCOPES = 256;
const MAX_IN_FLIGHT_ENTRIES = 128;
const MAX_RECENT_BRIEFS_PER_SCOPE = 32;
const REVIEW_ROUND_TTL_MS = 30 * 60 * 1_000;
const RECENT_BRIEF_TTL_MS = 10 * 60 * 1_000;
const IN_FLIGHT_TTL_MS = 15 * 60 * 1_000;
const GIT_DIFF_TIMEOUT_MS = 200;
const MAX_GIT_DIFF_BUFFER_BYTES = 256 * 1024;

const DOC_EXTENSION_RE = /\.(?:md|mdx|markdown|txt|rst|adoc|asciidoc|org)$/i;
const DOC_BASENAME_RE =
  /^(?:readme|changelog|changes|history|license|licence|notice|copying|authors|contributors|contributing|security|trademark|code_of_conduct)(?:\.[a-z0-9_-]+)?$/i;
const COPY_CATALOG_PATH_RE =
  /(?:^|\/)(?:translations|fork-translations|locales|i18n|copy)\/[^/]+\.(?:json|yaml|yml|toml|po|pot|strings|arb)$/i;
const REVIEW_ROLE_SET = new Set(["review", "reviewer"]);

export interface ReviewDiffFileStat {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface ReviewDiffSummary {
  readonly files: ReadonlyArray<ReviewDiffFileStat>;
  readonly totalChangedLines?: number;
  readonly fingerprint?: string;
}

export interface ReviewDocShortCircuitResult {
  readonly shortCircuit: boolean;
  readonly totalChangedLines: number;
  readonly reason?: string;
}

export interface ReviewGovernorEvaluateInput {
  /** Stable scope identifier (typically root thread id or root thread + turn scope). */
  readonly scopeKey: string;
  /** Review prompt / brief text. */
  readonly brief: string;
  /** Effective `agentReviewRounds` setting (server still caps at `FORK_REVIEW_MAX_ROUNDS`). */
  readonly reviewRoundsSetting?: AgentReviewRounds | string | undefined;
  /** Current workspace diff summary, when available. */
  readonly diffSummary?: ReviewDiffSummary | null | undefined;
  /** Optional explicit diff fingerprint for recent-brief deduplication. */
  readonly diffFingerprint?: string | undefined;
  /** Current epoch milliseconds. */
  readonly now: number;
}

export type ReviewGovernorDecision =
  | {
      readonly kind: "allow";
      readonly round: number;
      readonly maxRounds: number;
      readonly reservationKey: string;
    }
  | {
      readonly kind: "deny_max_rounds";
      readonly currentRounds: number;
      readonly maxRounds: number;
      readonly reason: string;
    }
  | {
      readonly kind: "short_circuit_doc_copy";
      readonly totalChangedLines: number;
      readonly reason: string;
    }
  | {
      readonly kind: "coalesce_in_flight";
      readonly existingTaskId: string | null;
      readonly similarity: number;
      readonly reason: string;
    }
  | {
      readonly kind: "dedupe_recent_brief";
      readonly existingTaskId: string | null;
      readonly similarity: number;
      readonly reason: string;
    };

interface ScopeRoundState {
  count: number;
  updatedAtMs: number;
  expiresAtMs: number;
}

interface InFlightReviewEntry {
  readonly reservationKey: string;
  readonly scopeKey: string;
  readonly briefHash: string;
  readonly tokens: ReadonlySet<string>;
  readonly diffFingerprint: string | null;
  taskId: string | null;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

interface RecentReviewBriefEntry {
  readonly briefHash: string;
  readonly tokens: ReadonlySet<string>;
  readonly diffFingerprint: string | null;
  readonly taskId: string | null;
  readonly recordedAtMs: number;
  readonly expiresAtMs: number;
}

interface CoalescedInFlightRecord {
  readonly scopeKey: string;
  readonly briefHash: string;
  readonly tokens: ReadonlySet<string>;
  readonly deferred: Deferred.Deferred<unknown, unknown>;
  readonly expiresAtMs: number;
}

function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

/** Whether a delegation role string designates a review worker. */
export function isReviewDelegationRole(role: string | undefined): boolean {
  if (role === undefined) return false;
  return REVIEW_ROLE_SET.has(role.trim().toLowerCase());
}

/**
 * Server-enforced maximum review rounds. Even `"until-clean"` is capped at
 * `FORK_REVIEW_MAX_ROUNDS` (2).
 */
export function effectiveMaxReviewRounds(setting: AgentReviewRounds | string | undefined): number {
  if (setting === "once") {
    return 1;
  }
  return FORK_REVIEW_MAX_ROUNDS;
}

/** Returns true when a repo-relative path is purely documentation or UI/i18n copy. */
export function isDocOrCopyPath(filePath: string): boolean {
  const normalized = filePath
    .replace(/\\/g, "/")
    .trim()
    .replace(/^\.?\//, "");
  if (normalized.length === 0) return false;
  if (DOC_EXTENSION_RE.test(normalized)) return true;
  if (COPY_CATALOG_PATH_RE.test(normalized)) return true;
  const slashIndex = normalized.lastIndexOf("/");
  const basename = slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
  return DOC_BASENAME_RE.test(basename);
}

/** Parses `git diff --numstat` output into a structured diff summary with a stable fingerprint. */
export function parseGitNumstat(numstatOutput: string): ReviewDiffSummary {
  const files: Array<ReviewDiffFileStat> = [];
  let totalChangedLines = 0;
  for (const rawLine of numstatOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const additions = parts[0] === "-" ? 1 : Math.max(0, Number.parseInt(parts[0] ?? "0", 10) || 0);
    const deletions = parts[1] === "-" ? 1 : Math.max(0, Number.parseInt(parts[1] ?? "0", 10) || 0);
    const path = parts.slice(2).join("\t").trim();
    if (path.length === 0) continue;
    files.push({ path, additions, deletions });
    totalChangedLines += additions + deletions;
  }
  const fingerprint =
    files.length === 0
      ? undefined
      : sha256Hex(
          files
            .map((file) => `${file.path}:${file.additions}:${file.deletions}`)
            .toSorted()
            .join("\n"),
        ).slice(0, 16);
  return {
    files,
    totalChangedLines,
    ...(fingerprint === undefined ? {} : { fingerprint }),
  };
}

/**
 * Evaluates the `< 15`-line doc/copy-only diff short-circuit.
 * Returns `shortCircuit: true` only when there is at least one changed file, every changed file
 * is a doc or copy file, and total changed lines (`additions + deletions`) is strictly `< 15`.
 */
export function shouldShortCircuitDocCopyReview(
  diff: ReviewDiffSummary | null | undefined,
): ReviewDocShortCircuitResult {
  if (diff === null || diff === undefined || diff.files.length === 0) {
    return { shortCircuit: false, totalChangedLines: 0 };
  }
  const totalChangedLines =
    diff.totalChangedLines ??
    diff.files.reduce(
      (sum, file) => sum + Math.max(0, file.additions) + Math.max(0, file.deletions),
      0,
    );
  if (
    totalChangedLines < FORK_REVIEW_DOC_SHORT_CIRCUIT_MAX_LINES &&
    diff.files.every((file) => isDocOrCopyPath(file.path))
  ) {
    return {
      shortCircuit: true,
      totalChangedLines,
      reason: `Review short-circuited: doc/copy-only diff (${totalChangedLines} changed lines < ${FORK_REVIEW_DOC_SHORT_CIRCUIT_MAX_LINES}) needs no external review worker.`,
    };
  }
  return { shortCircuit: false, totalChangedLines };
}

/**
 * Normalizes a review brief into a deterministic token set for fuzzy Jaccard deduplication.
 * Preserves paths, identifiers, and numbers while stripping markdown/punctuation noise.
 */
export function tokenizeReviewBrief(text: string): ReadonlySet<string> {
  const normalized = text
    .toLowerCase()
    .replace(/\r\n?/g, "\n")
    .replace(/[`*_~>#|[\](){}"',;:!?]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length === 0) return new Set();
  const tokens = new Set<string>();
  for (const part of normalized.split(" ")) {
    const cleaned = part.replace(/^[.-]+|[.-]+$/g, "");
    if (cleaned.length > 0) {
      tokens.add(cleaned);
    }
  }
  return tokens;
}

function jaccardFromTokenSets(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) {
      intersection += 1;
    }
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Computes fuzzy Jaccard similarity (`0..1`) between two review briefs. */
export function computeBriefJaccardSimilarity(left: string, right: string): number {
  const leftNormalized = left.trim().replace(/\s+/g, " ").toLowerCase();
  const rightNormalized = right.trim().replace(/\s+/g, " ").toLowerCase();
  if (leftNormalized.length === 0 || rightNormalized.length === 0) return 0;
  if (leftNormalized === rightNormalized) return 1;
  return jaccardFromTokenSets(
    tokenizeReviewBrief(leftNormalized),
    tokenizeReviewBrief(rightNormalized),
  );
}

function runGitNumstat(cwd: string, args: ReadonlyArray<string>): Effect.Effect<string | null> {
  return Effect.callback<string | null>((resume) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(value));
    };

    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.execFile(
        "git",
        ["--no-optional-locks", ...args],
        {
          cwd,
          timeout: GIT_DIFF_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: MAX_GIT_DIFF_BUFFER_BYTES,
          windowsHide: true,
          env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        },
        (error, stdout) => {
          finish(error === null ? stdout : null);
        },
      );
    } catch {
      finish(null);
      return;
    }

    return Effect.sync(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Child already exited.
      }
    });
  }).pipe(
    Effect.timeoutOption(Duration.millis(GIT_DIFF_TIMEOUT_MS)),
    Effect.map((option) => (Option.isSome(option) ? option.value : null)),
  );
}

/**
 * Reads a bounded `git diff --numstat HEAD` plus untracked files (`git ls-files --others --exclude-standard`)
 * summary for `cwd` (200 ms timeout, lock-free) so new untracked source files never falsely trip
 * doc/copy-only short-circuiting. Returns `null` when unavailable or when no changes exist.
 */
export const readWorkingTreeDiffSummary = Effect.fn(
  "ForkReviewGovernor.readWorkingTreeDiffSummary",
)(function* (cwd: string | undefined): Effect.fn.Return<ReviewDiffSummary | null> {
  if (cwd === undefined || cwd.trim().length === 0) return null;
  const [diffOutput, untrackedOutput] = yield* Effect.all(
    [
      runGitNumstat(cwd, ["diff", "--numstat", "HEAD"]),
      runGitNumstat(cwd, ["ls-files", "--others", "--exclude-standard"]),
    ],
    { concurrency: 2 },
  );
  if (diffOutput === null && untrackedOutput === null) return null;
  const parsed: ReviewDiffSummary =
    diffOutput !== null ? parseGitNumstat(diffOutput) : { files: [], totalChangedLines: 0 };
  const untrackedFiles =
    untrackedOutput === null
      ? []
      : untrackedOutput
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
  if (parsed.files.length === 0 && untrackedFiles.length === 0) return null;
  if (untrackedFiles.length === 0) return parsed;
  const seenPaths = new Set(parsed.files.map((entry) => entry.path));
  const mergedFiles: Array<ReviewDiffFileStat> = [...parsed.files];
  let addedLines = 0;
  for (const file of untrackedFiles) {
    if (seenPaths.has(file)) continue;
    seenPaths.add(file);
    // Treat each untracked non-doc file as exceeding the tiny doc/copy line threshold.
    const additions = isDocOrCopyPath(file) ? 1 : FORK_REVIEW_DOC_SHORT_CIRCUIT_MAX_LINES + 1;
    mergedFiles.push({ path: file, additions, deletions: 0 });
    addedLines += additions;
  }
  const baseTotal =
    parsed.totalChangedLines ??
    parsed.files.reduce((sum, entry) => sum + entry.additions + entry.deletions, 0);
  return {
    files: mergedFiles,
    totalChangedLines: baseTotal + addedLines,
  };
});

function pruneMapBySize<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export class ForkReviewGovernor {
  private readonly scopeRounds = new Map<string, ScopeRoundState>();
  private readonly inFlight = new Map<string, InFlightReviewEntry>();
  private readonly recentBriefs = new Map<string, Array<RecentReviewBriefEntry>>();
  private readonly coalescedEffects = new Map<string, CoalescedInFlightRecord>();
  private sequence = 0;

  private prune(now: number): void {
    for (const [key, entry] of this.scopeRounds) {
      if (entry.expiresAtMs <= now || entry.updatedAtMs > now) {
        this.scopeRounds.delete(key);
      }
    }
    pruneMapBySize(this.scopeRounds, MAX_TRACKED_SCOPES);

    for (const [key, entry] of this.inFlight) {
      if (entry.expiresAtMs <= now || entry.createdAtMs > now) {
        this.inFlight.delete(key);
      }
    }
    pruneMapBySize(this.inFlight, MAX_IN_FLIGHT_ENTRIES);

    for (const [scopeKey, entries] of this.recentBriefs) {
      const active = entries.filter(
        (entry) => entry.expiresAtMs > now && entry.recordedAtMs <= now,
      );
      if (active.length === 0) {
        this.recentBriefs.delete(scopeKey);
      } else {
        this.recentBriefs.set(scopeKey, active.slice(-MAX_RECENT_BRIEFS_PER_SCOPE));
      }
    }
    pruneMapBySize(this.recentBriefs, MAX_TRACKED_SCOPES);

    for (const [key, entry] of this.coalescedEffects) {
      if (entry.expiresAtMs <= now) {
        this.coalescedEffects.delete(key);
      }
    }
    pruneMapBySize(this.coalescedEffects, MAX_IN_FLIGHT_ENTRIES);
  }

  private findMatchingInFlight(
    scopeKey: string,
    briefHash: string,
    tokens: ReadonlySet<string>,
  ): { readonly entry: InFlightReviewEntry; readonly similarity: number } | null {
    let best: { readonly entry: InFlightReviewEntry; readonly similarity: number } | null = null;
    for (const entry of this.inFlight.values()) {
      if (entry.scopeKey !== scopeKey) continue;
      const similarity =
        entry.briefHash === briefHash ? 1 : jaccardFromTokenSets(tokens, entry.tokens);
      if (
        similarity >= FORK_REVIEW_FUZZY_JACCARD_THRESHOLD &&
        (best === null || similarity > best.similarity)
      ) {
        best = { entry, similarity };
      }
    }
    return best;
  }

  private findMatchingRecentBrief(
    scopeKey: string,
    briefHash: string,
    tokens: ReadonlySet<string>,
    diffFingerprint: string | null,
  ): { readonly entry: RecentReviewBriefEntry; readonly similarity: number } | null {
    const list = this.recentBriefs.get(scopeKey);
    if (list === undefined || list.length === 0) return null;
    let best: { readonly entry: RecentReviewBriefEntry; readonly similarity: number } | null = null;
    for (const entry of list) {
      // Only deduplicate completed reviews when the diff state matches (or neither had a diff fingerprint).
      if (
        diffFingerprint !== null &&
        entry.diffFingerprint !== null &&
        entry.diffFingerprint !== diffFingerprint
      ) {
        continue;
      }
      const similarity =
        entry.briefHash === briefHash ? 1 : jaccardFromTokenSets(tokens, entry.tokens);
      if (
        similarity >= FORK_REVIEW_FUZZY_JACCARD_THRESHOLD &&
        (best === null || similarity > best.similarity)
      ) {
        best = { entry, similarity };
      }
    }
    return best;
  }

  /**
   * Evaluates doc/copy short-circuit, singleflight coalescing, Jaccard deduplication,
   * and the server-enforced 2-round cap.
   */
  evaluate(input: ReviewGovernorEvaluateInput): ReviewGovernorDecision {
    this.prune(input.now);

    const shortCircuit = shouldShortCircuitDocCopyReview(input.diffSummary);
    if (shortCircuit.shortCircuit) {
      return {
        kind: "short_circuit_doc_copy",
        totalChangedLines: shortCircuit.totalChangedLines,
        reason: shortCircuit.reason!,
      };
    }

    const normalizedBrief = input.brief.trim().replace(/\s+/g, " ").toLowerCase();
    const briefHash = sha256Hex(normalizedBrief);
    const tokens = tokenizeReviewBrief(normalizedBrief);
    const diffFingerprint = input.diffFingerprint ?? input.diffSummary?.fingerprint ?? null;

    const inFlightMatch = this.findMatchingInFlight(input.scopeKey, briefHash, tokens);
    if (inFlightMatch !== null) {
      const pct = Math.round(inFlightMatch.similarity * 100);
      const taskNote =
        inFlightMatch.entry.taskId === null ? "" : ` (taskId ${inFlightMatch.entry.taskId})`;
      return {
        kind: "coalesce_in_flight",
        existingTaskId: inFlightMatch.entry.taskId,
        similarity: inFlightMatch.similarity,
        reason: `Review coalesced with an identical or near-identical in-flight review (${pct}% brief similarity)${taskNote}. Wait for the active review worker instead of launching a duplicate.`,
      };
    }

    const recentMatch = this.findMatchingRecentBrief(
      input.scopeKey,
      briefHash,
      tokens,
      diffFingerprint,
    );
    if (recentMatch !== null) {
      const pct = Math.round(recentMatch.similarity * 100);
      const taskNote =
        recentMatch.entry.taskId === null ? "" : ` (taskId ${recentMatch.entry.taskId})`;
      return {
        kind: "dedupe_recent_brief",
        existingTaskId: recentMatch.entry.taskId,
        similarity: recentMatch.similarity,
        reason: `Duplicate review brief skipped (${pct}% similarity to a recent review for the same diff)${taskNote}. Update the code or brief with specific new findings before requesting another review.`,
      };
    }

    const maxRounds = effectiveMaxReviewRounds(input.reviewRoundsSetting);
    const currentState = this.scopeRounds.get(input.scopeKey);
    const currentRounds = currentState?.count ?? 0;
    if (currentRounds >= maxRounds) {
      return {
        kind: "deny_max_rounds",
        currentRounds,
        maxRounds,
        reason: `Review round limit reached (${currentRounds} of ${maxRounds} server-enforced review rounds already run for this scope). Finalize directly or surface remaining findings to the user.`,
      };
    }

    const nextRound = currentRounds + 1;
    this.scopeRounds.set(input.scopeKey, {
      count: nextRound,
      updatedAtMs: input.now,
      expiresAtMs: input.now + REVIEW_ROUND_TTL_MS,
    });
    pruneMapBySize(this.scopeRounds, MAX_TRACKED_SCOPES);

    this.sequence += 1;
    const reservationKey = `${input.scopeKey}\0${this.sequence}\0${briefHash.slice(0, 12)}`;
    this.inFlight.set(reservationKey, {
      reservationKey,
      scopeKey: input.scopeKey,
      briefHash,
      tokens,
      diffFingerprint,
      taskId: null,
      createdAtMs: input.now,
      expiresAtMs: input.now + IN_FLIGHT_TTL_MS,
    });
    pruneMapBySize(this.inFlight, MAX_IN_FLIGHT_ENTRIES);

    return {
      kind: "allow",
      round: nextRound,
      maxRounds,
      reservationKey,
    };
  }

  /** Associates the launched delegated `taskId` with an active review reservation. */
  markInFlightStarted(reservationKey: string, taskId: string | null): void {
    const entry = this.inFlight.get(reservationKey);
    if (entry !== undefined) {
      entry.taskId = taskId;
    }
  }

  /** Marks an in-flight review completed and records its brief for recent-brief deduplication. */
  markCompleted(reservationKey: string, taskId: string | null, now: number): void {
    const entry = this.inFlight.get(reservationKey);
    if (entry === undefined) return;
    this.inFlight.delete(reservationKey);
    const list = this.recentBriefs.get(entry.scopeKey) ?? [];
    list.push({
      briefHash: entry.briefHash,
      tokens: entry.tokens,
      diffFingerprint: entry.diffFingerprint,
      taskId: taskId ?? entry.taskId,
      recordedAtMs: now,
      expiresAtMs: now + RECENT_BRIEF_TTL_MS,
    });
    if (list.length > MAX_RECENT_BRIEFS_PER_SCOPE) {
      list.splice(0, list.length - MAX_RECENT_BRIEFS_PER_SCOPE);
    }
    this.recentBriefs.set(entry.scopeKey, list);
    pruneMapBySize(this.recentBriefs, MAX_TRACKED_SCOPES);
  }

  /**
   * Releases an in-flight reservation when launch fails before execution, rolling back the
   * incremented round counter so failed launches never burn a review round.
   */
  markFailed(reservationKey: string): void {
    const entry = this.inFlight.get(reservationKey);
    if (entry === undefined) return;
    this.inFlight.delete(reservationKey);
    const state = this.scopeRounds.get(entry.scopeKey);
    if (state !== undefined && state.count > 0) {
      state.count -= 1;
      if (state.count === 0) {
        this.scopeRounds.delete(entry.scopeKey);
      }
    }
  }

  /**
   * In-flight singleflight coalescing wrapper for Effect-based review executions: concurrent
   * callers with identical or `>= 0.88` Jaccard-similar briefs in the same `scopeKey` share
   * a single execution and receive its settled result.
   */
  coalesceInFlight<A, E>(
    input: {
      readonly scopeKey: string;
      readonly brief: string;
      readonly now: number;
    },
    run: () => Effect.Effect<A, E>,
  ): Effect.Effect<
    { readonly coalesced: boolean; readonly similarity: number; readonly value: A },
    E
  > {
    const self = this;
    return Effect.gen(function* () {
      self.prune(input.now);
      const normalizedBrief = input.brief.trim().replace(/\s+/g, " ").toLowerCase();
      const briefHash = sha256Hex(normalizedBrief);
      const tokens = tokenizeReviewBrief(normalizedBrief);

      for (const record of self.coalescedEffects.values()) {
        if (record.scopeKey !== input.scopeKey) continue;
        const similarity =
          record.briefHash === briefHash ? 1 : jaccardFromTokenSets(tokens, record.tokens);
        if (similarity >= FORK_REVIEW_FUZZY_JACCARD_THRESHOLD) {
          const shared = yield* Deferred.await(record.deferred as Deferred.Deferred<A, E>);
          return { coalesced: true, similarity, value: shared };
        }
      }

      const deferred = yield* Deferred.make<A, E>();
      self.sequence += 1;
      const key = `${input.scopeKey}\0sf:${self.sequence}\0${briefHash.slice(0, 12)}`;
      self.coalescedEffects.set(key, {
        scopeKey: input.scopeKey,
        briefHash,
        tokens,
        deferred: deferred as Deferred.Deferred<unknown, unknown>,
        expiresAtMs: input.now + IN_FLIGHT_TTL_MS,
      });
      pruneMapBySize(self.coalescedEffects, MAX_IN_FLIGHT_ENTRIES);

      const value = yield* run().pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            self.coalescedEffects.delete(key);
            if (Exit.isSuccess(exit)) {
              yield* Deferred.succeed(deferred, exit.value);
            } else {
              yield* Deferred.failCause(deferred, exit.cause);
            }
          }),
        ),
      );
      return { coalesced: false, similarity: 1, value };
    });
  }

  /** Clears state for one scope, or all scopes when omitted. */
  resetScope(scopeKey?: string): void {
    if (scopeKey === undefined) {
      this.scopeRounds.clear();
      this.inFlight.clear();
      this.recentBriefs.clear();
      this.coalescedEffects.clear();
      return;
    }
    this.scopeRounds.delete(scopeKey);
    this.recentBriefs.delete(scopeKey);
    for (const [key, entry] of this.inFlight) {
      if (entry.scopeKey === scopeKey) this.inFlight.delete(key);
    }
    for (const [key, entry] of this.coalescedEffects) {
      if (entry.scopeKey === scopeKey) this.coalescedEffects.delete(key);
    }
  }
}

/** Shared server-process review governor instance. */
export const forkReviewGovernor = new ForkReviewGovernor();
