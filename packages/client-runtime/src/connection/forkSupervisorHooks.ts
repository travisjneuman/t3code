/**
 * Fork add-on(serve-efficiency): pauses periodic better-route checks while the
 * document tab is hidden and runs a catch-up check when it becomes visible.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

const isDocumentHidden = (): boolean =>
  typeof document !== "undefined" && document.visibilityState === "hidden";

export const startVisibilityAwareBetterRouteChecks = Effect.fnUntraced(function* (
  intervalMs: number,
  requestBetterRouteCheck: Effect.Effect<void>,
  restartBetterRouteCheck: Effect.Effect<void>,
): Effect.fn.Return<Effect.Effect<void>, never, Scope.Scope> {
  let missedWhileHidden = false;
  yield* Stream.tick(Duration.millis(intervalMs)).pipe(
    Stream.drop(1),
    Stream.runForEach(() =>
      isDocumentHidden()
        ? Effect.sync(() => {
            missedWhileHidden = true;
          })
        : requestBetterRouteCheck,
    ),
    Effect.forkScoped,
  );
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    yield* Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onVisibilityChange = () => {
            if (document.visibilityState === "visible" && missedWhileHidden) {
              missedWhileHidden = false;
              Queue.offerUnsafe(queue, undefined);
            }
          };
          document.addEventListener("visibilitychange", onVisibilityChange);
          return onVisibilityChange;
        }),
        (onVisibilityChange) =>
          Effect.sync(() => {
            document.removeEventListener("visibilitychange", onVisibilityChange);
          }),
      ).pipe(Effect.asVoid),
    ).pipe(
      Stream.runForEach(() => requestBetterRouteCheck),
      Effect.forkScoped,
    );
  }
  return Effect.suspend(() => {
    missedWhileHidden = false;
    return restartBetterRouteCheck;
  });
});
