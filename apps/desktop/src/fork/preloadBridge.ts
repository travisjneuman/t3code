// Fork add-on desktop bridge members. The preload spreads these into the
// upstream desktopBridge object, so this file imports only channel constants
// and contract types, never Effect services.
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import type {
  DesktopHostReleaseStatus,
  DesktopSourceSyncProgress,
  DesktopUpdateGateState,
} from "@t3tools/contracts/forkExports";

import * as IpcChannels from "./channels.ts";

type ForkDesktopBridge = Required<
  Pick<DesktopBridge, "confirm" | "sourceSync" | "updateGate" | "hostRelease">
>;

function isDesktopSourceSyncProgress(value: unknown): value is DesktopSourceSyncProgress {
  if (typeof value !== "object" || value === null) return false;
  const progress = value as Partial<DesktopSourceSyncProgress>;
  return (
    (progress.phase === "fetching" ||
      progress.phase === "merging" ||
      progress.phase === "resolving" ||
      progress.phase === "checking" ||
      progress.phase === "repairing" ||
      progress.phase === "committing" ||
      progress.phase === "pushing") &&
    (progress.conflictCount === undefined ||
      (Number.isSafeInteger(progress.conflictCount) && progress.conflictCount >= 0)) &&
    (progress.agent === undefined || typeof progress.agent === "string")
  );
}

function isDesktopUpdateGateState(value: unknown): value is DesktopUpdateGateState {
  if (typeof value !== "object" || value === null) return false;
  const queuedAt = (value as Partial<DesktopUpdateGateState>).queuedAt;
  return queuedAt === null || typeof queuedAt === "number";
}

function isDesktopHostReleaseStatus(value: unknown): value is DesktopHostReleaseStatus {
  if (typeof value !== "object" || value === null) return false;
  const status = value as Partial<DesktopHostReleaseStatus>;
  return (
    (status.state === "running" || status.state === "succeeded" || status.state === "failed") &&
    typeof status.commit === "string" &&
    typeof status.startedAt === "number" &&
    (status.targetVersion === undefined ||
      (status.state === "succeeded" && typeof status.targetVersion === "string")) &&
    (status.detail === null || typeof status.detail === "string") &&
    typeof status.logPath === "string"
  );
}

const hostReleaseStatusOrNull = (value: unknown): DesktopHostReleaseStatus | null => {
  if (value === null || isDesktopHostReleaseStatus(value)) return value;
  throw new Error("Invalid host release status");
};

export function makeForkDesktopBridge(ipcRenderer: Electron.IpcRenderer): ForkDesktopBridge {
  return {
    confirm: (message) => ipcRenderer.invoke(IpcChannels.CONFIRM_DIALOG_CHANNEL, message),
    sourceSync: {
      isEnabled: () => ipcRenderer.invoke(IpcChannels.SOURCE_SYNC_ENABLED_CHANNEL),
      sync: () => ipcRenderer.invoke(IpcChannels.SOURCE_SYNC_CHANNEL),
      getProgress: async () => {
        const progress: unknown = await ipcRenderer.invoke(
          IpcChannels.SOURCE_SYNC_PROGRESS_GET_CHANNEL,
        );
        if (progress === null || isDesktopSourceSyncProgress(progress)) return progress;
        throw new Error("Invalid source sync progress snapshot");
      },
      onProgress: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, progress: unknown) => {
          if (progress === null || isDesktopSourceSyncProgress(progress)) listener(progress);
        };
        ipcRenderer.on(IpcChannels.SOURCE_SYNC_PROGRESS_CHANNEL, wrappedListener);
        return () => {
          ipcRenderer.removeListener(IpcChannels.SOURCE_SYNC_PROGRESS_CHANNEL, wrappedListener);
        };
      },
    },
    updateGate: {
      reportBusySessions: (count) =>
        ipcRenderer.invoke(IpcChannels.UPDATE_GATE_REPORT_BUSY_CHANNEL, count),
      getState: () => ipcRenderer.invoke(IpcChannels.UPDATE_GATE_GET_STATE_CHANNEL),
      holdInstallIfBusy: () => ipcRenderer.invoke(IpcChannels.UPDATE_GATE_HOLD_IF_BUSY_CHANNEL),
      installNow: () => ipcRenderer.invoke(IpcChannels.UPDATE_GATE_INSTALL_NOW_CHANNEL),
      cancel: () => ipcRenderer.invoke(IpcChannels.UPDATE_GATE_CANCEL_CHANNEL),
      onStateChange: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, state: unknown) => {
          if (isDesktopUpdateGateState(state)) listener(state);
        };
        ipcRenderer.on(IpcChannels.UPDATE_GATE_STATE_CHANGE_CHANNEL, wrappedListener);
        return () => {
          ipcRenderer.removeListener(IpcChannels.UPDATE_GATE_STATE_CHANGE_CHANNEL, wrappedListener);
        };
      },
    },
    hostRelease: {
      getStatus: async () =>
        hostReleaseStatusOrNull(
          await ipcRenderer.invoke(IpcChannels.HOST_RELEASE_GET_STATUS_CHANNEL),
        ),
      retry: async () =>
        hostReleaseStatusOrNull(await ipcRenderer.invoke(IpcChannels.HOST_RELEASE_RETRY_CHANNEL)),
      onStatusChange: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, status: unknown) => {
          if (isDesktopHostReleaseStatus(status)) listener(status);
        };
        ipcRenderer.on(IpcChannels.HOST_RELEASE_STATUS_CHANGE_CHANNEL, wrappedListener);
        return () => {
          ipcRenderer.removeListener(
            IpcChannels.HOST_RELEASE_STATUS_CHANGE_CHANNEL,
            wrappedListener,
          );
        };
      },
    },
  };
}
