/**
 * Fork add-on(serve-efficiency): idle/empty gating and 5-minute routine cadence for
 * `ThreadPullRequestService` plus zero-watch fast return for `PullRequestWatchReactor`.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export const FORK_THREAD_PR_SWEEP_INTERVAL = "5 minutes" as const;

const THREAD_ACTIVATING_EVENTS: ReadonlySet<string> = new Set([
  "thread.created",
  "thread.unarchived",
  "thread.metadata-updated",
  "thread.unsettled",
  "checkpoint.captured",
  "checkpoint-scope.created",
  "run.updated",
]);

const WATCH_ACTIVATING_EVENTS: ReadonlySet<string> = new Set([
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  "thread.unarchived",
  "thread.created",
]);

export interface ThreadPrSweepWorker {
  readonly enqueue: (request: {
    readonly threadId: ThreadId | null;
    readonly refresh: boolean;
    readonly backfill?: boolean;
  }) => Effect.Effect<void>;
  readonly drain: Effect.Effect<void>;
}

export function makeThreadPullRequestSweepGate() {
  let hasCandidateThreads = true;

  const recordSweep = (
    threadId: ThreadId | null,
    candidateCount: number,
    pendingBackfillCount: number,
  ): void => {
    if (threadId === null) {
      hasCandidateThreads = candidateCount > 0 || pendingBackfillCount > 0;
    } else {
      hasCandidateThreads = true;
    }
  };

  const onDomainEvent = (eventType: string): void => {
    if (THREAD_ACTIVATING_EVENTS.has(eventType)) {
      hasCandidateThreads = true;
    }
  };

  const runPeriodicSweeps = Effect.fnUntraced(function* (input: {
    readonly worker: ThreadPrSweepWorker;
    readonly shouldRunOpportunisticWork: Effect.Effect<boolean>;
    readonly hasPendingWork: () => boolean;
    readonly interval?: Duration.Input;
  }) {
    yield* input.worker.enqueue({ threadId: null, refresh: false, backfill: true });
    yield* input.worker.drain;
    const interval = input.interval ?? FORK_THREAD_PR_SWEEP_INTERVAL;
    while (true) {
      yield* Effect.sleep(interval);
      if (!hasCandidateThreads && !input.hasPendingWork()) continue;
      if (!(yield* input.shouldRunOpportunisticWork)) continue;
      yield* input.worker.enqueue({ threadId: null, refresh: false });
      yield* input.worker.drain;
    }
  });

  return { recordSweep, onDomainEvent, runPeriodicSweeps };
}

export function makeWatchSweepGate() {
  let mayHaveWatches = true;

  const onLifecycleEvent = (eventType: string): void => {
    if (WATCH_ACTIVATING_EVENTS.has(eventType) || eventType.startsWith("thread.handoff")) {
      mayHaveWatches = true;
    }
  };

  const runSweepLoop = Effect.fnUntraced(function* <A, E, R>(input: {
    readonly interval: Duration.Input;
    readonly hasActiveWatches: () => boolean;
    readonly runSweep: Effect.Effect<A, E, R>;
  }) {
    while (true) {
      if (mayHaveWatches || input.hasActiveWatches()) {
        mayHaveWatches = false;
        yield* input.runSweep;
        if (input.hasActiveWatches()) {
          mayHaveWatches = true;
        }
      }
      yield* Effect.sleep(input.interval);
    }
  });

  return { onLifecycleEvent, runSweepLoop };
}
