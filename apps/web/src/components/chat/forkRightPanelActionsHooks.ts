/**
 * Fork helpers for useRightPanelActions.ts (opening a per-turn diff from session details).
 * Fork add-on: session-details.
 * @module forkRightPanelActionsHooks
 */
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useDiffPanelStore } from "../../diffPanelStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useRightPanelStore } from "../../rightPanelStore";

/** Attaches the fork per-turn diff opener to right-panel actions. */
export function useWithForkRightPanelActions<T extends object>(
  baseActions: T,
  input: {
    readonly isServerThread: boolean;
    readonly activeThreadRef: ScopedThreadRef | null;
    readonly onDiffPanelOpen: (() => void) | undefined;
  },
): T & { readonly onOpenTurnDiffStable: (runId: RunId, filePath?: string) => void } {
  const onOpenTurnDiffStable = useStableCallback((runId: RunId, filePath?: string) => {
    if (!input.isServerThread || !input.activeThreadRef) return;
    useDiffPanelStore.getState().selectTurn(input.activeThreadRef, runId, filePath);
    useRightPanelStore.getState().open(input.activeThreadRef, "diff");
    input.onDiffPanelOpen?.();
  });
  return {
    ...baseActions,
    onOpenTurnDiffStable,
  };
}
