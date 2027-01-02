/**
 * Fork add-on(serve-efficiency): idle DB fingerprint polling gate, Settings storage
 * subscriber tracking, and unconditional lossless finished-step-node compaction
 * extracted from `DatabaseStorage.ts`.
 *
 * @module persistence/forkDatabaseStorageHooks
 */
import type { DatabaseStorageStatus } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import { makeStepRetention } from "../orchestration-v2/StepRetention.ts";
import { forkParked } from "../serverActivation.ts";
import type * as ServerSettings from "../serverSettings.ts";

const LARGE_FREELIST_RAMP_BYTES = 100 * 1024 * 1024;
const IDLE_RAMP_MIN_BATCH_SIZE = 64;
const IDLE_RAMP_MAX_BATCH_SIZE = 512;
const IDLE_RAMP_TARGET_MS = 12;
const IDLE_LARGE_PASS_PAGES = 16_384;
const ACTIVE_TURNS_CHECK_INTERVAL_NANOS = 2_000_000_000n;

let databaseLayoutGeneration = 0;

/**
 * Bumps the cached SQLite layout generation after an online VACUUM + `auto_vacuum = INCREMENTAL`
 * upgrade so `DatabaseStorage.readLayout` re-reads `PRAGMA auto_vacuum` without a server restart.
 */
export function invalidateDatabaseLayoutCache(): void {
  databaseLayoutGeneration += 1;
}

export function getDatabaseLayoutGeneration(): number {
  return databaseLayoutGeneration;
}

export function makeDatabaseStorageHooks(deps: {
  readonly sql: SqlClient.SqlClient;
  readonly fs: FileSystem.FileSystem;
  readonly dbPath: string;
  readonly walPath: string;
}) {
  const { sql, fs, dbPath, walPath } = deps;
  const stepRetention = makeStepRetention(sql);

  let activeStatusSubscribers = 0;
  let hasPendingFreePages = true;
  let lastDbFingerprint: string | null | undefined;
  let lastCleanStepNodeMaxRowId: number | undefined;

  // Fail closed on read errors so idle batch ramping never competes with active turns.
  const hasActiveTurns = sql<{ readonly active: number }>`
    SELECT 1 AS active
    FROM orchestration_v2_projection_runs
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    LIMIT 1
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => true),
  );

  // Ramps incremental vacuum batch size to 64–512 pages when idle on >100 MiB freelists,
  // while keeping batchSize pinned to minBatchSize (4) whenever active turns are running.
  const beginReclaimPass = Effect.fnUntraced(function* (input: {
    readonly freeBytes: number;
    readonly backlog: boolean;
    readonly minBatchSize: number;
    readonly maxBatchSize: number;
    readonly targetMs: number;
    readonly defaultPassPages: number;
  }) {
    let activeTurnsCheckedAt: bigint | undefined;
    let activeTurns = false;
    const isIdle = Effect.fnUntraced(function* (nowNanos: bigint) {
      if (
        activeTurnsCheckedAt === undefined ||
        nowNanos - activeTurnsCheckedAt >= ACTIVE_TURNS_CHECK_INTERVAL_NANOS
      ) {
        activeTurns = yield* hasActiveTurns;
        activeTurnsCheckedAt = nowNanos;
      }
      return !activeTurns;
    });

    const largeFreelist = input.freeBytes >= LARGE_FREELIST_RAMP_BYTES;
    const initiallyIdle = largeFreelist ? yield* isIdle(yield* Clock.monotonicTimeNanos) : false;
    const initialBatchSize =
      largeFreelist && initiallyIdle ? IDLE_RAMP_MIN_BATCH_SIZE : input.minBatchSize;
    const passPages =
      largeFreelist && initiallyIdle
        ? Math.max(input.defaultPassPages, IDLE_LARGE_PASS_PAGES)
        : input.defaultPassPages;

    const nextBatchSize = Effect.fnUntraced(function* (
      currentBatchSize: number,
      heldMs: number,
      remainingFreeBytes: number,
      nowNanos: bigint,
    ) {
      if (remainingFreeBytes >= LARGE_FREELIST_RAMP_BYTES) {
        if (!(yield* isIdle(nowNanos))) return input.minBatchSize;
        if (currentBatchSize < IDLE_RAMP_MIN_BATCH_SIZE) {
          return heldMs <= IDLE_RAMP_TARGET_MS ? IDLE_RAMP_MIN_BATCH_SIZE : input.minBatchSize;
        }
        if (heldMs < IDLE_RAMP_TARGET_MS / 2) {
          return Math.min(IDLE_RAMP_MAX_BATCH_SIZE, currentBatchSize * 2);
        }
        if (heldMs > IDLE_RAMP_TARGET_MS * 4) {
          return Math.max(input.minBatchSize, Math.floor(currentBatchSize / 2));
        }
        if (heldMs > IDLE_RAMP_TARGET_MS) {
          return Math.max(IDLE_RAMP_MIN_BATCH_SIZE, Math.floor(currentBatchSize / 2));
        }
        return currentBatchSize;
      }
      if (!input.backlog && heldMs < input.targetMs / 2) {
        return Math.min(input.maxBatchSize, currentBatchSize * 2);
      }
      if (heldMs > input.targetMs) {
        return Math.max(input.minBatchSize, Math.floor(currentBatchSize / 2));
      }
      return Math.min(input.maxBatchSize, currentBatchSize);
    });

    return { initialBatchSize, passPages, nextBatchSize };
  });

  // Skip the 6h deleteStepNodes sweep in ~0ms when no duplicate finished step nodes exist.
  const hasCandidateStepNodes = Effect.gen(function* () {
    const maxRows = yield* sql<{ readonly max_rowid: number }>`
      SELECT COALESCE(MAX(rowid), 0) AS max_rowid
      FROM orchestration_v2_projection_nodes
    `.pipe(NodeSqliteClient.readOnly);
    const maxRowId = maxRows[0]?.max_rowid ?? 0;
    if (maxRowId === 0) {
      lastCleanStepNodeMaxRowId = 0;
      return false;
    }
    if (lastCleanStepNodeMaxRowId !== undefined) {
      if (maxRowId <= lastCleanStepNodeMaxRowId) return false;
      const newer = yield* sql<{ readonly found: number }>`
        SELECT 1 AS found
        FROM orchestration_v2_projection_nodes
        WHERE rowid > ${lastCleanStepNodeMaxRowId}
          AND kind IN ('tool_call', 'assistant_message', 'reasoning')
        LIMIT 1
      `.pipe(NodeSqliteClient.readOnly);
      if (newer.length === 0) {
        lastCleanStepNodeMaxRowId = maxRowId;
        return false;
      }
      lastCleanStepNodeMaxRowId = undefined;
      return true;
    }
    const finished = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found
      FROM orchestration_v2_projection_nodes
      WHERE kind IN ('tool_call', 'assistant_message', 'reasoning')
        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    if (finished.length > 0) return true;
    const live = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found
      FROM orchestration_v2_projection_nodes
        INDEXED BY orchestration_v2_projection_nodes_live_idx
      WHERE status IN ('pending', 'starting', 'running', 'waiting')
        AND kind IN ('tool_call', 'assistant_message', 'reasoning')
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    if (live.length === 0) lastCleanStepNodeMaxRowId = maxRowId;
    return false;
  }).pipe(Effect.orElseSucceed(() => true));

  const readDbFingerprint = Effect.gen(function* () {
    const dbInfo = yield* fs.stat(dbPath).pipe(Effect.orElseSucceed(() => null));
    if (dbInfo === null) return null;
    const walInfo = yield* fs.stat(walPath).pipe(Effect.orElseSucceed(() => null));
    const dbMtime = Option.getOrElse(
      Option.map(dbInfo.mtime, (date) => date.getTime()),
      () => -1,
    );
    const walSize = walInfo === null ? -1 : Number(walInfo.size);
    const walMtime =
      walInfo === null
        ? -1
        : Option.getOrElse(
            Option.map(walInfo.mtime, (date) => date.getTime()),
            () => -1,
          );
    return `${Number(dbInfo.size)}:${dbMtime}:${walSize}:${walMtime}`;
  });

  const checkDbChanged = Effect.gen(function* () {
    const next = yield* readDbFingerprint;
    if (next === null) return true;
    const changed = lastDbFingerprint !== next;
    lastDbFingerprint = next;
    return changed;
  });

  const afterReclaimPass = Effect.fnUntraced(function* (free: number, reclaimed: number) {
    hasPendingFreePages = free > reclaimed;
    if (reclaimed > 0) {
      lastDbFingerprint = yield* readDbFingerprint;
    }
  });

  const startMaintenanceAndStatus = Effect.fnUntraced(function* <E1>(input: {
    readonly maintenance: ProjectionMaintenance.ProjectionMaintenanceV2["Service"];
    readonly settings: ServerSettings.ServerSettingsService["Service"];
    readonly readPages: Effect.Effect<
      {
        readonly databaseBytes: number;
        readonly reclaimableBytes: number;
        readonly incrementalVacuum: boolean;
      },
      E1
    >;
    readonly compactedAtPath: string;
    readonly firstCompactionDelay: Duration.Duration;
    readonly compactionInterval: Duration.Duration;
    readonly minBytesToPruneSteps: number;
    readonly noStepsPruned: {
      readonly deletedStepCount: number;
      readonly expiredOutputCount: number;
      readonly deletedNodeCount: number;
    };
    readonly reclaimWhenDue: Effect.Effect<void>;
    readonly publishStatus: Effect.Effect<void>;
    readonly statusRef: SubscriptionRef.SubscriptionRef<DatabaseStorageStatus | null>;
  }) {
    const compact = Effect.gen(function* () {
      let sliceStarted = yield* Clock.monotonicTimeNanos;
      const betweenPages = Effect.gen(function* () {
        const elapsed = (yield* Clock.monotonicTimeNanos) - sliceStarted;
        if (elapsed < 25_000_000n) return;
        // Keep background maintenance at 10% duty, including pages that exceed the budget.
        yield* Effect.sleep((Number(elapsed) / 1_000_000) * 9);
        sliceStarted = yield* Clock.monotonicTimeNanos;
      });
      const events = yield* input.maintenance.pruneEventStore(betweenPages);
      const { databaseBytes, reclaimableBytes } = yield* input.readPages;
      // Prune lossless finished step nodes unconditionally, independent of deleteOldToolCalls
      // and the 1 GiB threshold.
      let prunedAllSteps = false;
      const prunedSteps = yield* Effect.scoped(
        Effect.gen(function* () {
          // Subscribed before the read, so a change between the two is not missed.
          const changes = yield* input.settings.subscribeChanges;
          const { deleteOldToolCalls } = yield* input.settings.getSettings;
          if (
            !deleteOldToolCalls ||
            databaseBytes - reclaimableBytes < input.minBytesToPruneSteps
          ) {
            return input.noStepsPruned;
          }
          // A pass can take hours at this pace, so turning the setting off ends it.
          return yield* input.maintenance.pruneSteps({ betweenPages }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                prunedAllSteps = true;
              }),
            ),
            Effect.raceFirst(
              changes.pipe(
                Stream.filter((next) => !next.deleteOldToolCalls),
                Stream.concat(Stream.never),
                Stream.runHead,
                Effect.as(input.noStepsPruned),
              ),
            ),
          );
        }),
      );
      const steps = prunedAllSteps
        ? prunedSteps
        : {
            ...prunedSteps,
            deletedNodeCount:
              prunedSteps.deletedNodeCount +
              ((yield* hasCandidateStepNodes)
                ? yield* stepRetention.deleteStepNodes(betweenPages)
                : 0),
          };
      hasPendingFreePages = true;
      const result = { ...events, ...steps };
      const completedAt = yield* Clock.currentTimeMillis;
      yield* fs.writeFileString(input.compactedAtPath, String(completedAt)).pipe(Effect.ignore);
      if (
        result.deletedEventCount > 0 ||
        result.deletedReceiptCount > 0 ||
        result.purgedRowCount > 0 ||
        result.deletedStepCount > 0 ||
        result.expiredOutputCount > 0 ||
        result.deletedNodeCount > 0
      ) {
        yield* Effect.logInfo("Compacted orchestration history", result);
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Orchestration history compaction failed", { cause }),
      ),
    );

    const pollTick = Effect.gen(function* () {
      const dbChanged = yield* checkDbChanged;
      if (!dbChanged && !hasPendingFreePages && activeStatusSubscribers === 0) return;
      if (dbChanged || hasPendingFreePages) yield* input.reclaimWhenDue;
      if (activeStatusSubscribers > 0) yield* input.publishStatus;
    });

    yield* forkParked(
      Effect.sleep(input.firstCompactionDelay).pipe(
        Effect.andThen(
          compact.pipe(
            Effect.andThen(
              Effect.suspend(() =>
                activeStatusSubscribers > 0 ? input.publishStatus : Effect.void,
              ),
            ),
            Effect.repeat(Schedule.spaced(input.compactionInterval)),
          ),
        ),
      ),
    );
    yield* forkParked(
      input.publishStatus.pipe(
        Effect.andThen(Effect.sleep("1 minute")),
        Effect.andThen(pollTick.pipe(Effect.repeat(Schedule.spaced("1 minute")))),
      ),
    );

    const status: Stream.Stream<DatabaseStorageStatus | null> = Stream.unwrap(
      Effect.acquireRelease(
        Effect.sync(() => {
          activeStatusSubscribers += 1;
        }),
        () =>
          Effect.sync(() => {
            activeStatusSubscribers = Math.max(0, activeStatusSubscribers - 1);
          }),
      ).pipe(
        Effect.andThen(input.publishStatus),
        Effect.as(SubscriptionRef.changes(input.statusRef)),
      ),
    );

    return status;
  });

  return { afterReclaimPass, beginReclaimPass, startMaintenanceAndStatus };
}
