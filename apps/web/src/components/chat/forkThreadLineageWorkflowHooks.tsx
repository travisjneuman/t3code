/**
 * Fork helpers for ThreadLineageWorkflowRow.tsx (compact subagent workflow rows and split controls).
 * Fork add-on: subagent-tree.
 */
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  workflowMemberModelSelection,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react";
import { ChevronDownIcon, SquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { textDirection } from "~/textDirection";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { CollapsibleSectionHeader, SectionHeaderStatus } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed, WorkflowMemberElapsed } from "./AgentElapsed";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_AGENT_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_AGENT_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";
import { ThreadRelationshipIcon } from "./ThreadRelationshipIcon";

type WorkflowPhase = SubagentWorkflowGroup["phases"][number];

interface PhaseElapsedValue {
  readonly status: "running" | "completed";
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

const PHASE_STATUS_LABEL = {
  running: msg({ context: "workflow phase status" })`running`,
  failed: msg({ context: "workflow phase status" })`failed`,
  stopped: msg({ context: "workflow phase status" })`stopped`,
  done: msg({ context: "workflow phase status" })`done`,
  "not started": msg({ context: "workflow phase status" })`not started`,
} satisfies Record<ReturnType<typeof phaseStatusLabel>, string | Msg>;

function phaseStatusLabel(phase: WorkflowPhase) {
  if (phase.state === "running") return "running";
  if (phase.members.some((member) => member.status === "failed")) return "failed";
  if (
    phase.members.some((member) => member.status === "cancelled" || member.status === "interrupted")
  ) {
    return "stopped";
  }
  return phase.state === "done" ? "done" : "not started";
}

function ForkWorkflowMemberRow({
  environmentId,
  member,
  providerInstanceId,
  provider,
  providers,
  providerEntries,
  anyInstanceBadge,
  driver,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly member: RuntimeSubagent;
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly anyInstanceBadge: boolean;
  readonly driver: ProviderDriverKind | undefined;
  readonly onOpen: (threadId: string, intent: SideThreadOpenIntent) => void;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const threadId = member.childThreadId;
  const canOpen = threadId !== null;
  return (
    <li>
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              part="agentLine"
              aria-label={gt`Open ${{ title: member.title }} chat`}
              disabled={!canOpen}
              {...(canOpen ? trigger((intent) => onOpen(threadId, intent)) : {})}
            />
          }
        >
          <ThreadRelationshipIcon
            driver={driver}
            provider={provider}
            providerEntries={providerEntries}
            anyInstanceBadge={anyInstanceBadge}
            status={member.status}
            compact
          />
          <span className="min-w-0 flex-1 truncate text-left" dir={textDirection(member.title)}>
            {member.title}
          </span>
          <span className="sr-only">{member.status}</span>
          {member.cached || member.startedAt ? (
            <span className="shrink-0 font-normal tabular-nums text-muted-foreground">
              <WorkflowMemberElapsed environmentId={environmentId} member={member} />
            </span>
          ) : null}
        </TooltipTrigger>
        <ThreadHoverCardPopup side="left">
          <SubagentTooltipContent
            title={member.title}
            model={member.model}
            providerInstanceId={providerInstanceId}
            origin="provider_native"
            modelSelection={workflowMemberModelSelection(member, providerInstanceId)}
            provider={provider}
            providers={providers}
            driver={driver}
            elapsed={<WorkflowMemberElapsed environmentId={environmentId} member={member} />}
            status={member.status}
            result={member.result ?? member.error}
            progress={member.progress}
          />
        </ThreadHoverCardPopup>
      </Tooltip>
    </li>
  );
}

/** Compact split header row with stop workflow control and expand/collapse toggle. */
export function ForkWorkflowHeaderRow({
  header,
  label,
  expanded,
  onToggleExpanded,
  onStop,
  stopping,
  stopDisabled,
}: {
  readonly header: ReactNode;
  readonly label: string;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onStop?: (() => void) | undefined;
  readonly stopping: boolean;
  readonly stopDisabled: boolean;
}) {
  const gt = useGT();
  return (
    <div className={cn("relative", THREAD_DETAILS_PANEL_AGENT_SPLIT_GROUP_CLASS)}>
      {header}
      {onStop ? (
        <div className="pointer-events-none absolute right-6 top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="agentIcon"
                tone="destructive"
                aria-label={gt`Stop workflow ${{ label }}`}
                disabled={stopDisabled}
                onClick={onStop}
              />
            }
            label={
              <>
                <T>Stop entire workflow</T>
              </>
            }
            side="left"
          >
            {stopping ? (
              <Spinner aria-hidden size="2xs" />
            ) : (
              <SquareIcon aria-hidden className="size-2.5 fill-current" />
            )}
          </SharedTooltipTrigger>
        </div>
      ) : null}
      <span aria-hidden="true" className={THREAD_DETAILS_PANEL_AGENT_SPLIT_SEPARATOR_CLASS} />
      <ThreadDetailsControl
        size="sm"
        variant="ghost"
        part="agentSecondary"
        aria-expanded={expanded}
        aria-label={expanded ? gt`Collapse ${{ label }}` : gt`Expand ${{ label }}`}
        onClick={onToggleExpanded}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 text-muted-foreground transition-transform",
            expanded && "rotate-180",
          )}
        />
      </ThreadDetailsControl>
    </div>
  );
}

/** Expanded phase and member tree aligned under the workflow row's compact icon. */
export function ForkWorkflowExpandedList({
  environmentId,
  phases,
  unphasedMembers,
  phaseOpen,
  onTogglePhase,
  getPhaseElapsed,
  providerInstanceId,
  provider,
  providers,
  providerEntries,
  anyInstanceBadge,
  driver,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly phases: ReadonlyArray<WorkflowPhase>;
  readonly unphasedMembers: ReadonlyArray<RuntimeSubagent>;
  readonly phaseOpen: ReadonlyMap<number, boolean>;
  readonly onTogglePhase: (phaseIndex: number, open: boolean) => void;
  readonly getPhaseElapsed: (phase: WorkflowPhase) => PhaseElapsedValue;
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly anyInstanceBadge: boolean;
  readonly driver: ProviderDriverKind | undefined;
  readonly onOpenThread: (threadId: string, intent: SideThreadOpenIntent) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <ul className="m-0 list-none p-0 ps-4.5">
      {phases.map((phase) => {
        const open = phaseOpen.get(phase.index) ?? phase.state === "running";
        const status = phaseStatusLabel(phase);
        return (
          <li key={phase.index}>
            <CollapsibleSectionHeader
              variant="panel"
              size="compact"
              tone={phase.state === "running" ? "emphasized" : "muted"}
              expanded={open}
              aria-label={
                open
                  ? gt`Collapse ${{ title: phase.title }} phase, ${{ status: m(PHASE_STATUS_LABEL[status]) }}`
                  : gt`Expand ${{ title: phase.title }} phase, ${{ status: m(PHASE_STATUS_LABEL[status]) }}`
              }
              onClick={() => onTogglePhase(phase.index, open)}
              accessory={
                <>
                  {status === "failed" ? (
                    <SectionHeaderStatus>
                      <T context="workflow phase status">Failed</T>
                    </SectionHeaderStatus>
                  ) : null}
                  <span className="shrink-0 font-normal tabular-nums">
                    {gt`${plural(
                      { count: phase.members.length },
                      {
                        one: part`${{ settled: phase.settledCount }}/${{ count: phase.members.length }} agent`,
                        other: part`${{ settled: phase.settledCount }}/${{ count: phase.members.length }} agents`,
                      },
                    )}`}
                  </span>
                  <span className="shrink-0 font-normal tabular-nums empty:hidden">
                    <AgentElapsed environmentId={environmentId} agent={getPhaseElapsed(phase)} />
                  </span>
                </>
              }
            >
              {phase.title}
            </CollapsibleSectionHeader>
            {open ? (
              <ul className="m-0 list-none p-0">
                {phase.members.map((member) => (
                  <ForkWorkflowMemberRow
                    environmentId={environmentId}
                    key={member.id}
                    member={member}
                    providerInstanceId={providerInstanceId}
                    provider={provider}
                    providers={providers}
                    providerEntries={providerEntries}
                    anyInstanceBadge={anyInstanceBadge}
                    driver={driver}
                    onOpen={onOpenThread}
                  />
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
      {unphasedMembers.map((member) => (
        <ForkWorkflowMemberRow
          environmentId={environmentId}
          key={member.id}
          member={member}
          providerInstanceId={providerInstanceId}
          provider={provider}
          providers={providers}
          providerEntries={providerEntries}
          anyInstanceBadge={anyInstanceBadge}
          driver={driver}
          onOpen={onOpenThread}
        />
      ))}
      {phases.length === 0 && unphasedMembers.length === 0 ? (
        <li className="flex h-5 items-center px-2.5 text-3xs text-muted-foreground/70">
          <T>No agents yet</T>
        </li>
      ) : null}
    </ul>
  );
}
