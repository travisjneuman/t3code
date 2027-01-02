/**
 * Fork hook layer for OrchestratorMcpService.ts so delegation policy, receipt-replay guards,
 * usage headroom, worker time limits, and routing annotations stay outside upstream MCP handlers.
 * Fork add-on: agent-instructions.
 *
 * @module OrchestratorMcpForkHooks
 */
import type {
  CommandId,
  EnvironmentId,
  NodeId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { AGENT_READ_ONLY_WORKER_LINE } from "@t3tools/contracts/forkExports";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  OrchestratorMcpInteractionMode,
  OrchestratorMcpRuntimeMode,
  OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { forkReviewGovernor } from "../orchestration-v2/forkReviewGovernor.ts";
import { lookupReadOnlyDelegation, storeReadOnlyDelegation } from "./DelegationCache.ts"; // Fork add-on(fleet-worker-routing)
import * as DelegationPolicy from "./DelegationPolicy.ts";
import { setFairCompletionColdArchiveDir } from "./fairCompletionNotice.ts";
import type { FleetAutoDispatchTarget } from "./FleetWorkerRouting.ts"; // Fork add-on(fleet-worker-routing)
import { foldLargeToolText } from "./SmartLogFolding.ts";
import { usageHeadroom } from "./WorkerBalance.ts";

export type { FleetAutoDispatchTarget } from "./FleetWorkerRouting.ts";

export interface ResolvedDelegationTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

/** Worker balancing's view of usage headroom for a provider entry. */
export function headroomField(
  provider: ServerProvider,
  now: number,
): { readonly headroom?: string } {
  const headroom = usageHeadroom(provider, now);
  return headroom === undefined ? {} : { headroom };
}

export function withRouting(
  result: OrchestratorMcpDelegateTaskResult,
  routing: string | undefined,
): OrchestratorMcpDelegateTaskResult {
  return routing === undefined ? result : { ...result, routing };
}

/**
 * Folds oversized worker task summaries in a delegation result while archiving the verbatim text
 * into the zstd Cold Archive when `baseDir` is available.
 */
export function foldDelegationResult(
  result: OrchestratorMcpDelegateTaskResult,
  baseDir: string | null,
): OrchestratorMcpDelegateTaskResult {
  const foldedSummary = result.summary === null ? null : foldLargeToolText(baseDir, result.summary);
  const foldedLatestTerminalSummary =
    result.latestTerminalSummary === null
      ? null
      : foldLargeToolText(baseDir, result.latestTerminalSummary);
  if (
    (foldedSummary === null || !foldedSummary.folded) &&
    (foldedLatestTerminalSummary === null || !foldedLatestTerminalSummary.folded)
  ) {
    return result;
  }
  return {
    ...result,
    ...(foldedSummary !== null && foldedSummary.folded ? { summary: foldedSummary.text } : {}),
    ...(foldedLatestTerminalSummary !== null && foldedLatestTerminalSummary.folded
      ? { latestTerminalSummary: foldedLatestTerminalSummary.text }
      : {}),
  };
}

export const make = Effect.gen(function* () {
  const forkPolicy = yield* DelegationPolicy.make;
  const coldArchiveDir =
    Option.getOrNull(yield* Effect.serviceOption(ServerConfig.ServerConfig))?.stateDir ?? null;
  setFairCompletionColdArchiveDir(coldArchiveDir);
  const foldTaskResult = (
    result: OrchestratorMcpDelegateTaskResult,
  ): OrchestratorMcpDelegateTaskResult => foldDelegationResult(result, coldArchiveDir);

  const resolveLocalDelegation = Effect.fn("OrchestratorMcpForkHooks.resolveLocalDelegation")(
    function* <E1, E2, E3, E4, E5>(input: {
      readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
      readonly projectId?: ProjectId | undefined;
      readonly cwd?: string | undefined;
      readonly request: OrchestratorMcpDelegateTaskInput;
      readonly isRetry: boolean;
      readonly loadProviders: Effect.Effect<ReadonlyArray<ServerProvider>, E1>;
      readonly parentWorkspaceCwd: (
        parent: Pick<OrchestrationV2ThreadProjection, "thread">,
      ) => Effect.Effect<string | undefined, E2>;
      readonly resolveTargetRechecking: (args: {
        readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
        readonly projectId?: ProjectId | undefined;
        readonly target: OrchestratorMcpTarget | undefined;
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly cwd: string | undefined;
        readonly skipProjectEnablementFilter: boolean;
        readonly skipAgentModeRefusal: boolean;
        readonly skipAdvertisedModelCheck: boolean;
      }) => Effect.Effect<ResolvedDelegationTarget, E3>;
      readonly resolveRuntimeMode: (
        parentMode: RuntimeMode,
        requestedMode: OrchestratorMcpRuntimeMode | undefined,
        target: ResolvedDelegationTarget,
      ) => Effect.Effect<RuntimeMode, E4>;
      readonly resolveInteractionMode: (
        parentMode: ProviderInteractionMode,
        requestedMode: OrchestratorMcpInteractionMode | undefined,
      ) => Effect.Effect<ProviderInteractionMode, E5>;
    }) {
      // A receipt replay does not need a fresh provider snapshot; its original dispatch target is
      // already recorded under this exact command id.
      const providers = input.isRetry ? [] : yield* input.loadProviders;
      const policy = yield* forkPolicy.prepare({
        parent: input.parent,
        request: input.request,
        providers,
        isRetry: input.isRetry,
        cwd: input.cwd,
      });
      // Once a command receipt exists, dispatch can only replay it; re-resolving current provider
      // and mode settings could reject or appear to redirect an already accepted worker.
      const releaseReservations = () => {
        DelegationPolicy.releasePendingSlotReservation(policy.slotReservation);
        if (policy.reviewReservationKey !== undefined) {
          forkReviewGovernor.markFailed(policy.reviewReservationKey);
        }
      };
      const resolved = yield* Effect.gen(function* () {
        const target: ResolvedDelegationTarget = input.isRetry
          ? {
              modelSelection: input.parent.thread.modelSelection,
              supportedRuntimeModes: undefined,
            }
          : yield* input.resolveTargetRechecking({
              parent: input.parent,
              projectId: input.projectId,
              target: policy.target,
              providers,
              cwd: input.cwd ?? (yield* input.parentWorkspaceCwd(input.parent)),
              skipProjectEnablementFilter: input.isRetry,
              skipAgentModeRefusal: input.isRetry,
              skipAdvertisedModelCheck: input.isRetry,
            });
        const runtimeMode = input.isRetry
          ? input.parent.thread.runtimeMode
          : yield* input.resolveRuntimeMode(
              input.parent.thread.runtimeMode,
              input.request.runtimeMode,
              target,
            );
        const interactionMode = input.isRetry
          ? input.parent.thread.interactionMode
          : yield* input.resolveInteractionMode(
              input.parent.thread.interactionMode,
              input.request.interactionMode,
            );
        return { target, runtimeMode, interactionMode };
      }).pipe(Effect.onError(() => Effect.sync(releaseReservations)));
      return { policy, ...resolved };
    },
  );

  const finalizeDelegation = <E, R>(
    policy: Effect.Success<ReturnType<typeof forkPolicy.prepare>>,
    meta: {
      readonly parentThreadId: ThreadId;
      readonly taskId: NodeId;
      readonly commandId: CommandId;
    },
    resultEffect: Effect.Effect<OrchestratorMcpDelegateTaskResult, E, R>,
  ): Effect.Effect<OrchestratorMcpDelegateTaskResult, E, R> =>
    forkPolicy.startTimeLimit(policy, meta).pipe(
      Effect.andThen(resultEffect),
      Effect.map((result) =>
        foldDelegationResult(withRouting(result, policy.routing), coldArchiveDir),
      ),
      Effect.tap((result) =>
        Effect.gen(function* () {
          if (policy.reviewReservationKey !== undefined) {
            if (
              result.status === "failed" ||
              result.status === "cancelled" ||
              result.status === "interrupted"
            ) {
              forkReviewGovernor.markFailed(policy.reviewReservationKey);
            } else if (result.status === "completed") {
              const now = yield* Clock.currentTimeMillis;
              forkReviewGovernor.markCompleted(policy.reviewReservationKey, meta.taskId, now);
            }
          }
          if (policy.cacheInput !== undefined && !policy.isRetry) {
            yield* storeReadOnlyDelegation(policy.cacheInput, result).pipe(Effect.asVoid);
          }
        }),
      ),
      Effect.onError(() =>
        Effect.sync(() => {
          DelegationPolicy.releasePendingSlotReservation(policy.slotReservation);
          if (policy.reviewReservationKey !== undefined) {
            forkReviewGovernor.markFailed(policy.reviewReservationKey);
          }
        }),
      ),
    );

  /**
   * Returns a cached result for an identical pure read-only delegation against the exact current
   * workspace git fingerprint, or `null` on miss / ineligible request.
   */
  const lookupCachedReadOnlyResult = Effect.fn(
    "OrchestratorMcpForkHooks.lookupCachedReadOnlyResult",
  )(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly request: OrchestratorMcpDelegateTaskInput;
    readonly isRetry?: boolean | undefined;
    readonly cwd?: string | undefined;
  }): Effect.fn.Return<OrchestratorMcpDelegateTaskResult | null> {
    if (input.isRetry === true || input.request.target?.environmentId !== undefined) {
      return null;
    }
    const context = yield* forkPolicy.resolveReadOnlyCacheContext({
      parent: input.parent,
      cwd: input.cwd,
    });
    if (!context.eligible) return null;
    const cached = yield* lookupReadOnlyDelegation({
      cwd: context.cwd,
      role: input.request.role,
      task: input.request.task,
      title: input.request.title,
      isolation: input.request.isolation,
      agentReadOnlyReviewers: context.agentReadOnlyReviewers,
    });
    return cached === null ? null : foldTaskResult(cached);
  });

  /**
   * Resolves the best preferred linked peer for read-only auto-dispatch when
   * `fleetWorkerRoutingEnabled` is on and the caller did not pin `target.environmentId`.
   */
  const resolveAutoDispatchEnvironment = Effect.fn(
    "OrchestratorMcpForkHooks.resolveAutoDispatchEnvironment",
  )(function* (input: {
    readonly scope: McpInvocationContext.McpThreadInvocationScope;
    readonly request: OrchestratorMcpDelegateTaskInput;
    readonly isRetry: boolean;
  }): Effect.fn.Return<FleetAutoDispatchTarget | null> {
    return yield* forkPolicy.resolveAutoDispatch(input);
  });

  /**
   * Attempts true remote auto-dispatch for a read-only worker onto the selected preferred peer,
   * putting a failing peer on a 15-second cooldown and returning `null` so `delegateTask` falls
   * back cleanly to local execution.
   */
  const tryAutoDispatchRemote = Effect.fn("OrchestratorMcpForkHooks.tryAutoDispatchRemote")(
    function* <E1, E2>(input: {
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
      readonly request: OrchestratorMcpDelegateTaskInput;
      readonly title: string | undefined;
      readonly isRetry: boolean;
      readonly cwd?: string | undefined;
      readonly delegateRemote: (
        scope: McpInvocationContext.McpThreadInvocationScope,
        remoteInput: OrchestratorMcpDelegateTaskInput & {
          readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
            readonly environmentId: EnvironmentId;
          };
        },
      ) => Effect.Effect<{ readonly taskId: NodeId }, E1>;
      readonly readResult: (taskId: NodeId) => Effect.Effect<OrchestratorMcpDelegateTaskResult, E2>;
    }): Effect.fn.Return<OrchestratorMcpDelegateTaskResult | null, E2> {
      const target = yield* resolveAutoDispatchEnvironment({
        scope: input.scope,
        request: input.request,
        isRetry: input.isRetry,
      });
      if (target === null) return null;

      const cacheContext = yield* forkPolicy.resolveReadOnlyCacheContext({
        parent: input.parent,
        cwd: input.cwd,
      });
      const remoteTask =
        cacheContext.agentReadOnlyReviewers &&
        !input.request.task.startsWith(AGENT_READ_ONLY_WORKER_LINE)
          ? `${AGENT_READ_ONLY_WORKER_LINE}\n\n${input.request.task}`
          : input.request.task;

      const launched = yield* input
        .delegateRemote(input.scope, {
          ...input.request,
          task: remoteTask,
          ...(input.title === undefined ? {} : { title: input.title }),
          target: {
            ...input.request.target,
            environmentId: target.environmentId,
            projectId: target.projectId,
          },
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              forkPolicy.markPeerDispatchFailed(target.environmentId, now);
              yield* Effect.logWarning("fleet-worker-routing.auto-dispatch-fallback", {
                environmentId: target.environmentId,
                label: target.label,
                projectId: target.projectId,
                error,
              });
            }),
          ),
          Effect.orElseSucceed(() => null),
        );
      if (launched === null) return null;

      const result = foldDelegationResult(
        withRouting(yield* input.readResult(launched.taskId), target.reason),
        coldArchiveDir,
      );
      if (cacheContext.eligible) {
        yield* storeReadOnlyDelegation(
          {
            cwd: cacheContext.cwd,
            role: input.request.role,
            task: input.request.task,
            title: input.request.title,
            isolation: input.request.isolation,
            agentReadOnlyReviewers: cacheContext.agentReadOnlyReviewers,
          },
          result,
        );
      }
      return result;
    },
  );

  const checkRemote = (parentThreadId: ThreadId): Effect.Effect<void, OrchestratorMcpFailure> =>
    forkPolicy.checkRemote(parentThreadId);

  return {
    checkRemote,
    resolveLocalDelegation,
    finalizeDelegation,
    foldTaskResult,
    lookupCachedReadOnlyResult,
    resolveAutoDispatchEnvironment,
    tryAutoDispatchRemote,
    markPeerDispatchFailed: forkPolicy.markPeerDispatchFailed,
  } as const;
});
