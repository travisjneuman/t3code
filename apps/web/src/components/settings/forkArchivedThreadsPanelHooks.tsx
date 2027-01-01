/**
 * Fork helpers for ArchivedThreadsPanel.tsx (scroll root lookup & thread-retention UI).
 * Fork add-on: core (bridges thread-retention).
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";

import {
  ArchivedThreadsHeading,
  hideArchivedSubagents,
  ThreadStorageBytes,
} from "../../thread-retention/ThreadRetentionSections";

/** Resolves the scroll container for archived-row intersection observation, including fork hosts. */
function resolveForkArchivedScrollRoot(node: HTMLElement): Element | null {
  return node.closest("[data-fork-archived-scroll]") ?? node.closest("[data-settings-page-scroll]");
}

const FORK_ARCHIVED_THREADS_PANEL = {
  resolveScrollRoot: resolveForkArchivedScrollRoot,
  filterThreads: hideArchivedSubagents,
  renderThreadStorage: (environmentId: EnvironmentId, threadId: ThreadId): ReactNode => (
    <ThreadStorageBytes environmentId={environmentId} threadId={threadId} />
  ),
  renderHeading: (hasGroups: boolean): ReactNode => (hasGroups ? <ArchivedThreadsHeading /> : null),
} as const;

/** Exposes fork scroll root, subagent filtering, storage size, and heading as one handle. */
export function resolveForkArchivedThreadsPanel() {
  return FORK_ARCHIVED_THREADS_PANEL;
}
