import type { SubagentWorkflowGroup } from "@t3tools/client-runtime/state/subagentRuntime";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useState, type ReactNode } from "react";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { ForkWorkflowExpandedList, ForkWorkflowHeaderRow } from "./forkThreadLineageWorkflowHooks"; // Fork add-on(subagent-tree)

export function phaseElapsed(phase: SubagentWorkflowGroup["phases"][number]) {
  const instants = (key: "startedAt" | "completedAt") =>
    phase.members
      .map((member) => member[key])
      .filter((value) => value !== null)
      .sort();
  const running = phase.state === "running";
  const startedAt = instants("startedAt")[0] ?? null;
  const completedAt = running ? null : (instants("completedAt").at(-1) ?? null);
  return {
    status: running ? ("running" as const) : ("completed" as const),
    startedAt: running || completedAt !== null ? startedAt : null,
    completedAt,
  };
}

export function ThreadLineageWorkflowRow({
  environmentId,
  group,
  header,
  providerInstanceId,
  provider,
  providers,
  providerEntries,
  anyInstanceBadge,
  driver,
  onOpenThread,
  onStop,
  stopping,
  stopDisabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: SubagentWorkflowGroup;
  readonly header: ReactNode;
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly anyInstanceBadge: boolean;
  readonly driver: ProviderDriverKind | undefined;
  readonly onOpenThread: (threadId: string, intent: SideThreadOpenIntent) => void;
  readonly onStop?: (() => void) | undefined;
  readonly stopping: boolean;
  readonly stopDisabled: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [phaseOpen, setPhaseOpen] = useState<ReadonlyMap<number, boolean>>(() => new Map());
  const label = group.workflow.workflowName ?? group.workflow.title;
  const phases = group.phases.filter((phase) => phase.members.length > 0);
  return (
    <li className="group" data-workflow-expanded={expanded ? "" : undefined}>
      <ForkWorkflowHeaderRow // Fork add-on(subagent-tree)
        header={header}
        label={label}
        expanded={expanded}
        onToggleExpanded={() => setExpanded((value) => !value)}
        onStop={onStop}
        stopping={stopping}
        stopDisabled={stopDisabled}
      />
      {expanded ? (
        <ForkWorkflowExpandedList // Fork add-on(subagent-tree)
          environmentId={environmentId}
          phases={phases}
          unphasedMembers={group.unphasedMembers}
          phaseOpen={phaseOpen}
          onTogglePhase={(index, open) =>
            setPhaseOpen((current) => new Map(current).set(index, !open))
          }
          getPhaseElapsed={phaseElapsed}
          providerInstanceId={providerInstanceId}
          provider={provider}
          providers={providers}
          providerEntries={providerEntries}
          anyInstanceBadge={anyInstanceBadge}
          driver={driver}
          onOpenThread={onOpenThread}
        />
      ) : null}
    </li>
  );
}
