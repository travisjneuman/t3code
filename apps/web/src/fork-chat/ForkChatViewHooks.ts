/**
 * Fork helpers for ChatView.tsx thread details props.
 * Fork add-on: session-details.
 *
 * @module ForkChatViewHooks
 */
import type { RunId } from "@t3tools/contracts/baseSchemas";

/** Extra ThreadDetailsPanelHost props owned by session-details (compaction & turn diff actions). */
export function forkThreadDetailsProps(input: {
  readonly manualCompactionProviderAvailable: boolean;
  readonly canOperateThread: boolean;
  readonly hasActiveProject: boolean;
  readonly compactDisabled: boolean;
  readonly onCompactContext: () => void;
  readonly isServerThread: boolean;
  readonly onOpenTurnDiff: (runId: RunId, filePath?: string) => void;
}) {
  const compactDisabledReason = input.compactDisabled
    ? !input.canOperateThread
      ? "This connection cannot change threads."
      : !input.hasActiveProject
        ? "Choose a project before compacting"
        : !input.manualCompactionProviderAvailable
          ? "Compaction is unavailable for this provider"
          : "Compacting is unavailable right now"
    : null;
  return {
    ...(input.manualCompactionProviderAvailable
      ? {
          onCompactContext: input.onCompactContext,
          compactDisabled: input.compactDisabled,
          compactDisabledReason,
        }
      : {}),
    ...(input.isServerThread ? { onOpenTurnDiff: input.onOpenTurnDiff } : {}),
  };
}
