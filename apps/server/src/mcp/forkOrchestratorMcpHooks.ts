/**
 * Fork add-on(agent-instructions, fleet-worker-routing, serve-efficiency): bounded unhealthy
 * CLI re-probes, agent-facing capability filtering + headroom decoration, and unified local
 * delegation pre-routing/caching/policy orchestration extracted from OrchestratorMcpService.ts.
 *
 * @module mcp/forkOrchestratorMcpHooks
 */
import type {
  CommandId,
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpInteractionMode,
  OrchestratorMcpRuntimeMode,
  OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { foldSearchText } from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as OrchestratorMcpForkHooks from "../agent-instructions/OrchestratorMcpForkHooks.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";

type CapabilityProviderEntry = OrchestratorMcpCapabilitiesResult["providers"][number];

/** Bounds unhealthy CLI re-probes to 1s so `capabilities()` never stalls multi-second. */
export const refreshUnhealthyProviders = Effect.fnUntraced(function* <E, R>(
  unhealthy: ReadonlyArray<Pick<ServerProvider, "instanceId">>,
  refreshInstance: (instanceId: ProviderInstanceId) => Effect.Effect<unknown, E, R>,
) {
  if (unhealthy.length === 0) return;
  const probeFiber = yield* Effect.forEach(
    unhealthy,
    (provider) => refreshInstance(provider.instanceId).pipe(Effect.ignore({ log: true })),
    { concurrency: "unbounded", discard: true },
  ).pipe(Effect.forkDetach);
  yield* Fiber.await(probeFiber).pipe(Effect.timeoutOption(Duration.millis(1_000)));
});

/**
 * Omits unavailable providers and single-choice no-op model options for agent callers, and
 * attaches worker-balance headroom to each available provider entry.
 */
export const finalizeCapabilityProviders =
  (input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly isAgentCaller: boolean;
    readonly inheritedInstanceId: ProviderInstanceId | undefined;
    readonly searchTerms: ReadonlyArray<string>;
  }) =>
  (
    entries: ReadonlyArray<CapabilityProviderEntry>,
  ): Effect.Effect<Array<CapabilityProviderEntry>> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return entries.flatMap((entry, index): Array<CapabilityProviderEntry> => {
        const provider = input.providers[index];
        if (provider === undefined) return [];
        const available = entry.constraints.length === 0;
        if (input.isAgentCaller && !available) {
          const isInherited = input.inheritedInstanceId === provider.instanceId;
          const providerText = foldSearchText(
            `${provider.instanceId} ${provider.driver} ${provider.displayName ?? ""}`,
          );
          const matchesSearch =
            input.searchTerms.length > 0 &&
            input.searchTerms.every((term) => providerText.includes(term));
          if (!isInherited && !matchesSearch) return [];
          return [
            {
              providerInstanceId: entry.providerInstanceId,
              driverKind: entry.driverKind,
              displayName: entry.displayName,
              models: [],
              canRunChildTask: false,
              canRunCrossProviderChildTask: false,
              constraints: [...entry.constraints],
            },
          ];
        }
        const models = input.isAgentCaller
          ? entry.models.map((model) => {
              if (model.options === undefined) return model;
              const filtered = model.options.filter((option) => option.values.length > 1);
              if (filtered.length === model.options.length) return model;
              const { options: _omitted, ...rest } = model;
              return filtered.length === 0 ? rest : { ...rest, options: filtered };
            })
          : entry.models;
        return [
          {
            ...entry,
            models,
            ...OrchestratorMcpForkHooks.headroomField(provider, now),
          },
        ];
      });
    });

export interface LocalDelegationParentRun {
  readonly id: RunId;
  readonly rootNodeId: NodeId;
}

export interface LocalDelegationDispatchContext {
  readonly input: OrchestratorMcpDelegateTaskInput;
  readonly originalTask: string;
  readonly parentRun: LocalDelegationParentRun;
  readonly target: OrchestratorMcpForkHooks.ResolvedDelegationTarget;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly finalize: <E, R>(
    meta: {
      readonly parentThreadId: ThreadId;
      readonly taskId: NodeId;
      readonly commandId: CommandId;
    },
    resultEffect: Effect.Effect<OrchestratorMcpDelegateTaskResult, E, R>,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, E, R>;
}

export const make = Effect.gen(function* () {
  const base = yield* OrchestratorMcpForkHooks.make;

  const runLocalDelegation = Effect.fnUntraced(function* <E1, E2, E3, E4, E5, E6, E7, E8, R>(
    args: {
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
      readonly projectId?: ProjectId | undefined;
      readonly cwd?: string | undefined;
      readonly parentRun: LocalDelegationParentRun;
      readonly request: OrchestratorMcpDelegateTaskInput;
      readonly title: string | undefined;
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
      }) => Effect.Effect<OrchestratorMcpForkHooks.ResolvedDelegationTarget, E3>;
      readonly resolveRuntimeMode: (
        parentMode: RuntimeMode,
        requestedMode: OrchestratorMcpRuntimeMode | undefined,
        target: OrchestratorMcpForkHooks.ResolvedDelegationTarget,
      ) => Effect.Effect<RuntimeMode, E4>;
      readonly resolveInteractionMode: (
        parentMode: ProviderInteractionMode,
        requestedMode: OrchestratorMcpInteractionMode | undefined,
      ) => Effect.Effect<ProviderInteractionMode, E5>;
      readonly delegateRemote: (
        scope: McpInvocationContext.McpThreadInvocationScope,
        remoteInput: OrchestratorMcpDelegateTaskInput & {
          readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
            readonly environmentId: EnvironmentId;
          };
        },
      ) => Effect.Effect<{ readonly taskId: NodeId }, E6>;
      readonly readRemoteResult: (
        taskId: NodeId,
      ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, E7>;
    },
    dispatch: (
      context: LocalDelegationDispatchContext,
    ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, E8, R>,
  ) {
    const cachedDelegation = yield* base.lookupCachedReadOnlyResult({
      parent: args.parent,
      request: args.request,
      isRetry: args.isRetry,
      cwd: args.cwd,
    });
    if (cachedDelegation !== null) return cachedDelegation;

    const autoRemoteDelegation = yield* base.tryAutoDispatchRemote({
      scope: args.scope,
      parent: args.parent,
      request: args.request,
      title: args.title,
      isRetry: args.isRetry,
      cwd: args.cwd,
      delegateRemote: args.delegateRemote,
      readResult: args.readRemoteResult,
    });
    if (autoRemoteDelegation !== null) return autoRemoteDelegation;

    const { policy, target, runtimeMode, interactionMode } = yield* base.resolveLocalDelegation({
      parent: args.parent,
      projectId: args.projectId,
      cwd: args.cwd,
      request: args.request,
      isRetry: args.isRetry,
      loadProviders: args.loadProviders,
      parentWorkspaceCwd: args.parentWorkspaceCwd,
      resolveTargetRechecking: args.resolveTargetRechecking,
      resolveRuntimeMode: args.resolveRuntimeMode,
      resolveInteractionMode: args.resolveInteractionMode,
    });
    const { isolation: _ignoredIsolation, ...restRequest } = args.request;
    const effectiveInput: OrchestratorMcpDelegateTaskInput = {
      ...restRequest,
      ...(policy.isolation === undefined ? {} : { isolation: policy.isolation }),
      task: policy.task,
    };
    return yield* dispatch({
      input: effectiveInput,
      originalTask: args.request.task,
      parentRun: args.parentRun,
      target,
      runtimeMode,
      interactionMode,
      finalize: (meta, resultEffect) => base.finalizeDelegation(policy, meta, resultEffect),
    });
  });

  return {
    checkRemote: base.checkRemote,
    runLocalDelegation,
  } as const;
});
