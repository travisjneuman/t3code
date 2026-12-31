/**
 * Fork helpers for useUpdateEverything.ts (host-releases & maintenance-queue).
 * Fork add-on: core (bridges host-releases and maintenance-queue).
 * @module forkUseUpdateEverythingHooks
 */
import { msg } from "gt-react";

import {
  collectHostUpdateTargets,
  retryHostBuild,
  skippedAsFailed,
  toastHostBuildError,
  useHostReleaseCheck,
  useHostUpdateTarget,
} from "~/host-release/hostRelease";
import type { MessageResolver } from "~/i18n/messages";
import { useServerUpdate } from "../ServerUpdateAction";
import {
  type ChannelSwitchRelease,
  collectChannelSwitchTargets,
  type UpdateEverythingMachine,
} from "./updateEverything.logic";

export { queuedMachineProviderFailure } from "~/maintenance-queue/useQueuedUpdate";

type ReportLocalUpdateError = (title: string, description: string) => void;

type HostRetryRun =
  | { readonly retryOnly: Promise<void> }
  | { readonly pending: Promise<void> | null };

/** Collects fork host-release targets, wraps server updates, and coordinates host build retries. */
export function useForkUpdateEverything(input: {
  readonly machines: ReadonlyArray<UpdateEverythingMachine>;
  readonly channelSwitch: ChannelSwitchRelease | undefined;
  readonly localUpdatePending: boolean;
  readonly resolve: MessageResolver;
}) {
  const targetVersion = useHostUpdateTarget();
  const hostReleaseCheck = useHostReleaseCheck();
  const updateServer = skippedAsFailed(useServerUpdate());
  const { targets, skipped, hasRefusal, following, retryBuild } = input.channelSwitch
    ? {
        ...collectChannelSwitchTargets(input.machines, input.channelSwitch, input.resolve),
        hasRefusal: false,
        following: [],
        retryBuild: false,
      }
    : collectHostUpdateTargets(
        input.machines,
        targetVersion,
        hostReleaseCheck,
        input.resolve,
        input.localUpdatePending,
      );

  const isRetryOnly = (serverCount: number, providerMachineCount: number) =>
    retryBuild && serverCount === 0 && providerMachineCount === 0;

  return {
    targets,
    skipped,
    hasRefusal,
    following,
    updateServer,
    returnOverrides: (
      serverCount: number,
      providerMachineCount: number,
      defaultSummary: string,
    ) => ({
      hasUpdates: serverCount > 0 || providerMachineCount > 0 || retryBuild,
      summary: isRetryOnly(serverCount, providerMachineCount)
        ? input.resolve(msg("Rebuild and update the fork hosts"))
        : defaultSummary,
    }),
    startHostRetry: (
      serverCount: number,
      providerMachineCount: number,
      reportLocalError: ReportLocalUpdateError,
    ): HostRetryRun =>
      isRetryOnly(serverCount, providerMachineCount)
        ? { retryOnly: retryHostBuild(toastHostBuildError, input.resolve) }
        : { pending: retryBuild ? retryHostBuild(reportLocalError, input.resolve) : null },
  };
}
