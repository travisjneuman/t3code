/**
 * Fork helpers for Sidebar.drag.ts (compact card & slim row heights for drag projection).
 * Fork add-on: compact-cards.
 * @module forkSidebarDragHooks
 */
import {
  THREAD_CARD_ROW_HEIGHT as CARD,
  THREAD_SLIM_ROW_HEIGHT as SLIM,
} from "../sidebar-compact/threadCardLayout";

/** Resolves fallback card and slim row heights using compact sidebar dimensions. */
export function resolveForkDragRowHeights(input: {
  readonly cardHeight: number | undefined;
  readonly slimHeight: number | undefined;
  readonly headerScale: number | undefined;
}): { readonly cardHeight: number; readonly slimHeight: number } {
  const scale =
    input.slimHeight !== undefined
      ? input.slimHeight / SLIM
      : (input.headerScale ?? (input.cardHeight ?? CARD) / CARD);
  return {
    cardHeight: input.cardHeight ?? CARD * scale,
    slimHeight: input.slimHeight ?? SLIM * scale,
  };
}
