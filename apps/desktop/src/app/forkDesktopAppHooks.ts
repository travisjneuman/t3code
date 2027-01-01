/**
 * Fork add-on(serve-efficiency): terminates lingering local SSH tunnel processes
 * alongside pooled backend shutdown during desktop quit.
 */
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Effect from "effect/Effect";

export const withTunnelCleanup = <A, E, R>(
  stopBackends: Effect.Effect<A, E, R>,
): Effect.Effect<void, E, R> =>
  Effect.all([stopBackends, SshTunnel.terminateLocalTunnelProcesses()], {
    concurrency: "unbounded",
    discard: true,
  });
