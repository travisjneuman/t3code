/**
 * Fork add-on(serve-efficiency): transactional relay-claimed webhook admission,
 * durable immediate pending dispatch, immediate-delivery pending_window filtering,
 * and per-task pending worker draining.
 */
import { MessageId, ScheduledTaskId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTask,
  type ScheduledTaskError,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskWebhookDeliverySummary,
} from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { routineSpan } from "@t3tools/shared/observability";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as Metrics from "../observability/Metrics.ts";
import type * as DueHint from "../scheduling/DueHint.ts";
import type * as Scheduler from "../scheduling/Scheduler.ts";
import type {
  WebhookDeliveryOutcome,
  WebhookTriggerRequest,
  WebhookTriggerResult,
} from "./ScheduledTaskService.ts";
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
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";

const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

interface WebhookDeliverySummaryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly headers_json: string;
  readonly body_bytes: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly pending_window: number;
  readonly error: string | null;
}

interface WebhookDeliveryRow extends WebhookDeliverySummaryRow {
  readonly query: string;
  readonly body: string;
  readonly body_truncated: number;
  readonly rendered_prompt: string | null;
}

export interface ScheduledTaskRowWebhookInfo {
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
}

const iso = (value: DateTime.DateTime): string => DateTime.formatIso(DateTime.toUtc(value));

const isWebhookDeliverySkipped = (
  error: unknown,
): error is { readonly _tag: "WebhookDeliverySkipped"; readonly reason: string } =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "WebhookDeliverySkipped" &&
  "reason" in error &&
  typeof error.reason === "string";

export interface ScheduledTaskHooksDeps<
  TRow extends ScheduledTaskRowWebhookInfo,
  TGetRowsError = never,
  TRunWebhookTaskError = never,
> {
  readonly sql: SqlClient.SqlClient;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly digest: Digest.Digest["Service"];
  readonly mac: Mac.Mac["Service"];
  readonly serviceScope: Scope.Scope;
  readonly scheduler: Scheduler.Scheduler["Service"];
  readonly pendingWebhooks: ReturnType<typeof DueHint.make>;
  readonly webhookPolicyBlock: string | undefined;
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
  readonly getRows: (id: ScheduledTaskId) => Effect.Effect<ReadonlyArray<TRow>, TGetRowsError>;
  readonly decodeRow: (row: TRow) => Effect.Effect<ScheduledTask, ScheduledTaskError>;
  readonly findTask: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
  readonly markDeliveryFailed: (deliveryId: string, message: string) => Effect.Effect<void>;
  readonly runWebhookTask: (
    task: ScheduledTask,
    webhook: {
      readonly deliveryId: string;
      readonly prompt: string;
      readonly dispatched: Ref.Ref<boolean>;
    },
  ) => Effect.Effect<{ readonly dispatchFailed: boolean }, TRunWebhookTaskError>;
  readonly observeDelivery: (
    request: WebhookTriggerRequest,
    outcome: WebhookDeliveryOutcome,
    receivedAt: DateTime.DateTime | undefined,
    now: DateTime.DateTime | undefined,
  ) => Effect.Effect<void>;
  readonly notifyChanged: Effect.Effect<void>;
  readonly watchRunOutcome: (
    taskId: ScheduledTaskId,
    startedAtIso: string,
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<void>;
  readonly recoveredWebhookThread: Statement.Fragment;
  readonly deliveryHeaders: (row: WebhookDeliverySummaryRow) => Readonly<Record<string, string>>;
  readonly decodeDeliverySummary: (
    row: WebhookDeliverySummaryRow,
  ) => ScheduledTaskWebhookDeliverySummary;
  readonly legacyDeliveryOutcomes: ReadonlySet<string>;
  readonly localNow: Effect.Effect<DateTime.Zoned>;
  readonly loggedWebhookPrompt: (prompt: string) => string;
  readonly encodeMissingFieldsJson: (input: ReadonlyArray<string>) => string;
  readonly promptTooLong: string;
  readonly webhookRateLimitPerMinute: number;
}

export const make = Effect.fnUntraced(function* <
  TRow extends ScheduledTaskRowWebhookInfo,
  TGetRowsError,
  TRunWebhookTaskError,
>(deps: ScheduledTaskHooksDeps<TRow, TGetRowsError, TRunWebhookTaskError>) {
  const {
    sql,
    random,
    digest,
    mac,
    serviceScope,
    scheduler,
    pendingWebhooks,
    webhookPolicyBlock,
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
    getRows,
    decodeRow,
    findTask,
    markDeliveryFailed,
    runWebhookTask,
    observeDelivery,
    notifyChanged,
    watchRunOutcome,
    recoveredWebhookThread,
    deliveryHeaders,
    decodeDeliverySummary,
    legacyDeliveryOutcomes,
    localNow,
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

  const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
    function* (deliveryId: string) {
      yield* releaseReplay(deliveryId);
      yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
        SELECT substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
        WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
      )`.pipe(Effect.mapError(dedupeError));
      if (deliveryId.startsWith("delivery:relay:"))
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${deliveryId.slice("delivery:relay:".length)}`.pipe(
          Effect.mapError(dedupeError),
        );
      yield* coreHooks.deleteFailedPendingRow(deliveryId);
    },
    (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
  );

  const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
    task: ScheduledTask,
    deliveryId: string,
    prompt: string,
  ) {
    const runOutcome = (outcome: "started" | "skipped" | "failed") =>
      Effect.all([
        Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
        Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
      ]);
    const dispatched = yield* Ref.make(false);
    return yield* runWebhookTask(task, { deliveryId, prompt, dispatched }).pipe(
      Effect.flatMap(({ dispatchFailed }) =>
        dispatchFailed
          ? runOutcome("failed").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, "The run failed to start.")),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
            )
          : runOutcome("started"),
      ),
      Effect.catchIf(isWebhookDeliverySkipped, (skipped) =>
        runOutcome("skipped").pipe(
          Effect.andThen(
            markDeliveryFailed(
              deliveryId,
              isWebhookDeliverySkipped(skipped) ? skipped.reason : String(skipped),
            ),
          ),
          Effect.andThen(releaseFailedDelivery(deliveryId)),
        ),
      ),
      Effect.as(true),
      // Dispatch success owns the replay key even if later bookkeeping fails.
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const started = yield* Ref.get(dispatched);
          yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
          yield* runOutcome(started ? "started" : "failed");
          yield* markDeliveryFailed(
            deliveryId,
            started
              ? "The run started, but completion could not be recorded."
              : "The run failed to start.",
          );
          if (!started) {
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const counted =
                    yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'failed'
              WHERE delivery_id = ${deliveryId} AND state = 'running' RETURNING delivery_id`;
                  if (counted.length > 0)
                    yield* sql`UPDATE scheduled_tasks SET run_count = run_count + 1
              WHERE task_id = ${task.id} AND created_at = ${task.createdAt}`;
                }),
              )
              .pipe(Effect.mapError(dedupeError));
            yield* releaseFailedDelivery(deliveryId);
          }
          // Pending windows retry the same command id to finish bookkeeping.
          return !started;
        }),
      ),
    );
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
  }): Effect.fn.Return<WebhookTriggerResult, ScheduledTaskError> {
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

  // Exclude immediate deliveries (empty coalesce_key) from being labeled coalesced.
  const listWebhookDeliveries = (
    input: ScheduledTaskListWebhookDeliveriesInput,
  ): Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError> =>
    sql<WebhookDeliverySummaryRow>`
      SELECT
        d.delivery_id, d.task_id, d.received_at, d.method, d.headers_json,
        d.body_bytes, d.outcome, d.signature_verified, d.missing_fields_json, d.error,
        EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
          WHERE p.delivery_id = d.delivery_id AND p.coalesce_key <> '' AND p.state IN ('pending', 'dispatching')) AS pending_window
      FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
      ORDER BY received_at DESC, rowid DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => ({
        deliveries: rows
          .filter(
            (row) => input.acceptAnyOutcome === true || legacyDeliveryOutcomes.has(row.outcome),
          )
          .map(decodeDeliverySummary),
      })),
      Effect.mapError((cause) =>
        taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
      ),
    );

  // Exclude immediate deliveries (empty coalesce_key) from being labeled coalesced.
  const getWebhookDelivery = Effect.fn("ScheduledTaskService.getWebhookDelivery")(function* (
    input: ScheduledTaskGetWebhookDeliveryInput,
  ): Effect.fn.Return<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError> {
    const rows = yield* sql<WebhookDeliveryRow>`
      SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
        WHERE p.delivery_id = d.delivery_id AND p.coalesce_key <> '' AND p.state IN ('pending', 'dispatching')) AS pending_window
      FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) =>
        taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
      ),
    );
    const row = rows[0];
    if (
      row === undefined ||
      (input.acceptAnyOutcome !== true && !legacyDeliveryOutcomes.has(row.outcome))
    ) {
      return yield* taskError("Webhook delivery not found.", { taskId: input.id });
    }
    return {
      delivery: {
        ...decodeDeliverySummary(row),
        query: row.query,
        headers: deliveryHeaders(row),
        body: row.body,
        bodyTruncated: row.body_truncated === 1,
        renderedPrompt: row.rendered_prompt,
      },
    };
  });

  // triggerWebhook owns the operation span and its task-id annotation.
  const triggerWebhookUnobserved = Effect.fnUntraced(function* (request: WebhookTriggerRequest) {
    // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
    if (webhookPolicyBlock !== undefined) {
      return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
        Effect.as({ _tag: "blocked_by_policy" as const }),
      );
    }
    const taskId = decodeTaskId(request.hookId);
    const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
      Effect.as({ _tag: "not_found" as const }),
    );
    if (Option.isNone(taskId)) return yield* notFound;
    const rows = yield* getRows(taskId.value).pipe(
      Effect.mapError((cause) =>
        taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
      ),
    );
    const row = rows[0];
    // A wrong token is indistinguishable from an unknown hook, so the URL
    // does not reveal which hooks exist.
    if (
      row === undefined ||
      row.webhook_token === null ||
      !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
        Effect.provideService(Digest.Digest, digest),
      ))
    ) {
      return yield* notFound;
    }
    const task = yield* decodeRow(row);
    yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
    const schedule = task.schedule;
    if (schedule.type !== "webhook") return yield* notFound;

    const now = yield* localNow;
    // Anyone can reach the tunnel directly and set the relay's header, so
    // a receive time is never later than now: a future one would pin the
    // delivery in the log and slip past the task's max age.
    const receivedAt =
      request.receivedAt === undefined
        ? now
        : DateTime.min(
            Option.getOrElse(DateTime.make(request.receivedAt), () => now),
            now,
          );
    const observe = (outcome: WebhookDeliveryOutcome) =>
      observeDelivery(request, outcome, receivedAt, now);
    const deliveryId = ScheduledTaskWebhookDeliveryId.make(
      request.relayDeliveryId === undefined
        ? `delivery:${yield* random
            .uuidV4()
            .pipe(
              Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
            )}`
        : `delivery:relay:${request.relayDeliveryId}`,
    );
    return yield* admitWebhook({
      task,
      schedule,
      webhookSecret: row.webhook_secret,
      request,
      now,
      receivedAt,
      deliveryId,
      observe,
    });
  });

  const triggerWebhook = (
    request: WebhookTriggerRequest,
  ): Effect.Effect<WebhookTriggerResult, ScheduledTaskError> =>
    triggerWebhookUnobserved(request).pipe(
      // Accepted deliveries may have queued a coalescing window.
      Effect.ensuring(pendingWebhooks.invalidate),
      Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
      Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
      Effect.withSpan("ScheduledTaskService.triggerWebhook", {
        attributes: {
          "scheduled_task.webhook.method": request.method,
          "scheduled_task.webhook.body_bytes": request.body.byteLength,
          "scheduled_task.webhook.source":
            request.relayDeliveryId === undefined ? "direct" : "relay",
        },
      }),
    );

  const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks", {
    attributes: routineSpan,
  })(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (yield* pendingWebhooks.isIdle(now)) return;
    const readVersion = yield* pendingWebhooks.version;
    yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'pending' AND due_at <= ${now}`;
    const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
      SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
    `.pipe(NodeSqliteClient.readOnly);
    // Workers can leave rows behind to retry, so keep polling while any are claimed.
    if (tasks.length === 0) {
      const [next] = yield* sql<{ due_at: number | null }>`
        SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state = 'pending'
      `.pipe(NodeSqliteClient.readOnly);
      yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
    }
    yield* Effect.forEach(tasks, ({ task_id: taskId }) => startPendingWorker(taskId), {
      discard: true,
    });
  });

  yield* scheduler
    .register("webhook-coalescing", dispatchPending())
    .pipe(Effect.provideService(Scope.Scope, serviceScope));

  return {
    listWebhookDeliveries,
    getWebhookDelivery,
    triggerWebhook,
  };
});
