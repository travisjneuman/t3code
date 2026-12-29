/**
 * Safely prunes stale orphaned local UI state (right panel, diff panel, terminal layout) once per
 * session per connected environment after its live and archived thread lists load.
 * Never touches `composerDraftStore` or any drafts, and skips threads with unknown or recent
 * (`<= 60 days`) last-visited timestamps.
 * Fork add-on: thread-retention.
 */
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import { useEffect, useRef } from "react";

import { useDiffPanelStore } from "../diffPanelStore";
import { useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useConnectedEnvironmentIds } from "../state/environments";
import { orchestrationEnvironment } from "../state/orchestration";
import { environmentPresentations } from "../state/presentation";
import { environmentShell, liveShellEnvironmentIdsAtom } from "../state/shell";
import { threadEnvironment } from "../state/threads";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore";

const ORPHAN_STALE_AFTER_MS = 60 * 24 * 60 * 60 * 1000;

function collectStoredThreadKeys(): Set<string> {
  const rightPanel = useRightPanelStore.getState();
  const diffPanel = useDiffPanelStore.getState();
  const terminalUi = useTerminalUiStateStore.getState();
  return new Set([
    ...Object.keys(rightPanel.byThreadKey),
    ...Object.keys(rightPanel.threadPanelVisibilityByThreadKey),
    ...Object.keys(rightPanel.userActionRevisionByThreadKey),
    ...Object.keys(rightPanel.closeRevisionByThreadKey),
    ...Object.keys(rightPanel.terminalObservationsByThreadKey),
    ...Object.keys(diffPanel.byThreadKey),
    ...Object.keys(diffPanel.branchBaseRefByThreadKey),
    ...Object.keys(diffPanel.gitRepositoryPathByThreadKey),
    ...Object.keys(terminalUi.terminalUiStateByThreadKey),
    ...Object.keys(terminalUi.suppressedTerminalIdsByThreadKey),
    ...Object.keys(terminalUi.serverObservationsByThreadKey),
  ]);
}

function readLiveThreadIds(environmentId: EnvironmentId): Set<ThreadId> | null {
  const shellState = appAtomRegistry.get(environmentShell.stateValueAtom(environmentId));
  if (shellState.status !== "live" || Option.isNone(shellState.snapshot)) return null;
  const knownIds = new Set<ThreadId>();
  const liveSnapshot = shellState.snapshot.value;
  for (const thread of liveSnapshot.threads) knownIds.add(thread.id);
  for (const thread of liveSnapshot.archivedThreads) knownIds.add(thread.id);
  const mergedSnapshot = appAtomRegistry.get(threadEnvironment.snapshotAtom(environmentId));
  if (mergedSnapshot !== null) {
    for (const thread of mergedSnapshot.threads) knownIds.add(thread.id);
    for (const thread of mergedSnapshot.archivedThreads) knownIds.add(thread.id);
  }
  return knownIds;
}

function findStaleOrphanRefs(
  environmentId: EnvironmentId,
  knownThreadIds: ReadonlySet<ThreadId>,
  threadLastVisitedAtById: Readonly<Record<string, string>>,
  nowMs: number,
): ReadonlyArray<ScopedThreadRef> {
  const orphans: Array<ScopedThreadRef> = [];
  for (const key of collectStoredThreadKeys()) {
    const ref = parseScopedThreadKey(key);
    if (ref === null || ref.environmentId !== environmentId) continue;
    if (knownThreadIds.has(ref.threadId)) continue;
    const lastVisitedAt = threadLastVisitedAtById[scopedThreadKey(ref)] ?? threadLastVisitedAtById[key];
    if (lastVisitedAt === undefined) continue;
    const lastVisitedMs = Date.parse(lastVisitedAt);
    if (!Number.isFinite(lastVisitedMs) || nowMs - lastVisitedMs <= ORPHAN_STALE_AFTER_MS) continue;
    orphans.push(ref);
  }
  return orphans;
}

async function cleanupEnvironmentOrphans(
  environmentId: EnvironmentId,
  mountedRef: { readonly current: boolean },
): Promise<void> {
  const initialLiveIds = readLiveThreadIds(environmentId);
  if (initialLiveIds === null) return;
  const initialCandidates = findStaleOrphanRefs(
    environmentId,
    initialLiveIds,
    useUiStateStore.getState().threadLastVisitedAtById,
    Date.now(),
  );
  // Skip fetching archived threads when this environment has no >60-day stale UI state.
  if (initialCandidates.length === 0) return;

  const archivedResult = await executeAtomQuery(
    appAtomRegistry,
    orchestrationEnvironment.archivedShellSnapshot({ environmentId, input: {} }),
    { label: "Verify archived threads before orphaned UI state cleanup", reportFailure: false },
  );
  if (!mountedRef.current || archivedResult._tag !== "Success") return;
  if (
    appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(environmentId)) !== "connected"
  ) {
    return;
  }
  const currentLiveIds = readLiveThreadIds(environmentId);
  if (currentLiveIds === null) return;
  for (const thread of archivedResult.value.threads) currentLiveIds.add(thread.id);

  const orphans = findStaleOrphanRefs(
    environmentId,
    currentLiveIds,
    useUiStateStore.getState().threadLastVisitedAtById,
    Date.now(),
  );
  if (orphans.length === 0) return;

  const rightPanel = useRightPanelStore.getState();
  const diffPanel = useDiffPanelStore.getState();
  const terminalUi = useTerminalUiStateStore.getState();
  for (const ref of orphans) {
    rightPanel.removeThread(ref);
    diffPanel.removeThread(ref);
    terminalUi.removeTerminalUiState(ref);
  }
}

export function ForkSidebarOrphanCleanup() {
  const connectedIds = useConnectedEnvironmentIds();
  const liveShellIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const attemptedRef = useRef<Set<EnvironmentId>>(new Set());
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime so in-flight archived-thread reads abort on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs one-time orphaned UI state cleanup once each connected environment's live shell loads
  useEffect(() => {
    for (const environmentId of connectedIds) {
      if (!liveShellIds.has(environmentId) || attemptedRef.current.has(environmentId)) continue;
      if (readLiveThreadIds(environmentId) === null) continue;
      attemptedRef.current.add(environmentId);
      void cleanupEnvironmentOrphans(environmentId, mountedRef);
    }
  }, [connectedIds, liveShellIds]);

  return null;
}
