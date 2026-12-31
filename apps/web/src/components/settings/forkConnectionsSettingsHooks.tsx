/**
 * Fork helpers for ConnectionsSettings.tsx (host-releases update target & release check notice).
 * Fork add-on: host-releases.
 *
 * @module forkConnectionsSettingsHooks
 */
import type { ServerConfig } from "@t3tools/contracts/server";
import { useEffect } from "react";

import {
  resolveHostVersionMismatch,
  useHostUpdateTarget,
  useRefreshHostUpdateTarget,
} from "~/host-release/hostRelease";
import { HostReleaseCheckNotice } from "~/host-release/HostReleaseCheckNotice";
import type { MessageResolver } from "~/i18n/messages";

/** Subscribes to the desktop host-release target, refreshes it on mount, and returns a mismatch resolver. */
export function useForkHostVersionMismatch() {
  const hostUpdateTarget = useHostUpdateTarget();
  const refreshHostUpdateTarget = useRefreshHostUpdateTarget();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads the desktop bridge's host build status, which lives outside React, when this page opens
  useEffect(() => refreshHostUpdateTarget(), [refreshHostUpdateTarget]);
  return (
    serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
    resolve: MessageResolver,
  ) => resolveHostVersionMismatch(serverConfig, hostUpdateTarget, resolve);
}

export function ForkHostReleaseCheckNotice({ show }: { readonly show: boolean }) {
  return show ? <HostReleaseCheckNotice /> : null;
}
