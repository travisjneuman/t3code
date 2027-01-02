// oxlint-disable effecttsgo/node-builtin-import -- fast non-blocking git fingerprint and SHA-256 content-addressed cache with explicit 200 ms timeout and zero extra Effect service requirements.
/**
 * Content-addressed in-memory LRU cache for pure read-only delegated tasks (`research`, `review`,
 * `readonly` with no write intent), keyed by SHA-256 of workspace git state + role + prompt.
 * Fork add-on(fleet-worker-routing).
 *
 * @module agent-instructions/DelegationCache
 */
import type { OrchestratorMcpDelegateTaskResult } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const MAX_CACHE_ENTRIES = 64;
const CACHE_TTL_MS = 10 * 60 * 1_000;
const GIT_FINGERPRINT_TTL_MS = 5_000;
const GIT_FINGERPRINT_TIMEOUT_MS = 200;
const MAX_FINGERPRINT_CACHE_ENTRIES = 64;
const MAX_GIT_BUFFER_BYTES = 256 * 1024;
const MAX_STAT_DIRTY_PATHS = 64;

const PURE_READ_ONLY_ROLES = new Set([
  "research",
  "researcher",
  "review",
  "reviewer",
  "readonly",
  "read-only",
]);

const READ_ONLY_TITLE_PATTERN = /\b(?:read[- ]only|readonly|research|review)\b/i;

const NEGATED_WRITE_CLAUSE_PATTERN =
  /\b(?:do\s+not|don't|never|without|no)\s+(?:edit|modify|write|create|delete|remove|rename|commit|push|change|mutate|touch|apply|patch)[^.\n;]*/gi;

const DIRECT_WRITE_INTENT_PATTERN =
  /\b(?:edit|modify|rewrite|overwrite|create|delete|remove|rename|refactor|implement|patch|commit|push|merge|rebase|cherry-pick|revert|deploy|publish|install|uninstall|format|migrate)\s+(?:the\s+|this\s+|these\s+|a\s+|an\s+|all\s+)?(?:file|files|code|codebase|repo|repository|branch|commit|pr|pull\s+request|package|packages|config|schema|database|migration|tests?|component|module|function|class|endpoint|route|service|hook|script|docs?)\b/i;

const IMPERATIVE_WRITE_INTENT_PATTERN =
  /(?:^|[.;:\n]\s*)(?:please\s+)?(?:edit|modify|rewrite|overwrite|create|delete|remove|rename|refactor|implement|fix|patch|apply\s+(?:the\s+)?(?:fix|patch|changes?)|update\s+(?:the\s+)?(?:file|files|code)|write\s+(?:to|the|a)|commit|push|deploy|publish)\b/i;

const EXPLICIT_MUTATION_PHRASE_PATTERN =
  /\b(?:make\s+(?:the\s+)?(?:edits?|changes?|fixes?)|apply\s+(?:your\s+)?(?:edits?|changes?|fixes?)|write\s+changes|save\s+(?:to|the)\s+file)\b/i;

const GIT_OID_PATTERN = /^[0-9a-f]{40,64}$/i;

/** Workspace git state snapshot used to key content-addressed read-only delegation entries. */
export interface WorkspaceGitFingerprint {
  readonly repoRoot: string;
  readonly gitHeadOid: string;
  readonly gitStatusHash: string;
}

/** Lookup / store descriptor for a pure read-only delegated task. */
export interface ReadOnlyDelegationCacheInput {
  readonly cwd: string | undefined;
  readonly role: string | undefined;
  readonly task: string;
  readonly title?: string | undefined;
  readonly isolation?: "shared" | "worktree" | undefined;
  readonly agentReadOnlyReviewers?: boolean | undefined;
}

interface DelegationCacheEntry {
  readonly cacheKey: string;
  readonly role: string;
  readonly result: OrchestratorMcpDelegateTaskResult;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

interface GitFingerprintCacheEntry {
  readonly fingerprint: WorkspaceGitFingerprint | null;
  readonly cachedAtMs: number;
  readonly expiresAtMs: number;
}

const delegationCache = new Map<string, DelegationCacheEntry>();
const fingerprintCache = new Map<string, GitFingerprintCacheEntry>();
const inFlightFingerprints = new Map<string, Deferred.Deferred<WorkspaceGitFingerprint | null>>();

function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

/** Normalizes a delegated task prompt for deterministic content-addressed lookup. */
export function normalizeDelegationPrompt(task: string): string {
  return task
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Normalizes read-only role aliases to canonical keys (`research`, `review`, `readonly`). */
export function normalizeReadOnlyRole(role: string | undefined): string | null {
  const normalized = role?.trim().toLowerCase();
  if (normalized === undefined || normalized.length === 0) return null;
  if (normalized === "research" || normalized === "researcher") return "research";
  if (normalized === "review" || normalized === "reviewer") return "review";
  if (normalized === "readonly" || normalized === "read-only") return "readonly";
  return null;
}

/** Whether text expresses write/mutation intent (ignoring explicit read-only negations). */
export function hasDelegationWriteIntent(text: string): boolean {
  const sanitized = text.replace(NEGATED_WRITE_CLAUSE_PATTERN, " ");
  return (
    DIRECT_WRITE_INTENT_PATTERN.test(sanitized) ||
    IMPERATIVE_WRITE_INTENT_PATTERN.test(sanitized) ||
    EXPLICIT_MUTATION_PHRASE_PATTERN.test(sanitized)
  );
}

/** Whether a delegation request is a pure read-only task safe for content-addressed caching. */
export function isPureReadOnlyDelegation(input: ReadOnlyDelegationCacheInput): boolean {
  if (input.isolation === "worktree") return false;
  const canonicalRole = normalizeReadOnlyRole(input.role);
  const roleEligible =
    canonicalRole !== null ||
    (input.role !== undefined && PURE_READ_ONLY_ROLES.has(input.role.trim().toLowerCase())) ||
    (input.role === undefined &&
      input.title !== undefined &&
      READ_ONLY_TITLE_PATTERN.test(input.title));
  if (!roleEligible) return false;
  if (input.task.trim().length === 0) return false;
  if (hasDelegationWriteIntent(input.task)) return false;
  if (input.title !== undefined && hasDelegationWriteIntent(input.title)) return false;
  return true;
}

/** Whether a delegation result completed cleanly with a non-empty summary and zero errors. */
export function isCacheableReadOnlyResult(result: OrchestratorMcpDelegateTaskResult): boolean {
  if (result.status !== "completed") return false;
  if (result.summary === null || result.summary.trim().length === 0) return false;
  if (result.hasPendingQuestion) return false;
  if (result.pendingApproval !== null) return false;
  if (result.waitTimedOut) return false;
  if (result.latestTerminalStatus !== null && result.latestTerminalStatus !== "completed") {
    return false;
  }
  return true;
}

/** Computes the canonical SHA-256 key for a read-only delegation entry. */
export function computeDelegationCacheKey(parts: {
  readonly repoRoot: string;
  readonly gitHeadOid: string;
  readonly gitStatusHash: string;
  readonly role: string;
  readonly normalizedPrompt: string;
}): string {
  return sha256Hex(
    JSON.stringify([
      parts.repoRoot,
      parts.gitHeadOid,
      parts.gitStatusHash,
      parts.role,
      parts.normalizedPrompt,
    ]),
  );
}

function unquoteGitPath(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return raw.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  return raw;
}

function extractPorcelainPaths(statusStdout: string): ReadonlyArray<string> {
  const paths: Array<string> = [];
  for (const line of statusStdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const rawPath = line.slice(3).trim();
    if (rawPath.length === 0) continue;
    const renameIndex = rawPath.indexOf(" -> ");
    if (renameIndex !== -1) {
      paths.push(unquoteGitPath(rawPath.slice(0, renameIndex).trim()));
      paths.push(unquoteGitPath(rawPath.slice(renameIndex + 4).trim()));
    } else {
      paths.push(unquoteGitPath(rawPath));
    }
    if (paths.length >= MAX_STAT_DIRTY_PATHS) break;
  }
  return paths;
}

async function computeGitStatusHashAsync(repoRoot: string, statusStdout: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(statusStdout);
  if (statusStdout.trim().length > 0) {
    // Fold dirty file size + mtime asynchronously so event loop never blocks on up to 64 stat calls.
    const paths = extractPorcelainPaths(statusStdout);
    const stats = await Promise.all(
      paths.map(async (relPath) => {
        const fullPath = NodePath.resolve(repoRoot, relPath);
        try {
          const stat = await NodeFS.promises.stat(fullPath);
          return `\0${relPath}\0${stat.size}\0${stat.mtimeMs}\n`;
        } catch {
          return `\0${relPath}\0missing\n`;
        }
      }),
    );
    for (const entry of stats) {
      hash.update(entry);
    }
  }
  return hash.digest("hex");
}

function runGitCommand(cwd: string, args: ReadonlyArray<string>): Effect.Effect<string | null> {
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
          timeout: GIT_FINGERPRINT_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: MAX_GIT_BUFFER_BYTES,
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
    Effect.timeoutOption(Duration.millis(GIT_FINGERPRINT_TIMEOUT_MS)),
    Effect.map((option) => (Option.isSome(option) ? option.value : null)),
  );
}

const fetchWorkspaceGitFingerprint = (cwd: string): Effect.Effect<WorkspaceGitFingerprint | null> =>
  Effect.all(
    [
      runGitCommand(cwd, ["rev-parse", "--show-toplevel", "HEAD"]),
      runGitCommand(cwd, ["status", "--porcelain"]),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.flatMap(([revParseStdout, statusStdout]) => {
      if (revParseStdout === null || statusStdout === null) return Effect.succeed(null);
      const lines = revParseStdout
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length < 2) return Effect.succeed(null);
      const repoRoot = lines[0]!;
      const gitHeadOid = lines[lines.length - 1]!;
      if (!GIT_OID_PATTERN.test(gitHeadOid)) return Effect.succeed(null);
      return Effect.promise(() => computeGitStatusHashAsync(repoRoot, statusStdout)).pipe(
        Effect.map((gitStatusHash): WorkspaceGitFingerprint => ({
          repoRoot,
          gitHeadOid,
          gitStatusHash,
        })),
      );
    }),
  );

function pruneFingerprintCache(nowMs: number): void {
  for (const [key, entry] of fingerprintCache) {
    if (entry.expiresAtMs <= nowMs || entry.cachedAtMs > nowMs) {
      fingerprintCache.delete(key);
    }
  }
  while (fingerprintCache.size >= MAX_FINGERPRINT_CACHE_ENTRIES) {
    const oldestKey = fingerprintCache.keys().next().value;
    if (oldestKey === undefined) break;
    fingerprintCache.delete(oldestKey);
  }
}

function pruneDelegationCache(nowMs: number): void {
  for (const [key, entry] of delegationCache) {
    if (entry.expiresAtMs <= nowMs || entry.createdAtMs > nowMs) {
      delegationCache.delete(key);
    }
  }
  while (delegationCache.size >= MAX_CACHE_ENTRIES) {
    const lruKey = delegationCache.keys().next().value;
    if (lruKey === undefined) break;
    delegationCache.delete(lruKey);
  }
}

/**
 * Reads a fast git workspace fingerprint (`repoRoot`, `HEAD` OID, and hashed `git status --porcelain`
 * plus dirty file stats) with a 200 ms timeout and 5-second per-`cwd` TTL cache.
 */
export const readWorkspaceGitFingerprint = Effect.fn("DelegationCache.readWorkspaceGitFingerprint")(
  function* (cwd: string): Effect.fn.Return<WorkspaceGitFingerprint | null> {
    const normalizedCwd = cwd.trim();
    if (normalizedCwd.length === 0) return null;

    const nowMs = yield* Clock.currentTimeMillis;
    const cached = fingerprintCache.get(normalizedCwd);
    if (cached !== undefined) {
      if (cached.expiresAtMs > nowMs && cached.cachedAtMs <= nowMs) {
        return cached.fingerprint;
      }
      fingerprintCache.delete(normalizedCwd);
    }

    const existing = inFlightFingerprints.get(normalizedCwd);
    if (existing !== undefined) {
      return yield* Deferred.await(existing);
    }

    const deferred = yield* Deferred.make<WorkspaceGitFingerprint | null>();
    inFlightFingerprints.set(normalizedCwd, deferred);

    return yield* fetchWorkspaceGitFingerprint(normalizedCwd).pipe(
      Effect.tap((fingerprint) =>
        Effect.gen(function* () {
          const completedAtMs = yield* Clock.currentTimeMillis;
          pruneFingerprintCache(completedAtMs);
          fingerprintCache.set(normalizedCwd, {
            fingerprint,
            cachedAtMs: completedAtMs,
            expiresAtMs: completedAtMs + GIT_FINGERPRINT_TTL_MS,
          });
          yield* Deferred.succeed(deferred, fingerprint);
        }),
      ),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          inFlightFingerprints.delete(normalizedCwd);
          if (!Exit.isSuccess(exit)) {
            yield* Deferred.succeed(deferred, null);
          }
        }),
      ),
    );
  },
);

function resolveCanonicalRoleForKey(input: ReadOnlyDelegationCacheInput): string {
  return normalizeReadOnlyRole(input.role) ?? "readonly";
}

function stripRunningNext(
  result: OrchestratorMcpDelegateTaskResult,
): OrchestratorMcpDelegateTaskResult {
  const { next: _next, ...rest } = result;
  return rest;
}

/**
 * Looks up a cached pure read-only delegation result matching the current workspace git
 * fingerprint, role, and normalized prompt. Returns `null` on miss, non-git workspace, or
 * non-read-only tasks.
 */
export const lookupReadOnlyDelegation = Effect.fn("DelegationCache.lookupReadOnlyDelegation")(
  function* (
    input: ReadOnlyDelegationCacheInput,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult | null> {
    if (!isPureReadOnlyDelegation(input) || input.cwd === undefined) {
      return null;
    }
    const fingerprint = yield* readWorkspaceGitFingerprint(input.cwd);
    if (fingerprint === null) return null;

    const role = resolveCanonicalRoleForKey(input);
    const cacheKey = computeDelegationCacheKey({
      repoRoot: fingerprint.repoRoot,
      gitHeadOid: fingerprint.gitHeadOid,
      gitStatusHash: fingerprint.gitStatusHash,
      role,
      normalizedPrompt: normalizeDelegationPrompt(input.task),
    });

    const nowMs = yield* Clock.currentTimeMillis;
    const entry = delegationCache.get(cacheKey);
    if (entry === undefined) return null;
    if (entry.expiresAtMs <= nowMs || entry.createdAtMs > nowMs) {
      delegationCache.delete(cacheKey);
      return null;
    }

    // Promote entry to MRU tail on hit.
    delegationCache.delete(cacheKey);
    delegationCache.set(cacheKey, entry);

    const ageSeconds = Math.max(0, Math.round((nowMs - entry.createdAtMs) / 1_000));
    const cacheNote = `Delegation cache hit (${cacheKey.slice(0, 12)}, age ${ageSeconds}s): reused verified read-only ${role} result for matching workspace state.`;
    const base = stripRunningNext(entry.result);
    return {
      ...base,
      waitTimedOut: false,
      hasPendingQuestion: false,
      pendingApproval: null,
      routing: base.routing === undefined ? cacheNote : `${cacheNote} (${base.routing})`,
    };
  },
);

/**
 * Stores a completed, error-free pure read-only delegation result in the bounded in-memory LRU
 * cache (64 entries max, 10-minute TTL). Returns `true` when stored.
 */
export const storeReadOnlyDelegation = Effect.fn("DelegationCache.storeReadOnlyDelegation")(
  function* (
    input: ReadOnlyDelegationCacheInput,
    result: OrchestratorMcpDelegateTaskResult,
  ): Effect.fn.Return<boolean> {
    if (
      !isPureReadOnlyDelegation(input) ||
      !isCacheableReadOnlyResult(result) ||
      input.cwd === undefined
    ) {
      return false;
    }
    const fingerprint = yield* readWorkspaceGitFingerprint(input.cwd);
    if (fingerprint === null) return false;

    const role = resolveCanonicalRoleForKey(input);
    const cacheKey = computeDelegationCacheKey({
      repoRoot: fingerprint.repoRoot,
      gitHeadOid: fingerprint.gitHeadOid,
      gitStatusHash: fingerprint.gitStatusHash,
      role,
      normalizedPrompt: normalizeDelegationPrompt(input.task),
    });

    const nowMs = yield* Clock.currentTimeMillis;
    delegationCache.delete(cacheKey);
    pruneDelegationCache(nowMs);
    delegationCache.set(cacheKey, {
      cacheKey,
      role,
      result: stripRunningNext(result),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + CACHE_TTL_MS,
    });
    return true;
  },
);

/** Clears the in-memory read-only delegation cache and git fingerprint cache. */
export function clearDelegationCache(): void {
  delegationCache.clear();
  fingerprintCache.clear();
}

/** Drops the cached git fingerprint for one `cwd` (or all when omitted). */
export function invalidateWorkspaceGitFingerprint(cwd?: string): void {
  if (cwd === undefined) {
    fingerprintCache.clear();
    return;
  }
  fingerprintCache.delete(cwd.trim());
}

/** Current in-memory entry counts for diagnostics. */
export function getDelegationCacheStats(): {
  readonly entries: number;
  readonly fingerprintEntries: number;
} {
  return {
    entries: delegationCache.size,
    fingerprintEntries: fingerprintCache.size,
  };
}
