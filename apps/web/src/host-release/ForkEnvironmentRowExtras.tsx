/**
 * Fork-owned row extras for `SavedBackendListRow`: host release subtitle/tooltip facts,
 * host backups menu item/dialog, and remote device pairing menu item/dialog.
 * Fork add-on: host-releases, host-backups, remote-pairing.
 */
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { T } from "gt-react";
import { useState } from "react";

import { MenuItem } from "~/components/ui/menu";
import { RemotePairingDialog, pairingEndpointUrl } from "~/remote-pairing/RemotePairingDialog";
import type { EnvironmentPresentation } from "~/state/environments";
import { readEnvironmentScope } from "~/state/session";
import { HostBackupsDialog } from "./HostBackupsDialog";
import { useHostReleaseCheck, useHostVersionMismatch } from "./hostRelease";
import { hostRowSubtitle, hostRowTooltipFacts } from "./hostRowFacts";

export function useForkEnvironmentRowExtras(
  environment: EnvironmentPresentation,
  isConnected: boolean,
) {
  const versionMismatch = useHostVersionMismatch(environment.serverConfig);
  const releaseCheck = useHostReleaseCheck();
  const hostEnvironment = environment.serverConfig?.environment;
  const [backupsOpen, setBackupsOpen] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(false);
  const pairingEndpoint = pairingEndpointUrl(environment.serverConfig?.directEndpoints);

  return {
    environmentId: environment.environmentId,
    serverLabel: environment.label,
    versionMismatch,
    subtitleVersion: (
      enabled: boolean,
      serverVersion: string | null,
      lastKnownVersion: string | null,
    ): string | null =>
      enabled && serverVersion
        ? isConnected
          ? hostRowSubtitle(serverVersion, hostEnvironment)
          : lastKnownVersion
        : null,
    tooltipFacts: hostRowTooltipFacts(hostEnvironment, releaseCheck),
    canShowBackups: isConnected && hostEnvironment?.capabilities.hostBackups === true,
    canShowPairing:
      isConnected &&
      pairingEndpoint !== null &&
      readEnvironmentScope(environment.environmentId, AuthAccessWriteScope),
    backupsOpen,
    setBackupsOpen,
    pairingOpen,
    setPairingOpen,
    pairingEndpoint,
  };
}

export type ForkEnvironmentRowExtras = ReturnType<typeof useForkEnvironmentRowExtras>;

export function ForkEnvironmentRowMenuItems({
  extras,
}: {
  readonly extras: ForkEnvironmentRowExtras;
}) {
  return (
    <>
      {extras.canShowBackups ? (
        <MenuItem onClick={() => extras.setBackupsOpen(true)}>
          <T>Backups…</T>
        </MenuItem>
      ) : null}
      {extras.canShowPairing ? (
        <MenuItem onClick={() => extras.setPairingOpen(true)}>
          <T>Pair a device…</T>
        </MenuItem>
      ) : null}
    </>
  );
}

export function ForkEnvironmentRowDialogs({
  extras,
}: {
  readonly extras: ForkEnvironmentRowExtras;
}) {
  return (
    <>
      {extras.backupsOpen ? (
        <HostBackupsDialog
          environmentId={extras.environmentId}
          serverLabel={extras.serverLabel}
          onClose={() => extras.setBackupsOpen(false)}
        />
      ) : null}
      {extras.pairingOpen && extras.pairingEndpoint !== null ? (
        <RemotePairingDialog
          environmentId={extras.environmentId}
          serverLabel={extras.serverLabel}
          endpointUrl={extras.pairingEndpoint}
          onClose={() => extras.setPairingOpen(false)}
        />
      ) : null}
    </>
  );
}
