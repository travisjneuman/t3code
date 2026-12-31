/**
 * Fork extensions mounted from Sidebar.tsx so upstream sidebar changes stay isolated to one-line
 * hook calls.
 *
 * @module ForkSidebarExtensions
 */
import { useAtomValue } from "@effect/atom-react";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, CircleDashedIcon, RadioIcon } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

import type { SidebarProviderEntry } from "../components/sidebar/SidebarThreadRow";
import type { joinMenuGroups } from "../components/threadActionMenu.logic";
import { useSidebar } from "../components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { cn, isMacPlatform } from "../lib/utils";
import { environmentThreadShells } from "../state/threads";
// fork-addons:begin
import { openCommandCenter } from "../command-center/CommandCenterHost"; // Fork add-on(command-center)
import { startInDefaultProject } from "../default-project/defaultProject"; // Fork add-on(default-project)
import { externalSessionEntriesAtom } from "../external-sessions/atoms"; // Fork add-on(command-center)
import { ExternalSessionsSidebarSection } from "../external-sessions/ExternalSessionsSidebarSection"; // Fork add-on(other-agents)
import { isBulkThreadMenuId, useBulkThreadMenu } from "../fork-sidebar/useBulkThreadMenu"; // Fork add-on(multi-select-menu)
import { useScratchThreadClick } from "../fork-sidebar/useScratchThreadClick"; // Fork add-on(no-project-start)
import { FleetPulseStrip } from "../fork-ux/FleetPulseStrip"; // Fork add-on(compact-cards)
import { HermesSidebarSection } from "../hermes/HermesSidebarSection"; // Fork add-on(hermes)
import { isHermesThread } from "../hermes/hermesSessions"; // Fork add-on(hermes)
// fork-addons:end
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import type { SidebarThreadSummary } from "../types";
import { AGENT_LINE_CLASS, AGENT_LINE_ICON_CLASS, AGENT_MORE_BUTTON_CLASS } from "./agentLines";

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

/**
 * Derived primitive running count from already-mounted sidebar atoms so the
 * trigger button re-renders only when the total active count changes.
 */
const activeNowCountAtom = Atom.make((get) => {
  let count = 0;
  for (const thread of get(environmentThreadShells.quietThreadShellsAtom)) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const isSubagent = thread.lineage.relationshipToParent === "subagent";
    if (isThreadWorking(thread) || (isSubagent && threadRuntimeIsActive(thread.runtime))) {
      count += 1;
    }
  }
  for (const entry of get(externalSessionEntriesAtom)) {
    if (entry.session.liveness === "running") count += 1;
  }
  return count;
}).pipe(Atom.withLabel("command-center:active-now-count"));

/** Compact sidebar trigger for the "Active Now" Command Center modal (Mod+Shift+A). */
export function ForkCommandCenterButton() {
  const gt = useGT();
  const activeCount = useAtomValue(activeNowCountAtom);
  const { isMobile, setOpenMobile } = useSidebar();
  const shortcutHint =
    typeof navigator !== "undefined" && isMacPlatform(navigator.platform) ? "⇧⌘A" : "Ctrl+Shift+A";

  return (
    <div className="mt-1 px-0.5">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={() => {
                if (isMobile) setOpenMobile(false);
                openCommandCenter();
              }}
              onMouseDown={(event) => event.preventDefault()}
              className={cn(
                AGENT_LINE_CLASS,
                "group h-6 px-(--sidebar-row-content-inset) text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              )}
            />
          }
        >
          <RadioIcon
            aria-hidden
            className={cn(
              AGENT_LINE_ICON_CLASS,
              activeCount > 0 ? "text-info-foreground" : "opacity-75",
            )}
          />
          <span className="min-w-0 flex-1 truncate font-medium">
            <T>Active Now</T>
          </span>
          {activeCount > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-info-foreground tabular-nums">
              <CircleDashedIcon aria-hidden className="size-2.5 shrink-0" />
              {activeCount}
            </span>
          ) : (
            <span className="shrink-0 text-3xs text-sidebar-muted-foreground/60 opacity-0 transition-opacity group-hover:opacity-100">
              {shortcutHint}
            </span>
          )}
        </TooltipTrigger>
        <TooltipPopup side="right">
          {gt`Active Now Command Center (${{ shortcut: shortcutHint }})`}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

/** Compact settled-shelf reveal button styled to match fork agent lines. */
export function ForkSettledMoreButton(props: {
  readonly baseClassName: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-sidebar-row="settled:more"
      data-sidebar-parent="shelf:settled"
      aria-disabled={props.disabled}
      onClick={props.onClick}
      className={cn(props.baseClassName, AGENT_MORE_BUTTON_CLASS)}
    >
      <ChevronDownIcon aria-hidden className={AGENT_LINE_ICON_CLASS} />
      {props.children}
    </button>
  );
}

/** Fork sidebar sections mounted below upstream shelves when not searching threads. */
export function ForkSidebarSections({ hidden }: { readonly hidden: boolean }) {
  if (hidden) return null;
  return (
    <>
      {/* fork-addons:begin */}
      <FleetPulseStrip /* Fork add-on(compact-cards) */ />
      <ForkCommandCenterButton /* Fork add-on(command-center) */ />
      <HermesSidebarSection /* Fork add-on(hermes) */ />
      <ExternalSessionsSidebarSection /* Fork add-on(other-agents) */ />
      {/* fork-addons:end */}
    </>
  );
}
