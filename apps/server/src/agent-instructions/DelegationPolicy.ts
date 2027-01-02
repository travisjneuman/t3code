/** Enforce role targets, read-only workers, global parallel/depth limits, workspace and time limits.
 * Effective Delegation Off (project overrides/thread preset included) refuses local/remote workers.
 * Fork add-on: agent instructions; see docs/user/agent-instructions.md.
 */
import {
  agentBalancesWorkers,
  AGENT_READ_ONLY_WORKER_LINE,
  agentWorkerIsReadOnly,
  agentWorkerModelForRole,
  type AgentSettings,
  MAX_AGENT_DELEGATION_DEPTH,
} from "@t3tools/contracts/forkExports";
import { CommandId, type NodeId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpTarget,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { defaultInstanceIdForDriver } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  forkReviewGovernor,
  isReviewDelegationRole,
  readWorkingTreeDiffSummary,
} from "../orchestration-v2/forkReviewGovernor.ts"; // Fork add-on(agent-instructions)
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveThreadAgentSettings } from "./AgentInstructionsSync.ts";
import { isPureReadOnlyDelegation, type ReadOnlyDelegationCacheInput } from "./DelegationCache.ts"; // Fork add-on(fleet-worker-routing)
import {
  isReadOnlyAutoDispatchCandidate,
  makeFleetWorkerRouter,
  type FleetAutoDispatchTarget,
  type FleetWorkerRecommendation,
} from "./FleetWorkerRouting.ts"; // Fork add-on(fleet-worker-routing)
import { readWorkspaceStarterContext } from "./StarterContext.ts";
import {
  balanceWorker,
  BURST_REFRESH_WORKER_THRESHOLD,
  checkExplicitTarget,
  clearBurstReservationLedger,
  failoverWorker,
  maybeTriggerBurstQuotaRefresh,
  preferConfiguredSubscriptionTarget,
  quotaBucketKey,
  recordPromptCacheAffinity,
  releaseWorkerBurstSlot,
  reserveWorkerBurstSlot,
} from "./WorkerBalance.ts";

const ACTIVE_WORKER_STATUSES = new Set(["pending", "running", "waiting"]);
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
/** Short-lived in-flight admission slot TTL closing the L436–451 TOCTOU race across concurrent launches. */
const PENDING_SLOT_TTL_MS = 10_000;
const MAX_PENDING_SLOT_ROOTS = 256;

interface PendingSlotReservation {
  readonly rootThreadId: ThreadId;
  readonly reservationId: string;
  readonly expiresAtMs: number;
}

const rootAdmissionGates = new Map<
  ThreadId,
  { readonly gate: Semaphore.Semaphore; pending: number }
>();
const pendingSlotsByRoot = new Map<ThreadId, Map<string, PendingSlotReservation>>();
let pendingSlotSequence = 0;

function prunePendingSlots(rootThreadId: ThreadId, now: number): number {
  const bucket = pendingSlotsByRoot.get(rootThreadId);
  if (bucket === undefined) return 0;
  for (const [id, entry] of bucket) {
    if (entry.expiresAtMs <= now) {
      bucket.delete(id);
    }
  }
  if (bucket.size === 0) {
    pendingSlotsByRoot.delete(rootThreadId);
    return 0;
  }
  return bucket.size;
}

function reservePendingSlot(rootThreadId: ThreadId, now: number): PendingSlotReservation {
  prunePendingSlots(rootThreadId, now);
  pendingSlotSequence += 1;
  const reservationId = `${rootThreadId}:${pendingSlotSequence}`;
  const reservation: PendingSlotReservation = {
    rootThreadId,
    reservationId,
    expiresAtMs: now + PENDING_SLOT_TTL_MS,
  };
  let bucket = pendingSlotsByRoot.get(rootThreadId);
  if (bucket === undefined) {
    while (pendingSlotsByRoot.size >= MAX_PENDING_SLOT_ROOTS) {
      const oldestRoot = pendingSlotsByRoot.keys().next().value;
      if (oldestRoot === undefined) break;
      pendingSlotsByRoot.delete(oldestRoot);
    }
    bucket = new Map();
    pendingSlotsByRoot.set(rootThreadId, bucket);
  }
  bucket.set(reservationId, reservation);
  return reservation;
}

/** Releases a reserved per-`rootThreadId` admission slot once persisted or aborted. */
export function releasePendingSlotReservation(
  reservation: { readonly rootThreadId: ThreadId; readonly reservationId: string } | undefined,
): void {
  if (reservation === undefined) return;
  releaseWorkerBurstSlot(reservation.reservationId);
  const bucket = pendingSlotsByRoot.get(reservation.rootThreadId);
  if (bucket === undefined) return;
  bucket.delete(reservation.reservationId);
  if (bucket.size === 0) {
    pendingSlotsByRoot.delete(reservation.rootThreadId);
  }
}

/** Clears all in-memory pending admission slot reservations. */
export function clearPendingSlotReservations(): void {
  pendingSlotsByRoot.clear();
  clearBurstReservationLedger();
}

function withRootSlotLock<A, E, R>(
  rootThreadId: ThreadId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    const held = rootAdmissionGates.get(rootThreadId);
    const entry = held ?? { gate: Semaphore.makeUnsafe(1), pending: 0 };
    if (held === undefined) rootAdmissionGates.set(rootThreadId, entry);
    entry.pending += 1;
    return entry.gate
      .withPermits(1)(effect)
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            entry.pending -= 1;
            if (entry.pending === 0) rootAdmissionGates.delete(rootThreadId);
          }),
        ),
      );
  });
}

type DelegationSubagents = OrchestrationV2ThreadProjection["subagents"];

function activeWorkerCount(subagents: DelegationSubagents): number {
  return subagents.filter(
    (task) => task.origin === "app_owned" && ACTIVE_WORKER_STATUSES.has(task.status),
  ).length;
}

/** Where the delegating agent sits under the thread's agent. */
export interface DelegationLevel {
  /** Subagent levels above the delegating agent: 0 for the thread's agent. */
  readonly depth: number;
  /** Workers running anywhere under the thread's agent. */
  readonly activeWorkers: number;
}

function levelLabel(count: number): string {
  return count === 1 ? "level" : "levels";
}

function optionSelectionsKey(
  options: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined,
): string {
  return JSON.stringify(
    [...(options ?? [])]
      .toSorted((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .map(({ id, value }) => [id, value]),
  );
}

function fixedTargetMatches(
  requested: OrchestratorMcpTarget | undefined,
  selection: NonNullable<ReturnType<typeof agentWorkerModelForRole>>,
  providers: ReadonlyArray<ServerProvider> | undefined,
): boolean {
  if (requested === undefined) return true;
  if (
    requested.providerInstanceId !== undefined &&
    requested.providerInstanceId !== selection.instanceId
  ) {
    return false;
  }
  if (requested.driverKind !== undefined) {
    const selectedProvider = providers?.find(
      (provider) => provider.instanceId === selection.instanceId,
    );
    const selectedDriver =
      selectedProvider?.driver ??
      (defaultInstanceIdForDriver(requested.driverKind) === selection.instanceId
        ? requested.driverKind
        : undefined);
    if (selectedDriver !== requested.driverKind) return false;
  }
  if (requested.model !== undefined && requested.model !== selection.model) return false;
  if (
    requested.options !== undefined &&
    optionSelectionsKey(requested.options) !== optionSelectionsKey(selection.options)
  ) {
    return false;
  }
  return true;
}

function fixedTargetFailure(role: string | undefined, configured: boolean): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({
    code: "invalid_request",
    message: configured
      ? `Worker targets are fixed in Settings > Agents. The requested target conflicts with the configured ${role ? `${role} ` : ""}worker target; leave target out or use its configured provider, model, and options.`
      : `Worker targets are fixed in Settings > Agents, but no target is configured for the ${role ? `${role} ` : ""}worker. Configure a worker model before delegating.`,
  });
}

const delegationOffFailure = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "Delegation is off for this thread (the Solo preset, or Settings, Agents, Delegation). Do this task yourself; do not start workers or native subagents.",
  });

const depthFailure = (maxDepth: number, workerDepth: number) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `Delegation depth reached: workers may go ${maxDepth} ${levelLabel(maxDepth)} deep and this would be level ${workerDepth} (Settings, Agents, Delegation depth). Do this task yourself.`,
  });

const WORKTREE_WORKER_LINE =
  "You work in your own git worktree and branch, made from the orchestrator's current commit. Commit your work to this branch; do not push or switch branches.";

/** The line T3 puts at the top of a worker's task about delegating further. */
function workerDepthLine(settings: AgentSettings, workerDepth: number): string {
  const remaining = settings.agentMaxDelegationDepth - workerDepth;
  return remaining <= 0
    ? "Do not delegate: you are at the deepest worker level allowed. Do this task yourself."
    : `You may delegate pieces of this task that clearly split off, up to ${remaining} more ${levelLabel(remaining)} of workers below you.`;
}

/**
 * The target, task and isolation `delegate_task` dispatches. A retry of an
 * accepted delegation (`isRetry`) skips the limits: its dispatch only replays
 * the recorded result.
 */
function applyDelegationPolicy(input: {
  readonly settings: AgentSettings;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">;
  readonly level: DelegationLevel;
  readonly request: OrchestratorMcpDelegateTaskInput;
  readonly isRetry: boolean;
  readonly now: number;
  /** The thread's agent's model; its subscription keeps the reserve. */
  readonly mainSelection: ModelSelection;
  /** Server-configured fallback model (e.g. Pi) for quota failover when no subscription has room. */
  readonly fallbackModelSelection?: ModelSelection | null;
  /** Root thread scope id for 5-minute prompt-cache affinity bonuses. */
  readonly affinityScopeId?: string;
}): Effect.Effect<
  Pick<OrchestratorMcpDelegateTaskInput, "target" | "isolation"> & {
    readonly routing?: string;
    readonly headerLines: ReadonlyArray<string> | null;
  },
  OrchestratorMcpFailure
> {
  const { settings, parent, level, request } = input;
  if (settings.agentDelegationMode === "off") {
    if (!input.isRetry) {
      return Effect.fail(delegationOffFailure());
    }
    return Effect.succeed({
      target: request.target,
      isolation: request.isolation,
      headerLines: null,
    });
  }
  const workerDepth = level.depth + 1;
  if (!input.isRetry) {
    const maxDepth = settings.agentMaxDelegationDepth;
    if (workerDepth > maxDepth) {
      return Effect.fail(depthFailure(maxDepth, workerDepth));
    }
    const limit = settings.agentMaxParallelWorkers;
    if (level.activeWorkers >= limit) {
      const own = activeWorkerCount(parent.subagents);
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            own > 0
              ? `Worker limit reached: ${level.activeWorkers} of ${limit} workers are running under this thread, counting every level (Settings, Agents, Parallel workers). End your turn; a finishing worker wakes you, then delegate the rest.`
              : `Worker limit reached: ${level.activeWorkers} of ${limit} workers are running under this thread, counting every level (Settings, Agents, Parallel workers), and none of them are yours to wait for. Do this piece yourself.`,
        }),
      );
    }
  }
  const requested = request.target;
  let target = requested;
  let routing: string | undefined;
  const parentProvider = input.providers?.find(
    (provider) => provider.instanceId === parent.thread.modelSelection.instanceId,
  );
  const balanceContext = {
    settings,
    providers: input.providers ?? [],
    now: input.now,
    mainInstanceId: input.mainSelection.instanceId,
    mainSelection: input.mainSelection,
    parentModelSelection: parent.thread.modelSelection,
    ...(parentProvider === undefined ? {} : { parentProvider }),
    fallbackModelSelection: input.fallbackModelSelection ?? null,
    allowPaidApiFailover: settings.allowPaidApiFailover,
    ...(input.affinityScopeId === undefined ? {} : { affinityScopeId: input.affinityScopeId }),
  };
  if (settings.agentWorkerModelSelectionFixed && !input.isRetry) {
    const fixedSelection = agentWorkerModelForRole(settings, request.role);
    if (fixedSelection === null) {
      return Effect.fail(fixedTargetFailure(request.role, false));
    }
    if (!fixedTargetMatches(requested, fixedSelection, input.providers)) {
      return Effect.fail(fixedTargetFailure(request.role, true));
    }
    target = {
      providerInstanceId: fixedSelection.instanceId,
      model: fixedSelection.model,
      options: fixedSelection.options ?? [],
    };
    const failover = failoverWorker(balanceContext, fixedSelection);
    if (failover !== null) {
      if (isOrchestratorMcpFailure(failover)) return Effect.fail(failover);
      routing = failover.routing;
      if (failover.selection !== undefined) {
        target = {
          providerInstanceId: failover.selection.instanceId,
          model: failover.selection.model,
          ...(failover.selection.options === undefined
            ? {}
            : { options: failover.selection.options }),
        };
      }
    }
  } else if (!settings.agentWorkerModelSelectionFixed) {
    const explicit =
      requested?.providerInstanceId !== undefined ||
      requested?.driverKind !== undefined ||
      requested?.model !== undefined;
    const roleModel = explicit ? null : agentWorkerModelForRole(settings, request.role);
    const options = requested?.options ?? roleModel?.options;
    target =
      roleModel === null
        ? requested
        : {
            providerInstanceId: roleModel.instanceId,
            model: roleModel.model,
            ...(options === undefined ? {} : { options }),
          };
    if (explicit && requested !== undefined && !input.isRetry) {
      const configuredSubscriptionCandidates = [
        agentWorkerModelForRole(settings, request.role),
        settings.agentWorkerModelSelection,
        settings.agentReviewWorkerModelSelection,
        settings.agentResearchWorkerModelSelection,
        ...settings.agentWorkerBalanceModels,
      ].filter((candidate): candidate is ModelSelection => candidate !== null);
      const preferredSubscription = preferConfiguredSubscriptionTarget(
        balanceContext,
        requested,
        configuredSubscriptionCandidates,
      );
      if (preferredSubscription !== null) {
        target = preferredSubscription.target;
        routing = preferredSubscription.routing;
      }
    }
    if (agentBalancesWorkers(settings) && !input.isRetry) {
      if (explicit && target !== undefined) {
        const refused = checkExplicitTarget(
          balanceContext,
          target,
          parent.thread.modelSelection.instanceId,
        );
        if (refused !== undefined) return Effect.fail(refused);
      } else {
        const balanced = balanceWorker(balanceContext, roleModel ?? parent.thread.modelSelection);
        if (isOrchestratorMcpFailure(balanced)) return Effect.fail(balanced);
        routing = balanced.routing;
        if (balanced.selection !== undefined) {
          target = {
            providerInstanceId: balanced.selection.instanceId,
            model: balanced.selection.model,
            ...(balanced.selection.options === undefined
              ? {}
              : { options: balanced.selection.options }),
          };
        }
      }
    } else if (!explicit && !input.isRetry) {
      const failover = failoverWorker(balanceContext, roleModel ?? parent.thread.modelSelection);
      if (failover !== null) {
        if (isOrchestratorMcpFailure(failover)) return Effect.fail(failover);
        routing = failover.routing;
        if (failover.selection !== undefined) {
          target = {
            providerInstanceId: failover.selection.instanceId,
            model: failover.selection.model,
            ...(failover.selection.options === undefined
              ? {}
              : { options: failover.selection.options }),
          };
        }
      }
    }
  }
  // An explicit isolation, "shared" included, wins over the Worker workspace setting.
  const isolation =
    request.isolation ?? (settings.agentWorkerWorkspace === "worktree" ? "worktree" : undefined);
  const readOnly = agentWorkerIsReadOnly(settings, request.role);
  const headerLines = [
    isolation === "worktree" && !readOnly ? WORKTREE_WORKER_LINE : null,
    readOnly ? AGENT_READ_ONLY_WORKER_LINE : null,
    workerDepthLine(settings, workerDepth),
  ].filter((part) => part !== null);
  return Effect.succeed({
    target,
    isolation,
    ...(routing === undefined ? {} : { routing }),
    headerLines,
  });
}

type DelegationParent = Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">;

/** The checked request plus what the later steps need. */
export interface PreparedDelegation extends Pick<
  OrchestratorMcpDelegateTaskInput,
  "target" | "task" | "isolation"
> {
  readonly settings: AgentSettings;
  readonly isRetry: boolean;
  /** Why worker balancing picked the target, when it ran. */
  readonly routing?: string;
  /** Idle peer selected by fleet worker routing when opted in and this host is busy. */
  readonly fleetRouting?: FleetWorkerRecommendation; // Fork add-on(fleet-worker-routing)
  /** Cache descriptor for pure read-only delegations so `finalizeDelegation` can store hits. */
  readonly cacheInput?: ReadOnlyDelegationCacheInput; // Fork add-on(fleet-worker-routing)
  /** Atomic per-`rootThreadId` admission slot reservation released once persisted in ProjectionStore. */
  readonly slotReservation?: { readonly rootThreadId: ThreadId; readonly reservationId: string };
  /** Review governor reservation key when this delegation is a governed review worker. */
  readonly reviewReservationKey?: string;
}

const orchestrationFailure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

export const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const fleetRouter = yield* makeFleetWorkerRouter; // Fork add-on(fleet-worker-routing)

  const readThread = (threadId: ThreadId) =>
    threadManagement
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.mapError(() => orchestrationFailure("Unable to read a related worker thread.")));

  /**
   * The workers above the delegating agent, nearest first, up to the thread's
   * agent (the first thread that is not a subagent), which comes last. Stops
   * past the deepest allowed level, which is enough to refuse.
   */
  const subagentChain = Effect.fn("DelegationPolicy.subagentChain")(function* (
    parent: DelegationParent,
  ) {
    const chain: Array<DelegationParent> = [parent];
    let current = parent;
    while (
      current.thread.lineage.relationshipToParent === "subagent" &&
      current.thread.lineage.parentThreadId !== null &&
      chain.length <= MAX_AGENT_DELEGATION_DEPTH + 1
    ) {
      current = yield* readThread(current.thread.lineage.parentThreadId);
      chain.push(current);
    }
    return chain;
  });

  /** Running workers under `top`, at every level. Finished workers' threads are walked too. */
  const activeWorkersUnder = (top: DelegationParent, maxDepth: number) => {
    const count = Effect.fn("DelegationPolicy.countActiveWorkers")(function* (
      subagents: DelegationSubagents,
      level: number,
    ): Effect.fn.Return<number, OrchestratorMcpFailure> {
      let total = activeWorkerCount(subagents);
      if (level >= maxDepth) return total;
      for (const task of subagents) {
        if (task.origin !== "app_owned" || task.childThreadId === null) continue;
        const child = yield* readThread(task.childThreadId);
        total += yield* count(child.subagents, level + 1);
      }
      return total;
    });
    return count(top.subagents, 1);
  };

  /** `parent`'s worker chain up to the thread's agent, and the settings it delegates under. */
  const resolveParent = Effect.fn("DelegationPolicy.resolveParent")(function* (
    parent: DelegationParent,
  ) {
    const chain = yield* subagentChain(parent);
    const top = chain[chain.length - 1] ?? parent;
    const value = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => orchestrationFailure("Unable to read server settings.")),
    );
    // Every ancestor's preset counts, nearest first, then a fork's source and the root.
    const settings = resolveThreadAgentSettings(value, parent.thread.projectId, [
      ...chain.map((entry) => entry.thread.id),
      top.thread.lineage.parentThreadId ?? undefined,
      parent.thread.lineage.rootThreadId,
    ]);
    return { chain, top, settings, fallbackModelSelection: value.fallbackModelSelection };
  });

  /**
   * A task for another environment runs there as an ordinary thread under that
   * environment's settings, so only Off and the depth are checked here.
   */
  const checkRemote = Effect.fn("DelegationPolicy.checkRemote")(function* (threadId: ThreadId) {
    const { chain, settings } = yield* resolveParent(yield* readThread(threadId));
    if (settings.agentDelegationMode === "off") {
      return yield* delegationOffFailure();
    }
    if (chain.length > settings.agentMaxDelegationDepth) {
      return yield* depthFailure(settings.agentMaxDelegationDepth, chain.length);
    }
  });

  /** Runs before the target is resolved; refuses what the settings forbid. */
  const prepare = Effect.fn("DelegationPolicy.prepare")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly request: OrchestratorMcpDelegateTaskInput;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly isRetry: boolean;
    readonly cwd?: string | undefined;
  }): Effect.fn.Return<PreparedDelegation, OrchestratorMcpFailure> {
    const resolveWorkspaceCwd = (
      thread: Pick<OrchestrationV2ThreadProjection["thread"], "projectId" | "worktreePath">,
      explicitCwd?: string,
    ): Effect.Effect<string | undefined> =>
      explicitCwd !== undefined
        ? Effect.succeed(explicitCwd)
        : thread.worktreePath !== null
          ? Effect.succeed(thread.worktreePath)
          : projects.getById(thread.projectId).pipe(
              Effect.map((project) =>
                Option.getOrUndefined(Option.map(project, ({ workspaceRoot }) => workspaceRoot)),
              ),
              Effect.orElseSucceed(() => undefined),
            );

    const rootThreadId = input.parent.thread.lineage.rootThreadId;
    const workspaceCwd = input.isRetry
      ? undefined
      : yield* resolveWorkspaceCwd(input.parent.thread, input.cwd);

    // Serialize admission + slot reservation per rootThreadId to close the concurrent TOCTOU race
    // and enforce global L1 + L2 <= agentMaxParallelWorkers across depths 1 and 2 combined.
    const admitted = yield* withRootSlotLock(
      rootThreadId,
      Effect.gen(function* () {
        const parent: DelegationParent = {
          thread: input.parent.thread,
          subagents: (yield* readThread(input.parent.thread.id)).subagents,
        };
        const { chain, top, settings, fallbackModelSelection } = yield* resolveParent(parent);
        const now = yield* Clock.currentTimeMillis;
        const persistedActiveWorkers =
          input.isRetry || settings.agentDelegationMode === "off"
            ? 0
            : yield* activeWorkersUnder(top, settings.agentMaxDelegationDepth);
        const pendingSlots =
          input.isRetry || settings.agentDelegationMode === "off"
            ? 0
            : prunePendingSlots(rootThreadId, now);
        const activeWorkers = persistedActiveWorkers + pendingSlots;

        if (
          !input.isRetry &&
          settings.agentDelegationMode !== "off" &&
          activeWorkers >= BURST_REFRESH_WORKER_THRESHOLD &&
          Option.isSome(providerRegistryOption)
        ) {
          yield* maybeTriggerBurstQuotaRefresh({
            activeWorkers,
            now,
            refresh: () =>
              providerRegistryOption.value.refreshUsageLimits(undefined, { fresh: false }),
          }).pipe(Effect.forkDetach, Effect.asVoid);
        }

        let reviewReservationKey: string | undefined;
        if (
          !input.isRetry &&
          settings.agentDelegationMode !== "off" &&
          isReviewDelegationRole(input.request.role)
        ) {
          const diffSummary = yield* readWorkingTreeDiffSummary(workspaceCwd).pipe(
            Effect.orElseSucceed(() => null),
          );
          const decision = forkReviewGovernor.evaluate({
            scopeKey: rootThreadId,
            brief: input.request.task,
            reviewRoundsSetting: settings.agentReviewRounds,
            diffSummary,
            now,
          });
          if (decision.kind !== "allow") {
            return yield* new OrchestratorMcpFailure({
              code: decision.kind === "deny_max_rounds" ? "capability_denied" : "invalid_request",
              message: decision.reason,
            });
          }
          reviewReservationKey = decision.reservationKey;
        }

        const policy = yield* applyDelegationPolicy({
          ...input,
          parent,
          providers: input.providers,
          settings,
          level: { depth: chain.length - 1, activeWorkers },
          now,
          mainSelection: top.thread.modelSelection,
          fallbackModelSelection,
          affinityScopeId: rootThreadId,
        }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (reviewReservationKey !== undefined) {
                forkReviewGovernor.markFailed(reviewReservationKey);
              }
            }),
          ),
        );

        let slotReservation: PendingSlotReservation | undefined;
        if (!input.isRetry && settings.agentDelegationMode !== "off") {
          slotReservation = reservePendingSlot(rootThreadId, now);
          const chosenSelection: ModelSelection = {
            instanceId:
              policy.target?.providerInstanceId ?? parent.thread.modelSelection.instanceId,
            model: policy.target?.model ?? parent.thread.modelSelection.model,
          };
          const bucketKey = quotaBucketKey(input.providers, chosenSelection);
          reserveWorkerBurstSlot({
            reservationId: slotReservation.reservationId,
            bucketKey,
            model: chosenSelection.model,
            now,
          });
          recordPromptCacheAffinity({
            scopeId: rootThreadId,
            bucketKey,
            model: chosenSelection.model,
            now,
          });
        }

        return {
          parent,
          settings,
          activeWorkers,
          now,
          policy,
          slotReservation,
          reviewReservationKey,
        };
      }),
    );

    const { parent, settings, activeWorkers, now, policy, slotReservation, reviewReservationKey } =
      admitted;
    let task: string;
    if (policy.headerLines === null) {
      task = input.request.task;
    } else {
      const starterContext =
        !input.isRetry && workspaceCwd !== undefined
          ? yield* readWorkspaceStarterContext(workspaceCwd)
          : null;
      task = [
        ...policy.headerLines,
        ...(starterContext === null ? [] : [starterContext]),
        input.request.task,
      ].join("\n\n");
    }
    const rawCacheInput: ReadOnlyDelegationCacheInput = {
      cwd: workspaceCwd,
      role: input.request.role,
      task: input.request.task,
      title: input.request.title,
      isolation: input.request.isolation,
      agentReadOnlyReviewers: settings.agentReadOnlyReviewers,
    };
    const cacheInput =
      !input.isRetry && isPureReadOnlyDelegation(rawCacheInput) ? rawCacheInput : undefined;
    // Fork add-on(fleet-worker-routing): recommend an idle linked peer for advisory work when busy.
    const fleetRouting = yield* fleetRouter
      .recommend({
        projectId: parent.thread.projectId,
        settings,
        request: input.request,
        activeWorkers,
        isRetry: input.isRetry,
        now,
      })
      .pipe(Effect.orElseSucceed(() => null));
    const routing =
      fleetRouting === null
        ? policy.routing
        : policy.routing === undefined
          ? fleetRouting.routing
          : `${policy.routing} ${fleetRouting.routing}`;
    return {
      target: policy.target,
      isolation: policy.isolation,
      task,
      ...(routing === undefined ? {} : { routing }),
      ...(fleetRouting === null ? {} : { fleetRouting }),
      ...(cacheInput === undefined ? {} : { cacheInput }),
      ...(slotReservation === undefined
        ? {}
        : {
            slotReservation: {
              rootThreadId: slotReservation.rootThreadId,
              reservationId: slotReservation.reservationId,
            },
          }),
      ...(reviewReservationKey === undefined ? {} : { reviewReservationKey }),
      settings,
      isRetry: input.isRetry,
    };
  });

  /**
   * Resolves the best linked peer for automatic read-only worker offload when
   * `fleetWorkerRoutingEnabled` is on and the caller left `target.environmentId` unspecified.
   */
  const resolveAutoDispatch = Effect.fn("DelegationPolicy.resolveAutoDispatch")(function* (input: {
    readonly scope: McpInvocationContext.McpThreadInvocationScope;
    readonly request: OrchestratorMcpDelegateTaskInput;
    readonly isRetry: boolean;
  }): Effect.fn.Return<FleetAutoDispatchTarget | null> {
    if (
      input.isRetry ||
      input.scope.client?.linked === true ||
      input.request.target?.environmentId !== undefined ||
      input.request.target?.projectId !== undefined
    ) {
      return null;
    }
    const parent = yield* readThread(input.scope.thread.threadId).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (parent === null) return null;
    const resolved = yield* resolveParent(parent).pipe(Effect.orElseSucceed(() => null));
    if (resolved === null) return null;
    const { chain, top, settings } = resolved;
    if (
      settings.agentDelegationMode === "off" ||
      chain.length > settings.agentMaxDelegationDepth ||
      !settings.fleetWorkerRoutingEnabled ||
      !isReadOnlyAutoDispatchCandidate(settings, input.request)
    ) {
      return null;
    }
    const activeWorkers = yield* activeWorkersUnder(top, settings.agentMaxDelegationDepth).pipe(
      Effect.orElseSucceed(() => 0),
    );
    const now = yield* Clock.currentTimeMillis;
    return yield* fleetRouter
      .selectAutoDispatchTarget({
        scope: input.scope,
        projectId: parent.thread.projectId,
        settings,
        request: input.request,
        activeWorkers,
        isRetry: input.isRetry,
        now,
      })
      .pipe(Effect.orElseSucceed(() => null));
  });

  /**
   * Resolves workspace root and read-only eligibility context for cache lookup/storage without
   * bypassing Delegation Off or depth limits.
   */
  const resolveReadOnlyCacheContext = Effect.fn("DelegationPolicy.resolveReadOnlyCacheContext")(
    function* (input: {
      readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
      readonly cwd?: string | undefined;
    }): Effect.fn.Return<{
      readonly eligible: boolean;
      readonly cwd: string | undefined;
      readonly agentReadOnlyReviewers: boolean;
    }> {
      const cwd =
        input.cwd ??
        input.parent.thread.worktreePath ??
        (yield* projects.getById(input.parent.thread.projectId).pipe(
          Effect.map((project) =>
            Option.getOrUndefined(Option.map(project, ({ workspaceRoot }) => workspaceRoot)),
          ),
          Effect.orElseSucceed(() => undefined),
        ));
      const parentRecord = yield* readThread(input.parent.thread.id).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (parentRecord === null) {
        return { eligible: false, cwd, agentReadOnlyReviewers: false };
      }
      const resolved = yield* resolveParent(parentRecord).pipe(Effect.orElseSucceed(() => null));
      if (resolved === null) {
        return { eligible: false, cwd, agentReadOnlyReviewers: false };
      }
      const { chain, settings } = resolved;
      const eligible =
        settings.agentDelegationMode !== "off" && chain.length <= settings.agentMaxDelegationDepth;
      return {
        eligible,
        cwd,
        agentReadOnlyReviewers: settings.agentReadOnlyReviewers,
      };
    },
  );

  /**
   * With a Worker time limit, stops the worker's thread once it has run that
   * long. The timer lives in this server process, so a restart drops it.
   */
  const startTimeLimit = (
    prepared: PreparedDelegation,
    input: {
      readonly parentThreadId: ThreadId;
      readonly taskId: NodeId;
      readonly commandId: CommandId;
    },
  ): Effect.Effect<void> => {
    // Release the short-lived admission slot immediately now that dispatch persisted the subagent,
    // and bind the launched taskId to any active review governor reservation.
    releasePendingSlotReservation(prepared.slotReservation);
    if (prepared.reviewReservationKey !== undefined) {
      forkReviewGovernor.markInFlightStarted(prepared.reviewReservationKey, input.taskId);
    }
    const minutes = prepared.settings.agentWorkerTimeLimitMinutes;
    if (prepared.isRetry || prepared.settings.agentDelegationMode === "off" || minutes === null) {
      return Effect.void;
    }
    const stopIfRunning = Effect.gen(function* () {
      const { subagents } = yield* threadManagement.getThreadRecords(input.parentThreadId, [
        "subagents",
      ]);
      const task = subagents.find(
        (candidate) => candidate.id === input.taskId && candidate.origin === "app_owned",
      );
      if (
        task === undefined ||
        task.childThreadId === null ||
        !ACTIVE_WORKER_STATUSES.has(task.status)
      ) {
        return;
      }
      yield* threadManagement.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`${input.commandId}:time-limit`),
        threadId: task.childThreadId,
        reason: `Worker time limit of ${minutes} minutes reached (Settings, Agents, Worker time limit).`,
      });
    });
    return Effect.sleep(Duration.minutes(minutes)).pipe(
      Effect.andThen(stopIfRunning),
      Effect.catchCause((cause) =>
        Effect.logWarning("agent-instructions.worker-time-limit.failed", {
          taskId: input.taskId,
          cause,
        }),
      ),
      Effect.forkDetach,
      Effect.asVoid,
    );
  };

  return {
    prepare,
    checkRemote,
    startTimeLimit,
    resolveAutoDispatch,
    resolveReadOnlyCacheContext,
    markPeerDispatchFailed: fleetRouter.markPeerDispatchFailed,
  } as const;
});
