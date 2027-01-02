/**
 * Fork helpers for ThreadDetailsPanel.tsx (Hermes workspace notice/visibility and session details).
 * Fork add-on: core (bridges hermes, session-details).
 */
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { selectSwarmTree } from "@t3tools/client-runtime/fork-fleet-selectors";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, Var } from "gt-react";
import type { ReactNode } from "react";

import type { DraftId } from "../../composerDraftStore";
import { ForkSwarmTreePanel } from "../../fork-chat/ForkSwarmTreePanel";
import { applyHermesWorkspaceVisibility } from "../../fork-chat/hermesChatPresentation";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { ThreadDetailsUsageInput } from "./ThreadDetailsUsage";
import { ThreadSessionDetails } from "./ThreadSessionInsightsSection";

export { applyHermesWorkspaceVisibility };

export interface ForkThreadDetailsPanelProps {
  /** Present when the provider can compact on request; the button follows the composer's. */
  onCompactContext?: () => void;
  compactDisabled?: boolean;
  compactDisabledReason?: string | null;
  onOpenTurnDiff?: (runId: RunId, filePath?: string) => void;
  /** Hermes works on this machine, not in the project's workspace. */
  hermesMachine?: string;
}

export interface ForkThreadDetailsSessionPanelInput extends ForkThreadDetailsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftId?: DraftId;
  readonly gitCwd: string | null;
  readonly usage: Pick<ThreadDetailsUsageInput, "contextWindow">;
}

/** Returns null when not a Hermes thread so ThreadDetailsBlocks omits the workspace block. */
export function renderForkHermesWorkspaceBlock(hermesMachine: string | undefined): ReactNode {
  if (hermesMachine === undefined) return null;
  return (
    <p className="px-1.5 py-1 text-muted-foreground text-sm">
      <T>
        Runs on <Var>{hermesMachine}</Var>, in Hermes's own workspace
      </T>
    </p>
  );
}

function ForkThreadSwarmTreeSection({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const navigate = useNavigate();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);

  const tree = selectSwarmTree(shells, { rootThreadId: threadId });
  if (!tree.roots.some((root) => root.leads.length > 0)) return null;

  const shellById = new Map(shells.map((shell) => [shell.id, shell]));

  const handleStopThreads = async (threadIds: ReadonlyArray<ThreadId>) => {
    await Promise.all(
      threadIds.map(async (targetThreadId) => {
        const shell = shellById.get(targetThreadId);
        const runId = shell?.runtime?.activeRunId ?? shell?.latestRun?.runId ?? null;
        if (runId === null) return;
        await interruptTurn({
          environmentId: shell?.environmentId ?? environmentId,
          input: { threadId: targetThreadId, runId },
        });
      }),
    );
  };

  return (
    <div className="mt-2">
      <ForkSwarmTreePanel
        tree={tree}
        onSelectThread={(ref) => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(ref.environmentId, ref.threadId)),
          });
        }}
        onStopThreads={handleStopThreads}
      />
    </div>
  );
}

export function ForkThreadDetailsSessionSection({
  density,
  panelProps,
}: {
  readonly density: "full" | "compact" | "essential";
  readonly panelProps: ForkThreadDetailsSessionPanelInput;
}) {
  if (density !== "full" || panelProps.draftId) return null;
  return (
    <>
      <ThreadSessionDetails
        environmentId={panelProps.environmentId}
        threadId={panelProps.threadId}
        workspaceRoot={panelProps.gitCwd ?? undefined}
        contextWindow={panelProps.usage.contextWindow}
        onCompactContext={panelProps.onCompactContext}
        compactDisabled={panelProps.compactDisabled ?? true}
        compactDisabledReason={panelProps.compactDisabledReason ?? null}
        onOpenTurnDiff={panelProps.onOpenTurnDiff}
      />
      <ForkThreadSwarmTreeSection
        environmentId={panelProps.environmentId}
        threadId={panelProps.threadId}
      />
    </>
  );
}

/** Resolves Hermes workspace gating/notice and session details rendering for ThreadDetailsPanel. */
export function resolveForkThreadDetails(panelProps: ForkThreadDetailsSessionPanelInput) {
  const isNotHermes = panelProps.hermesMachine === undefined;
  return {
    allowsTaskFolder: isNotHermes,
    applyVisibility: <Row extends string>(show: Record<Row, boolean>): void =>
      applyHermesWorkspaceVisibility(show, isNotHermes),
    workspaceFallback: renderForkHermesWorkspaceBlock(panelProps.hermesMachine),
    renderSessionSection: (density: "full" | "compact" | "essential"): ReactNode => (
      <ForkThreadDetailsSessionSection density={density} panelProps={panelProps} />
    ),
  };
}
