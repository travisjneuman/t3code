/**
 * Fork add-on(serve-efficiency): per-handoff exponential backoff on periodic recovery ticks
 * and early link reachability checks on confirming retries, extracted from ThreadHandoff.ts
 * to keep upstream diffs minimal.
 *
 * @module peer/handoff/ThreadHandoffHooks
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type * as PeerLinks from "../PeerLinks.ts";

// Exponential backoff bounds (30s..5m) for periodic recovery ticks only.
const RECOVERY_BACKOFF_BASE_MS = 30_000;
const RECOVERY_BACKOFF_MAX_MS = 300_000;

const recoveryBackoffMs = (attemptCount: number) =>
  Math.min(RECOVERY_BACKOFF_BASE_MS * 2 ** Math.max(0, attemptCount - 1), RECOVERY_BACKOFF_MAX_MS);

interface RecoveryBackoffState {
  readonly attemptCount: number;
  readonly nextRetryAtMs: number;
}

export interface ThreadHandoffHooksDeps<Recovery extends object> {
  readonly recovering: Map<ThreadId, Recovery>;
  readonly resolveLink: PeerLinks.PeerLinks["Service"]["resolve"];
}

export const make = <Recovery extends object>(deps: ThreadHandoffHooksDeps<Recovery>) => {
  const { recovering, resolveLink } = deps;
  const backoffByRecovery = new WeakMap<Recovery, RecoveryBackoffState>();

  /** Advance per-handoff exponential backoff for periodic recovery ticks (bypassed on restart/turn-end). */
  const recordRecoveryBackoff = Effect.fnUntraced(function* (
    threadId: ThreadId,
    recovery: Recovery,
  ) {
    const nextAttempt = (backoffByRecovery.get(recovery)?.attemptCount ?? 0) + 1;
    backoffByRecovery.set(recovery, {
      attemptCount: nextAttempt,
      nextRetryAtMs: (yield* Clock.currentTimeMillis) + recoveryBackoffMs(nextAttempt),
    });
    recovering.set(threadId, recovery);
  });

  /** On confirming retries, check link reachability early before rebuilding up to 2,000 messages. */
  const ensureConfirmingLinkReachable = Effect.fnUntraced(function* (
    threadId: ThreadId,
    handoff: {
      readonly confirmingImport?: boolean | undefined;
      readonly environmentId: EnvironmentId;
    },
    recovery: Recovery,
  ) {
    if (handoff.confirmingImport !== true) return;
    const resolved = yield* Effect.result(resolveLink(handoff.environmentId));
    if (resolved._tag === "Failure") {
      yield* recordRecoveryBackoff(threadId, recovery);
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: resolved.failure.message,
        cause: resolved.failure,
      });
    }
  });

  /** Record backoff before re-failing an uncertain handoff attempt. */
  const failUncertain = <E>(
    threadId: ThreadId,
    recovery: Recovery,
    failure: E,
  ): Effect.Effect<never, E> =>
    recordRecoveryBackoff(threadId, recovery).pipe(Effect.andThen(Effect.fail(failure)));

  /** Recovering thread IDs whose periodic backoff window has elapsed. */
  const dueRecoveringThreadIds: Stream.Stream<ThreadId> = Stream.unwrap(
    Effect.map(Clock.currentTimeMillis, (nowMs) =>
      Stream.fromIterable(
        [...recovering.entries()]
          .filter(([, entry]) => (backoffByRecovery.get(entry)?.nextRetryAtMs ?? 0) <= nowMs)
          .map(([threadId]) => threadId),
      ),
    ),
  );

  return {
    recordRecoveryBackoff,
    ensureConfirmingLinkReachable,
    failUncertain,
    dueRecoveringThreadIds,
  };
};
