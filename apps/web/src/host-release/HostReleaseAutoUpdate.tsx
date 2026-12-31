/**
 * The source-built Mac app queues idle boot-service hosts to update to a locally staged target
 * once this app itself runs that target, so a build that breaks here stops here. A failed build
 * offers Retry, which rebuilds the checkout's pushed head. Other clients render nothing.
 * Fork add-on: local host builds.
 */
import { useAtomValue } from "@effect/atom-react";
import type {
  DesktopHostReleaseBridge,
  DesktopHostReleaseStatus,
} from "@t3tools/contracts/forkExports";
import { mSource, msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { canUpdateServer } from "~/components/ServerUpdateAction";
import { toastManager } from "~/components/ui/toast";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { enqueueUpdate, type QueuedUpdate } from "~/maintenance-queue/queueStore";
import { useDesktopUpdateState } from "~/state/desktopUpdate";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import { environmentUpdateStatesAtom } from "~/state/server";
import { environmentSessionStatesAtom } from "~/state/session";
import { collectHostUpdateTargets, useRefreshHostUpdateTarget } from "./hostRelease";

// Which staged target each host was queued for, so a failed or cancelled update is not queued again.
const QUEUED_KEY = "t3code:host-release-auto-update:v1";
// Which failed build was already reported, so a relaunch does not report it again.
const NOTIFIED_KEY = "t3code:host-release-notified:v1";

function readJson(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function readQueued(): Record<string, string> {
  const value = readJson(QUEUED_KEY);
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : {};
}

// Clear queued records for a retried target or commit so a subsequent Retry can re-queue cleanly.
function clearQueuedForRetry(status: DesktopHostReleaseStatus): void {
  const queued = readQueued();
  const commitSuffix = status.commit.length >= 12 ? `+${status.commit.slice(0, 12)}` : null;
  const target =
    typeof status.targetVersion === "string" && status.targetVersion.trim() !== ""
      ? status.targetVersion.trim()
      : null;
  let changed = false;
  for (const [envId, version] of Object.entries(queued)) {
    if ((target !== null && version === target) || (commitSuffix !== null && version.endsWith(commitSuffix))) {
      delete queued[envId];
      changed = true;
    }
  }
  if (changed) writeJson(QUEUED_KEY, queued);
}

// Read forward-compatible staged target version metadata if a connected server advertises one.
function reportedStagedVersion(serverConfig: unknown): string | null {
  if (typeof serverConfig !== "object" || serverConfig === null) return null;
  const cfg = serverConfig as Record<string, unknown>;
  const env =
    typeof cfg.environment === "object" && cfg.environment !== null
      ? (cfg.environment as Record<string, unknown>)
      : null;
  const candidates: unknown[] = [
    env?.stagedVersion,
    env?.stagedTargetVersion,
    env?.pendingUpdateVersion,
    cfg.stagedVersion,
    cfg.stagedTargetVersion,
    typeof cfg.stagedUpdate === "object" && cfg.stagedUpdate !== null
      ? (cfg.stagedUpdate as Record<string, unknown>).targetVersion
      : undefined,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

// Conservative check for whether a partial-build failure message explicitly names this host.
function hostNamedInFailureDetail(detail: string | null, label: string): boolean {
  if (detail === null || label.trim() === "") return false;
  const escaped = label.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,;\\[\\(])${escaped}(?:[:\\s,;\\]\\)]|$)`, "i").test(detail);
}

const runKeyOf = (status: DesktopHostReleaseStatus) => `${status.commit}:${status.startedAt}`;

function reportFailure(
  bridge: DesktopHostReleaseBridge,
  status: DesktopHostReleaseStatus,
): ReturnType<typeof toastManager.add> | null {
  const runKey = runKeyOf(status);
  if (readJson(NOTIFIED_KEY) === runKey) return null;
  writeJson(NOTIFIED_KEY, runKey);
  const id = toastManager.add({
    type: "error",
    title: mSource(msg("Local fork hosts were not staged")),
    description: mSource(
      msg`${{ detail: status.detail ?? mSource(msg("The local host build failed.")) }} Log: ${{ logPath: status.logPath }}`,
    ),
    timeout: 0,
    actionProps: {
      children: mSource(msg("Retry")),
      onClick: () => {
        toastManager.close(id);
        clearQueuedForRetry(status);
        void bridge.retry();
      },
    },
  });
  return id;
}

function usePublisherStatus(bridge: DesktopHostReleaseBridge | undefined) {
  const [status, setStatus] = useState<DesktopHostReleaseStatus | null>(null);
  const refreshTarget = useRefreshHostUpdateTarget();
  const failureToastRef = useRef<{
    readonly id: ReturnType<typeof toastManager.add>;
    readonly runKey: string;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the desktop bridge's host-release status and its failure toast while mounted
  useEffect(() => {
    if (bridge === undefined) return;
    const apply = (next: DesktopHostReleaseStatus | null) => {
      setStatus(next);
      refreshTarget();
      // A new Retry run re-stages hosts; clear sticky QUEUED_KEY entries for that commit/target.
      if (next?.state === "running") {
        clearQueuedForRetry(next);
      }
      // Update can rebuild a repaired commit seconds after a failed run; that run supersedes the toast.
      const shown = failureToastRef.current;
      if (shown !== null && (next === null || runKeyOf(next) !== shown.runKey)) {
        toastManager.close(shown.id);
        failureToastRef.current = null;
      }
      if (next?.state !== "failed") return;
      const id = reportFailure(bridge, next);
      if (id !== null) failureToastRef.current = { id, runKey: runKeyOf(next) };
    };
    const unsubscribe = bridge.onStatusChange(apply);
    void bridge.getStatus().then(apply, () => undefined);
    return unsubscribe;
  }, [bridge, refreshTarget]);
  return status;
}

function useAutoUpdateHosts(status: DesktopHostReleaseStatus | null) {
  const { environments } = useEnvironments();
  const environmentIds = environmentIdsKey(environments.map(({ environmentId }) => environmentId));
  const sessionStates = useAtomValue(environmentSessionStatesAtom(environmentIds));
  const updateStates = useAtomValue(environmentUpdateStatesAtom(environmentIds));
  const desktopUpdate = useDesktopUpdateState();
  // Prevent immediate same-run re-queuing after a host's update fails and its QUEUED_KEY entry is cleared.
  const failedInRunRef = useRef<Map<string, { readonly targetVersion: string; readonly runKey: string }>>(
    new Map(),
  );
  const runKey = status === null ? "" : runKeyOf(status);
  const explicitTarget =
    status !== null &&
    (status.state === "succeeded" || status.state === "failed") &&
    typeof status.targetVersion === "string" &&
    status.targetVersion.trim() !== ""
      ? status.targetVersion.trim()
      : null;
  const partialFleetFailure = status?.state === "failed";

  const machines = environments.map((environment, index) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    serverConfig: environment.serverConfig,
    connected: environment.connection.phase === "connected",
    hostedByThisApp:
      isElectron &&
      (environment.entry.target._tag === "PrimaryConnectionTarget" ||
        isDesktopLocalConnectionTarget(environment.entry.target)),
    canMaintain: canUpdateServer(sessionStates[index]!),
    updateState: updateStates[index]!,
  }));
  const machineById = new Map(machines.map((machine) => [machine.environmentId, machine] as const));
  const localEnv = machines.find(({ hostedByThisApp, connected, serverConfig }) =>
    hostedByThisApp && connected && serverConfig !== null,
  )?.serverConfig?.environment;
  const derivedPartialTarget =
    explicitTarget === null &&
    partialFleetFailure &&
    status !== null &&
    /^[a-f0-9]{40}$/i.test(status.commit) &&
    localEnv !== undefined &&
    localEnv.forkBuild === status.commit.slice(0, 12)
      ? `${localEnv.serverVersion}+${status.commit.slice(0, 12)}`
      : null;
  const target = explicitTarget ?? derivedPartialTarget;

  // Clear sticky QUEUED_KEY entries whenever a previously queued host update transitions to failed,
  // so a subsequent Retry can re-queue it without manual localStorage clearing.
  const failedUpdateKey = machines
    .filter((machine) => machine.updateState.status === "failed")
    .map((machine) =>
      machine.updateState.status === "failed"
        ? `${machine.environmentId}=${machine.updateState.targetVersion}`
        : "",
    )
    .join(",");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears sticky localStorage queued markers when a host update transitions to error
  useEffect(() => {
    if (failedUpdateKey === "") return;
    const queued = readQueued();
    let changed = false;
    for (const machine of machines) {
      if (machine.updateState.status !== "failed") continue;
      const failedTarget = machine.updateState.targetVersion;
      failedInRunRef.current.set(machine.environmentId, {
        targetVersion: failedTarget,
        runKey,
      });
      if (queued[machine.environmentId] === failedTarget) {
        delete queued[machine.environmentId];
        changed = true;
      }
    }
    if (changed) writeJson(QUEUED_KEY, queued);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `machines` is rebuilt each render; `failedUpdateKey` and `runKey` capture all failed transitions.
  }, [failedUpdateKey, runKey]);

  const [targetNightly, targetBuild] = target?.split("+", 2) ?? [];
  // A build that Update repaired is stamped with the fix commit's parent, so the updater's
  // up-to-date (this app runs the checked-out commit) stands in for the stamp.
  const runsTargetHere = machines.some(({ hostedByThisApp, connected, serverConfig }) => {
    const local = hostedByThisApp && connected ? serverConfig?.environment : undefined;
    return (
      local !== undefined &&
      local.serverVersion === targetNightly &&
      (local.forkBuild === targetBuild || desktopUpdate?.status === "up-to-date")
    );
  });
  // A desktop-managed host would relaunch someone's app, and respawn hosts install from npm.
  // On partial fleet failure (e.g. 1 offline host), still allow queuing healthy connected hosts
  // that report a matching staged update (or staging capability without being named as failed).
  const due =
    target === null || !runsTargetHere
      ? []
      : collectHostUpdateTargets(machines, target).targets.filter((server) => {
          if (server.selfUpdate !== "boot-service") return false;
          const machine = machineById.get(server.environmentId);
          if (machine === undefined || !machine.connected || machine.serverConfig === null) {
            return false;
          }
          if (
            machine.updateState.status === "failed" &&
            machine.updateState.targetVersion === server.targetVersion
          ) {
            return false;
          }
          const prevFailed = failedInRunRef.current.get(server.environmentId);
          if (
            prevFailed !== undefined &&
            prevFailed.runKey === runKey &&
            prevFailed.targetVersion === server.targetVersion
          ) {
            return false;
          }
          if (!partialFleetFailure) return true;
          const staged = reportedStagedVersion(machine.serverConfig);
          if (staged !== null) return staged === server.targetVersion;
          if (explicitTarget === null) return false;
          return (
            machine.serverConfig.environment.capabilities.serverUpdateStaging === true &&
            !hostNamedInFailureDetail(status?.detail ?? null, machine.label)
          );
        });
  const dueKey = `${runKey}|${due.map((server) => `${server.environmentId}=${server.targetVersion}`).join(",")}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queues due hosts in the persisted maintenance queue, which runs the updates outside React
  useEffect(() => {
    if (due.length === 0) return;
    const queued = readQueued();
    let changed = false;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `due` is rebuilt each render; `dueKey` changes only when it does.
    for (const server of due) {
      if (queued[server.environmentId] === server.targetVersion) continue;
      const job: QueuedUpdate = {
        kind: "server",
        environmentId: server.environmentId,
        input: {
          targetVersion: server.targetVersion,
          ...(server.threadContinuation && server.continueThreadsAfterServerUpdate
            ? { continueRunningThreads: true }
            : {}),
        },
        queuedAt: Date.now(),
        notifiedAt: null,
      };
      enqueueUpdate(job);
      queued[server.environmentId] = server.targetVersion;
      changed = true;
    }
    if (changed) writeJson(QUEUED_KEY, queued);
  }, [dueKey]);
}

export function HostReleaseAutoUpdate() {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.hostRelease;
  const status = usePublisherStatus(bridge);
  // Generic web clients have no local build bridge and cannot queue host updates.
  useAutoUpdateHosts(status);
  return null;
}
