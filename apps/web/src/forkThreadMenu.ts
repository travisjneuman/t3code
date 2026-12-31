/**
 * The fork's thread action menu items, added to both thread menus (sidebar
 * row and chat header) through one hook each: Export, Save to notes, and the
 * ways back for continued threads. Fork add-on.
 *
 * @module forkThreadMenu
 */
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";

// fork-addons:begin
import {
  handBackThread,
  isHandBackMenuId,
  type HandBackMenuId,
  withHandBackMenuItem,
} from "./external-sessions/handBack"; // Fork add-on(other-agents)
import {
  isSendToBestHostMenuId,
  sendThreadToBestHost,
  type SendToBestHostMenuId,
  withSendToBestHostMenuItem,
} from "./fork-environments/sendToBestHost"; // Fork add-on(fleet-worker-routing)
import {
  isSaveToNotesMenuId,
  saveThreadToNotes,
  type SaveToNotesMenuId,
  withSaveToNotesMenuItem,
} from "./save-to-notes/saveToNotes"; // Fork add-on(save-to-notes)
import {
  exportThread,
  isExportMenuId,
  type ThreadExportMenuId,
  withExportMenuItem,
} from "./thread-export/threadExport"; // Fork add-on(thread-export)
// fork-addons:end
import { buildSidebarThreadMenuItems } from "./components/threadActionMenu.logic";
import type { AppRouter } from "./router";

interface ForkThreadMenuThread {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly modelSelection: ModelSelection;
}

export type ForkThreadMenuId =
  | never
  // fork-addons:begin
  | ThreadExportMenuId // Fork add-on(thread-export)
  | SaveToNotesMenuId // Fork add-on(save-to-notes)
  | HandBackMenuId // Fork add-on(other-agents)
  | SendToBestHostMenuId; // Fork add-on(fleet-worker-routing)
// fork-addons:end

export const withForkThreadMenuItems = <T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  _thread: ForkThreadMenuThread,
): ReadonlyArray<ContextMenuItem<T | ForkThreadMenuId>> => {
  let result: ReadonlyArray<ContextMenuItem<T | ForkThreadMenuId>> = items;
  // fork-addons:begin
  result = withExportMenuItem(result); // Fork add-on(thread-export)
  result = withSaveToNotesMenuItem(result, _thread.environmentId); // Fork add-on(save-to-notes)
  result = withHandBackMenuItem(result, _thread); // Fork add-on(other-agents)
  result = withSendToBestHostMenuItem(result, _thread); // Fork add-on(fleet-worker-routing)
  // fork-addons:end
  return result;
};

/**
 * `buildSidebarThreadMenuItems` for one thread, with the fork's items added. The
 * sidebar shadows the upstream builder with this, so its long menu call stays
 * as upstream wrote it.
 */
export const forkSidebarThreadMenuBuilder =
  (thread: ForkThreadMenuThread) =>
  (...args: Parameters<typeof buildSidebarThreadMenuItems>) =>
    withForkThreadMenuItems(buildSidebarThreadMenuItems(...args), thread);

export const isForkThreadMenuId = (_value: string | null): _value is ForkThreadMenuId => {
  // fork-addons:begin
  if (isExportMenuId(_value)) return true; // Fork add-on(thread-export)
  if (isSaveToNotesMenuId(_value)) return true; // Fork add-on(save-to-notes)
  if (isHandBackMenuId(_value)) return true; // Fork add-on(other-agents)
  if (isSendToBestHostMenuId(_value)) return true; // Fork add-on(fleet-worker-routing)
  // fork-addons:end
  return false;
};

export const runForkThreadMenuItem = (
  _threadRef: ScopedThreadRef,
  _menuId: ForkThreadMenuId,
  _router?: Pick<AppRouter, "navigate">,
): Promise<void> => {
  // fork-addons:begin
  if (isExportMenuId(_menuId)) return exportThread(_threadRef, _menuId); // Fork add-on(thread-export)
  if (isSaveToNotesMenuId(_menuId)) return saveThreadToNotes(_threadRef, _menuId); // Fork add-on(save-to-notes)
  if (isHandBackMenuId(_menuId)) return handBackThread(_threadRef, _menuId); // Fork add-on(other-agents)
  if (isSendToBestHostMenuId(_menuId)) return sendThreadToBestHost(_threadRef); // Fork add-on(fleet-worker-routing)
  // fork-addons:end
  return Promise.resolve();
};

/** Shows a thread action context menu with fork items and dispatches fork actions. */
export async function showForkThreadActionMenu<T extends string>(input: {
  readonly thread: ForkThreadMenuThread | null;
  readonly threadRef: ScopedThreadRef;
  readonly router: Pick<AppRouter, "navigate">;
  readonly items: ReadonlyArray<ContextMenuItem<T>>;
  readonly show: (
    items: ReadonlyArray<ContextMenuItem<T | ForkThreadMenuId>>,
  ) => Promise<T | ForkThreadMenuId | null>;
}): Promise<T | null> {
  const menuItems: ReadonlyArray<ContextMenuItem<T | ForkThreadMenuId>> = input.thread
    ? withForkThreadMenuItems(input.items, input.thread)
    : input.items;
  const clicked = await settlePromise(() => input.show(menuItems));
  if (clicked._tag === "Failure" || clicked.value === null) return null;
  if (isForkThreadMenuId(clicked.value)) {
    await runForkThreadMenuItem(input.threadRef, clicked.value, input.router);
    return null;
  }
  return clicked.value;
}
