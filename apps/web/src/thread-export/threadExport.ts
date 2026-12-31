/**
 * "Export…" thread menu action: requests Markdown or JSON from the environment
 * and triggers a Blob download (Electron uses its native Save dialog). Fork add-on.
 */
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { THREAD_EXPORT_WS_METHODS, type ThreadExportFormat } from "@t3tools/contracts/forkExports";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { getMessages, mSource, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";

const threadExportCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:thread-export",
  tag: THREAD_EXPORT_WS_METHODS.export,
});

export type ThreadExportMenuId = "export" | "export:markdown" | "export:json";

const FORMAT_BY_MENU_ID: Readonly<Record<ThreadExportMenuId, ThreadExportFormat | null>> = {
  export: null,
  "export:markdown": "markdown",
  "export:json": "json",
};

export const isExportMenuId = (value: string | null): value is ThreadExportMenuId =>
  value !== null && Object.hasOwn(FORMAT_BY_MENU_ID, value);

const EXPORT_LABEL = msg("Export…");
const MARKDOWN_EXPORT_LABEL = msg`Markdown (${{ ext: ".md" }})`;
const JSON_EXPORT_LABEL = msg`JSON (${{ ext: ".json" }})`;

/** Adds "Export…" right after the "Copy" submenu, or last when a menu has none. */
export const withExportMenuItem = <T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<T | ThreadExportMenuId>> => {
  const exportMenuItem: ContextMenuItem<ThreadExportMenuId> = {
    id: "export",
    label: resolve(EXPORT_LABEL),
    icon: "download",
    children: [
      { id: "export:markdown", label: resolve(MARKDOWN_EXPORT_LABEL) },
      { id: "export:json", label: resolve(JSON_EXPORT_LABEL) },
    ],
  };
  const copyIndex = items.findIndex((item) => item.id === "copy");
  if (copyIndex === -1) return [...items, exportMenuItem];
  return [...items.slice(0, copyIndex + 1), exportMenuItem, ...items.slice(copyIndex + 1)];
};

// Revoking in the same tick can cancel the download before the browser (or
// Electron's Save dialog) has read the Blob.
const REVOKE_DELAY_MS = 30_000;

const saveFile = (fileName: string, mimeType: string, content: string) => {
  const url = URL.createObjectURL(new Blob([content], { type: `${mimeType};charset=utf-8` }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
};

/** Runs the export picked from a thread action menu. The "Export…" parent itself does nothing. */
export const exportThread = async (
  threadRef: ScopedThreadRef,
  menuId: ThreadExportMenuId,
): Promise<void> => {
  const format = FORMAT_BY_MENU_ID[menuId];
  if (format === null) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    threadExportCommand,
    { environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId, format } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    const m = await getMessages();
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Failed to export thread")),
        description: error instanceof Error ? error.message : m(msg("An error occurred.")),
      }),
    );
    return;
  }
  saveFile(result.value.fileName, result.value.mimeType, result.value.content);
};
