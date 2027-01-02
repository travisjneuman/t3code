/**
 * Fork add-on(serve-efficiency): adaptive Tailscale Serve repair polling loop.
 * Uses a 2-minute interval while the route is healthy ("ours") and falls back
 * to the base interval when missing, dead, owned elsewhere, or on error.
 *
 * @module tailscale/forkTailscaleHooks
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const TAILSCALE_SERVE_HEALTHY_REPAIR_INTERVAL = Duration.minutes(2);

export function forkTailscaleAdaptiveRepairLoop<H extends string, E, R, E2, R2>(input: {
  readonly baseInterval: Duration.Duration;
  readonly readHolder: Effect.Effect<H, E, R>;
  readonly onHolder: (holder: H) => Effect.Effect<void, E2, R2>;
  readonly isHealthy?: (holder: H) => boolean;
}): Effect.Effect<never, never, R | R2> {
  const isHealthy = input.isHealthy ?? ((holder: H) => holder === "ours");
  let repairDelay = input.baseInterval;
  return Effect.suspend(() => Effect.sleep(repairDelay)).pipe(
    Effect.andThen(input.readHolder),
    Effect.flatMap((holder) =>
      input.onHolder(holder).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            repairDelay = isHealthy(holder)
              ? TAILSCALE_SERVE_HEALTHY_REPAIR_INTERVAL
              : input.baseInterval;
          }),
        ),
      ),
    ),
    Effect.tapError(() =>
      Effect.sync(() => {
        repairDelay = input.baseInterval;
      }),
    ),
    Effect.ignore,
    Effect.forever,
  );
}
