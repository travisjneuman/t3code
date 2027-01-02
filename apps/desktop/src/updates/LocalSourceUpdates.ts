// oxlint-disable effecttsgo/node-builtin-import -- The recovery copy needs lstat, rmdir and SQLite's backup, which Effect's FileSystem lacks.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import {
  type DesktopSourceSyncProgress,
  type RepairAgent,
  repairAgentLabel,
  repairAgentsFromSettings,
  repairSessionTitle,
  UPSTREAM_SYNC_PROMPT_PREFIX,
} from "@t3tools/contracts/forkExports";
import {
  buildEnvironmentCaptureCommand,
  listLoginShellCandidates,
  mergePathEntries,
} from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { findCheckoutBuild } from "./CheckoutBuildLock.ts";
import {
  applySingleTurnPatchResponse,
  buildConflictContextPack,
  buildSingleTurnPatchPrompt,
  computeInstallHash,
  extractIndexedConflictHunks,
  type IndexedConflictHunk,
  INSTALL_HASH_FILE,
  readExtensionPointRegistries,
  tryAutoResolveAdditiveConflictsPartial,
  tryAutoResolveConflict,
} from "./mergeAutoResolvers.ts";

const COMMAND_OUTPUT_LIMIT = 16_000;
const MARKER_REPORT_OUTPUT_LIMIT = 1_048_576;
const LOCAL_UPDATE_HELPER_PATH = "local-source-update-helper.sh";
// Holds at most one build: cleared before each build, after a failed build, and by the install helper.
const SOURCE_UPDATE_BUILDS_DIR = "source-updates";
// Preserves the previous working .app bundle until the updated app boots healthy.
export const PREVIOUS_APP_BUNDLE_DIR = "previous-app.bundle";
// Holds the database as it was before an update migrated it, until that update starts healthy.
const RECOVERY_DIR = "source-update-recovery";
const RECOVERY_DATABASE = "database.sqlite";
const RECOVERY_RECEIPT = "receipt.json";
// Long enough for a stopping backend to let go of the database; the wait blocks the main process.
const RECOVERY_BUSY_TIMEOUT_MS = 2_000;
const RECOVERY_FILES = [RECOVERY_DATABASE, RECOVERY_RECEIPT] as const;
const RECOVERY_STAGING_FILES = [
  ...RECOVERY_FILES,
  `${RECOVERY_DATABASE}-journal`,
  `${RECOVERY_DATABASE}-wal`,
  `${RECOVERY_DATABASE}-shm`,
] as const;
const LOCKFILE_PATH = "pnpm-lock.yaml";
// Update commits lockfile and repair edits under this subject only after the build that
// stamped the app with the commit before it.
const BUILD_FIX_SUBJECT = "fix(desktop): build upstream nightly ";
const MERGE_AGENT_TIMEOUT = "20 minutes";
const AGENT_READINESS_TIMEOUT = "20 seconds";
/** macOS Keychain item with a `claude setup-token` token, which outlasts the CLI's own sign-in. */
const CLAUDE_TOKEN_KEYCHAIN_SERVICE = "t3code-repair-claude-token";
const CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
// Each pass can only see the first error the build reports.
const MAX_BUILD_REPAIR_PASSES = 3;
const CONFLICT_MARKER_PATTERN = /^(?:<{7}|>{7})(?: |$)/mu;
const ANSI_PATTERN = /\u001b\[[0-9;]*m/gu;
// Overrides the checkout path the build recorded in the packaged package.json.
const SOURCE_REPOSITORY_PATH_ENV = "T3CODE_SOURCE_REPOSITORY_PATH";
// A repository sync script that pushes with `push-safe`; without it, plain git pushes.
const SYNC_RUNNER_ENV = "TJN_REPO_SYNC_RUNNER";
// The Claude CLI and vp are on the login shell's PATH, not launchd's.
const LOGIN_SHELL_ENV_NAMES = ["PATH", SYNC_RUNNER_ENV] as const;
const LOGIN_SHELL_TIMEOUT = "30 seconds";
const UPSTREAM_REPOSITORY = "pingdotgg/t3code";
const UPSTREAM_REMOTE_URL = "https://github.com/pingdotgg/t3code.git";
// The scheme, user, and host of a GitHub remote: https, ssh, scp-style, or git protocol.
const GITHUB_REMOTE_PREFIX =
  /^(?:(?:https?|ssh|git|git\+ssh):\/\/)?(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?[/:]/iu;
/** Every line the fork adds or changes in an upstream file carries this text. */
const FORK_MARKER = "Fork add-on";
const FORK_ADDONS_GENERATED_PATHS = [
  "packages/contracts/src/forkCapabilities.ts",
  ".github/README.md",
] as const;
type MergeAgentPhase = "resolving" | "repairing" | "build-repair";
const HIGH_MERGE_EFFORTS = new Set(["high", "xhigh", "max"]);
const SMALL_BUILD_FAILURE_CHARS = 2_500;
const FIX_OVERLAP_PROXIMITY_LINES = 25;
const GIT_MERGE_DRIVER_NAME = "T3 fork deterministic merge driver";
const GIT_MERGE_DRIVER_COMMAND = "node scripts/git-merge-driver.ts %O %A %B %P";
const SINGLE_TURN_MAX_FILES = 3;
const SINGLE_TURN_MAX_HUNKS = 6;
const SINGLE_TURN_TIMEOUT = "3 minutes";
const SCOPED_TSGO_TIMEOUT = "45 seconds";
const SCOPED_TSGO_DIAGNOSTIC_LIMIT = 80;

const MECHANICAL_CONFLICT_MEDIUM_MAX_FILES = 8;
const isPostMergeAuditEnabled = () => process.env.T3CODE_POST_MERGE_AUDIT === "1";

function effectiveMergeAgentEffort(
  configuredEffort: string,
  phase: MergeAgentPhase,
  options?: {
    readonly conflictCount?: number;
    readonly failureLength?: number;
  },
): string {
  const shouldCapToMedium =
    phase === "repairing" ||
    (phase === "resolving" &&
      options?.conflictCount !== undefined &&
      options.conflictCount <= MECHANICAL_CONFLICT_MEDIUM_MAX_FILES) ||
    (phase === "build-repair" &&
      options?.failureLength !== undefined &&
      options.failureLength < SMALL_BUILD_FAILURE_CHARS);
  return shouldCapToMedium && HIGH_MERGE_EFFORTS.has(configuredEffort)
    ? "medium"
    : configuredEffort;
}

const MERGE_AGENT_RULES = [
  `${UPSTREAM_SYNC_PROMPT_PREFIX} (${UPSTREAM_REPOSITORY}) into this fork.`,
  "Keep upstream's text and code everywhere; never revert or reword an upstream change.",
  `Every fork line in an upstream file carries "${FORK_MARKER}(<id>)" on that line, naming its add-on id, not on a separate comment above a block. Keep each marker's id when moving it. Preserve each fork behavior, not obsolete upstream scaffolding.`,
  `Leave no unexplained marked-line loss: move markers with moved code, and report obsolete marked lines instead of recreating removed scaffolding. Never add markers to lines that do not carry fork behavior.`,
  "Plug-in first: keep new or adapted fork logic in sibling `fork*Hooks.ts(x)` / fork-owned files instead of growing inline blocks in upstream files (keep upstream hooks minimal 1-liners). The fork's identity lives in apps/desktop/src/remote-apps/RemoteAppDistribution.ts and packages/shared/src/branding.ts.",
  "Retire aggressively: whenever upstream natively solves a fork fix, delete the obsolete hook and any dead helper code, and record it in `dispositions`.",
  "Zero-regression perf, token, security & lint bar: obey `Effect.fn`/`Effect.fnUntraced`, JSDoc <=4 lines, no raw `JSON.parse`/`try/catch` inside `Effect.gen`, no `useMemo`/`useCallback` in `apps/web/` (React Compiler), semantic theme tokens, GT i18n (`fork-translations/`), no uncached polling/FS walks or sync EventLoop I/O, no prompt-cache busters or unfolded large logs, and zero private hostnames/IPs/vault paths.",
  "Where upstream renamed or moved code a fork add-on uses, update the add-on and every reference to the moved module or renamed identifier, not just the first.",
  "Relevant conflict hunks, upstream commit subjects, HEAD markers, and matching add-on entries are already provided inline below. Do not read full fork/addons.json, docs/internals/fork-add-ons.md, or scripts/fork-addons.ts.",
  "Strict 2-turn batch discipline: exact verbatim `<<<<<<< ... >>>>>>>` conflict blocks are included below. Call `edit` directly in Turn 1 for every straightforward hunk, and batch ALL additional `read` calls in parallel in Turn 1 (never re-read a file already in context) followed by ALL remaining `edit` calls in parallel in Turn 2. Do NOT `grep` for conflict markers before or after editing; stop as soon as conflicts or build errors are fixed.",
  "Change only what the task needs.",
].join(" ");
const NIGHTLY_TAG_GLOB = "v*-nightly.*";
const NIGHTLY_TAG_PATTERN = /^v\d+\.\d+\.\d+-nightly\.\d+\.\d+$/u;
const UNRESOLVED_PATH_LIST_LIMIT = 10;
// Upstream's release workflow stamps the nightly version into these manifests
// before building (scripts/update-release-package-versions.ts). The server
// reports its own package version, so an unstamped build shows a client/server
// mismatch and offers a server update that cannot exist.
const RELEASE_PACKAGE_FILES = [
  "apps/server/package.json",
  "apps/desktop/package.json",
  "apps/web/package.json",
  "packages/contracts/package.json",
] as const;
const PACKAGE_VERSION_PATTERN = /("version":\s*")[^"]*(")/u;

// scripts/build-desktop-artifact.ts records the checkout it built from here.
const RecordedSourceRepository = Schema.fromJsonString(
  Schema.Struct({
    t3codeSourceRepositoryPath: Schema.optionalKey(Schema.String),
    t3codeCommitHash: Schema.optionalKey(Schema.String), // Fork add-on: detect unbuilt fork changes.
  }),
);
const decodeRecordedSourceRepository = Schema.decodeUnknownEffect(RecordedSourceRepository);

const MigrationManifest = Schema.NonEmptyArray(Schema.Tuple([Schema.Int, Schema.String]));

// scripts/build-desktop-artifact.ts stamps the migrations of the source it built the server from.
const decodeBuiltApplication = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.String,
      t3codeCommitHash: Schema.String,
      t3codeDatabaseMigrations: Schema.Struct({
        upstream: MigrationManifest,
        fork: MigrationManifest,
      }),
    }),
  ),
);

const MigrationHeads = Schema.Struct({ upstream: Schema.Int, fork: Schema.Int });
type MigrationHeads = typeof MigrationHeads.Type;

const RecoveryReceipt = Schema.fromJsonString(
  Schema.Struct({
    databasePath: Schema.String,
    createdAt: Schema.String,
    previous: Schema.Struct({ version: Schema.String, commit: Schema.NullOr(Schema.String) }),
    target: Schema.Struct({ version: Schema.String, commit: Schema.String }),
    recordedMigrations: MigrationHeads,
    targetMigrations: MigrationHeads,
  }),
);
const encodeRecoveryReceipt = Schema.encodeEffect(RecoveryReceipt);
const decodeRecoveryReceipt = Schema.decodeUnknownEffect(RecoveryReceipt);

const LocalSourceUpdateOperation = Schema.Literals([
  "configuration",
  "inspect",
  "fetch",
  "merge",
  "push",
  "build",
  "install",
]);
type LocalSourceUpdateOperation = typeof LocalSourceUpdateOperation.Type;

export class LocalSourceUpdateError extends Schema.TaggedError<LocalSourceUpdateError>()(
  "LocalSourceUpdateError",
  {
    operation: LocalSourceUpdateOperation,
    repositoryPath: Schema.String,
    detail: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Local source update ${this.operation} failed for ${this.repositoryPath}: ${this.detail}`;
  }
}

export interface LocalSourceUpdateInspection {
  readonly repositoryPath: string;
  readonly currentCommit: string;
  readonly installedCommit?: string; // Fork add-on: nightly version alone does not identify a fork build.
  /** Commit of the build waiting to be installed, if any. */
  readonly pendingBuildCommit?: string;
  /** Newest upstream nightly tag reachable from upstream/main, e.g. `v0.0.46-nightly.20261003.2610`. */
  readonly upstreamTag: string;
  /** The tag without its leading `v`; used as the local build version. */
  readonly upstreamVersion: string;
  /** Commit the nightly tag points at. */
  readonly upstreamCommit: string;
  readonly ahead: number;
  readonly behind: number;
}

// Fork add-on: builds stamp `git rev-parse --short=12 HEAD`, while inspect
// reads the full HEAD, so the installed commit only ever matches as a prefix.
export const runsCheckedOutCommit = (
  inspection: Pick<LocalSourceUpdateInspection, "currentCommit" | "installedCommit">,
): boolean =>
  inspection.installedCommit !== undefined &&
  inspection.installedCommit.length >= 7 &&
  inspection.currentCommit.toLowerCase().startsWith(inspection.installedCommit);

/** Pushing to origin is best effort: whoever builds the fork may not be able to push it. */
export type ForkPushResult =
  | { readonly pushed: true }
  | { readonly pushed: false; readonly reason: string };

export interface LocalSourceUpdateBuild {
  readonly version: string;
  readonly applicationBundlePath: string;
  readonly push: ForkPushResult;
  /** HEAD the bundle was built from; a pending build is reused only while HEAD is unchanged. */
  readonly commit?: string;
}

export interface LocalSourceSyncResult {
  /** Upstream commits the sync merged; 0 when the fork already had them all. */
  readonly merged: number;
  readonly upstreamTag: string;
  /** Null when nothing was merged, so nothing was pushed. */
  readonly push: ForkPushResult | null;
  /** Repair agents passed over for the next one, each with its label and reason. */
  readonly skippedAgents?: ReadonlyArray<string>;
  /** Repairs that succeeded on Claude Code's own sign-in after the repair token was rejected. */
  readonly rejectedTokens?: ReadonlyArray<string>;
}

export class LocalSourceUpdates extends Context.Service<
  LocalSourceUpdates,
  {
    readonly enabled: Effect.Effect<boolean>;
    /** The source checkout updates build from, when one is configured. */
    readonly repositoryPath: Option.Option<string>;
    readonly inspect: Effect.Effect<LocalSourceUpdateInspection, LocalSourceUpdateError>;
    readonly syncAndBuild: Effect.Effect<LocalSourceUpdateBuild, LocalSourceUpdateError>;
    readonly install: Effect.Effect<void, LocalSourceUpdateError>;
    /** Serializes install preparation against startup recovery and previous-bundle cleanup. */
    readonly withRecoveryLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** Merges upstream/main with the merge agent and pushes, without building. */
    readonly syncSource: Effect.Effect<LocalSourceSyncResult, LocalSourceUpdateError>;
    /**
     * For the background poller. Merges only the newest upstream nightly,
     * without the merge agent. A conflict or a dropped fork add-on line aborts
     * the merge, and that nightly is skipped until a newer one lands or the
     * sync button (which has the agent) merges it.
     */
    readonly autoSyncSource: Effect.Effect<LocalSourceSyncResult, LocalSourceUpdateError>;
    /**
     * Each commit an Update pushed to the fork, so the host release publisher builds it on the
     * hosts alongside this Mac. A sync's push only pulls the other checkouts.
     */
    readonly buildCommits: Stream.Stream<string>;
  }
>()("@t3tools/desktop/updates/LocalSourceUpdates") {}

/** The IPC boundary supplies this callback only for an interactive source sync. */
export const SourceSyncProgress = Context.Reference<
  (progress: DesktopSourceSyncProgress) => Effect.Effect<void>
>("@t3tools/desktop/updates/SourceSyncProgress", { defaultValue: () => () => Effect.void });

const reportProgress = (progress: DesktopSourceSyncProgress) =>
  Effect.flatMap(SourceSyncProgress, (report) => report(progress));

interface CommandResult {
  readonly stdout: string;
  readonly stdoutTruncated: boolean;
  readonly stderr: string;
  readonly exitCode: number;
}

const { logInfo: logSourceInfo, logWarning: logSourceWarning } =
  DesktopObservability.makeComponentLogger("desktop-updater");

const DEFAULT_MAC_LAUNCHD_LABEL = "dev.neuman.t3code.server";
const MAC_LAUNCHD_LABEL_ENV = "T3CODE_LAUNCHD_LABEL";
// Bound wait for the exiting Electron parent so a stalled quit never leaves the helper hanging forever.
const LOCAL_UPDATE_PARENT_WAIT_MAX_ATTEMPTS = 240;

const LOCAL_UPDATE_HELPER = `#!/bin/sh
set -eu

source_app="$1"
target_app="$2"
parent_pid="$3"
builds_dir="$4"
state_dir="$5"
repo_path="\${6:-}"
launchd_label="\${7:-${DEFAULT_MAC_LAUNCHD_LABEL}}"
backup_app="\${target_app}.previous-\${parent_pid}"
preserved_app="\${state_dir}/${PREVIOUS_APP_BUNDLE_DIR}"

wait_attempts=0
while kill -0 "$parent_pid" 2>/dev/null; do
  wait_attempts=$((wait_attempts + 1))
  if [ "$wait_attempts" -ge ${LOCAL_UPDATE_PARENT_WAIT_MAX_ATTEMPTS} ]; then
    exit 1
  fi
  sleep 0.25
done

if [ ! -d "$source_app" ]; then
  exit 1
fi

if [ -e "$target_app" ]; then
  mv "$target_app" "$backup_app"
fi

if mv "$source_app" "$target_app"; then
  # Preserve the prior working app bundle until the updated app boots healthy,
  # and clean up leftover build output.
  if [ -e "$backup_app" ]; then
    rm -rf "$preserved_app"
    mv "$backup_app" "$preserved_app" || true
  fi
  rm -rf "$builds_dir"
  launchd_plist="\${HOME:-}/Library/LaunchAgents/\${launchd_label}.plist"
  if [ -n "$repo_path" ] && [ -n "\${HOME:-}" ] && [ -f "$launchd_plist" ] && [ -f "$repo_path/scripts/tjn-mac-server-launchd.ts" ]; then
    launchd_node=""
    for candidate in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node "\${HOME}/.vite-plus/bin/node"; do
      if [ -n "$candidate" ] && [ -x "$candidate" ]; then
        launchd_node="$candidate"
        break
      fi
    done
    if [ -n "$launchd_node" ]; then
      (
        cd "$repo_path" &&
        T3CODE_LAUNCHD_LABEL="$launchd_label" T3CODE_APP_BUNDLE_PATH="$target_app" "$launchd_node" scripts/tjn-mac-server-launchd.ts upgrade-if-idle
      ) > "$state_dir/mac-launchd-upgrade.log" 2>&1 || true
    fi
  fi
  /usr/bin/open "$target_app"
  exit 0
fi

if [ -e "$backup_app" ]; then
  mv "$backup_app" "$target_app" || true
fi
exit 1
`;

class DatabaseRecoveryError extends Schema.TaggedError<DatabaseRecoveryError>()(
  "DatabaseRecoveryError",
  { detail: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Database recovery copy: ${this.detail}`;
  }
}

const recoveryError = (detail: string) => (cause: unknown) =>
  new DatabaseRecoveryError({ detail, cause });

const failRecovery = (detail: string) => Effect.fail(recoveryError(detail)(new Error(detail)));

const lstat = (path: string) =>
  Effect.try({
    try: () => NodeFS.lstatSync(path, { throwIfNoEntry: false }),
    catch: recoveryError(`could not inspect ${path}`),
  });

const isOwn = (stat: NodeFS.Stats) => stat.uid === process.getuid?.();

const openReadOnly = (databasePath: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () =>
        new NodeSqlite.DatabaseSync(databasePath, {
          readOnly: true,
          timeout: RECOVERY_BUSY_TIMEOUT_MS,
        }),
      catch: recoveryError("could not open the database"),
    }),
    // Nothing was written through this connection, so a failed close must not fail the update.
    (db) =>
      Effect.try({
        try: () => db.close(),
        catch: recoveryError("could not close the database"),
      }).pipe(Effect.catch((error) => logSourceWarning(error.message, { cause: error.cause }))),
  );

/** The newest migration a ledger records, or undefined when none ran. */
function readLedgerHead(db: NodeSqlite.DatabaseSync, table: string) {
  const ledger = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  if (ledger === undefined) return undefined;
  const row = db
    .prepare(`SELECT migration_id AS id, name FROM ${table} ORDER BY migration_id DESC LIMIT 1`)
    .get();
  return row === undefined ? undefined : { id: Number(row.id), name: String(row.name) };
}

const readLedgerHeads = (db: NodeSqlite.DatabaseSync) =>
  Effect.try({
    try: () => ({
      upstream: readLedgerHead(db, "effect_sql_migrations"),
      fork: readLedgerHead(db, "fork_sql_migrations"),
    }),
    catch: recoveryError("could not read the database's migration history"),
  });

/** Deletes a folder of ours only when it holds nothing but the named regular files. */
const removeOwnedFolder = Effect.fn("desktop.localSourceUpdates.removeOwnedFolder")(function* (
  directory: string,
  files: ReadonlyArray<string>,
) {
  const stat = yield* lstat(directory);
  if (stat === undefined) return;
  if (!stat.isDirectory() || !isOwn(stat)) {
    return yield* failRecovery(`${directory} is not this app's folder`);
  }
  const entries = yield* Effect.try({
    try: () => NodeFS.readdirSync(directory),
    catch: recoveryError(`could not read ${directory}`),
  });
  for (const entry of entries) {
    const entryStat = files.includes(entry) ? yield* lstat(`${directory}/${entry}`) : undefined;
    if (entryStat === undefined || !entryStat.isFile() || !isOwn(entryStat)) {
      return yield* failRecovery(
        `${directory} holds something this app did not put there; move it elsewhere`,
      );
    }
  }
  yield* Effect.try({
    try: () => {
      // In `files` order: the receipt goes after the database, so a cut-off removal can resume.
      for (const file of files) {
        if (entries.includes(file)) NodeFS.unlinkSync(`${directory}/${file}`);
      }
      NodeFS.rmdirSync(directory);
    },
    catch: recoveryError(`could not remove ${directory}`),
  });
});

const readRecoveryReceipt = Effect.fn("desktop.localSourceUpdates.readRecoveryReceipt")(function* (
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const stat = yield* lstat(directory);
  if (stat === undefined || !stat.isDirectory() || !isOwn(stat)) {
    return yield* failRecovery(`${directory} is not this app's folder`);
  }
  const path = `${directory}/${RECOVERY_RECEIPT}`;
  const receipt = yield* lstat(path);
  if (receipt === undefined) return undefined;
  if (!receipt.isFile() || !isOwn(receipt)) {
    return yield* failRecovery(`${path} is not this app's file`);
  }
  return yield* fileSystem
    .readFileString(path)
    .pipe(
      Effect.flatMap(decodeRecoveryReceipt),
      Effect.mapError(recoveryError(`could not read ${path}`)),
    );
});

/**
 * Refuses while an earlier copy is unresolved. The installed app may have written to the database
 * since that copy was made, so it cannot stand in for a new one, yet it may be the only copy from
 * before a migration, so it is never replaced either. Only an empty folder of ours is cleared.
 */
const requireNoEarlierRecovery = (recoveryDir: string) =>
  removeOwnedFolder(recoveryDir, []).pipe(
    Effect.mapError(
      recoveryError(
        `${recoveryDir} is left from an earlier update, so this update was not installed and the database was not changed. Move that folder somewhere safe, then install the update again`,
      ),
    ),
  );

/**
 * Copies the database when the built app is proven to migrate it. Call it once the backends have
 * stopped.
 */
const prepareDatabaseRecovery = Effect.fn("desktop.localSourceUpdates.prepareDatabaseRecovery")(
  function* (input: {
    readonly stateDir: string;
    readonly applicationBundlePath: string;
    readonly previous: { readonly version: string; readonly commit: string | null };
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const configuredPath = `${input.stateDir}/statev2.sqlite`;
    if (!(yield* fileSystem.exists(configuredPath))) return "unneeded" as const;
    const databasePath = yield* fileSystem.realPath(configuredPath);
    const built = yield* fileSystem
      .readFileString(`${input.applicationBundlePath}/Contents/Resources/app.asar/package.json`)
      .pipe(
        Effect.flatMap(decodeBuiltApplication),
        Effect.mapError(
          recoveryError("the built app does not say which database migrations it runs"),
        ),
      );
    const db = yield* openReadOnly(databasePath);
    // One read transaction, so the copy holds exactly the history checked here.
    yield* Effect.try({
      try: () => db.exec("BEGIN"),
      catch: recoveryError("could not read the database"),
    });
    const recorded = yield* readLedgerHeads(db);
    const compare = (ledger: "upstream" | "fork") => {
      const manifest = built.t3codeDatabaseMigrations[ledger];
      const head = recorded[ledger];
      if (
        head !== undefined &&
        !manifest.some(([id, name]) => id === head.id && name === head.name)
      ) {
        return failRecovery(
          `the built app does not know this database's latest ${ledger} migration, ${head.id}_${head.name}`,
        );
      }
      return Effect.succeed({
        recorded: head?.id ?? 0,
        target: Math.max(...manifest.map(([id]) => id)),
      });
    };
    const upstream = yield* compare("upstream");
    const fork = yield* compare("fork");
    if (upstream.target <= upstream.recorded && fork.target <= fork.recorded) {
      return "unneeded" as const;
    }

    const recoveryDir = `${input.stateDir}/${RECOVERY_DIR}`;
    yield* requireNoEarlierRecovery(recoveryDir);

    // Only a finished copy gets the final name, so a quit midway leaves just this folder.
    const staging = `${recoveryDir}.staging`;
    const removeStaging = removeOwnedFolder(staging, RECOVERY_STAGING_FILES);
    const sync = (path: string) =>
      Effect.scoped(fileSystem.open(path, { flag: "r" }).pipe(Effect.flatMap((file) => file.sync)));
    yield* removeStaging;
    yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(staging, { mode: 0o700 });
      const copy = `${staging}/${RECOVERY_DATABASE}`;
      // SQLite cannot cancel a backup, and closing the database under one would break it.
      yield* Effect.tryPromise({
        try: () => NodeSqlite.backup(db, copy, { rate: 4096 }),
        catch: recoveryError("could not copy the database"),
      }).pipe(Effect.uninterruptible);
      yield* fileSystem.chmod(copy, 0o600);
      const receipt = `${staging}/${RECOVERY_RECEIPT}`;
      yield* fileSystem.writeFileString(
        receipt,
        yield* encodeRecoveryReceipt({
          databasePath,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          previous: input.previous,
          target: { version: built.version, commit: built.t3codeCommitHash },
          recordedMigrations: { upstream: upstream.recorded, fork: fork.recorded },
          targetMigrations: { upstream: upstream.target, fork: fork.target },
        }),
        { mode: 0o600 },
      );
      yield* sync(copy);
      yield* sync(receipt);
      yield* sync(staging);
      yield* fileSystem.rename(staging, recoveryDir);
      yield* sync(input.stateDir);
    }).pipe(Effect.onError(() => removeStaging.pipe(Effect.ignore)));
    return "created" as const;
  },
  Effect.scoped,
  Effect.mapError((cause) =>
    cause._tag === "DatabaseRecoveryError"
      ? cause
      : recoveryError("could not save the database before the update")(cause),
  ),
);

/**
 * Removes the recovery copy once the update it protects against has migrated the database. Call it
 * only while the local backend is healthy; a version that did not migrate leaves the copy alone.
 */
export const settleDatabaseRecovery = Effect.fn(
  "desktop.localSourceUpdates.settleDatabaseRecovery",
)(function* (stateDir: string) {
  const recoveryDir = `${stateDir}/${RECOVERY_DIR}`;
  if ((yield* lstat(recoveryDir)) === undefined) return "absent" as const;
  const receipt = yield* readRecoveryReceipt(recoveryDir);
  if (receipt === undefined) {
    // A removal cut off before its last step leaves an empty folder; anything else is refused.
    yield* removeOwnedFolder(recoveryDir, []);
    return "removed" as const;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const databasePath = yield* fileSystem
    .realPath(`${stateDir}/statev2.sqlite`)
    .pipe(Effect.mapError(recoveryError("could not resolve the database")));
  if (receipt.databasePath !== databasePath) return "kept" as const;
  const recorded = yield* openReadOnly(databasePath).pipe(Effect.flatMap(readLedgerHeads));
  const migrated = (ledger: keyof MigrationHeads) =>
    (recorded[ledger]?.id ?? 0) >= receipt.targetMigrations[ledger];
  if (!migrated("upstream") || !migrated("fork")) return "kept" as const;
  yield* removeOwnedFolder(recoveryDir, RECOVERY_FILES);
  return "removed" as const;
}, Effect.scoped);

function tailOutput(value: string, limit = COMMAND_OUTPUT_LIMIT): string {
  return value.length <= limit ? value : value.slice(-limit);
}

// Stderr goes last so a build's error survives the tail instead of being pushed
// out by the long asset list on stdout; color codes would only eat the budget.
function trimOutput(result: CommandResult): string {
  return tailOutput(`${result.stdout}\n${result.stderr}`.replace(ANSI_PATTERN, "").trim());
}

interface RepairAgentAttempt {
  readonly label: string;
  readonly env: Readonly<Record<string, string>>;
  readonly unsetEnv: ReadonlyArray<string>;
  /** Asks the agent's own sign-in first; a token run skips it. */
  readonly checkReady: boolean;
  /** A failed token run is reported only if the own-sign-in retry after it fails too. */
  readonly usesToken: boolean;
}

const BILLING_CAP_PATTERN =
  /monthly spending cap|exceeded its monthly spending cap|credit_balance_exhausted|prepayment credits depleted|insufficient_quota|billing hard limit|spending cap/iu;

function repairAgentProviderKey(agent: RepairAgent): string | null {
  if (agent.agent === "claude") return "claude";
  const providerPrefix = agent.model.split("/")[0]?.trim();
  return providerPrefix ? `pi:${providerPrefix}` : null;
}

/**
 * Returns the provider key (`"pi:<providerPrefix>"` or `"claude"`) when an agent's failure output
 * signals a project-level billing or spending-cap exhaustion, so subsequent models on the same
 * provider can be short-circuited immediately.
 */
export function billingCapProviderKey(agent: RepairAgent, output: string): string | null {
  if (!BILLING_CAP_PATTERN.test(output)) return null;
  return repairAgentProviderKey(agent);
}

/** The last line an agent printed, which is where a CLI puts why it stopped. */
function lastOutputLine(result: CommandResult): string {
  const line = trimOutput(result).split("\n").at(-1)?.trim() ?? "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * Why an agent's own readiness check says it cannot run, or null when it can. Output that isn't
 * the expected report (an older CLI without the check) is not a reason to skip the agent.
 */
function repairAgentUnreadyReason(agent: RepairAgent, stdout: string): string | null {
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof report !== "object" || report === null) return null;
  if (agent.agent === "claude") {
    return "loggedIn" in report && report.loggedIn === false
      ? "not signed in; run `claude auth login`"
      : null;
  }
  return "status" in report && (report.status === "not_ready" || report.status === "invalid")
    ? `no ready credentials for ${agent.model}; run \`pi auth login ${agent.model.split("/")[0]}\``
    : null;
}

function parseCountPair(output: string): readonly [number, number] | null {
  const values = output.trim().split(/\s+/u).map(Number);
  if (values.length !== 2 || values.some((value) => !Number.isInteger(value) || value < 0)) {
    return null;
  }
  return [values[0]!, values[1]!];
}

/**
 * Reduces a GitHub remote URL (https, ssh, scp-style, or git protocol) to a
 * lowercase `owner/repo`. Other hosts come back whole, so they never match.
 */
export function normalizeGitHubRemote(value: string): string {
  return value
    .trim()
    .replace(GITHUB_REMOTE_PREFIX, "")
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "")
    .toLowerCase();
}

/**
 * Picks the newest nightly tag from `git tag --list --sort=v:refname` output
 * (ascending, so the newest is last and survives output tail truncation).
 */
export function selectNewestNightlyTag(output: string): string | null {
  const tags = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => NIGHTLY_TAG_PATTERN.test(line));
  return tags.at(-1) ?? null;
}

const nightlyVersionFromTag = (tag: string): string => tag.replace(/^v/u, "");

/**
 * Parses `git grep -c -z` output (`<name>\0<count>` per line). `prefix` strips
 * a tree name such as `HEAD:`.
 */
export function parseMarkerCounts(output: string, prefix = ""): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const line of output.split("\n")) {
    const separator = line.lastIndexOf("\0");
    if (separator < 0) continue;
    const name = line.slice(0, separator);
    const count = Number(line.slice(separator + 1));
    if (!Number.isInteger(count) || count <= 0) continue;
    counts.set(name.startsWith(prefix) ? name.slice(prefix.length) : name, count);
  }
  return counts;
}

export interface MergeChanges {
  /** Old path to new path, for files the merge renamed. */
  readonly renamed: ReadonlyMap<string, string>;
  readonly deleted: ReadonlySet<string>;
}

/** Parses `git diff --name-status -z` output: `<status>\0<path>\0`, with two paths for renames. */
export function parseNameStatus(output: string): MergeChanges {
  const renamed = new Map<string, string>();
  const deleted = new Set<string>();
  const fields = output.split("\0");
  let index = 0;
  while (index < fields.length) {
    const status = fields[index] ?? "";
    if (status.length === 0) {
      index += 1;
      continue;
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = fields[index + 1];
      const to = fields[index + 2];
      if (status.startsWith("R") && from && to) renamed.set(from, to);
      index += 3;
      continue;
    }
    const path = fields[index + 1];
    if (status === "D" && path) deleted.add(path);
    index += 2;
  }
  return { renamed, deleted };
}

export interface LostForkMarkers {
  /** The file's path before the merge. */
  readonly path: string;
  /** Where the file is now, or null when the merge deleted it. */
  readonly currentPath: string | null;
  readonly expected: number;
  readonly found: number;
}

/** Marker deficits requiring explanation, including every marked line in deleted files. */
export function findLostForkMarkers(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
  changes: MergeChanges,
): ReadonlyArray<LostForkMarkers> {
  const lost: Array<LostForkMarkers> = [];
  for (const [path, expected] of before) {
    if (changes.deleted.has(path)) {
      lost.push({ path, currentPath: null, expected, found: 0 });
      continue;
    }
    const currentPath = changes.renamed.get(path) ?? path;
    const found = after.get(currentPath) ?? 0;
    if (found < expected) lost.push({ path, currentPath, expected, found });
  }
  return lost;
}

const ForkMarkerDisposition = Schema.Union([
  Schema.Struct({
    path: Schema.String,
    line: Schema.Number,
    status: Schema.Literal("moved"),
    destination: Schema.String,
    reason: Schema.String,
  }),
  Schema.Struct({
    path: Schema.String,
    line: Schema.Number,
    status: Schema.Literal("obsolete"),
    reason: Schema.String,
  }),
]);
type ForkMarkerDisposition = typeof ForkMarkerDisposition.Type;
const decodeMarkerDispositions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ dispositions: Schema.Array(ForkMarkerDisposition) })),
);

const decodeFixAddOnManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      addons: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          tier: Schema.String,
          title: Schema.String,
          hooks: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
);

export interface FixAddOnOverlap {
  readonly id: string;
  readonly title: string;
  readonly files: ReadonlyArray<string>;
}

interface FixAddOnFileProximity {
  readonly file: string;
  readonly markerLines: ReadonlyArray<number>;
  readonly upstreamHunks: ReadonlyArray<string>;
  readonly minLineDistance: number | null;
  readonly nearHunk: boolean;
}

function parseUnifiedDiffNewHunks(
  diffOutput: string,
): ReadonlyMap<string, ReadonlyArray<readonly [number, number]>> {
  const hunksByFile = new Map<string, Array<readonly [number, number]>>();
  let currentFile: string | null = null;
  for (const line of diffOutput.split("\n")) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice("+++ b/".length);
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = null;
      continue;
    }
    if (currentFile !== null && line.startsWith("@@ ")) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      if (!match?.[1]) continue;
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      const end = count === 0 ? start : start + count - 1;
      const list = hunksByFile.get(currentFile);
      if (list) list.push([start, end]);
      else hunksByFile.set(currentFile, [[start, end]]);
    }
  }
  return hunksByFile;
}

function parseHeadAddOnMarkerLines(
  grepOutput: string,
): ReadonlyMap<
  string,
  ReadonlyArray<{ readonly line: number; readonly ids: ReadonlySet<string> }>
> {
  const markersByFile = new Map<
    string,
    Array<{ readonly line: number; readonly ids: ReadonlySet<string> }>
  >();
  const idPattern = /Fork add-on\(([^)]+)\)/gu;
  for (const raw of grepOutput.split("\n")) {
    if (!raw.startsWith("HEAD:")) continue;
    const rest = raw.slice("HEAD:".length);
    const firstColon = rest.indexOf(":");
    if (firstColon <= 0) continue;
    const file = rest.slice(0, firstColon);
    const afterFile = rest.slice(firstColon + 1);
    const secondColon = afterFile.indexOf(":");
    if (secondColon <= 0) continue;
    const line = Number(afterFile.slice(0, secondColon));
    if (!Number.isSafeInteger(line) || line <= 0) continue;
    const text = afterFile.slice(secondColon + 1);
    const ids = new Set<string>();
    for (const match of text.matchAll(idPattern)) {
      for (const rawId of (match[1] ?? "").split(",")) {
        const id = rawId.trim();
        if (id.length > 0) ids.add(id);
      }
    }
    const list = markersByFile.get(file);
    if (list) list.push({ line, ids });
    else markersByFile.set(file, [{ line, ids }]);
  }
  return markersByFile;
}

function computeMinLineDistance(
  markerLines: ReadonlyArray<number>,
  hunks: ReadonlyArray<readonly [number, number]>,
): number | null {
  if (markerLines.length === 0 || hunks.length === 0) return null;
  let best = Number.POSITIVE_INFINITY;
  for (const marker of markerLines) {
    for (const [start, end] of hunks) {
      const distance =
        marker >= start && marker <= end
          ? 0
          : Math.min(Math.abs(marker - start), Math.abs(marker - end));
      if (distance < best) best = distance;
    }
  }
  return Number.isFinite(best) ? best : null;
}

function isLockfileOrManifestPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return (
    normalized === LOCKFILE_PATH ||
    normalized === "pnpm-workspace.yaml" ||
    normalized === "package.json" ||
    normalized.endsWith("/package.json")
  );
}

/** Fix-tier add-ons in fork/addons.json whose hooked files intersect upstream changes. */
export function findFixAddOnOverlaps(
  manifestJson: string,
  changedFiles: Iterable<string>,
): ReadonlyArray<FixAddOnOverlap> {
  const decoded = decodeFixAddOnManifest(manifestJson);
  if (Option.isNone(decoded)) return [];
  const changed = new Set(changedFiles);
  const overlaps: Array<FixAddOnOverlap> = [];
  for (const addOn of decoded.value.addons) {
    if (addOn.tier !== "fix") continue;
    const files = addOn.hooks.filter((hook) => changed.has(hook));
    if (files.length > 0) overlaps.push({ id: addOn.id, title: addOn.title, files });
  }
  return overlaps;
}

function parseMarkerDispositions(stdout: string): ReadonlyArray<ForkMarkerDisposition> {
  // Do not fall back to an earlier block if the final JSON fence is malformed or truncated.
  const opening = Array.from(stdout.matchAll(/^```json[ \t]*\r?$/gmu)).at(-1);
  if (!opening) return [];
  const body = stdout.slice(opening.index + opening[0].length);
  const closing = /^```[ \t]*\r?$/mu.exec(body);
  if (!closing) return [];
  const decoded = decodeMarkerDispositions(body.slice(0, closing.index).trim());
  return Option.isSome(decoded) ? decoded.value.dispositions : [];
}

// Comments and quoted strings; template literals stay, since `${}` holds code.
const SOURCE_NOISE_PATTERN =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/gu;
const IDENTIFIER_PATTERN = /(?<![\w$])[A-Za-z_$][\w$]{2,}/gu;
const SCANNED_SOURCE_PATHSPECS = [
  "*.ts",
  "*.tsx",
  ":(exclude).repos",
  ":(exclude)*.test.ts",
  ":(exclude)*.test.tsx",
];
const DANGLING_NAME_FILE_LIMIT = 100;
const DANGLING_NAME_GREP_BATCH_SIZE = 40;

const sourceIdentifiers = (source: string): ReadonlySet<string> =>
  new Set(source.replace(SOURCE_NOISE_PATTERN, " ").match(IDENTIFIER_PATTERN));

// Fork add-on: one- and two-letter names only count where a file imports or exports them, so a
// renamed short import (gt-react's `m`, 2026-12-15) is caught without flagging loop variables.
const ANY_IDENTIFIER_PATTERN = /(?<![\w$])[A-Za-z_$][\w$]*/gu;
const SHORT_BINDING_PATTERN =
  /\bimport\s+([^;]*?)\s+from\b|\bexport\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]?)(?![\w$])/gu;
const IMPORT_CLAUSE_KEYWORDS = new Set(["type", "as", "typeof"]);

const allSourceIdentifiers = (source: string): ReadonlySet<string> =>
  new Set(source.replace(SOURCE_NOISE_PATTERN, " ").match(ANY_IDENTIFIER_PATTERN));

const shortBoundNames = (source: string): ReadonlyArray<string> => {
  const names: Array<string> = [];
  for (const [, clause, exported] of source
    .replace(SOURCE_NOISE_PATTERN, " ")
    .matchAll(SHORT_BINDING_PATTERN)) {
    if (exported !== undefined) names.push(exported);
    for (const name of clause?.match(ANY_IDENTIFIER_PATTERN) ?? []) {
      if (name.length <= 2 && !IMPORT_CLAUSE_KEYWORDS.has(name)) names.push(name);
    }
  }
  return names;
};

interface DanglingNames {
  readonly path: string;
  readonly names: ReadonlyArray<string>;
}

export interface ScopedTsgoDiagnostic {
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

export interface ParsedScopedTsgoOutput {
  readonly sawAnyTsDiagnostic: boolean;
  readonly diagnostics: ReadonlyArray<ScopedTsgoDiagnostic>;
}

const TSGO_PAREN_DIAGNOSTIC_PATTERN = /^(.+?)\((\d+),\d+\):\s+error\s+(TS\d+:\s*.+)$/u;
const TSGO_COLON_DIAGNOSTIC_PATTERN = /^(.+?):(\d+):\d+\s*-\s*error\s+(TS\d+:\s*.+)$/u;

function normalizePosixSegments(input: string): string {
  const parts: Array<string> = [];
  for (const segment of input.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
      else parts.push("..");
      continue;
    }
    parts.push(segment);
  }
  return parts.join("/");
}

function resolveDiagnosticPath(
  rawPath: string,
  repo: string,
  tsconfigDir: string,
  allowedFiles: ReadonlySet<string>,
): string | null {
  const cleanedRaw = rawPath.trim().replaceAll("\\", "/");
  const normalizedRepo = repo.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (cleanedRaw.startsWith(`${normalizedRepo}/`)) {
    const relative = normalizePosixSegments(cleanedRaw.slice(normalizedRepo.length + 1));
    if (allowedFiles.has(relative)) return relative;
  }
  const direct = normalizePosixSegments(cleanedRaw);
  if (allowedFiles.has(direct)) return direct;
  if (tsconfigDir.length > 0) {
    const fromProject = normalizePosixSegments(`${tsconfigDir}/${cleanedRaw}`);
    if (allowedFiles.has(fromProject)) return fromProject;
  }
  return null;
}

/**
 * Parses `--pretty false` TypeScript / `@effect/tsgo` error diagnostics and filters them
 * strictly to repo-relative files in `allowedFiles`, ignoring unrelated upstream errors.
 */
export function parseScopedTsgoDiagnostics(
  output: string,
  repo: string,
  tsconfigDir: string,
  allowedFiles: ReadonlySet<string>,
): ParsedScopedTsgoOutput {
  const lines = output.replace(ANSI_PATTERN, "").replace(/\r\n/gu, "\n").split("\n");
  const diagnostics: Array<ScopedTsgoDiagnostic> = [];
  const seen = new Set<string>();
  let sawAnyTsDiagnostic = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const match =
      TSGO_PAREN_DIAGNOSTIC_PATTERN.exec(line) ?? TSGO_COLON_DIAGNOSTIC_PATTERN.exec(line);
    if (!match?.[1] || !match[2] || !match[3]) continue;
    sawAnyTsDiagnostic = true;

    const resolvedPath = resolveDiagnosticPath(match[1], repo, tsconfigDir, allowedFiles);
    if (resolvedPath === null) continue;
    const lineNumber = Number(match[2]);
    if (!Number.isSafeInteger(lineNumber) || lineNumber <= 0) continue;

    let message = match[3].trim();
    for (let extra = 1; extra <= 2 && index + extra < lines.length; extra += 1) {
      const continuation = lines[index + extra]!;
      if (!continuation.startsWith("  ") || continuation.trim().length === 0) break;
      const candidate = `${message} ${continuation.trim()}`;
      if (candidate.length > 320) break;
      message = candidate;
    }

    const key = `${resolvedPath}:${lineNumber}:${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    diagnostics.push({ path: resolvedPath, line: lineNumber, message });
  }

  return { sawAnyTsDiagnostic, diagnostics };
}

/** Names an upstream change (`before` → `after`) deleted from a file. */
const removedNames = (before: string, after: string): ReadonlyArray<string> => {
  const kept = sourceIdentifiers(after);
  const keptAny = allSourceIdentifiers(after); // Fork add-on: short bindings, see shortBoundNames.
  return [
    ...Array.from(sourceIdentifiers(before)).filter((name) => !kept.has(name)),
    ...new Set(shortBoundNames(before).filter((name) => !keptAny.has(name))),
  ];
};

function accountForMarkerLoss(
  dispositions: ReadonlyArray<ForkMarkerDisposition>,
  originals: ReadonlyMap<string, ReadonlySet<number>>,
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
  lost: ReadonlyArray<LostForkMarkers>,
  changes: MergeChanges,
) {
  const headPaths = new Map(Array.from(changes.renamed, ([head, current]) => [current, head]));
  const accepted: Array<ForkMarkerDisposition> = [];
  const credited = new Map<string, number>();
  const spent = new Map<string, number>();
  const occurrences = new Map<string, number>();
  const keyOf = (entry: ForkMarkerDisposition) => JSON.stringify([entry.path, entry.line]);
  for (const entry of dispositions) {
    const key = keyOf(entry);
    occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
  }
  for (const entry of dispositions) {
    const deficit = lost.find((item) => item.path === entry.path);
    const credit = credited.get(entry.path) ?? 0;
    if (
      !deficit ||
      credit >= deficit.expected - deficit.found ||
      !originals.get(entry.path)?.has(entry.line) ||
      occurrences.get(keyOf(entry)) !== 1 ||
      entry.reason.trim().length === 0
    ) {
      continue;
    }
    if (entry.status === "moved") {
      // `after` comes from git grep of current files: a surplus also proves the destination exists.
      const headPath = headPaths.get(entry.destination) ?? entry.destination;
      const surplus = (after.get(entry.destination) ?? 0) - (before.get(headPath) ?? 0);
      const used = spent.get(entry.destination) ?? 0;
      if (entry.destination === deficit.currentPath || surplus <= used) continue;
      spent.set(entry.destination, used + 1);
    }
    credited.set(entry.path, credit + 1);
    accepted.push({ ...entry, reason: entry.reason.trim() });
  }
  return {
    accepted,
    unexplained: lost.filter(
      (entry) => entry.found + (credited.get(entry.path) ?? 0) < entry.expected,
    ),
  };
}

function mergeCommitMessage(message: string, dispositions: ReadonlyArray<ForkMarkerDisposition>) {
  if (dispositions.length === 0) return message;
  const lines = dispositions.map(
    (entry) =>
      `- ${entry.path}:${entry.line} ${entry.status}${entry.status === "moved" ? ` -> ${entry.destination}` : ""}: ${entry.reason}`,
  );
  return `${message}\n\nFork add-on markers accounted for:\n${lines.join("\n")}`;
}

/** The line of `git push` output that says why it failed. */
export function summarizePushFailure(output: string): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("hint:"));
  return (
    lines.find((line) => /^(?:fatal|error|remote):|rejected|denied/iu.test(line)) ??
    lines.at(-1) ??
    "git push failed"
  );
}

function describePaths(paths: ReadonlyArray<string>): string {
  const listed = paths.slice(0, UNRESOLVED_PATH_LIST_LIMIT).join(", ");
  const rest = paths.length - UNRESOLVED_PATH_LIST_LIMIT;
  return rest > 0 ? `${listed}, and ${rest} more` : listed;
}

const describeLostMarkers = (lost: ReadonlyArray<LostForkMarkers>): string =>
  describePaths(lost.map((entry) => entry.currentPath ?? entry.path));

// Reads one value printed by buildEnvironmentCaptureCommand.
const readCapturedEnvironmentValue = (output: string, name: string): string | undefined => {
  const start = `__T3CODE_ENV_${name}_START__`;
  const startIndex = output.indexOf(start);
  if (startIndex === -1) return undefined;
  const endIndex = output.indexOf(`__T3CODE_ENV_${name}_END__`, startIndex + start.length);
  if (endIndex === -1) return undefined;
  const value = output.slice(startIndex + start.length, endIndex).trim();
  return value.length > 0 ? value : undefined;
};

// The app's own environment, which child processes inherit. The provider looks each value up when
// asked, so a read sees what the login shell added; the default provider keeps its first snapshot.
const hostEnvironment: NodeJS.ProcessEnv = process.env;
const hostEnvironmentProvider = ConfigProvider.fromEnvRecord(hostEnvironment);
const readHostEnvironment = (name: string): Effect.Effect<string | undefined> =>
  Config.String(name)
    .pipe(Config.option)
    .parse(hostEnvironmentProvider)
    .pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
const writeHostEnvironment = (name: string, value: string): Effect.Effect<void> =>
  Effect.sync(() => {
    hostEnvironment[name] = value;
  });

export function resolveMacApplicationBundlePath(
  executablePath: string,
  resolvePath: (path: string, ...segments: ReadonlyArray<string>) => string,
  dirname: (path: string) => string,
): string {
  return resolvePath(dirname(executablePath), "..", "..");
}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const builtUpdateRef = yield* Ref.make<LocalSourceUpdateBuild | null>(null);
  // Per run: files that appeared while a repair agent ran, agents skipped, and readiness cache.
  const agentCreatedRef = yield* Ref.make<ReadonlySet<string>>(new Set());
  const skippedAgentsRef = yield* Ref.make<ReadonlyArray<string>>([]);
  const rejectedTokensRef = yield* Ref.make<ReadonlyArray<string>>([]);
  const agentUnreadyCacheRef = yield* Ref.make<ReadonlyMap<string, string | null>>(new Map());
  const startRun = Ref.set(agentCreatedRef, new Set()).pipe(
    Effect.andThen(Ref.set(skippedAgentsRef, [])),
    Effect.andThen(Ref.set(rejectedTokensRef, [])),
    Effect.andThen(Ref.set(agentUnreadyCacheRef, new Map())),
  );
  const buildCommits = yield* PubSub.unbounded<string>();

  // The environment variable wins; otherwise the path the build recorded.
  const resolveRepositoryPath = Effect.gen(function* () {
    const override = yield* Config.String(SOURCE_REPOSITORY_PATH_ENV).pipe(
      Config.option,
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const overridePath = Option.getOrUndefined(override)?.trim();
    const packageJsonPath = environment.path.join(environment.appPath, "package.json");
    const recordedPath = overridePath
      ? overridePath
      : yield* fileSystem.readFileString(packageJsonPath).pipe(
          Effect.flatMap(decodeRecordedSourceRepository),
          Effect.map((packageJson) => packageJson.t3codeSourceRepositoryPath?.trim()),
          Effect.orElseSucceed(() => undefined),
        );
    if (!recordedPath) return undefined;
    const resolved = environment.path.resolve(recordedPath);
    // git reports the resolved checkout root, so compare against the real path.
    return yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  });

  const isGitWorkTree = (path: string) =>
    Effect.all([
      fileSystem.stat(path),
      fileSystem.exists(environment.path.join(path, ".git")),
    ]).pipe(
      Effect.map(([stat, hasGit]) => stat.type === "Directory" && hasGit),
      Effect.orElseSucceed(() => false),
    );

  const supported = environment.platform === "darwin" && environment.isPackaged;
  const repositoryPath = supported ? yield* resolveRepositoryPath : undefined;
  const enabled = repositoryPath !== undefined && (yield* isGitWorkTree(repositoryPath));
  const installedCommit = yield* fileSystem
    .readFileString(environment.path.join(environment.appPath, "package.json"))
    .pipe(
      Effect.flatMap(decodeRecordedSourceRepository),
      Effect.map((value) => value.t3codeCommitHash?.trim().toLowerCase()),
      Effect.orElseSucceed(() => undefined),
    );

  const makeError = (
    operation: LocalSourceUpdateOperation,
    detail: string,
    cause: unknown = new Error(detail),
    path = repositoryPath ?? "(not configured)",
  ) => new LocalSourceUpdateError({ operation, repositoryPath: path, detail, cause });

  const requireRepositoryPath = Effect.gen(function* () {
    if (!supported) {
      return yield* makeError(
        "configuration",
        "local source updates are only supported by packaged macOS builds",
      );
    }
    if (!repositoryPath) {
      return yield* makeError("configuration", "no source repository is configured");
    }
    if (!(yield* isGitWorkTree(repositoryPath))) {
      return yield* makeError("configuration", "the source repository is not a git work tree");
    }
    return repositoryPath;
  });

  // The in-process lock does not see a build started from a terminal or by
  // other tooling; merging, installing or building under one breaks both.
  const requireIdleCheckout = Effect.fn("desktop.localSourceUpdates.requireIdleCheckout")(
    function* (operation: LocalSourceUpdateOperation) {
      const repo = yield* requireRepositoryPath;
      const holder = yield* Effect.sync(() => findCheckoutBuild(repo));
      if (holder !== undefined) {
        return yield* makeError(
          operation,
          `another desktop build (process ${holder}) is running in this checkout; try again once it finishes`,
          new Error("build in progress"),
          repo,
        );
      }
    },
  );

  const runCommand = Effect.fn("desktop.localSourceUpdates.runCommand")(function* (input: {
    readonly operation: LocalSourceUpdateOperation;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    /** Characters of stdout kept (from the end). File reads pass Infinity. */
    readonly outputLimit?: number;
    readonly env?: Readonly<Record<string, string>>;
    /** Inherited variables the child must not see. */
    readonly unsetEnv?: ReadonlyArray<string>;
  }): Effect.fn.Return<CommandResult, LocalSourceUpdateError> {
    const outputLimit = input.outputLimit ?? COMMAND_OUTPUT_LIMIT;
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...input.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "Never",
    };
    for (const name of input.unsetEnv ?? []) delete env[name];
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(input.command, input.args, {
            cwd: input.cwd,
            env,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            killSignal: "SIGTERM",
            forceKillAfter: "2 seconds",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(
              Stream.decodeText(),
              Stream.runFold(
                () => ({ text: "", truncated: false }),
                (all, chunk) => ({
                  text: tailOutput(all.text + chunk, outputLimit),
                  truncated: all.truncated || all.text.length + chunk.length > outputLimit,
                }),
              ),
            ),
            handle.stderr.pipe(
              Stream.decodeText(),
              Stream.runFold(
                () => "",
                (all, chunk) => tailOutput(all + chunk),
              ),
            ),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return {
          stdout: stdout.text,
          stdoutTruncated: stdout.truncated,
          stderr,
          exitCode: Number(exitCode),
        } satisfies CommandResult;
      }),
    ).pipe(
      Effect.mapError((cause) =>
        makeError(input.operation, "could not start or read the command", cause, input.cwd),
      ),
    );
  });

  const runChecked = Effect.fn("desktop.localSourceUpdates.runChecked")(function* (input: {
    readonly operation: LocalSourceUpdateOperation;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly outputLimit?: number;
    readonly env?: Readonly<Record<string, string>>;
  }) {
    const result = yield* runCommand(input);
    if (result.exitCode !== 0) {
      const output = trimOutput(result);
      return yield* makeError(
        input.operation,
        `command exited with code ${result.exitCode}${output ? `: ${output}` : ""}`,
        new Error(output),
        input.cwd,
      );
    }
    return result;
  });

  // The startup shell probe gives up after 5 seconds and is cached, so one slow
  // launch leaves the app on launchd's PATH, where claude and vp are missing.
  // Sync and update re-read the login shell until one read succeeds.
  const loginShellLoadedRef = yield* Ref.make(false);
  const loadLoginShellEnvironment = Effect.fn("desktop.localSourceUpdates.loadLoginShell")(
    function* () {
      if (yield* Ref.get(loginShellLoadedRef)) return;
      const userShell = yield* readHostEnvironment("SHELL");
      for (const shell of listLoginShellCandidates(environment.platform, userShell)) {
        const result = yield* runCommand({
          operation: "configuration",
          command: shell,
          args: ["-ilc", buildEnvironmentCaptureCommand(shell, LOGIN_SHELL_ENV_NAMES)],
          cwd: environment.homeDirectory,
        }).pipe(
          Effect.timeoutOption(LOGIN_SHELL_TIMEOUT),
          Effect.orElseSucceed(() => Option.none<CommandResult>()),
        );
        const output = Option.getOrUndefined(result)?.stdout ?? "";
        const shellPath = readCapturedEnvironmentValue(output, "PATH");
        if (!shellPath) continue;
        const inheritedPath = yield* readHostEnvironment("PATH");
        const merged = mergePathEntries(shellPath, inheritedPath, environment.platform);
        if (merged) yield* writeHostEnvironment("PATH", merged);
        const runner = readCapturedEnvironmentValue(output, SYNC_RUNNER_ENV);
        if (runner && !(yield* readHostEnvironment(SYNC_RUNNER_ENV))?.trim()) {
          yield* writeHostEnvironment(SYNC_RUNNER_ENV, runner);
        }
        yield* Ref.set(loginShellLoadedRef, true);
        return;
      }
      yield* Effect.logWarning("local source updates could not read the login shell PATH");
    },
  );

  const inspect = Effect.gen(function* () {
    const repo = yield* requireRepositoryPath;
    const git = (operation: LocalSourceUpdateOperation, args: ReadonlyArray<string>) =>
      runCommand({ operation, command: "git", args, cwd: repo });
    const gitChecked = (operation: LocalSourceUpdateOperation, args: ReadonlyArray<string>) =>
      runChecked({ operation, command: "git", args, cwd: repo });

    const root = yield* gitChecked("inspect", ["rev-parse", "--show-toplevel"]);
    if (root.stdout.trim() !== repo) {
      return yield* makeError(
        "inspect",
        `git resolved a different checkout at ${root.stdout.trim()}`,
        new Error("checkout root mismatch"),
        repo,
      );
    }
    const branch = yield* gitChecked("inspect", ["branch", "--show-current"]);
    if (branch.stdout.trim() !== "main") {
      return yield* makeError(
        "inspect",
        `checkout is on ${branch.stdout.trim() || "detached HEAD"}; expected main`,
        new Error("branch mismatch"),
        repo,
      );
    }
    const mergeHead = yield* git("inspect", ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    if (mergeHead.exitCode === 0) {
      return yield* makeError(
        "inspect",
        "a merge is already in progress",
        new Error("merge in progress"),
        repo,
      );
    }
    const readStatus = gitChecked("inspect", ["status", "--porcelain=v1", "--untracked-files=all"]);
    let status = yield* readStatus;
    // Quitting mid-build skips the build's own restore and leaves the version
    // stamp behind; that alone must not block the next update. A build that is
    // still running owns its stamp.
    if (status.stdout.trim().length > 0) {
      const dirtyPaths = status.stdout
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => line.slice(3));
      if (
        dirtyPaths.length > 0 &&
        findCheckoutBuild(repo) === undefined &&
        dirtyPaths.every((path) => (RELEASE_PACKAGE_FILES as ReadonlyArray<string>).includes(path))
      ) {
        const stampedOnly = yield* git("inspect", [
          "diff",
          "--numstat",
          "--",
          ...RELEASE_PACKAGE_FILES,
        ]);
        if (
          stampedOnly.stdout
            .trim()
            .split("\n")
            .every((line) => line.startsWith("1\t1\t"))
        ) {
          yield* restoreReleaseVersion(repo);
          status = yield* readStatus;
        }
      }
    }
    if (status.stdout.trim().length > 0) {
      return yield* makeError(
        "inspect",
        `checkout has local changes:\n${tailOutput(status.stdout.trim())}`,
        new Error("dirty checkout"),
        repo,
      );
    }
    // Nothing names a particular fork: origin is wherever the fork is pushed,
    // as long as it is not upstream itself.
    const origin = yield* git("inspect", ["config", "--get", "remote.origin.url"]);
    const originUrl = origin.exitCode === 0 ? origin.stdout.trim() : "";
    if (!originUrl) {
      return yield* makeError(
        "inspect",
        "the checkout has no origin remote; add the fork you push to as origin",
        new Error("origin missing"),
        repo,
      );
    }
    if (normalizeGitHubRemote(originUrl) === UPSTREAM_REPOSITORY) {
      return yield* makeError(
        "inspect",
        `origin is the official repository (${originUrl}); point origin at your fork`,
        new Error("origin is upstream"),
        repo,
      );
    }
    const upstream = yield* git("inspect", ["config", "--get", "remote.upstream.url"]);
    const upstreamUrl = upstream.exitCode === 0 ? upstream.stdout.trim() : "";
    if (normalizeGitHubRemote(upstreamUrl) !== UPSTREAM_REPOSITORY) {
      return yield* makeError(
        "inspect",
        upstreamUrl
          ? `upstream is ${upstreamUrl}; expected ${UPSTREAM_REPOSITORY}. Run: git remote set-url upstream ${UPSTREAM_REMOTE_URL}`
          : `the checkout has no upstream remote. Run: git remote add upstream ${UPSTREAM_REMOTE_URL}`,
        new Error("upstream mismatch"),
        repo,
      );
    }
    // Fetch main and version tags only; upstream force-moves rolling tags.
    // Refuse moved version tags instead of clobbering them. Omit --prune:
    // with a tag refspec it would delete fork-local v* tags.
    yield* reportProgress({ phase: "fetching" });
    yield* gitChecked("fetch", [
      "fetch",
      "--no-tags",
      "upstream",
      "+refs/heads/main:refs/remotes/upstream/main",
      "refs/tags/v*:refs/tags/v*",
    ]);
    // Nightly tags encode version, date, and run number, so version order is
    // release order. Creator date is not: lightweight tags report the commit
    // date, and a re-tagged run can sort out of order. --merged keeps tags
    // that upstream/main actually contains.
    const tagList = yield* gitChecked("inspect", [
      "tag",
      "--list",
      NIGHTLY_TAG_GLOB,
      "--merged",
      "upstream/main",
      "--sort=v:refname",
    ]);
    const upstreamTag = selectNewestNightlyTag(tagList.stdout);
    if (!upstreamTag) {
      return yield* makeError(
        "inspect",
        "no upstream nightly tag is reachable from upstream/main",
        new Error("no nightly tag"),
        repo,
      );
    }
    const upstreamCommit = yield* gitChecked("inspect", [
      "rev-parse",
      "--verify",
      `refs/tags/${upstreamTag}^{commit}`,
    ]);
    const counts = yield* gitChecked("inspect", [
      "rev-list",
      "--left-right",
      "--count",
      `HEAD...${upstreamCommit.stdout.trim()}`,
    ]);
    const countPair = parseCountPair(counts.stdout);
    if (!countPair) {
      return yield* makeError(
        "inspect",
        `could not parse upstream divergence: ${counts.stdout.trim()}`,
        new Error("invalid rev-list output"),
        repo,
      );
    }
    const currentCommit = (yield* gitChecked("inspect", ["rev-parse", "HEAD"])).stdout.trim();
    // The app built by an Update that then committed a build fix carries the fix's parent
    // as its stamp, but its bundle already contains the fix.
    const [headParents = "", headSubject = ""] = (yield* gitChecked("inspect", [
      "log",
      "-1",
      "--format=%P%n%s",
      "HEAD",
    ])).stdout.split("\n");
    const builtCommit =
      installedCommit &&
      installedCommit.length >= 7 &&
      headSubject.startsWith(BUILD_FIX_SUBJECT) &&
      !headParents.includes(" ") &&
      headParents.startsWith(installedCommit)
        ? currentCommit.slice(0, installedCommit.length)
        : installedCommit;
    const pendingBuild = yield* Ref.get(builtUpdateRef);
    return {
      repositoryPath: repo,
      currentCommit,
      ...(builtCommit ? { installedCommit: builtCommit } : {}), // Fork add-on: offer locally changed source too.
      ...(pendingBuild ? { pendingBuildCommit: pendingBuild.commit } : {}),
      upstreamTag,
      upstreamVersion: nightlyVersionFromTag(upstreamTag),
      upstreamCommit: upstreamCommit.stdout.trim(),
      ahead: countPair[0],
      behind: countPair[1],
    } satisfies LocalSourceUpdateInspection;
  }).pipe(Effect.withSpan("desktop.localSourceUpdates.inspect"));

  const findAppBundle = Effect.fn("desktop.localSourceUpdates.findAppBundle")(function* (
    root: string,
  ): Effect.fn.Return<string, LocalSourceUpdateError> {
    const entries = yield* fileSystem
      .readDirectory(root)
      .pipe(
        Effect.mapError((cause) =>
          makeError("build", `could not read build output ${root}`, cause),
        ),
      );
    for (const entry of entries) {
      const entryPath = environment.path.join(root, entry);
      const stat = yield* fileSystem.stat(entryPath).pipe(Effect.option);
      if (stat._tag === "Some" && stat.value.type === "Directory" && entry.endsWith(".app")) {
        return entryPath;
      }
      if (stat._tag === "Some" && stat.value.type === "Directory") {
        const nested = yield* findAppBundle(entryPath).pipe(Effect.option);
        if (nested._tag === "Some") return nested.value;
      }
    }
    return yield* makeError("build", `no macOS application bundle was produced under ${root}`);
  });

  const gitMerge = (repo: string, args: ReadonlyArray<string>) =>
    runChecked({
      operation: "merge",
      command: "git",
      args,
      cwd: repo,
      outputLimit: Number.POSITIVE_INFINITY,
    });

  const listUntrackedPaths = (repo: string) =>
    gitMerge(repo, ["ls-files", "--others", "--exclude-standard", "-z"]).pipe(
      Effect.map((result) => result.stdout.split("\0").filter((path) => path.length > 0)),
    );

  const listConflictedPaths = (repo: string) =>
    gitMerge(repo, ["diff", "--name-only", "--diff-filter=U", "-z"]).pipe(
      Effect.map((result) => result.stdout.split("\0").filter((path) => path.length > 0)),
    );

  // The order to try agents in, from the Repair agents setting; read at each repair so a change
  // applies to the next one. This app's own environment keeps its settings in the state dir.
  const repairAgents = fileSystem
    .readFileString(environment.path.join(environment.stateDir, "settings.json"))
    .pipe(
      Effect.map(repairAgentsFromSettings),
      Effect.orElseSucceed(() => repairAgentsFromSettings("")),
    );

  // A lapsed sign-in makes an agent exit at once; asking first names the reason it was skipped.
  // Claude Code is asked about its own sign-in, so a token in the app's environment is hidden.
  // Cached per sync run (reset in startRun) to avoid repeated CLI auth probes across passes.
  const repairAgentUnready = Effect.fn("LocalSourceUpdates.repairAgentUnready")(function* (
    agent: RepairAgent,
    repo: string,
  ) {
    const cacheKey = `${repo}:${agent.agent === "claude" ? "claude" : `pi:${agent.model}`}`;
    const cached = yield* Ref.get(agentUnreadyCacheRef);
    if (cached.has(cacheKey)) return cached.get(cacheKey) ?? null;
    const reason = yield* runCommand({
      operation: "merge",
      ...(agent.agent === "pi"
        ? { command: "pi", args: ["auth", "check", "--model", agent.model, "--json"] }
        : {
            command: "claude",
            args: ["auth", "status", "--json"],
            unsetEnv: [CLAUDE_TOKEN_ENV],
          }),
      cwd: repo,
    }).pipe(
      Effect.map((result) => repairAgentUnreadyReason(agent, result.stdout)),
      Effect.timeoutOrElse({
        duration: AGENT_READINESS_TIMEOUT,
        orElse: () => Effect.succeed(null),
      }),
      Effect.orElseSucceed(() => null),
    );
    yield* Ref.update(agentUnreadyCacheRef, (current) => {
      const next = new Map(current);
      next.set(cacheKey, reason);
      return next;
    });
    return reason;
  });

  // Read at each run so a saved or replaced token is used at once. It goes only to the agent's
  // environment, never to logs, spans or results.
  const claudeTokenEnv = Effect.gen(function* () {
    const inherited = (yield* readHostEnvironment(CLAUDE_TOKEN_ENV))?.trim();
    if (inherited) return { [CLAUDE_TOKEN_ENV]: inherited };
    if (environment.platform !== "darwin") return {};
    const result = yield* runCommand({
      operation: "merge",
      command: "security",
      args: ["find-generic-password", "-s", CLAUDE_TOKEN_KEYCHAIN_SERVICE, "-w"],
      cwd: environment.homeDirectory,
    }).pipe(
      Effect.timeoutOrElse({
        duration: AGENT_READINESS_TIMEOUT,
        orElse: () => Effect.succeed(null),
      }),
      Effect.orElseSucceed(() => null),
    );
    const token = result?.exitCode === 0 ? result.stdout.trim() : "";
    return token ? { [CLAUDE_TOKEN_ENV]: token } : {};
  });

  // A token run that fails (revoked, expired) retries Claude Code on its own sign-in before the
  // next agent, with the token hidden so the CLI cannot pick it up from the app's environment.
  const repairAgentAttempts = (
    agent: RepairAgent,
  ): Effect.Effect<ReadonlyArray<RepairAgentAttempt>> => {
    const label = repairAgentLabel(agent);
    if (agent.agent !== "claude") {
      return Effect.succeed([{ label, env: {}, unsetEnv: [], checkReady: true, usesToken: false }]);
    }
    const ownSignIn: RepairAgentAttempt = {
      label,
      env: {},
      unsetEnv: [CLAUDE_TOKEN_ENV],
      checkReady: true,
      usesToken: false,
    };
    return claudeTokenEnv.pipe(
      Effect.map((env) =>
        Object.keys(env).length > 0
          ? [
              {
                label: `${label} with ${CLAUDE_TOKEN_ENV}`,
                env,
                unsetEnv: [],
                checkReady: false,
                usesToken: true,
              },
              ownSignIn,
            ]
          : [ownSignIn],
      ),
    );
  };

  const recordSkippedAgent = (label: string, reason: string) =>
    logSourceWarning("repair agent skipped", { agent: label, reason }).pipe(
      Effect.andThen(
        Ref.update(skippedAgentsRef, (skipped) => {
          const entry = `${label}: ${reason}`;
          return skipped.includes(entry) ? skipped : [...skipped, entry];
        }),
      ),
    );

  const recordRejectedToken = (label: string, reason: string) =>
    Ref.update(rejectedTokensRef, (rejected) => {
      const why = reason.replace(/\.$/, "");
      const entry = `${label} ran on its own sign-in because the repair token was rejected (${why})`;
      return rejected.includes(entry) ? rejected : [...rejected, entry];
    });

  // Conflict/build repair uses file tools only: no git, shell, or network.
  // Load repo settings only; user hooks could commit repairs and the version
  // stamp before the build passes. A successful build gates those commits.
  const mergeAgentCommand = (
    agent: RepairAgent,
    prompt: string,
    startedAt: DateTime.Utc,
    phase: MergeAgentPhase,
    effortOptions?: {
      readonly conflictCount?: number;
      readonly failureLength?: number;
    },
  ) => {
    if (agent.agent === "pi") {
      const effort = effectiveMergeAgentEffort(agent.effort, phase, effortOptions);
      return {
        command: "pi",
        args: [
          "-p",
          prompt,
          "--model",
          agent.model,
          "--thinking",
          effort,
          "--tools",
          "read,edit,write,grep,find,ls",
          "--no-mcp",
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-context-files",
          "--no-approve",
          "--name",
          repairSessionTitle(DateTime.toDateUtc(startedAt)),
        ],
      };
    }
    // The environment overrides predate the setting and still win for Claude Code.
    const model = process.env.T3CODE_MERGE_AGENT_MODEL?.trim() || agent.model;
    const baseEffort = process.env.T3CODE_MERGE_AGENT_EFFORT?.trim() || agent.effort;
    const effort = effectiveMergeAgentEffort(baseEffort, phase, effortOptions);
    return {
      command: "claude",
      args: [
        "-p",
        prompt,
        "--model",
        model,
        "--effort",
        effort,
        "--setting-sources",
        "project,local",
        "--permission-mode",
        "acceptEdits",
        "--disallowedTools",
        "Bash",
        "WebFetch",
        "WebSearch",
        "--allowedTools",
        "Read",
        "Edit",
        "Write",
        "Grep",
        "Glob",
      ],
    };
  };

  // An agent that is not signed in, cannot start or exits non-zero (no credits, not installed)
  // hands over to the next one, and the run's result names it. A timeout stops the repair: that
  // agent was working. Files that appear while an agent runs are the run's own (see
  // attributableUntrackedPaths); avoid other writers in the checkout during a run.
  const runMergeAgent = Effect.fn("desktop.localSourceUpdates.runMergeAgent")(function* (
    repo: string,
    phase: MergeAgentPhase,
    task: string,
    progress?: DesktopSourceSyncProgress,
    failureLength?: number,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    yield* Effect.annotateCurrentSpan({ phase, exitCode: null });
    const agents = yield* repairAgents;
    const prompt = `${MERGE_AGENT_RULES}\n\n${task}`;
    const untrackedBefore = new Set(yield* listUntrackedPaths(repo));
    const recordCreated = listUntrackedPaths(repo).pipe(
      Effect.flatMap((after) =>
        Ref.update(
          agentCreatedRef,
          (created) => new Set([...created, ...after.filter((path) => !untrackedBefore.has(path))]),
        ),
      ),
      Effect.ignore,
    );
    return yield* Effect.gen(function* () {
      const failures: Array<string> = [];
      const blockedBillingProviders = new Set<string>();
      for (const agent of agents) {
        const providerKey = repairAgentProviderKey(agent);
        if (providerKey !== null && blockedBillingProviders.has(providerKey)) {
          const label = repairAgentLabel(agent);
          const reason = "skipped (same provider hit spending cap)";
          failures.push(`${label}: ${reason}`);
          yield* recordSkippedAgent(label, reason);
          continue;
        }
        const pending: { token: { readonly label: string; readonly reason: string } | null } = {
          token: null,
        };
        const passOver = (label: string, reason: string, usesToken: boolean) => {
          if (usesToken) {
            pending.token = { label, reason };
            return logSourceWarning("repair token rejected", { agent: label, reason });
          }
          const token = pending.token;
          pending.token = null;
          return (token ? recordSkippedAgent(token.label, token.reason) : Effect.void).pipe(
            Effect.andThen(recordSkippedAgent(label, reason)),
          );
        };
        for (const { label, env, unsetEnv, checkReady, usesToken } of yield* repairAgentAttempts(
          agent,
        )) {
          // `auth status` reports the CLI's own sign-in; a bad token fails its run with a reason.
          const unready = checkReady ? yield* repairAgentUnready(agent, repo) : null;
          if (unready !== null) {
            failures.push(`${label} skipped: ${unready}`);
            yield* passOver(label, unready, usesToken);
            continue;
          }
          if (progress) yield* reportProgress({ ...progress, agent: label });
          const result = yield* runCommand({
            operation: "merge",
            ...mergeAgentCommand(agent, prompt, yield* DateTime.now, phase, {
              ...(progress?.conflictCount !== undefined
                ? { conflictCount: progress.conflictCount }
                : {}),
              ...(failureLength !== undefined ? { failureLength } : {}),
            }),
            cwd: repo,
            env,
            unsetEnv,
            outputLimit: MARKER_REPORT_OUTPUT_LIMIT,
          }).pipe(
            Effect.option,
            Effect.timeoutOrElse({
              duration: MERGE_AGENT_TIMEOUT,
              orElse: () =>
                Effect.annotateCurrentSpan({ timedOut: true, agent: label }).pipe(
                  Effect.andThen(
                    makeError(
                      "merge",
                      `the merge agent (${label}) timed out after ${MERGE_AGENT_TIMEOUT} during ${phase}; no further agent pass will run`,
                    ),
                  ),
                ),
            }),
          );
          if (result._tag === "None") {
            failures.push(`${label} could not be started`);
            yield* passOver(label, "could not be started", usesToken);
            continue;
          }
          yield* Effect.annotateCurrentSpan({ exitCode: result.value.exitCode, agent: label });
          if (result.value.exitCode !== 0) {
            const capProvider = billingCapProviderKey(agent, trimOutput(result.value));
            if (capProvider !== null) blockedBillingProviders.add(capProvider);
            const output = lastOutputLine(result.value);
            const reason = `exited with code ${result.value.exitCode}${output ? `: ${output}` : ""}`;
            failures.push(`${label} ${reason}`);
            yield* passOver(label, reason, usesToken);
            continue;
          }
          if (phase !== "resolving" && result.value.stdoutTruncated) {
            return yield* makeError(
              "merge",
              "the merge agent's disposition report was too large to read",
            );
          }
          if (pending.token) yield* recordRejectedToken(label, pending.token.reason);
          return result.value.stdout;
        }
      }
      return yield* makeError(
        "merge",
        `no merge agent finished during ${phase} (${failures.join("; ")}); no further agent pass will run`,
      );
    }).pipe(
      Effect.ensuring(recordCreated),
      Effect.ensuring(
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((finishedAt) =>
            Effect.annotateCurrentSpan({ durationMs: finishedAt - startedAt }),
          ),
        ),
      ),
    );
  });

  /** Stages the new files repair agents created; other new files may belong to another writer. */
  const stageAgentCreated = Effect.fn("desktop.localSourceUpdates.stageAgentCreated")(function* (
    repo: string,
  ) {
    const created = yield* Ref.get(agentCreatedRef);
    for (const path of yield* listUntrackedPaths(repo)) {
      if (created.has(path)) yield* gitMerge(repo, ["--literal-pathspecs", "add", "--", path]);
    }
  });

  interface ConflictResolutionResult {
    readonly unresolved: ReadonlyArray<string>;
    readonly dispositions: ReadonlyArray<ForkMarkerDisposition>;
  }

  /**
   * Attempts a fast single-turn zero-tool structured JSON patch via Pi when unresolved
   * conflicts are small (≤ 3 files, ≤ 6 hunks) and the leading repair agent is Pi.
   * Returns null to seamlessly fall back to the full interactive tool loop on any miss.
   */
  const trySingleTurnPiPatch = Effect.fn("desktop.localSourceUpdates.trySingleTurnPiPatch")(
    function* (
      repo: string,
      paths: ReadonlyArray<string>,
      contextPack: string,
      progress: DesktopSourceSyncProgress,
    ): Effect.fn.Return<ConflictResolutionResult | null, LocalSourceUpdateError> {
      if (
        paths.length === 0 ||
        paths.length > SINGLE_TURN_MAX_FILES ||
        contextPack.length === 0 ||
        contextPack.includes("more conflict hunk") ||
        contextPack.includes("context pack truncated")
      ) {
        return null;
      }

      const agents = yield* repairAgents;
      if (agents[0]?.agent !== "pi") return null;

      let chosenAgent: RepairAgent | null = null;
      for (const candidate of agents) {
        if (candidate.agent !== "pi") break;
        const unready = yield* repairAgentUnready(candidate, repo);
        if (unready === null) {
          chosenAgent = candidate;
          break;
        }
      }
      if (chosenAgent === null) return null;

      const expectedHunks: Array<IndexedConflictHunk> = [];
      for (const path of paths) {
        const text = yield* fileSystem
          .readFileString(environment.path.join(repo, path))
          .pipe(Effect.option);
        if (text._tag === "None") return null;
        const fileHunks = extractIndexedConflictHunks(text.value, path);
        if (fileHunks.length === 0) return null;
        expectedHunks.push(...fileHunks);
      }
      if (expectedHunks.length === 0 || expectedHunks.length > SINGLE_TURN_MAX_HUNKS) {
        return null;
      }

      const label = repairAgentLabel(chosenAgent);
      const effort = effectiveMergeAgentEffort(chosenAgent.effort, "resolving", {
        conflictCount: paths.length,
      });
      const patchPrompt = buildSingleTurnPatchPrompt(repo, paths, contextPack);
      yield* reportProgress({ ...progress, agent: label });

      const result = yield* runCommand({
        operation: "merge",
        command: "pi",
        args: [
          "-p",
          patchPrompt,
          "--tools",
          "",
          "--no-mcp",
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-context-files",
          "--no-approve",
          "--model",
          chosenAgent.model,
          "--thinking",
          effort,
          "--name",
          repairSessionTitle(DateTime.toDateUtc(yield* DateTime.now)),
        ],
        cwd: repo,
        outputLimit: MARKER_REPORT_OUTPUT_LIMIT,
      }).pipe(Effect.option, Effect.timeoutOption(SINGLE_TURN_TIMEOUT));
      if (result._tag === "None" || result.value._tag === "None") {
        yield* logSourceWarning(
          "single-turn zero-tool patch timed out or failed to start; falling back",
          {
            agent: label,
          },
        );
        return null;
      }
      const commandResult = result.value.value;
      if (commandResult.exitCode !== 0 || commandResult.stdoutTruncated) {
        yield* logSourceWarning("single-turn zero-tool patch exited non-zero; falling back", {
          agent: label,
          exitCode: commandResult.exitCode,
          output: lastOutputLine(commandResult),
        });
        return null;
      }

      const applied = yield* Effect.tryPromise({
        try: () => applySingleTurnPatchResponse(repo, commandResult.stdout, expectedHunks),
        catch: (cause) => makeError("merge", "single-turn patch apply threw", cause, repo),
      }).pipe(
        Effect.orElseSucceed(
          () => ({ ok: false, reason: "unexpected error applying single-turn patch" }) as const,
        ),
      );
      if (!applied.ok) {
        yield* logSourceWarning("single-turn zero-tool patch rejected; falling back to tool loop", {
          agent: label,
          reason: applied.reason,
        });
        return null;
      }

      for (const path of paths) {
        const text = yield* fileSystem
          .readFileString(environment.path.join(repo, path))
          .pipe(Effect.option);
        if (text._tag === "None" || CONFLICT_MARKER_PATTERN.test(text.value)) {
          yield* logSourceWarning(
            "single-turn zero-tool patch left unresolved conflict markers; falling back",
            { agent: label, path },
          );
          return null;
        }
      }

      for (const path of paths) {
        yield* gitMerge(repo, ["add", "--", path]);
      }
      yield* gitMerge(repo, ["add", "-u"]);
      yield* logSourceInfo("resolved merge conflicts via single-turn zero-tool patch", {
        agent: label,
        files: paths.length,
        hunks: expectedHunks.length,
      });
      return {
        unresolved: [],
        dispositions: applied.dispositions,
      };
    },
  );

  /** Hands conflicts to the agent and returns unresolved paths plus any pass-1 dispositions. */
  const resolveWithAgent = Effect.fn("desktop.localSourceUpdates.resolveWithAgent")(function* (
    repo: string,
    paths: ReadonlyArray<string>,
  ): Effect.fn.Return<ConflictResolutionResult, LocalSourceUpdateError> {
    const progress = { phase: "resolving", conflictCount: paths.length } as const;
    yield* reportProgress(progress);
    const contextPack = yield* Effect.tryPromise({
      try: () => buildConflictContextPack(repo, paths),
      catch: (cause) => makeError("merge", "could not build conflict context pack", cause, repo),
    }).pipe(Effect.orElseSucceed(() => ""));
    const singleTurnResult = yield* trySingleTurnPiPatch(repo, paths, contextPack, progress);
    if (singleTurnResult !== null) {
      return singleTurnResult;
    }
    const dispositionFormat = `If resolving these conflicts moves or makes obsolete any line marked ${FORK_MARKER}, end your final response with one fenced json block: {"dispositions":[{"path":"<HEAD path>","line":<HEAD line number>,"status":"moved"|"obsolete","destination":"<current path, moved only>","reason":"<one sentence>"}]}. Include only lines not restored in place. A moved line needs a real destination with a new marker; obsolete lines need a reason. If all ${FORK_MARKER} lines stay in place, omit the json block.`;
    const task = [
      `These files still have merge conflicts: ${paths.join(", ")}. Resolve every conflict so no file contains conflict markers.`,
      dispositionFormat,
      ...(contextPack ? [contextPack] : []),
    ].join("\n\n");
    const stdout = yield* runMergeAgent(repo, "resolving", task, progress);
    const left: Array<string> = [];
    for (const path of paths) {
      const text = yield* fileSystem
        .readFileString(environment.path.join(repo, path))
        .pipe(Effect.option);
      if (text._tag === "Some" && CONFLICT_MARKER_PATTERN.test(text.value)) {
        left.push(path);
        continue;
      }
      yield* gitMerge(
        repo,
        text._tag === "Some" ? ["add", "--", path] : ["rm", "--quiet", "--", path],
      );
    }
    // The agent also adapts files that merged cleanly. Left out of the merge commit, those edits
    // make the next inspect refuse the checkout.
    if (left.length === 0) {
      yield* gitMerge(repo, ["add", "-u"]);
      yield* stageAgentCreated(repo);
    }
    return {
      unresolved: left,
      dispositions: left.length === 0 ? parseMarkerDispositions(stdout) : [],
    };
  });

  /** Settles the open merge's conflicts and returns unmerged paths plus pass-1 dispositions. */
  const resolveConflicts = Effect.fn("desktop.localSourceUpdates.resolveConflicts")(function* (
    repo: string,
    agent: boolean,
  ): Effect.fn.Return<ConflictResolutionResult, LocalSourceUpdateError> {
    const conflicted: Array<string> = [];
    for (const path of yield* listConflictedPaths(repo)) {
      if (path === LOCKFILE_PATH) {
        // rebuildLockfile replaces it once every manifest has merged.
        yield* gitMerge(repo, ["checkout", "--theirs", "--", path]);
        yield* gitMerge(repo, ["add", "--", path]);
        continue;
      }
      const autoResolved = yield* Effect.tryPromise({
        try: () => tryAutoResolveConflict(repo, path),
        catch: (cause) => makeError("merge", `auto-resolve failed for ${path}`, cause, repo),
      }).pipe(Effect.orElseSucceed(() => false));
      if (autoResolved) {
        yield* logSourceInfo("auto-resolved merge conflict", { path });
        yield* gitMerge(repo, ["add", "--", path]);
        continue;
      }
      const additiveResolution = yield* Effect.tryPromise({
        try: () => tryAutoResolveAdditiveConflictsPartial(repo, path),
        catch: (cause) =>
          makeError("merge", `additive auto-resolve failed for ${path}`, cause, repo),
      }).pipe(Effect.orElseSucceed(() => ({ resolvedCount: 0, remainingCount: 0 })));
      if (additiveResolution.resolvedCount > 0 && additiveResolution.remainingCount === 0) {
        yield* logSourceInfo("auto-resolved additive merge conflict", {
          path,
          resolvedCount: additiveResolution.resolvedCount,
        });
        yield* gitMerge(repo, ["add", "--", path]);
        continue;
      }
      if (additiveResolution.resolvedCount > 0) {
        yield* logSourceInfo("partially auto-resolved additive merge conflicts", {
          path,
          resolvedCount: additiveResolution.resolvedCount,
          remainingCount: additiveResolution.remainingCount,
        });
      }
      conflicted.push(path);
    }
    if (conflicted.length > 0 && agent) {
      return yield* resolveWithAgent(repo, conflicted);
    }
    return { unresolved: conflicted, dispositions: [] };
  });

  /**
   * Best-effort regeneration of fork add-on generated files when fork/addons.json or any
   * extension-point registry changed during the merge.
   */
  const syncForkAddOnRegistries = Effect.fn("desktop.localSourceUpdates.syncForkAddOnRegistries")(
    function* (repo: string) {
      const registries = yield* Effect.tryPromise({
        try: () => readExtensionPointRegistries(repo),
        catch: (cause) =>
          makeError("merge", "could not read extension-point registries", cause, repo),
      }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      const watched = new Set(["fork/addons.json", "fork/addons.config.json", ...registries]);
      const [staged, unstaged] = yield* Effect.all([
        runCommand({
          operation: "merge",
          command: "git",
          args: ["diff", "--cached", "--name-only", "-z", "HEAD"],
          cwd: repo,
          outputLimit: Number.POSITIVE_INFINITY,
        }),
        runCommand({
          operation: "merge",
          command: "git",
          args: ["diff", "--name-only", "-z"],
          cwd: repo,
          outputLimit: Number.POSITIVE_INFINITY,
        }),
      ]);
      const changed = [
        ...(staged.exitCode === 0 ? staged.stdout.split("\0") : []),
        ...(unstaged.exitCode === 0 ? unstaged.stdout.split("\0") : []),
      ].filter((path) => path.length > 0);
      if (!changed.some((path) => watched.has(path))) return;
      const scriptPath = environment.path.join(repo, "scripts", "fork-addons.ts");
      if (!(yield* fileSystem.exists(scriptPath).pipe(Effect.orElseSucceed(() => false)))) return;
      const result = yield* runCommand({
        operation: "merge",
        command: "node",
        args: ["scripts/fork-addons.ts"],
        cwd: repo,
      });
      if (result.exitCode !== 0) {
        yield* logSourceWarning("best-effort fork-addons regeneration failed", {
          repositoryPath: repo,
          output: trimOutput(result),
        });
        return;
      }
      const candidates = [...new Set([...FORK_ADDONS_GENERATED_PATHS, ...registries])];
      const existing: Array<string> = [];
      for (const relativePath of candidates) {
        if (
          yield* fileSystem
            .exists(environment.path.join(repo, relativePath))
            .pipe(Effect.orElseSucceed(() => false))
        ) {
          existing.push(relativePath);
        }
      }
      if (existing.length > 0) {
        yield* runCommand({
          operation: "merge",
          command: "git",
          args: ["add", "-u", "--", ...existing],
          cwd: repo,
        });
      }
    },
    (effect) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.void,
        ),
      ),
  );

  // Text merges can leave fork importers pointing at removed peer snapshots.
  // Start from upstream's lockfile and let pnpm add the fork's manifest needs,
  // so the committed lockfile installs cleanly on other fork hosts.
  const rebuildLockfile = Effect.fn("desktop.localSourceUpdates.rebuildLockfile")(function* (
    repo: string,
    target: string,
  ) {
    yield* gitMerge(repo, ["checkout", target, "--", LOCKFILE_PATH]);
    yield* runChecked({
      operation: "merge",
      command: "vp",
      args: ["i", "--lockfile-only"],
      cwd: repo,
      env: { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
    });
    yield* gitMerge(repo, ["add", "--", LOCKFILE_PATH]);
  });

  // New files the run may stage: accepted move destinations and files that appeared while a
  // repair agent ran (a fork-owned file it split out). Anything else may be another writer's.
  const attributableUntrackedPaths = Effect.fn(
    "desktop.localSourceUpdates.attributableUntrackedPaths",
  )(function* (repo: string, dispositions: ReadonlyArray<ForkMarkerDisposition> = []) {
    const paths = yield* listUntrackedPaths(repo);
    const created = yield* Ref.get(agentCreatedRef);
    const destinations = new Set(
      dispositions.flatMap((entry) => (entry.status === "moved" ? [entry.destination] : [])),
    );
    const unrelated = paths.filter((path) => !destinations.has(path) && !created.has(path));
    if (unrelated.length > 0) {
      return yield* makeError(
        "merge",
        `unattributed untracked files were left untouched; refusing to stage or commit them: ${describePaths(unrelated.map((path) => JSON.stringify(path)))}`,
        new Error("unattributed untracked files"),
        repo,
      );
    }
    return paths;
  });

  // Counts working-tree contents, not the index; new move destinations need explicit inclusion.
  const countForkMarkers = Effect.fn("desktop.localSourceUpdates.countForkMarkers")(function* (
    repo: string,
    tree?: "HEAD",
    includeUntracked = false,
  ): Effect.fn.Return<ReadonlyMap<string, number>, LocalSourceUpdateError> {
    const result = yield* runCommand({
      operation: "merge",
      command: "git",
      args: [
        "grep",
        "-c",
        "-z",
        "-I",
        "-F",
        ...(includeUntracked ? ["--untracked", "--exclude-standard"] : []),
        "-e",
        FORK_MARKER,
        ...(tree ? [tree] : []),
        "--",
      ],
      cwd: repo,
      outputLimit: Number.POSITIVE_INFINITY,
    });
    // git grep exits 1 when nothing matches.
    if (result.exitCode === 1) return new Map<string, number>();
    if (result.exitCode !== 0) {
      return yield* makeError(
        "merge",
        `could not count ${FORK_MARKER} lines: ${trimOutput(result)}`,
        new Error(trimOutput(result)),
        repo,
      );
    }
    return parseMarkerCounts(result.stdout, tree ? `${tree}:` : "");
  });

  const findLostMarkers = (
    repo: string,
    before: ReadonlyMap<string, number>,
    includeUntracked = false,
  ) =>
    Effect.all([
      countForkMarkers(repo, undefined, includeUntracked),
      gitMerge(repo, ["diff", "--cached", "-M", "--name-status", "-z", "HEAD"]),
    ]).pipe(
      Effect.map(([after, result]) => {
        const changes = parseNameStatus(result.stdout);
        return { after, changes, lost: findLostForkMarkers(before, after, changes) };
      }),
    );

  /**
   * HEAD's marked lines in a file, as `HEAD:path:line:text` output and line numbers.
   * When `currentPath` is given, diffs HEAD's marked lines against the current working-tree
   * marked lines so `listing` shows only the lines actually missing (never intact lines).
   */
  const headMarkerLines = Effect.fn("desktop.localSourceUpdates.headMarkerLines")(function* (
    repo: string,
    path: string,
    currentPath?: string | null,
  ) {
    const headResult = yield* gitMerge(repo, [
      "grep",
      "-n",
      "-F",
      "-e",
      FORK_MARKER,
      "HEAD",
      "--",
      path,
    ]);
    const prefix = `HEAD:${path}:`;
    const parsed: Array<{
      readonly raw: string;
      readonly lineNumber: number;
      readonly normalizedText: string;
    }> = [];
    for (const raw of headResult.stdout.split("\n")) {
      if (!raw.startsWith(prefix)) continue;
      const rest = raw.slice(prefix.length);
      const colon = rest.indexOf(":");
      if (colon <= 0) continue;
      const lineNumber = Number(rest.slice(0, colon));
      if (!Number.isSafeInteger(lineNumber) || lineNumber <= 0) continue;
      parsed.push({ raw, lineNumber, normalizedText: rest.slice(colon + 1).trim() });
    }
    const lines = new Set(parsed.map((entry) => entry.lineNumber));
    if (!currentPath) {
      return { listing: headResult.stdout.trim(), lines };
    }
    const currentResult = yield* runCommand({
      operation: "merge",
      command: "git",
      args: ["grep", "-n", "-F", "-e", FORK_MARKER, "--", currentPath],
      cwd: repo,
      outputLimit: Number.POSITIVE_INFINITY,
    });
    if (currentResult.exitCode !== 0 && currentResult.exitCode !== 1) {
      return { listing: headResult.stdout.trim(), lines };
    }
    const currentPrefix = `${currentPath}:`;
    const currentCounts = new Map<string, number>();
    if (currentResult.exitCode === 0) {
      for (const raw of currentResult.stdout.split("\n")) {
        if (!raw.startsWith(currentPrefix)) continue;
        const rest = raw.slice(currentPrefix.length);
        const colon = rest.indexOf(":");
        if (colon <= 0) continue;
        const text = rest.slice(colon + 1).trim();
        currentCounts.set(text, (currentCounts.get(text) ?? 0) + 1);
      }
    }
    const missing: Array<string> = [];
    for (const entry of parsed) {
      const remaining = currentCounts.get(entry.normalizedText) ?? 0;
      if (remaining > 0) {
        currentCounts.set(entry.normalizedText, remaining - 1);
      } else {
        missing.push(entry.raw);
      }
    }
    return {
      listing: missing.length > 0 ? missing.join("\n") : headResult.stdout.trim(),
      lines,
    };
  });

  /**
   * Lists TS/TSX source files modified or added by the fork relative to upstream/main,
   * matching `SCANNED_SOURCE_PATHSPECS`.
   */
  const listForkTouchedSourceFiles = Effect.fn(
    "desktop.localSourceUpdates.listForkTouchedSourceFiles",
  )(function* (repo: string) {
    const read = (args: ReadonlyArray<string>) =>
      runCommand({
        operation: "build",
        command: "git",
        args,
        cwd: repo,
        outputLimit: Number.POSITIVE_INFINITY,
      }).pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)));
    const newBase = (yield* read(["merge-base", "HEAD", "upstream/main"]))?.trim();
    if (!newBase) return [] as ReadonlyArray<string>;
    const stdout = yield* read([
      "diff",
      "--name-only",
      "-z",
      "--diff-filter=ACMR",
      newBase,
      "HEAD",
      "--",
      ...SCANNED_SOURCE_PATHSPECS,
    ]);
    return (stdout ?? "").split("\0").filter((path) => path.length > 0);
  });

  /**
   * Runs native `@effect/tsgo` (`./node_modules/.bin/tsgo` or `./node_modules/.bin/effect-tsgo tsc`)
   * with `--noEmit --pretty false` under a 45s timeout and filters diagnostics strictly to
   * `changedAndForkFiles`. Returns `null` when the binary is unavailable or fails to execute so
   * callers can fall back to `findDanglingNames`.
   */
  const runScopedTsgoCheck = Effect.fn("desktop.localSourceUpdates.runScopedTsgoCheck")(function* (
    repo: string,
    changedAndForkFiles: ReadonlyArray<string>,
  ): Effect.fn.Return<ReadonlyArray<ScopedTsgoDiagnostic> | null, LocalSourceUpdateError> {
    const directTsgoBin = environment.path.join(repo, "node_modules", ".bin", "tsgo");
    const effectTsgoBin = environment.path.join(repo, "node_modules", ".bin", "effect-tsgo");
    const [hasDirectTsgo, hasEffectTsgo] = yield* Effect.all([
      fileSystem.exists(directTsgoBin).pipe(Effect.orElseSucceed(() => false)),
      fileSystem.exists(effectTsgoBin).pipe(Effect.orElseSucceed(() => false)),
    ]);
    const binary = hasDirectTsgo
      ? ({ command: directTsgoBin, prefixArgs: [] as ReadonlyArray<string> } as const)
      : hasEffectTsgo
        ? ({ command: effectTsgoBin, prefixArgs: ["tsc"] as ReadonlyArray<string> } as const)
        : null;
    if (binary === null) return null;

    const allowedFiles = new Set(
      changedAndForkFiles
        .map((path) => normalizePosixSegments(path))
        .filter((path) => path.length > 0 && (path.endsWith(".ts") || path.endsWith(".tsx"))),
    );
    if (allowedFiles.size === 0) return [];

    // Locate owning tsconfig.json project(s) for the fork-touched files (monorepo workspaces
    // often lack a root tsconfig.json and instead keep per-package tsconfigs).
    const dirConfigCache = new Map<string, string | null>();
    const findOwningTsconfig = Effect.fn("desktop.localSourceUpdates.findOwningTsconfig")(
      function* (filePath: string) {
        const segments = filePath.split("/");
        segments.pop();
        const visited: Array<string> = [];
        let found: string | null = null;
        while (true) {
          const dir = segments.join("/");
          const cached = dirConfigCache.get(dir);
          if (cached !== undefined) {
            found = cached;
            break;
          }
          visited.push(dir);
          const candidate = dir.length > 0 ? `${dir}/tsconfig.json` : "tsconfig.json";
          if (
            yield* fileSystem
              .exists(environment.path.join(repo, candidate))
              .pipe(Effect.orElseSucceed(() => false))
          ) {
            found = candidate;
            break;
          }
          if (segments.length === 0) break;
          segments.pop();
        }
        for (const dir of visited) dirConfigCache.set(dir, found);
        return found;
      },
    );

    const projectSet = new Set<string>();
    for (const filePath of allowedFiles) {
      const tsconfig = yield* findOwningTsconfig(filePath);
      if (tsconfig !== null) projectSet.add(tsconfig);
    }
    const projects = Array.from(projectSet).sort();
    if (projects.length === 0) return null;

    const projectResults = yield* Effect.forEach(
      projects,
      (tsconfigPath) => {
        const tsconfigDir = tsconfigPath.includes("/")
          ? tsconfigPath.slice(0, tsconfigPath.lastIndexOf("/"))
          : "";
        const args =
          tsconfigPath === "tsconfig.json"
            ? [...binary.prefixArgs, "--noEmit", "--pretty", "false"]
            : [...binary.prefixArgs, "-p", tsconfigPath, "--noEmit", "--pretty", "false"];
        return runCommand({
          operation: "build",
          command: binary.command,
          args,
          cwd: repo,
          outputLimit: MARKER_REPORT_OUTPUT_LIMIT,
        }).pipe(Effect.map((result) => ({ tsconfigPath, tsconfigDir, result })));
      },
      { concurrency: 4 },
    ).pipe(Effect.timeoutOption(SCOPED_TSGO_TIMEOUT));

    if (projectResults._tag === "None") {
      yield* logSourceWarning("scoped tsgo check timed out; falling back to dangling-name scan", {
        projects,
      });
      return null;
    }

    const collected: Array<ScopedTsgoDiagnostic> = [];
    const seen = new Set<string>();
    let validProjectCount = 0;

    for (const { tsconfigPath, tsconfigDir, result } of projectResults.value) {
      const combinedOutput = `${result.stdout}\n${result.stderr}`;
      const parsed = parseScopedTsgoDiagnostics(combinedOutput, repo, tsconfigDir, allowedFiles);
      if (result.exitCode === 0 || parsed.sawAnyTsDiagnostic) {
        validProjectCount += 1;
      } else {
        yield* logSourceWarning("scoped tsgo project exited without TS diagnostics", {
          tsconfigPath,
          exitCode: result.exitCode,
          output: lastOutputLine(result),
        });
      }
      for (const diag of parsed.diagnostics) {
        const key = `${diag.path}:${diag.line}:${diag.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(diag);
      }
    }

    if (validProjectCount === 0) return null;
    collected.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
    return collected;
  });

  /**
   * Fallback scan used only when `@effect/tsgo` is unavailable: finds fork code that still uses a
   * name upstream deleted since the installed build. Reads HEAD files directly from disk instead of
   * spawning `git show HEAD:path`, and skips `git show newBase:path` for fork-owned files absent
   * from `newBase`.
   */
  const findDanglingNames = Effect.fn("desktop.localSourceUpdates.findDanglingNames")(function* (
    repo: string,
    installedCommit: string | undefined,
  ) {
    const git = (args: ReadonlyArray<string>) =>
      runCommand({
        operation: "build",
        command: "git",
        args,
        cwd: repo,
        outputLimit: Number.POSITIVE_INFINITY,
      });
    const read = (args: ReadonlyArray<string>) =>
      git(args).pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)));
    const paths = (stdout: string | null) =>
      (stdout ?? "").split("\0").filter((path) => path.length > 0);
    if (installedCommit === undefined) return [];
    const newBase = (yield* read(["merge-base", "HEAD", "upstream/main"]))?.trim();
    const oldBase = newBase && (yield* read(["merge-base", installedCommit, newBase]))?.trim();
    if (!newBase || !oldBase || oldBase === newBase) return [];
    const [forked, forkedInNewBase, changed] = yield* Effect.all([
      read([
        "diff",
        "--name-only",
        "-z",
        "--diff-filter=ACMR",
        newBase,
        "HEAD",
        "--",
        ...SCANNED_SOURCE_PATHSPECS,
      ]).pipe(Effect.map(paths)),
      read([
        "diff",
        "--name-only",
        "-z",
        "--diff-filter=M",
        newBase,
        "HEAD",
        "--",
        ...SCANNED_SOURCE_PATHSPECS,
      ]).pipe(Effect.map(paths)),
      read([
        "diff",
        "--name-only",
        "-z",
        "--diff-filter=M",
        oldBase,
        newBase,
        "--",
        ...SCANNED_SOURCE_PATHSPECS,
      ]).pipe(Effect.map(paths)),
    ]);
    const removedByPath = new Map<string, ReadonlyArray<string>>();
    yield* Effect.forEach(
      changed,
      (path) =>
        Effect.all([
          read(["show", `${oldBase}:${path}`]),
          read(["show", `${newBase}:${path}`]),
        ]).pipe(
          Effect.map(([before, after]) => {
            if (before !== null && after !== null) {
              removedByPath.set(path, removedNames(before, after));
            }
          }),
        ),
      { concurrency: 8, discard: true },
    );
    const removed = new Set(Array.from(removedByPath.values()).flat());
    if (removed.size === 0) return [];
    const forkedUses = new Map<string, ReadonlySet<string>>();
    yield* Effect.forEach(
      forked,
      (path) =>
        fileSystem.readFileString(environment.path.join(repo, path)).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((merged) => {
            if (merged !== null) forkedUses.set(path, allSourceIdentifiers(merged)); // Fork add-on: short bindings.
          }),
        ),
      { concurrency: 16, discard: true },
    );
    // Only a name some fork file still uses can dangle; keep those no upstream file uses.
    const gone = new Set<string>();
    for (const used of forkedUses.values()) {
      for (const name of used) if (removed.has(name)) gone.add(name);
    }
    const forkedPaths = new Set(forked);
    const dropKept = (source: string | null) => {
      if (source === null) return;
      for (const name of allSourceIdentifiers(source)) gone.delete(name); // Fork add-on: short bindings.
    };
    // Check upstream versions only for modified upstream files (skipping fork-owned files absent
    // from `newBase`) before scanning unforked files.
    yield* Effect.forEach(
      forkedInNewBase,
      (path) =>
        gone.size === 0
          ? Effect.void
          : read(["show", `${newBase}:${path}`]).pipe(Effect.map(dropKept)),
      { concurrency: 8, discard: true },
    );
    // Files outside the fork diff match upstream. Use batched fixed-string `git grep -F -l`
    // over the remaining candidate names so we only read the few matching unforked files in JS.
    if (gone.size > 0) {
      const seenUnforked = new Set<string>();
      const candidates = Array.from(gone);
      for (
        let offset = 0;
        offset < candidates.length && gone.size > 0;
        offset += DANGLING_NAME_GREP_BATCH_SIZE
      ) {
        const batch = candidates
          .slice(offset, offset + DANGLING_NAME_GREP_BATCH_SIZE)
          .filter((name) => gone.has(name));
        if (batch.length === 0) continue;
        const grepResult = yield* git([
          "grep",
          "-F",
          "-l",
          "-z",
          ...batch.flatMap((name) => ["-e", name]),
          "--",
          ...SCANNED_SOURCE_PATHSPECS,
        ]);
        if (grepResult.exitCode === 1) continue;
        if (grepResult.exitCode !== 0) {
          return yield* makeError(
            "build",
            `dangling-name grep failed: ${trimOutput(grepResult)}`,
            new Error(trimOutput(grepResult)),
            repo,
          );
        }
        const matchedUnforked = paths(grepResult.stdout).filter(
          (path) => !forkedPaths.has(path) && !seenUnforked.has(path),
        );
        for (const path of matchedUnforked) seenUnforked.add(path);
        yield* Effect.forEach(
          matchedUnforked,
          (path) =>
            gone.size === 0
              ? Effect.void
              : fileSystem.readFileString(environment.path.join(repo, path)).pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.map(dropKept),
                ),
          { concurrency: 8, discard: true },
        );
      }
    }
    const found = Array.from(forkedUses, ([path, used]): DanglingNames => {
      const names = new Set([...(removedByPath.get(path) ?? []), ...gone]);
      return {
        path,
        names: Array.from(names)
          .filter((name) => used.has(name))
          .sort(),
      };
    });
    return found.filter((entry) => entry.names.length > 0);
  });

  /** HEAD's marked lines in files changed since HEAD, for repair passes after the first. */
  const editedHeadMarkerListing = Effect.fn("desktop.localSourceUpdates.editedHeadMarkerListing")(
    function* (repo: string) {
      const paths = (yield* gitMerge(repo, ["diff", "--name-only", "-z", "HEAD"])).stdout
        .split("\0")
        .filter((path) => path.length > 0);
      if (paths.length === 0) return "(none)";
      const result = yield* runCommand({
        operation: "build",
        command: "git",
        args: ["grep", "-n", "-F", "-e", FORK_MARKER, "HEAD", "--", ...paths],
        cwd: repo,
        outputLimit: MARKER_REPORT_OUTPUT_LIMIT,
      });
      // git grep exits 1 when nothing matches.
      if (result.exitCode === 1) return "(none)";
      if (result.exitCode !== 0) {
        return yield* makeError(
          "build",
          `could not list ${FORK_MARKER} lines: ${trimOutput(result)}`,
          new Error(trimOutput(result)),
          repo,
        );
      }
      return result.stdout.trim();
    },
  );

  /** One repair pass must restore or explicitly account for every detected marked-line loss. */
  const checkForkMarkers = Effect.fn("desktop.localSourceUpdates.checkForkMarkers")(function* (
    repo: string,
    label: string,
    before: ReadonlyMap<string, number>,
    agent: boolean,
    initialDispositions: ReadonlyArray<ForkMarkerDisposition> = [],
  ): Effect.fn.Return<ReadonlyArray<ForkMarkerDisposition>, LocalSourceUpdateError> {
    yield* reportProgress({ phase: "checking" });
    const firstCheck = yield* findLostMarkers(repo, before, initialDispositions.length > 0);
    if (firstCheck.lost.length === 0) return [];
    if (!agent) {
      return yield* makeError(
        "merge",
        `merging ${label} dropped ${FORK_MARKER} lines from ${describeLostMarkers(firstCheck.lost)}. Sync fork with official T3 Code accounts for them with the merge agent.`,
        new Error("fork markers lost"),
        repo,
      );
    }
    const originals = new Map<string, ReadonlySet<number>>();
    const missingByPath = new Map<string, string>();
    yield* Effect.forEach(firstCheck.lost, (entry) =>
      headMarkerLines(repo, entry.path, entry.currentPath).pipe(
        Effect.map(({ listing, lines }) => {
          originals.set(entry.path, lines);
          missingByPath.set(entry.path, listing);
        }),
      ),
    );
    // Check pass-1 dispositions first so we skip spawning a cold-start pass-2 repairing agent
    // whenever every lost marker was already moved or explained during conflict resolution.
    let toRepair = firstCheck.lost;
    if (initialDispositions.length > 0) {
      const initialAccounting = accountForMarkerLoss(
        initialDispositions,
        originals,
        before,
        firstCheck.after,
        firstCheck.lost,
        firstCheck.changes,
      );
      if (initialAccounting.unexplained.length === 0) {
        const movedPaths = yield* attributableUntrackedPaths(repo, initialAccounting.accepted);
        for (const path of movedPaths) {
          yield* gitMerge(repo, ["--literal-pathspecs", "add", "--", path]);
        }
        yield* logSourceInfo("pass-1 merge dispositions accounted for all marker changes", {
          count: initialAccounting.accepted.length,
        });
        return initialAccounting.accepted;
      }
      toRepair = initialAccounting.unexplained;
    }
    const sections = toRepair.map((entry) => {
      const listing = missingByPath.get(entry.path) ?? "";
      const target = entry.currentPath
        ? `${entry.currentPath} (now ${entry.found} of ${entry.expected} marked lines)`
        : `${entry.path} (deleted by the merge; account for every original marked line with a moved or obsolete disposition, even if other files gained markers)`;
      return `${target}. Missing marked lines (HEAD:path:line:text):\n${listing}`;
    });
    yield* reportProgress({ phase: "repairing" });
    const stdout = yield* runMergeAgent(
      repo,
      "repairing",
      `Repair the fork behaviors below in upstream's current form. For listed missing original lines you do not restore in place, explain moves or obsolescence; never fake markers. End your final response with one fenced json block: {"dispositions":[{"path":"<HEAD path>","line":<HEAD line number>,"status":"moved"|"obsolete","destination":"<current path, moved only>","reason":"<one sentence>"}]}. Include only unrestored lines. A moved line needs a real destination with a new marker; obsolete lines need a reason.\n\n${sections.join("\n\n")}`,
      { phase: "repairing" },
    );
    yield* gitMerge(repo, ["add", "-u"]);
    yield* reportProgress({ phase: "checking" });
    const { after, changes, lost: stillLost } = yield* findLostMarkers(repo, before, true);
    yield* Effect.forEach(
      stillLost.filter((entry) => !originals.has(entry.path)),
      (entry) =>
        headMarkerLines(repo, entry.path).pipe(
          Effect.map(({ lines }) => originals.set(entry.path, lines)),
        ),
    );
    const mergedDispositions = new Map<string, ForkMarkerDisposition>();
    for (const entry of initialDispositions) {
      mergedDispositions.set(`${entry.path}:${entry.line}`, entry);
    }
    for (const entry of parseMarkerDispositions(stdout)) {
      mergedDispositions.set(`${entry.path}:${entry.line}`, entry);
    }
    const { accepted, unexplained } = accountForMarkerLoss(
      Array.from(mergedDispositions.values()),
      originals,
      before,
      after,
      stillLost,
      changes,
    );
    const movedPaths = yield* attributableUntrackedPaths(repo, accepted);
    if (unexplained.length > 0) {
      return yield* makeError(
        "merge",
        `merging ${label} dropped ${FORK_MARKER} lines the merge agent could not restore or account for. Merge ${label} into main by hand, push it, then try again. Files: ${describeLostMarkers(unexplained)}`,
        new Error("fork markers lost"),
        repo,
      );
    }
    for (const path of movedPaths) {
      yield* gitMerge(repo, ["--literal-pathspecs", "add", "--", path]);
    }
    return accepted;
  });

  const abortMerge = Effect.fn("desktop.localSourceUpdates.abortMerge")(
    function* (repo: string) {
      const head = yield* runCommand({
        operation: "merge",
        command: "git",
        args: ["rev-parse", "-q", "--verify", "MERGE_HEAD"],
        cwd: repo,
      });
      // A failed merge command may not have opened a merge at all.
      if (head.exitCode !== 0 && head.exitCode !== 1) {
        return yield* makeError("merge", `could not determine merge state: ${trimOutput(head)}`);
      }
      // Staging here could make abort discard unrelated edits made while the agent ran.
      if (head.exitCode === 0) yield* gitMerge(repo, ["merge", "--abort"]);
      // The abort undid the agents' edits; their new files go too, or the next inspect refuses.
      const created = yield* Ref.get(agentCreatedRef);
      if (created.size > 0) {
        yield* Effect.forEach(
          (yield* listUntrackedPaths(repo)).filter((path) => created.has(path)),
          (path) =>
            fileSystem
              .remove(environment.path.join(repo, path), { force: true })
              .pipe(Effect.ignore),
          { discard: true },
        );
      }
      const status = yield* gitMerge(repo, ["status", "--porcelain=v1", "--untracked-files=all"]);
      return status.stdout.trim();
    },
    (effect, repo) =>
      effect.pipe(
        Effect.mapError((error) =>
          makeError(
            "merge",
            `cleanup failed; the checkout was left mid-merge or its merge state could not be confirmed. Finish or abort it by hand. ${error.detail}`,
            error,
            repo,
          ),
        ),
        Effect.uninterruptible,
      ),
  );

  const failAfterCleanup = (cause: Cause.Cause<LocalSourceUpdateError>, leftovers: string) => {
    if (!leftovers) return Effect.failCause(cause);
    const failure = Cause.findErrorOption(cause);
    return makeError(
      Option.isSome(failure) ? failure.value.operation : "merge",
      `${Option.isSome(failure) ? failure.value.detail : Cause.pretty(cause)}\nleft in the checkout:\n${leftovers}`,
      cause,
    );
  };

  /**
   * Lazily registers the repo-local `merge.t3fork` Git merge driver pointing at
   * `scripts/git-merge-driver.ts` before running `git merge`.
   */
  const ensureGitMergeDriver = Effect.fn("desktop.localSourceUpdates.ensureGitMergeDriver")(
    function* (repo: string) {
      const driverScript = environment.path.join(repo, "scripts", "git-merge-driver.ts");
      if (!(yield* fileSystem.exists(driverScript).pipe(Effect.orElseSucceed(() => false)))) {
        return;
      }
      const [currentName, currentDriver] = yield* Effect.all([
        runCommand({
          operation: "merge",
          command: "git",
          args: ["config", "--local", "--get", "merge.t3fork.name"],
          cwd: repo,
        }),
        runCommand({
          operation: "merge",
          command: "git",
          args: ["config", "--local", "--get", "merge.t3fork.driver"],
          cwd: repo,
        }),
      ]);
      if (currentName.exitCode !== 0 || currentName.stdout.trim() !== GIT_MERGE_DRIVER_NAME) {
        yield* runCommand({
          operation: "merge",
          command: "git",
          args: ["config", "--local", "merge.t3fork.name", GIT_MERGE_DRIVER_NAME],
          cwd: repo,
        });
      }
      if (
        currentDriver.exitCode !== 0 ||
        currentDriver.stdout.trim() !== GIT_MERGE_DRIVER_COMMAND
      ) {
        yield* runCommand({
          operation: "merge",
          command: "git",
          args: ["config", "--local", "merge.t3fork.driver", GIT_MERGE_DRIVER_COMMAND],
          cwd: repo,
        });
      }
    },
    (effect) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.void,
        ),
      ),
  );

  /**
   * Merges `target` without committing, settles conflicts (the agent unless
   * `agent` is false), and checks for unexplained fork marker loss. Fails
   * with the merge still open; callers abort it.
   */
  const mergeUpstream = Effect.fn("desktop.localSourceUpdates.mergeUpstream")(function* (
    repo: string,
    target: string,
    label: string,
    message: string,
    agent = true,
  ): Effect.fn.Return<ReadonlyArray<ForkMarkerDisposition>, LocalSourceUpdateError> {
    yield* reportProgress({ phase: "merging" });
    yield* ensureGitMergeDriver(repo);
    const markersBefore = yield* countForkMarkers(repo, "HEAD");
    // --no-commit leaves the merge open so a failed resolution or build can
    // still be undone with `git merge --abort`. diff3 gives the resolver the base hunk too.
    const merge = yield* runCommand({
      operation: "merge",
      command: "git",
      args: [
        "-c",
        "merge.conflictStyle=diff3",
        "merge",
        "--no-ff",
        "--no-commit",
        "-m",
        message,
        target,
      ],
      cwd: repo,
    });
    let initialDispositions: ReadonlyArray<ForkMarkerDisposition> = [];
    if (merge.exitCode !== 0) {
      const output = trimOutput(merge);
      const mergeHead = yield* runCommand({
        operation: "merge",
        command: "git",
        args: ["rev-parse", "-q", "--verify", "MERGE_HEAD"],
        cwd: repo,
      });
      if (mergeHead.exitCode !== 0) {
        return yield* makeError(
          "merge",
          `upstream merge of ${label} failed${output ? `: ${output}` : ""}`,
          new Error(output),
          repo,
        );
      }
      const resolved = yield* resolveConflicts(repo, agent);
      if (resolved.unresolved.length > 0) {
        return yield* makeError(
          "merge",
          `merging ${label} left ${resolved.unresolved.length} conflict${resolved.unresolved.length === 1 ? "" : "s"} that could not be resolved automatically. ${agent ? `Merge ${label} into main by hand, push it, then try again.` : "Sync fork with official T3 Code resolves them with the merge agent."} Conflicted: ${describePaths(resolved.unresolved)}`,
          new Error(output),
          repo,
        );
      }
      initialDispositions = resolved.dispositions;
    }
    yield* syncForkAddOnRegistries(repo);
    const [upstreamDiff, mergedDiff] = yield* Effect.all([
      runCommand({
        operation: "merge",
        command: "git",
        args: ["diff", "--name-only", "-z", `HEAD...${target}`],
        cwd: repo,
        outputLimit: Number.POSITIVE_INFINITY,
      }),
      runCommand({
        operation: "merge",
        command: "git",
        args: ["diff", "--name-only", "-z", "HEAD"],
        cwd: repo,
        outputLimit: Number.POSITIVE_INFINITY,
      }),
    ]);
    const diffCheckFailed = upstreamDiff.exitCode !== 0 || mergedDiff.exitCode !== 0;
    const lockfileOrManifestChanged =
      diffCheckFailed ||
      [...upstreamDiff.stdout.split("\0"), ...mergedDiff.stdout.split("\0")].some(
        (path) => path.length > 0 && isLockfileOrManifestPath(path),
      );
    if (lockfileOrManifestChanged) {
      yield* rebuildLockfile(repo, target);
    } else {
      yield* logSourceInfo("skipped lockfile rebuild; no manifest or lockfile changes", {
        repositoryPath: repo,
      });
    }
    return yield* checkForkMarkers(repo, label, markersBefore, agent, initialDispositions);
  });

  // Only the working tree is stamped, so restoring from the index undoes it.
  const stampReleaseVersion = (repo: string, version: string) =>
    Effect.forEach(
      RELEASE_PACKAGE_FILES,
      (file) => {
        const filePath = environment.path.join(repo, file);
        return fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((text) =>
            fileSystem.writeFileString(
              filePath,
              text.replace(PACKAGE_VERSION_PATTERN, `$1${version}$2`),
            ),
          ),
          Effect.mapError((cause) =>
            makeError("build", `could not stamp ${version} into ${file}`, cause, repo),
          ),
        );
      },
      { discard: true },
    );

  const restoreReleaseVersion = (repo: string) =>
    runCommand({
      operation: "build",
      command: "git",
      args: ["checkout", "--", ...RELEASE_PACKAGE_FILES],
      cwd: repo,
    }).pipe(Effect.ignore);

  const hasStagedChanges = (repo: string) =>
    runCommand({
      operation: "merge",
      command: "git",
      args: ["diff", "--cached", "--quiet"],
      cwd: repo,
    }).pipe(Effect.map((result) => result.exitCode !== 0));

  // Pushes only to origin, never to upstream. A failed push never fails the
  // sync or build: the merge stands locally and the result says why it was skipped.
  // A configured sync runner pushes instead of plain git, so its owner's other
  // checkouts are pulled to the pushed commit too.
  const pushFork = Effect.fn("desktop.localSourceUpdates.pushFork")(function* (
    repo: string,
    build: boolean,
  ) {
    yield* reportProgress({ phase: "pushing" });
    const configuredRunner = (yield* readHostEnvironment(SYNC_RUNNER_ENV))?.trim();
    const runner =
      configuredRunner &&
      (yield* fileSystem.exists(configuredRunner).pipe(Effect.orElseSucceed(() => false)))
        ? configuredRunner
        : undefined;
    const result = yield* runCommand(
      runner
        ? { operation: "push", command: "python3", args: [runner, "push-safe"], cwd: repo }
        : { operation: "push", command: "git", args: ["push", "origin", "HEAD:main"], cwd: repo },
    ).pipe(
      Effect.catchTags({
        LocalSourceUpdateError: (error) =>
          Effect.succeed<CommandResult>({
            stdout: "",
            stdoutTruncated: false,
            stderr: error.message,
            exitCode: -1,
          }),
      }),
    );
    // The runner exits 0 when it refuses too; its last line says what it did.
    const runnerOutcome = runner ? (result.stdout.trim().split("\n").at(-1)?.trim() ?? "") : "";
    if (result.exitCode === 0 && (!runner || runnerOutcome.startsWith("pushed"))) {
      if (runner && runnerOutcome !== "pushed") {
        yield* logSourceWarning("pushed the fork, but not every checkout was pulled", {
          repositoryPath: repo,
          outcome: runnerOutcome,
        });
      } else {
        yield* logSourceInfo("pushed the fork to origin", {
          repositoryPath: repo,
          via: runner ? "sync runner" : "git",
        });
      }
      if (build) {
        const head = yield* runCommand({
          operation: "push",
          command: "git",
          args: ["rev-parse", "HEAD"],
          cwd: repo,
        }).pipe(Effect.option);
        if (Option.isSome(head) && head.value.exitCode === 0) {
          yield* PubSub.publish(buildCommits, head.value.stdout.trim());
        }
      }
      return { pushed: true } satisfies ForkPushResult;
    }
    const reason =
      runner && result.exitCode === 0
        ? `sync runner: ${runnerOutcome || "no result"}`
        : summarizePushFailure(trimOutput(result));
    yield* logSourceWarning("fork push skipped", {
      repositoryPath: repo,
      reason,
      exitCode: result.exitCode,
    });
    return { pushed: false, reason } satisfies ForkPushResult;
  });

  // Sync and update both rewrite the checkout, so they never overlap.
  const repositoryLock = yield* Semaphore.make(1);

  // Best-effort notice after an upstream merge commit: logs fix-tier add-ons whose hooked files
  // were modified by the merged upstream range so newly superseded fixes can be checked for
  // retirement. Never fails a sync.
  const logUpstreamFixOverlaps = Effect.fn("desktop.localSourceUpdates.logUpstreamFixOverlaps")(
    function* (repo: string, label: string) {
      const readGit = (args: ReadonlyArray<string>) =>
        runCommand({
          operation: "merge",
          command: "git",
          args,
          cwd: repo,
          outputLimit: Number.POSITIVE_INFINITY,
        }).pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)));
      const oldBase = (yield* readGit(["merge-base", "HEAD^1", "HEAD^2"]))?.trim();
      const mergedUpstream = (yield* readGit(["rev-parse", "HEAD^2"]))?.trim();
      if (!oldBase || !mergedUpstream || oldBase === mergedUpstream) return;
      const diffStdout = yield* readGit([
        "diff",
        "--name-only",
        "-z",
        `${oldBase}..${mergedUpstream}`,
      ]);
      if (diffStdout === null) return;
      const changedFiles = diffStdout.split("\0").filter((path) => path.length > 0);
      if (changedFiles.length === 0) return;
      const manifestJson = yield* fileSystem
        .readFileString(environment.path.join(repo, "fork", "addons.json"))
        .pipe(Effect.orElseSucceed(() => null));
      if (manifestJson === null) return;
      const overlaps = findFixAddOnOverlaps(manifestJson, changedFiles);
      if (overlaps.length === 0) return;
      const overlapFiles = [...new Set(overlaps.flatMap((entry) => entry.files))];
      const [hunkDiffStdout, headMarkersStdout] = yield* Effect.all([
        readGit([
          "diff",
          "-U0",
          "--no-renames",
          `${oldBase}..${mergedUpstream}`,
          "--",
          ...overlapFiles,
        ]),
        readGit(["grep", "-n", "-F", "-e", "Fork add-on(", "HEAD", "--", ...overlapFiles]),
      ]);
      const hunksByFile: ReadonlyMap<
        string,
        ReadonlyArray<readonly [number, number]>
      > = hunkDiffStdout === null ? new Map() : parseUnifiedDiffNewHunks(hunkDiffStdout);
      const markersByFile: ReadonlyMap<
        string,
        ReadonlyArray<{ readonly line: number; readonly ids: ReadonlySet<string> }>
      > = headMarkersStdout === null ? new Map() : parseHeadAddOnMarkerLines(headMarkersStdout);
      const enrichedOverlaps = overlaps.map((entry) => {
        const hunkProximity: Array<FixAddOnFileProximity> = entry.files.map((file) => {
          const hunks = hunksByFile.get(file) ?? [];
          const fileMarkers = markersByFile.get(file) ?? [];
          const matchingMarkers = fileMarkers.filter((marker) => marker.ids.has(entry.id));
          const markerLines = (matchingMarkers.length > 0 ? matchingMarkers : fileMarkers).map(
            (marker) => marker.line,
          );
          const minLineDistance = computeMinLineDistance(markerLines, hunks);
          return {
            file,
            markerLines,
            upstreamHunks: hunks.map(([start, end]) =>
              start === end ? `${start}` : `${start}-${end}`,
            ),
            minLineDistance,
            nearHunk: minLineDistance !== null && minLineDistance <= FIX_OVERLAP_PROXIMITY_LINES,
          };
        });
        return { ...entry, hunkProximity };
      });
      yield* logSourceWarning(
        `upstream merge touched ${overlaps.length} fork fix add-on${overlaps.length === 1 ? "" : "s"} (${overlaps.map((entry) => entry.id).join(", ")}); check whether any can be retired`,
        {
          repositoryPath: repo,
          label,
          range: `${oldBase.slice(0, 10)}..${mergedUpstream.slice(0, 10)}`,
          fixes: enrichedOverlaps,
        },
      );
    },
    (effect) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.void,
        ),
      ),
  );

  // Deterministic post-merge manifest check so unlisted fork files or marker drift surface cleanly.
  const verifyForkAddonsManifest = Effect.fn("desktop.localSourceUpdates.verifyForkAddonsManifest")(
    function* (repo: string, label: string) {
      const scriptPath = environment.path.join(repo, "scripts", "fork-addons.ts");
      if (!(yield* fileSystem.exists(scriptPath).pipe(Effect.orElseSucceed(() => false)))) return;
      const result = yield* runCommand({
        operation: "merge",
        command: "node",
        args: ["scripts/fork-addons.ts", "--verify"],
        cwd: repo,
      });
      if (result.exitCode !== 0) {
        yield* logSourceWarning("post-merge fork-addons --verify reported issues", {
          repositoryPath: repo,
          label,
          output: trimOutput(result),
        });
      }
    },
    (effect) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.void,
        ),
      ),
  );

  // Opt-in read-only audit (`T3CODE_POST_MERGE_AUDIT=1`) running strictly on the configured
  // maintenance models (`repairAgents`) to record hotspot/retirement/token wins after a merge.
  const runPostMergeOptimizationAudit = Effect.fn(
    "desktop.localSourceUpdates.runPostMergeOptimizationAudit",
  )(
    function* (repo: string, label: string) {
      if (!isPostMergeAuditEnabled()) return;
      const logResult = yield* runCommand({
        operation: "inspect",
        command: "git",
        args: ["log", "--oneline", "-n", "40", "HEAD^1..HEAD^2"],
        cwd: repo,
      });
      if (logResult.exitCode !== 0 || logResult.stdout.trim().length === 0) return;
      const agents = yield* repairAgents;
      const lead = agents[0];
      if (!lead || lead.agent !== "pi") return;
      const auditPrompt = [
        `Read-only post-merge optimization audit for ${label} (do NOT edit any files).`,
        "Inspect the newly merged upstream commits below and return a terse Markdown checklist (<30 lines) of: (1) any fork hooks/add-ons now superseded by upstream that can be retired, (2) any new polling/SQLite/render/token regressions, and (3) any high-ROI plug-in optimization opportunities.",
        `Commits:\n${logResult.stdout.trim()}`,
      ].join("\n\n");
      const result = yield* runCommand({
        operation: "inspect",
        command: "pi",
        args: [
          "-p",
          auditPrompt,
          "--model",
          lead.model,
          "--thinking",
          lead.effort,
          "--tools",
          "read,grep,find,ls",
          "--no-mcp",
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-context-files",
          "--no-approve",
        ],
        cwd: repo,
      }).pipe(
        Effect.timeout("2 minutes"),
        Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "timed out" })),
      );
      if (result.exitCode === 0 && result.stdout.trim().length > 0) {
        const auditPath = environment.path.join(
          environment.baseDir,
          "userdata",
          "post-merge-audit.md",
        );
        yield* fileSystem
          .writeFileString(
            auditPath,
            `# Post-Merge Optimization Audit (${label})\n\n${result.stdout.trim()}\n`,
          )
          .pipe(Effect.ignore);
        yield* logSourceInfo("wrote post-merge optimization audit", {
          repositoryPath: repo,
          label,
          auditPath,
          agent: repairAgentLabel(lead),
        });
      }
    },
    (effect) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.void,
        ),
      ),
  );

  // Fails with the merge still open, like mergeUpstream; callers abort it.
  const commitUpstreamMerge = Effect.fn("desktop.localSourceUpdates.commitUpstreamMerge")(
    function* (repo: string, target: string, label: string, agent: boolean) {
      const message = `chore(sync): merge ${label}`;
      const dispositions = yield* mergeUpstream(repo, target, label, message, agent);
      yield* reportProgress({ phase: "committing" });
      yield* runChecked({
        operation: "merge",
        command: "git",
        args: [
          "commit",
          "--no-verify",
          "--no-edit",
          "-m",
          mergeCommitMessage(message, dispositions),
        ],
        cwd: repo,
      });
      yield* logUpstreamFixOverlaps(repo, label);
      yield* verifyForkAddonsManifest(repo, label);
      yield* runPostMergeOptimizationAudit(repo, label);
    },
  );

  /** Skips `vp i` when pnpm-lock.yaml and workspace manifests match the last install stamp. */
  const ensureDependencies = Effect.fn("desktop.localSourceUpdates.ensureDependencies")(function* (
    repo: string,
    env: Readonly<Record<string, string>>,
  ) {
    const currentHash = yield* Effect.tryPromise({
      try: () => computeInstallHash(repo),
      catch: (cause) => makeError("build", "could not compute install hash", cause, repo),
    }).pipe(Effect.orElseSucceed(() => null));
    const hashPath = environment.path.join(repo, INSTALL_HASH_FILE);
    const modulesMarker = environment.path.join(repo, "node_modules", ".modules.yaml");
    if (currentHash !== null) {
      const [hasModules, cachedHash] = yield* Effect.all([
        fileSystem.exists(modulesMarker).pipe(Effect.orElseSucceed(() => false)),
        fileSystem.readFileString(hashPath).pipe(
          Effect.map((text) => text.trim()),
          Effect.orElseSucceed(() => ""),
        ),
      ]);
      if (hasModules && cachedHash === currentHash) {
        yield* logSourceInfo("skipped vp install; lockfile and workspace manifests unchanged", {
          repositoryPath: repo,
        });
        return;
      }
    }
    yield* runChecked({
      operation: "build",
      command: "vp",
      args: ["i"],
      cwd: repo,
      env,
    });
    const finalHash =
      (yield* Effect.tryPromise({
        try: () => computeInstallHash(repo),
        catch: (cause) => makeError("build", "could not compute install hash", cause, repo),
      }).pipe(Effect.orElseSucceed(() => null))) ?? currentHash;
    if (finalHash !== null) {
      yield* fileSystem.writeFileString(hashPath, `${finalHash}\n`).pipe(Effect.ignore);
    }
  });

  const syncAndBuild = Effect.gen(function* () {
    yield* requireIdleCheckout("build");
    yield* startRun;
    yield* loadLoginShellEnvironment();
    const inspection = yield* inspect;
    const repo = inspection.repositoryPath;
    // Update takes every upstream/main commit, as the sync button does, so one press merges and builds.
    const upstreamMain = (yield* gitMerge(repo, [
      "rev-parse",
      "--verify",
      "upstream/main^{commit}",
    ])).stdout.trim();
    const behindMain = Number(
      (yield* gitMerge(repo, ["rev-list", "--count", `HEAD..${upstreamMain}`])).stdout.trim(),
    );
    const merging = behindMain > 0;
    if (!merging) {
      const pendingBuild = yield* Ref.get(builtUpdateRef);
      if (pendingBuild && pendingBuild.commit === inspection.currentCommit) {
        return {
          ...pendingBuild,
          push: yield* pushFork(repo, true),
        } satisfies LocalSourceUpdateBuild;
      }
      // Sync already merged this nightly; it still needs building when the
      // running app predates it.
      if (
        environment.appVersion === inspection.upstreamVersion &&
        runsCheckedOutCommit(inspection)
      ) {
        return yield* makeError(
          "merge",
          `this build already runs upstream nightly ${inspection.upstreamTag}`,
          new Error("no upstream commits"),
          repo,
        );
      }
    }
    if (merging) {
      yield* commitUpstreamMerge(
        repo,
        upstreamMain,
        `upstream main ${upstreamMain.slice(0, 10)}`,
        true,
      ).pipe(
        Effect.catchCause((cause) =>
          abortMerge(repo).pipe(Effect.flatMap((leftovers) => failAfterCleanup(cause, leftovers))),
        ),
      );
    }
    const buildsDir = environment.path.join(environment.stateDir, SOURCE_UPDATE_BUILDS_DIR);
    // Forgets the pending build too, so install never points at a deleted bundle.
    const removeBuilds = Ref.set(builtUpdateRef, null).pipe(
      Effect.andThen(fileSystem.remove(buildsDir, { recursive: true, force: true })),
      Effect.ignore,
    );
    // Stashes tracked fixes and the files repair agents created.
    const restoreCheckout = stageAgentCreated(repo).pipe(
      Effect.andThen(
        runChecked({
          operation: "build",
          command: "git",
          args: ["stash", "push", "-m", "local source update: unbuilt fixes"],
          cwd: repo,
        }),
      ),
      Effect.mapError((error) =>
        makeError(
          "build",
          `cleanup failed; unbuilt edits could not be stashed and the checkout may still be dirty. Preserve or stash them by hand. ${error.detail}`,
          error,
          repo,
        ),
      ),
      Effect.andThen(
        gitMerge(repo, ["status", "--porcelain=v1", "--untracked-files=all"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ),
      Effect.uninterruptible,
    );
    // While <git-dir>/checkout-hold exists, the owner's session-end checkpoint hook and
    // repo-sync pulls skip this checkout, so neither commits the version stamp mid-build.
    const holdFile = environment.path.join(
      (yield* runChecked({
        operation: "build",
        command: "git",
        args: ["rev-parse", "--absolute-git-dir"],
        cwd: repo,
      })).stdout.trim(),
      "checkout-hold",
    );
    const acquireHold = fileSystem
      .writeFileString(holdFile, `${process.pid}\n`)
      .pipe(
        Effect.mapError((cause) =>
          makeError("build", `could not write checkout hold ${holdFile}`, cause, repo),
        ),
      );
    const releaseHold = fileSystem.remove(holdFile, { force: true }).pipe(Effect.ignore);
    const arch = environment.runtimeInfo.appArch;
    if (arch !== "arm64" && arch !== "x64") {
      return yield* makeError(
        "build",
        `unsupported desktop architecture ${arch}`,
        new Error("unsupported architecture"),
        repo,
      );
    }
    const timestamp = yield* Clock.currentTimeMillis;
    // A new build supersedes any earlier one that was never installed.
    yield* removeBuilds;
    const outputDir = environment.path.join(buildsDir, `${timestamp}-${process.pid}`);
    yield* fileSystem
      .makeDirectory(outputDir, { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          makeError("build", `could not create local build output ${outputDir}`, cause, repo),
        ),
      );
    // Fork add-on: keep build scratch with the pending app, outside system temporary storage.
    const scratchDir = environment.path.join(outputDir, "scratch");
    yield* fileSystem
      .makeDirectory(scratchDir, { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          makeError("build", `could not create build scratch ${scratchDir}`, cause, repo),
        ),
      );
    const scratchEnv = {
      TMPDIR: scratchDir,
      TMP: scratchDir,
      TEMP: scratchDir,
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    };

    const reportFormat = `If the fix removes or moves a line marked ${FORK_MARKER} (such as a fork import upstream now declares itself), end your final response with one fenced json block: {"dispositions":[{"path":"<HEAD path>","line":<HEAD line number>,"status":"moved"|"obsolete","destination":"<current path, moved only>","reason":"<one sentence>"}]}. Never fake markers.`;

    const runBuildRepairLoop = Effect.fn("desktop.localSourceUpdates.runBuildRepairLoop")(
      function* (
        command: (attempt: number) => Effect.Effect<CommandResult, LocalSourceUpdateError>,
        reports: Array<string>,
      ) {
        const earlierEdits = Effect.gen(function* () {
          return reports.length === 0
            ? "The checkout starts at HEAD, so a line's number before your edits is its HEAD line."
            : `Earlier repair passes already edited this checkout, so current line numbers can differ from HEAD; report HEAD line numbers, and list only lines this pass removes or moves. HEAD's ${FORK_MARKER} lines in the files edited so far:\n${yield* editedHeadMarkerListing(repo)}\n`;
        });
        let result = yield* command(0);
        // Upstream reshaped code the fork builds on. Fixing one error often exposes
        // the next, so repair repeats while each pass changes the failure.
        for (let pass = 1; result.exitCode !== 0; pass++) {
          const failure = trimOutput(result);
          reports.push(
            yield* runMergeAgent(
              repo,
              "build-repair",
              `The merged checkout no longer builds. Fix the code so it builds again. ${yield* earlierEdits} ${reportFormat} Build output (tail):\n${failure}`,
              undefined,
              failure.length,
            ),
          );
          result = yield* command(pass);
          if (result.exitCode === 0) break;
          const output = trimOutput(result);
          if (pass === MAX_BUILD_REPAIR_PASSES || output === failure) {
            return yield* makeError(
              "build",
              `command exited with code ${result.exitCode} after ${pass} repair ${pass === 1 ? "pass" : "passes"}${output ? `: ${output}` : ""}`,
              new Error(output),
              repo,
            );
          }
        }
      },
    );

    const commitBuildRepairs = Effect.fn("desktop.localSourceUpdates.commitBuildRepairs")(
      function* (markersBefore: ReadonlyMap<string, number>, reports: ReadonlyArray<string>) {
        const repairDispositions =
          reports.length === 0
            ? null
            : (() => {
                // Every pass reports HEAD lines, so a later report of the same line replaces an earlier one.
                const dispositions = new Map<string, ForkMarkerDisposition>();
                for (const entry of reports.flatMap(parseMarkerDispositions)) {
                  dispositions.set(`${entry.line}:${entry.path}`, entry);
                }
                return Array.from(dispositions.values());
              })();
        // Records agent fixes; the author comes from the repo config.
        // Hooks are skipped so the formatter does not rewrite upstream files.
        for (const path of yield* attributableUntrackedPaths(repo)) {
          yield* gitMerge(repo, ["--literal-pathspecs", "add", "--", path]);
        }
        yield* gitMerge(repo, ["add", "-u"]);
        // A build repair must not introduce marker loss; the merge's own was settled before it.
        const { after, changes, lost } = yield* findLostMarkers(repo, markersBefore);
        const originals = new Map<string, ReadonlySet<number>>();
        if (repairDispositions !== null) {
          yield* Effect.forEach(lost, (entry) =>
            headMarkerLines(repo, entry.path).pipe(
              Effect.map(({ lines }) => originals.set(entry.path, lines)),
            ),
          );
        }
        const finalAccounting = accountForMarkerLoss(
          repairDispositions ?? [],
          originals,
          markersBefore,
          after,
          lost,
          changes,
        );
        if (finalAccounting.unexplained.length > 0) {
          return yield* makeError(
            "build",
            `the build left unexplained ${FORK_MARKER} losses. Files: ${describeLostMarkers(finalAccounting.unexplained)}`,
          );
        }
        const fixed = yield* hasStagedChanges(repo);
        if (fixed) {
          yield* runChecked({
            operation: "merge",
            command: "git",
            args: [
              "commit",
              "--no-verify",
              "--no-edit",
              "-m",
              mergeCommitMessage(
                `${BUILD_FIX_SUBJECT}${inspection.upstreamTag}`,
                finalAccounting.accepted,
              ),
            ],
            cwd: repo,
          });
        }
        return fixed;
      },
    );

    const stampCompiledDistSha = Effect.fn("desktop.localSourceUpdates.stampCompiledDistSha")(
      function* (targetRepo: string, sha: string) {
        for (const distRelativePath of ["apps/web/dist", "apps/server/dist"] as const) {
          const distDir = environment.path.join(targetRepo, distRelativePath);
          const hasDistDir = yield* fileSystem
            .exists(distDir)
            .pipe(Effect.orElseSucceed(() => false));
          if (!hasDistDir) continue;
          const shaFile = environment.path.join(distDir, ".t3-dist-sha");
          yield* fileSystem
            .writeFileString(shaFile, `${sha}\n`)
            .pipe(
              Effect.catch((cause) =>
                logSourceWarning(`could not stamp ${distRelativePath}/.t3-dist-sha`, { cause }),
              ),
            );
        }
      },
    );

    // Pre-push fast compile gate: install deps (hash-gated), check dangling upstream names, and
    // verify `vp run build:desktop` (committing any repair) BEFORE pushing once so fleet hosts
    // never build a broken commit and can build in parallel with Mac's final artifact packaging.
    const prePushFixed = yield* Effect.gen(function* () {
      yield* acquireHold;
      const markersBeforeCompile = yield* countForkMarkers(repo, "HEAD");
      const prePushForkBuild = (yield* runChecked({
        operation: "build",
        command: "git",
        args: ["rev-parse", "HEAD"],
        cwd: repo,
      })).stdout
        .trim()
        .slice(0, 12);
      yield* ensureDependencies(repo, scratchEnv);
      const reports: Array<string> = [];
      yield* Effect.gen(function* () {
        // Fork add-on: Vite does not typecheck, so catch renamed exports, JSX props, and signature
        // mismatches in fork-touched files in one scoped `@effect/tsgo` pass before bundling.
        const forkedFiles = yield* listForkTouchedSourceFiles(repo).pipe(
          Effect.catchTags({
            LocalSourceUpdateError: (error) =>
              logSourceWarning("could not list fork-touched source files", {
                detail: error.detail,
              }).pipe(Effect.as([] as ReadonlyArray<string>)),
          }),
        );
        const tsgoDiagnostics = yield* runScopedTsgoCheck(repo, forkedFiles).pipe(
          Effect.catchTags({
            LocalSourceUpdateError: (error) =>
              logSourceWarning("skipped the scoped tsgo check", { detail: error.detail }).pipe(
                Effect.as(null),
              ),
          }),
        );
        if (tsgoDiagnostics !== null) {
          if (tsgoDiagnostics.length > 0) {
            const files = [...new Set(tsgoDiagnostics.map((entry) => entry.path))];
            yield* logSourceInfo("scoped tsgo check found type errors in fork-touched files", {
              count: tsgoDiagnostics.length,
              files,
            });
            const listing = tsgoDiagnostics
              .slice(0, SCOPED_TSGO_DIAGNOSTIC_LIMIT)
              .map((entry) => `${entry.path}:${entry.line}: ${entry.message}`)
              .join("\n");
            reports.push(
              yield* runMergeAgent(
                repo,
                "build-repair",
                `Scoped TypeScript typechecking (@effect/tsgo) found errors in fork-touched files after merging upstream. The desktop Vite bundle does not typecheck, so renamed exports, JSX props, or signature mismatches would fail at runtime. Fix every diagnostic below in one pass without modifying unrelated upstream files. The checkout starts at HEAD, so a line's number before your edits is its HEAD line. ${reportFormat} Diagnostics:\n${listing}`,
                undefined,
                listing.length,
              ),
            );
          }
        } else {
          // Fallback only when `@effect/tsgo` is absent or unavailable.
          const dangling = yield* findDanglingNames(repo, inspection.installedCommit).pipe(
            Effect.catchTags({
              LocalSourceUpdateError: (error) =>
                logSourceWarning("skipped the dangling-name scan", { detail: error.detail }).pipe(
                  Effect.as([]),
                ),
            }),
          );
          if (dangling.length > 0) {
            yield* logSourceInfo("fork code still uses names upstream deleted", {
              files: dangling.map((entry) => entry.path),
            });
            const listing = dangling
              .slice(0, DANGLING_NAME_FILE_LIMIT)
              .map((entry) => `${entry.path}: ${entry.names.join(", ")}`)
              .join("\n");
            reports.push(
              yield* runMergeAgent(
                repo,
                "build-repair",
                `Upstream deleted these names since the installed build, from the file listed or from every upstream file, yet the merged checkout still uses them there. The build does not typecheck, so a stale use fails only at runtime. Check each use: point stale ones at upstream's replacement, and leave a name the fork itself still defines. The checkout starts at HEAD, so a line's number before your edits is its HEAD line. ${reportFormat} Names by file:\n${listing}`,
              ),
            );
          }
        }
        yield* stampReleaseVersion(repo, inspection.upstreamVersion);
        yield* runBuildRepairLoop(
          () =>
            runCommand({
              operation: "build",
              command: "vp",
              args: ["run", "build:desktop"],
              cwd: repo,
              env: {
                ...scratchEnv,
                APP_VERSION: inspection.upstreamVersion,
                T3CODE_FORK_BUILD: prePushForkBuild,
                T3CODE_WEB_SOURCEMAP: "0",
              },
            }),
          reports,
        );
      }).pipe(Effect.ensuring(restoreReleaseVersion(repo)));
      const fixed = yield* commitBuildRepairs(markersBeforeCompile, reports);
      const compiledHeadSha = (yield* runChecked({
        operation: "build",
        command: "git",
        args: ["rev-parse", "HEAD"],
        cwd: repo,
      })).stdout.trim();
      yield* stampCompiledDistSha(repo, compiledHeadSha);
      return fixed;
    }).pipe(
      Effect.catchCause((cause) =>
        restoreCheckout.pipe(
          Effect.ensuring(removeBuilds),
          Effect.flatMap((leftovers) => failAfterCleanup(cause, leftovers)),
        ),
      ),
      Effect.ensuring(releaseHold),
    );

    // Push the verified-compiling commit once (outside checkout-hold) so fleet hosts build it in
    // parallel with Mac's final `dist:desktop:artifact` packaging.
    const verifiedPush = yield* pushFork(repo, true).pipe(Effect.onInterrupt(() => removeBuilds));

    const packaged = yield* Effect.gen(function* () {
      yield* acquireHold;
      const markersBeforePackage = yield* countForkMarkers(repo, "HEAD");
      const buildArgs = [
        "run",
        "dist:desktop:artifact",
        "--platform",
        "mac",
        "--target",
        "dir",
        "--arch",
        arch,
        "--build-version",
        inspection.upstreamVersion,
        "--output-dir",
        outputDir,
      ];
      // Fork add-on: every machine builds the same pushed commit for this explicit Update.
      const forkBuild = (yield* runChecked({
        operation: "build",
        command: "git",
        args: ["rev-parse", "HEAD"],
        cwd: repo,
      })).stdout
        .trim()
        .slice(0, 12);
      const reports: Array<string> = [];
      yield* Effect.gen(function* () {
        yield* stampReleaseVersion(repo, inspection.upstreamVersion);
        yield* runBuildRepairLoop(
          (attempt) =>
            runCommand({
              operation: "build",
              command: "vp",
              args: buildArgs,
              cwd: repo,
              env: {
                ...scratchEnv,
                T3CODE_FORK_BUILD: forkBuild,
                // Pre-push `vp run build:desktop` just compiled HEAD with APP_VERSION and
                // T3CODE_FORK_BUILD, so skip the duplicate compile unless HEAD changed or a
                // packaging repair pass edited sources.
                T3CODE_DESKTOP_SKIP_BUILD: !prePushFixed && attempt === 0 ? "true" : "false",
                T3CODE_FAST_LOCAL_PACKAGE: "1",
                T3CODE_STAMP_MIGRATIONS: "1",
                T3CODE_WEB_SOURCEMAP: "0",
              },
            }),
          reports,
        );
      }).pipe(Effect.ensuring(restoreReleaseVersion(repo)));
      const fixed = yield* commitBuildRepairs(markersBeforePackage, reports);
      if (fixed) {
        // Packaging committed a repair, moving HEAD. Rebuild and re-stamp cleanly against the
        // new HEAD so the bundle's commit hash, fork build stamp, and migrations all match.
        const repairedFullHead = (yield* runChecked({
          operation: "build",
          command: "git",
          args: ["rev-parse", "HEAD"],
          cwd: repo,
        })).stdout.trim();
        const repairedForkBuild = repairedFullHead.slice(0, 12);
        yield* fileSystem.remove(outputDir, { recursive: true, force: true }).pipe(Effect.ignore);
        yield* fileSystem
          .makeDirectory(scratchDir, { recursive: true })
          .pipe(
            Effect.mapError((cause) =>
              makeError("build", `could not recreate build scratch ${scratchDir}`, cause, repo),
            ),
          );
        yield* Effect.gen(function* () {
          yield* stampReleaseVersion(repo, inspection.upstreamVersion);
          yield* runChecked({
            operation: "build",
            command: "vp",
            args: buildArgs,
            cwd: repo,
            env: {
              ...scratchEnv,
              T3CODE_FORK_BUILD: repairedForkBuild,
              T3CODE_DESKTOP_SKIP_BUILD: "false",
              T3CODE_FAST_LOCAL_PACKAGE: "1",
              T3CODE_STAMP_MIGRATIONS: "1",
              T3CODE_WEB_SOURCEMAP: "0",
            },
          });
        }).pipe(Effect.ensuring(restoreReleaseVersion(repo)));
        yield* stampCompiledDistSha(repo, repairedFullHead);
      }
      const applicationBundlePath = yield* findAppBundle(outputDir);
      return { applicationBundlePath, fixed };
    }).pipe(
      // Preserve the original failure, adding any checkout leftovers after cleanup.
      Effect.catchCause((cause) =>
        restoreCheckout.pipe(
          Effect.ensuring(removeBuilds),
          Effect.flatMap((leftovers) => failAfterCleanup(cause, leftovers)),
        ),
      ),
      Effect.ensuring(releaseHold),
    );
    // Only push a second time if packaging itself required a rare packaging-only fix.
    const push = packaged.fixed ? yield* pushFork(repo, true) : verifiedPush;
    const builtHead = yield* runChecked({
      operation: "build",
      command: "git",
      args: ["rev-parse", "HEAD"],
      cwd: repo,
    });
    const build = {
      version: inspection.upstreamVersion,
      applicationBundlePath: packaged.applicationBundlePath,
      push,
      commit: builtHead.stdout.trim(),
    } satisfies LocalSourceUpdateBuild;
    yield* Ref.set(builtUpdateRef, build);
    return build;
  }).pipe(
    repositoryLock.withPermits(1),
    Effect.withSpan("desktop.localSourceUpdates.syncAndBuild"),
  );

  // The upstream commit the background sync could not merge cleanly.
  const autoSyncBlockedRef = yield* Ref.make<string | null>(null);

  // Merges upstream into the fork without building. The sync button (agent)
  // takes every upstream/main commit; the background sync takes only the
  // newest nightly, so the fork moves when upstream releases and the update
  // button then builds that release.
  const syncUpstream = Effect.fnUntraced(function* (agent: boolean) {
    yield* requireIdleCheckout("merge");
    yield* startRun;
    yield* loadLoginShellEnvironment();
    const inspection = yield* inspect;
    const repo = inspection.repositoryPath;
    const git = (args: ReadonlyArray<string>) =>
      runChecked({ operation: "merge", command: "git", args, cwd: repo });
    // inspect just fetched upstream/main and its nightly tags.
    const target = agent
      ? (yield* git(["rev-parse", "--verify", "upstream/main^{commit}"])).stdout.trim()
      : inspection.upstreamCommit;
    const behind = agent
      ? Number((yield* git(["rev-list", "--count", `HEAD..${target}`])).stdout.trim())
      : inspection.behind;
    if (behind === 0 || (!agent && (yield* Ref.get(autoSyncBlockedRef)) === target)) {
      return {
        merged: 0,
        upstreamTag: inspection.upstreamTag,
        push: null,
      } satisfies LocalSourceSyncResult;
    }
    const label = agent
      ? `upstream main ${target.slice(0, 10)}`
      : `upstream nightly ${inspection.upstreamTag}`;
    yield* commitUpstreamMerge(repo, target, label, agent).pipe(
      Effect.catchCause((cause) =>
        abortMerge(repo).pipe(
          Effect.tap(() => (agent ? Effect.void : Ref.set(autoSyncBlockedRef, target))),
          Effect.flatMap((leftovers) => failAfterCleanup(cause, leftovers)),
        ),
      ),
    );
    return {
      merged: behind,
      upstreamTag: inspection.upstreamTag,
      push: yield* pushFork(repo, false),
      skippedAgents: yield* Ref.get(skippedAgentsRef),
      rejectedTokens: yield* Ref.get(rejectedTokensRef),
    } satisfies LocalSourceSyncResult;
  }, repositoryLock.withPermits(1));

  const install = Effect.gen(function* () {
    const builtUpdate = yield* Ref.get(builtUpdateRef);
    if (!builtUpdate) {
      return yield* makeError("install", "no locally built application is waiting to be installed");
    }
    // A commit made after the build (a fix, a sync) would be silently left out.
    const head = repositoryPath
      ? yield* runCommand({
          operation: "install",
          command: "git",
          args: ["rev-parse", "HEAD"],
          cwd: repositoryPath,
        }).pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
          Effect.orElseSucceed(() => null),
        )
      : null;
    if (head && head !== builtUpdate.commit) {
      yield* Ref.set(builtUpdateRef, null);
      return yield* makeError(
        "install",
        `the checkout moved to ${head.slice(0, 12)} after this build of ${builtUpdate.commit?.slice(0, 12) ?? "an unrecorded commit"}; update again to build it`,
      );
    }
    const sourceApp = builtUpdate.applicationBundlePath;
    const targetApp = resolveMacApplicationBundlePath(
      process.execPath,
      environment.path.resolve,
      environment.path.dirname,
    );
    const helperPath = environment.path.join(environment.stateDir, LOCAL_UPDATE_HELPER_PATH);
    yield* fileSystem
      .makeDirectory(environment.stateDir, { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          makeError("install", "could not prepare the local update state directory", cause),
        ),
      );
    yield* fileSystem
      .writeFileString(helperPath, LOCAL_UPDATE_HELPER)
      .pipe(
        Effect.mapError((cause) =>
          makeError("install", "could not write the local replacement helper", cause),
        ),
      );
    // Without a local backend nothing opens, or migrates, this Mac's database.
    if ((yield* appSettings.get).localEnvironmentEnabled) {
      const recovery = yield* prepareDatabaseRecovery({
        stateDir: environment.stateDir,
        applicationBundlePath: sourceApp,
        previous: { version: environment.appVersion, commit: installedCommit ?? null },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.mapError((cause) => makeError("install", cause.message, cause)),
      );
      yield* logSourceInfo("checked the database before the update", { recovery });
    }
    const launchdLabel =
      (yield* readHostEnvironment(MAC_LAUNCHD_LABEL_ENV))?.trim() || DEFAULT_MAC_LAUNCHD_LABEL;
    yield* Effect.scoped(
      spawner
        .spawn(
          ChildProcess.make(
            "/bin/sh",
            [
              helperPath,
              sourceApp,
              targetApp,
              String(process.pid),
              environment.path.join(environment.stateDir, SOURCE_UPDATE_BUILDS_DIR),
              environment.stateDir,
              repositoryPath ?? "",
              launchdLabel,
            ],
            {
              cwd: environment.stateDir,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
              detached: true,
            },
          ),
        )
        .pipe(
          Effect.flatMap((child) => child.unref),
          Effect.asVoid,
        ),
    ).pipe(
      Effect.mapError((cause) =>
        makeError("install", "could not start the local replacement helper", cause),
      ),
    );
  }).pipe(Effect.withSpan("desktop.localSourceUpdates.install"));

  const recoveryLock = yield* Semaphore.make(1);

  return LocalSourceUpdates.of({
    enabled: Effect.succeed(enabled),
    repositoryPath: Option.fromNullishOr(repositoryPath),
    // Locked so a poll never inspects mid-merge.
    inspect: inspect.pipe(repositoryLock.withPermits(1)),
    syncAndBuild,
    install,
    withRecoveryLock: recoveryLock.withPermits(1),
    syncSource: syncUpstream(true).pipe(Effect.withSpan("desktop.localSourceUpdates.syncSource")),
    autoSyncSource: syncUpstream(false).pipe(
      Effect.withSpan("desktop.localSourceUpdates.autoSyncSource"),
    ),
    buildCommits: Stream.fromPubSub(buildCommits),
  });
});

export const layer = Layer.effect(LocalSourceUpdates, make);
