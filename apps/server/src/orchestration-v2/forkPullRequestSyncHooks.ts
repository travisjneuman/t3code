/**
 * Fork add-on(serve-efficiency): idle and empty-link gating for periodic pull-request
 * sync sweeps, extracted from `PullRequestSyncReactor.ts`.
 *
 * @module orchestration-v2/forkPullRequestSyncHooks
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";

const LINK_ACTIVATING_EVENTS: ReadonlySet<string> = new Set([
  "thread.pull-request-link-updated",
  "thread.created",
  "thread.pull-request-synced",
  "thread.unarchived",
  "thread.unsettled",
]);

export interface PullRequestSweepWorker {
  readonly enqueue: (scope: "all" | "requested") => Effect.Effect<void>;
  readonly drain: Effect.Effect<void>;
}

export const makeSweepGate = Effect.gen(function* () {
  const backgroundPolicy = yield* Effect.serviceOption(BackgroundPolicy.BackgroundPolicy);
  let hasKnownLinks = true;

  const recordSweep = (scope: "all" | "requested", groupCount: number): void => {
    if (scope === "all") {
      hasKnownLinks = groupCount > 0;
    } else {
      hasKnownLinks = true;
    }
  };

  const onReactorEvent = (eventType: string): void => {
    if (LINK_ACTIVATING_EVENTS.has(eventType)) {
      hasKnownLinks = true;
    }
  };

  // Run once on start, then gate 1-minute sweeps when idle or when no PR links exist.
  const runPeriodicSweeps = Effect.fnUntraced(function* (
    worker: PullRequestSweepWorker,
    hasPendingRequests: () => boolean,
  ) {
    yield* worker.enqueue("all");
    yield* worker.drain;
    yield* Effect.gen(function* () {
      if (!hasKnownLinks && !hasPendingRequests()) return;
      if (
        Option.isSome(backgroundPolicy) &&
        !(yield* backgroundPolicy.value.shouldRunOpportunisticWork)
      ) {
        return;
      }
      yield* worker.enqueue("all");
      yield* worker.drain;
    }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.delay("1 minute"), Effect.asVoid);
  });

  return { recordSweep, onReactorEvent, runPeriodicSweeps };
});
