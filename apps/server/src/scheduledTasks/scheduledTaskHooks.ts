/**
 * Fork add-on(serve-efficiency): transactional relay-claimed webhook admission,
 * durable immediate pending dispatch, and per-task pending worker draining.
 */
import { MessageId, type ScheduledTaskId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type {
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskWebhookDeliveryId,
  ScheduledTaskWebhookDeliveryOutcome,
} from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import * as Cause from "effect/Cause";
import * as Mac from "effect/crypto/Mac";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import type { WebhookDeliveryOutcome, WebhookTriggerRequest } from "./ScheduledTaskService.ts";
import * as ScheduledTaskServiceHooks from "./ScheduledTaskServiceHooks.ts";
import {
  acceptImmediateWebhookDedupe,
  acceptWebhookDedupe,
  decodePendingRequest,
  decodePendingTask,
  dedupeError,
  encodePendingTask,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { renderWebhookPrompt } from "./webhookTemplate.ts";
import { verifyWebhookSignature } from "./webhookVerification.ts";

const WEBHOOK_MAX_QUEUED_PER_TASK = 20;

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

const iso = (value: DateTime.DateTime): string => DateTime.formatIso(DateTime.toUtc(value));

/** Remove a failed pending row atomically with its relay claim so immediate redelivery never collides. */
export const deleteFailedPendingRow = (sql: SqlClient.SqlClient, deliveryId: string) =>
  sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${deliveryId}`.pipe(
    Effect.asVoid,
    Effect.mapError(dedupeError),
  );

export interface ScheduledTaskHooksDeps {
  readonly sql: SqlClient.SqlClient;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly mac: Mac.Mac["Service"];
  readonly serviceScope: Scope.Scope;
  readonly webhookPermit: (id: ScheduledTaskId) => Effect.Effect<Semaphore.Semaphore>;
  readonly taskError: (
    message: string,
    input?: { readonly taskId?: ScheduledTaskId; readonly cause?: unknown },
  ) => ScheduledTaskError;
  readonly webhookQueued: Ref.Ref<ReadonlyMap<string, number>>;
  readonly webhookRateWindows: Ref.Ref<ReadonlyMap<ScheduledTaskId, RateWindow>>;
  readonly webhookRejectedRateWindows: Ref.Ref<ReadonlyMap<ScheduledTaskId, RateWindow>>;
  readonly takeRateSlot: (
    id: ScheduledTaskId,
    nowMs: number,
    rateWindows?: Ref.Ref<ReadonlyMap<ScheduledTaskId, RateWindow>>,
    reservation?: { at: number },
  ) => Effect.Effect<"allowed" | "first_rejected" | "rejected">;
  readonly takeDedupeLogSlot: (id: ScheduledTaskId, nowMs: number) => Effect.Effect<boolean>;
  readonly takeFilteredLogSlot: (id: ScheduledTaskId, nowMs: number) => Effect.Effect<boolean>;
  readonly recordDelivery: (input: {
    readonly id: string;
    readonly taskId: ScheduledTaskId;
    readonly receivedAt: string;
    readonly request: WebhookTriggerRequest;
    readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
    readonly signatureVerified: boolean;
    readonly missing: ReadonlyArray<string>;
    readonly renderedPrompt: string | null;
    readonly error?: string;
  }) => Effect.Effect<void, ScheduledTaskError>;
  readonly replaceDeliveryRequest: (
    deliveryId: string,
    request: WebhookTriggerRequest,
  ) => Effect.Effect<void, ScheduledTaskError>;
  readonly releaseReplay: (deliveryId: string) => Effect.Effect<void, ScheduledTaskError>;
  readonly findTask: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
  readonly markDeliveryFailed: (deliveryId: string, message: string) => Effect.Effect<void>;
  readonly releaseFailedDelivery: (deliveryId: string) => Effect.Effect<void, ScheduledTaskError>;
  readonly runWebhookDelivery: (
    task: ScheduledTask,
    deliveryId: string,
    prompt: string,
  ) => Effect.Effect<boolean, ScheduledTaskError>;
  readonly notifyChanged: Effect.Effect<void>;
  readonly watchRunOutcome: (
    taskId: ScheduledTaskId,
    startedAtIso: string,
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<void>;
  readonly recoveredWebhookThread: Statement.Fragment;
  readonly loggedWebhookPrompt: (prompt: string) => string;
  readonly encodeMissingFieldsJson: (input: ReadonlyArray<string>) => string;
  readonly promptTooLong: string;
  readonly webhookRateLimitPerMinute: number;
}

export const make = Effect.fnUntraced(function* (deps: ScheduledTaskHooksDeps) {
  const {
    sql,
    random,
    mac,
    serviceScope,
    webhookPermit,
    taskError,
    webhookQueued,
    webhookRateWindows,
    webhookRejectedRateWindows,
    takeRateSlot,
    takeDedupeLogSlot,
    takeFilteredLogSlot,
    recordDelivery,
    replaceDeliveryRequest,
    releaseReplay,
    findTask,
    markDeliveryFailed,
    releaseFailedDelivery,
    runWebhookDelivery,
    notifyChanged,
    watchRunOutcome,
    recoveredWebhookThread,
    loggedWebhookPrompt,
    encodeMissingFieldsJson,
    promptTooLong,
    webhookRateLimitPerMinute,
  } = deps;

  const coreHooks = yield* ScheduledTaskServiceHooks.make({
    sql,
    serviceScope,
    webhookPermit,
    withLocalTracing,
    taskError,
  });

  const startPendingWorker = (taskId: ScheduledTaskId) =>
    coreHooks.startPendingWorker(taskId, (shouldRerunIfEmpty) =>
      Effect.gen(function* () {
        while (true) {
          const [entry] = yield* sql<{
            delivery_id: string;
            task_json: string;
            request_json: string;
            state: string;
          }>`
            SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
            WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
          `.pipe(NodeSqliteClient.readOnly);
          if (entry === undefined) {
            if (yield* shouldRerunIfEmpty) continue;
            return;
          }
          const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
          if (entry.state === "completed" || entry.state === "failed") {
            if (entry.state === "failed") {
              yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
              yield* releaseFailedDelivery(entry.delivery_id);
            }
            yield* remove;
            continue;
          }
          // An accepted command belongs to its original thread, even if the task was rebound.
          // Finish its bookkeeping before parsing or dispatching the pending request again.
          if (entry.state === "running") {
            const fireKey = `${taskId}:webhook:${entry.delivery_id}`;
            const [receipt] = yield* sql<{ aggregate_id: ThreadId }>`
              SELECT aggregate_id FROM orchestration_command_receipts
              WHERE command_id = ${`scheduled-task:${fireKey}`} AND status = 'accepted'
            `.pipe(NodeSqliteClient.readOnly);
            if (receipt !== undefined) {
              const threadId = receipt.aggregate_id;
              const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
              const [recorded] = yield* sql.withTransaction(
                Effect.gen(function* () {
                  // Count each running window once, even when a newer run owns the outcome.
                  const counted = yield* sql`
                    UPDATE scheduled_tasks SET run_count = run_count + 1
                    WHERE task_id = ${taskId} AND EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE delivery_id = ${entry.delivery_id} AND state = 'running'
                    ) RETURNING task_id
                  `;
                  if (counted.length === 0) return [];
                  yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL
                    WHERE delivery_id = ${entry.delivery_id}`;
                  const latest = yield* sql<{ last_run_at: string }>`
                    UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL,
                      thread_id = ${recoveredWebhookThread}, pending_outcome_thread_id = ${threadId},
                      pending_outcome_message_id = ${messageId}
                    WHERE task_id = ${taskId} AND last_run_webhook_delivery_id = ${entry.delivery_id}
                    RETURNING last_run_at
                  `;
                  yield* remove;
                  return latest;
                }),
              );
              yield* notifyChanged;
              if (recorded !== undefined) {
                yield* watchRunOutcome(taskId, recorded.last_run_at, threadId, messageId);
              }
              continue;
            }
          }
          const prepared = yield* Effect.gen(function* () {
            // A running row was already sent, so recovery keeps the prompt it was sent with.
            const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
            const snapshot = yield* decodePendingTask(entry.task_json);
            // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
            const task =
              current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                ? { ...snapshot, prompt: current.prompt }
                : snapshot;
            const request = yield* decodePendingRequest(entry.request_json);
            const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
            return {
              task,
              taskJson: task === snapshot ? null : yield* encodePendingTask(task),
              rendered: renderWebhookPrompt(task.prompt, request, frameId),
            };
          }).pipe(Effect.exit);
          if (Exit.isFailure(prepared)) {
            if (Cause.hasInterruptsOnly(prepared.cause))
              return yield* Effect.failCause(prepared.cause);
            yield* markDeliveryFailed(
              entry.delivery_id,
              "The pending webhook payload could not be prepared.",
            );
            yield* releaseFailedDelivery(entry.delivery_id);
            yield* remove;
            continue;
          }
          const { task, taskJson, rendered } = prepared.value;
          if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            yield* markDeliveryFailed(entry.delivery_id, promptTooLong);
            yield* releaseFailedDelivery(entry.delivery_id);
            yield* remove;
          } else {
            if (taskJson !== null)
              yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = ${taskJson} WHERE delivery_id = ${entry.delivery_id}`;
            yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
            if (!(yield* runWebhookDelivery(task, entry.delivery_id, rendered.prompt))) return;
            yield* coreHooks.deleteCompletedOrFailedPendingRow(entry.delivery_id);
          }
        }
      }),
    );

  const admitWebhook = Effect.fnUntraced(function* (input: {
    readonly task: ScheduledTask;
    readonly schedule: Extract<ScheduledTask["schedule"], { readonly type: "webhook" }>;
    readonly webhookSecret: string | null;
    readonly request: WebhookTriggerRequest;
    readonly now: DateTime.DateTime;
    readonly receivedAt: DateTime.DateTime;
    readonly deliveryId: ScheduledTaskWebhookDeliveryId;
    readonly observe: (outcome: WebhookDeliveryOutcome) => Effect.Effect<void>;
  }) {
    const { task, schedule, webhookSecret, request, now, receivedAt, deliveryId, observe } = input;
    const relay = coreHooks.makeDeliveryRelay({
      taskId: task.id,
      relayDeliveryId: request.relayDeliveryId,
      nowIso: iso(now),
      expireBeforeIso: iso(DateTime.subtract(now, { hours: 48 })),
    });
    // From the claim until the run is forked nothing may interrupt: a request dropped in
    // between (the relay hangs up after its timeout) would leave a claimed delivery that never
    // runs, or a queue slot that is never released.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (yield* relay.isAlreadyClaimed) {
          yield* observe("duplicate");
          return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
        }
        const log = (
          outcome: ScheduledTaskWebhookDeliveryOutcome,
          details: {
            readonly signatureVerified?: boolean;
            readonly missing?: ReadonlyArray<string>;
            readonly renderedPrompt?: string;
            readonly error?: string;
          } = {},
        ) =>
          recordDelivery({
            id: deliveryId,
            taskId: task.id,
            receivedAt: iso(receivedAt),
            request,
            outcome,
            signatureVerified: details.signatureVerified ?? false,
            missing: details.missing ?? [],
            renderedPrompt: details.renderedPrompt ?? null,
            ...(details.error === undefined ? {} : { error: details.error }),
          });

        // Reject floods before signature work or rejection-log writes; valid
        // deliveries give this reservation back once validation succeeds.
        const rejectionReservation = { at: DateTime.toEpochMillis(now) };
        const rejectionSlot = yield* takeRateSlot(
          task.id,
          DateTime.toEpochMillis(now),
          webhookRejectedRateWindows,
          rejectionReservation,
        );
        if (rejectionSlot !== "allowed") {
          if (rejectionSlot === "first_rejected") yield* log("rate_limited");
          yield* observe("rate_limited");
          return { _tag: "rate_limited", outcome: "rate_limited" } as const;
        }
        if (!task.enabled)
          return yield* relay.refusePermanently("disabled", log, observe, deliveryId);
        const signature = schedule.signature;
        if (signature !== null) {
          const verified =
            webhookSecret !== null &&
            (yield* verifyWebhookSignature({
              signature,
              secret: webhookSecret,
              headers: request.headers,
              body: request.body,
            }).pipe(Effect.provideService(Mac.Mac, mac)));
          if (!verified)
            return yield* relay.refusePermanently("rejected_signature", log, observe, deliveryId);
        }
        const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
        if (
          maxAgeMinutes !== null &&
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) > maxAgeMinutes * 60_000
        ) {
          return yield* relay.refusePermanently("expired", log, observe, deliveryId, {
            signatureVerified: signature !== null,
          });
        }

        const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
          const current = windows.get(task.id);
          if (current === undefined) return windows;
          return new Map(windows).set(task.id, {
            ...current,
            accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
          });
        });

        const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
        if (failedFilter !== null) {
          if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
            yield* log("filtered", {
              signatureVerified: signature !== null,
              error: describeFailedWebhookFilter(failedFilter),
            });
          }
          yield* refundRejectionSlot;
          yield* observe("filtered");
          return { _tag: "accepted" as const, deliveryId, outcome: "filtered" as const };
        }

        const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
        if (
          schedule.dedupe === undefined &&
          (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
            .length ?? 0) >= webhookRateLimitPerMinute
        ) {
          if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
            yield* log("rate_limited");
          yield* observe("rate_limited");
          return { _tag: "rate_limited", outcome: "rate_limited" } as const;
        }
        const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
          Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
        );
        const queueKey = `${task.id}\u0000${task.createdAt}`;
        const checkCapacity = Effect.gen(function* () {
          const [row] = yield* sql<{
            count: number;
          }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
            WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
          if (
            (row?.count ?? 0) + ((yield* Ref.get(webhookQueued)).get(queueKey) ?? 0) >=
            WEBHOOK_MAX_QUEUED_PER_TASK
          )
            return yield* Effect.fail("queue_full" as const);
        }).pipe(Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))));
        const admit = relay.admit;
        const deduped =
          schedule.dedupe === undefined
            ? "run"
            : yield* admit(
                Effect.gen(function* () {
                  if (yield* relay.hasClaimInTx) return "relay_duplicate" as const;
                  const outcome = yield* acceptWebhookDedupe(
                    task,
                    request,
                    deliveryId,
                    DateTime.toEpochMillis(now),
                    reserve,
                    takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                    checkCapacity,
                    (ownerId) => replaceDeliveryRequest(ownerId, request),
                  ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                  yield* relay.claimForCoalescedOutcome(outcome);
                  if (
                    outcome === "pending" ||
                    outcome === "coalesced" ||
                    (outcome === "duplicate" &&
                      (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now))))
                  )
                    yield* log(outcome === "pending" ? "accepted" : outcome, {
                      signatureVerified: signature !== null,
                    });
                  return outcome;
                }),
              );
        if (typeof deduped !== "string") {
          yield* refundRejectionSlot;
          if (deduped.log) yield* log("rate_limited");
          yield* observe(deduped.outcome);
          return { _tag: "rate_limited", outcome: deduped.outcome } as const;
        }
        if (deduped !== "run") {
          if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
            yield* refundRejectionSlot;
          const outcome =
            deduped === "relay_duplicate"
              ? "duplicate"
              : deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
          yield* observe(outcome);
          return { _tag: "accepted", deliveryId, outcome } as const;
        }
        const frameId = yield* random.randomBytes(6).pipe(
          Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
          Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
        );
        const rendered = renderWebhookPrompt(task.prompt, request, frameId);
        // Providers trim the prompt before checking, so whitespace around it is free.
        if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
          yield* log("dispatch_failed", {
            signatureVerified: signature !== null,
            missing: rendered.missing,
            renderedPrompt: rendered.prompt,
            error: promptTooLong,
          });
          yield* releaseReplay(deliveryId);
          yield* observe("prompt_too_long");
          return { _tag: "accepted" as const, deliveryId, outcome: "prompt_too_long" as const };
        }
        // Bound the deliveries one task holds, so steady traffic to a stuck task cannot pile up parked fibers.
        yield* refundRejectionSlot;
        const immediatePayload = yield* coreHooks.encodeImmediatePending(task, request);
        // Serialize immediate reservations with persisted window admission.
        const reserveImmediate = Effect.gen(function* () {
          yield* checkCapacity;
          yield* reserve;
        });
        const admitted = yield* admit(
          Effect.gen(function* () {
            if (yield* relay.hasClaimInTx) return "relay_duplicate" as const;
            const outcome = yield* acceptImmediateWebhookDedupe(
              task,
              request,
              deliveryId,
              DateTime.toEpochMillis(now),
              reserveImmediate,
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            if (outcome === "duplicate") {
              if (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                yield* log("duplicate", { signatureVerified: signature !== null });
            } else {
              yield* relay.claimAndInsertImmediatePending({
                deliveryId,
                dueAtMs: DateTime.toEpochMillis(now),
                taskJson: immediatePayload.taskJson,
                requestJson: immediatePayload.requestJson,
              });
              yield* log("accepted", {
                signatureVerified: signature !== null,
                missing: rendered.missing,
                renderedPrompt: rendered.prompt,
              });
            }
            return outcome;
          }),
        );
        if (typeof admitted !== "string") {
          if (admitted.log) yield* log("rate_limited");
          yield* observe(admitted.outcome);
          return { _tag: "rate_limited", outcome: admitted.outcome } as const;
        }
        if (admitted === "duplicate" || admitted === "relay_duplicate") {
          yield* observe("duplicate");
          return { _tag: "accepted", deliveryId, outcome: "duplicate" } as const;
        }
        yield* observe("accepted");
        yield* startPendingWorker(task.id);
        return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
      }),
    );
  });

  return {
    admitWebhook,
    startPendingWorker,
  };
});
