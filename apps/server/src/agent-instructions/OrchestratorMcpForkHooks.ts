/**
 * Fork hook layer for OrchestratorMcpService.ts so delegation policy, receipt-replay guards,
 * usage headroom, worker time limits, and routing annotations stay outside upstream MCP handlers.
 * Fork add-on: agent-instructions.
 *
 * @module OrchestratorMcpForkHooks
 */
import type { CommandId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as DelegationPolicy from "./DelegationPolicy.ts";
import { foldLargeToolText } from "./SmartLogFolding.ts";
import { usageHeadroom } from "./WorkerBalance.ts";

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

  const resolveLocalDelegation = Effect.fn("OrchestratorMcpForkHooks.resolveLocalDelegation")(
    function* <E1, E2, E3, E4, E5>(input: {
      readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
      readonly request: OrchestratorMcpDelegateTaskInput;
      readonly isRetry: boolean;
      readonly loadProviders: Effect.Effect<ReadonlyArray<ServerProvider>, E1>;
      readonly parentWorkspaceCwd: (
        parent: Pick<OrchestrationV2ThreadProjection, "thread">,
      ) => Effect.Effect<string | undefined, E2>;
      readonly resolveTargetRechecking: (args: {
        readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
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
      });
      // Once a command receipt exists, dispatch can only replay it; re-resolving current provider
      // and mode settings could reject or appear to redirect an already accepted worker.
      const target: ResolvedDelegationTarget = input.isRetry
        ? {
            modelSelection: input.parent.thread.modelSelection,
            supportedRuntimeModes: undefined,
          }
        : yield* input.resolveTargetRechecking({
            parent: input.parent,
            target: policy.target,
            providers,
            cwd: yield* input.parentWorkspaceCwd(input.parent),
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
      return { policy, target, runtimeMode, interactionMode };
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
    );

  const checkRemote = (parentThreadId: ThreadId): Effect.Effect<void, OrchestratorMcpFailure> =>
    forkPolicy.checkRemote(parentThreadId);

  return {
    checkRemote,
    resolveLocalDelegation,
    finalizeDelegation,
  } as const;
});
