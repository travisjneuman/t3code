/**
 * Fork helpers for Sidebar.tsx so fork hooks, filters, and menu dispatch stay out of upstream code.
 * Fork add-on: core (bridges compact-cards, default-project, hermes, multi-select-menu,
 * no-project-start, other-agents, session-search, and subagent-tree).
 *
 * @module forkSidebarHooks
 */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import "../../sidebar-compact/threadCardLayout.css";
import { fleetHostFilterAtom } from "../../fork-ux/FleetPulseStrip";
import {
  forkSidebarThreadMenuBuilder,
  isForkThreadMenuId,
  runForkThreadMenuItem,
  type ForkThreadMenuId,
} from "../../forkThreadMenu";
import { SessionSearchResults } from "../../session-search/SessionSearchResults";
import {
  filterNonHermesThreads,
  ForkSettledMoreButton,
  ForkSidebarSections,
  isBulkThreadMenuId,
  useForkBulkThreadMenu,
  useForkSidebarNewThread,
} from "../../sidebar-compact/ForkSidebarExtensions";
import { useSidebarSubagents } from "../../subagents/SidebarSubagentRows";
import type { joinMenuGroups, ThreadActionMenuId } from "../threadActionMenu.logic";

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

/** Wires new-thread routing, bulk/single context menus, and nested subagent rows in one hook. */
export function useForkSidebarHooks(input: {
  readonly newThread: Parameters<typeof useForkSidebarNewThread>[0];
  readonly joinMenuGroups: typeof joinMenuGroups;
  readonly router: Parameters<typeof runForkThreadMenuItem>[2];
  readonly subagents: Parameters<typeof useSidebarSubagents>[0];
}) {
  const handleNewThread = useForkSidebarNewThread(input.newThread);
  const rawBulkMenu = useForkBulkThreadMenu(input.joinMenuGroups);
  const subagents = useSidebarSubagents(input.subagents);

  const bulkMenu = (context: Parameters<typeof rawBulkMenu>[0]) => {
    const bulk = rawBulkMenu(context);
    return {
      joinMenuGroups: bulk.joinMenuGroups,
      run: async <T extends string>(show: () => Promise<T | `fork-bulk:${string}` | null>) => {
        const clicked = await settlePromise(show);
        if (clicked._tag === "Failure") return clicked;
        if (clicked.value === null) return { _tag: "Success" as const, value: null };
        if (isBulkThreadMenuId(clicked.value)) {
          await bulk.run(clicked.value);
          return { _tag: "Success" as const, value: null };
        }
        return { _tag: "Success" as const, value: clicked.value };
      },
    };
  };

  const threadMenu = (
    thread: Parameters<typeof forkSidebarThreadMenuBuilder>[0],
    threadRef: ScopedThreadRef,
  ) => ({
    buildItems: forkSidebarThreadMenuBuilder(thread),
    run: async (show: () => Promise<ThreadActionMenuId | ForkThreadMenuId | null>) => {
      const clicked = await settlePromise(show);
      if (clicked._tag === "Failure") return clicked;
      if (clicked.value === null) return { _tag: "Success" as const, value: null };
      if (isForkThreadMenuId(clicked.value)) {
        await runForkThreadMenuItem(threadRef, clicked.value, input.router);
        return { _tag: "Success" as const, value: null };
      }
      return { _tag: "Success" as const, value: clicked.value };
    },
  });

  return { handleNewThread, bulkMenu, threadMenu, subagents };
}

export const forkSidebar = {
  SettledMoreButton: ForkSettledMoreButton,
  Sections: ForkSidebarSections,
  SessionSearchResults,
  filterNonHermesThreads,
  useFleetFilter: useForkFleetThreadFilter,
  useHooks: useForkSidebarHooks,
} as const;
