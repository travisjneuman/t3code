/**
 * Fork add-on(serve-efficiency): local SSH tunnel child-process tracking and fast
 * shutdown teardown (terminates only local ssh processes, never remote servers),
 * extracted from `packages/ssh/src/tunnel.ts`.
 */
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const DEFAULT_TUNNEL_SHUTDOWN_TIMEOUT_MS = 2_000;
const activeLocalTunnelProcesses = new Set<ChildProcessSpawner.ChildProcessHandle>();

export interface SshManagerForkShape {
  /** Terminates only local ssh tunnel child processes on shutdown without touching remote servers. */
  readonly terminateLocalTunnelProcesses: (timeoutMs?: number) => Effect.Effect<void>;
}

/** Tracks a local SSH tunnel child process for fast shutdown teardown. */
export function trackLocalTunnelProcess(
  scope: Scope.Closeable,
  child: ChildProcessSpawner.ChildProcessHandle,
): Effect.Effect<void> {
  activeLocalTunnelProcesses.add(child);
  return Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      activeLocalTunnelProcesses.delete(child);
    }),
  );
}

function terminateTunnelProcessList(
  processes: ReadonlyArray<ChildProcessSpawner.ChildProcessHandle>,
  timeoutMs = DEFAULT_TUNNEL_SHUTDOWN_TIMEOUT_MS,
): Effect.Effect<void> {
  return Effect.forEach(
    processes,
    (child) =>
      child
        .kill({
          killSignal: "SIGTERM",
          forceKillAfter: timeoutMs,
        })
        .pipe(Effect.ignore),
    { concurrency: "unbounded", discard: true },
  );
}

/**
 * Sends SIGTERM (then SIGKILL after timeoutMs) to only the local ssh tunnel
 * child processes tracked by this process; never calls closeAllTunnels and
 * never stops remote servers.
 */
export const terminateLocalTunnelProcesses = (
  timeoutMs = DEFAULT_TUNNEL_SHUTDOWN_TIMEOUT_MS,
): Effect.Effect<void> =>
  Effect.sync(() => [...activeLocalTunnelProcesses]).pipe(
    Effect.flatMap((processes) => terminateTunnelProcessList(processes, timeoutMs)),
  );

export function makeManagerForkMethods(
  getProcesses: () => ReadonlyArray<ChildProcessSpawner.ChildProcessHandle>,
): SshManagerForkShape {
  return {
    terminateLocalTunnelProcesses: (timeoutMs = DEFAULT_TUNNEL_SHUTDOWN_TIMEOUT_MS) =>
      Effect.sync(getProcesses).pipe(
        Effect.flatMap((processes) => terminateTunnelProcessList(processes, timeoutMs)),
      ),
  };
}
