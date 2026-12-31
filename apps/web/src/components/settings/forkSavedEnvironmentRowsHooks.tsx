/**
 * Fork helpers for SavedEnvironmentRows.tsx (status dots, host releases/backups/pairing, fleet health).
 * Fork add-on: core (bridges host-backups, host-releases, remote-pairing, status-colors, thread-retention).
 */
import { FleetHealthSection } from "~/fork-environments/FleetHealthSection";
import {
  ForkEnvironmentRowDialogs,
  ForkEnvironmentRowMenuItems,
  useForkEnvironmentRowExtras,
} from "~/host-release/ForkEnvironmentRowExtras";
import type { EnvironmentPresentation } from "~/state/environments";
import { cn } from "../../lib/utils";

export { FleetHealthSection, ForkEnvironmentRowDialogs, ForkEnvironmentRowMenuItems };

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

/** Exposes fork environment row extras alongside the host-release version mismatch. */
export function useForkSavedEnvironmentRow(
  environment: EnvironmentPresentation,
  isConnected: boolean,
) {
  const forkExtras = useForkEnvironmentRowExtras(environment, isConnected);
  return { forkExtras, versionMismatch: forkExtras.versionMismatch };
}
