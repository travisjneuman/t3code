/**
 * Fork add-on(link-wake-limit): 10 s listing wake limit (3 s upstream) so relayed peers,
 * including ones behind a loopback hop, have time to wake during peer listings.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const MIN_LIST_PROBE_TIMEOUT = Duration.seconds(10);

const ListProbeTimeoutOverride = Context.Reference<Duration.Duration | undefined>(
  "t3/peer/ListProbeTimeoutOverride",
  { defaultValue: () => undefined },
);

/** Runs a probe effect with the active listing wake timeout override when inside `statusOf`. */
export const withEffectiveProbeTimeout = <A, E, R>(
  defaultTimeout: Duration.Duration,
  run: (timeout: Duration.Duration) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(ListProbeTimeoutOverride, (override) => run(override ?? defaultTimeout));

/** Applies at least the 10 s listing wake limit to all probes inside a peer listing race. */
export const withListProbeTimeout =
  (upstreamTimeout: Duration.Duration) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const timeout = Duration.max(upstreamTimeout, MIN_LIST_PROBE_TIMEOUT);
    return Effect.provideService(effect, ListProbeTimeoutOverride, timeout).pipe(
      Effect.timeoutOption(timeout),
    );
  };
