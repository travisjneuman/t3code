// oxlint-disable effecttsgo/node-builtin-import -- the launcher must survive unloadable server versions, so it uses Node built-ins without Effect
// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- the launcher has no Effect runtime; handoff and crash-window checks use plain timers and Date.now()
// Fork add-on(host-releases): service launcher hooks for handoff waits, zero-migration skip, crash bundles and runtime paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { syncCurrentRuntime } from "./cloud/currentRuntime.ts";
import { LAUNCHER_VERSION_ENV, SERVICE_RUNTIME_VERSION } from "./cloud/runtimeVersion.ts";
import type {
  PendingServiceUpdate,
  ServiceLauncherContext,
  ServiceState,
} from "./cloud/serviceProtocol.ts";
import {
  decodeServiceUnit,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  serviceStateHasPendingUpdate,
  serviceUnitLogPathOf,
} from "./cloud/serviceProtocol.ts";

export { syncCurrentRuntime } from "./cloud/currentRuntime.ts";
export { isServiceUpdateTarget } from "./cloud/serviceProtocol.ts";

// Match desktopBootstrap update-in-progress marker without Effect.
const UPDATE_IN_PROGRESS_MARKER_FILE = "desktop-update-in-progress";
const UPDATE_IN_PROGRESS_TTL_MS = 60_000;
const UPDATE_IN_PROGRESS_POLL_MS = 1_000;
const HOME_OWNED_EXIT_CODE = 78;
const ZERO_MIGRATION_PREFLIGHT_TIMEOUT_MS = 15_000;
const CRASH_LOOP_WINDOW_MS = 60_000;
const CRASH_LOOP_THRESHOLD = 2;
const CRASH_BUNDLE_MAX_KEEP = 10;
const CRASH_BUNDLE_MAX_LOG_LINES = 120;
const CRASH_BUNDLE_LOG_TAIL_BYTES = 128 * 1024;

export const childLauncherEnv = (): Readonly<NodeJS.ProcessEnv> => ({
  [LAUNCHER_VERSION_ENV]: SERVICE_RUNTIME_VERSION,
});

// Retained recovery data must be visible if the filesystem blocks cleanup.
export function reportRecoveryCleanupFailure(error: unknown): void {
  process.stderr.write(
    `[service-launcher] Temporary database recovery cleanup failed: ${String(error)}\n`,
  );
}

export function logAndRethrowRecoveryCleanupFailure(error: unknown): never {
  reportRecoveryCleanupFailure(error);
  throw error;
}

const mainLogFileByBaseDir = new Map<string, string>();

// Probe server-owner.sqlite for an active exclusive lock (SQLITE_BUSY = 5).
function isHomeOwnershipLockedSync(baseDir: string): boolean {
  const lockPath = NodePath.join(baseDir, "userdata", "server-owner.sqlite");
  try {
    const db = new NodeSqlite.DatabaseSync(lockPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 0");
      db.prepare("SELECT count(*) FROM sqlite_master").get();
      return false;
    } finally {
      db.close();
    }
  } catch (cause) {
    return cause instanceof Error && "errcode" in cause && cause.errcode === 5;
  }
}

// Remaining wait for a fresh update handoff marker (capped at 60s TTL).
async function updateInProgressRemainingMs(baseDir: string): Promise<number> {
  const markerPath = NodePath.join(baseDir, "runtime", UPDATE_IN_PROGRESS_MARKER_FILE);
  let raw: string;
  try {
    raw = await NodeFSP.readFile(markerPath, "utf8");
  } catch {
    return 0;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }
  if (typeof parsed !== "object" || parsed === null) return 0;
  const { startedAt, expiresAt } = parsed as { startedAt?: unknown; expiresAt?: unknown };
  const now = Date.now();
  if (
    typeof startedAt === "number" &&
    typeof expiresAt === "number" &&
    Number.isFinite(startedAt) &&
    Number.isFinite(expiresAt) &&
    startedAt <= now &&
    expiresAt > now &&
    expiresAt > startedAt
  ) {
    return Math.min(expiresAt - now, UPDATE_IN_PROGRESS_TTL_MS);
  }
  return 0;
}

// Poll gently while desktop-update-in-progress is fresh instead of exiting 1.
async function waitForUpdateInProgress(
  baseDir: string,
  signal: AbortSignal,
  log: (line: string) => void,
): Promise<boolean> {
  let remaining = await updateInProgressRemainingMs(baseDir);
  if (remaining <= 0) return false;
  log(
    `[service-launcher] Update handoff in progress (${Math.ceil(remaining / 1000)}s remaining); waiting before starting.\n`,
  );
  const deadline = Date.now() + remaining;
  while (!signal.aborted && Date.now() < deadline) {
    const sleepMs = Math.min(
      UPDATE_IN_PROGRESS_POLL_MS,
      remaining,
      Math.max(1, deadline - Date.now()),
    );
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, sleepMs);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    if (signal.aborted) return true;
    if (!isHomeOwnershipLockedSync(baseDir)) break;
    remaining = await updateInProgressRemainingMs(baseDir);
    if (remaining <= 0) break;
  }
  return true;
}

// Wait out a fresh handoff marker during main() startup; returns true when aborted by a signal.
export async function waitBeforeMainRecovery(input: {
  readonly baseDir: string;
  readonly statePath: string;
  readonly output: number | undefined;
  readonly logFile?: string | undefined;
  readonly readStateContents: (statePath: string) => Promise<string | undefined>;
}): Promise<boolean> {
  if (input.logFile !== undefined) mainLogFileByBaseDir.set(input.baseDir, input.logFile);
  else mainLogFileByBaseDir.delete(input.baseDir);
  const initialContents = await input.readStateContents(input.statePath);
  if (initialContents !== undefined && serviceStateHasPendingUpdate(initialContents)) {
    return false;
  }
  if (!isHomeOwnershipLockedSync(input.baseDir)) {
    return false;
  }
  const startupAbort = new AbortController();
  const onStartupSignal = () => startupAbort.abort();
  process.once("SIGTERM", onStartupSignal);
  process.once("SIGINT", onStartupSignal);
  try {
    await waitForUpdateInProgress(input.baseDir, startupAbort.signal, (line) => {
      try {
        if (input.output === undefined) process.stderr.write(line);
        else NodeFS.writeSync(input.output, line);
      } catch {}
    });
  } finally {
    process.off("SIGTERM", onStartupSignal);
    process.off("SIGINT", onStartupSignal);
  }
  return startupAbort.signal.aborted;
}

// Ask the staged target runtime whether both ledgers have zero pending migrations against
// the live database; fail safe (false -> take backup) on any uncertainty.
async function probeTargetSkipsDatabaseBackup(
  entryPath: string,
  targetVersion: string,
  dbPath: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal | undefined,
): Promise<boolean> {
  try {
    if (signal?.aborted) return false;
    await NodeFSP.access(dbPath);
    const timeoutSignal = AbortSignal.timeout(ZERO_MIGRATION_PREFLIGHT_TIMEOUT_MS);
    const combinedSignal =
      signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
    const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
      entryPath,
      [
        "__service-preflight",
        "--database-path",
        dbPath,
        "--launcher-protocol",
        String(SERVICE_LAUNCHER_PROTOCOL),
        "--reject-pending-migrations",
      ],
      {
        env: { ...environment, [SERVICE_LAUNCHER_CONTEXT_ENV]: "" },
        signal: combinedSignal,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
    );
    const parsed: unknown = JSON.parse(stdout.trim());
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>).status === "ready" &&
      (parsed as Record<string, unknown>).version === targetVersion &&
      (parsed as Record<string, unknown>).launcherProtocol === SERVICE_LAUNCHER_PROTOCOL
    );
  } catch {
    return false;
  }
}

// Strip credential/token patterns before persisting diagnostic log lines.
function redactCrashLogLine(line: string): string {
  return line
    .replace(/\bBearer\s+[^\s"',;)\]]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,}\b/g, "[REDACTED_TOKEN]")
    .replace(
      /\b(token|api[_-]?key|secret|password|authorization|cookie)\s*([=:])\s*["']?[^\s"'&,;)}\]]+["']?/gi,
      "$1$2[REDACTED]",
    )
    .replace(/([?&](?:token|access_token|auth|key|secret)=)[^&#\s"']+/gi, "$1[REDACTED]");
}

// Read at most the last 120 redacted lines from service-launcher.log / server.log.
async function readRedactedTailLogLines(
  baseDir: string,
  preferredLogPath?: string | undefined,
): Promise<string[]> {
  const candidates = [
    ...(preferredLogPath === undefined ? [] : [preferredLogPath]),
    NodePath.join(baseDir, "userdata", "logs", "service-launcher.log"),
    NodePath.join(baseDir, "userdata", "logs", "server.log"),
    NodePath.join(baseDir, "logs", "service-launcher.log"),
    NodePath.join(baseDir, "logs", "server.log"),
    NodePath.join(baseDir, "service-launcher.log"),
    NodePath.join(baseDir, "server.log"),
  ];
  const seen = new Set<string>();
  for (const filePath of candidates) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    let handle: NodeFSP.FileHandle | undefined;
    try {
      handle = await NodeFSP.open(filePath, "r");
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0) continue;
      const readSize = Math.min(stat.size, CRASH_BUNDLE_LOG_TAIL_BYTES);
      const buffer = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await handle.read(buffer, 0, readSize, stat.size - readSize);
      const lines = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      return lines.slice(-CRASH_BUNDLE_MAX_LOG_LINES).map(redactCrashLogLine);
    } catch {
      continue;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
  return [];
}

// Persist and prune compact crash-loop bundles under <stateDir>/crash-bundles.
async function writeCrashLoopBundle(input: {
  readonly baseDir: string;
  readonly version: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly restartCountIn60s: number;
  readonly dbPath: string;
  readonly now: number;
  readonly logPath?: string | undefined;
}): Promise<string> {
  const bundleDir = NodePath.join(input.baseDir, "userdata", "crash-bundles");
  await NodeFSP.mkdir(bundleDir, { recursive: true, mode: 0o700 });
  // oxlint-disable-next-line effecttsgo/global-date -- Standalone launcher has no Effect runtime.
  const timestamp = new Date(input.now).toISOString();
  const safeTimestamp = timestamp.replace(/[:.]/g, "-");
  const safeVersion = input.version.replace(/[^A-Za-z0-9._+-]/g, "_");
  const bundlePath = NodePath.join(bundleDir, `${safeTimestamp}-${safeVersion}.json`);
  const lastLogLines = await readRedactedTailLogLines(input.baseDir, input.logPath);
  const payload = {
    timestamp,
    version: input.version,
    exitCode: input.exitCode,
    signal: input.signal,
    restartCountIn60s: input.restartCountIn60s,
    lastLogLines,
    dbPath: input.dbPath,
  };
  const tmpPath = `${bundlePath}.${process.pid}.${NodeCrypto.randomBytes(2).toString("hex")}.tmp`;
  await NodeFSP.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  try {
    await NodeFSP.rename(tmpPath, bundlePath);
  } catch (error) {
    await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  const entries = (await NodeFSP.readdir(bundleDir).catch(() => [] as string[]))
    .filter((entry) => entry.endsWith(".json") && !entry.startsWith("."))
    .sort();
  if (entries.length > CRASH_BUNDLE_MAX_KEEP) {
    for (const stale of entries.slice(0, entries.length - CRASH_BUNDLE_MAX_KEEP)) {
      await NodeFSP.rm(NodePath.join(bundleDir, stale), { force: true }).catch(() => undefined);
    }
  }
  return bundlePath;
}

export interface LauncherForkHooksDeps {
  readonly baseDir: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly logPath?: string | undefined;
  readonly serviceUnit?: { readonly path: string } | undefined;
  readonly log: (line: string) => void;
  readonly runtimeEntryPath: (version: string) => string;
  readonly getState: () => ServiceState;
  readonly setState: (next: ServiceState) => void;
  readonly readState: () => Promise<ServiceState>;
  readonly stateDirOwned: () => Promise<boolean>;
  readonly onStateDirOwned: () => Promise<void>;
  readonly onResumeAfterUpdate: (state: ServiceState) => Promise<void>;
}

export interface LauncherForkHooks {
  readonly waitBeforeRunStart: (signal: AbortSignal) => Promise<void>;
  readonly targetSkipsDatabaseBackup: (
    targetVersion: string,
    dbPath: string,
    budgetMs: number,
  ) => Promise<boolean>;
  readonly shouldSkipTrialDatabaseBackup: (
    pending: PendingServiceUpdate,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly backupDatabaseIfNeeded: (
    pending: PendingServiceUpdate,
    signal: AbortSignal,
    backup: () => Promise<void>,
  ) => Promise<void>;
  readonly checkBackupBlocker: (
    targetVersion: string,
    dbPath: string,
    budgetMs: number,
    check: () => Promise<string | undefined>,
  ) => Promise<string | undefined>;
  readonly startOnlineBackupIfNeeded: (
    pending: PendingServiceUpdate,
    start: () => Promise<(() => Promise<void>) | undefined>,
  ) => Promise<(() => Promise<void>) | undefined>;
  readonly spawnChild: (
    version: string,
    spawnArguments: { readonly command: string; readonly args: ReadonlyArray<string> },
    context: ServiceLauncherContext,
    io: {
      readonly output: number | undefined;
      readonly appendStdout: boolean;
      readonly appendStderr: boolean;
    },
  ) => Promise<NodeChildProcess.ChildProcess>;
  readonly markZeroMigrationUpdate: (pending: PendingServiceUpdate) => void;
  readonly isZeroMigrationUpdate: (updateId: string) => boolean;
  readonly clearZeroMigrationUpdate: (updateId: string) => void;
  readonly handleActiveExit: (
    version: string,
    exitCode: number | null,
    exitSignal: NodeJS.Signals | null,
    stopSignal: AbortSignal,
  ) => Promise<boolean>;
}

const hooksByLauncher = new WeakMap<object, LauncherForkHooks>();

export function attach(launcher: object, deps: LauncherForkHooksDeps): LauncherForkHooks {
  const hooks = createLauncherHooks(deps);
  hooksByLauncher.set(launcher, hooks);
  return hooks;
}

export function forLauncher(launcher: object): LauncherForkHooks {
  const hooks = hooksByLauncher.get(launcher);
  if (hooks === undefined) {
    throw new Error("Launcher fork hooks were not attached.");
  }
  return hooks;
}

export function createLauncherHooks(deps: LauncherForkHooksDeps): LauncherForkHooks {
  const {
    baseDir,
    environment,
    logPath,
    serviceUnit,
    log,
    runtimeEntryPath,
    getState,
    setState,
    readState,
    stateDirOwned,
    onStateDirOwned,
    onResumeAfterUpdate,
  } = deps;
  const zeroMigrationUpdateIds = new Set<string>();
  let preflightedZeroMigration:
    | { readonly targetVersion: string; readonly dbPath: string }
    | undefined;
  let recentUnexpectedExits: number[] = [];
  let recentUnexpectedExitsVersion: string | undefined;

  const markZeroMigrationUpdate = (pending: PendingServiceUpdate): void => {
    zeroMigrationUpdateIds.clear();
    zeroMigrationUpdateIds.add(pending.id);
    log(
      `[service-launcher] Target t3@${pending.targetVersion} adds no database migrations; skipping pre-update database backup.\n`,
    );
  };

  const matchesPreflightedZeroMigration = (pending: PendingServiceUpdate): boolean => {
    if (
      preflightedZeroMigration === undefined ||
      preflightedZeroMigration.targetVersion !== pending.targetVersion ||
      preflightedZeroMigration.dbPath !== pending.dbPath
    ) {
      return false;
    }
    preflightedZeroMigration = undefined;
    markZeroMigrationUpdate(pending);
    return true;
  };

  const resolvePreferredLogPath = async (): Promise<string | undefined> => {
    if (logPath !== undefined) return logPath;
    const fromMain = mainLogFileByBaseDir.get(baseDir);
    if (fromMain !== undefined) return fromMain;
    if (serviceUnit === undefined) return undefined;
    const contents = await NodeFSP.readFile(serviceUnit.path)
      .then(decodeServiceUnit)
      .catch(() => undefined);
    return contents === undefined ? undefined : serviceUnitLogPathOf(contents);
  };

  // Track unexpected active exits within 60s and capture a crash bundle at >= 2.
  const recordUnexpectedActiveExit = async (
    version: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> => {
    try {
      const now = Date.now();
      const cutoff = now - CRASH_LOOP_WINDOW_MS;
      const bundleDir = NodePath.join(baseDir, "userdata", "crash-bundles");
      const windowFile = NodePath.join(bundleDir, ".recent-exits.json");
      if (recentUnexpectedExitsVersion !== version) {
        recentUnexpectedExitsVersion = version;
        recentUnexpectedExits = [];
        // Merge persisted timestamps across supervisor restarts for the same active version.
        const raw = await NodeFSP.readFile(windowFile, "utf8").catch(() => undefined);
        if (raw !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = undefined;
          }
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            (parsed as { version?: unknown }).version === version &&
            Array.isArray((parsed as { exits?: unknown }).exits)
          ) {
            recentUnexpectedExits = (parsed as { exits: unknown[] }).exits.filter(
              (ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && ts >= cutoff,
            );
          }
        }
      } else {
        recentUnexpectedExits = recentUnexpectedExits.filter((ts) => ts >= cutoff);
      }
      recentUnexpectedExits.push(now);
      await NodeFSP.mkdir(bundleDir, { recursive: true, mode: 0o700 });
      const windowTmp = `${windowFile}.${process.pid}.${NodeCrypto.randomBytes(2).toString("hex")}.tmp`;
      await NodeFSP.writeFile(
        windowTmp,
        JSON.stringify({ version, exits: recentUnexpectedExits }),
        { flag: "wx", mode: 0o600, flush: true },
      );
      await NodeFSP.rename(windowTmp, windowFile).catch(() =>
        NodeFSP.rm(windowTmp, { force: true }).catch(() => undefined),
      );
      if (recentUnexpectedExits.length < CRASH_LOOP_THRESHOLD) return;
      const dbPath = NodePath.join(baseDir, "userdata", "statev2.sqlite");
      const preferredLogPath = await resolvePreferredLogPath();
      const bundlePath = await writeCrashLoopBundle({
        baseDir,
        version,
        exitCode,
        signal,
        restartCountIn60s: recentUnexpectedExits.length,
        dbPath,
        now,
        ...(preferredLogPath === undefined ? {} : { logPath: preferredLogPath }),
      });
      log(
        `[service-launcher] Captured crash-loop bundle (${recentUnexpectedExits.length} exits in 60s): ${bundlePath}\n`,
      );
    } catch {
      // Best-effort diagnostics: never mask the child exit failure.
    }
  };

  return {
    async waitBeforeRunStart(signal) {
      if (
        signal.aborted ||
        getState().update?.status === "pending" ||
        !isHomeOwnershipLockedSync(baseDir)
      ) {
        return;
      }
      if (!(await waitForUpdateInProgress(baseDir, signal, log)) || signal.aborted) return;
      setState(await readState().catch(() => getState()));
    },

    targetSkipsDatabaseBackup(targetVersion, dbPath, budgetMs) {
      return probeTargetSkipsDatabaseBackup(
        runtimeEntryPath(targetVersion),
        targetVersion,
        dbPath,
        environment,
        AbortSignal.timeout(Math.max(0, Math.ceil(budgetMs))),
      );
    },

    async shouldSkipTrialDatabaseBackup(pending, signal) {
      if (zeroMigrationUpdateIds.has(pending.id) || matchesPreflightedZeroMigration(pending)) {
        return true;
      }
      const skip = await probeTargetSkipsDatabaseBackup(
        runtimeEntryPath(pending.targetVersion),
        pending.targetVersion,
        pending.dbPath,
        environment,
        signal,
      );
      if (skip) markZeroMigrationUpdate(pending);
      return skip;
    },

    async backupDatabaseIfNeeded(pending, signal, backup) {
      if (await this.shouldSkipTrialDatabaseBackup(pending, signal)) return;
      await backup();
    },

    async checkBackupBlocker(targetVersion, dbPath, budgetMs, check) {
      const skip = await probeTargetSkipsDatabaseBackup(
        runtimeEntryPath(targetVersion),
        targetVersion,
        dbPath,
        environment,
        AbortSignal.timeout(Math.max(0, Math.ceil(budgetMs))),
      );
      if (skip) {
        preflightedZeroMigration = { targetVersion, dbPath };
        return undefined;
      }
      preflightedZeroMigration = undefined;
      return check().catch(
        (error: unknown) =>
          `Could not check that the database backup fits before updating: ${error instanceof Error ? error.message : String(error)}. The server was not stopped.`,
      );
    },

    async startOnlineBackupIfNeeded(pending, start) {
      if (zeroMigrationUpdateIds.has(pending.id) || matchesPreflightedZeroMigration(pending)) {
        return undefined;
      }
      return start();
    },

    async spawnChild(version, spawnArguments, context, io) {
      const entryPath = await syncCurrentRuntime(baseDir, version);
      return NodeChildProcess.spawn(entryPath, spawnArguments.args, {
        env: {
          ...environment,
          [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context),
          ...childLauncherEnv(),
        },
        stdio:
          io.output === undefined
            ? [
                "inherit",
                io.appendStdout ? "pipe" : "inherit",
                io.appendStderr ? "pipe" : "inherit",
                "ipc",
              ]
            : ["ignore", io.output, io.output, "ipc"],
      });
    },

    markZeroMigrationUpdate,
    isZeroMigrationUpdate: (updateId) => zeroMigrationUpdateIds.has(updateId),
    clearZeroMigrationUpdate: (updateId) => {
      zeroMigrationUpdateIds.delete(updateId);
    },

    async handleActiveExit(version, exitCode, exitSignal, stopSignal) {
      if (
        exitCode === HOME_OWNED_EXIT_CODE &&
        isHomeOwnershipLockedSync(baseDir) &&
        (await waitForUpdateInProgress(baseDir, stopSignal, log))
      ) {
        if (stopSignal.aborted) return true;
        const nextState = await readState().catch(() => getState());
        setState(nextState);
        if (await stateDirOwned()) {
          await onStateDirOwned();
          return true;
        }
        await onResumeAfterUpdate(nextState);
        return true;
      }
      if (exitSignal !== "SIGTERM") {
        await recordUnexpectedActiveExit(version, exitCode, exitSignal);
      }
      return false;
    },
  };
}
