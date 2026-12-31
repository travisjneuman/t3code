/**
 * Busy provider/server updates are queued and return interruption so callers skip them.
 * Desktop restarts are held in the main process; see ./desktopGate. Fork add-on.
 */
import {
  type AtomCommand,
  type AtomCommandResult,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { ProviderUpdateRunOutcome } from "@t3tools/client-runtime/provider-update-all";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MAINTENANCE_QUEUE_IDLE_MS } from "@t3tools/contracts/forkExports";
import type { ServerProviderUpdateInput, ServerSelfUpdateInput } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-react";

import { machineProviderFailure } from "../components/sidebar/updateEverything.logic";
import { useStableCallback } from "../hooks/useStableCallback";
import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import {
  idleForMs,
  isThisMachine,
  jobInstanceIds,
  jobWatchesHermes,
  maintenanceReleaseProviderSessions,
  refreshHermesActivity,
  withRpcTimeout,
} from "./activity";
import { enqueueUpdate, getQueuedUpdates, type QueuedUpdate } from "./queueStore";

interface ProviderUpdateRequest {
  readonly environmentId: EnvironmentId;
  readonly input: ServerProviderUpdateInput;
}

interface ServerUpdateRequest {
  readonly environmentId: EnvironmentId;
  readonly input: ServerSelfUpdateInput;
}

function queuedResult<A, E>(): AtomCommandResult<A, E> {
  const result = AsyncResult.failure<A, E>(Cause.interrupt());
  return result;
}

/**
 * Closes the provider's idle sessions on this machine so the update can
 * replace its executables. True when a session there turned busy since the
 * client last looked, so the update has to wait after all.
 */
async function releaseLocalProviderSessions(job: QueuedUpdate): Promise<boolean> {
  if (job.kind !== "provider") return false;
  const presentation = appAtomRegistry.get(
    environmentPresentations.presentationAtom(job.environmentId),
  );
  if (presentation === null || !isThisMachine(presentation.entry.target)) return false;
  // Without the grant the server refuses the call; skip it, which is the same unknown-is-idle.
  if (!appAtomRegistry.get(maintenanceReleaseProviderSessions.permissionAtom(job.environmentId))) {
    return false;
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(job.environmentId));
  const instanceIds = jobInstanceIds(job, config) ?? [];
  // A server without this RPC, or one that fails or never answers, closes
  // nothing and holds nothing: unknown is treated as idle.
  return withRpcTimeout(
    runAtomCommand(
      appAtomRegistry,
      maintenanceReleaseProviderSessions,
      { environmentId: job.environmentId, input: { instanceIds } },
      { reportFailure: false },
    ).then((result) => result._tag === "Success" && result.value.busy.length > 0),
    false,
  );
}

/**
 * True when the job's target has had active sessions within
 * MAINTENANCE_QUEUE_IDLE_MS, in which case the job is now queued. Otherwise
 * the caller runs the update.
 */
export async function holdUpdateIfBusy(job: QueuedUpdate): Promise<boolean> {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(job.environmentId));
  if (jobWatchesHermes(job, config)) await refreshHermesActivity(job.environmentId);
  const idle =
    idleForMs(job.environmentId, jobInstanceIds(job, config), Date.now()) >=
    MAINTENANCE_QUEUE_IDLE_MS;
  if (!idle || (await releaseLocalProviderSessions(job))) {
    enqueueUpdate(job);
    return true;
  }
  return false;
}

function useQueuedCommand<W extends ProviderUpdateRequest | ServerUpdateRequest, A, E>(
  command: AtomCommand<W, A, E>,
  toJob: (value: W, now: number) => QueuedUpdate,
): (value: W) => Promise<AtomCommandResult<A, E>> {
  const run = useAtomCommand(command, { reportFailure: false });
  return useStableCallback(async (value: W) =>
    (await holdUpdateIfBusy(toJob(value, Date.now()))) ? queuedResult<A, E>() : run(value),
  );
}

const toProviderJob = (value: ProviderUpdateRequest, now: number): QueuedUpdate => ({
  kind: "provider",
  environmentId: value.environmentId,
  input: value.input,
  queuedAt: now,
  notifiedAt: null,
});

const toServerJob = (value: ServerUpdateRequest, now: number): QueuedUpdate => ({
  kind: "server",
  environmentId: value.environmentId,
  input: value.input,
  queuedAt: now,
  notifiedAt: null,
});

/**
 * `useAtomCommand(serverEnvironment.updateProvider, { reportFailure: false })`
 * that queues the update while the provider is busy.
 */
export function useQueuedProviderUpdate<W extends ProviderUpdateRequest, A, E>(
  command: AtomCommand<W, A, E>,
): (value: W) => Promise<AtomCommandResult<A, E>> {
  return useQueuedCommand(command, toProviderJob);
}

/**
 * `useAtomCommand(serverEnvironment.updateServer, { reportFailure: false })`
 * that queues the update while the server is busy.
 */
export function useQueuedServerUpdate<W extends ServerUpdateRequest, A, E>(
  command: AtomCommand<W, A, E>,
): (value: W) => Promise<AtomCommandResult<A, E>> {
  return useQueuedCommand(command, toServerJob);
}

/** The Update everything line for a machine whose provider updates did not run. */
function interruptedProviderUpdateLine(
  environmentId: EnvironmentId,
  resolve: MessageResolver,
): string {
  return getQueuedUpdates().some(
    (job) => job.kind === "provider" && job.environmentId === environmentId,
  )
    ? resolve(msg("Provider update waits for active sessions"))
    : resolve(msg("Provider update interrupted"));
}

/** A machine's Update everything provider failure; one with a queued provider update waits. */
export function queuedMachineProviderFailure(
  environmentId: EnvironmentId,
  outcomes: readonly ProviderUpdateRunOutcome[],
  resolve: MessageResolver,
): string | null {
  const failure = machineProviderFailure(outcomes, resolve);
  return failure !== null && !outcomes.some((outcome) => outcome.status === "failed")
    ? interruptedProviderUpdateLine(environmentId, resolve)
    : failure;
}
