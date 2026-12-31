/**
 * Fork helpers for SidebarThreadRow.tsx (compact cards, hand-back line, subagent toggle, card meta).
 * Fork add-on: core (bridges compact-cards, other-agents, subagent-tree).
 */
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { ContinuedFromLine } from "../../external-sessions/handBack";
import { hostAccentColor } from "../../fork-ux/hostColors";
import { forkSlots } from "../../forkSlots";
import { THREAD_CARD_LAYOUT } from "../../sidebar-compact/threadCardLayout";
import { SubagentToggle } from "../../subagents/SidebarSubagentRows";
import type { SidebarThreadSummary } from "../../types";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import {
  sidebarRowItemFlexClassName,
  type SidebarRowLine,
  type SidebarRowToken,
} from "./sidebarRowLayout";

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

/** Data attribute applied to the row's `<li>` for compact card / slim row CSS targeting. */
export function forkRowItemAttrs(
  variant: "card" | "slim" | "folder" | "folder-multiline" | "outline",
): { readonly "data-fork-thread-card"?: string; readonly "data-fork-slim-row"?: string } {
  return variant === "card"
    ? { "data-fork-thread-card": THREAD_CARD_LAYOUT }
    : { "data-fork-slim-row": THREAD_CARD_LAYOUT };
}

/** Renders fork-customized projectName and environment row tokens; returns undefined for others. */
export function renderForkRowToken(
  token: SidebarRowToken,
  input: {
    readonly projectDisplayName: string | null;
    readonly environmentLabel: string | null;
    readonly environmentIcon: ReactNode;
    readonly compactEnvironment: ReactNode;
    readonly titleStretches: boolean;
  },
): ReactNode | undefined {
  if (token.id === "projectName") {
    return input.projectDisplayName ? (
      <span
        data-fork-card-part="project"
        className={cn(
          "truncate font-normal text-secondary-label text-xs",
          sidebarRowItemFlexClassName(token, input.titleStretches),
        )}
        dir={textDirection(input.projectDisplayName)}
      >
        {input.projectDisplayName}
      </span>
    ) : null;
  }
  if (token.id === "environment") {
    if (input.environmentLabel === null) return null;
    return token.form === "compact" ? (
      input.compactEnvironment
    ) : (
      <span
        className={cn(
          "flex items-center gap-1.5 text-secondary-label text-xs",
          sidebarRowItemFlexClassName(token, input.titleStretches),
        )}
      >
        {input.environmentIcon}
        <ForkHostAccentDot label={input.environmentLabel} />
        <span className="min-w-0 truncate" dir={textDirection(input.environmentLabel)}>
          {input.environmentLabel}
        </span>
      </span>
    );
  }
  return undefined;
}

/** Renders compact slim-row favicon sizing and nested subagent toggle before the row title. */
export function ForkSlimRowLeading(props: {
  readonly inFolder: boolean;
  readonly outline: boolean;
  readonly showProjectIcon: boolean;
  readonly dimmed: boolean;
  readonly dimmedClassName: string;
  readonly project: ProjectFaviconProject | null;
  readonly projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  readonly projectFavicon: ReactNode;
  readonly threadKey: string;
  readonly subagentCount: number;
}) {
  return (
    <>
      {props.inFolder || !props.showProjectIcon ? null : (
        <span
          className={cn(
            "flex shrink-0 items-center transition-opacity",
            props.dimmed && props.dimmedClassName,
          )}
        >
          {props.project ? (
            <ProjectFavicon
              project={props.project}
              fallbackProjects={props.projectIconFallbacks}
              className="size-3"
            />
          ) : null}
        </span>
      )}
      {props.outline && props.showProjectIcon ? props.projectFavicon : null}
      <SubagentToggle threadKey={props.threadKey} count={props.subagentCount} />
    </>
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

/** Renders the compact-tagged middle title line and fork bottom meta line for card rows. */
export function ForkThreadCardBody(props: {
  readonly middleFolds: boolean;
  readonly titleLine: Exclude<SidebarRowLine, "hidden">;
  readonly titleWraps: boolean;
  readonly titleGrows: boolean;
  readonly lineBadgeRoomClassName: string;
  readonly titleLineItems: ReactNode;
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
  return (
    <>
      {props.middleFolds ? null : (
        <div
          data-fork-card-part="title"
          className={cn(
            "mt-1 flex min-w-0 gap-1.5 overflow-x-clip",
            props.lineBadgeRoomClassName,
            props.titleWraps && props.titleLine === "middle"
              ? props.titleGrows
                ? "min-h-5 items-start"
                : "h-10 items-start"
              : "h-5 items-center",
          )}
        >
          {props.titleLineItems}
        </div>
      )}
      <ForkThreadCardMetaLine
        titleLine={props.titleLine}
        metaLine={props.metaLine}
        thread={props.thread}
        threadKey={props.threadKey}
        subagentCount={props.subagentCount}
        environmentLabel={props.environmentLabel}
        environmentMachine={props.environmentMachine}
        terminalStatusIcon={props.terminalStatusIcon}
        prBadge={props.prBadge}
        providerStack={props.providerStack}
      />
    </>
  );
}
