/**
 * Fork add-on(host-releases): runtime-version helpers (including `forkBuild` suffix)
 * for server self-update matching and status transitions, extracted from
 * `packages/client-runtime/src/state/server.ts`.
 */
import { environmentRuntimeVersion } from "@t3tools/contracts/environment";
import type {
  ServerConfig,
  ServerLifecycleStreamReadyEvent,
  ServerSelfUpdateResult,
} from "@t3tools/contracts/server";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

type ServerUpdateStateLike =
  | { readonly status: "idle" }
  | { readonly status: "running" }
  | {
      readonly status: "failed";
      readonly fromVersion: string;
      readonly targetVersion: string;
    };

export function runtimeVersionOf(config: ServerConfig | null | undefined): string | null {
  return config ? environmentRuntimeVersion(config.environment) : null;
}

export function makeHostReleaseServerUpdateHooks<
  TIdle extends ServerUpdateStateLike,
  TTerminalError,
>(deps: {
  readonly idleState: TIdle;
  readonly desktopResumedWithoutUpdate: string;
  readonly isLegacyUpdateHandoffLoss: (cause: Cause.Cause<unknown>) => boolean;
  readonly makeTerminalError: (fields: {
    readonly targetVersion: string;
    readonly status: "committed" | "rolled-back" | "failed";
    readonly reason: string;
  }) => TTerminalError;
}) {
  const matchesServerUpdateReadyEvent = (
    result: ServerSelfUpdateResult,
    event: ServerLifecycleStreamReadyEvent,
  ): boolean =>
    result.updateId === undefined
      ? environmentRuntimeVersion(event.payload.environment) === result.targetVersion
      : event.payload.updateOutcome?.id === result.updateId;

  const validateServerUpdateReadyEvent = (
    result: ServerSelfUpdateResult,
    event: ServerLifecycleStreamReadyEvent,
  ): Effect.Effect<void, TTerminalError> => {
    if (result.updateId === undefined) return Effect.void;
    const reported = event.payload.updateOutcome;
    const outcome = reported?.id === result.updateId ? reported : undefined;
    if (
      outcome?.status === "committed" &&
      outcome.targetVersion === result.targetVersion &&
      environmentRuntimeVersion(event.payload.environment) === result.targetVersion
    ) {
      return Effect.void;
    }
    return Effect.fail(
      deps.makeTerminalError({
        targetVersion: result.targetVersion,
        status: outcome?.status ?? "failed",
        reason:
          outcome?.reason ??
          "The service launcher resumed without committing the requested server version.",
      }),
    );
  };

  const waitForDesktopUpdateTarget = Effect.fn("waitForDesktopUpdateTarget")(function* <
    EReady,
    ECommit,
  >(
    targetVersion: string,
    nextReady: Effect.Effect<ServerLifecycleStreamReadyEvent, EReady>,
    retryCommit: Effect.Effect<void, ECommit>,
  ): Effect.fn.Return<ServerLifecycleStreamReadyEvent, EReady | ECommit | TTerminalError> {
    const maxCommitAttempts = 3;
    for (let attempt = 1; attempt <= maxCommitAttempts; attempt += 1) {
      const ready = yield* nextReady;
      if (environmentRuntimeVersion(ready.payload.environment) === targetVersion) return ready;
      if (attempt === maxCommitAttempts) break;
      const retryExit = yield* retryCommit.pipe(Effect.exit);
      if (Exit.isSuccess(retryExit)) break;
      if (!deps.isLegacyUpdateHandoffLoss(retryExit.cause)) {
        return yield* Effect.failCause(retryExit.cause);
      }
    }
    return yield* Effect.fail(
      deps.makeTerminalError({
        targetVersion,
        status: "failed",
        reason: deps.desktopResumedWithoutUpdate,
      }),
    );
  });

  /** A host already on the target build has nothing left to update. */
  const serverUpdateStateForConfig = <TState extends ServerUpdateStateLike>(
    state: TState,
    config: ServerConfig | null | undefined,
  ): TState | TIdle => {
    const serverVersion = runtimeVersionOf(config);
    const current: ServerUpdateStateLike = state;
    return current.status === "idle" ||
      current.status === "running" ||
      serverVersion === null ||
      (current.fromVersion === serverVersion && current.targetVersion !== serverVersion)
      ? state
      : deps.idleState;
  };

  return {
    runtimeVersionOf,
    matchesServerUpdateReadyEvent,
    validateServerUpdateReadyEvent,
    waitForDesktopUpdateTarget,
    serverUpdateStateForConfig,
  };
}
