import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";
import { useStore } from "zustand";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import {
  type ChatCanvasStore,
  resolveChatCanvasModel,
  selectCanvasMeasurements,
} from "../components/chat/canvasStore";
import { PanelLayoutControls } from "../components/chat/PanelLayoutControls";
import { PopoverCreateHandle } from "../components/ui/popover";
import { isElectron } from "../env";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import { isTerminalFocused } from "../lib/terminalFocus";
import { selectThreadPanelOpen, useRightPanelStore } from "../rightPanelStore";
import { primaryServerKeybindingsAtom } from "../state/server";

/**
 * Shared panel ref for Other Agents sessions so the session details card
 * stays open or closed across sessions.
 */
export const EXTERNAL_SESSIONS_PANEL_REF = scopeThreadRef(
  EnvironmentId.make("external-sessions-panel"),
  ThreadId.make("external-sessions-panel"),
);

const ignore = () => undefined;

function getShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

/** What the view needs to place the session details card. */
export interface ExternalSessionDetailsCardState {
  readonly handle: ReturnType<typeof PopoverCreateHandle>;
}

/**
 * The thread view's details card controls for an Other Agents session:
 * `headerControls` go inside the header (a no-drag descendant beats the
 * header's drag region).
 */
export function useExternalSessionPanel(
  _environmentId: EnvironmentId,
  canvasStore: ChatCanvasStore,
): {
  headerControls: ReactNode;
  rootControls: ReactNode;
  panel: ReactNode;
  details: ExternalSessionDetailsCardState;
  /** The right panel is open beside the chat column (not as an overlay sheet). */
  rightPanelOpen: boolean;
} {
  const ref = EXTERNAL_SESSIONS_PANEL_REF;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const detailsInlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, ref, "inline"),
  );
  // The card is inline where the canvas has room for it, else a popover; the toggle follows.
  const detailsPresentation = useStore(
    canvasStore,
    (state) =>
      resolveChatCanvasModel({
        measurements: selectCanvasMeasurements(state, false),
        detailsCardMeasurement: state.detailsCardMeasurement,
        threadRef: ref,
        preview: null,
        detailsCardInlineOpen: detailsInlineOpen,
      }).detailsCardMode,
  );
  const [detailsHandle] = useState(PopoverCreateHandle);
  const detailsOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, ref, detailsPresentation),
  );
  const details = { handle: detailsHandle };
  const toggleDetails = () =>
    useRightPanelStore.getState().toggleThreadPanel(ref, detailsPresentation);
  const toggleDetailsFromShortcut = useEffectEvent((event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) toggleDetails();
  });
  // No ChatView here, so this view handles the details panel shortcut itself.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers a window keydown listener for the details panel shortcut while mounted.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isCommandPaletteOpen()) return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: getShortcutContext(),
      });
      if (command === "threadPanel.toggle") toggleDetailsFromShortcut(event);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [keybindings]);

  const headerControls = (
    <div
      // The anchor the thread view's controls use, one shared inset from the edge.
      className="absolute top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] z-50 mr-px flex h-[var(--workspace-topbar-height)] items-center gap-1 [-webkit-app-region:no-drag]"
      data-workspace-titlebar-controls
    >
      <PanelLayoutControls
        showTerminalControl={false}
        showThreadPanelControl={true}
        showRightPanelControl={false}
        terminalAvailable={false}
        terminalOpen={false}
        terminalShortcutLabel={null}
        threadPanelOpen={detailsOpen}
        threadPanelPresentation={detailsPresentation}
        threadPanelPopoverHandle={detailsHandle}
        threadPanelShortcutLabel={shortcutLabelForCommand(keybindings, "threadPanel.toggle")}
        onToggleThreadPanel={toggleDetails}
        rightPanelAvailable={false}
        rightPanelOpen={false}
        rightPanelShortcutLabel={null}
        onToggleTerminal={ignore}
        onToggleRightPanel={ignore}
      />
    </div>
  );

  return {
    rightPanelOpen: false,
    headerControls,
    rootControls: null,
    panel: null,
    details,
  };
}
