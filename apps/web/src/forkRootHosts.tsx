/**
 * The fork's app-wide coordinators and dialog hosts, mounted in the root route through this one
 * component inside the first-run gate. Fork add-on.
 *
 * @module forkRootHosts
 */
import type { ComponentType } from "react";

// fork-addons:begin
import { CommandCenterHost } from "./command-center/CommandCenterHost"; // Fork add-on(command-center)
import { FindCheckoutsDialogHost } from "./components/settings/FindCheckoutsDialog"; // Fork add-on(existing-checkout)
import { ExternalSessionAlertsHost } from "./external-sessions/ExternalSessionAlertsHost"; // Fork add-on(other-agents-alerts)
import { ForkWakeupDigestHost } from "./fork-chat/ForkWakeupDigestModal"; // Fork add-on(agent-instructions)
import { ForkSidebarOrphanCleanup } from "./fork-sidebar/ForkSidebarOrphanCleanup"; // Fork add-on(thread-retention)
import { WorkingThreadJumpHost } from "./fork-ux/WorkingThreadJumpHost"; // Fork add-on(core)
import { ZeroGpuIdleHost } from "./fork-ux/ZeroGpuIdleHost"; // Fork add-on(serve-efficiency)
import { HostReleaseAutoUpdate } from "./host-release/HostReleaseAutoUpdate"; // Fork add-on(host-releases)
import { MaintenanceQueueCoordinator } from "./maintenance-queue/MaintenanceQueueCoordinator"; // Fork add-on(maintenance-queue)

const FORK_ROOT_HOSTS: ReadonlyArray<readonly [key: string, ComponentType]> = [
  ["command-center", CommandCenterHost], // Fork add-on(command-center)
  ["maintenance-queue", MaintenanceQueueCoordinator], // Fork add-on(maintenance-queue)
  ["host-releases", HostReleaseAutoUpdate], // Fork add-on(host-releases)
  ["existing-checkout", FindCheckoutsDialogHost], // Fork add-on(existing-checkout)
  ["other-agents-alerts", ExternalSessionAlertsHost], // Fork add-on(other-agents-alerts)
  ["thread-retention", ForkSidebarOrphanCleanup], // Fork add-on(thread-retention)
  ["wakeup-digest", ForkWakeupDigestHost], // Fork add-on(agent-instructions)
  ["working-thread-jump", WorkingThreadJumpHost], // Fork add-on(core)
  ["zero-gpu-idle", ZeroGpuIdleHost], // Fork add-on(serve-efficiency)
];
// fork-addons:end

export function ForkRootHosts() {
  return (
    <>
      {FORK_ROOT_HOSTS.map(([key, Host]) => (
        <Host key={key} />
      ))}
    </>
  );
}
