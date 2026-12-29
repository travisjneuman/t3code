// Fork add-on IPC channels, kept out of the upstream ipc/channels.ts. The
// preload imports this file, so it holds constants only.

// Native confirmation that stays above embedded WebContentsViews.
export const CONFIRM_DIALOG_CHANNEL = "desktop:confirm-dialog";

// Fork add-on(upstream-sync): merge upstream into the source checkout.
export const SOURCE_SYNC_CHANNEL = "desktop:update-sync-source";
export const SOURCE_SYNC_ENABLED_CHANNEL = "desktop:source-sync-enabled";
export const SOURCE_SYNC_PROGRESS_CHANNEL = "desktop:source-sync-progress";
export const SOURCE_SYNC_PROGRESS_GET_CHANNEL = "desktop:source-sync-progress-get";

// Fork add-on(maintenance-queue): hold the update restart while sessions on this computer are active.
export const UPDATE_GATE_REPORT_BUSY_CHANNEL = "desktop:update-gate-report-busy";
export const UPDATE_GATE_GET_STATE_CHANNEL = "desktop:update-gate-get-state";
export const UPDATE_GATE_HOLD_IF_BUSY_CHANNEL = "desktop:update-gate-hold-if-busy";
export const UPDATE_GATE_INSTALL_NOW_CHANNEL = "desktop:update-gate-install-now";
export const UPDATE_GATE_CANCEL_CHANNEL = "desktop:update-gate-cancel";
// Main to renderer: a held install was added, released, or cancelled.
export const UPDATE_GATE_STATE_CHANGE_CHANNEL = "desktop:update-gate-state-change";

// Fork add-on(host-releases): the host release started for the installed build.
export const HOST_RELEASE_GET_STATUS_CHANNEL = "desktop:host-release-get-status";
export const HOST_RELEASE_RETRY_CHANNEL = "desktop:host-release-retry";
// Main to renderer: the host release status changed.
export const HOST_RELEASE_STATUS_CHANGE_CHANNEL = "desktop:host-release-status-change";
