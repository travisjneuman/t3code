/**
 * Fork helpers for Sidebar.logic.ts (in-progress blue styling for waiting background work).
 * Fork add-on: status-colors.
 */

/** Background work is still in progress, so Waiting uses in-progress blue rather than grey. */
export const FORK_WAITING_STATUS_COLORS = {
  colorClass: "text-sky-600 dark:text-sky-300/80",
  dotClass: "bg-sky-500 dark:bg-sky-300/80",
} as const;
