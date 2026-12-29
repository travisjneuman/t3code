// Fork add-on desktop bridge members. The preload spreads these into the
// upstream desktopBridge object, so this file imports only channel constants
// and contract types, never Effect services.
import type { DesktopBridge } from "@t3tools/contracts/ipc";
// fork-addons:begin
import type {
  DesktopHostReleaseStatus, // Fork add-on(host-releases)
  DesktopSourceSyncProgress, // Fork add-on(upstream-sync)
  DesktopUpdateGateState, // Fork add-on(maintenance-queue)
} from "@t3tools/contracts/forkExports";
// fork-addons:end

import * as IpcChannels from "./channels.ts";

type ForkDesktopBridge = Required<
  Pick<
    DesktopBridge,
    | "confirm"
    // fork-addons:begin
    | "sourceSync" // Fork add-on(upstream-sync)
    | "updateGate" // Fork add-on(maintenance-queue)
    | "hostRelease" // Fork add-on(host-releases)
    // fork-addons:end
  >
>;

// fork-addons:begin
function isDesktopSourceSyncProgress(value: unknown): value is DesktopSourceSyncProgress { // Fork add-on(upstream-sync)
  if (typeof value !== "object" || value === null) return false; // Fork add-on(upstream-sync)
  const progress = value as Partial<DesktopSourceSyncProgress>; // Fork add-on(upstream-sync)
  return ( // Fork add-on(upstream-sync)
    (progress.phase === "fetching" || // Fork add-on(upstream-sync)
      progress.phase === "merging" || // Fork add-on(upstream-sync)
      progress.phase === "resolving" || // Fork add-on(upstream-sync)
      progress.phase === "checking" || // Fork add-on(upstream-sync)
      progress.phase === "repairing" || // Fork add-on(upstream-sync)
      progress.phase === "committing" || // Fork add-on(upstream-sync)
      progress.phase === "pushing") && // Fork add-on(upstream-sync)
    (progress.conflictCount === undefined || // Fork add-on(upstream-sync)
      (Number.isSafeInteger(progress.conflictCount) && progress.conflictCount >= 0)) && // Fork add-on(upstream-sync)
    (progress.agent === undefined || typeof progress.agent === "string") // Fork add-on(upstream-sync)
  ); // Fork add-on(upstream-sync)
} // Fork add-on(upstream-sync)

function isDesktopUpdateGateState(value: unknown): value is DesktopUpdateGateState { // Fork add-on(maintenance-queue)
  if (typeof value !== "object" || value === null) return false; // Fork add-on(maintenance-queue)
  const queuedAt = (value as Partial<DesktopUpdateGateState>).queuedAt; // Fork add-on(maintenance-queue)
  return queuedAt === null || typeof queuedAt === "number"; // Fork add-on(maintenance-queue)
} // Fork add-on(maintenance-queue)

function isDesktopHostReleaseStatus(value: unknown): value is DesktopHostReleaseStatus { // Fork add-on(host-releases)
  if (typeof value !== "object" || value === null) return false; // Fork add-on(host-releases)
  const status = value as Partial<DesktopHostReleaseStatus>; // Fork add-on(host-releases)
  return ( // Fork add-on(host-releases)
    (status.state === "running" || status.state === "succeeded" || status.state === "failed") && // Fork add-on(host-releases)
    typeof status.commit === "string" && // Fork add-on(host-releases)
    typeof status.startedAt === "number" && // Fork add-on(host-releases)
    (status.targetVersion === undefined || // Fork add-on(host-releases)
      (status.state === "succeeded" && typeof status.targetVersion === "string")) && // Fork add-on(host-releases)
    (status.detail === null || typeof status.detail === "string") && // Fork add-on(host-releases)
    typeof status.logPath === "string" // Fork add-on(host-releases)
  ); // Fork add-on(host-releases)
} // Fork add-on(host-releases)

const hostReleaseStatusOrNull = (value: unknown): DesktopHostReleaseStatus | null => { // Fork add-on(host-releases)
  if (value === null || isDesktopHostReleaseStatus(value)) return value; // Fork add-on(host-releases)
  throw new Error("Invalid host release status"); // Fork add-on(host-releases)
}; // Fork add-on(host-releases)
// fork-addons:end

export function makeForkDesktopBridge(ipcRenderer: Electron.IpcRenderer): ForkDesktopBridge {
  return {
    confirm: (message) => ipcRenderer.invoke(IpcChannels.CONFIRM_DIALOG_CHANNEL, message),
    // fork-addons:begin
    sourceSync: { // Fork add-on(upstream-sync)
      isEnabled: () => ipcRenderer.invoke(IpcChannels.SOURCE_SYNC_ENABLED_CHANNEL), // Fork add-on(upstream-sync)
      sync: () => ipcRenderer.invoke(IpcChannels.SOURCE_SYNC_CHANNEL), // Fork add-on(upstream-sync)
      getProgress: async () => { // Fork add-on(upstream-sync)
        const progress: unknown = await ipcRenderer.invoke( // Fork add-on(upstream-sync)
          IpcChannels.SOURCE_SYNC_PROGRESS_GET_CHANNEL, // Fork add-on(upstream-sync)
        ); // Fork add-on(upstream-sync)
        if (progress === null || isDesktopSourceSyncProgress(progress)) return progress; // Fork add-on(upstream-sync)
        throw new Error("Invalid source sync progress snapshot"); // Fork add-on(upstream-sync)
      }, // Fork add-on(upstream-sync)
      onProgress: (listener) => { // Fork add-on(upstream-sync)
        const wrappedListener = (_event: Electron.IpcRendererEvent, progress: unknown) => { // Fork add-on(upstream-sync)
          if (progress === null || isDesktopSourceSyncProgress(progress)) listener(progress); // Fork add-on(upstream-sync)
        }; // Fork add-on(upstream-sync)
        ipcRenderer.on(IpcChannels.SOURCE_SYNC_PROGRESS_CHANNEL, wrappedListener); // Fork add-on(upstream-sync)
        return () => { // Fork add-on(upstream-sync)
          ipcRenderer.removeListener(IpcChannels.SOURCE_SYNC_PROGRESS_CHANNEL, wrappedListener); // Fork add-on(upstream-sync)
        }; // Fork add-on(upstream-sync)
      }, // Fork add-on(upstream-sync)
    }, // Fork add-on(upstream-sync)
    updateGate: { // Fork add-on(maintenance-queue)
      reportBusySessions: (count) => // Fork add-on(maintenance-queue)
        ipcRenderer.invoke(IpcChannels.UPDATE_GATE_REPORT_BUSY_CHANNEL, count), // Fork add-on(maintenance-queue)
      getState: () => ipcRenderer.invoke(IpcChannels.UPDATE_GATE_GET_STATE_CHANNEL), // Fork add-on(maintenance-queue)
      holdInstallIfBusy: () => ipcRenderer.invoke(IpcChannels.UPDATE_GATE_HOLD_IF_BUSY_CHANNEL), // Fork add-on(maintenance-queue)
      installNow: () => ipcRenderer.invoke(IpcChannels.UPDATE_GATE_INSTALL_NOW_CHANNEL), // Fork add-on(maintenance-queue)
      cancel: () => ipcRenderer.invoke(IpcChannels.UPDATE_GATE_CANCEL_CHANNEL), // Fork add-on(maintenance-queue)
      onStateChange: (listener) => { // Fork add-on(maintenance-queue)
        const wrappedListener = (_event: Electron.IpcRendererEvent, state: unknown) => { // Fork add-on(maintenance-queue)
          if (isDesktopUpdateGateState(state)) listener(state); // Fork add-on(maintenance-queue)
        }; // Fork add-on(maintenance-queue)
        ipcRenderer.on(IpcChannels.UPDATE_GATE_STATE_CHANGE_CHANNEL, wrappedListener); // Fork add-on(maintenance-queue)
        return () => { // Fork add-on(maintenance-queue)
          ipcRenderer.removeListener(IpcChannels.UPDATE_GATE_STATE_CHANGE_CHANNEL, wrappedListener); // Fork add-on(maintenance-queue)
        }; // Fork add-on(maintenance-queue)
      }, // Fork add-on(maintenance-queue)
    }, // Fork add-on(maintenance-queue)
    hostRelease: { // Fork add-on(host-releases)
      getStatus: async () => // Fork add-on(host-releases)
        hostReleaseStatusOrNull( // Fork add-on(host-releases)
          await ipcRenderer.invoke(IpcChannels.HOST_RELEASE_GET_STATUS_CHANNEL), // Fork add-on(host-releases)
        ), // Fork add-on(host-releases)
      retry: async () => // Fork add-on(host-releases)
        hostReleaseStatusOrNull(await ipcRenderer.invoke(IpcChannels.HOST_RELEASE_RETRY_CHANNEL)), // Fork add-on(host-releases)
      onStatusChange: (listener) => { // Fork add-on(host-releases)
        const wrappedListener = (_event: Electron.IpcRendererEvent, status: unknown) => { // Fork add-on(host-releases)
          if (isDesktopHostReleaseStatus(status)) listener(status); // Fork add-on(host-releases)
        }; // Fork add-on(host-releases)
        ipcRenderer.on(IpcChannels.HOST_RELEASE_STATUS_CHANGE_CHANNEL, wrappedListener); // Fork add-on(host-releases)
        return () => { // Fork add-on(host-releases)
          ipcRenderer.removeListener( // Fork add-on(host-releases)
            IpcChannels.HOST_RELEASE_STATUS_CHANGE_CHANNEL, // Fork add-on(host-releases)
            wrappedListener, // Fork add-on(host-releases)
          ); // Fork add-on(host-releases)
        }; // Fork add-on(host-releases)
      }, // Fork add-on(host-releases)
    }, // Fork add-on(host-releases)
    // fork-addons:end
  };
}
