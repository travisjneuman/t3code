/**
 * Fork add-on(serve-efficiency): foreground wakeup filtering for already-live threads
 * and bounded LRU eviction of inactive hydrated thread snapshots, extracted from
 * `packages/client-runtime/src/state/environmentThreads.ts`.
 */
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { EnvironmentThreadState } from "./threadState.ts";

// Cap retained inactive thread projections in RAM while keeping active,
// running/streaming, and recently visited threads warm.
const MAX_INACTIVE_HYDRATED_THREADS = 10;

/** Skips foreground resubscribe wakeups when a thread stream is already live and error-free. */
export function shouldResubscribeThreadOnWakeup<
  TState extends {
    readonly status: string;
    readonly error: Option.Option<unknown>;
  },
>(state: SubscriptionRef.SubscriptionRef<TState>): Effect.Effect<boolean> {
  return SubscriptionRef.get(state).pipe(
    Effect.map((current) => current.status !== "live" || Option.isSome(current.error)),
  );
}

function isThreadSnapshotRunning(
  snapshot: { readonly state: EnvironmentThreadState } | undefined,
): boolean {
  if (snapshot === undefined || Option.isNone(snapshot.state.data)) return false;
  const projection = snapshot.state.data.value;
  return (
    projection.runs.some(
      (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
    ) || projection.subagents.some((subagent) => isOrchestrationV2WorkActive(subagent.status))
  );
}

export function createInactiveThreadResumeLru<
  TCache extends {
    snapshot: { readonly state: EnvironmentThreadState } | undefined;
    owner: object | undefined;
  },
>(deps: {
  readonly isActiveSync: (key: string) => boolean;
  readonly isLoadingPage: (key: string) => boolean;
}) {
  // Insertion-ordered LRU of inactive threads still holding snapshots.
  const inactiveHydratedLru = new Map<string, TCache>();

  const evict = () => {
    const evictable: Array<readonly [string, TCache]> = [];
    for (const [entryKey, entryResume] of inactiveHydratedLru) {
      if (deps.isActiveSync(entryKey) || entryResume.snapshot === undefined) {
        inactiveHydratedLru.delete(entryKey);
        continue;
      }
      if (deps.isLoadingPage(entryKey) || isThreadSnapshotRunning(entryResume.snapshot)) continue;
      evictable.push([entryKey, entryResume]);
    }
    let overflow = evictable.length - MAX_INACTIVE_HYDRATED_THREADS;
    for (let index = 0; index < evictable.length && overflow > 0; index += 1) {
      const [evictKey, evictResume] = evictable[index]!;
      evictResume.snapshot = undefined;
      evictResume.owner = undefined;
      inactiveHydratedLru.delete(evictKey);
      overflow -= 1;
    }
  };

  return {
    forget(key: string) {
      inactiveHydratedLru.delete(key);
    },
    onSyncStart(key: string) {
      inactiveHydratedLru.delete(key);
      evict();
    },
    onSyncIdle(key: string, resume: TCache) {
      if (resume.snapshot === undefined) return;
      inactiveHydratedLru.delete(key);
      inactiveHydratedLru.set(key, resume);
      evict();
    },
  };
}
