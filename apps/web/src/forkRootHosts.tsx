/**
 * The fork's app-wide coordinators and dialog hosts, mounted in the root route through this one
 * component inside the first-run gate. Fork add-on.
 *
 * @module forkRootHosts
 */
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type LazyExoticComponent,
} from "react";

import { isHTMLElementOfAnyWindow, useOwnerWindow } from "./lib/ownerWindow";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { useEnvironments } from "./state/environments";
import { environmentThreadShells } from "./state/threads";
import { buildThreadRouteParams } from "./threadRoutes";
// fork-addons:begin
import { CommandCenterHost } from "./command-center/CommandCenterHost"; // Fork add-on(command-center)
import { ExternalSessionAlertsHost } from "./external-sessions/ExternalSessionAlertsHost"; // Fork add-on(other-agents-alerts)
import { ForkSidebarOrphanCleanup } from "./fork-sidebar/ForkSidebarOrphanCleanup"; // Fork add-on(thread-retention)
import { WorkingThreadJumpHost } from "./fork-ux/WorkingThreadJumpHost"; // Fork add-on(core)
import { ZeroGpuIdleHost } from "./fork-ux/ZeroGpuIdleHost"; // Fork add-on(serve-efficiency)
import { HostReleaseAutoUpdate } from "./host-release/HostReleaseAutoUpdate"; // Fork add-on(host-releases)
import { MaintenanceQueueCoordinator } from "./maintenance-queue/MaintenanceQueueCoordinator"; // Fork add-on(maintenance-queue)
// fork-addons:end

const OPEN_FIND_CHECKOUTS_EVENT = "t3:fork:open-find-checkouts";
const OPEN_WAKEUP_DIGEST_EVENT = "t3:fork:open-wakeup-digest";
const DEFAULT_WAKEUP_LOOKBACK_MS = 8 * 60 * 60 * 1000;
const AUTO_WAKEUP_AWAY_THRESHOLD_MS = 15 * 60 * 1000;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!isHTMLElementOfAnyWindow(target)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function createLazyFindCheckoutsDialogHost(
  load: () => Promise<{
    readonly FindCheckoutsDialog: ComponentType<{ readonly onClose?: () => void }>;
  }>,
): ComponentType {
  const LazyDialog = lazy(() => load().then((module) => ({ default: module.FindCheckoutsDialog })));

  return function LazyFindCheckoutsDialogHost() {
    const ownerWindow = useOwnerWindow();
    const [open, setOpen] = useState(false);

    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the open-find-checkouts window event so the dialog chunk only loads on demand.
    useEffect(() => {
      const handleOpen = () => setOpen(true);
      ownerWindow.addEventListener(OPEN_FIND_CHECKOUTS_EVENT, handleOpen);
      if (ownerWindow !== window) {
        window.addEventListener(OPEN_FIND_CHECKOUTS_EVENT, handleOpen);
      }
      return () => {
        ownerWindow.removeEventListener(OPEN_FIND_CHECKOUTS_EVENT, handleOpen);
        if (ownerWindow !== window) {
          window.removeEventListener(OPEN_FIND_CHECKOUTS_EVENT, handleOpen);
        }
      };
    }, [ownerWindow]);

    if (!open) return null;
    return (
      <Suspense fallback={null}>
        <LazyDialog onClose={() => setOpen(false)} />
      </Suspense>
    );
  };
}

interface LazyWakeupDigestModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly threads?: ReadonlyArray<EnvironmentThreadShell & { readonly hostLabel: string | null }>;
  readonly sinceMs: number;
  readonly enableShortcut?: boolean;
  readonly onSelectThread?: (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => void;
  readonly onFileBriefToNotes?: (payload: { readonly markdown: string }) => void | Promise<void>;
}

function LazyWakeupDigestOpenContent({
  Modal,
  sinceMs,
  onClose,
}: {
  readonly Modal: LazyExoticComponent<ComponentType<LazyWakeupDigestModalProps>>;
  readonly sinceMs: number;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const { environments } = useEnvironments();
  const hostLabels = new Map(environments.map((env) => [env.environmentId, env.label]));
  const threads = shells.map((shell) => ({
    ...shell,
    hostLabel: hostLabels.get(shell.environmentId) ?? null,
  }));

  const handleFileBriefToNotes = async (payload: { readonly markdown: string }) => {
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      throw new Error(m(msg("Clipboard API unavailable.")));
    }
    await navigator.clipboard.writeText(payload.markdown);
  };

  return (
    <Suspense fallback={null}>
      <Modal
        open
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
        threads={threads}
        sinceMs={sinceMs}
        enableShortcut={false}
        onSelectThread={({ environmentId, threadId }) => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
          });
        }}
        onFileBriefToNotes={handleFileBriefToNotes}
      />
    </Suspense>
  );
}

function createLazyWakeupDigestHost(
  load: () => Promise<{
    readonly ForkWakeupDigestModal: ComponentType<LazyWakeupDigestModalProps>;
  }>,
): ComponentType {
  const LazyModal = lazy(() =>
    load().then((module) => ({ default: module.ForkWakeupDigestModal })),
  );

  return function LazyForkWakeupDigestHost() {
    const ownerWindow = useOwnerWindow();
    const [open, setOpen] = useState(false);
    const [sinceMs, setSinceMs] = useState(() => Date.now() - DEFAULT_WAKEUP_LOOKBACK_MS);
    const hiddenAtRef = useRef<number | null>(null);

    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to open event, Mod+Shift+W shortcut, and visibility return so the wake-up digest chunk only loads when opened.
    useEffect(() => {
      const handleOpenEvent = () => {
        setSinceMs(Date.now() - DEFAULT_WAKEUP_LOOKBACK_MS);
        setOpen(true);
      };
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || event.repeat || event.isComposing) return;
        if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return;
        if (event.key.toLowerCase() !== "w") return;
        if (isEditableTarget(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen((current) => {
          if (!current) setSinceMs(Date.now() - DEFAULT_WAKEUP_LOOKBACK_MS);
          return !current;
        });
      };
      const handleVisibilityChange = () => {
        const doc = ownerWindow.document;
        if (doc.visibilityState === "hidden") {
          hiddenAtRef.current = Date.now();
          return;
        }
        const hiddenAt = hiddenAtRef.current;
        hiddenAtRef.current = null;
        if (hiddenAt === null) return;
        const now = Date.now();
        if (now - hiddenAt < AUTO_WAKEUP_AWAY_THRESHOLD_MS) return;
        void import("@t3tools/client-runtime/fork-fleet-selectors").then(
          ({ selectWakeupDigest }) => {
            const shells = appAtomRegistry.get(environmentThreadShells.quietThreadShellsAtom);
            const digest = selectWakeupDigest(shells, hiddenAt, { nowMs: now });
            if (!digest.isEmpty) {
              setSinceMs(hiddenAt);
              setOpen(true);
            }
          },
        );
      };

      ownerWindow.addEventListener(OPEN_WAKEUP_DIGEST_EVENT, handleOpenEvent);
      ownerWindow.addEventListener("keydown", handleKeyDown);
      ownerWindow.document.addEventListener("visibilitychange", handleVisibilityChange);
      if (ownerWindow !== window) {
        window.addEventListener(OPEN_WAKEUP_DIGEST_EVENT, handleOpenEvent);
      }
      return () => {
        ownerWindow.removeEventListener(OPEN_WAKEUP_DIGEST_EVENT, handleOpenEvent);
        ownerWindow.removeEventListener("keydown", handleKeyDown);
        ownerWindow.document.removeEventListener("visibilitychange", handleVisibilityChange);
        if (ownerWindow !== window) {
          window.removeEventListener(OPEN_WAKEUP_DIGEST_EVENT, handleOpenEvent);
        }
      };
    }, [ownerWindow]);

    if (!open) return null;
    return (
      <LazyWakeupDigestOpenContent
        Modal={LazyModal}
        sinceMs={sinceMs}
        onClose={() => setOpen(false)}
      />
    );
  };
}

// fork-addons:begin
const FindCheckoutsDialogHost = createLazyFindCheckoutsDialogHost(
  () => import("./components/settings/FindCheckoutsDialog"),
); // Fork add-on(existing-checkout)
const ForkWakeupDigestHost = createLazyWakeupDigestHost(
  () => import("./fork-chat/ForkWakeupDigestModal"),
); // Fork add-on(agent-instructions)

const FORK_ROOT_HOSTS: ReadonlyArray<readonly [key: string, ComponentType]> = [
  ["command-center", CommandCenterHost], // Fork add-on(command-center)
  ["maintenance-queue", MaintenanceQueueCoordinator], // Fork add-on(maintenance-queue)
  ["host-releases", HostReleaseAutoUpdate], // Fork add-on(host-releases)
  ["existing-checkout", FindCheckoutsDialogHost], // Fork add-on(existing-checkout)
  ["other-agents-alerts", ExternalSessionAlertsHost], // Fork add-on(other-agents-alerts)
  ["thread-retention", ForkSidebarOrphanCleanup], // Fork add-on(thread-retention)
  ["wakeup-digest", ForkWakeupDigestHost], // Fork add-on(agent-instructions)
  ["working-thread-jump", WorkingThreadJumpHost], // Fork add-on(core)
  ["zero-gpu-idle", ZeroGpuIdleHost], // Fork add-on(serve-efficiency)
];
// fork-addons:end

export function ForkRootHosts() {
  return (
    <>
      {FORK_ROOT_HOSTS.map(([key, Host]) => (
        <Host key={key} />
      ))}
    </>
  );
}
