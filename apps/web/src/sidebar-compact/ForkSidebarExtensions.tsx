/**
 * Fork extensions mounted from Sidebar.tsx so upstream sidebar changes stay isolated to one-line
 * hook calls.
 *
 * @module ForkSidebarExtensions
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { MouseEvent } from "react";

import type { SidebarProviderEntry } from "../components/sidebar/SidebarThreadRow";
import type { joinMenuGroups } from "../components/threadActionMenu.logic";
// fork-addons:begin
import { startInDefaultProject } from "../default-project/defaultProject"; // Fork add-on(default-project)
import { ExternalSessionsSidebarSection } from "../external-sessions/ExternalSessionsSidebarSection"; // Fork add-on(other-agents)
import { isBulkThreadMenuId, useBulkThreadMenu } from "../fork-sidebar/useBulkThreadMenu"; // Fork add-on(multi-select-menu)
import { useScratchThreadClick } from "../fork-sidebar/useScratchThreadClick"; // Fork add-on(no-project-start)
import { HermesSidebarSection } from "../hermes/HermesSidebarSection"; // Fork add-on(hermes)
import { isHermesThread } from "../hermes/hermesSessions"; // Fork add-on(hermes)
// fork-addons:end
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import type { SidebarThreadSummary } from "../types";

export { isBulkThreadMenuId };

export type SidebarProviderEntriesByEnvironment = ReadonlyMap<
  string,
  ReadonlyMap<string, SidebarProviderEntry>
>;

/** Excludes Hermes threads from upstream sidebar shelves; they render in their own section. */
export function filterNonHermesThreads<T extends Parameters<typeof isHermesThread>[0]>(
  threads: readonly T[],
  providerEntriesByEnvironment: SidebarProviderEntriesByEnvironment,
): readonly T[] {
  return threads.filter((thread) => !isHermesThread(thread, providerEntriesByEnvironment));
}

/** Handles fork plain-click new-thread targets (default project, then No project); Shift falls through. */
export function useForkSidebarNewThread(input: {
  readonly projectGroups: Parameters<typeof startInDefaultProject>[0];
  readonly newThreadContext: Parameters<typeof startInDefaultProject>[1];
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly isMobile: boolean;
  readonly setOpenMobile: (open: boolean) => void;
}) {
  const { projectGroups, newThreadContext, primaryEnvironmentId, isMobile, setOpenMobile } = input;
  const startScratchThreadOnClick = useScratchThreadClick(
    newThreadContext.activeThread?.environmentId ??
      newThreadContext.activeDraftThread?.environmentId ??
      primaryEnvironmentId,
    () => {
      if (isMobile) setOpenMobile(false);
    },
  );
  return (event?: Pick<MouseEvent, "shiftKey">): boolean => {
    if (startInDefaultProject(projectGroups, newThreadContext, primaryEnvironmentId, event)) {
      if (isMobile) setOpenMobile(false);
      return true;
    }
    return startScratchThreadOnClick(event);
  };
}

interface ForkBulkSidebarContext {
  readonly threads: ReadonlyArray<SidebarThreadSummary>;
  readonly settledKeys: ReadonlySet<string>;
  readonly snoozedKeys: ReadonlySet<string>;
  readonly serverConfigs: ReadonlySet<EnvironmentId>;
  readonly projectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly projectScopeKeys: ReadonlyArray<string>;
  readonly setProjectScopeKeys: (keys: ReadonlyArray<string>) => void;
  readonly openProjectSettings: (
    group: SidebarProjectSnapshot,
    projectRef: ScopedProjectRef,
  ) => void;
  readonly projectByKey: ReadonlyMap<string, { readonly workspaceRoot: string }>;
}

/** Wraps upstream `joinMenuGroups` so multi-select menu items merge without touching upstream JSX. */
export function useForkBulkThreadMenu(upstreamJoinMenuGroups: typeof joinMenuGroups) {
  const bulkThreadMenu = useBulkThreadMenu();
  return (context: ForkBulkSidebarContext) => {
    const bulk = bulkThreadMenu({
      threads: context.threads,
      settledKeys: context.settledKeys,
      snoozedKeys: context.snoozedKeys,
      isConfigLoaded: (environmentId) => context.serverConfigs.has(environmentId),
      projectGroupOf: (thread) =>
        context.projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (projectRef) =>
              projectRef.environmentId === thread.environmentId &&
              projectRef.projectId === thread.projectId,
          ),
        ) ?? null,
      projectScopeKeys: context.projectScopeKeys,
      setProjectScopeKeys: context.setProjectScopeKeys,
      openProjectSettings: context.openProjectSettings,
      workspacePathOf: (thread) =>
        thread.worktreePath ??
        context.projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
        null,
    });
    return {
      joinMenuGroups: <T extends string>(
        groups: ReadonlyArray<ReadonlyArray<ContextMenuItem<T>>>,
      ) => bulk.withItems(upstreamJoinMenuGroups(groups)),
      run: bulk.run,
    };
  };
}

/** Fork sidebar sections mounted below upstream shelves when not searching threads. */
export function ForkSidebarSections({ hidden }: { readonly hidden: boolean }) {
  if (hidden) return null;
  return (
    <>
      {/* fork-addons:begin */}
      <HermesSidebarSection /* Fork add-on(hermes) */ />
      <ExternalSessionsSidebarSection /* Fork add-on(other-agents) */ />
      {/* fork-addons:end */}
    </>
  );
}
