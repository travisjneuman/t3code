/* oxlint-disable t3code/no-untranslated-copy -- Fork add-on UI stays English-only. */
/**
 * Watches live external sessions via the atom registry and notifies when a
 * running session settles without re-rendering. Fork add-on(other-agents-alerts).
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExternalSessionLiveness } from "@t3tools/contracts/forkExports";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import {
  externalSessionEntriesAtom,
  externalSessionOriginLabel,
  externalSessionTitle,
  type ExternalSessionEntry,
} from "./atoms";

export const OTHER_AGENTS_ALERTS_STORAGE_KEY = "t3.fork.otherAgentsAlerts";

function isOtherAgentsAlertsEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(OTHER_AGENTS_ALERTS_STORAGE_KEY);
    if (raw === null) return true;
    const normalized = raw.trim().toLowerCase();
    return normalized !== "false" && normalized !== "0";
  } catch {
    return true;
  }
}

function isSubagentEntry(entry: ExternalSessionEntry): boolean {
  const { parentSessionKey, origin } = entry.session;
  if (parentSessionKey !== undefined && parentSessionKey !== null && parentSessionKey !== "") {
    return true;
  }
  return origin !== null && origin.toLowerCase().includes("subagent");
}

function sessionMapKey(environmentId: EnvironmentId, sessionKey: string): string {
  return `${environmentId}:${sessionKey}`;
}

export function ExternalSessionAlertsHost() {
  const navigate = useNavigate();

  const openSession = useStableCallback((environmentId: EnvironmentId, sessionKey: string) => {
    void navigate({
      to: "/external/$environmentId/$sessionKey",
      params: { environmentId, sessionKey },
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribes to external atom registry for session completion toasts.
  useEffect(() => {
    const previousLiveness = new Map<string, ExternalSessionLiveness>();
    let previousEntries: ReadonlyArray<ExternalSessionEntry> | null = null;
    let connectedEnvironments = new Set<EnvironmentId>(
      appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
    );

    const dropDisconnectedEnvironment = (environmentId: EnvironmentId) => {
      const prefix = `${environmentId}:`;
      for (const key of previousLiveness.keys()) {
        if (key.startsWith(prefix)) previousLiveness.delete(key);
      }
    };

    const notifyFinished = (entry: ExternalSessionEntry) => {
      if (isSubagentEntry(entry)) return;
      const { notificationMode, inAppNotificationsEnabled, notificationsOnlyWhenNeeded } =
        getClientSettings();
      if (notificationsOnlyWhenNeeded) return;
      const allowInAppToast = inAppNotificationsEnabled && !document.hidden;
      const allowSystemNotification =
        (notificationMode === "notifications" || notificationMode === "notifications-and-sound") &&
        document.hidden &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted";
      if (!allowInAppToast && !allowSystemNotification) return;

      const agent = externalSessionOriginLabel(entry.session);
      const title = externalSessionTitle(entry.session);
      const hostSuffix = entry.environmentLabel ? ` · ${entry.environmentLabel}` : "";
      if (allowInAppToast) {
        const toastId = toastManager.add({
          type: "info",
          title: `${agent} finished${hostSuffix}`,
          description: title,
          actionProps: {
            children: "Open",
            onClick: () => {
              toastManager.close(toastId);
              openSession(entry.environmentId, entry.session.key);
            },
          },
        });
      }

      if (allowSystemNotification) {
        try {
          const notification = new Notification(`${agent} finished${hostSuffix}`, {
            body: title,
            tag: sessionMapKey(entry.environmentId, entry.session.key),
          });
          notification.onclick = () => {
            window.focus();
            openSession(entry.environmentId, entry.session.key);
            notification.close();
          };
        } catch {
          // Ignore browser Notification failures in restricted contexts.
        }
      }
    };

    const syncEntries = (entries: ReadonlyArray<ExternalSessionEntry>, isInitial: boolean) => {
      if (!isInitial && entries === previousEntries) return;
      previousEntries = entries;

      const currentKeys = new Set<string>();
      const alertsEnabled = !isInitial && isOtherAgentsAlertsEnabled();

      for (const entry of entries) {
        const key = sessionMapKey(entry.environmentId, entry.session.key);
        currentKeys.add(key);
        const previous = previousLiveness.get(key);
        const current = entry.session.liveness;
        previousLiveness.set(key, current);
        if (alertsEnabled && previous === "running" && current !== "running") {
          notifyFinished(entry);
        }
      }

      // Drop entries that aged out or were archived so memory stays bounded.
      for (const key of previousLiveness.keys()) {
        if (!currentKeys.has(key)) previousLiveness.delete(key);
      }
    };

    const unsubscribeConnected = appAtomRegistry.subscribe(
      environmentSummaries.connectedEnvironmentIdsAtom,
      (nextIds) => {
        const nextSet = new Set(nextIds);
        for (const environmentId of connectedEnvironments) {
          if (!nextSet.has(environmentId)) {
            dropDisconnectedEnvironment(environmentId);
          }
        }
        connectedEnvironments = nextSet;
      },
    );

    syncEntries(appAtomRegistry.get(externalSessionEntriesAtom), true);
    const unsubscribeEntries = appAtomRegistry.subscribe(externalSessionEntriesAtom, (entries) => {
      syncEntries(entries, false);
    });

    return () => {
      unsubscribeEntries();
      unsubscribeConnected();
    };
  }, [openSession]);

  return null;
}
