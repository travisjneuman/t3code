import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopPreviewBridge, DesktopPreviewOpenLinkEvent } from "@t3tools/contracts/ipc";
import { FILL_PREVIEW_VIEWPORT } from "@t3tools/contracts/preview";
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type ComponentProps, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";

import { isElectron } from "~/env";
import { useClientSettingsHydrated } from "~/hooks/useSettings";
import { useDesktopHostedPreviewSessions } from "~/components/preview/usePreviewSession";
import {
  readActivePreviewSessions,
  type ThreadPreviewState,
  useActivePreviewSessions,
} from "~/previewStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { previewEnvironment } from "~/state/preview";
import { readPreviewTunnelUrl } from "~/state/previewTunnel";
import { useEnvironmentScope } from "~/state/session";

import { readPreviewAnnotationTheme } from "./annotationTheme";
import { useBrowserDefaults } from "./browserDefaults";
import { useBrowserPointerStore } from "./browserPointerStore";
// Fork add-on(serve-efficiency)
import { useActiveBrowserRecordingTabIds } from "./browserRecording";
import { useBrowserSurfaceStore } from "./browserSurfaceStore";
import { HostedBrowserWebview } from "./HostedBrowserWebview";
import { openUrlInPreview } from "./openFileInPreview";
import { rendersServerTabNatively } from "./previewRuntime";
import { previewRuntimeTabId } from "./previewRuntimeTabId";

/** Every session this window renders as a hosted webview, in a fixed (non-display) order. */
function hostedBrowserSessions(
  previewByThreadKey: Record<string, ThreadPreviewState>,
  primaryEnvironmentId: EnvironmentId | null,
) {
  const activeSessions = Object.entries(previewByThreadKey).flatMap(([threadKey, previewState]) => {
    const threadRef = parseScopedThreadKey(threadKey);
    return threadRef
      ? Object.values(previewState.sessions)
          .filter(
            (snapshot) =>
              snapshot.runtime !== "server" ||
              rendersServerTabNatively(threadRef.environmentId, primaryEnvironmentId, snapshot),
          )
          .map((snapshot) => ({
            threadRef,
            snapshot,
            runtimeTabId: previewRuntimeTabId(threadRef, previewState.serverEpoch, snapshot.tabId),
            pictureInPicture:
              previewState.desktopByTabId[snapshot.tabId]?.pictureInPicture ?? false,
            // Fork add-on(serve-efficiency)
            controller: previewState.desktopByTabId[snapshot.tabId]?.controller ?? "none",
            // Fork add-on(serve-efficiency)
            desktopNavStatus: previewState.desktopByTabId[snapshot.tabId]?.navStatus ?? null,
            zoomFactor: previewState.desktopByTabId[snapshot.tabId]?.zoomFactor ?? 1,
          }))
      : [];
  });
  // Electron destroys a moved webview's guest, so the render order must not follow the server's
  // updatedAt order. Any fixed order works; this one is not a display order.
  return activeSessions.toSorted((left, right) =>
    left.runtimeTabId < right.runtimeTabId ? -1 : left.runtimeTabId > right.runtimeTabId ? 1 : 0,
  );
}

// Fork add-on(serve-efficiency)
const MAX_HIDDEN_WEBVIEW_PROCESSES = 3;
const webviewLastActiveAt = new Map<string, number>();
let lastWebviewActivityStamp = 0;

// Fork add-on(serve-efficiency)
function nextWebviewActivityStamp(): number {
  const now = Date.now();
  lastWebviewActivityStamp = now > lastWebviewActivityStamp ? now : lastWebviewActivityStamp + 1;
  return lastWebviewActivityStamp;
}

// Fork add-on(serve-efficiency)
function selectMountedBrowserSessions<
  TSession extends ReturnType<typeof hostedBrowserSessions>[number],
>(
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

// Fork add-on(serve-efficiency)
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

// Fork add-on(serve-efficiency)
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

function startAnnotationThemeSync(preview: DesktopPreviewBridge): () => void {
  let lastSerializedTheme = "";
  const syncTheme = () => {
    const theme = readPreviewAnnotationTheme();
    const serializedTheme = JSON.stringify(theme);
    if (serializedTheme === lastSerializedTheme) return;
    lastSerializedTheme = serializedTheme;
    void preview.setAnnotationTheme(theme).catch(() => {
      lastSerializedTheme = "";
    });
  };
  // Fork add-on(serve-efficiency)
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
  // Fork add-on(serve-efficiency)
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

function openLinkInPreview({ tabId, url, background }: DesktopPreviewOpenLinkEvent): void {
  const source = hostedBrowserSessions(
    readActivePreviewSessions(),
    appAtomRegistry.get(primaryEnvironmentIdAtom),
  ).find((session) => session.runtimeTabId === tabId);
  if (!source) return;
  void openUrlInPreview({
    threadRef: source.threadRef,
    url,
    openPreview: (input) => runAtomCommand(appAtomRegistry, previewEnvironment.open, input),
    profileId: source.snapshot.profileId,
    background,
  });
}

/** App-lifetime listeners for the desktop preview bridge: annotation theme, agent pointer, links. */
export function startElectronBrowserHost(): () => void {
  const preview = window.desktopBridge?.preview;
  if (!preview) return () => {};
  const disposers = [
    startAnnotationThemeSync(preview),
    preview.onPointerEvent((event) => {
      useBrowserPointerStore.getState().apply(event);
    }),
    preview.onOpenLink(openLinkInPreview),
    preview.onTunnelAccessRequest(({ requestId, environmentId }) => {
      void readPreviewTunnelUrl(environmentId).then((url) =>
        preview.resolveTunnelAccess(requestId, url),
      );
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

export function ElectronBrowserHost() {
  const previewByThreadKey = useActivePreviewSessions();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  // Fork add-on(serve-efficiency)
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
  useDesktopHostedPreviewSessions(primaryEnvironmentId);
  const allSessions = hostedBrowserSessions(previewByThreadKey, primaryEnvironmentId);
  const sessions = selectMountedBrowserSessions(
    allSessions,
    shownTabIds,
    backgroundActivityTabIds,
    recordingTabIds,
  );

  if (!isElectron) return null;
  return (
    <div className="contents" data-electron-browser-host>
      {sessions.map(
        ({ threadRef, snapshot, runtimeTabId, pictureInPicture, desktopNavStatus, zoomFactor }) => {
          const url =
            snapshot.navStatus._tag !== "Idle"
              ? snapshot.navStatus.url
              : desktopNavStatus && desktopNavStatus._tag !== "Idle"
                ? desktopNavStatus.url
                : null;
          return (
            <AuthorizedBrowserWebview
              key={runtimeTabId}
              threadRef={threadRef}
              tabId={snapshot.tabId}
              runtimeTabId={runtimeTabId}
              initialUrl={url}
              viewport={snapshot.viewport ?? FILL_PREVIEW_VIEWPORT}
              pictureInPicture={pictureInPicture}
              profileId={snapshot.profileId}
              zoomFactor={zoomFactor}
              serverDriven={snapshot.runtime === "server"}
              {...(snapshot.runtime === "server"
                ? {
                    serverRendering: {
                      colorScheme: snapshot.colorScheme ?? "system",
                      zoomFactor: snapshot.zoomFactor ?? 1,
                    },
                  }
                : {})}
            />
          );
        },
      )}
    </div>
  );
}

function AuthorizedBrowserWebview(props: ComponentProps<typeof HostedBrowserWebview>) {
  const canOperatePreview = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthPreviewOperateScope,
  );
  const profileId = useTabProfileId(props.profileId);
  return canOperatePreview ? <HostedBrowserWebview {...props} profileId={profileId} /> : null;
}

// Latch after hydration: Electron fixes the partition when the guest attaches.
function useTabProfileId(profileId: string | undefined): string | undefined {
  const hydrated = useClientSettingsHydrated();
  const defaultProfileId = useBrowserDefaults().profileId;
  const [fallback, setFallback] = useState<string | undefined>(undefined);
  if (profileId === undefined && hydrated && fallback === undefined) {
    setFallback(defaultProfileId);
  }
  return profileId ?? fallback;
}
