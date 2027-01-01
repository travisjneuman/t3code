/**
 * Fork add-on(upstream-sync): wording for local source-checkout desktop updates.
 */
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { PRODUCT_NAME } from "@t3tools/shared/branding";
import { mSource, msg } from "gt-react";

import type { DesktopUpdateButtonAction } from "../components/desktopUpdate.logic";
import type { MessageResolver } from "../i18n/messages";

/** Button labels for the download and install actions of a source update. */
export const SOURCE_UPDATE_ACTION_LABELS = {
  download: "Sync & Build",
  install: "Restart & Install",
} as const;

export function getSourceUpdateActionLabel(
  action: DesktopUpdateButtonAction,
  resolve: MessageResolver = mSource,
): string | null {
  if (action === "none") return null;
  return action === "download" ? resolve(msg("Sync & Build")) : resolve(msg("Restart & Install"));
}

/** The settings description for a pending source update, else `fallback`. */
export function withSourceUpdateDescription(
  state: DesktopUpdateState | null,
  fallback: string,
  resolve: MessageResolver = mSource,
): string {
  if (!state?.sourceUpdate) return fallback;
  return isForkRebuild(state)
    ? resolve(msg("Builds this fork's newer commits into the app locally."))
    : resolve(msg("Merges the latest upstream nightly into this fork and builds the app locally."));
}

// The desktop also offers a build when the checkout moved past the installed
// commit with no newer nightly; the offered version is then the running one.
function isForkRebuild(state: DesktopUpdateState): boolean {
  return state.availableVersion !== null && state.availableVersion === state.currentVersion;
}

export function getSourceUpdateButtonTooltip(
  state: DesktopUpdateState,
  resolve: MessageResolver = mSource,
): string | null {
  if (!state.sourceUpdate) return null;
  if (state.status === "available") {
    if (isForkRebuild(state)) {
      return resolve(
        msg(
          "This fork has commits the installed app was not built from. Click to build them locally.",
        ),
      );
    }
    return state.availableVersion
      ? resolve(
          msg`Upstream nightly ${{ version: state.availableVersion }} available. Click to merge the upstream nightly into this fork and build locally.`,
        )
      : resolve(
          msg(
            "Upstream nightly available. Click to merge the upstream nightly into this fork and build locally.",
          ),
        );
  }
  if (state.status === "downloading") {
    return typeof state.downloadPercent === "number"
      ? resolve(
          msg`Building local update (${{ percent: String(Math.floor(state.downloadPercent)) }}%)`,
        )
      : resolve(msg("Building local update"));
  }
  if (state.status === "downloaded") {
    const version = state.downloadedVersion ?? state.availableVersion;
    return version
      ? resolve(msg`Local build ${{ version }}. Click to restart and replace the installed app.`)
      : resolve(msg("Local build ready. Click to restart and replace the installed app."));
  }
  if (state.status === "error") {
    if (state.errorContext === "download" && state.availableVersion) {
      return resolve(
        msg`Merging or building ${{ version: state.availableVersion }} failed. Click to retry.`,
      );
    }
    if (state.errorContext === "install" && state.downloadedVersion) {
      return resolve(
        msg`Local install failed for ${{ version: state.downloadedVersion }}. Click to retry.`,
      );
    }
  }
  return null;
}

export function getSourceUpdateInstallConfirmationMessage(
  state: Pick<DesktopUpdateState, "availableVersion" | "downloadedVersion">,
  resolve: MessageResolver = mSource,
): string | null {
  if (!("sourceUpdate" in state) || state.sourceUpdate !== true) return null;
  const version = state.downloadedVersion ?? state.availableVersion;
  return version
    ? resolve(
        msg`Install the locally built source update ${{ version }} and restart ${{ productName: PRODUCT_NAME }}?\n\nAny running tasks will be interrupted. The installed app will be replaced from the local build.`,
      )
    : resolve(
        msg`Install the locally built source update and restart ${{ productName: PRODUCT_NAME }}?\n\nAny running tasks will be interrupted. The installed app will be replaced from the local build.`,
      );
}

/** Wraps upstream desktop update wording helpers with local source-update text when active. */
export function withSourceUpdateWording(base: {
  readonly getDesktopUpdateButtonTooltip: (
    state: DesktopUpdateState,
    resolve?: MessageResolver,
  ) => string;
  readonly getDesktopUpdateInstallConfirmationMessage: (
    state: Pick<DesktopUpdateState, "availableVersion" | "downloadedVersion">,
    resolve?: MessageResolver,
  ) => string;
}) {
  return {
    getDesktopUpdateButtonTooltip: (state: DesktopUpdateState, resolve?: MessageResolver): string =>
      getSourceUpdateButtonTooltip(state, resolve) ??
      base.getDesktopUpdateButtonTooltip(state, resolve),
    getDesktopUpdateInstallConfirmationMessage: (
      state: Pick<DesktopUpdateState, "availableVersion" | "downloadedVersion">,
      resolve?: MessageResolver,
    ): string =>
      getSourceUpdateInstallConfirmationMessage(state, resolve) ??
      base.getDesktopUpdateInstallConfirmationMessage(state, resolve),
  };
}
