/**
 * Fork helpers for SidebarUpdatePill.tsx (host-releases one-press Update & maintenance-queue gate).
 * Fork add-on: core (bridges host-releases and maintenance-queue).
 *
 * @module forkSidebarUpdatePillHooks
 */
import { useEffect, useEffectEvent, useRef, useState } from "react";

import {
  hostReleaseCheckFailureNotice,
  useHostReleaseCheck,
  useRefreshHostUpdateTarget,
} from "../../host-release/hostRelease";
import type { MessageResolver } from "../../i18n/messages";

export { queueDesktopInstallWhileBusy } from "../../maintenance-queue/desktopGate";

/** Tracks local host-release status and handles one-press Update on source builds. */
export function useForkHostUpdateState(input: {
  readonly messages: MessageResolver;
  readonly runsEverything: boolean;
  readonly isSourceUpdate: boolean;
  readonly setProviderCheck: (value: "button" | "dialog" | null) => void;
  readonly checkProviderUpdates: (options?: { readonly quiet?: boolean }) => Promise<unknown>;
}) {
  const [runRequest, setRunRequest] = useState(0);
  const refreshHost = useRefreshHostUpdateTarget();
  const hostCheckNotice = hostReleaseCheckFailureNotice(useHostReleaseCheck(), input.messages);

  const handleBeforeAction = (): boolean => {
    refreshHost();
    if (input.runsEverything && input.isSourceUpdate) {
      input.setProviderCheck("button");
      void input.checkProviderUpdates({ quiet: true }).finally(() => {
        input.setProviderCheck(null);
        setRunRequest((request) => request + 1);
      });
      return true;
    }
    return false;
  };

  return { hostCheckNotice, runRequest, handleBeforeAction };
}

/** Starts the one-press update run once the provider re-check has rendered fresh update rows. */
export function useForkHostUpdateRun(
  runRequest: number,
  runsEverything: boolean,
  runEverything: () => Promise<void>,
): void {
  const startedRunRequest = useRef(0);
  const startRequestedRun = useEffectEvent(() => {
    if (runsEverything) void runEverything();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the one-press run once the provider re-check has rendered fresh update rows.
  useEffect(() => {
    if (runRequest === startedRunRequest.current) return;
    startedRunRequest.current = runRequest;
    startRequestedRun();
  }, [runRequest]);
}
