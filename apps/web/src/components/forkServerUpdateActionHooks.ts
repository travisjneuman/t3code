/**
 * Fork helpers for ServerUpdateAction.tsx (maintenance-queue gating & host release-source guard).
 * Fork add-on: core (bridges maintenance-queue and host-releases).
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { confirmHostReleaseSource, forkHostsOnly } from "~/host-release/hostReleaseGuard";
import { useQueuedServerUpdate } from "~/maintenance-queue/useQueuedUpdate";

export {
  confirmHostReleaseSource as confirmForkServerUpdate,
  useQueuedServerUpdate as useForkServerUpdateCommand,
};

/** Drops non-fork and already-pending hosts from a bulk server update batch. */
export function filterForkBulkUpdateTargets<
  Target extends { readonly environmentId: EnvironmentId; readonly serverLabel: string },
>(targets: ReadonlyArray<Target>, pendingIds: ReadonlySet<EnvironmentId>): Target[] {
  return forkHostsOnly(targets).filter((target) => !pendingIds.has(target.environmentId));
}
