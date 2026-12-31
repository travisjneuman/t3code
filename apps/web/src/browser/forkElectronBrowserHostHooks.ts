/**
 * Fork helpers for ElectronBrowserHost.tsx (hidden webview LRU cap and rAF-throttled head observer).
 * Fork add-on: serve-efficiency.
 *
 * @module forkElectronBrowserHostHooks
 */
import { useShallow } from "zustand/react/shallow";

import type { ThreadPreviewState } from "~/previewStateStore";

import { useActiveBrowserRecordingTabIds } from "./browserRecording";
import { useBrowserSurfaceStore } from "./browserSurfaceStore";

const MAX_HIDDEN_WEBVIEW_PROCESSES = 3;
const webviewLastActiveAt = new Map<string, number>();
let lastWebviewActivityStamp = 0;

function nextWebviewActivityStamp(): number {
  const now = Date.now();
  lastWebviewActivityStamp = now > lastWebviewActivityStamp ? now : lastWebviewActivityStamp + 1;
  return lastWebviewActivityStamp;
}

/** Extra desktop state fields carried per hosted browser session for LRU eviction and URL fallback. */
export function forkHostedSessionFields(
  desktopState: ThreadPreviewState["desktopByTabId"][string] | undefined,
) {
  return {
    controller: desktopState?.controller ?? ("none" as const),
    desktopNavStatus: desktopState?.navStatus ?? null,
  };
}

interface MountedSessionCandidate {
  readonly runtimeTabId: string;
  readonly pictureInPicture: boolean;
  readonly controller: string;
  readonly snapshot: { readonly updatedAt: string };
}

function selectMountedBrowserSessions<TSession extends MountedSessionCandidate>(
  sessions: ReadonlyArray<TSession>,
  shownTabIds: ReadonlyArray<string>,
  backgroundActivityTabIds: ReadonlyArray<string>,
  recordingTabIds: ReadonlySet<string>,
): ReadonlyArray<TSession> {
  const shownTabIdSet = new Set(shownTabIds);
  const backgroundActivityTabIdSet = new Set(backgroundActivityTabIds);
  const currentIds = new Set<string>();
  const exemptIds = new Set<string>();
  const hiddenSessions: TSession[] = [];

  for (const session of sessions) {
    const id = session.runtimeTabId;
    currentIds.add(id);
    const isExempt =
      shownTabIdSet.has(id) ||
      session.pictureInPicture ||
      recordingTabIds.has(id) ||
      backgroundActivityTabIdSet.has(id) ||
      session.controller === "agent";
    if (isExempt) {
      exemptIds.add(id);
      webviewLastActiveAt.set(id, nextWebviewActivityStamp());
    } else {
      if (!webviewLastActiveAt.has(id)) {
        const parsedUpdatedAt = Date.parse(session.snapshot.updatedAt);
        webviewLastActiveAt.set(
          id,
          Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : nextWebviewActivityStamp(),
        );
      }
      hiddenSessions.push(session);
    }
  }

  for (const id of webviewLastActiveAt.keys()) {
    if (!currentIds.has(id)) {
      webviewLastActiveAt.delete(id);
    }
  }

  if (hiddenSessions.length <= MAX_HIDDEN_WEBVIEW_PROCESSES) {
    return sessions;
  }

  const keptHiddenIds = new Set(
    hiddenSessions
      .toSorted(
        (left, right) =>
          (webviewLastActiveAt.get(right.runtimeTabId) ?? 0) -
          (webviewLastActiveAt.get(left.runtimeTabId) ?? 0),
      )
      .slice(0, MAX_HIDDEN_WEBVIEW_PROCESSES)
      .map((session) => session.runtimeTabId),
  );

  return sessions.filter(
    (session) => exemptIds.has(session.runtimeTabId) || keptHiddenIds.has(session.runtimeTabId),
  );
}

/** Bounds mounted hidden Electron webviews while keeping visible, PiP, recording, and agent tabs. */
export function useForkMountedBrowserSessions<TSession extends MountedSessionCandidate>(
  allSessions: ReadonlyArray<TSession>,
): ReadonlyArray<TSession> {
  const shownTabIds = useBrowserSurfaceStore(
    useShallow((state) =>
      Object.entries(state.byTabId)
        .filter(([, surface]) => surface.visible && surface.rect !== null)
        .map(([tabId]) => tabId),
    ),
  );
  const backgroundActivityTabIds = useBrowserSurfaceStore(
    useShallow((state) =>
      Object.entries(state.activityByTabId)
        .filter(([, count]) => count > 0)
        .map(([tabId]) => tabId),
    ),
  );
  const recordingTabIds = useActiveBrowserRecordingTabIds();
  return selectMountedBrowserSessions(
    allSessions,
    shownTabIds,
    backgroundActivityTabIds,
    recordingTabIds,
  );
}

function isAnnotationThemeStyleNode(node: Node): boolean {
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const element = node as Element;
  if (element.tagName === "STYLE") return true;
  if (element.tagName === "LINK") {
    const rel = element.getAttribute("rel");
    return rel !== null && rel.toLowerCase().split(/\s+/).includes("stylesheet");
  }
  return false;
}

function isAnnotationThemeHeadMutation(mutation: MutationRecord): boolean {
  if (mutation.type === "characterData") {
    return (
      mutation.target.parentNode !== null && isAnnotationThemeStyleNode(mutation.target.parentNode)
    );
  }
  if (mutation.type === "attributes") {
    return isAnnotationThemeStyleNode(mutation.target);
  }
  if (mutation.type === "childList") {
    if (isAnnotationThemeStyleNode(mutation.target)) return true;
    for (const node of mutation.addedNodes) {
      if (isAnnotationThemeStyleNode(node)) return true;
    }
    for (const node of mutation.removedNodes) {
      if (isAnnotationThemeStyleNode(node)) return true;
    }
  }
  return false;
}

/** Observes document root and style-only head mutations with rAF coalescing for theme sync. */
export function observeForkAnnotationTheme(syncTheme: () => void): () => void {
  let frameId: number | null = null;
  const scheduleSyncTheme = () => {
    if (frameId !== null) return;
    frameId = window.requestAnimationFrame(() => {
      frameId = null;
      syncTheme();
    });
  };
  // App services start before the first paint, when the theme styles may not be applied yet.
  scheduleSyncTheme();
  const observer = new MutationObserver(scheduleSyncTheme);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style"],
  });
  const headObserver = new MutationObserver((mutations) => {
    if (mutations.some(isAnnotationThemeHeadMutation)) {
      scheduleSyncTheme();
    }
  });
  headObserver.observe(document.head, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  return () => {
    if (frameId !== null) {
      window.cancelAnimationFrame(frameId);
      frameId = null;
    }
    observer.disconnect();
    headObserver.disconnect();
  };
}
