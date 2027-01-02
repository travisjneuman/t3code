/**
 * Periodically archives settled threads, deletes archived ones, and purges old deleted history
 * while keeping tombstones and syncing subagent families. Fork add-on: thread retention.
 */
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  COLD_ARCHIVE_PREFIX,
  PRUNED_WORKER_TOOL_OUTPUT_MARKER,
} from "@t3tools/contracts/forkExports";
import {
  isLiveSubagentShell,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as HostResourcesService from "../host-health/HostResourcesService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { threadHasQueuedTurnStart } from "../orchestration-v2/ThreadSettlementService.ts";
import {
  gcToolImages,
  offloadToolOutputImagesAsync,
  setToolImageStateDir,
} from "../orchestration-v2/toolImageStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ColdArchive from "./ColdArchive.ts";
import {
  indexThreadFamilies,
  readThreadFamilyRows,
  type ThreadFamilyIndex,
  type ThreadFamilyRow,
} from "./threadFamily.ts";

const DAY_MS = 86_400_000;
const FIRST_PASS_DELAY = Duration.minutes(5);
const PASS_INTERVAL = Duration.hours(6);
const PURGE_AFTER_MS = DAY_MS;
const MAX_THREADS_PER_STEP = 100;
const PAGE_SIZE = 200;
const WORKER_OUTPUT_PRUNE_BATCH_SIZE = 50;
const COLD_ARCHIVE_MAX_IDLE_CATCHUP_BATCHES = 10;
const COLD_ARCHIVE_MAX_THREADS_PER_PASS =
  WORKER_OUTPUT_PRUNE_BATCH_SIZE * COLD_ARCHIVE_MAX_IDLE_CATCHUP_BATCHES;
const COLD_ARCHIVE_CATCHUP_MAX_DURATION_NS = 45_000_000_000n;
const COLD_ARCHIVE_CATCHUP_YIELD = Duration.millis(250);
const COLD_ARCHIVE_CONCURRENCY = 4;
const SUBAGENT_COLD_ARCHIVE_MAX_DAYS = 7;
const MAIN_THREAD_COLD_ARCHIVE_MIN_OUTPUT_BYTES = 4 * 1024;
const FILE_CHANGE_COLD_ARCHIVE_MIN_BYTES = 8 * 1024;
const COLD_ARCHIVE_SHA_RE = /\[cold-archive:(?:zstd|gzip):([0-9a-f]{64}):\d+(?::json)?\]/g;
const TOOL_IMAGE_SHA_RE = /"toolImageSha256"\s*:\s*"([0-9a-f]{64})"/gi;
const LEGACY_TOOL_IMAGE_MIGRATION_BATCH_SIZE = 50;
const LEGACY_TOOL_IMAGE_MIGRATION_MAX_SCAN_PAGES = 40;
const LEGACY_TOOL_IMAGE_CURSOR_METADATA_KEY = "fork.legacyToolImageCursor";
const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownJson);
const encodeUnknownJson = Schema.encodeSync(UnknownJson);
const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
// Pad the queued-turn-start grace window so a sweep never misses a recent message near the cutoff.
const QUEUED_TURN_START_PREFLIGHT_BUFFER_MS = 5 * 60_000;

type RetentionAction = "archive" | "delete";
type FamilyAction = RetentionAction | "unarchive";
type CommandSource = "thread-retention" | "thread-family";

interface BusyPreflight {
  readonly failClosed: boolean;
  readonly checkedIds: ReadonlySet<string>;
  readonly unavailableIds: ReadonlySet<string>;
  readonly verifyIds: ReadonlySet<string>;
  readonly verifiedFreeCache: Map<string, boolean>;
}

const makeEmptyPreflight = (checkedIds: ReadonlySet<string>): BusyPreflight => ({
  failClosed: false,
  checkedIds,
  unavailableIds: new Set(),
  verifyIds: new Set(),
  verifiedFreeCache: new Map(),
});

const makeFailClosedPreflight = (): BusyPreflight => ({
  failClosed: true,
  checkedIds: new Set(),
  unavailableIds: new Set(),
  verifyIds: new Set(),
  verifiedFreeCache: new Map(),
});

function threadIsBusy(thread: OrchestrationV2ThreadShell, nowMs: number): boolean {
  return (
    thread.pinnedAt != null ||
    thread.activeRunId !== null ||
    isLiveSubagentShell(thread) ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    threadHasQueuedTurnStart(thread, nowMs)
  );
}

function threadIsIdle(thread: OrchestrationV2ThreadShell, nowMs: number): boolean {
  return (
    thread.deletedAt === null &&
    thread.lineage.relationshipToParent !== "subagent" &&
    !threadIsBusy(thread, nowMs)
  );
}

function familyCommand(action: FamilyAction, commandId: CommandId, threadId: ThreadId) {
  switch (action) {
    case "archive":
      return { type: "thread.archive", commandId, threadId } as const;
    case "unarchive":
      return { type: "thread.unarchive", commandId, threadId } as const;
    case "delete":
      return { type: "thread.delete", commandId, threadId } as const;
  }
}

const olderThan = (value: DateTime.Utc | null, cutoffMs: number) =>
  value !== null && DateTime.toEpochMillis(value) <= cutoffMs;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const coldArchiveDir = config.stateDir;
  ColdArchive.setColdArchiveStateDir(config.stateDir);
  setToolImageStateDir(config.stateDir);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const hostResources = yield* HostResourcesService.HostResourcesService;
  const crypto = yield* SecureRandom.SecureRandom;

  // Fail closed on query errors so idle catch-up pauses rather than racing active turns.
  const serverHasActiveRuns = sql<{ readonly busy: number }>`
    SELECT 1 AS busy
    FROM orchestration_v2_projection_runs
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    LIMIT 1
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => true),
  );

  // Keep each pass or cascade at about 10% duty, like event-store compaction.
  const makePacer = Effect.gen(function* () {
    let sliceStarted = yield* Clock.monotonicTimeNanos;
    return Effect.gen(function* () {
      const elapsed = (yield* Clock.monotonicTimeNanos) - sliceStarted;
      if (elapsed < 25_000_000n) return yield* Effect.yieldNow;
      yield* Effect.sleep((Number(elapsed) / 1_000_000) * 9);
      sliceStarted = yield* Clock.monotonicTimeNanos;
    });
  });

  // Shared filters: a pinned, subagent, scheduled or working thread is never a candidate.
  const candidateGuards = sql`
    json_extract(t.payload_json, '$.pinnedAt') IS NULL
    AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
    AND NOT EXISTS (
      SELECT 1 FROM scheduled_tasks s WHERE s.thread_id = t.thread_id AND s.enabled = 1
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs r
      WHERE r.thread_id = t.thread_id
        AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests q
      WHERE q.thread_id = t.thread_id AND q.status = 'pending'
    )
  `;

  // Only settled raw command/tool outputs with inline_work_output = 0; inline_work_output = 1
  // holds visible reports, delegate_task results, send_to_user messages, HTML, MCP apps and images.
  const prunableWorkerToolItem = sql`
    item.type IN ('command_execution', 'dynamic_tool')
    AND item.status IN ('completed', 'failed', 'cancelled', 'interrupted')
    AND item.inline_work_output = 0
    AND CASE
      WHEN NOT json_valid(item.payload_json) THEN 0
      WHEN item.type = 'dynamic_tool'
        AND COALESCE(json_extract(item.payload_json, '$.toolName'), '') LIKE '%preview_recording_stop'
        THEN 0
      WHEN json_type(item.payload_json, '$.output') IS NULL
        OR json_type(item.payload_json, '$.output') = 'null'
        THEN 0
      WHEN json_type(item.payload_json, '$.output') = 'text'
        AND (
          trim(json_extract(item.payload_json, '$.output'), ' ' || char(9) || char(10) || char(13)) = ''
          OR json_extract(item.payload_json, '$.output') = ${PRUNED_WORKER_TOOL_OUTPUT_MARKER}
          OR substr(
            ltrim(json_extract(item.payload_json, '$.output'), ' ' || char(9) || char(10) || char(13)),
            1,
            length(${COLD_ARCHIVE_PREFIX})
          ) = ${COLD_ARCHIVE_PREFIX}
        )
        THEN 0
      ELSE 1
    END = 1
  `;

  const prunableLargeMainToolItem = sql`
    ${prunableWorkerToolItem}
    AND octet_length(json_extract(item.payload_json, '$.output')) > ${MAIN_THREAD_COLD_ARCHIVE_MIN_OUTPUT_BYTES}
  `;

  const prunableLargeFileChangeItem = sql`
    item.type = 'file_change'
    AND item.status IN ('completed', 'failed', 'cancelled', 'interrupted')
    AND json_valid(item.payload_json)
    AND (
      (
        json_type(item.payload_json, '$.diffStr') = 'text'
        AND octet_length(json_extract(item.payload_json, '$.diffStr')) > ${FILE_CHANGE_COLD_ARCHIVE_MIN_BYTES}
        AND substr(ltrim(json_extract(item.payload_json, '$.diffStr')), 1, length(${COLD_ARCHIVE_PREFIX})) <> ${COLD_ARCHIVE_PREFIX}
      )
      OR (
        json_type(item.payload_json, '$.oldStr') = 'text'
        AND octet_length(json_extract(item.payload_json, '$.oldStr')) > ${FILE_CHANGE_COLD_ARCHIVE_MIN_BYTES}
        AND substr(ltrim(json_extract(item.payload_json, '$.oldStr')), 1, length(${COLD_ARCHIVE_PREFIX})) <> ${COLD_ARCHIVE_PREFIX}
      )
      OR (
        json_type(item.payload_json, '$.newStr') = 'text'
        AND octet_length(json_extract(item.payload_json, '$.newStr')) > ${FILE_CHANGE_COLD_ARCHIVE_MIN_BYTES}
        AND substr(ltrim(json_extract(item.payload_json, '$.newStr')), 1, length(${COLD_ARCHIVE_PREFIX})) <> ${COLD_ARCHIVE_PREFIX}
      )
    )
  `;

  const workerToolOutputCandidates = (cutoffIso: string) =>
    sql<{ readonly thread_id: string }>`
      SELECT t.thread_id FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
        AND t.updated_at <= ${cutoffIso}
        AND CASE
          WHEN json_valid(t.payload_json) THEN
            json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
            AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
          ELSE 0
        END = 1
        AND NOT EXISTS (
          SELECT 1 FROM scheduled_tasks s WHERE s.thread_id = t.thread_id AND s.enabled = 1
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = t.thread_id
            AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests q
          WHERE q.thread_id = t.thread_id AND q.status = 'pending'
        )
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
          WHERE item.thread_id = t.thread_id AND ${prunableWorkerToolItem}
        )
      ORDER BY t.updated_at ASC
      LIMIT ${WORKER_OUTPUT_PRUNE_BATCH_SIZE}
    `.pipe(NodeSqliteClient.readOnly);

  const mainThreadToolOutputCandidates = (cutoffIso: string) =>
    sql<{ readonly thread_id: string }>`
      SELECT t.thread_id FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
        AND t.updated_at <= ${cutoffIso}
        AND json_valid(t.payload_json)
        AND ${candidateGuards}
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
          WHERE item.thread_id = t.thread_id
            AND (${prunableLargeMainToolItem} OR ${prunableLargeFileChangeItem})
        )
      ORDER BY t.updated_at ASC
      LIMIT ${WORKER_OUTPUT_PRUNE_BATCH_SIZE}
    `.pipe(NodeSqliteClient.readOnly);

  const archiveCandidates = (cutoffIso: string) =>
    sql<{ readonly thread_id: string }>`
      SELECT t.thread_id FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NULL
        AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
        AND json_extract(t.payload_json, '$.settledAt') <= ${cutoffIso}
        AND ${candidateGuards}
      ORDER BY json_extract(t.payload_json, '$.settledAt') ASC
      LIMIT ${MAX_THREADS_PER_STEP}
    `.pipe(NodeSqliteClient.readOnly);

  const deleteCandidates = (cutoffIso: string) =>
    sql<{ readonly thread_id: string }>`
      SELECT t.thread_id FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NOT NULL
        AND t.archived_at <= ${cutoffIso}
        AND ${candidateGuards}
      ORDER BY t.archived_at ASC
      LIMIT ${MAX_THREADS_PER_STEP}
    `.pipe(NodeSqliteClient.readOnly);

  // A live thread reads its run-fork source's history and its parent's rows, transitively, so
  // every deleted thread a live one points at keeps its history. A deleted subagent is purged
  // once its parent is deleted too, since a live parent's subagent card still reads it.
  const purgeCandidates = (cutoffIso: string) =>
    sql<{ readonly thread_id: string }>`
      WITH RECURSIVE needed(thread_id) AS (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
        UNION
        SELECT ref.value
        FROM needed n
        JOIN orchestration_v2_projection_threads p ON p.thread_id = n.thread_id
        JOIN json_each(json_array(
          json_extract(p.payload_json, '$.forkedFrom.threadId'),
          json_extract(p.payload_json, '$.lineage.parentThreadId')
        )) ref
        WHERE ref.value IS NOT NULL
      )
      SELECT t.thread_id FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NOT NULL
        AND t.deleted_at <= ${cutoffIso}
        AND t.thread_id NOT IN (SELECT thread_id FROM needed)
        AND (
          COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
          OR NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads p
            WHERE p.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
              AND p.deleted_at IS NULL
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox o
          WHERE o.thread_id = t.thread_id AND o.status IN ('pending', 'running')
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = t.thread_id
            AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        )
        AND (
          EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id)
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_turn_items i WHERE i.thread_id = t.thread_id
          )
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_checkpoints c WHERE c.thread_id = t.thread_id
          )
          OR (
            SELECT COUNT(*) FROM orchestration_events e
            WHERE e.application_event_version = 2
              AND e.aggregate_kind = 'thread'
              AND e.stream_id = t.thread_id
              AND e.event_type <> 'thread.created'
          ) > 1
        )
      ORDER BY t.deleted_at ASC
      LIMIT ${MAX_THREADS_PER_STEP}
    `.pipe(NodeSqliteClient.readOnly);

  const scheduledThreadIds = sql<{ readonly thread_id: string }>`
    SELECT DISTINCT thread_id FROM scheduled_tasks WHERE enabled = 1 AND thread_id IS NOT NULL
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
  );

  const readFamilies = readThreadFamilyRows(sql).pipe(
    Effect.map((rows) => indexThreadFamilies(rows)),
  );

  // Batched read-only superset of `threadIsBusy` plus missing/deleted rows; fails closed on SQL
  // errors and falls back to `getThreadShell` only for the few candidates with ambiguous signals.
  const readBusyThreadIds = Effect.fnUntraced(function* (candidateIds: Iterable<string>) {
    const checkedIds = new Set(candidateIds);
    if (checkedIds.size === 0) return makeEmptyPreflight(checkedIds);
    const idListJson = encodeIdList([...checkedIds]);
    const nowMs = yield* Clock.currentTimeMillis;
    const minRecentUserMessageIso = DateTime.formatIso(
      DateTime.makeUnsafe(
        nowMs - Orchestrator.QUEUED_TURN_START_GRACE_MS - QUEUED_TURN_START_PREFLIGHT_BUFFER_MS,
      ),
    );
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Per-candidate PK + latest-user-message index check. CASE guards json_* in SQLite 3.50.
          const threadRows = yield* sql<{
            readonly thread_id: string;
            readonly definitely_unavailable: number;
            readonly needs_verify: number;
          }>`
            SELECT thread_id, definitely_unavailable, needs_verify
            FROM (
              SELECT
                c.value AS thread_id,
                CASE
                  WHEN t.thread_id IS NULL OR t.deleted_at IS NOT NULL THEN 1
                  WHEN NOT json_valid(t.payload_json) THEN 1
                  WHEN json_extract(t.payload_json, '$.pinnedAt') IS NOT NULL THEN 1
                  ELSE 0
                END AS definitely_unavailable,
                CASE
                  WHEN t.thread_id IS NULL OR t.deleted_at IS NOT NULL OR NOT json_valid(t.payload_json) THEN 0
                  WHEN json_type(t.payload_json, '$.guestShare') = 'object' THEN 1
                  WHEN json_type(t.payload_json, '$.pullRequests[0]') IS NOT NULL
                    AND (
                      instr(t.payload_json, '"watch"') > 0
                      OR instr(t.payload_json, char(92) || 'u00') > 0
                    ) THEN 1
                  WHEN EXISTS (
                    SELECT 1
                    FROM orchestration_v2_projection_messages m
                      INDEXED BY orchestration_v2_projection_messages_latest_user_idx
                    WHERE m.thread_id = c.value
                      AND m.role = 'user'
                      AND m.updated_at >= ${minRecentUserMessageIso}
                  ) THEN 1
                  ELSE 0
                END AS needs_verify
              FROM json_each(${idListJson}) AS c
              LEFT JOIN orchestration_v2_projection_threads t
                ON t.thread_id = c.value
            )
            WHERE definitely_unavailable = 1 OR needs_verify = 1
          `;

          // Global partial-index union matching every live run, request, node and background-task source.
          const globalRows = yield* sql<{
            readonly thread_id: string;
            readonly definite: number;
          }>`
            SELECT thread_id, definite
            FROM (
              SELECT q.thread_id AS thread_id, 1 AS definite
              FROM orchestration_v2_projection_runtime_requests q
              WHERE q.status = 'pending'

              UNION ALL

              SELECT r.thread_id AS thread_id, 0 AS definite
              FROM orchestration_v2_projection_runs r
              WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')

              UNION ALL

              SELECT r.thread_id AS thread_id, 0 AS definite
              FROM orchestration_v2_projection_runs r
              WHERE CASE WHEN json_valid(r.payload_json)
                THEN json_type(r.payload_json, '$.delegatedCompletion.delivery') = 'object'
                ELSE 0 END

              UNION ALL

              SELECT n.thread_id AS thread_id, 0 AS definite
              FROM orchestration_v2_projection_nodes n
                INDEXED BY orchestration_v2_projection_nodes_live_idx
              WHERE n.status IN ('pending', 'starting', 'running', 'waiting')
                AND n.kind = 'root_turn'
                AND n.run_id IS NULL

              UNION ALL

              SELECT i.thread_id AS thread_id, 0 AS definite
              FROM orchestration_v2_projection_turn_items i
                INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
              WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
                AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')

              UNION ALL

              SELECT l.thread_id AS thread_id, 0 AS definite
              FROM orchestration_v2_projection_turn_items l
                INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
              WHERE l.type = 'link_request'
                AND l.status = 'waiting'

              UNION ALL

              SELECT p.thread_id AS thread_id, 0 AS definite
              FROM orchestration_v2_projection_provider_threads p
              WHERE CASE WHEN json_valid(p.payload_json)
                THEN json_array_length(p.payload_json, '$.pendingBackgroundTasks') > 0
                ELSE 0 END
            )
            WHERE thread_id IS NOT NULL
          `;
          return { threadRows, globalRows };
        }),
      )
      .pipe(
        NodeSqliteClient.readOnly,
        Effect.map(({ threadRows, globalRows }): BusyPreflight => {
          const unavailableIds = new Set<string>();
          const verifyIds = new Set<string>();
          for (const row of threadRows) {
            if (row.definitely_unavailable === 1) {
              unavailableIds.add(row.thread_id);
            } else if (row.needs_verify === 1) {
              verifyIds.add(row.thread_id);
            }
          }
          for (const row of globalRows) {
            if (!checkedIds.has(row.thread_id)) continue;
            if (row.definite === 1) {
              unavailableIds.add(row.thread_id);
            } else {
              verifyIds.add(row.thread_id);
            }
          }
          return {
            failClosed: false,
            checkedIds,
            unavailableIds,
            verifyIds,
            verifiedFreeCache: new Map(),
          };
        }),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("thread retention busy preflight failed; failing closed", {
              candidateCount: checkedIds.size,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(makeFailClosedPreflight())),
        ),
      );
  });

  /** A child that is scheduled or busy is left alone; its owner's state reaches it later. */
  const childIsFree = Effect.fnUntraced(function* (
    childId: string,
    scheduled: ReadonlySet<string>,
    busyPreflight: BusyPreflight,
  ) {
    if (scheduled.has(childId) || busyPreflight.failClosed) return false;
    if (busyPreflight.unavailableIds.has(childId)) return false;
    if (busyPreflight.checkedIds.has(childId) && !busyPreflight.verifyIds.has(childId)) {
      return true;
    }
    const cached = busyPreflight.verifiedFreeCache.get(childId);
    if (cached !== undefined) return cached;
    const child = yield* projections.getThreadShell(ThreadId.make(childId));
    const nowMs = yield* Clock.currentTimeMillis;
    const free = child !== null && child.deletedAt === null && !threadIsBusy(child, nowMs);
    busyPreflight.verifiedFreeCache.set(childId, free);
    return free;
  });

  const familyIsFree = Effect.fnUntraced(function* (
    families: ThreadFamilyIndex<ThreadFamilyRow>,
    scheduled: ReadonlySet<string>,
    busyPreflight: BusyPreflight,
    threadId: string,
  ) {
    for (const childId of families.descendantsOf(threadId)) {
      if (families.row(childId)?.deleted_at !== null) continue;
      if (!(yield* childIsFree(childId, scheduled, busyPreflight))) return false;
    }
    return true;
  });

  const dispatch = Effect.fnUntraced(
    function* (source: CommandSource, action: FamilyAction, threadId: ThreadId) {
      const uuid = yield* crypto.uuidV4();
      const commandId = CommandId.make(`server:${source}:${action}:${threadId}:${uuid}`);
      yield* orchestrator.dispatch(familyCommand(action, commandId, threadId));
      return true;
    },
    (effect, source, action, threadId) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("thread retention skipped a thread", {
              source,
              action,
              threadId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
        ),
      ),
  );

  /**
   * Re-reads each candidate's shell so runtime-only work (guests, queued starts) also holds it,
   * and checks its subagent children the same way. The reactor below moves the children.
   */
  const runStep = Effect.fn("ThreadRetention.runStep")(function* (
    action: RetentionAction,
    days: number,
    betweenPages: Effect.Effect<void>,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const cutoffMs = nowMs - days * DAY_MS;
    const cutoffIso = DateTime.formatIso(DateTime.makeUnsafe(cutoffMs));
    const rows = yield* action === "archive"
      ? archiveCandidates(cutoffIso)
      : deleteCandidates(cutoffIso);
    if (rows.length === 0) return 0;
    const families = yield* readFamilies;
    const scheduled = yield* scheduledThreadIds;
    const descendantIds = new Set<string>();
    for (const row of rows) {
      for (const childId of families.descendantsOf(row.thread_id)) {
        if (families.row(childId)?.deleted_at === null) descendantIds.add(childId);
      }
    }
    const busyPreflight = yield* readBusyThreadIds(descendantIds);
    let count = 0;
    for (const row of rows) {
      yield* betweenPages;
      const thread = yield* projections.getThreadShell(ThreadId.make(row.thread_id));
      if (thread === null || !threadIsIdle(thread, yield* Clock.currentTimeMillis)) continue;
      const due =
        action === "archive"
          ? thread.archivedAt === null &&
            thread.settledOverride === "settled" &&
            olderThan(thread.settledAt, cutoffMs)
          : olderThan(thread.archivedAt, cutoffMs);
      if (!due || !(yield* familyIsFree(families, scheduled, busyPreflight, thread.id))) continue;
      if (yield* dispatch("thread-retention", action, thread.id)) count += 1;
    }
    return count;
  });

  const familyTarget = (action: FamilyAction, row: ThreadFamilyRow | undefined) => {
    if (row === undefined || row.deleted_at !== null) return false;
    if (action === "archive") return row.archived_at === null;
    if (action === "unarchive") return row.archived_at !== null;
    return true;
  };

  /** Repeats an owner's archive, unarchive or delete on its children. Unarchive is never held. */
  const cascade = Effect.fn("ThreadRetention.cascade")(function* (
    action: FamilyAction,
    ownerId: ThreadId,
  ) {
    const betweenPages = yield* makePacer;
    const families = yield* readFamilies;
    const children = families
      .descendantsOf(ownerId)
      .filter((childId) => familyTarget(action, families.row(childId)));
    if (children.length === 0) return;
    const scheduled = action === "unarchive" ? new Set<string>() : yield* scheduledThreadIds;
    const busyPreflight =
      action === "unarchive" ? makeEmptyPreflight(new Set()) : yield* readBusyThreadIds(children);
    for (const childId of children) {
      yield* betweenPages;
      if (action !== "unarchive" && !(yield* childIsFree(childId, scheduled, busyPreflight))) {
        continue;
      }
      yield* dispatch("thread-family", action, ThreadId.make(childId));
    }
  });

  /** Brings children of archived or deleted owners in line; it never unarchives. */
  const familyStep = Effect.fn("ThreadRetention.familyStep")(function* (
    betweenPages: Effect.Effect<void>,
  ) {
    const families = yield* readFamilies;
    const pending = families.rows.flatMap(
      (
        row,
      ): ReadonlyArray<{ readonly action: "archive" | "delete"; readonly threadId: string }> => {
        if (row.relationship !== "subagent" || row.deleted_at !== null) return [];
        const owner = families.row(families.ownerOf(row.thread_id));
        if (owner === undefined || owner.thread_id === row.thread_id) return [];
        if (owner.deleted_at !== null)
          return [{ action: "delete" as const, threadId: row.thread_id }];
        if (owner.archived_at !== null && row.archived_at === null) {
          return [{ action: "archive" as const, threadId: row.thread_id }];
        }
        return [];
      },
    );
    if (pending.length === 0) return 0;
    const scheduled = yield* scheduledThreadIds;
    const busyPreflight = yield* readBusyThreadIds(pending.map((entry) => entry.threadId));
    let count = 0;
    for (const { action, threadId } of pending) {
      if (count >= MAX_THREADS_PER_STEP) break;
      yield* betweenPages;
      if (!(yield* childIsFree(threadId, scheduled, busyPreflight))) continue;
      if (yield* dispatch("thread-family", action, ThreadId.make(threadId))) count += 1;
    }
    return count;
  });

  // Delegate deleted-thread purging to ProjectionMaintenance.purgeDeletedThread so
  // checkpoint rows (and their git refs), provider turns, and run attempts are never orphaned.
  const purgeStep = Effect.fn("ThreadRetention.purgeStep")(function* (
    betweenPages: Effect.Effect<void>,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const rows = yield* purgeCandidates(
      DateTime.formatIso(DateTime.makeUnsafe(nowMs - PURGE_AFTER_MS)),
    );
    let threads = 0;
    let projectionRows = 0;
    for (const row of rows) {
      yield* betweenPages;
      const purged = yield* maintenance.purgeDeletedThread(ThreadId.make(row.thread_id)).pipe(
        Effect.catch((error) =>
          Effect.logWarning("thread retention purgeDeletedThread failed", {
            threadId: row.thread_id,
            error,
          }).pipe(Effect.as(0)),
        ),
      );
      if (purged > 0) {
        threads += 1;
        projectionRows += purged;
      }
    }
    return { threads, projectionRows, events: 0 };
  });

  const workerFamilyIsFree = Effect.fnUntraced(function* (
    families: ThreadFamilyIndex<ThreadFamilyRow>,
    scheduled: ReadonlySet<string>,
    busyPreflight: BusyPreflight,
    ownerId: string,
  ) {
    const ownerRow = families.row(ownerId);
    if (ownerRow !== undefined && ownerRow.deleted_at === null) {
      if (!(yield* childIsFree(ownerId, scheduled, busyPreflight))) return false;
    }
    return yield* familyIsFree(families, scheduled, busyPreflight, ownerId);
  });

  const archiveToolOutputsForThread = Effect.fnUntraced(function* (
    threadId: string,
    itemPredicate: typeof prunableWorkerToolItem,
    betweenPages: Effect.Effect<void>,
    shouldStop: Effect.Effect<boolean> | undefined,
  ) {
    let total = 0;
    while (true) {
      if (shouldStop !== undefined && (yield* shouldStop)) return total;
      const batch = yield* sql<{
        readonly rowid: number;
        readonly output: unknown;
        readonly output_type: string;
      }>`
        SELECT
          item.rowid AS rowid,
          json_extract(item.payload_json, '$.output') AS output,
          json_type(item.payload_json, '$.output') AS output_type
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
        WHERE item.thread_id = ${threadId}
          AND ${itemPredicate}
        LIMIT ${WORKER_OUTPUT_PRUNE_BATCH_SIZE}
      `.pipe(NodeSqliteClient.readOnly);
      if (batch.length === 0) return total;

      const prepared = yield* Effect.forEach(
        batch,
        (row) => {
          const isJson = row.output_type !== "text";
          const rawOutput =
            row.output_type === "true"
              ? "true"
              : row.output_type === "false"
                ? "false"
                : typeof row.output === "string"
                  ? row.output
                  : String(row.output ?? "");
          return Effect.promise(() =>
            ColdArchive.writeColdArchiveEntryAsync(
              coldArchiveDir,
              rawOutput,
              isJson ? { json: true } : undefined,
            ),
          ).pipe(Effect.map((marker) => ({ rowid: row.rowid, marker })));
        },
        { concurrency: COLD_ARCHIVE_CONCURRENCY },
      );

      const updatedInBatch = yield* sql.withTransaction(
        Effect.gen(function* () {
          const busy = yield* sql<{ readonly busy: number }>`
            SELECT 1 AS busy
            WHERE EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = ${threadId}
                AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            )
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests q
              WHERE q.thread_id = ${threadId} AND q.status = 'pending'
            )
          `;
          if (busy.length > 0) return -1;
          const results = yield* sql.batch(
            prepared.map(
              ({ rowid, marker }) => sql<{ readonly n: number }>`
                UPDATE orchestration_v2_projection_turn_items
                SET payload_json = json_set(payload_json, '$.output', ${marker})
                WHERE rowid = ${rowid}
                  AND thread_id = ${threadId}
                RETURNING 1 AS n
              `,
            ),
          );
          let changed = 0;
          for (const rows of results) changed += rows.length;
          return changed;
        }),
      );
      if (updatedInBatch <= 0) return total;
      total += updatedInBatch;
      if (batch.length < WORKER_OUTPUT_PRUNE_BATCH_SIZE) return total;
      yield* betweenPages;
    }
  });

  const archiveFileChangeDiffsForThread = Effect.fnUntraced(function* (
    threadId: string,
    betweenPages: Effect.Effect<void>,
    shouldStop: Effect.Effect<boolean> | undefined,
  ) {
    let total = 0;
    while (true) {
      if (shouldStop !== undefined && (yield* shouldStop)) return total;
      const batch = yield* sql<{
        readonly rowid: number;
        readonly diff_str: string | null;
        readonly old_str: string | null;
        readonly new_str: string | null;
      }>`
        SELECT
          item.rowid AS rowid,
          json_extract(item.payload_json, '$.diffStr') AS diff_str,
          json_extract(item.payload_json, '$.oldStr') AS old_str,
          json_extract(item.payload_json, '$.newStr') AS new_str
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
        WHERE item.thread_id = ${threadId}
          AND ${prunableLargeFileChangeItem}
        LIMIT ${WORKER_OUTPUT_PRUNE_BATCH_SIZE}
      `.pipe(NodeSqliteClient.readOnly);
      if (batch.length === 0) return total;

      const prepared = yield* Effect.forEach(
        batch,
        (row) =>
          Effect.promise(async () => {
            const archiveIfLarge = async (value: string | null): Promise<string | undefined> => {
              if (
                typeof value !== "string" ||
                value.startsWith(COLD_ARCHIVE_PREFIX) ||
                Buffer.byteLength(value, "utf8") <= FILE_CHANGE_COLD_ARCHIVE_MIN_BYTES
              ) {
                return undefined;
              }
              return ColdArchive.writeColdArchiveEntryAsync(coldArchiveDir, value);
            };
            const [diffMarker, oldMarker, newMarker] = await Promise.all([
              archiveIfLarge(row.diff_str),
              archiveIfLarge(row.old_str),
              archiveIfLarge(row.new_str),
            ]);
            return { rowid: row.rowid, diffMarker, oldMarker, newMarker };
          }),
        { concurrency: COLD_ARCHIVE_CONCURRENCY },
      );

      const updates = prepared.filter(
        (entry) =>
          entry.diffMarker !== undefined ||
          entry.oldMarker !== undefined ||
          entry.newMarker !== undefined,
      );
      if (updates.length === 0) return total;

      const updatedInBatch = yield* sql.withTransaction(
        Effect.gen(function* () {
          const busy = yield* sql<{ readonly busy: number }>`
            SELECT 1 AS busy
            WHERE EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = ${threadId}
                AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            )
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests q
              WHERE q.thread_id = ${threadId} AND q.status = 'pending'
            )
          `;
          if (busy.length > 0) return -1;
          const results = yield* sql.batch(
            updates.map(({ rowid, diffMarker, oldMarker, newMarker }) => {
              let expr = sql`payload_json`;
              if (diffMarker !== undefined) {
                expr = sql`json_set(${expr}, '$.diffStr', ${diffMarker})`;
              }
              if (oldMarker !== undefined) {
                expr = sql`json_set(${expr}, '$.oldStr', ${oldMarker})`;
              }
              if (newMarker !== undefined) {
                expr = sql`json_set(${expr}, '$.newStr', ${newMarker})`;
              }
              return sql<{ readonly n: number }>`
                UPDATE orchestration_v2_projection_turn_items
                SET payload_json = ${expr}
                WHERE rowid = ${rowid}
                  AND thread_id = ${threadId}
                RETURNING 1 AS n
              `;
            }),
          );
          let changed = 0;
          for (const rows of results) changed += rows.length;
          return changed;
        }),
      );
      if (updatedInBatch <= 0) return total;
      total += updatedInBatch;
      if (batch.length < WORKER_OUTPUT_PRUNE_BATCH_SIZE) return total;
      yield* betweenPages;
    }
  });

  const pruneWorkerToolOutputsBatch = Effect.fn("ThreadRetention.pruneWorkerToolOutputsBatch")(
    function* (
      days: number,
      betweenPages: Effect.Effect<void>,
      skippedIds: Set<string>,
      shouldStop: Effect.Effect<boolean> | undefined,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      const cutoffMs = nowMs - days * DAY_MS;
      const cutoffIso = DateTime.formatIso(DateTime.makeUnsafe(cutoffMs));
      const rows = yield* workerToolOutputCandidates(cutoffIso);
      if (rows.length === 0) return { scanned: 0, threads: 0, items: 0, aborted: false };
      const families = yield* readFamilies;
      const scheduled = yield* scheduledThreadIds;
      const familyMemberIds = new Set<string>();
      const seenOwners = new Set<string>();
      for (const row of rows) {
        if (skippedIds.has(row.thread_id)) continue;
        const ownerId = families.ownerOf(row.thread_id);
        if (seenOwners.has(ownerId)) continue;
        seenOwners.add(ownerId);
        if (families.row(ownerId)?.deleted_at === null) familyMemberIds.add(ownerId);
        for (const childId of families.descendantsOf(ownerId)) {
          if (families.row(childId)?.deleted_at === null) familyMemberIds.add(childId);
        }
      }
      const busyPreflight = yield* readBusyThreadIds(familyMemberIds);
      const familyFreeCache = new Map<string, boolean>();
      let threads = 0;
      let items = 0;
      let aborted = false;
      for (const row of rows) {
        if (shouldStop !== undefined && (yield* shouldStop)) {
          aborted = true;
          break;
        }
        if (skippedIds.has(row.thread_id)) continue;
        yield* betweenPages;
        const worker = yield* projections.getThreadShell(ThreadId.make(row.thread_id));
        if (
          worker === null ||
          worker.deletedAt !== null ||
          worker.lineage.parentThreadId === null ||
          worker.lineage.relationshipToParent !== "subagent" ||
          threadIsBusy(worker, yield* Clock.currentTimeMillis) ||
          !olderThan(worker.updatedAt, cutoffMs)
        ) {
          skippedIds.add(row.thread_id);
          continue;
        }
        const ownerId = families.ownerOf(worker.id);
        let familyFree = familyFreeCache.get(ownerId);
        if (familyFree === undefined) {
          familyFree = yield* workerFamilyIsFree(families, scheduled, busyPreflight, ownerId);
          familyFreeCache.set(ownerId, familyFree);
        }
        if (!familyFree) {
          skippedIds.add(row.thread_id);
          continue;
        }
        const pruned = yield* archiveToolOutputsForThread(
          worker.id,
          prunableWorkerToolItem,
          betweenPages,
          shouldStop,
        );
        if (pruned > 0) {
          threads += 1;
          items += pruned;
        } else {
          skippedIds.add(row.thread_id);
        }
      }
      return { scanned: rows.length, threads, items, aborted };
    },
  );

  const archiveMainThreadToolOutputsBatch = Effect.fn(
    "ThreadRetention.archiveMainThreadToolOutputsBatch",
  )(function* (
    days: number,
    betweenPages: Effect.Effect<void>,
    skippedIds: Set<string>,
    shouldStop: Effect.Effect<boolean> | undefined,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const cutoffMs = nowMs - days * DAY_MS;
    const cutoffIso = DateTime.formatIso(DateTime.makeUnsafe(cutoffMs));
    const rows = yield* mainThreadToolOutputCandidates(cutoffIso);
    if (rows.length === 0) return { scanned: 0, threads: 0, items: 0, aborted: false };
    const families = yield* readFamilies;
    const scheduled = yield* scheduledThreadIds;
    const descendantIds = new Set<string>();
    for (const row of rows) {
      if (skippedIds.has(row.thread_id)) continue;
      for (const childId of families.descendantsOf(row.thread_id)) {
        if (families.row(childId)?.deleted_at === null) descendantIds.add(childId);
      }
    }
    const busyPreflight = yield* readBusyThreadIds(descendantIds);
    let threads = 0;
    let items = 0;
    let aborted = false;
    for (const row of rows) {
      if (shouldStop !== undefined && (yield* shouldStop)) {
        aborted = true;
        break;
      }
      if (skippedIds.has(row.thread_id)) continue;
      yield* betweenPages;
      const thread = yield* projections.getThreadShell(ThreadId.make(row.thread_id));
      if (
        thread === null ||
        scheduled.has(thread.id) ||
        !threadIsIdle(thread, yield* Clock.currentTimeMillis) ||
        !olderThan(thread.updatedAt, cutoffMs) ||
        !(yield* familyIsFree(families, scheduled, busyPreflight, thread.id))
      ) {
        skippedIds.add(row.thread_id);
        continue;
      }
      const archivedTools = yield* archiveToolOutputsForThread(
        thread.id,
        prunableLargeMainToolItem,
        betweenPages,
        shouldStop,
      );
      const archivedDiffs = yield* archiveFileChangeDiffsForThread(
        thread.id,
        betweenPages,
        shouldStop,
      );
      const archived = archivedTools + archivedDiffs;
      if (archived > 0) {
        threads += 1;
        items += archived;
      } else {
        skippedIds.add(row.thread_id);
      }
    }
    return { scanned: rows.length, threads, items, aborted };
  });

  // Drain multi-thousand-thread backlogs up to 10 idle batches (500 threads, 45s cap) per pass.
  const drainColdArchiveBacklog = Effect.fn("ThreadRetention.drainColdArchiveBacklog")(function* <
    E,
    R,
  >(
    runBatch: (
      skippedIds: Set<string>,
      shouldStop: Effect.Effect<boolean> | undefined,
    ) => Effect.Effect<
      {
        readonly scanned: number;
        readonly threads: number;
        readonly items: number;
        readonly aborted: boolean;
      },
      E,
      R
    >,
    catchupDeadlineNanos: bigint,
  ) {
    const skippedIds = new Set<string>();
    const first = yield* runBatch(skippedIds, undefined);
    let totalThreads = first.threads;
    let totalItems = first.items;
    let batches = 1;

    if (
      first.scanned < WORKER_OUTPUT_PRUNE_BATCH_SIZE ||
      first.threads === 0 ||
      totalThreads >= COLD_ARCHIVE_MAX_THREADS_PER_PASS
    ) {
      return { threads: totalThreads, items: totalItems, batches };
    }

    const shouldStopCatchup = Effect.gen(function* () {
      if ((yield* Clock.monotonicTimeNanos) >= catchupDeadlineNanos) return true;
      return yield* serverHasActiveRuns;
    });

    while (
      batches < COLD_ARCHIVE_MAX_IDLE_CATCHUP_BATCHES &&
      totalThreads < COLD_ARCHIVE_MAX_THREADS_PER_PASS
    ) {
      if (yield* shouldStopCatchup) break;
      yield* Effect.sleep(COLD_ARCHIVE_CATCHUP_YIELD);
      if (yield* shouldStopCatchup) break;
      const next = yield* runBatch(skippedIds, shouldStopCatchup);
      batches += 1;
      totalThreads += next.threads;
      totalItems += next.items;
      if (next.aborted || next.threads === 0 || next.scanned < WORKER_OUTPUT_PRUNE_BATCH_SIZE) {
        break;
      }
    }

    return { threads: totalThreads, items: totalItems, batches };
  });

  const readLegacyToolImageCursor = sql<{ readonly last_sequence: number }>`
    SELECT last_sequence FROM orchestration_v2_projection_metadata
    WHERE projection_name = ${LEGACY_TOOL_IMAGE_CURSOR_METADATA_KEY}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => {
      const value = rows[0]?.last_sequence;
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
    }),
  );

  const writeLegacyToolImageCursor = (cursor: number) =>
    Effect.flatMap(
      DateTime.now,
      (now) =>
        sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        )
        VALUES (
          ${LEGACY_TOOL_IMAGE_CURSOR_METADATA_KEY},
          ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
          ${cursor},
          ${DateTime.formatIso(now)}
        )
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `,
    );

  // At EOF, advance past already-scanned non-matching rows while staying below any active item
  // that has not settled yet so only newly inserted or newly settled rows are scanned later.
  const readLegacyToolImageEofCursor = (currentCursor: number) =>
    sql<{
      readonly max_rowid: number;
      readonly min_active_rowid: number | null;
    }>`
      SELECT
        COALESCE((SELECT MAX(rowid) FROM orchestration_v2_projection_turn_items), 0) AS max_rowid,
        (
          SELECT MIN(rowid)
          FROM orchestration_v2_projection_turn_items
          WHERE rowid > ${currentCursor}
            AND type = 'dynamic_tool'
            AND status IN ('pending', 'running', 'waiting')
        ) AS min_active_rowid
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => {
        const row = rows[0];
        if (row === undefined) return currentCursor;
        const bound =
          row.min_active_rowid !== null ? Math.max(0, row.min_active_rowid - 1) : row.max_rowid;
        return Math.max(currentCursor, bound);
      }),
    );

  const migrateLegacyToolImagesStep = Effect.fn("ThreadRetention.migrateLegacyToolImagesStep")(
    function* (betweenPages: Effect.Effect<void>) {
      let migrated = 0;
      const savedCursor = yield* readLegacyToolImageCursor;
      let cursor = savedCursor;
      let persistedCursor = savedCursor;
      for (let page = 0; page < LEGACY_TOOL_IMAGE_MIGRATION_MAX_SCAN_PAGES; page += 1) {
        const rows = yield* sql<{
          readonly rowid: number;
          readonly thread_id: string;
          readonly payload_json: string;
        }>`
          SELECT item.rowid AS rowid, item.thread_id AS thread_id, item.payload_json AS payload_json
          FROM orchestration_v2_projection_turn_items AS item
          WHERE item.rowid > ${cursor}
            AND item.type = 'dynamic_tool'
            AND item.status IN ('completed', 'failed', 'cancelled', 'interrupted')
            AND octet_length(item.payload_json) > 4096
            AND json_valid(item.payload_json)
            AND instr(item.payload_json, '"image"') > 0
            AND instr(item.payload_json, '"data"') > 0
          ORDER BY item.rowid ASC
          LIMIT ${LEGACY_TOOL_IMAGE_MIGRATION_BATCH_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        if (rows.length === 0) {
          const eofCursor = yield* readLegacyToolImageEofCursor(cursor);
          if (eofCursor > persistedCursor) {
            yield* writeLegacyToolImageCursor(eofCursor);
          }
          break;
        }

        const updates: Array<{
          readonly rowid: number;
          readonly threadId: string;
          readonly originalPayload: string;
          readonly nextPayload: string;
        }> = [];
        for (const row of rows) {
          const decoded = decodeUnknownJson(row.payload_json);
          if (Option.isNone(decoded)) continue;
          const parsed = decoded.value;
          if (
            !Predicate.isObject(parsed) ||
            Predicate.hasProperty(parsed.output, MCP_APP_OUTPUT_KEY)
          ) {
            continue;
          }
          const nextOutput = yield* Effect.promise(() =>
            offloadToolOutputImagesAsync(parsed.output, coldArchiveDir),
          );
          if (nextOutput === parsed.output) continue;
          updates.push({
            rowid: row.rowid,
            threadId: row.thread_id,
            originalPayload: row.payload_json,
            nextPayload: encodeUnknownJson({ ...parsed, output: nextOutput }),
          });
        }

        if (updates.length > 0) {
          const results = yield* sql.withTransaction(
            sql.batch(
              updates.map(
                (entry) => sql<{ readonly n: number }>`
                  UPDATE orchestration_v2_projection_turn_items
                  SET payload_json = ${entry.nextPayload}
                  WHERE rowid = ${entry.rowid}
                    AND thread_id = ${entry.threadId}
                    AND payload_json = ${entry.originalPayload}
                  RETURNING 1 AS n
                `,
              ),
            ),
          );
          for (const updatedRows of results) migrated += updatedRows.length;
        }
        cursor = rows.at(-1)!.rowid;
        const reachedEof = rows.length < LEGACY_TOOL_IMAGE_MIGRATION_BATCH_SIZE;
        if (reachedEof) {
          cursor = yield* readLegacyToolImageEofCursor(cursor);
        }
        if (cursor > persistedCursor) {
          yield* writeLegacyToolImageCursor(cursor);
          persistedCursor = cursor;
        }
        if (reachedEof) break;
        yield* betweenPages;
      }
      return migrated;
    },
  );

  const gcColdArchiveAndToolImagesStep = Effect.fn(
    "ThreadRetention.gcColdArchiveAndToolImagesStep",
  )(function* (betweenPages: Effect.Effect<void>) {
    const referencedColdArchive = new Set<string>();
    const referencedToolImages = new Set<string>();
    let afterRowId = 0;
    for (;;) {
      const page = yield* sql<{
        readonly rowid: number;
        readonly payload_json: string;
      }>`
        SELECT rowid, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE rowid > ${afterRowId}
          AND (
            instr(payload_json, ${COLD_ARCHIVE_PREFIX}) > 0
            OR instr(payload_json, '"toolImageSha256"') > 0
          )
        ORDER BY rowid ASC
        LIMIT ${PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly);
      if (page.length === 0) break;
      for (const row of page) {
        COLD_ARCHIVE_SHA_RE.lastIndex = 0;
        for (const match of row.payload_json.matchAll(COLD_ARCHIVE_SHA_RE)) {
          if (match[1]) referencedColdArchive.add(match[1].toLowerCase());
        }
        TOOL_IMAGE_SHA_RE.lastIndex = 0;
        for (const match of row.payload_json.matchAll(TOOL_IMAGE_SHA_RE)) {
          if (match[1]) referencedToolImages.add(match[1].toLowerCase());
        }
      }
      afterRowId = page.at(-1)!.rowid;
      if (page.length < PAGE_SIZE) break;
      yield* betweenPages;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const [coldGc, imageGc] = yield* Effect.promise(() =>
      Promise.all([
        ColdArchive.gcColdArchive(coldArchiveDir, referencedColdArchive, { nowMs }),
        gcToolImages(coldArchiveDir, referencedToolImages, { nowMs }),
      ]),
    );
    return {
      coldArchiveRemovedFiles: coldGc.removedFiles,
      coldArchiveRemovedBytes: coldGc.removedBytes,
      toolImagesRemovedFiles: imageGc.removedFiles,
      toolImagesRemovedBytes: imageGc.removedBytes,
    };
  });

  const pass = Effect.gen(function* () {
    const betweenPages = yield* makePacer;
    const settings = yield* settingsService.getSettings;
    const archiveDays = settings.threadRetentionArchiveSettledAfterDays;
    const deleteDays = settings.threadRetentionDeleteArchivedAfterDays;
    const workerToolOutputDays = settings.workerToolOutputRetentionDays;
    const subagentColdArchiveDays =
      workerToolOutputDays === null || workerToolOutputDays <= 0
        ? null
        : Math.min(workerToolOutputDays, SUBAGENT_COLD_ARCHIVE_MAX_DAYS);
    const family = yield* familyStep(betweenPages);
    const archived =
      archiveDays === null ? 0 : yield* runStep("archive", archiveDays, betweenPages);
    const deleted = deleteDays === null ? 0 : yield* runStep("delete", deleteDays, betweenPages);
    const purged = yield* purgeStep(betweenPages);
    const migratedLegacyToolImages = yield* migrateLegacyToolImagesStep(betweenPages);
    const coldArchiveCatchupDeadlineNanos =
      (yield* Clock.monotonicTimeNanos) + COLD_ARCHIVE_CATCHUP_MAX_DURATION_NS;
    const prunedWorkerOutputs =
      subagentColdArchiveDays === null
        ? { threads: 0, items: 0, batches: 0 }
        : yield* drainColdArchiveBacklog(
            (skippedIds, shouldStop) =>
              pruneWorkerToolOutputsBatch(
                subagentColdArchiveDays,
                betweenPages,
                skippedIds,
                shouldStop,
              ),
            coldArchiveCatchupDeadlineNanos,
          );
    const archivedMainOutputs =
      workerToolOutputDays === null || workerToolOutputDays <= 0
        ? { threads: 0, items: 0, batches: 0 }
        : yield* drainColdArchiveBacklog(
            (skippedIds, shouldStop) =>
              archiveMainThreadToolOutputsBatch(
                workerToolOutputDays,
                betweenPages,
                skippedIds,
                shouldStop,
              ),
            coldArchiveCatchupDeadlineNanos,
          );
    const gcResult =
      purged.threads > 0 || prunedWorkerOutputs.items > 0 || archivedMainOutputs.items > 0
        ? yield* gcColdArchiveAndToolImagesStep(betweenPages)
        : {
            coldArchiveRemovedFiles: 0,
            coldArchiveRemovedBytes: 0,
            toolImagesRemovedFiles: 0,
            toolImagesRemovedBytes: 0,
          };
    const modifiedStorageRows =
      purged.projectionRows > 0 ||
      purged.events > 0 ||
      migratedLegacyToolImages > 0 ||
      prunedWorkerOutputs.items > 0 ||
      archivedMainOutputs.items > 0;
    if (
      family > 0 ||
      archived > 0 ||
      deleted > 0 ||
      purged.threads > 0 ||
      migratedLegacyToolImages > 0 ||
      prunedWorkerOutputs.items > 0 ||
      archivedMainOutputs.items > 0 ||
      gcResult.coldArchiveRemovedFiles > 0 ||
      gcResult.toolImagesRemovedFiles > 0
    ) {
      yield* Effect.logInfo("Thread retention pass", {
        family,
        archived,
        deleted,
        purgedThreads: purged.threads,
        purgedProjectionRows: purged.projectionRows,
        purgedEvents: purged.events,
        migratedLegacyToolImages,
        prunedWorkerThreads: prunedWorkerOutputs.threads,
        prunedWorkerToolOutputs: prunedWorkerOutputs.items,
        prunedWorkerBatches: prunedWorkerOutputs.batches,
        archivedMainThreads: archivedMainOutputs.threads,
        archivedMainToolOutputs: archivedMainOutputs.items,
        archivedMainBatches: archivedMainOutputs.batches,
        coldArchiveGcFiles: gcResult.coldArchiveRemovedFiles,
        coldArchiveGcBytes: gcResult.coldArchiveRemovedBytes,
        toolImagesGcFiles: gcResult.toolImagesRemovedFiles,
        toolImagesGcBytes: gcResult.toolImagesRemovedBytes,
      });
    }
    if (modifiedStorageRows) {
      yield* hostResources.reclaimIncrementalAfterSweep;
    }
    yield* sql`PRAGMA analysis_limit = 400;`;
    yield* sql`PRAGMA optimize;`;
  }).pipe(
    Effect.withSpan("ThreadRetention.pass"),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logWarning("Thread retention pass failed", { cause: Cause.pretty(cause) }),
    ),
  );

  // Keyed by owner: a newer archive, unarchive or delete replaces a cascade still running.
  const cascades = yield* FiberMap.make<ThreadId>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
      if (
        (event.type !== "thread.archived" &&
          event.type !== "thread.unarchived" &&
          event.type !== "thread.deleted") ||
        event.payload.lineage.relationshipToParent === "subagent"
      ) {
        return Effect.void;
      }
      const action: FamilyAction =
        event.type === "thread.archived"
          ? "archive"
          : event.type === "thread.unarchived"
            ? "unarchive"
            : "delete";
      return FiberMap.run(
        cascades,
        event.threadId,
        cascade(action, event.threadId).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("thread family cascade failed", {
                action,
                threadId: event.threadId,
                cause: Cause.pretty(cause),
              }),
          ),
        ),
      );
    }),
  );

  yield* forkParked(
    Effect.sleep(FIRST_PASS_DELAY).pipe(
      Effect.andThen(pass.pipe(Effect.repeat(Schedule.spaced(PASS_INTERVAL)))),
    ),
  );
});

export const layer = Layer.merge(
  Layer.effectDiscard(make).pipe(
    Layer.provide(HostResourcesService.layer),
    Layer.provide(ProjectionMaintenance.layer),
  ),
  HostResourcesService.autoCompactBackgroundLayer,
);
