// oxlint-disable effecttsgo/node-builtin-import -- fast non-blocking git snapshot with explicit 250 ms timeout and zero extra Effect service requirements.
/**
 * Compact, cached git workspace snapshot prepended to delegated worker prompts so workers skip
 * repeated orienting `git status` / `git log` tool calls on startup.
 * Fork add-on: agent-instructions.
 *
 * @module agent-instructions/StarterContext
 */
import * as NodeChildProcess from "node:child_process";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

const STARTER_CONTEXT_TIMEOUT_MS = 250;
const STARTER_CONTEXT_CACHE_TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 64;
const MAX_DIRTY_FILES = 5;
const MAX_COMMITS = 3;
const MAX_SNAPSHOT_LINES = 10;
const MAX_BUFFER_BYTES = 64 * 1024;
const MAX_LINE_CHARS = 160;
const MAX_DIRTY_ENTRY_CHARS = 80;

interface StarterContextCacheEntry {
  readonly value: string | null;
  readonly expiresAtMs: number;
}

const starterContextCache = new Map<string, StarterContextCacheEntry>();
const inFlightSnapshots = new Map<string, Deferred.Deferred<string | null>>();

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function formatDirtyEntry(rawLine: string): string {
  const status = rawLine.slice(0, 2).trim();
  const pathPart = rawLine.slice(3).trim();
  const entry = status.length > 0 && pathPart.length > 0 ? `${status} ${pathPart}` : rawLine.trim();
  return truncateText(entry, MAX_DIRTY_ENTRY_CHARS);
}

/**
 * Formats `git status --porcelain=v1 -b` and `git log -n 3 --oneline` outputs into a compact
 * `[Workspace snapshot]` block bounded to at most 10 lines.
 */
export function formatWorkspaceStarterContext(
  statusStdout: string,
  logStdout: string | null,
): string | null {
  const statusLines = statusStdout.split(/\r?\n/).filter((line) => line.length > 0);
  const headerLine = statusLines[0];
  if (headerLine === undefined || !headerLine.startsWith("## ")) {
    return null;
  }

  const branchSummary = truncateText(headerLine.slice(3).trim(), MAX_LINE_CHARS);
  const dirtyLines = statusLines.slice(1);
  const dirtyCount = dirtyLines.length;

  let dirtySummary: string;
  if (dirtyCount === 0) {
    dirtySummary = "clean";
  } else {
    const preview = dirtyLines.slice(0, MAX_DIRTY_FILES).map(formatDirtyEntry).join(", ");
    const remaining = dirtyCount - MAX_DIRTY_FILES;
    const fileWord = dirtyCount === 1 ? "file" : "files";
    dirtySummary =
      remaining > 0
        ? `${dirtyCount} ${fileWord} (first ${MAX_DIRTY_FILES}): ${preview} (+${remaining} more)`
        : `${dirtyCount} ${fileWord}: ${preview}`;
  }

  const commitLines =
    logStdout === null
      ? []
      : logStdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .slice(0, MAX_COMMITS)
          .map((line) => `- ${truncateText(line, MAX_LINE_CHARS)}`);

  const lines: Array<string> = [
    "[Workspace snapshot]",
    `Branch: ${branchSummary}`,
    `Dirty: ${dirtySummary}`,
  ];

  if (commitLines.length > 0) {
    lines.push("Recent commits:", ...commitLines);
  }

  return lines.slice(0, MAX_SNAPSHOT_LINES).join("\n");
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
          timeout: STARTER_CONTEXT_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: MAX_BUFFER_BYTES,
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
    Effect.timeoutOption(Duration.millis(STARTER_CONTEXT_TIMEOUT_MS)),
    Effect.map((option) => (Option.isSome(option) ? option.value : null)),
  );
}

const fetchWorkspaceStarterContext = (cwd: string): Effect.Effect<string | null> =>
  Effect.all(
    [
      runGitCommand(cwd, ["status", "--porcelain=v1", "-b"]),
      runGitCommand(cwd, ["log", "-n", String(MAX_COMMITS), "--oneline"]),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.map(([statusStdout, logStdout]) =>
      statusStdout === null ? null : formatWorkspaceStarterContext(statusStdout, logStdout),
    ),
  );

function pruneCache(nowMs: number): void {
  for (const [key, entry] of starterContextCache) {
    if (entry.expiresAtMs <= nowMs) {
      starterContextCache.delete(key);
    }
  }
  while (starterContextCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = starterContextCache.keys().next().value;
    if (oldestKey === undefined) break;
    starterContextCache.delete(oldestKey);
  }
}

/** Clears the in-memory starter context TTL cache. */
export function clearWorkspaceStarterContextCache(): void {
  starterContextCache.clear();
}

/**
 * Reads a compact `[Workspace snapshot]` block for `cwd` using fast non-blocking git queries
 * bounded to a 250 ms timeout and cached per-`cwd` for 15 seconds (with in-flight deduplication
 * across parallel delegations). Silently returns `null` for non-git directories, errors, or timeout.
 */
export const readWorkspaceStarterContext = Effect.fn("StarterContext.readWorkspaceStarterContext")(
  function* (cwd: string): Effect.fn.Return<string | null> {
    const normalizedCwd = cwd.trim();
    if (normalizedCwd.length === 0) return null;

    const nowMs = yield* Clock.currentTimeMillis;
    const cached = starterContextCache.get(normalizedCwd);
    if (cached !== undefined) {
      if (cached.expiresAtMs > nowMs) {
        return cached.value;
      }
      starterContextCache.delete(normalizedCwd);
    }

    const existing = inFlightSnapshots.get(normalizedCwd);
    if (existing !== undefined) {
      return yield* Deferred.await(existing);
    }

    const deferred = yield* Deferred.make<string | null>();
    inFlightSnapshots.set(normalizedCwd, deferred);

    return yield* fetchWorkspaceStarterContext(normalizedCwd).pipe(
      Effect.tap((value) =>
        Effect.gen(function* () {
          const completedAtMs = yield* Clock.currentTimeMillis;
          pruneCache(completedAtMs);
          starterContextCache.set(normalizedCwd, {
            value,
            expiresAtMs: completedAtMs + STARTER_CONTEXT_CACHE_TTL_MS,
          });
          yield* Deferred.succeed(deferred, value);
        }),
      ),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          inFlightSnapshots.delete(normalizedCwd);
          if (!Exit.isSuccess(exit)) {
            yield* Deferred.succeed(deferred, null);
          }
        }),
      ),
    );
  },
);
