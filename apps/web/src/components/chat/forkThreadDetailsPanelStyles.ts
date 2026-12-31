/**
 * Fork styles for threadDetailsPanelStyles.ts (compact lineage subagent rows).
 * Fork add-on: subagent-tree.
 *
 * @module forkThreadDetailsPanelStyles
 */
import { AGENT_LINE_CLASS } from "../../sidebar-compact/agentLines";

/** Builds the subagent-tree compact lineage row and split-control class strings. */
export function createForkThreadDetailsPanelAgentStyles(
  rowSurfaceClass: string,
  splitButtonSurfaceClass: string,
  splitGroupSurfaceClass: string,
) {
  const controlClass = `${AGENT_LINE_CLASS} min-w-0 border-transparent px-2.5 text-foreground/80`;
  const THREAD_DETAILS_PANEL_AGENT_LINE_CLASS = `${controlClass} justify-start ${rowSurfaceClass}`;
  const THREAD_DETAILS_PANEL_AGENT_SPLIT_GROUP_CLASS = `flex h-5 w-full items-center rounded-md ${splitGroupSurfaceClass}`;
  const primaryClass = `${controlClass} flex-1 justify-start rounded-e-none ${splitButtonSurfaceClass}`;
  const secondaryClass = `${controlClass} w-5 justify-center rounded-s-none px-0 ${splitButtonSurfaceClass}`;
  const iconActionClass = `size-4 justify-center rounded-sm border-transparent bg-transparent p-0 sm:size-4 ${rowSurfaceClass}`;
  const THREAD_DETAILS_PANEL_AGENT_SPLIT_SEPARATOR_CLASS = "h-3 w-px shrink-0 bg-border/65";
  const THREAD_DETAILS_PANEL_AGENT_PARTS = {
    agentLine: THREAD_DETAILS_PANEL_AGENT_LINE_CLASS,
    agentPrimary: primaryClass,
    agentSecondary: secondaryClass,
    agentIcon: iconActionClass,
  };
  return {
    THREAD_DETAILS_PANEL_AGENT_LINE_CLASS,
    THREAD_DETAILS_PANEL_AGENT_SPLIT_GROUP_CLASS,
    THREAD_DETAILS_PANEL_AGENT_SPLIT_SEPARATOR_CLASS,
    THREAD_DETAILS_PANEL_AGENT_PARTS,
  };
}
