/**
 * Fork helpers for CommandPalette.tsx (session-search group & fork UX palette actions).
 * Fork add-on: core (bridges session-search, other-agents, and agent-instructions).
 */
import { buildForkChatPaletteActions } from "../fork-chat/ForkWakeupDigestModal";
import {
  buildForkUxPaletteActions,
  type ThreadJumpNavigate,
} from "../fork-ux/WorkingThreadJumpHost";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useSessionSearchPaletteGroup } from "../session-search/commandPaletteGroup";
import type { CommandPaletteActionItem, CommandPaletteView } from "./CommandPalette.logic";

/** Resolves fork-owned command palette actions and trailing external-session search results. */
export function useForkCommandPalette(input: {
  readonly threadSearchQuery: string;
  readonly navigate: ThreadJumpNavigate;
  readonly currentThreadKey: string | null;
}): {
  readonly actionItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly appendGroups: (groups: CommandPaletteView["groups"]) => CommandPaletteView["groups"];
} {
  const routeTarget = useThreadRouteTarget();
  const activeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const otherAgentsGroup = useSessionSearchPaletteGroup(input.threadSearchQuery);
  const actionItems = [
    ...buildForkUxPaletteActions({
      navigate: input.navigate,
      currentThreadKey: input.currentThreadKey,
    }),
    ...buildForkChatPaletteActions({
      threadSearchQuery: input.threadSearchQuery,
      activeThreadRef,
    }),
  ];
  return {
    actionItems,
    appendGroups: (groups) => (otherAgentsGroup === null ? groups : [...groups, otherAgentsGroup]),
  };
}
