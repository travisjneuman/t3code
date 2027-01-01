/**
 * Fork helpers for CommandPalette.tsx (session-search group & fork UX palette actions).
 * Fork add-on: core (bridges session-search and other-agents).
 */
import {
  buildForkUxPaletteActions,
  type ThreadJumpNavigate,
} from "../fork-ux/WorkingThreadJumpHost";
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
  const otherAgentsGroup = useSessionSearchPaletteGroup(input.threadSearchQuery);
  const actionItems = buildForkUxPaletteActions({
    navigate: input.navigate,
    currentThreadKey: input.currentThreadKey,
  });
  return {
    actionItems,
    appendGroups: (groups) => (otherAgentsGroup === null ? groups : [...groups, otherAgentsGroup]),
  };
}
