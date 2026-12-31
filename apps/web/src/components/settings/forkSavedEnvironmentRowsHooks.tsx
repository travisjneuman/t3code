/**
 * Fork helpers for SavedEnvironmentRows.tsx (status dots, host releases/backups/pairing, fleet health).
 * Fork add-on: core (bridges host-backups, host-releases, remote-pairing, status-colors, thread-retention).
 */
import {
  connectionErrorText,
  connectionStatusText,
  type ConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { FleetHealthSection } from "~/fork-environments/FleetHealthSection";
import {
  ForkEnvironmentRowDialogs,
  ForkEnvironmentRowMenuItems,
  useForkEnvironmentRowExtras,
} from "~/host-release/ForkEnvironmentRowExtras";
import type { EnvironmentPresentation } from "~/state/environments";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { environmentTransportLabel } from "./EnvironmentRow";

export { FleetHealthSection };

const IDLE_STATUS_DOT = "bg-muted-foreground/40";

/** Resolves the connection status dot color token for a saved environment row. */
export function savedBackendStatusDotClassName(environment: EnvironmentPresentation): string {
  if (!environment.entry.enabled && environment.connection.phase !== "unsupported") {
    return IDLE_STATUS_DOT;
  }
  switch (environment.connection.phase) {
    case "connected":
      return "bg-success";
    case "connecting":
      return "bg-info";
    case "reconnecting":
      return "bg-warning";
    case "error":
      return "bg-destructive";
    case "unsupported":
    case "offline":
    case "available":
      return IDLE_STATUS_DOT;
  }
}

export function ForkEnvironmentStatusDot(props: {
  readonly environment: EnvironmentPresentation;
  readonly resumingServerUpdate: boolean;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "me-0.5 size-1.5 shrink-0 rounded-full",
        props.resumingServerUpdate ? "bg-info" : savedBackendStatusDotClassName(props.environment),
      )}
    />
  );
}

/** Exposes fork environment row extras, status tooltip/dot, fleet health detail, menu items, and dialogs. */
export function useForkSavedEnvironmentRow(input: {
  readonly environment: EnvironmentPresentation;
  readonly isConnected: boolean;
  readonly enabled: boolean;
  readonly unsupported: boolean;
  readonly resumingServerUpdate: boolean;
  readonly status: { readonly text: string; readonly tone: "muted" | "error" };
  readonly hasDiagnosis: boolean;
  readonly connectedTarget: ConnectionTarget | null;
  readonly initialRoutesOpen: boolean;
}) {
  const {
    environment,
    isConnected,
    enabled,
    unsupported,
    resumingServerUpdate,
    status,
    hasDiagnosis,
    connectedTarget,
    initialRoutesOpen,
  } = input;
  const messages = useMessages();
  const gt = useGT();
  const forkExtras = useForkEnvironmentRowExtras(environment, isConnected);
  const versionMismatch = forkExtras.versionMismatch;
  const serverVersion = environment.serverConfig?.environment.serverVersion ?? null;
  const lastKnownVersion =
    serverVersion === null ? null : gt`Last known host version ${{ version: serverVersion }}`;

  const subtitleText = [
    environmentTransportLabel(environment, connectedTarget, messages),
    // The headline below names the failure in full.
    hasDiagnosis ? null : resumingServerUpdate ? gt`Restarting` : status.text,
    forkExtras.subtitleVersion(enabled, serverVersion, lastKnownVersion),
  ]
    .filter((value): value is string => value !== null)
    .join(" · ");

  const statusTooltip = `${
    unsupported
      ? (connectionErrorText(environment.connection, messages) ??
        connectionStatusText(environment.connection, messages))
      : enabled
        ? connectionStatusText(environment.connection, messages)
        : gt`Switched off`
  }${
    versionMismatch
      ? `\n${isConnected ? gt`Update available: ${{ serverVersion: versionMismatch.serverVersion }} → ${{ clientVersion: versionMismatch.clientVersion }}` : lastKnownVersion}`
      : ""
  }${forkExtras.tooltipFacts}`;

  const subtitleStatus: ReactNode = (
    <>
      <ForkEnvironmentStatusDot
        environment={environment}
        resumingServerUpdate={resumingServerUpdate}
      />
      <Tooltip>
        {/* The status can change while the tooltip is open, and base-ui only
            re-measures the popup when the trigger's payload changes. */}
        <TooltipTrigger
          payload={statusTooltip}
          render={
            <span
              className={cn(
                "min-w-0 truncate",
                enabled &&
                  status.tone === "error" &&
                  !resumingServerUpdate &&
                  !hasDiagnosis &&
                  "text-destructive",
              )}
            />
          }
        >
          {subtitleText}
        </TooltipTrigger>
        <TooltipPopup side="top" className="whitespace-pre-wrap">
          {statusTooltip}
        </TooltipPopup>
      </Tooltip>
    </>
  );

  const detailExtra: ReactNode = initialRoutesOpen ? (
    <FleetHealthSection onlyEnvironmentId={environment.environmentId} />
  ) : null;

  return {
    versionMismatch,
    subtitleStatus,
    detailExtra,
    menuItems: <ForkEnvironmentRowMenuItems extras={forkExtras} />,
    dialogs: <ForkEnvironmentRowDialogs extras={forkExtras} />,
  };
}
