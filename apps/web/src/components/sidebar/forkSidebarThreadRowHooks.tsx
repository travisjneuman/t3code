/**
 * Fork helpers for SidebarThreadRow.tsx (compact cards, hand-back line, subagent toggle, card meta).
 * Fork add-on: core (bridges compact-cards, other-agents, subagent-tree).
 */
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ReactNode } from "react";

import { ContinuedFromLine } from "../../external-sessions/handBack";
import { hostAccentColor } from "../../fork-ux/hostColors";
import { forkSlots } from "../../forkSlots";
import { THREAD_CARD_LAYOUT } from "../../sidebar-compact/threadCardLayout";
import { SubagentToggle } from "../../subagents/SidebarSubagentRows";
import type { SidebarThreadSummary } from "../../types";
import type { SidebarRowLine } from "./sidebarRowLayout";

export { SubagentToggle as ForkSubagentToggle, THREAD_CARD_LAYOUT };

export function ForkContinuedFromLine(props: {
  readonly thread: Pick<SidebarThreadSummary, "id" | "environmentId">;
}) {
  return (
    <ContinuedFromLine threadId={props.thread.id} environmentId={props.thread.environmentId} />
  );
}

export function ForkHostAccentDot(props: { readonly label: string }) {
  return (
    <span
      aria-hidden
      className="size-1.5 shrink-0 rounded-full"
      style={{ backgroundColor: hostAccentColor(props.label) }}
    />
  );
}

/** Renders the fork thread-card meta slot when active and the bottom line is not the title. */
export function ForkThreadCardMetaLine(props: {
  readonly titleLine: Exclude<SidebarRowLine, "hidden">;
  readonly metaLine: ReactNode;
  readonly thread: SidebarThreadSummary;
  readonly threadKey: string;
  readonly subagentCount: number;
  readonly environmentLabel: string | null;
  readonly environmentMachine: EnvironmentMachineKind;
  readonly terminalStatusIcon: ReactNode;
  readonly prBadge: ReactNode;
  readonly providerStack: ReactNode;
}) {
  const ThreadCardMeta = forkSlots.threadCardMeta;
  if (!ThreadCardMeta || props.titleLine === "bottom") return props.metaLine;
  return (
    <ThreadCardMeta
      thread={props.thread}
      threadKey={props.threadKey}
      subagentCount={props.subagentCount}
      environmentLabel={props.environmentLabel}
      environmentMachine={props.environmentMachine}
      terminalStatusIcon={props.terminalStatusIcon}
      prBadge={props.prBadge}
      providerStack={props.providerStack}
    />
  );
}
