/**
 * Fork add-on(serve-efficiency): gates 1-minute thread-settlement sweeps when idle or
 * empty and resets the fast path on wakeups, extracted from `ThreadSettlementService.ts`.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { forkParked } from "../serverActivation.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import type * as PullRequestService from "../pullRequest/PullRequestService.ts";
import type * as ServerSettings from "../serverSettings.ts";

export const withProjections = Effect.fnUntraced(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
) {
  const backgroundPolicy = yield* Effect.serviceOption(BackgroundPolicy.BackgroundPolicy);
  let hadNoCandidates = false;

  const resetEmpty = (): void => {
    hadNoCandidates = false;
  };

  const wrappedProjections: ProjectionStore.ProjectionStoreV2["Service"] = {
    ...projections,
    getSettlementCandidates: (threadId) =>
      projections.getSettlementCandidates(threadId).pipe(
        Effect.tap((threads) =>
          Effect.sync(() => {
            if (threadId === undefined) hadNoCandidates = threads.length === 0;
          }),
        ),
      ),
  };

  const startWithWakeups = Effect.fnUntraced(function* <E1, R1, E2, R2>(input: {
    readonly settingsService: ServerSettings.ServerSettingsService["Service"];
    readonly pullRequests: PullRequestService.PullRequestService["Service"];
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
    readonly enqueueFullSweep: () => Effect.Effect<void, E1, R1>;
    readonly drainFullSweeps: Effect.Effect<void, E2, R2>;
    readonly schedule: Schedule.Schedule<unknown>;
    readonly settingsKey: (
      settings: Effect.Success<ServerSettings.ServerSettingsService["Service"]["getSettings"]>,
    ) => string;
  }) {
    const rawSettingsChanges = yield* input.settingsService.subscribeChanges;
    const rawMergedPullRequests = yield* input.pullRequests.subscribeMerges;
    const rawEvents = input.orchestrator.streamReactorEvents("withTurnItems");
    const initialSettings = yield* input.settingsService.getSettings.pipe(Effect.orDie);
    let lastSettingsKey = input.settingsKey(initialSettings);

    // Run once on start, then gate 1-minute sweeps when idle or empty.
    yield* forkParked(
      Effect.gen(function* () {
        yield* input.enqueueFullSweep();
        yield* input.drainFullSweeps;
        yield* Effect.gen(function* () {
          if (hadNoCandidates) return;
          if (
            Option.isSome(backgroundPolicy) &&
            !(yield* backgroundPolicy.value.shouldRunOpportunisticWork)
          ) {
            return;
          }
          yield* input.enqueueFullSweep();
          yield* input.drainFullSweeps;
        }).pipe(Effect.repeat(input.schedule), Effect.delay("1 minute"));
      }).pipe(Effect.asVoid),
    );

    return {
      settingsChanges: Stream.tap(rawSettingsChanges, (settings) => {
        const key = input.settingsKey(settings);
        if (key === lastSettingsKey) return Effect.void;
        lastSettingsKey = key;
        return Effect.sync(resetEmpty);
      }),
      mergedPullRequests: Stream.tap(rawMergedPullRequests, () => Effect.sync(resetEmpty)),
      events: Stream.tap(rawEvents, () => Effect.sync(resetEmpty)),
      initialSettings,
    };
  });

  return [wrappedProjections, { startWithWakeups }] as const;
});
