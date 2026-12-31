/**
 * Fork helpers for ProviderUpdatesAction.tsx (queued provider updates and managed runtime installs).
 * Fork add-on: core (bridges maintenance-queue and provider-runtime-updates).
 * @module forkProviderUpdatesActionHooks
 */
import type {
  ProviderUpdateCandidate,
  ProviderUpdateMachine,
} from "@t3tools/client-runtime/provider-update-all";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useQueuedProviderUpdate } from "~/maintenance-queue/useQueuedUpdate";
import { serverEnvironment } from "~/state/server";
import { useRuntimeInstalls } from "./providerRuntimeUpdates";

/** Wires queued provider updates and appends missing managed runtime installs to update candidates. */
export function useForkProviderUpdates(
  environmentIds: ReadonlyArray<EnvironmentId>,
  baseCandidatesByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ProviderUpdateCandidate>>,
) {
  const queuedUpdateProvider = useQueuedProviderUpdate(serverEnvironment.updateProvider);
  const runtimeInstalls = useRuntimeInstalls(environmentIds);
  const updateProvider = runtimeInstalls.withInstalls(queuedUpdateProvider);

  const candidatesByEnvironment = new Map<EnvironmentId, ProviderUpdateMachine["candidates"]>(
    baseCandidatesByEnvironment,
  );
  for (const environmentId of environmentIds) {
    const runtime = runtimeInstalls.candidates(environmentId);
    if (runtime.length > 0) {
      candidatesByEnvironment.set(environmentId, [
        ...(candidatesByEnvironment.get(environmentId) ?? []),
        ...runtime,
      ]);
    }
  }

  return { updateProvider, candidatesByEnvironment };
}
