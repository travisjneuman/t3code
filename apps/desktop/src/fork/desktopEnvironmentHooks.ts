/**
 * Fork add-on(identity): desktop app branding and AppUserModelID overrides
 * for DesktopEnvironment.ts, keeping Dock and window names free of stage labels.
 */
import type { DesktopAppBranding, DesktopAppStageLabel } from "@t3tools/contracts/ipc";

import { REMOTE_APP_DISTRIBUTION } from "../remote-apps/RemoteAppDistribution.ts";

export function resolveForkDesktopAppBranding(
  stageLabel: DesktopAppStageLabel,
): DesktopAppBranding {
  const baseName = REMOTE_APP_DISTRIBUTION.baseName;
  return {
    baseName,
    stageLabel,
    // The Dock and window name carry no stage label.
    displayName: baseName,
  };
}

export function resolveForkAppUserModelId(isDevelopment: boolean): string {
  return isDevelopment ? `${REMOTE_APP_DISTRIBUTION.appId}.dev` : REMOTE_APP_DISTRIBUTION.appId;
}
