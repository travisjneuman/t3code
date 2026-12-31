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

/** Coordinates host-release tooltip notices, one-press source updates, and post-recheck execution. */
export function useForkHostUpdate(input: {
  readonly messages: MessageResolver;
  readonly runsEverything: boolean;
  readonly isSourceUpdate: boolean;
  readonly isInteractionDisabled: boolean;
  readonly isIdleTooltip: boolean;
  readonly baseTooltip: string;
  readonly setProviderCheck: (value: "button" | "dialog" | null) => void;
  readonly checkProviderUpdates: (options?: { readonly quiet?: boolean }) => Promise<unknown>;
  readonly runEverything: () => Promise<void>;
  readonly baseAction: () => Promise<void>;
}) {
  const [runRequest, setRunRequest] = useState(0);
  const refreshHost = useRefreshHostUpdateTarget();
  const hostCheckNotice = hostReleaseCheckFailureNotice(useHostReleaseCheck(), input.messages);
  const startedRunRequest = useRef(0);
  const startRequestedRun = useEffectEvent(() => {
    if (input.runsEverything) void input.runEverything();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the one-press run once the provider re-check has rendered fresh update rows.
  useEffect(() => {
    if (runRequest === startedRunRequest.current) return;
    startedRunRequest.current = runRequest;
    startRequestedRun();
  }, [runRequest]);

  const tooltip = input.isIdleTooltip ? (hostCheckNotice ?? input.baseTooltip) : input.baseTooltip;

  const onAction = async () => {
    if (input.isInteractionDisabled) return;
    refreshHost();
    if (input.runsEverything && input.isSourceUpdate) {
      input.setProviderCheck("button");
      void input.checkProviderUpdates({ quiet: true }).finally(() => {
        input.setProviderCheck(null);
        setRunRequest((request) => request + 1);
      });
      return;
    }
    await input.baseAction();
  };

  return { tooltip, onAction };
}
