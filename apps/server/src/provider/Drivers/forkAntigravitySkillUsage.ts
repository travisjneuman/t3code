/**
 * Fork add-on: count the skills Antigravity opens in T3.
 * T3 gives agy a private GEMINI_HOME without the user's hooks, so the owner's native skill counter
 * never runs there. This makes a best-effort count of the same reads from ACP updates into the same
 * daily files, one skill name per line. Nothing else about the read is written.
 */
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { sessionUpdateIsReplay } from "@t3tools/provider-acp/server/runtimeModel";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import type * as EffectAcpSchema from "effect-acp/compat";

type AcpRuntime = AcpSessionRuntime.AcpSessionRuntime["Service"];

const SKILL_FILE =
  /(?:^|[\\/])(?:skills|vendor-skills[\\/](?!\.{1,2}[\\/])[^\\/]+)[\\/]([A-Za-z0-9][A-Za-z0-9_.-]{0,63})[\\/]SKILL\.md$/;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.txt$/;
/** Checked before each append, so writers that overlap can pass it by a few lines. */
const MAX_DAY_BYTES = 256 * 1024;
const RETAIN_DAYS = 30;
const MAX_TRACKED_READS = 512;

function readPath(update: {
  readonly locations?: ReadonlyArray<{ readonly path: string }> | null;
  readonly rawInput?: unknown;
}): string | undefined {
  const input = Predicate.isObject(update.rawInput)
    ? (update.rawInput as Record<string, unknown>)
    : {};
  const paths = [update.locations?.[0]?.path, input.AbsolutePath, input.Path, input.absolute_path];
  return paths.find((path): path is string => typeof path === "string" && path !== "");
}

/** Returns the skill name when an update is the first to report that skill's read as completed. */
function makeSkillReadTracker() {
  // `null` marks a settled call, whose later updates do not count again while it is still tracked.
  const reads = new Map<string, string | null>();
  return ({ sessionId, update }: EffectAcpSchema.SessionNotification): string | undefined => {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return undefined;
    }
    const key = `${sessionId}\u0000${update.toolCallId}`;
    let name = reads.get(key);
    if (name === null) return undefined;
    // Only a call's first update has to carry its kind and path; its last may be a bare status.
    if (name === undefined && update.kind === "read") {
      name = SKILL_FILE.exec(readPath(update) ?? "")?.[1];
    }
    if (name === undefined) return undefined;
    const settled = update.status === "completed" || update.status === "failed";
    reads.set(key, settled ? null : name);
    if (reads.size > MAX_TRACKED_READS) reads.delete(reads.keys().next().value!);
    return update.status === "completed" ? name : undefined;
  };
}

/**
 * Counts in the background and swallows every failure, so a session never waits on it.
 * Make one per runtime: it tracks that runtime's reads and session loads.
 */
export const makeAntigravitySkillUsage = Effect.fn("makeAntigravitySkillUsage")(
  function* (services: { readonly fileSystem: FileSystem.FileSystem; readonly path: Path.Path }) {
    const { fileSystem: fs, path } = services;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const skillRead = makeSkillReadTracker();
    const loadingSessions = new Set<string>();

    /** Appends only to a regular file: never through a link, nor to a pipe, device or folder. */
    const append = Effect.fnUntraced(function* (dayFile: string, line: Uint8Array) {
      // Windows has no no-follow open, so there only the caller's lstat rejects links.
      const noFollow = (yield* HostProcess.Platform) !== "win32";
      const file = yield* fs.open(dayFile, { flag: "a", mode: 0o600, noFollow });
      const { type, size } = yield* file.stat;
      if (type === "File" && Number(size) + line.length <= MAX_DAY_BYTES) {
        yield* file.writeAll(line);
      }
    }, Effect.scoped);

    const record = Effect.fnUntraced(function* (name: string) {
      const directory = path.join(
        yield* HostProcess.HomeDirectory,
        ".local",
        "state",
        "toolkit-usage",
        "antigravity",
      );
      const now = yield* DateTime.now;
      const dayFile = path.join(directory, `${DateTime.formatIsoDateUtc(now)}.txt`);
      const line = new TextEncoder().encode(`${name}\n`);
      const existing = yield* fs
        .lstat(dayFile)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
      if (existing === undefined) {
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      } else if (existing.type !== "File") {
        return;
      }
      yield* append(dayFile, line);
      if (existing !== undefined) return;
      // The first count of a day drops this counter's day files older than the retention window.
      const oldest = `${DateTime.formatIsoDateUtc(DateTime.subtract(now, { days: RETAIN_DAYS - 1 }))}.txt`;
      for (const entry of yield* fs.readDirectory(directory)) {
        if (DAY_FILE.test(entry) && entry < oldest) {
          yield* fs.remove(path.join(directory, entry)).pipe(Effect.ignore);
        }
      }
    });

    /** Takes updates after read repair, before the adapter drops the ones from subagents. */
    const observe = (notification: EffectAcpSchema.SessionNotification): void => {
      // History is not a new read, and `session/load` does not always tag what it replays.
      if (sessionUpdateIsReplay(notification)) return;
      if (loadingSessions.has(notification.sessionId)) return;
      const name = skillRead(notification);
      if (name !== undefined) runFork(record(name).pipe(Effect.ignoreCause));
    };

    return {
      observe,
      /** Completes a read T3 served, because agy may never complete a subagent's served read. */
      served: (
        read: { readonly sessionId: string; readonly toolCallId: string } | undefined,
      ): void => {
        if (read === undefined) return;
        observe({
          sessionId: read.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: read.toolCallId,
            status: "completed",
          },
        });
      },
      /** Wraps the runtime's `loadSession` so reads for that session do not count until it ends. */
      loadSession:
        (runtime: Pick<AcpRuntime, "loadSession">): AcpRuntime["loadSession"] =>
        (sessionId, activationOptions) =>
          Effect.suspend(() => {
            loadingSessions.add(sessionId);
            return runtime.loadSession(sessionId, activationOptions);
          }).pipe(Effect.ensuring(Effect.sync(() => loadingSessions.delete(sessionId)))),
    };
  },
);

interface AntigravityReadRepairLike {
  readonly reset: () => void;
  readonly attempted: (
    path: string,
    served: boolean,
  ) => { readonly sessionId: string; readonly toolCallId: string } | undefined;
  readonly repair: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
}

/** Attaches skill usage tracking to read repair and `loadSession` in one call. */
export const withAntigravitySkillUsage = Effect.fnUntraced(function* <
  TRuntime extends Pick<AcpRuntime, "loadSession">,
  TBuilt extends object,
>(
  services: { readonly fileSystem: FileSystem.FileSystem; readonly path: Path.Path },
  runtime: TRuntime,
  rawReads: AntigravityReadRepairLike,
  build: (reads: AntigravityReadRepairLike) => TBuilt,
) {
  const skillUsage = yield* makeAntigravitySkillUsage(services);
  const reads: AntigravityReadRepairLike = {
    reset: rawReads.reset,
    attempted: (path, succeeded) => {
      const served = rawReads.attempted(path, succeeded);
      skillUsage.served(served);
      return served;
    },
    repair: (notification) => {
      const repaired = rawReads.repair(notification);
      skillUsage.observe(repaired);
      return repaired;
    },
  };
  return {
    ...build(reads),
    loadSession: skillUsage.loadSession(runtime),
  };
});
