/**
 * Live host resource snapshot (cached 60s on demand, zero background polling) and
 * safe online SQLite compaction (`incremental_vacuum` + `wal_checkpoint(TRUNCATE)` + `optimize`).
 * Fork add-on: thread retention.
 *
 * @module host-health/HostResourcesService
 */
import * as NodeOS from "node:os";
import {
  FORK_HEALTH_WS_METHODS,
  ForkHealthError,
  type ForkCompactDatabaseResult,
  type ForkHostResourcesResult,
} from "@t3tools/contracts/forkExports";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { coldArchiveStats } from "../thread-retention/ColdArchive.ts";

const HOST_RESOURCES_CACHE_TTL_MS = 60_000;
const INCREMENTAL_VACUUM_PAGES_PER_STEP = 4096;
const INCREMENTAL_VACUUM_MAX_STEPS = 16;
const INCREMENTAL_VACUUM_STEP_REST = Duration.millis(15);
const FOUR_GIB_BYTES = 4 * 1024 ** 3;

interface CachedHostResources {
  readonly value: ForkHostResourcesResult;
  readonly expiresAtMs: number;
}

interface ActiveWorkersRow {
  readonly active_count: number;
}

// Shared per-database-path 60s cache so multiple clients/tabs avoid redundant disk walks.
const hostResourcesCache = new Map<string, CachedHostResources>();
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

export class HostResourcesService extends Context.Service<
  HostResourcesService,
  {
    readonly hostResources: Effect.Effect<ForkHostResourcesResult, ForkHealthError>;
    readonly compactDatabase: Effect.Effect<ForkCompactDatabaseResult, ForkHealthError>;
  }
>()("t3/host-health/HostResourcesService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;

  const statBytes = (filePath: string) =>
    fs.stat(filePath).pipe(
      Effect.map((info) => (info.type === "File" ? toNonNegativeInt(Number(info.size)) : 0)),
      Effect.orElseSucceed(() => 0),
    );

  const readDatabaseFileSizes = Effect.gen(function* () {
    // SQLite keeps the WAL beside the resolved file, not beside a symlink to it.
    const resolvedDbPath = yield* fs
      .realPath(config.dbPath)
      .pipe(Effect.orElseSucceed(() => config.dbPath));
    const [dbBytes, walBytes] = yield* Effect.all(
      [statBytes(resolvedDbPath), statBytes(`${resolvedDbPath}-wal`)],
      { concurrency: "unbounded" },
    );
    return { dbBytes, walBytes };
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

  const sampleHostResources = Effect.fn("HostResourcesService.sample")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const platform = yield* HostProcess.Platform;
    const [{ dbBytes, walBytes }, activeWorkers, coldArchive] = yield* Effect.all(
      [
        readDatabaseFileSizes,
        readActiveWorkers,
        Effect.sync(() => coldArchiveStats(config.stateDir)),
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
      dbBytes,
      walBytes,
      coldArchiveBytes: toNonNegativeInt(coldArchive.compressedBytes),
      coldArchiveFiles: toNonNegativeInt(coldArchive.files),
      activeWorkers,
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

  const runLiveCompaction = Effect.gen(function* () {
    const before = yield* readDatabaseFileSizes;
    const beforeBytes = before.dbBytes + before.walBytes;

    const autoVacuumRows = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed((): ReadonlyArray<{ readonly auto_vacuum: number }> => []),
    );
    const autoVacuum = autoVacuumRows[0]?.auto_vacuum ?? 0;

    let vacuumedPages = 0;
    let vacuumInterruptedByLock = false;
    if (autoVacuum === 2) {
      for (let step = 0; step < INCREMENTAL_VACUUM_MAX_STEPS; step += 1) {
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
            vacuumInterruptedByLock = true;
            return Effect.logWarning("Live incremental_vacuum step skipped", { cause }).pipe(
              Effect.as(-1),
            );
          }),
        );
        if (freed < 0) break;
        vacuumedPages += freed;
        if (freed < INCREMENTAL_VACUUM_PAGES_PER_STEP) break;
      }
    }

    const checkpointRows = yield* sql<{
      readonly busy: number;
      readonly log: number;
      readonly checkpointed: number;
    }>`PRAGMA wal_checkpoint(TRUNCATE)`.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Live wal_checkpoint(TRUNCATE) skipped", { cause }).pipe(
          Effect.as([] as ReadonlyArray<{ readonly busy: number }>),
        ),
      ),
    );
    const checkpointBusy = (checkpointRows[0]?.busy ?? 0) !== 0;

    yield* sql`PRAGMA optimize`.pipe(
      Effect.catch((cause) => Effect.logWarning("Live PRAGMA optimize skipped", { cause })),
    );

    // Ensure the next hostResources read reports fresh sizes immediately.
    hostResourcesCache.delete(config.dbPath);

    const after = yield* readDatabaseFileSizes;
    const afterBytes = after.dbBytes + after.walBytes;
    const freedBytes = Math.max(0, beforeBytes - afterBytes);

    const parts: Array<string> = [];
    if (freedBytes > 0) {
      parts.push(
        `Reclaimed ${formatByteSummary(freedBytes)} live (now ${formatByteSummary(afterBytes)}).`,
      );
    } else if (vacuumedPages > 0) {
      parts.push(
        `Freed ${vacuumedPages} pages and checkpointed WAL (now ${formatByteSummary(afterBytes)}).`,
      );
    } else {
      parts.push(`Checkpoint and optimize complete (now ${formatByteSummary(afterBytes)}).`);
    }
    if (checkpointBusy || vacuumInterruptedByLock) {
      parts.push("Some pages remained busy with active reads.");
    }
    if (after.dbBytes > FOUR_GIB_BYTES) {
      parts.push(
        autoVacuum !== 2
          ? "Database is still over 4 GB without incremental auto_vacuum; run offline `tjn-hosts compact` for a full VACUUM."
          : "Database is still over 4 GB; run offline `tjn-hosts compact` for a full VACUUM.",
      );
    }

    return {
      beforeBytes,
      afterBytes,
      freedBytes,
      message: parts.join(" "),
    } satisfies ForkCompactDatabaseResult;
  });

  const lock = yield* getCompactionLock(config.dbPath);
  const compactDatabase: HostResourcesService["Service"]["compactDatabase"] = lock
    .withPermits(1)(runLiveCompaction)
    .pipe(
      Effect.mapError(
        (cause) => new ForkHealthError({ message: `Database compaction failed: ${String(cause)}` }),
      ),
      Effect.withSpan("HostResourcesService.compactDatabase"),
    );

  return HostResourcesService.of({ hostResources, compactDatabase });
});

export const layer = Layer.effect(HostResourcesService, make);

export const makeHandlers = Effect.gen(function* () {
  const hostHealth = yield* HostResourcesService;
  return {
    [FORK_HEALTH_WS_METHODS.hostResources]: (_input: unknown) => hostHealth.hostResources,
    [FORK_HEALTH_WS_METHODS.compactDatabase]: (_input: unknown) => hostHealth.compactDatabase,
  };
}).pipe(Effect.provide(layer));
