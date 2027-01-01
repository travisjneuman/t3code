/**
 * Fork helpers for SidebarChrome.tsx (source-sync button, maintenance capsule, compact footer CSS).
 * Fork add-on: core (bridges upstream-sync, maintenance-queue, and compact-cards).
 */
import type { ReactNode } from "react";

import "../../sidebar-compact/footerButtons.css";
import { MaintenanceQueueCapsule } from "~/maintenance-queue/MaintenanceQueueCapsule";
import { SidebarSourceSyncButton } from "~/source-updates/SidebarSourceSyncButton";

const FORK_SIDEBAR_CHROME: {
  readonly utilitySlot: ReactNode;
  readonly footerBanners: ReactNode;
} = {
  utilitySlot: <SidebarSourceSyncButton />,
  footerBanners: <MaintenanceQueueCapsule />,
};

/** Returns stable fork elements for the sidebar footer and utility row. */
export function resolveForkSidebarChrome() {
  return FORK_SIDEBAR_CHROME;
}
