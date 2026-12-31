/**
 * Fork add-on(serve-efficiency): shell cache persistence debounce interval and
 * foreground wakeup filtering for already-live shells, extracted from
 * `packages/client-runtime/src/state/environmentShells.ts`.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

export const SHELL_CACHE_PERSISTENCE_DEBOUNCE = "60 seconds" as const;

/** Skips foreground resubscribe wakeups when a shell stream is already live and error-free. */
export function shouldResubscribeShellOnWakeup<
  TState extends {
    readonly status: string;
    readonly error: Option.Option<unknown>;
  },
>(state: SubscriptionRef.SubscriptionRef<TState>): Effect.Effect<boolean> {
  return SubscriptionRef.get(state).pipe(
    Effect.map((current) => current.status !== "live" || Option.isSome(current.error)),
  );
}
