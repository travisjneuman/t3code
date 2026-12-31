/**
 * "Save to notes…" thread menu actions: agent-written summary or full prompt/answer
 * copy to server-configured folders. Fork add-on: save to notes.
 */
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { SAVE_TO_NOTES_WS_METHODS } from "@t3tools/contracts/forkExports";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { getMessages, mSource, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";

const saveCopyCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:save-to-notes:copy",
  tag: SAVE_TO_NOTES_WS_METHODS.saveCopy,
});

const requestSummaryCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:save-to-notes:summary",
  tag: SAVE_TO_NOTES_WS_METHODS.requestSummary,
});

export type SaveToNotesMenuId = "save-to-notes" | "save-to-notes:summary" | "save-to-notes:copy";

export const isSaveToNotesMenuId = (value: string | null): value is SaveToNotesMenuId =>
  value === "save-to-notes" || value === "save-to-notes:summary" || value === "save-to-notes:copy";

const SUMMARY_LABEL = msg("Summary (the agent writes it)");
const COPY_LABEL = msg("Full copy (prompts and answers)");
const SAVE_TO_NOTES_LABEL = msg("Save to notes…");

/**
 * Adds "Save to notes…" right after "Export…", or last when a menu has none.
 * Each child shows only when this connection may run it, and the parent goes
 * when neither may. Menus are built on open, so a click-time read is current.
 */
export const withSaveToNotesMenuItem = <T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  environmentId: EnvironmentId,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<T | SaveToNotesMenuId>> => {
  const children: Array<ContextMenuItem<SaveToNotesMenuId>> = [
    ...(appAtomRegistry.get(requestSummaryCommand.permissionAtom(environmentId))
      ? [{ id: "save-to-notes:summary" as const, label: resolve(SUMMARY_LABEL) }]
      : []),
    ...(appAtomRegistry.get(saveCopyCommand.permissionAtom(environmentId))
      ? [{ id: "save-to-notes:copy" as const, label: resolve(COPY_LABEL) }]
      : []),
  ];
  if (children.length === 0) return items;
  const item: ContextMenuItem<SaveToNotesMenuId> = {
    id: "save-to-notes",
    label: resolve(SAVE_TO_NOTES_LABEL),
    icon: "folder",
    children,
  };
  const exportIndex = items.findIndex((entry) => entry.id === "export");
  if (exportIndex === -1) return [...items, item];
  return [...items.slice(0, exportIndex + 1), item, ...items.slice(exportIndex + 1)];
};

const failureToast = (title: string, error: unknown, resolve: MessageResolver) =>
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : resolve(msg("An error occurred.")),
    }),
  );

/** Runs the item picked from a thread action menu. The parent itself does nothing. */
export const saveThreadToNotes = async (
  threadRef: ScopedThreadRef,
  menuId: SaveToNotesMenuId,
): Promise<void> => {
  const request = {
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId },
  };
  if (menuId === "save-to-notes:copy") {
    const result = await runAtomCommand(appAtomRegistry, saveCopyCommand, request, {
      reportFailure: false,
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const m = await getMessages();
        failureToast(m(msg("Failed to save a copy")), squashAtomCommandFailure(result), m);
      }
      return;
    }
    const m = await getMessages();
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg("Saved a copy to notes")),
        description: result.value.path,
      }),
    );
    return;
  }
  if (menuId !== "save-to-notes:summary") return;
  const result = await runAtomCommand(appAtomRegistry, requestSummaryCommand, request, {
    reportFailure: false,
  });
  if (result._tag === "Failure") {
    if (!isAtomCommandInterrupted(result)) {
      const m = await getMessages();
      failureToast(m(msg("Failed to ask for a summary")), squashAtomCommandFailure(result), m);
    }
    return;
  }
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "success",
      title: m(msg("Asked the agent for a summary")),
      description: m(msg("It writes the note in your notes folder and replies with its path.")),
    }),
  );
};
