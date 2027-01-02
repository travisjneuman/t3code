/**
 * Fork add-on(agent-instructions, fleet-worker-routing, serve-efficiency): bounded unhealthy
 * CLI re-probes, agent-facing capability filtering + headroom decoration, and unified local
 * delegation pre-routing/caching/policy orchestration extracted from OrchestratorMcpService.ts.
 */
import type {
  CommandId,
  EnvironmentId,
  NodeId,
  ProjectId,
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
import {
  finalizeCaptainDelegationResult,
  prepareCaptainDelegationInput,
} from "../orchestration-v2/forkCaptainFleetHooks.ts";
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

/** Filters unavailable providers and no-op options for agent callers, attaching headroom. */
export const finalizeCapabilityProviders = (input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly isAgentCaller: boolean;
  readonly inheritedInstanceId: ProviderInstanceId | undefined;
  readonly searchTerms: ReadonlyArray<string>;
}) =>
  Effect.fnUntraced(function* (
    entries: ReadonlyArray<CapabilityProviderEntry>,
  ): Effect.fn.Return<Array<CapabilityProviderEntry>> {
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

export interface OrchestratorMcpForkFacadeDeps<E1, E2, E3, E4, E5, E6, E7, ETask> {
  readonly refreshInstance: (instanceId: ProviderInstanceId) => Effect.Effect<unknown, E1>;
  readonly loadProviders: Effect.Effect<ReadonlyArray<ServerProvider>, E2>;
  readonly parentWorkspaceCwd: (
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) => Effect.Effect<string | undefined, E3>;
  readonly resolveTargetRechecking: (args: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly projectId?: ProjectId | undefined;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly cwd: string | undefined;
    readonly skipProjectEnablementFilter: boolean;
    readonly skipAgentModeRefusal: boolean;
    readonly skipAdvertisedModelCheck: boolean;
  }) => Effect.Effect<OrchestratorMcpForkHooks.ResolvedDelegationTarget, E4>;
  readonly resolveRuntimeMode: (
    parentMode: RuntimeMode,
    requestedMode: OrchestratorMcpRuntimeMode | undefined,
    target: OrchestratorMcpForkHooks.ResolvedDelegationTarget,
  ) => Effect.Effect<RuntimeMode, E5>;
  readonly resolveInteractionMode: (
    parentMode: ProviderInteractionMode,
    requestedMode: OrchestratorMcpInteractionMode | undefined,
  ) => Effect.Effect<ProviderInteractionMode, E6>;
  readonly delegateRemote: (
    scope: McpInvocationContext.McpThreadInvocationScope,
    remoteInput: OrchestratorMcpDelegateTaskInput & {
      readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
        readonly environmentId: EnvironmentId;
      };
    },
  ) => Effect.Effect<{ readonly taskId: NodeId }, E7>;
  readonly awaitTask: (
    scope: McpInvocationContext.McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, ETask>;
  readonly readTask: (
    scope: McpInvocationContext.McpThreadInvocationScope,
    taskId: NodeId,
    source?: "delegate_task",
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, ETask>;
}

export const make = Effect.fnUntraced(function* <E1, E2, E3, E4, E5, E6, E7, ETask>(
  deps: OrchestratorMcpForkFacadeDeps<E1, E2, E3, E4, E5, E6, E7, ETask>,
) {
  const base = yield* OrchestratorMcpForkHooks.make;

  const refreshUnhealthy = (unhealthy: ReadonlyArray<Pick<ServerProvider, "instanceId">>) =>
    refreshUnhealthyProviders(unhealthy, deps.refreshInstance);

  const finalizeCapabilities = Effect.fnUntraced(function* (
    result: OrchestratorMcpCapabilitiesResult,
    context: {
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly isAgentCaller: boolean;
      readonly inheritedInstanceId: ProviderInstanceId | undefined;
      readonly searchTerms: ReadonlyArray<string>;
    },
  ): Effect.fn.Return<OrchestratorMcpCapabilitiesResult> {
    const providers = yield* finalizeCapabilityProviders(context)(result.providers);
    return { ...result, providers };
  });

  const prepareLocalDelegation = Effect.fnUntraced(function* (args: {
    readonly scope: McpInvocationContext.McpThreadInvocationScope;
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly projectId?: ProjectId | undefined;
    readonly cwd?: string | undefined;
    readonly request: OrchestratorMcpDelegateTaskInput;
    readonly title: string | undefined;
    readonly isRetry: boolean;
  }) {
    const captainRequest = prepareCaptainDelegationInput({
      scope: args.scope,
      parent: args.parent,
      request: args.request,
    });
    const cachedDelegation = yield* base.lookupCachedReadOnlyResult({
      parent: args.parent,
      request: captainRequest,
      isRetry: args.isRetry,
      cwd: args.cwd,
    });
    if (cachedDelegation !== null) {
      return {
        earlyResult: finalizeCaptainDelegationResult({
          scope: args.scope,
          parent: args.parent,
          result: cachedDelegation,
        }),
      } as const;
    }

    const autoRemoteDelegation = yield* base.tryAutoDispatchRemote({
      scope: args.scope,
      parent: args.parent,
      request: captainRequest,
      title: args.title,
      isRetry: args.isRetry,
      cwd: args.cwd,
      delegateRemote: deps.delegateRemote,
      readResult: (taskId) =>
        captainRequest.mode === "wait"
          ? deps.awaitTask(args.scope, taskId, taskId, captainRequest.timeoutMs)
          : deps.readTask(args.scope, taskId, "delegate_task"),
    });
    if (autoRemoteDelegation !== null) {
      return {
        earlyResult: finalizeCaptainDelegationResult({
          scope: args.scope,
          parent: args.parent,
          result: autoRemoteDelegation,
        }),
      } as const;
    }

    const { policy, target, runtimeMode, interactionMode } = yield* base.resolveLocalDelegation({
      parent: args.parent,
      projectId: args.projectId,
      cwd: args.cwd,
      request: captainRequest,
      isRetry: args.isRetry,
      loadProviders: deps.loadProviders,
      parentWorkspaceCwd: deps.parentWorkspaceCwd,
      resolveTargetRechecking: deps.resolveTargetRechecking,
      resolveRuntimeMode: deps.resolveRuntimeMode,
      resolveInteractionMode: deps.resolveInteractionMode,
    });
    const { isolation: _ignoredIsolation, ...restRequest } = captainRequest;
    const effectiveInput: OrchestratorMcpDelegateTaskInput = {
      ...restRequest,
      ...(policy.isolation === undefined ? {} : { isolation: policy.isolation }),
      task: policy.task,
    };
    return {
      earlyResult: undefined,
      input: effectiveInput,
      originalTask: captainRequest.task,
      target,
      runtimeMode,
      interactionMode,
      finalize: <E, R>(
        meta: {
          readonly parentThreadId: ThreadId;
          readonly taskId: NodeId;
          readonly commandId: CommandId;
        },
        resultEffect: Effect.Effect<OrchestratorMcpDelegateTaskResult, E, R>,
      ) =>
        base.finalizeDelegation(policy, meta, resultEffect).pipe(
          Effect.map((result) =>
            finalizeCaptainDelegationResult({
              scope: args.scope,
              parent: args.parent,
              result,
            }),
          ),
        ),
    } as const;
  });

  return {
    checkRemote: base.checkRemote,
    refreshUnhealthyProviders: refreshUnhealthy,
    finalizeCapabilities,
    prepareLocalDelegation,
  } as const;
});
