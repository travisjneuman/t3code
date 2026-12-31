/**
 * Fork helpers for AuthorizedClientsSettings.tsx (unused pairing link status dot and Tailscale setup note).
 * Fork add-on: core (bridges status-colors and tailscale-https).
 * @module forkAuthorizedClientsSettingsHooks
 */
import { useGT } from "gt-react";

import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";

/** Shows an info status dot for an unused, unexpired pairing link. */
export function ForkPairingLinkStatusDot({
  createdAt,
  timestampFormat,
}: {
  readonly createdAt: string;
  readonly timestampFormat: Parameters<typeof formatAccessTimestamp>[1];
}) {
  const gt = useGT();
  return (
    <ConnectionStatusDot
      tooltipText={gt`Waiting to be used · created ${{ time: formatAccessTimestamp(createdAt, timestampFormat) }}`}
      dotClassName="bg-info"
    />
  );
}

/** Displays what Tailscale HTTPS still needs when setup is required. */
export function ForkTailscaleSetupDescription({
  needsTailscaleSetup,
  description,
}: {
  readonly needsTailscaleSetup: boolean;
  readonly description: string | null | undefined;
}) {
  if (!needsTailscaleSetup || !description) return null;
  return <p className="mt-1 text-xs text-muted-foreground">{description}</p>;
}
