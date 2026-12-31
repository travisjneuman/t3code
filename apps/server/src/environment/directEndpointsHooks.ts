/**
 * Fork add-on(serve-efficiency): coalesce overlapping `tailscale status` CLI reads
 * across concurrent `DirectEndpoints.resolve` callers without caching settled results,
 * extracted from DirectEndpoints.ts to keep upstream diffs minimal.
 *
 * @module environment/directEndpointsHooks
 */
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// Overlapping resolves join one in-flight `tailscale status` read; settled reads are never reused
// and the last waiter to leave interrupts the read so timed-out/cancelled resolves stop the CLI.
export function makeSharedTailscaleStatusReader<A, E>(
  readStatus: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): Effect.Effect<A, E> {
  let sharedStatusRead: { readonly fiber: Fiber.Fiber<A, E>; waiters: number } | undefined;

  return Effect.acquireUseRelease(
    Effect.gen(function* () {
      let read = sharedStatusRead;
      if (read === undefined || read.fiber.pollUnsafe() !== undefined) {
        const fiber = yield* Effect.forkDetach(
          readStatus.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        );
        read = { fiber, waiters: 0 };
        sharedStatusRead = read;
      }
      read.waiters++;
      return read;
    }),
    (read) => Fiber.join(read.fiber),
    (read) =>
      Effect.suspend(() => {
        read.waiters--;
        if (read.waiters > 0) return Effect.void;
        if (sharedStatusRead === read) sharedStatusRead = undefined;
        return Fiber.interrupt(read.fiber);
      }),
  );
}
