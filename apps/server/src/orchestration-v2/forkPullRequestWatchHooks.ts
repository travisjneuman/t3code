/**
 * Fork add-on(serve-efficiency): skips idle `PullRequestWatchReactor.checks` ticks
 * before opening shared project reads or tracing spans when no watch has pending checks.
 */
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export const runChecksPassLoop = Effect.fnUntraced(function* <A, E, R>(
  interval: Duration.Input,
  hasPendingChecks: () => boolean,
  runChecks: Effect.Effect<A, E, R>,
) {
  while (true) {
    yield* Effect.sleep(interval);
    if (!hasPendingChecks()) continue;
    yield* runChecks;
  }
});
