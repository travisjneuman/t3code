/**
 * Watches active sessions, runs queued updates once idle, and updates the desktop
 * app's update gate on an interval and window wake/focus/online events. Fork add-on.
 */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentPresentations } from "../state/presentation";
import {
  busyThreadInstancesAtom,
  recordBusyThreads,
  recordConnected,
  subscribeActivity,
  thisMachineBusySessionCount,
} from "./activity";
import {
  getDesktopUpdateGateState,
  reportThisMachineBusySessions,
  watchDesktopUpdateGate,
} from "./desktopGate";
// Fork add-on(serve-efficiency)
import { getQueuedUpdates } from "./queueStore";
import { LONG_WAIT_MS, processQueuedUpdates, waitingLine } from "./runner";

const CHECK_INTERVAL_MS = 30_000;

function EnvironmentActivityWatcher({
  environmentId,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
}) {
  const busyThreads = useAtomValue(busyThreadInstancesAtom(environmentId));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes reactive busy-thread snapshots into the external maintenance-queue activity store
  useEffect(() => {
    recordBusyThreads(environmentId, busyThreads);
  }, [environmentId, busyThreads]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the external maintenance-queue activity store synced with environment connection status
  useEffect(() => {
    recordConnected(environmentId, connected);
  }, [environmentId, connected]);
  return null;
}

let notifiedDesktopHoldAt: number | null = null;

function notifyLongDesktopHold(now: number): void {
  const { queuedAt } = getDesktopUpdateGateState();
  if (queuedAt === null || queuedAt === notifiedDesktopHoldAt || now - queuedAt < LONG_WAIT_MS) {
    return;
  }
  notifiedDesktopHoldAt = queuedAt;
  const busyCount = thisMachineBusySessionCount();
  void getMessages().then((m) => {
    const waiting = waitingLine(busyCount, m(msg("this computer")), m);
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("App update has waited 4 hours")),
        description: m(msg`${{ waiting }}. Use Update now in the sidebar to install it anyway.`),
        timeout: 0,
      }),
    );
  });
}

function useMaintenanceQueueChecks(): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages window listeners, polling interval, and desktop update-gate bridge subscriptions while mounted
  useEffect(() => {
    watchDesktopUpdateGate();
    const bridge = window.desktopBridge;
    let lastReported: number | null = null;
    const reportBusy = (refreshHermes: boolean) => {
      if (!bridge?.updateGate) return;
      lastReported = thisMachineBusySessionCount();
      void reportThisMachineBusySessions(bridge, { refreshHermes }).catch(() => undefined);
    };
    const check = () => {
      // A held install needs Hermes's answer too; otherwise the session count
      // alone keeps the gate's report fresh.
      reportBusy(getDesktopUpdateGateState().queuedAt !== null);
      notifyLongDesktopHold(Date.now());
      void processQueuedUpdates();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") check();
    };
    const unsubscribeActivity = subscribeActivity(() => {
      if (thisMachineBusySessionCount() !== lastReported) reportBusy(false);
    });
    // Fork add-on(serve-efficiency)
    const onInterval = () => {
      if (getQueuedUpdates().length === 0 && getDesktopUpdateGateState().queuedAt === null) {
        return;
      }
      check();
    };
    const interval = window.setInterval(onInterval, CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", check);
    window.addEventListener("online", check);
    check();
    return () => {
      unsubscribeActivity();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", check);
      window.removeEventListener("online", check);
    };
  }, []);
}

export function MaintenanceQueueCoordinator() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  useMaintenanceQueueChecks();
  return (
    <>
      {Array.from(presentations, ([environmentId, presentation]) => (
        <EnvironmentActivityWatcher
          key={environmentId}
          environmentId={environmentId}
          connected={presentation.connection.phase === "connected"}
        />
      ))}
    </>
  );
}
