/**
 * Fork helpers for ThreadRelationshipsControl.tsx (nested subagent lineage trees and compact rows).
 * Fork add-on: subagent-tree.
 */
import type { RuntimeSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import type {
  ThreadRelationshipGraph,
  ThreadRelationshipWalkRow,
} from "@t3tools/client-runtime/state/thread-relationships";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { T, useGT, useMessages } from "gt-react";
import { ArrowRightIcon, PlusIcon, SquareIcon, type LucideIcon } from "lucide-react";
import {
  createContext,
  useContext,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  lineageIndentStyle,
  nestSubagentLineage,
  useSubagentDescendantShells,
} from "../../subagents/lineageTree";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_AGENT_LINE_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

export { useSubagentDescendantShells };

const ForkCompactLineageContext = createContext(false);

export function ForkCompactLineageProvider(props: {
  readonly compact?: boolean | undefined;
  readonly children: ReactNode;
}) {
  return (
    <ForkCompactLineageContext.Provider value={props.compact === true}>
      {props.children}
    </ForkCompactLineageContext.Provider>
  );
}

/** Combines upstream relationship shells, nested descendant subagent shells, and archived shells. */
export function useForkLineageShells(
  ref: ScopedThreadRef,
  relationshipShells: ReadonlyArray<OrchestrationV2ThreadShell>,
  archivedShells: ReadonlyArray<OrchestrationV2ThreadShell> | undefined,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  const descendantShells = useSubagentDescendantShells(ref);
  return [...relationshipShells, ...descendantShells, ...(archivedShells ?? [])];
}

export type ForkLineageRemoteSubagent = OrchestrationV2Subagent & {
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
};

export type ForkLineageRow =
  | ThreadRelationshipWalkRow
  | { readonly remote: ForkLineageRemoteSubagent };

export interface ForkLineageGroupDef {
  readonly id: string;
  readonly label: string | null;
  readonly rows: ReadonlyArray<ForkLineageRow>;
  readonly expanded: boolean;
  readonly compact?: boolean | undefined;
}

/** Builds nested lineage groups and running subagent count for ThreadRelationshipsPanel. */
export function resolveForkLineageGroups(input: {
  readonly graph: ThreadRelationshipGraph;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "subagents"> | null;
  readonly currentThreadId: ThreadId;
  readonly related: ReadonlyArray<ThreadRelationshipWalkRow>;
  readonly active: ReadonlyArray<ThreadRelationshipWalkRow>;
  readonly previous: ReadonlyArray<ThreadRelationshipWalkRow>;
  readonly remoteActive: ReadonlyArray<{ readonly remote: ForkLineageRemoteSubagent }>;
  readonly remotePrevious: ReadonlyArray<{ readonly remote: ForkLineageRemoteSubagent }>;
  readonly previousLabel: string;
  readonly previousExpanded: boolean;
}): {
  readonly groups: ReadonlyArray<ForkLineageGroupDef>;
  readonly runningCount: number;
} {
  const lineage = nestSubagentLineage(
    input.graph,
    input.projection,
    input.currentThreadId,
    input.active,
    input.previous,
  );
  const groups: ReadonlyArray<ForkLineageGroupDef> = [
    { id: "related", label: null, rows: input.related, expanded: true },
    {
      id: "active",
      label: null,
      rows: [...lineage.active, ...input.remoteActive],
      expanded: true,
      compact: true,
    },
    {
      id: "previous",
      label: input.previousLabel,
      rows: [...lineage.previous, ...input.remotePrevious],
      expanded: input.previousExpanded,
      compact: true,
    },
  ];
  const runningCount =
    (input.projection?.subagents.filter(
      (agent) =>
        agent.childThreadId === null &&
        agent.remoteChild === undefined &&
        agent.status === "running",
    ).length ?? 0) +
    lineage.active.filter(({ edge }) => edge.status === "running").length +
    input.remoteActive.filter(({ remote }) => remote.status === "running").length;
  return { groups, runningCount };
}

/** Returns indentation style and compact/default row classes for a lineage list item. */
export function forkLineageRowItemProps(
  depth: number,
  compact: boolean,
): {
  readonly style: CSSProperties | undefined;
  readonly className: string;
} {
  return {
    style: lineageIndentStyle(depth),
    className: `group relative flex items-center ${compact ? "h-5 rounded-md" : "h-8 rounded-lg"}`,
  };
}

export function ForkLineageShowMoreButton(props: {
  readonly compact?: boolean | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  const contextCompact = useContext(ForkCompactLineageContext);
  const compact = props.compact ?? contextCompact;
  return (
    <button
      type="button"
      onClick={props.onClick}
      className={
        compact
          ? cn(
              THREAD_DETAILS_PANEL_AGENT_LINE_CLASS,
              "text-muted-foreground/70 hover:text-foreground/80",
            )
          : `flex h-8 w-full cursor-pointer items-center rounded-lg ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-sm font-medium text-muted-foreground/70 hover:bg-black/[0.055] hover:text-foreground/80 dark:hover:bg-white/[0.075]`
      }
    >
      <PlusIcon aria-hidden className={compact ? "size-3 shrink-0" : "size-4 shrink-0"} />
      {props.children}
    </button>
  );
}

export function ForkRelationshipRowContent(props: {
  readonly isSubagent: boolean;
  readonly isParent: boolean;
  readonly compact: boolean;
  readonly providerDriver: ProviderDriverKind | undefined;
  readonly provider: ServerProvider | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly fallbackIcon: LucideIcon;
  readonly rowStatus: string | null;
  readonly threadTitle: string;
  readonly agent: Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt"> | undefined;
  readonly failed: boolean;
  readonly parked: boolean;
  readonly canStopWorkflow: boolean;
  readonly trailingVisibilityClass: string;
  readonly environmentId: EnvironmentId;
  readonly isMergeTarget: boolean;
  readonly hasWorkflowGroup: boolean;
}) {
  const m = useMessages();
  return (
    <>
      <ThreadRelationshipIcon
        driver={props.isSubagent && !props.isParent ? props.providerDriver : undefined}
        provider={props.provider}
        providerEntries={props.providerEntries}
        fallbackIcon={props.fallbackIcon}
        status={props.rowStatus}
        compact={props.compact}
      />
      <span className="min-w-0 flex-1">
        <span
          className={
            props.compact
              ? "block truncate text-left"
              : "block truncate text-left text-sm font-medium leading-4 text-foreground/85"
          }
          dir={textDirection(props.threadTitle)}
        >
          {props.threadTitle}
        </span>
      </span>
      {props.agent ? null : (
        <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
      )}
      {props.agent &&
      !props.failed &&
      !props.parked &&
      (deriveSubagentElapsedMs(props.agent, 0) !== null || props.canStopWorkflow) ? (
        <span
          className={`shrink-0 ${props.compact ? "" : "text-2xs"} font-normal tabular-nums text-muted-foreground ${props.canStopWorkflow ? "min-w-6 text-end" : ""} ${props.trailingVisibilityClass}`}
        >
          <AgentElapsed environmentId={props.environmentId} agent={props.agent} compact />
        </span>
      ) : !props.isMergeTarget ? (
        <span
          className={
            props.hasWorkflowGroup
              ? "sr-only"
              : `shrink-0 ${props.compact ? "" : "text-2xs"} ${props.failed ? "text-destructive" : "text-muted-foreground"} ${props.trailingVisibilityClass}`
          }
        >
          {threadRelationshipStatusLabel(props.parked ? "waiting" : props.rowStatus, m)}
        </span>
      ) : null}
    </>
  );
}

export function ForkStopSubagentButton(props: {
  readonly compact: boolean;
  readonly threadTitle: string;
  readonly stopping: boolean;
  readonly disabled: boolean;
  readonly onStop: () => void;
}) {
  const gt = useGT();
  return (
    <div
      className={`pointer-events-none absolute ${props.compact ? "right-0.5" : "right-1"} top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100`}
    >
      <SharedTooltipTrigger
        render={
          <ThreadDetailsControl
            size="icon-xs"
            variant="ghost"
            part={props.compact ? "agentIcon" : "icon"}
            tone="destructive"
            aria-label={gt`Stop subagent ${{ threadTitle: props.threadTitle }}`}
            disabled={props.disabled}
            onClick={props.onStop}
          />
        }
        label={
          <>
            <T>Stop subagent</T>
          </>
        }
        side="left"
      >
        {props.stopping ? (
          <Spinner aria-hidden size={props.compact ? "2xs" : "xs"} />
        ) : (
          <SquareIcon
            aria-hidden
            className={`${props.compact ? "size-2.5" : "size-3"} fill-current`}
          />
        )}
      </SharedTooltipTrigger>
    </div>
  );
}

/** Renders a lineage relationship row with subagent nesting indent, compact styling, and stop action. */
export function ForkRelationshipRow(props: {
  readonly row: ThreadRelationshipWalkRow;
  readonly isSubagent: boolean;
  readonly isParent: boolean;
  readonly hasWorkflowGroup: boolean;
  readonly providerDriver: ProviderDriverKind | undefined;
  readonly provider: ServerProvider | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly fallbackIcon: LucideIcon;
  readonly rowStatus: string | null;
  readonly threadTitle: string;
  readonly agent: Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt"> | undefined;
  readonly failed: boolean;
  readonly parked: boolean;
  readonly canStopWorkflow: boolean;
  readonly trailingVisibilityClass: string;
  readonly environmentId: EnvironmentId;
  readonly isMergeTarget: boolean;
  readonly openProps: Record<string, unknown>;
  readonly RelationshipPopup: ComponentType<{
    readonly side: "left";
    readonly children: ReactNode;
  }>;
  readonly relationshipTooltip: ReactNode;
  readonly renderWorkflowRow?: (relationshipLink: ReactNode) => ReactNode;
  readonly renderMergeRow?: (relationshipContent: ReactNode) => ReactNode;
  readonly stopAction?: {
    readonly stopping: boolean;
    readonly disabled: boolean;
    readonly onStop: () => void;
  };
}) {
  const compact = props.isSubagent && !props.isParent;
  const relationshipContent = (
    <ForkRelationshipRowContent
      isSubagent={props.isSubagent}
      isParent={props.isParent}
      compact={compact}
      providerDriver={props.providerDriver}
      provider={props.provider}
      providerEntries={props.providerEntries}
      fallbackIcon={props.fallbackIcon}
      rowStatus={props.rowStatus}
      threadTitle={props.threadTitle}
      agent={props.agent}
      failed={props.failed}
      parked={props.parked}
      canStopWorkflow={props.canStopWorkflow}
      trailingVisibilityClass={props.trailingVisibilityClass}
      environmentId={props.environmentId}
      isMergeTarget={props.isMergeTarget}
      hasWorkflowGroup={props.hasWorkflowGroup}
    />
  );
  const { RelationshipPopup } = props;
  const relationshipLink = (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <ThreadDetailsControl
            size="sm"
            variant="ghost"
            part={props.hasWorkflowGroup ? "agentPrimary" : compact ? "agentLine" : "row"}
            {...props.openProps}
          />
        }
      >
        {relationshipContent}
      </TooltipTrigger>
      <RelationshipPopup side="left">{props.relationshipTooltip}</RelationshipPopup>
    </Tooltip>
  );
  if (props.renderWorkflowRow) {
    return props.renderWorkflowRow(relationshipLink);
  }
  return (
    <li {...forkLineageRowItemProps(props.row.depth, compact)}>
      {props.renderMergeRow ? props.renderMergeRow(relationshipContent) : relationshipLink}
      {props.stopAction ? (
        <ForkStopSubagentButton
          compact={compact}
          threadTitle={props.threadTitle}
          stopping={props.stopAction.stopping}
          disabled={props.stopAction.disabled}
          onStop={props.stopAction.onStop}
        />
      ) : null}
    </li>
  );
}
