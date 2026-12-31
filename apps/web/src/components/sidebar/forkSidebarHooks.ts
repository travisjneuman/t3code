/**
 * Fork helpers for Sidebar.tsx so fork hooks, filters, and menu dispatch stay out of upstream code.
 * Fork add-on: core (bridges compact-cards, default-project, hermes, multi-select-menu,
 * no-project-start, other-agents, session-search, and subagent-tree).
 *
 * @module forkSidebarHooks
 */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import "../../sidebar-compact/threadCardLayout.css";
import { fleetHostFilterAtom } from "../../fork-ux/FleetPulseStrip";
import {
  forkSidebarThreadMenuBuilder,
  isForkThreadMenuId,
  runForkThreadMenuItem,
} from "../../forkThreadMenu";
import { SessionSearchResults } from "../../session-search/SessionSearchResults";
import { AGENT_LINE_ICON_CLASS, AGENT_MORE_BUTTON_CLASS } from "../../sidebar-compact/agentLines";
import {
  filterNonHermesThreads,
  ForkSidebarSections,
  isBulkThreadMenuId,
  useForkBulkThreadMenu,
  useForkSidebarNewThread,
} from "../../sidebar-compact/ForkSidebarExtensions";
import { useSidebarSubagents } from "../../subagents/SidebarSubagentRows";
import type { joinMenuGroups } from "../threadActionMenu.logic";

export {
  AGENT_LINE_ICON_CLASS,
  AGENT_MORE_BUTTON_CLASS,
  ForkSidebarSections,
  SessionSearchResults,
  filterNonHermesThreads,
  forkSidebarThreadMenuBuilder,
  isForkThreadMenuId,
  runForkThreadMenuItem,
};

/** Applies the fleet-host pulse filter alongside upstream environment exclusion. */
export function useForkFleetThreadFilter(
  allThreads: readonly EnvironmentThreadShell[],
  excludedEnvironmentIds: ReadonlySet<EnvironmentId>,
): {
  readonly fleetHostFilter: EnvironmentId | null;
  readonly threads: readonly EnvironmentThreadShell[];
} {
  const fleetHostFilter = useAtomValue(fleetHostFilterAtom);
  const threads =
    excludedEnvironmentIds.size === 0 && fleetHostFilter === null
      ? allThreads
      : allThreads.filter(
          (thread) =>
            !excludedEnvironmentIds.has(thread.environmentId) &&
            (fleetHostFilter === null || thread.environmentId === fleetHostFilter),
        );
  return { fleetHostFilter, threads };
}

/** Wires new-thread routing, multi-select bulk menu, and nested subagent rows in one sidebar hook. */
export function useForkSidebarHooks(input: {
  readonly newThread: Parameters<typeof useForkSidebarNewThread>[0];
  readonly joinMenuGroups: typeof joinMenuGroups;
  readonly subagents: Parameters<typeof useSidebarSubagents>[0];
}) {
  const handleNewThread = useForkSidebarNewThread(input.newThread);
  const rawBulkMenu = useForkBulkThreadMenu(input.joinMenuGroups);
  const subagents = useSidebarSubagents(input.subagents);

  const bulkMenu = (context: Parameters<typeof rawBulkMenu>[0]) => {
    const bulk = rawBulkMenu(context);
    return {
      joinMenuGroups: bulk.joinMenuGroups,
      runIfHandled: async (menuId: string | null): Promise<boolean> => {
        if (!isBulkThreadMenuId(menuId)) return false;
        await bulk.run(menuId);
        return true;
      },
    };
  };

  return { handleNewThread, bulkMenu, subagents };
}
