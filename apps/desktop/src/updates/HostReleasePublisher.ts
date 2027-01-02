// Fork add-on: only explicit Update emits buildCommits; hosts build and stage locally.
// Detached runs survive app quit with record, log, and exit files in stateDir.
// See docs/operations/fork-host-releases.md.
import * as NodeOS from "node:os";

import type { DesktopHostReleaseStatus } from "@t3tools/contracts/forkExports";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../fork/channels.ts";
import * as LocalSourceUpdates from "./LocalSourceUpdates.ts";

const RECORD_FILE = "host-release.json";
const LOG_FILE = "host-release.log";
const EXIT_FILE = "host-release.exit";
// Fork add-on(fleet-service-updates): the private service updaters overlap with the host build,
// write their own exit code atomically, and never delay or change the build's status.
const SERVICES_LOG_FILE = "host-services.log";
const SERVICES_EXIT_FILE = "host-services.exit";
const SERVICES_RESULT_FILE = "host-services-result.json";
const RESULT_FILE = "host-fleet-build-result.json";
const WATCH_INTERVAL = "15 seconds";
const WATCH_READY_TIMEOUT = "200 millis";
const WATCH_BUILD_FILES: ReadonlySet<string> = new Set([EXIT_FILE, RECORD_FILE]);
const WATCH_SERVICES_FILES: ReadonlySet<string> = new Set([SERVICES_EXIT_FILE, RECORD_FILE]);
// A recorded process this old without an exit code is a reused pid, not the build.
const BUILD_MAX_MS = 6 * 60 * 60 * 1000;
const RESULT_FRESHNESS_SKEW_MS = 5_000;
// Avoid unlinking a receipt written recently by a concurrent CLI `build-local` run.
const CONCURRENT_RESULT_PRESERVE_MS = 10 * 60 * 1000;
// Exit codes go through renames so a half-written file never reads as a result.
// Service updates run alongside the build and write their own exit file, so they never change
// or block the build's status while still finishing in the same detached shell.
const BUILD_SCRIPT = `(
  node scripts/tjn-hosts.ts services-update > "$5" 2>&1
  svc_code=$?
  printf '%s\\n' "$svc_code" > "$6.tmp" && mv "$6.tmp" "$6"
) &
svc_pid=$!
node scripts/tjn-hosts.ts build-local --expect-sha "$1" --result-file "$2" > "$3" 2>&1
code=$?
if [ "$code" -eq 0 ] && [ -f "$2" ]; then
  node -e 'const fs=require("node:fs");const [file,startedAt]=process.argv.slice(1);const data=JSON.parse(fs.readFileSync(file,"utf8"));if(data&&typeof data==="object"&&!Array.isArray(data)){const now=new Date().toISOString();if(!data.writtenAt)data.writtenAt=now;if(!data.startedAt&&startedAt)data.startedAt=startedAt;const tmp=file+"."+process.pid+".tmp";fs.writeFileSync(tmp,JSON.stringify(data)+"\\n",{mode:0o600});fs.renameSync(tmp,file);}' "$2" "$7" 2>/dev/null || true
fi
printf '%s\\n' "$code" > "$4.tmp" && mv "$4.tmp" "$4"
wait "$svc_pid"`;

const BuildRecord = Schema.fromJsonString(
  Schema.Struct({
    /** `<app version>@<commit hash>` of the installed build that started this run. */
    build: Schema.String,
    commit: Schema.String,
    pid: Schema.NullOr(Schema.Number),
    startedAt: Schema.Number,
    /** Old desktop records omit this, but new runs are always local staging builds. */
    operation: Schema.optionalKey(Schema.Literal("build-local")),
    /** Set when the build was not started; the reason shown to the user. */
    refusal: Schema.NullOr(Schema.String),
    /** A newer commit Update requested during this run, kept across the Mac app's install relaunch. */
    queuedCommit: Schema.optionalKey(Schema.String),
  }),
);
type BuildRecord = typeof BuildRecord.Type;
const decodeBuildRecord = Schema.decodeUnknownEffect(BuildRecord);
const encodeBuildRecord = Schema.encodeSync(BuildRecord);

const BuildResult = Schema.fromJsonString(
  Schema.Struct({
    commit: Schema.String,
    targetVersion: Schema.String,
    writtenAt: Schema.optionalKey(Schema.String),
    startedAt: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  }),
);
type BuildResult = typeof BuildResult.Type;
const decodeBuildResult = Schema.decodeUnknownEffect(BuildResult);

function parseBuildResultTimestampMs(result: BuildResult, mtimeMs: number): number {
  const fromWrittenAt = result.writtenAt !== undefined ? Date.parse(result.writtenAt) : Number.NaN;
  if (Number.isFinite(fromWrittenAt)) return fromWrittenAt;
  const fromStartedAt =
    typeof result.startedAt === "number"
      ? result.startedAt
      : result.startedAt !== undefined
        ? Date.parse(result.startedAt)
        : Number.NaN;
  if (Number.isFinite(fromStartedAt)) return fromStartedAt;
  return mtimeMs;
}

const ServicesResult = Schema.fromJsonString(
  Schema.Struct({
    finishedAt: Schema.String,
    services: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        state: Schema.String,
        from: Schema.NullOr(Schema.String),
        to: Schema.NullOr(Schema.String),
        detail: Schema.NullOr(Schema.String),
      }),
    ),
    clis: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          host: Schema.String,
          tools: Schema.Array(
            Schema.Struct({
              tool: Schema.String,
              state: Schema.String,
              from: Schema.NullOr(Schema.String),
              to: Schema.NullOr(Schema.String),
              detail: Schema.NullOr(Schema.String),
            }),
          ),
          error: Schema.NullOr(Schema.String),
        }),
      ),
    ),
    parity: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          tool: Schema.String,
          status: Schema.String,
          version: Schema.NullOr(Schema.String),
          versions: Schema.Record(Schema.String, Schema.String),
          missingHosts: Schema.optionalKey(Schema.Array(Schema.String)),
          unreachableHosts: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      ),
    ),
  }),
);
type ServicesResult = typeof ServicesResult.Type;
const decodeServicesResult = Schema.decodeUnknownEffect(ServicesResult);

function pickFallbackServicesWarning(logText: string): string | undefined {
  const lines = logText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const lower = line.toLowerCase();
    if (
      lower.includes("failed") ||
      lower.includes("held") ||
      lower.includes("drift") ||
      lower.includes("error") ||
      lower.startsWith("warning")
    ) {
      return line;
    }
  }
  return undefined;
}

const SERVICES_SUMMARY_MARKER = "[services-update]";

function summarizeServicesOutcome(
  exitCode: string,
  result: ServicesResult | undefined,
  startedAt: number,
  fallbackDetail: string | undefined,
) {
  const finishedAtMs = result === undefined ? Number.NaN : Date.parse(result.finishedAt);
  const freshResult =
    result !== undefined && Number.isFinite(finishedAtMs) && finishedAtMs >= startedAt - 5_000
      ? result
      : undefined;
  const failed: string[] = [];
  const held: string[] = [];
  const drift: string[] = [];
  if (freshResult !== undefined) {
    for (const item of freshResult.services) {
      const label = `service:${item.name}${item.detail ? ` (${item.detail})` : ""}`;
      if (item.state === "failed") failed.push(label);
      else if (item.state === "held") held.push(label);
    }
    for (const host of freshResult.clis ?? []) {
      if (host.error !== null) {
        failed.push(`cli:${host.host} (${host.error})`);
        continue;
      }
      for (const tool of host.tools) {
        const label = `cli:${host.host}/${tool.tool}${tool.detail ? ` (${tool.detail})` : ""}`;
        if (tool.state === "failed") failed.push(label);
        else if (tool.state === "held") held.push(label);
      }
    }
    for (const item of freshResult.parity ?? []) {
      if (item.status === "DRIFT") {
        const pairs = Object.entries(item.versions)
          .map(([host, ver]) => `${host}->${ver}`)
          .join(", ");
        drift.push(`${item.tool}: ${pairs}`);
      }
    }
  }
  const hasIssues = exitCode !== "0" || failed.length > 0 || held.length > 0 || drift.length > 0;
  let summaryLine: string;
  let warningDetail: string | null = null;
  if (hasIssues) {
    const parts: string[] = [];
    const conciseParts: string[] = [];
    if (failed.length > 0) {
      parts.push(`failed=[${failed.join("; ")}]`);
      conciseParts.push(`failed: ${failed.join(", ")}`);
    }
    if (held.length > 0) {
      parts.push(`held=[${held.join("; ")}]`);
      conciseParts.push(`held: ${held.join(", ")}`);
    }
    if (drift.length > 0) {
      parts.push(`drift=[${drift.join("; ")}]`);
      conciseParts.push(`CLI drift: ${drift.join(", ")}`);
    }
    if (parts.length === 0 && fallbackDetail) {
      parts.push(fallbackDetail);
      conciseParts.push(fallbackDetail);
    }
    if (conciseParts.length === 0) {
      conciseParts.push(`services-update exited with code ${exitCode}`);
    }
    summaryLine = `${SERVICES_SUMMARY_MARKER} exit=${exitCode}${parts.length > 0 ? ` ${parts.join(" ")}` : ""}`;
    warningDetail = `Services update issues: ${conciseParts.join("; ")}`;
  } else {
    const serviceCount = freshResult?.services.length ?? 0;
    const cliHostCount = freshResult?.clis?.length ?? 0;
    summaryLine = `${SERVICES_SUMMARY_MARKER} exit=0 ok (services=${serviceCount}, clis=${cliHostCount} hosts, parity=ok)`;
  }
  return { hasIssues, failed, held, drift, summaryLine, warningDetail };
}

// scripts/build-desktop-artifact.ts records the commit it built from.
const BuiltCommit = Schema.fromJsonString(
  Schema.Struct({ t3codeCommitHash: Schema.optionalKey(Schema.String) }),
);
const decodeBuiltCommit = Schema.decodeUnknownEffect(BuiltCommit);

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("host-fleet-build");

// A run recorded before the last restart is gone, even once the OS hands its pid out again.
const startedThisBoot = (startedAt: number, now: number) =>
  startedAt >= now - NodeOS.uptime() * 1000;

const isAlive = (pid: number, startedAt: number, now: number) => {
  if (!startedThisBoot(startedAt, now)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const sameReleaseStatus = (
  a: DesktopHostReleaseStatus | null,
  b: DesktopHostReleaseStatus | null,
) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.state === b.state &&
    a.commit === b.commit &&
    a.startedAt === b.startedAt &&
    a.detail === b.detail &&
    a.logPath === b.logPath &&
    a.targetVersion === b.targetVersion);

const lastLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "");

export class HostReleasePublisher extends Context.Service<
  HostReleasePublisher,
  {
    readonly getStatus: Effect.Effect<DesktopHostReleaseStatus | null>;
    /** Starts only for a commit emitted by Update; startup only observes existing state. */
    readonly start: Effect.Effect<void>;
    /** Retries the existing failed user-triggered build at its recorded commit. */
    readonly retry: Effect.Effect<DesktopHostReleaseStatus | null>;
  }
>()("@t3tools/desktop/updates/HostReleasePublisher") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const localSourceUpdates = yield* LocalSourceUpdates.LocalSourceUpdates;
  const scope = yield* Scope.Scope;
  const lastStatusRef = yield* Ref.make<DesktopHostReleaseStatus | null>(null);
  // The newest commit explicitly requested while a local host build runs; stage it when that run ends.
  const queuedCommitRef = yield* Ref.make<string | null>(null);
  // Tracks the last run's startedAt whose services-update outcome has been reported in this session.
  const reportedServicesRunRef = yield* Ref.make<number | null>(null);
  // Concise services warning (failed/held/CLI drift) for the current run, surfaced in status.detail.
  const servicesWarningRef = yield* Ref.make<{
    readonly startedAt: number;
    readonly detail: string;
  } | null>(null);

  const repo = Option.getOrUndefined(localSourceUpdates.repositoryPath);
  const inventoryPath = environment.path.join(
    environment.homeDirectory,
    ".config",
    "t3code-fork",
    "hosts.json",
  );
  const enabled =
    (yield* localSourceUpdates.enabled) &&
    repo !== undefined &&
    (yield* fileSystem.exists(inventoryPath).pipe(Effect.orElseSucceed(() => false)));
  const recordPath = environment.path.join(environment.stateDir, RECORD_FILE);
  const logPath = environment.path.join(environment.stateDir, LOG_FILE);
  const exitPath = environment.path.join(environment.stateDir, EXIT_FILE);
  const servicesLogPath = environment.path.join(environment.stateDir, SERVICES_LOG_FILE);
  const servicesExitPath = environment.path.join(environment.stateDir, SERVICES_EXIT_FILE);
  // Matches the host script's default result paths so an explicit build and its service updates
  // remain observable across the Mac app's automatic install/relaunch.
  const forkSupportDir = environment.path.join(
    environment.homeDirectory,
    "Library",
    "Application Support",
    "t3code-fork",
  );
  const resultPath = environment.path.join(forkSupportDir, RESULT_FILE);
  const servicesResultPath = environment.path.join(forkSupportDir, SERVICES_RESULT_FILE);

  const commitHash = yield* fileSystem
    .readFileString(environment.path.join(environment.appPath, "package.json"))
    .pipe(
      Effect.flatMap(decodeBuiltCommit),
      Effect.map((json) => json.t3codeCommitHash?.trim().toLowerCase()),
      Effect.orElseSucceed(() => undefined),
    );
  const builtCommit =
    commitHash !== undefined && /^[0-9a-f]{7,40}$/u.test(commitHash) ? commitHash : undefined;
  const build = builtCommit !== undefined ? `${environment.appVersion}@${builtCommit}` : undefined;

  const readRecord = fileSystem.readFileString(recordPath).pipe(
    Effect.flatMap(decodeBuildRecord),
    Effect.orElseSucceed(() => undefined),
  );
  const writeRecord = (record: BuildRecord) => {
    const tempPath = `${recordPath}.tmp`;
    return fileSystem
      .makeDirectory(environment.stateDir, { recursive: true })
      .pipe(
        Effect.andThen(fileSystem.writeFileString(tempPath, encodeBuildRecord(record))),
        Effect.andThen(fileSystem.rename(tempPath, recordPath)),
      );
  };

  const statusOf = Effect.fn("HostReleasePublisher.statusOf")(function* (record: BuildRecord) {
    const status = (
      state: DesktopHostReleaseStatus["state"],
      detail: string | null = null,
      targetVersion?: string,
      commit: string = record.commit,
    ): DesktopHostReleaseStatus => ({
      state,
      commit,
      startedAt: record.startedAt,
      detail,
      logPath,
      ...(state === "succeeded" && targetVersion !== undefined ? { targetVersion } : {}),
    });
    if (record.operation !== "build-local") {
      const now = yield* Clock.currentTimeMillis;
      if (
        record.pid !== null &&
        isAlive(record.pid, record.startedAt, now) &&
        now - record.startedAt < BUILD_MAX_MS
      ) {
        return status("running");
      }
      return status(
        "failed",
        record.commit.length > 0
          ? "Legacy fleet update retired; Retry builds this commit locally with the new workflow."
          : "Legacy fleet update retired; press Update to build the current commit locally.",
      );
    }
    if (record.refusal !== null) return status("failed", record.refusal);
    const code = yield* fileSystem.readFileString(exitPath).pipe(
      Effect.map((text) => text.trim()),
      Effect.option,
    );
    if (Option.isSome(code)) {
      if (code.value === "0") {
        const resultStat = yield* fileSystem.stat(resultPath).pipe(Effect.option);
        const resultMtimeMs = Option.flatMap(resultStat, (info) => info.mtime).pipe(
          Option.map((date) => date.getTime()),
          Option.getOrElse(() => Number.NaN),
        );
        const rawResult = yield* fileSystem
          .readFileString(resultPath)
          .pipe(Effect.flatMap(decodeBuildResult), Effect.option);
        const receiptTs = Option.isSome(rawResult)
          ? parseBuildResultTimestampMs(rawResult.value, resultMtimeMs)
          : Number.NaN;
        const isStaleReceipt =
          Option.isSome(rawResult) &&
          Number.isFinite(receiptTs) &&
          receiptTs < record.startedAt - RESULT_FRESHNESS_SKEW_MS;
        const result = isStaleReceipt ? Option.none() : rawResult;
        if (
          Option.isSome(result) &&
          /^[0-9a-f]{40}$/u.test(result.value.commit) &&
          result.value.targetVersion.trim() !== "" &&
          result.value.targetVersion.endsWith(`+${result.value.commit.slice(0, 12)}`)
        ) {
          if (result.value.commit === record.commit) {
            const servicesWarning = yield* Ref.get(servicesWarningRef);
            const warningDetail =
              servicesWarning !== null && servicesWarning.startedAt === record.startedAt
                ? servicesWarning.detail
                : null;
            return status("succeeded", warningDetail, result.value.targetVersion);
          }
          // Reconcile when a CLI build staged and installed the commit this Mac app is running.
          if (builtCommit !== undefined && result.value.commit.startsWith(builtCommit)) {
            const reconciledRecord: BuildRecord = {
              build: build ?? record.build,
              commit: result.value.commit,
              pid: null,
              startedAt: record.startedAt,
              operation: "build-local",
              refusal: null,
            };
            yield* writeRecord(reconciledRecord).pipe(
              Effect.catchCause((cause) =>
                logWarning("could not reconcile host build record with staged result", {
                  cause: Cause.pretty(cause),
                }),
              ),
            );
            return status("succeeded", null, result.value.targetVersion, result.value.commit);
          }
        }
        // CLI `build-local` without `--result-file` may leave resultPath absent while record matches the running app.
        if (
          Option.isNone(rawResult) &&
          builtCommit !== undefined &&
          record.commit.startsWith(builtCommit) &&
          record.build.includes("@")
        ) {
          const [ver, shortSha] = record.build.split("@", 2);
          if (ver && shortSha) {
            return status("succeeded", null, `${ver}+${shortSha}`, record.commit);
          }
        }
        if (isStaleReceipt) {
          return status("failed", "The staged build receipt was stale (from an earlier run).");
        }
        return status("failed", "The staged target did not match the requested commit.");
      }
      const log = yield* fileSystem.readFileString(logPath).pipe(Effect.orElseSucceed(() => ""));
      return status("failed", lastLine(log) ?? `The host build exited with code ${code.value}.`);
    }
    const now = yield* Clock.currentTimeMillis;
    if (
      now - record.startedAt < BUILD_MAX_MS &&
      (record.pid === null
        ? startedThisBoot(record.startedAt, now)
        : isAlive(record.pid, record.startedAt, now))
    ) {
      return status("running");
    }
    return status(
      "failed",
      "The host build stopped before it finished, usually because the Mac shut down or logged out. Retry repeats it.",
    );
  });

  // `quietEnd` leaves a finished run unannounced, for when a newer commit may replace it.
  const announce = Effect.fn("HostReleasePublisher.announce")(function* (quietEnd: boolean) {
    const record = yield* readRecord;
    const next = record === undefined ? null : yield* statusOf(record);
    if (quietEnd && next !== null && next.state !== "running") return next;
    const previous = yield* Ref.getAndSet(lastStatusRef, next);
    if (next !== null && !sameReleaseStatus(next, previous)) {
      yield* electronWindow.sendAll(IpcChannels.HOST_RELEASE_STATUS_CHANGE_CHANNEL, next);
      if (next.state === "failed") {
        yield* logWarning("local host build failed", { detail: next.detail, logPath });
      } else if (next.state === "succeeded") {
        yield* logInfo("local host build finished", {
          commit: next.commit,
          targetVersion: next.targetVersion,
        });
      }
    }
    return next;
  });
  const refresh = announce(false);

  const reportServicesOutcome = Effect.fn("HostReleasePublisher.reportServicesOutcome")(function* (
    record: BuildRecord,
    appendToReleaseLog: boolean,
  ) {
    const svcExitStat = yield* fileSystem.stat(servicesExitPath).pipe(Effect.option);
    if (Option.isNone(svcExitStat) || svcExitStat.value.type !== "File") return false;
    const exitMtimeMs = Option.map(svcExitStat.value.mtime, (date) => date.getTime()).pipe(
      Option.getOrElse(() => Number.NaN),
    );
    // Ignore stale host-services.exit left by an earlier run before this build started.
    if (Number.isFinite(exitMtimeMs) && exitMtimeMs < record.startedAt - 5_000) return false;
    const svcCode = yield* fileSystem.readFileString(servicesExitPath).pipe(
      Effect.map((text) => text.trim()),
      Effect.option,
    );
    if (Option.isNone(svcCode)) return false;
    const reported = yield* Ref.get(reportedServicesRunRef);
    if (reported === record.startedAt) return true;
    yield* Ref.set(reportedServicesRunRef, record.startedAt);
    const decoded = yield* fileSystem
      .readFileString(servicesResultPath)
      .pipe(Effect.flatMap(decodeServicesResult), Effect.option);
    const decodedResult = Option.getOrUndefined(decoded);
    const finishedAtMs =
      decodedResult === undefined ? Number.NaN : Date.parse(decodedResult.finishedAt);
    const freshResult =
      decodedResult !== undefined &&
      Number.isFinite(finishedAtMs) &&
      finishedAtMs >= record.startedAt - 5_000
        ? decodedResult
        : undefined;
    const fallbackDetail =
      freshResult === undefined && svcCode.value !== "0"
        ? pickFallbackServicesWarning(
            yield* fileSystem.readFileString(servicesLogPath).pipe(Effect.orElseSucceed(() => "")),
          )
        : undefined;
    const summary = summarizeServicesOutcome(
      svcCode.value,
      freshResult,
      record.startedAt,
      fallbackDetail,
    );
    if (summary.hasIssues) {
      yield* logWarning("host services update reported issues", {
        commit: record.commit,
        exitCode: svcCode.value,
        failed: summary.failed,
        held: summary.held,
        drift: summary.drift,
        ...(summary.warningDetail ? { warningDetail: summary.warningDetail } : {}),
        ...(fallbackDetail ? { detail: fallbackDetail } : {}),
        servicesLogPath,
        servicesResultPath,
      });
      if (summary.warningDetail !== null) {
        yield* Ref.set(servicesWarningRef, {
          startedAt: record.startedAt,
          detail: summary.warningDetail,
        });
      }
    } else {
      yield* logInfo("host services update finished", {
        commit: record.commit,
        exitCode: svcCode.value,
        servicesLogPath,
        servicesResultPath,
      });
    }
    if (appendToReleaseLog) {
      const existingLog = yield* fileSystem
        .readFileString(logPath)
        .pipe(Effect.orElseSucceed(() => ""));
      if (!existingLog.includes(SERVICES_SUMMARY_MARKER)) {
        const prefix = existingLog.length > 0 && !existingLog.endsWith("\n") ? "\n" : "";
        yield* fileSystem
          .writeFileString(logPath, `${prefix}${summary.summaryLine}\n`, { flag: "a" })
          .pipe(Effect.ignore);
      }
    }
    if (summary.hasIssues && summary.warningDetail !== null) {
      yield* refresh;
    }
    return true;
  });

  // Watches environment.stateDir for atomic exit/record file updates, racing with WATCH_INTERVAL
  // as a safety fallback so completion surfaces in <50ms instead of polling every 15 seconds.
  const withStateDirWatcher = <A, E, R>(
    watchedFiles: ReadonlySet<string>,
    run: (captureChange: Effect.Effect<Effect.Effect<void>>) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.scoped(
      Effect.gen(function* () {
        const wakeupRef = yield* Ref.make(yield* Deferred.make<void>());
        const signal = Effect.gen(function* () {
          const next = yield* Deferred.make<void>();
          const previous = yield* Ref.getAndSet(wakeupRef, next);
          yield* Deferred.succeed(previous, undefined);
        });
        const ready = yield* Deferred.make<void>();
        const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
        yield* fileSystem.watch(environment.stateDir, { onReady: markReady }).pipe(
          Stream.filter((event) => {
            const name = environment.path.basename(event.path);
            return name === "" || watchedFiles.has(name);
          }),
          Stream.runForEach(() => signal),
          Effect.ensuring(Effect.sync(markReady)),
          Effect.ignoreCause,
          Effect.forkScoped,
        );
        yield* Deferred.await(ready).pipe(
          Effect.timeoutOrElse({
            duration: WATCH_READY_TIMEOUT,
            orElse: () => Effect.void,
          }),
        );
        const captureChange = Ref.get(wakeupRef).pipe(
          Effect.map((wakeup) =>
            Deferred.await(wakeup).pipe(
              Effect.timeoutOrElse({
                duration: WATCH_INTERVAL,
                orElse: () => Effect.void,
              }),
              Effect.asVoid,
            ),
          ),
        );
        return yield* run(captureChange);
      }),
    );

  const watchServices = Effect.fn("HostReleasePublisher.watchServices")(function* (
    record: BuildRecord,
    buildSucceeded: boolean,
  ) {
    const checkOnce = Effect.gen(function* () {
      const current = yield* readRecord;
      if (current === undefined || current.startedAt !== record.startedAt) return true;
      if (yield* reportServicesOutcome(record, buildSucceeded)) return true;
      const now = yield* Clock.currentTimeMillis;
      if (
        now - record.startedAt >= BUILD_MAX_MS ||
        record.pid === null ||
        !isAlive(record.pid, record.startedAt, now)
      ) {
        yield* reportServicesOutcome(record, buildSucceeded);
        return true;
      }
      return false;
    });
    if (yield* checkOnce) return;
    yield* withStateDirWatcher(WATCH_SERVICES_FILES, (captureChange) =>
      Effect.gen(function* () {
        while (true) {
          const waitForChange = yield* captureChange;
          if (yield* checkOnce) return;
          yield* waitForChange;
        }
      }),
    );
  });

  const launch = Effect.fn("HostReleasePublisher.launch")(
    function* (commit: string) {
      if (!enabled || build === undefined || repo === undefined) return;
      const startedNow = yield* DateTime.now;
      const startedAt = DateTime.toEpochMillis(startedNow);
      const startedAtIso = DateTime.formatIso(startedNow);
      yield* Ref.set(servicesWarningRef, null);
      const existingResultStat = yield* fileSystem.stat(resultPath).pipe(Effect.option);
      if (Option.isSome(existingResultStat)) {
        const existingMtimeMs = Option.map(existingResultStat.value.mtime, (date) =>
          date.getTime(),
        ).pipe(Option.getOrElse(() => Number.NaN));
        const existingResult = yield* fileSystem
          .readFileString(resultPath)
          .pipe(Effect.flatMap(decodeBuildResult), Effect.option);
        const existingTs = Option.isSome(existingResult)
          ? parseBuildResultTimestampMs(existingResult.value, existingMtimeMs)
          : existingMtimeMs;
        const preserveFreshResult =
          Number.isFinite(existingTs) && startedAt - existingTs <= CONCURRENT_RESULT_PRESERVE_MS;
        if (preserveFreshResult) {
          yield* logInfo("preserving fresh host build receipt before launch", { resultPath });
        } else {
          yield* fileSystem.remove(resultPath, { force: true });
        }
      }
      yield* fileSystem.remove(exitPath, { force: true });
      yield* fileSystem.remove(servicesExitPath, { force: true });
      const pendingRecord: BuildRecord = {
        build,
        commit,
        pid: null,
        startedAt,
        operation: "build-local",
        refusal: null,
      };
      // Persist identity before spawning so a crash cannot pair an old record with this run's result.
      yield* writeRecord(pendingRecord);
      const pid = yield* Effect.scoped(
        spawner
          .spawn(
            ChildProcess.make(
              "/bin/sh",
              [
                "-c",
                BUILD_SCRIPT,
                "sh",
                commit,
                resultPath,
                logPath,
                exitPath,
                servicesLogPath,
                servicesExitPath,
                startedAtIso,
              ],
              {
                cwd: repo,
                env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
                detached: true,
              },
            ),
          )
          .pipe(
            Effect.tap((child) => child.unref),
            Effect.map((child) => Number(child.pid)),
          ),
      ).pipe(Effect.option);
      yield* writeRecord(
        Option.isNone(pid)
          ? { ...pendingRecord, refusal: "The host build tool could not be started." }
          : { ...pendingRecord, pid: pid.value },
      );
      if (Option.isSome(pid)) yield* logInfo("local host build started", { commit, logPath });
    },
    Effect.catchCause((cause) =>
      logWarning("local host build could not start", { cause: Cause.pretty(cause) }),
    ),
  );

  // Runs while a host build is running, then stages a newer commit only if Update requested it.
  const watch: Effect.Effect<void> = Effect.gen(function* () {
    if ((yield* announce(true))?.state === "running") {
      yield* withStateDirWatcher(WATCH_BUILD_FILES, (captureChange) =>
        Effect.gen(function* () {
          while (true) {
            const waitForChange = yield* captureChange;
            if ((yield* announce(true))?.state !== "running") return;
            yield* waitForChange;
          }
        }),
      );
    }
    const record = yield* readRecord;
    const queued = (yield* Ref.getAndSet(queuedCommitRef, null)) ?? record?.queuedCommit ?? null;
    if (queued === null || queued === record?.commit) {
      const finalStatus = yield* refresh;
      if (record !== undefined && record.operation === "build-local" && record.refusal === null) {
        yield* watchServices(record, finalStatus?.state === "succeeded").pipe(Effect.forkIn(scope));
      }
      return;
    }
    if (record !== undefined && record.operation === "build-local" && record.refusal === null) {
      yield* reportServicesOutcome(record, false);
    }
    yield* launch(queued);
    yield* watch;
  });

  /** A local build that succeeded or runs for this commit needs no other. */
  const builtOrBuilding = Effect.fn("HostReleasePublisher.builtOrBuilding")(function* (
    commit: string,
  ) {
    const record = yield* readRecord;
    if (record === undefined || record.commit !== commit) return false;
    return (yield* statusOf(record)).state !== "failed";
  });

  const buildRequested = Effect.fn("HostReleasePublisher.buildRequested")(function* (
    commit: string,
  ) {
    if ((yield* refresh)?.state === "running") {
      yield* Ref.set(queuedCommitRef, commit);
      // Update's build-fix commit arrives just before the app relaunches to install itself.
      const running = yield* readRecord;
      if (running !== undefined) {
        yield* writeRecord({ ...running, queuedCommit: commit }).pipe(
          Effect.catchCause((cause) =>
            logWarning("could not persist the queued host build", { cause: Cause.pretty(cause) }),
          ),
        );
      }
      return;
    }
    if (yield* builtOrBuilding(commit)) return;
    yield* launch(commit);
    yield* watch.pipe(Effect.forkIn(scope));
  });

  const start = Effect.gen(function* () {
    if (!enabled || build === undefined) return;
    yield* localSourceUpdates.buildCommits.pipe(
      Stream.runForEach(buildRequested),
      Effect.forkIn(scope),
    );
    // Starting the app only observes a run left by an explicit Update; it never stages HEAD.
    yield* watch;
  }).pipe(Effect.forkIn(scope), Effect.asVoid, Effect.withSpan("desktop.hostRelease.start"));

  const retry = Effect.gen(function* () {
    const status = yield* refresh;
    if (status?.state === "running") return status;
    const record = yield* readRecord;
    if (status?.state !== "failed" || record === undefined || record.commit.length === 0)
      return status;
    // origin/main may have moved past the failed commit (Update's build fix, an agent's push);
    // the host tool refuses anything but the pushed head, so rebuild the checkout's head.
    const head = yield* localSourceUpdates.inspect.pipe(
      Effect.map((inspection) => inspection.currentCommit),
      Effect.orElseSucceed(() => undefined),
    );
    yield* launch(head ?? record.queuedCommit ?? record.commit);
    yield* watch.pipe(Effect.forkIn(scope));
    return yield* refresh;
  }).pipe(Effect.withSpan("desktop.hostRelease.retry"));

  return HostReleasePublisher.of({
    getStatus: enabled ? refresh : Effect.succeed(null),
    start,
    retry: enabled ? retry : Effect.succeed(null),
  });
});

/** Starts with the app; `start` does nothing unless this is a local source build with hosts. */
export const layer = Layer.effect(
  HostReleasePublisher,
  Effect.tap(make, (publisher) => publisher.start),
);
