/**
 * The fork's thread action menu items, added to both thread menus (sidebar
 * row and chat header) through one hook each: Export, Save to notes, and the
 * ways back for continued threads. Fork add-on.
 *
 * @module forkThreadMenu
 */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  handBackThread,
  isHandBackMenuId,
  type HandBackMenuId,
  withHandBackMenuItem,
} from "./external-sessions/handBack";
import {
  isSaveToNotesMenuId,
  saveThreadToNotes,
  type SaveToNotesMenuId,
  withSaveToNotesMenuItem,
} from "./save-to-notes/saveToNotes";
import {
  exportThread,
  isExportMenuId,
  type ThreadExportMenuId,
  withExportMenuItem,
} from "./thread-export/threadExport";
import { buildSidebarThreadMenuItems } from "./components/threadActionMenu.logic";
import type { AppRouter } from "./router";

export type ForkThreadMenuId = ThreadExportMenuId | SaveToNotesMenuId | HandBackMenuId;

export const withForkThreadMenuItems = <T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  thread: Parameters<typeof withHandBackMenuItem>[1],
): ReadonlyArray<ContextMenuItem<T | ForkThreadMenuId>> =>
  withHandBackMenuItem(
    withSaveToNotesMenuItem(withExportMenuItem(items), thread.environmentId),
    thread,
  );

/**
 * `buildSidebarThreadMenuItems` for one thread, with the fork's items added. The
 * sidebar shadows the upstream builder with this, so its long menu call stays
 * as upstream wrote it.
 */
export const forkSidebarThreadMenuBuilder =
  (thread: Parameters<typeof withHandBackMenuItem>[1]) =>
  (...args: Parameters<typeof buildSidebarThreadMenuItems>) =>
    withForkThreadMenuItems(buildSidebarThreadMenuItems(...args), thread);

export const isForkThreadMenuId = (value: string | null): value is ForkThreadMenuId =>
  isExportMenuId(value) || isSaveToNotesMenuId(value) || isHandBackMenuId(value);

export const runForkThreadMenuItem = (
  threadRef: ScopedThreadRef,
  menuId: ForkThreadMenuId,
  _router?: Pick<AppRouter, "navigate">,
): Promise<void> => {
  if (isExportMenuId(menuId)) return exportThread(threadRef, menuId);
  if (isSaveToNotesMenuId(menuId)) return saveThreadToNotes(threadRef, menuId);
  return handBackThread(threadRef, menuId);
};
