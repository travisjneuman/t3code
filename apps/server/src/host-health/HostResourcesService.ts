/**
 * Live host resource snapshot (cached 60s on demand) and safe online SQLite compaction
 * (auto full VACUUM + INCREMENTAL upgrade when idle, plus bounded incremental_vacuum).
 * Fork add-on: thread retention.
 *
 * @module host-health/HostResourcesService
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import {
  FORK_HEALTH_WS_METHODS,
  ForkHealthError,
  type ForkCompactDatabaseResult,
  type ForkHostResourcesResult,
} from "@t3tools/contracts/forkExports";
import { resolveLaunchdLabel } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { fileSystemBlockSize } from "../fileSystemBlockSize.ts";
import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "../orchestration-v2/ProjectionStore.ts";
import { invalidateDatabaseLayoutCache } from "../persistence/forkDatabaseStorageHooks.ts";
import { forkParked } from "../serverActivation.ts";
import { coldArchiveStats } from "../thread-retention/ColdArchive.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const decodeDesktopSettingsLocalEnv = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({ localEnvironmentEnabled: Schema.optional(Schema.Boolean) }),
  ),
);

const HOST_RESOURCES_CACHE_TTL_MS = 60_000;
const INCREMENTAL_VACUUM_PAGES_PER_STEP = 4096;
const INCREMENTAL_VACUUM_MAX_STEPS = 64;
const INCREMENTAL_VACUUM_IDLE_CHECK_INTERVAL = 4;
const POST_SWEEP_INCREMENTAL_VACUUM_MAX_STEPS = 16;
const INCREMENTAL_VACUUM_STEP_REST = Duration.millis(15);
const FOUR_GIB_BYTES = 4 * GIB;
const FULL_VACUUM_DISK_HEADROOM_MULTIPLIER = 2.2;
const FULL_VACUUM_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const AUTO_COMPACT_INITIAL_DELAY = Duration.minutes(10);
const AUTO_COMPACT_INTERVAL = Duration.hours(6);
const AUTO_FULL_VACUUM_MIN_DB_NON_INCREMENTAL_BYTES = 256 * MIB;
const AUTO_FULL_VACUUM_MIN_FREELIST_BYTES = 512 * MIB;
const AUTO_FULL_VACUUM_MIN_FREELIST_PCT = 20;
const AUTO_FULL_VACUUM_PCT_MIN_FREELIST_BYTES = 128 * MIB;
const AUTO_FULL_VACUUM_LARGE_DB_MIN_FREELIST_BYTES = 256 * MIB;
const MANUAL_FULL_VACUUM_MIN_FREELIST_BYTES = 256 * MIB;
const AUTO_INCREMENTAL_MIN_FREELIST_BYTES = 64 * MIB;
const AUTO_INCREMENTAL_MIN_FREELIST_PCT = 5;
const AUTO_INCREMENTAL_MIN_WAL_BYTES = 64 * MIB;
const LAST_AUTO_FULL_VACUUM_METADATA_KEY = "fork.lastAutoFullVacuumAt";
const DESKTOP_SETTINGS_FILENAME = "desktop-settings.json";
const FTS5_SHADOW_TABLE_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config"] as const;
const CONTENTLESS_MESSAGE_SEARCH_TABLES = new Set([
  "orchestration_v2_message_search",
  "orchestration_v2_message_cjk_search",
]);

interface CachedHostResources {
  readonly value: ForkHostResourcesResult;
  readonly expiresAtMs: number;
}

interface CachedDetachedLaunchd {
  readonly value: boolean;
  readonly expiresAtMs: number;
}

interface ActiveWorkersRow {
  readonly active_count: number;
}

interface DatabaseVacuumMetrics {
  readonly resolvedDbPath: string;
  readonly dbBytes: number;
  readonly walBytes: number;
  readonly totalBytes: number;
  readonly autoVacuum: number;
  readonly pageSize: number;
  readonly pageCount: number;
  readonly freelistCount: number;
  readonly freelistBytes: number;
  readonly freelistPct: number;
}

// Shared per-database-path 60s cache so multiple clients/tabs avoid redundant disk walks.
const hostResourcesCache = new Map<string, CachedHostResources>();
const detachedLaunchdCache = new Map<string, CachedDetachedLaunchd>();
const compactionLocks = new Map<string, Semaphore.Semaphore>();

const getCompactionLock = Effect.fn("HostResourcesService.getCompactionLock")(function* (
  key: string,
): Effect.fn.Return<Semaphore.Semaphore> {
  const existing = compactionLocks.get(key);
  if (existing !== undefined) return existing;
  const created = yield* Semaphore.make(1);
  compactionLocks.set(key, created);
  return created;
});

function toNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function formatByteSummary(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const digits = value < 10 ? 2 : value < 100 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[index]}`;
}

function formatAutoVacuumMode(autoVacuum: number): string {
  if (autoVacuum === 2) return "INCREMENTAL";
  if (autoVacuum === 1) return "FULL";
  return "NONE";
}

function isRebuildableFts5VirtualTable(name: string, definitionSql: string): boolean {
  if (name.length === 0 || CONTENTLESS_MESSAGE_SEARCH_TABLES.has(name)) return false;
  const lowerName = name.toLowerCase();
  if (FTS5_SHADOW_TABLE_SUFFIXES.some((suffix) => lowerName.endsWith(suffix))) return false;
  if (!/^\s*create\s+virtual\s+table\b/i.test(definitionSql)) return false;
  if (!/\busing\s+fts5\b/i.test(definitionSql)) return false;
  // SQLite rejects VALUES('rebuild') on contentless FTS5 tables (content = '').
  if (/\bcontent\s*=\s*''/i.test(definitionSql)) return false;
  return true;
}

export class HostResourcesService extends Context.Service<
  HostResourcesService,
  {
    readonly hostResources: Effect.Effect<ForkHostResourcesResult, ForkHealthError>;
    readonly compactDatabase: Effect.Effect<ForkCompactDatabaseResult, ForkHealthError>;
    readonly autoCompactIfNeeded: Effect.Effect<ForkCompactDatabaseResult | null, ForkHealthError>;
    readonly reclaimIncrementalAfterSweep: Effect.Effect<void>;
  }
>()("t3/host-health/HostResourcesService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const statBytes = Effect.fn("HostResourcesService.statBytes")(function* (filePath: string) {
    return yield* fs.stat(filePath).pipe(
      Effect.map((info) => (info.type === "File" ? toNonNegativeInt(Number(info.size)) : 0)),
      Effect.orElseSucceed(() => 0),
    );
  });

  const readDatabaseFileSizes = Effect.gen(function* () {
    // SQLite keeps the WAL beside the resolved file, not beside a symlink to it.
    const resolvedDbPath = yield* fs
      .realPath(config.dbPath)
      .pipe(Effect.orElseSucceed(() => config.dbPath));
    const [dbBytes, walBytes] = yield* Effect.all(
      [statBytes(resolvedDbPath), statBytes(`${resolvedDbPath}-wal`)],
      { concurrency: "unbounded" },
    );
    return { resolvedDbPath, dbBytes, walBytes };
  });

  const readDatabaseVacuumMetrics: Effect.Effect<DatabaseVacuumMetrics> = Effect.gen(function* () {
    const [
      { resolvedDbPath, dbBytes, walBytes },
      autoVacuumRows,
      pageSizeRows,
      pageCountRows,
      freelistRows,
    ] = yield* Effect.all(
      [
        readDatabaseFileSizes,
        sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed((): ReadonlyArray<{ readonly auto_vacuum: number }> => []),
        ),
        sql<{ readonly page_size: number }>`PRAGMA page_size`.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed((): ReadonlyArray<{ readonly page_size: number }> => []),
        ),
        sql<{ readonly page_count: number }>`PRAGMA page_count`.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed((): ReadonlyArray<{ readonly page_count: number }> => []),
        ),
        sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed((): ReadonlyArray<{ readonly freelist_count: number }> => []),
        ),
      ],
      { concurrency: "unbounded" },
    );

    const autoVacuum = toNonNegativeInt(Number(autoVacuumRows[0]?.auto_vacuum ?? 0));
    const rawPageSize = toNonNegativeInt(Number(pageSizeRows[0]?.page_size ?? 0));
    const pageSize = rawPageSize > 0 ? rawPageSize : 4096;
    const pageCount = toNonNegativeInt(Number(pageCountRows[0]?.page_count ?? 0));
    const freelistCount = toNonNegativeInt(Number(freelistRows[0]?.freelist_count ?? 0));
    const freelistBytes = freelistCount * pageSize;
    const freelistPct = pageCount > 0 ? (freelistCount / pageCount) * 100 : 0;

    return {
      resolvedDbPath,
      dbBytes,
      walBytes,
      totalBytes: dbBytes + walBytes,
      autoVacuum,
      pageSize,
      pageCount,
      freelistCount,
      freelistBytes,
      freelistPct,
    };
  });

  const readActiveWorkers = sql<ActiveWorkersRow>`
    SELECT COUNT(*) AS active_count
    FROM orchestration_v2_projection_subagents
    WHERE status IN ('pending', 'running', 'waiting')
      AND json_extract(payload_json, '$.origin') = 'app_owned'
      AND json_type(payload_json, '$.remoteChild') IS NULL
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => toNonNegativeInt(Number(rows[0]?.active_count ?? 0))),
    Effect.orElseSucceed(() => 0),
  );

  // Fail closed on read errors so VACUUM or background compaction never preempts unknown work.
  const readActiveRunsForVacuum = sql<{ readonly n: number }>`
    SELECT COUNT(*) AS n
    FROM orchestration_v2_projection_runs
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => {
      const row = rows[0];
      return row === undefined ? 1 : toNonNegativeInt(Number(row.n));
    }),
    Effect.orElseSucceed(() => 1),
  );

  const readActiveWorkersForVacuum = sql<ActiveWorkersRow>`
    SELECT COUNT(*) AS active_count
    FROM orchestration_v2_projection_subagents
    WHERE status IN ('pending', 'running', 'waiting')
      AND json_extract(payload_json, '$.origin') = 'app_owned'
      AND json_type(payload_json, '$.remoteChild') IS NULL
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => {
      const row = rows[0];
      return row === undefined ? 1 : toNonNegativeInt(Number(row.active_count));
    }),
    Effect.orElseSucceed(() => 1),
  );

  const isServerIdleForVacuum = Effect.gen(function* () {
    const [activeRuns, activeWorkers] = yield* Effect.all(
      [readActiveRunsForVacuum, readActiveWorkersForVacuum],
      { concurrency: "unbounded" },
    );
    return activeRuns === 0 && activeWorkers === 0;
  });

  const hasDiskHeadroomForFullVacuum = Effect.fn(
    "HostResourcesService.hasDiskHeadroomForFullVacuum",
  )(function* (resolvedDbPath: string, dbBytes: number) {
    const dbDir = path.dirname(resolvedDbPath);
    const requiredBytes = Math.ceil(Math.max(0, dbBytes) * FULL_VACUUM_DISK_HEADROOM_MULTIPLIER);
    return yield* Effect.tryPromise({
      try: () => NodeFSP.statfs(dbDir),
      catch: (cause) => new ForkHealthError({ message: `statfs failed: ${String(cause)}` }),
    }).pipe(
      Effect.map((stats) => {
        const freeBytes = stats.bavail * fileSystemBlockSize(stats);
        return Number.isFinite(freeBytes) && freeBytes >= requiredBytes;
      }),
      Effect.orElseSucceed(() => false),
    );
  });

  const readLastAutoFullVacuumAtMs = sql<{ readonly last_sequence: number }>`
    SELECT last_sequence FROM orchestration_v2_projection_metadata
    WHERE projection_name = ${LAST_AUTO_FULL_VACUUM_METADATA_KEY}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => {
      const value = rows[0]?.last_sequence;
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
    }),
    Effect.orElseSucceed(() => 0),
  );

  const writeLastAutoFullVacuumAtMs = Effect.fn("HostResourcesService.writeLastAutoFullVacuumAtMs")(
    function* (epochMs: number) {
      const now = yield* DateTime.now;
      const safeEpochMs = toNonNegativeInt(epochMs);
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        )
        VALUES (
          ${LAST_AUTO_FULL_VACUUM_METADATA_KEY},
          ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
          ${safeEpochMs},
          ${DateTime.formatIso(now)}
        )
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to persist fork.lastAutoFullVacuumAt metadata", { cause }),
        ),
      );
    },
  );

  const rebuildFts5Tables = Effect.fn("HostResourcesService.rebuildFts5Tables")(function* () {
    // Contentless message search FTS5 tables reject VALUES('rebuild') and need transactional refill.
    yield* rebuildMessageSearch(sql).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Message search FTS5 rebuild after VACUUM failed", { cause }),
      ),
    );

    const ftsRows = yield* sql<{ readonly name: string; readonly sql: string | null }>`
      SELECT name, sql FROM sqlite_master
      WHERE type = 'table'
        AND sql IS NOT NULL
        AND lower(sql) LIKE '%fts5%'
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(
        (): ReadonlyArray<{ readonly name: string; readonly sql: string | null }> => [],
      ),
    );

    const rebuildTargets = ftsRows.filter(
      (row): row is { readonly name: string; readonly sql: string } =>
        typeof row.sql === "string" && isRebuildableFts5VirtualTable(row.name, row.sql),
    );

    for (const target of rebuildTargets) {
      const escaped = target.name.replaceAll('"', '""');
      yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* sql.reserve;
          yield* writer.executeUnprepared(
            `INSERT INTO "${escaped}"("${escaped}") VALUES('rebuild')`,
            [],
            undefined,
          );
        }),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Dynamic FTS5 table rebuild after VACUUM failed", {
            table: target.name,
            cause,
          }),
        ),
      );
    }
  });

  const runIncrementalVacuumSteps = Effect.fn("HostResourcesService.runIncrementalVacuumSteps")(
    function* (options: { readonly maxSteps: number; readonly abortIfBusy: boolean }) {
      let vacuumedPages = 0;
      let interruptedByLock = false;
      let abortedForActiveWork = false;
      for (let step = 0; step < options.maxSteps; step += 1) {
        if (options.abortIfBusy && step % INCREMENTAL_VACUUM_IDLE_CHECK_INTERVAL === 0) {
          if (!(yield* isServerIdleForVacuum)) {
            abortedForActiveWork = true;
            break;
          }
        }
        if (step > 0) {
          yield* Effect.sleep(INCREMENTAL_VACUUM_STEP_REST);
        }
        const freed = yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* sql.reserve;
            const rows = yield* writer.execute(
              `PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES_PER_STEP})`,
              [],
              undefined,
            );
            return rows.length;
          }),
        ).pipe(
          Effect.catch((cause) => {
            interruptedByLock = true;
            return Effect.logWarning("Live incremental_vacuum step skipped", { cause }).pipe(
              Effect.as(-1),
            );
          }),
        );
        if (freed < 0) break;
        vacuumedPages += freed;
        if (freed < INCREMENTAL_VACUUM_PAGES_PER_STEP) break;
      }
      return { vacuumedPages, interruptedByLock, abortedForActiveWork };
    },
  );

  const runWalCheckpoint = Effect.fn("HostResourcesService.runWalCheckpoint")(function* (
    mode: "TRUNCATE" | "PASSIVE",
  ) {
    const query =
      mode === "TRUNCATE"
        ? sql<{
            readonly busy: number;
            readonly log: number;
            readonly checkpointed: number;
          }>`PRAGMA wal_checkpoint(TRUNCATE)`
        : sql<{
            readonly busy: number;
            readonly log: number;
            readonly checkpointed: number;
          }>`PRAGMA wal_checkpoint(PASSIVE)`;
    const rows = yield* query.pipe(
      Effect.catch((cause) =>
        Effect.logWarning(`Live wal_checkpoint(${mode}) skipped`, { cause }).pipe(
          Effect.as([] as ReadonlyArray<{ readonly busy: number }>),
        ),
      ),
    );
    return (rows[0]?.busy ?? 0) !== 0;
  });

  const runOptimize = sql`PRAGMA optimize`.pipe(
    Effect.catch((cause) => Effect.logWarning("Live PRAGMA optimize skipped", { cause })),
  );

  const runIncrementalCompaction = Effect.fn("HostResourcesService.runIncrementalCompaction")(
    function* (options: {
      readonly autoVacuum: number;
      readonly beforeBytes: number;
      readonly maxSteps: number;
      readonly abortIfBusy: boolean;
      readonly fullVacuumSkipReason?: string;
    }) {
      const vacuum =
        options.autoVacuum === 2
          ? yield* runIncrementalVacuumSteps({
              maxSteps: options.maxSteps,
              abortIfBusy: options.abortIfBusy,
            })
          : { vacuumedPages: 0, interruptedByLock: false, abortedForActiveWork: false };

      const usePassiveCheckpoint =
        vacuum.abortedForActiveWork || (options.abortIfBusy && !(yield* isServerIdleForVacuum));
      const checkpointBusy = yield* runWalCheckpoint(usePassiveCheckpoint ? "PASSIVE" : "TRUNCATE");
      yield* runOptimize;

      // Ensure the next hostResources read reports fresh sizes immediately.
      hostResourcesCache.delete(config.dbPath);

      const after = yield* readDatabaseVacuumMetrics;
      const afterBytes = after.totalBytes;
      const freedBytes = Math.max(0, options.beforeBytes - afterBytes);
      const beforeLabel = formatByteSummary(options.beforeBytes);
      const afterLabel = formatByteSummary(afterBytes);
      const modeTag = `[auto_vacuum=${formatAutoVacuumMode(after.autoVacuum)}]`;

      const parts: Array<string> = [];
      if (freedBytes > 0) {
        parts.push(
          `Reclaimed ${formatByteSummary(freedBytes)} live (${beforeLabel} -> ${afterLabel}) ${modeTag}.`,
        );
      } else if (vacuum.vacuumedPages > 0) {
        parts.push(
          `Freed ${vacuum.vacuumedPages} pages and checkpointed WAL (${beforeLabel} -> ${afterLabel}) ${modeTag}.`,
        );
      } else {
        parts.push(
          `Checkpoint and optimize complete (${beforeLabel} -> ${afterLabel}) ${modeTag}.`,
        );
      }
      if (options.fullVacuumSkipReason !== undefined) {
        parts.push(options.fullVacuumSkipReason);
      }
      if (checkpointBusy || vacuum.interruptedByLock) {
        parts.push("Some pages remained busy with active reads.");
      }
      if (vacuum.abortedForActiveWork) {
        parts.push("Paused incremental reclaim because active work started.");
      }
      if (after.dbBytes > FOUR_GIB_BYTES && options.fullVacuumSkipReason === undefined) {
        if (after.autoVacuum !== 2) {
          parts.push(
            "Database is over 4 GB without incremental auto_vacuum; it will upgrade automatically once idle with sufficient disk space.",
          );
        } else if (after.freelistBytes >= MANUAL_FULL_VACUUM_MIN_FREELIST_BYTES) {
          parts.push(
            `Database still has ${formatByteSummary(after.freelistBytes)} reclaimable freelist; a full VACUUM will run automatically once idle with sufficient disk space.`,
          );
        } else {
          parts.push(
            "Database is already compacted (no reclaimable bloat); historical data auto-cold-archives when idle.",
          );
        }
      }

      return {
        vacuumedPages: vacuum.vacuumedPages,
        abortedForActiveWork: vacuum.abortedForActiveWork,
        summary: {
          beforeBytes: options.beforeBytes,
          afterBytes,
          freedBytes,
          message: parts.join(" "),
        } satisfies ForkCompactDatabaseResult,
      };
    },
  );

  // Must run ONLY while holding the compaction semaphore lock.
  const runFullVacuumAndUpgrade = Effect.fn("HostResourcesService.runFullVacuumAndUpgrade")(
    function* (reason: "auto" | "manual") {
      const before = yield* readDatabaseVacuumMetrics;
      if (!(yield* isServerIdleForVacuum)) return null;
      if (!(yield* hasDiskHeadroomForFullVacuum(before.resolvedDbPath, before.dbBytes))) {
        return null;
      }

      yield* Effect.logInfo("Starting online full VACUUM + INCREMENTAL upgrade", {
        reason,
        dbBytes: before.dbBytes,
        walBytes: before.walBytes,
        autoVacuum: before.autoVacuum,
        freelistBytes: before.freelistBytes,
        freelistPct: Number(before.freelistPct.toFixed(1)),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* sql.reserve;
          const prevCacheRows = yield* writer
            .execute("PRAGMA cache_size", [], undefined)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<Record<string, unknown>>));
          const prevCacheSize = Number(prevCacheRows[0]?.cache_size);
          yield* Effect.gen(function* () {
            // Spill VACUUM temp copy to disk instead of RAM (Sqlite.ts sets temp_store = MEMORY).
            yield* writer.executeUnprepared("PRAGMA temp_store = FILE", [], undefined);
            yield* writer.executeUnprepared("PRAGMA cache_size = -262144", [], undefined);
            yield* writer.executeUnprepared("PRAGMA auto_vacuum = INCREMENTAL", [], undefined);
            yield* writer.executeUnprepared("VACUUM", [], undefined);
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                yield* writer.executeUnprepared("PRAGMA temp_store = MEMORY", [], undefined).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("Failed to restore PRAGMA temp_store after VACUUM", {
                      cause,
                    }),
                  ),
                );
                if (Number.isSafeInteger(prevCacheSize) && prevCacheSize !== -262144) {
                  yield* writer
                    .executeUnprepared(`PRAGMA cache_size = ${prevCacheSize}`, [], undefined)
                    .pipe(
                      Effect.catch((cause) =>
                        Effect.logWarning("Failed to restore PRAGMA cache_size after VACUUM", {
                          cause,
                        }),
                      ),
                    );
                }
              }),
            ),
          );
        }),
      );

      // Rebuild FTS5 indexes outside sql.reserve so transactional refills cannot deadlock.
      yield* rebuildFts5Tables();
      yield* runIncrementalVacuumSteps({
        maxSteps: POST_SWEEP_INCREMENTAL_VACUUM_MAX_STEPS,
        abortIfBusy: false,
      });
      yield* runWalCheckpoint("TRUNCATE");
      yield* runOptimize;

      const completedAtMs = yield* Clock.currentTimeMillis;
      yield* writeLastAutoFullVacuumAtMs(completedAtMs);
      hostResourcesCache.delete(config.dbPath);
      invalidateDatabaseLayoutCache();

      const after = yield* readDatabaseVacuumMetrics;
      const beforeBytes = before.totalBytes;
      const afterBytes = after.totalBytes;
      const freedBytes = Math.max(0, beforeBytes - afterBytes);

      yield* Effect.logInfo("Completed online full VACUUM + INCREMENTAL upgrade", {
        reason,
        beforeBytes,
        afterBytes,
        freedBytes,
        autoVacuumAfter: after.autoVacuum,
        freelistBytesAfter: after.freelistBytes,
      });

      const beforeLabel = formatByteSummary(beforeBytes);
      const afterLabel = formatByteSummary(afterBytes);
      const modeTag = `[auto_vacuum=${formatAutoVacuumMode(after.autoVacuum)}]`;
      const message =
        freedBytes > 0
          ? `Reclaimed ${formatByteSummary(freedBytes)} via full VACUUM (${beforeLabel} -> ${afterLabel}) ${modeTag}.`
          : `Full VACUUM complete (${beforeLabel} -> ${afterLabel}) ${modeTag}.`;

      return {
        beforeBytes,
        afterBytes,
        freedBytes,
        message,
      } satisfies ForkCompactDatabaseResult;
    },
  );

  const detectDetachedLaunchd = Effect.fn("HostResourcesService.detectDetachedLaunchd")(function* (
    platform: string,
    nowMs: number,
  ) {
    if (platform !== "darwin") return false;
    const env = yield* HostProcess.Environment;
    const launchdLabel = resolveLaunchdLabel(env);
    const cacheKey = `${config.stateDir}\0${launchdLabel}`;
    const cached = detachedLaunchdCache.get(cacheKey);
    if (cached !== undefined && nowMs < cached.expiresAtMs) {
      return cached.value;
    }

    const plistPath = path.join(
      NodeOS.homedir(),
      "Library",
      "LaunchAgents",
      `${launchdLabel}.plist`,
    );
    const desktopSettingsPath = path.join(config.stateDir, DESKTOP_SETTINGS_FILENAME);
    const [plistExists, rawSettings] = yield* Effect.all(
      [
        fs.stat(plistPath).pipe(
          Effect.map((info) => info.type === "File"),
          Effect.orElseSucceed(() => false),
        ),
        fs.readFileString(desktopSettingsPath).pipe(Effect.orElseSucceed(() => null)),
      ],
      { concurrency: "unbounded" },
    );

    let localEnvDisabled = false;
    if (plistExists && rawSettings !== null) {
      const parsed = decodeDesktopSettingsLocalEnv(rawSettings);
      localEnvDisabled = Option.isSome(parsed) && parsed.value.localEnvironmentEnabled === false;
    }

    const active = plistExists && localEnvDisabled;
    detachedLaunchdCache.set(cacheKey, {
      value: active,
      expiresAtMs: nowMs + HOST_RESOURCES_CACHE_TTL_MS,
    });
    return active;
  });

  const sampleHostResources = Effect.fn("HostResourcesService.sample")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const platform = yield* HostProcess.Platform;
    const [dbMetrics, activeWorkers, coldArchive, detachedLaunchd] = yield* Effect.all(
      [
        readDatabaseVacuumMetrics,
        readActiveWorkers,
        Effect.promise(() => coldArchiveStats(config.stateDir, nowMs)),
        detectDetachedLaunchd(platform, nowMs),
      ],
      { concurrency: "unbounded" },
    );

    const rawLoad = NodeOS.loadavg()[0] ?? 0;
    const load1m = Number.isFinite(rawLoad) && rawLoad > 0 ? Number(rawLoad.toFixed(2)) : 0;
    const cpuCores = toNonNegativeInt(
      typeof NodeOS.availableParallelism === "function"
        ? NodeOS.availableParallelism()
        : NodeOS.cpus().length,
    );

    const snapshot: ForkHostResourcesResult = {
      hostname: NodeOS.hostname(),
      platform,
      cpuCores,
      load1m,
      rssBytes: toNonNegativeInt(process.memoryUsage().rss),
      freeMemBytes: toNonNegativeInt(NodeOS.freemem()),
      totalMemBytes: toNonNegativeInt(NodeOS.totalmem()),
      dbBytes: dbMetrics.dbBytes,
      walBytes: dbMetrics.walBytes,
      freelistBytes: dbMetrics.freelistBytes,
      autoVacuum: dbMetrics.autoVacuum,
      coldArchiveBytes: toNonNegativeInt(coldArchive.compressedBytes),
      coldArchiveFiles: toNonNegativeInt(coldArchive.files),
      activeWorkers,
      ...(detachedLaunchd ? { detachedLaunchd: true } : {}),
      sampledAt: DateTime.formatIso(now),
    };

    hostResourcesCache.set(config.dbPath, {
      value: snapshot,
      expiresAtMs: nowMs + HOST_RESOURCES_CACHE_TTL_MS,
    });
    return snapshot;
  });

  const hostResources: HostResourcesService["Service"]["hostResources"] = Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const cached = hostResourcesCache.get(config.dbPath);
    if (cached !== undefined && nowMs < cached.expiresAtMs) {
      return cached.value;
    }
    return yield* sampleHostResources();
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ForkHealthError({ message: `Host resources could not be read: ${String(cause)}` }),
    ),
    Effect.withSpan("HostResourcesService.hostResources"),
  );

  const runManualCompaction = Effect.gen(function* () {
    const metrics = yield* readDatabaseVacuumMetrics;
    const wantsFullVacuum =
      metrics.autoVacuum !== 2 || metrics.freelistBytes >= MANUAL_FULL_VACUUM_MIN_FREELIST_BYTES;
    let fullVacuumSkipReason: string | undefined;

    if (wantsFullVacuum) {
      const idle = yield* isServerIdleForVacuum;
      const hasHeadroom = yield* hasDiskHeadroomForFullVacuum(
        metrics.resolvedDbPath,
        metrics.dbBytes,
      );
      if (idle && hasHeadroom) {
        const vacuumResult = yield* runFullVacuumAndUpgrade("manual");
        if (vacuumResult !== null) return vacuumResult;
        fullVacuumSkipReason =
          "Skipped full VACUUM because server activity or disk headroom changed before starting.";
      } else if (!idle && !hasHeadroom) {
        fullVacuumSkipReason =
          "Skipped full VACUUM because runs/workers are active and free disk space is below 2.2x DB size.";
      } else if (!idle) {
        fullVacuumSkipReason = "Skipped full VACUUM because runs or subagent workers are active.";
      } else {
        fullVacuumSkipReason = "Skipped full VACUUM because free disk space is below 2.2x DB size.";
      }
    }

    const result = yield* runIncrementalCompaction({
      autoVacuum: metrics.autoVacuum,
      beforeBytes: metrics.totalBytes,
      maxSteps: INCREMENTAL_VACUUM_MAX_STEPS,
      abortIfBusy: false,
      ...(fullVacuumSkipReason === undefined ? {} : { fullVacuumSkipReason }),
    });
    return result.summary;
  });

  const runAutoCompaction = Effect.gen(function* () {
    const metrics = yield* readDatabaseVacuumMetrics;
    const needsFullVacuum =
      (metrics.autoVacuum !== 2 &&
        metrics.dbBytes >= AUTO_FULL_VACUUM_MIN_DB_NON_INCREMENTAL_BYTES) ||
      metrics.freelistBytes >= AUTO_FULL_VACUUM_MIN_FREELIST_BYTES ||
      (metrics.freelistPct >= AUTO_FULL_VACUUM_MIN_FREELIST_PCT &&
        metrics.freelistBytes >= AUTO_FULL_VACUUM_PCT_MIN_FREELIST_BYTES) ||
      (metrics.dbBytes >= FOUR_GIB_BYTES &&
        metrics.freelistBytes >= AUTO_FULL_VACUUM_LARGE_DB_MIN_FREELIST_BYTES);

    if (needsFullVacuum && (yield* isServerIdleForVacuum)) {
      const [lastFullVacuumAtMs, nowMs] = yield* Effect.all([
        readLastAutoFullVacuumAtMs,
        Clock.currentTimeMillis,
      ]);
      const cooldownElapsed =
        lastFullVacuumAtMs === 0 || nowMs - lastFullVacuumAtMs >= FULL_VACUUM_COOLDOWN_MS;
      if (
        cooldownElapsed &&
        (yield* hasDiskHeadroomForFullVacuum(metrics.resolvedDbPath, metrics.dbBytes))
      ) {
        const vacuumResult = yield* runFullVacuumAndUpgrade("auto");
        if (vacuumResult !== null) return vacuumResult;
      }
    }

    const needsIncremental =
      (metrics.autoVacuum === 2 &&
        (metrics.freelistBytes >= AUTO_INCREMENTAL_MIN_FREELIST_BYTES ||
          metrics.freelistPct >= AUTO_INCREMENTAL_MIN_FREELIST_PCT)) ||
      metrics.walBytes >= AUTO_INCREMENTAL_MIN_WAL_BYTES;

    if (!needsIncremental) return null;

    const result = yield* runIncrementalCompaction({
      autoVacuum: metrics.autoVacuum,
      beforeBytes: metrics.totalBytes,
      maxSteps: INCREMENTAL_VACUUM_MAX_STEPS,
      abortIfBusy: true,
    });
    if (
      result.summary.freedBytes > 0 ||
      result.vacuumedPages > 0 ||
      metrics.walBytes >= AUTO_INCREMENTAL_MIN_WAL_BYTES
    ) {
      yield* Effect.logInfo("Background online database compaction complete", {
        beforeBytes: result.summary.beforeBytes,
        afterBytes: result.summary.afterBytes,
        freedBytes: result.summary.freedBytes,
        vacuumedPages: result.vacuumedPages,
        abortedForActiveWork: result.abortedForActiveWork,
      });
    }
    return result.summary;
  });

  const runPostSweepReclaim = Effect.gen(function* () {
    const autoVacuumRows = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed((): ReadonlyArray<{ readonly auto_vacuum: number }> => []),
    );
    const autoVacuum = toNonNegativeInt(Number(autoVacuumRows[0]?.auto_vacuum ?? 0));
    if (autoVacuum === 2 && (yield* isServerIdleForVacuum)) {
      const vacuum = yield* runIncrementalVacuumSteps({
        maxSteps: POST_SWEEP_INCREMENTAL_VACUUM_MAX_STEPS,
        abortIfBusy: true,
      });
      if (vacuum.vacuumedPages > 0) {
        hostResourcesCache.delete(config.dbPath);
      }
    }
    yield* runWalCheckpoint("PASSIVE");
  });

  const lock = yield* getCompactionLock(config.dbPath);
  const compactDatabase: HostResourcesService["Service"]["compactDatabase"] = lock
    .withPermits(1)(runManualCompaction)
    .pipe(
      Effect.mapError(
        (cause) => new ForkHealthError({ message: `Database compaction failed: ${String(cause)}` }),
      ),
      Effect.withSpan("HostResourcesService.compactDatabase"),
    );

  const autoCompactIfNeeded: HostResourcesService["Service"]["autoCompactIfNeeded"] = lock
    .withPermits(1)(runAutoCompaction)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ForkHealthError({
            message: `Background database compaction failed: ${String(cause)}`,
          }),
      ),
      Effect.withSpan("HostResourcesService.autoCompactIfNeeded"),
    );

  const reclaimIncrementalAfterSweep: HostResourcesService["Service"]["reclaimIncrementalAfterSweep"] =
    lock
      .withPermits(1)(runPostSweepReclaim)
      .pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("Post-retention incremental reclaim skipped", {
              cause: Cause.pretty(cause),
            }),
        ),
        Effect.withSpan("HostResourcesService.reclaimIncrementalAfterSweep"),
      );

  return HostResourcesService.of({
    hostResources,
    compactDatabase,
    autoCompactIfNeeded,
    reclaimIncrementalAfterSweep,
  });
});

export const layer = Layer.effect(HostResourcesService, make);

export const autoCompactBackgroundLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const hostHealth = yield* HostResourcesService;
    const tick = hostHealth.autoCompactIfNeeded.pipe(
      Effect.asVoid,
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Background database auto-compaction failed", {
            cause: Cause.pretty(cause),
          }),
      ),
    );
    yield* forkParked(
      Effect.sleep(AUTO_COMPACT_INITIAL_DELAY).pipe(
        Effect.andThen(tick.pipe(Effect.repeat(Schedule.spaced(AUTO_COMPACT_INTERVAL)))),
      ),
    );
  }),
).pipe(Layer.provide(layer));

export const makeHandlers = Effect.gen(function* () {
  const hostHealth = yield* HostResourcesService;
  return {
    [FORK_HEALTH_WS_METHODS.hostResources]: (_input: unknown) => hostHealth.hostResources,
    [FORK_HEALTH_WS_METHODS.compactDatabase]: (_input: unknown) => hostHealth.compactDatabase,
  };
}).pipe(Effect.provide(layer));
