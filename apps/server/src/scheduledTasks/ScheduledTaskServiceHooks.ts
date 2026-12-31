/**
 * Fork add-on(serve-efficiency): transactional relay claiming, durable immediate webhook
 * persistence into `scheduled_task_webhook_pending`, and atomic rerun-aware per-task pending
 * worker tracking, extracted from ScheduledTaskService.ts to keep upstream diffs minimal.
 *
 * @module scheduledTasks/ScheduledTaskServiceHooks
 */
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  ScheduledTaskError,
  type ScheduledTask,
  type ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskWebhookDeliveryOutcome,
} from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

import { dedupeError, encodePendingTask } from "./webhookDedupe.ts";
import type { WebhookRequest } from "./webhookTemplate.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

/** Serialize immediate webhook requests for durable pending dispatch. */
const encodeImmediatePendingRequest = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.String,
      path: Schema.String,
      query: Schema.String,
      headers: Schema.Record(Schema.String, Schema.String),
      bodyText: Schema.String,
    }),
  ),
);

interface PendingWorkerState {
  readonly token: symbol;
  readonly rerun: boolean;
}

export interface ScheduledTaskServiceHooksDeps {
  readonly sql: SqlClient.SqlClient;
  readonly serviceScope: Scope.Scope;
  readonly webhookPermit: (id: ScheduledTaskId) => Effect.Effect<Semaphore.Semaphore>;
  readonly withLocalTracing: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly taskError: (
    message: string,
    input?: { readonly taskId?: ScheduledTaskId; readonly cause?: unknown },
  ) => ScheduledTaskError;
}

export const make = Effect.fnUntraced(function* (deps: ScheduledTaskServiceHooksDeps) {
  const { sql, serviceScope, webhookPermit, withLocalTracing, taskError } = deps;

  // Track per-task pending worker state atomically so exiting workers never miss new rows.
  const pendingInFlight = yield* Ref.make<ReadonlyMap<string, PendingWorkerState>>(new Map());

  /** Remove the failed pending row atomically with its relay claim so immediate redelivery never collides. */
  const deleteFailedPendingRow = (deliveryId: string) =>
    sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${deliveryId}`.pipe(
      Effect.asVoid,
      Effect.mapError(dedupeError),
    );

  /** Only remove completed/failed rows so a concurrent redelivery row stays intact. */
  const deleteCompletedOrFailedPendingRow = (deliveryId: string) =>
    sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${deliveryId} AND state IN ('completed', 'failed')`;

  /** Serialize immediate task + request payloads for durable pending dispatch. */
  const encodeImmediatePending = Effect.fnUntraced(function* (
    task: ScheduledTask,
    request: WebhookRequest,
  ) {
    const taskJson = yield* encodePendingTask(task);
    const requestJson = yield* encodeImmediatePendingRequest({
      method: request.method,
      path: request.path,
      query: request.query,
      headers: request.headers,
      bodyText: request.bodyText,
    });
    return { taskJson, requestJson };
  }, Effect.mapError(dedupeError));

  /** Per-delivery transactional relay claiming, refusal logging, and immediate pending insertion. */
  const makeDeliveryRelay = (input: {
    readonly taskId: ScheduledTaskId;
    readonly relayDeliveryId: string | undefined;
    readonly nowIso: string;
    readonly expireBeforeIso: string;
  }) => {
    const { taskId, relayDeliveryId, nowIso, expireBeforeIso } = input;

    const claimInTx = Effect.gen(function* () {
      if (relayDeliveryId === undefined) return true;
      const claimed = yield* sql<{ relay_delivery_id: string }>`
        INSERT INTO scheduled_task_webhook_relay_deliveries
          (relay_delivery_id, task_id, seen_at)
        VALUES (${relayDeliveryId}, ${taskId}, ${nowIso})
        ON CONFLICT (relay_delivery_id) DO NOTHING
        RETURNING relay_delivery_id
      `;
      if (claimed.length === 0) return false;
      yield* sql`
        DELETE FROM scheduled_task_webhook_relay_deliveries
        WHERE seen_at < ${expireBeforeIso}
      `.pipe(Effect.ignore);
      return true;
    });

    const hasClaimInTx = Effect.gen(function* () {
      if (relayDeliveryId === undefined) return false;
      return (
        (yield* sql`SELECT 1 FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${relayDeliveryId}`)
          .length > 0
      );
    });

    /** Read-only fast path for already-claimed relay deliveries. */
    const isAlreadyClaimed: Effect.Effect<boolean, ScheduledTaskError> =
      relayDeliveryId === undefined
        ? Effect.succeed(false)
        : sql<{ relay_delivery_id: string }>`
            SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries
            WHERE relay_delivery_id = ${relayDeliveryId}
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError((cause) =>
              taskError("Could not record webhook delivery.", { taskId, cause }),
            ),
          );

    /** Write permanent-refusal relay claims atomically with the refusal log. */
    const refusePermanently = Effect.fn("ScheduledTaskServiceHooks.refusePermanently")(function* <
      O extends "disabled" | "rejected_signature" | "expired",
    >(
      outcome: O,
      log: (
        outcome: ScheduledTaskWebhookDeliveryOutcome,
        details?: { readonly signatureVerified?: boolean },
      ) => Effect.Effect<void, ScheduledTaskError>,
      observe: (outcome: O | "duplicate") => Effect.Effect<void>,
      deliveryId: ScheduledTaskWebhookDeliveryId,
      details?: { readonly signatureVerified?: boolean },
    ) {
      const recorded = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (!(yield* claimInTx)) return "duplicate" as const;
            yield* details === undefined ? log(outcome) : log(outcome, details);
            return outcome;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not record webhook delivery.", { taskId, cause }),
          ),
        );
      if (recorded === "duplicate") {
        yield* observe("duplicate");
        return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
      }
      yield* observe(outcome);
      return { _tag: outcome };
    });

    /** Run an admission transaction, translating rate/capacity/relay-duplicate errors cleanly. */
    const admit = <A, E>(effect: Effect.Effect<A, E>) =>
      sql.withTransaction(effect).pipe(
        Effect.catch(
          (
            cause,
          ): Effect.Effect<
            | "relay_duplicate"
            | { readonly outcome: "queue_full" | "rate_limited"; readonly log: boolean },
            ScheduledTaskError
          > =>
            cause === "relay_duplicate"
              ? Effect.succeed("relay_duplicate" as const)
              : cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                ? Effect.succeed({
                    outcome:
                      cause === "queue_full" ? ("queue_full" as const) : ("rate_limited" as const),
                    log: cause === "first_rejected",
                  })
                : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
        ),
      );

    /** Claim the relay delivery inside the dedupe transaction for pending/coalesced outcomes. */
    const claimForCoalescedOutcome = Effect.fnUntraced(function* (outcome: string) {
      if (
        (outcome === "pending" || outcome === "coalesced" || outcome === "coalesced_unlogged") &&
        !(yield* claimInTx)
      ) {
        return yield* Effect.fail("relay_duplicate" as const);
      }
    });

    /** Claim relay delivery and persist an immediate delivery as 'dispatching' in one transaction. */
    const claimAndInsertImmediatePending = Effect.fnUntraced(function* (entry: {
      readonly deliveryId: string;
      readonly dueAtMs: number;
      readonly taskJson: string;
      readonly requestJson: string;
    }) {
      if (!(yield* claimInTx)) return yield* Effect.fail("relay_duplicate" as const);
      yield* sql`
        INSERT INTO scheduled_task_webhook_pending (
          delivery_id, task_id, coalesce_key, due_at, state, task_json, request_json, delivery_ids_json
        ) VALUES (
          ${entry.deliveryId}, ${taskId}, ${""}, ${entry.dueAtMs}, ${"dispatching"},
          ${entry.taskJson}, ${entry.requestJson}, json_array(${entry.deliveryId})
        )
        ON CONFLICT (delivery_id) DO UPDATE SET
          task_id = excluded.task_id, coalesce_key = excluded.coalesce_key,
          due_at = excluded.due_at, state = excluded.state, task_json = excluded.task_json,
          request_json = excluded.request_json, delivery_ids_json = excluded.delivery_ids_json
        WHERE scheduled_task_webhook_pending.state = 'failed'
      `;
    });

    return {
      isAlreadyClaimed,
      hasClaimInTx,
      refusePermanently,
      admit,
      claimForCoalescedOutcome,
      claimAndInsertImmediatePending,
    };
  };

  /**
   * Reserve/rerun a single per-task pending worker in `serviceScope`, draining rows atomically
   * so exiting workers never miss newly persisted rows.
   */
  const startPendingWorker = <E>(
    taskId: ScheduledTaskId,
    runLoop: (shouldRerunIfEmpty: Effect.Effect<boolean>) => Effect.Effect<void, E>,
  ) => {
    const workerToken = Symbol();
    const shouldRerunIfEmpty = Ref.modify(pendingInFlight, (active) => {
      const current = active.get(taskId);
      if (current?.token === workerToken && current.rerun) {
        return [true, new Map(active).set(taskId, { token: workerToken, rerun: false })] as const;
      }
      if (current?.token !== workerToken) return [false, active] as const;
      const next = new Map(active);
      next.delete(taskId);
      return [false, next] as const;
    });

    // The worker owns its reservation, so an interrupt anywhere still releases it.
    return Effect.acquireUseRelease(
      Ref.modify(pendingInFlight, (active) => {
        const current = active.get(taskId);
        return current !== undefined
          ? ([false, new Map(active).set(taskId, { ...current, rerun: true })] as const)
          : ([true, new Map(active).set(taskId, { token: workerToken, rerun: false })] as const);
      }),
      (reserved) =>
        reserved
          ? webhookPermit(taskId).pipe(
              Effect.flatMap((permit) => runLoop(shouldRerunIfEmpty).pipe(permit.withPermits(1))),
              Effect.catch((cause) =>
                Effect.logWarning("Pending webhook dispatch failed", { cause }),
              ),
              // A relay-delivered webhook is traced to the relay; the run it starts is local work
              // whose spans carry workspace paths.
              withLocalTracing,
              Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                root: true,
              }),
            )
          : Effect.void,
      (reserved) =>
        reserved
          ? Ref.update(pendingInFlight, (active) => {
              if (active.get(taskId)?.token !== workerToken) return active;
              const next = new Map(active);
              next.delete(taskId);
              return next;
            })
          : Effect.void,
    ).pipe(Effect.forkIn(serviceScope));
  };

  return {
    deleteFailedPendingRow,
    deleteCompletedOrFailedPendingRow,
    encodeImmediatePending,
    makeDeliveryRelay,
    startPendingWorker,
  };
});
