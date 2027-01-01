/**
 * Fork helpers for ThreadDetailsPanel.tsx (Hermes workspace notice/visibility and session details).
 * Fork add-on: core (bridges hermes, session-details).
 */
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, Var } from "gt-react";
import type { ReactNode } from "react";

import type { DraftId } from "../../composerDraftStore";
import { applyHermesWorkspaceVisibility } from "../../fork-chat/hermesChatPresentation";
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

export function ForkThreadDetailsSessionSection({
  density,
  panelProps,
}: {
  readonly density: "full" | "compact" | "essential";
  readonly panelProps: ForkThreadDetailsSessionPanelInput;
}) {
  if (density !== "full" || panelProps.draftId) return null;
  return (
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
