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
  describeUpdateEverything,
  runUpdateEverything,
  type UpdateEverythingMachine,
} from "./updateEverything.logic";

export { queuedMachineProviderFailure } from "~/maintenance-queue/useQueuedUpdate";

type ReportLocalUpdateError = (title: string, description: string) => void;

/** Collects fork host-release targets, builds the update view, and coordinates host build retries. */
export function useForkUpdateEverything(input: {
  readonly machines: ReadonlyArray<UpdateEverythingMachine>;
  readonly channelSwitch: ChannelSwitchRelease | undefined;
  readonly localUpdateVersion: string | null;
  /** Accepted for parity with upstream; the staged host build is the target, not the registry. */
  readonly lookUpNewest: boolean;
  readonly providerMachines: Parameters<typeof describeUpdateEverything>[0]["providerMachines"];
  readonly resolve: MessageResolver;
}) {
  void input.lookUpNewest;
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
        input.localUpdateVersion !== null,
      );

  const isRetryOnly = (serverCount: number, providerMachineCount: number) =>
    retryBuild && serverCount === 0 && providerMachineCount === 0;

  // Track-only hosts save a setting and restart nothing, so they are neither listed nor counted.
  const moving = targets.filter((server) => server.trackOnly !== true);
  const baseView = describeUpdateEverything(
    {
      localVersion: input.localUpdateVersion,
      localMachines: input.machines.filter((machine) => machine.hostedByThisApp),
      servers: moving,
      skipped,
      following,
      providerMachines: input.providerMachines,
    },
    input.resolve,
  );
  const view = {
    ...baseView,
    hasUpdates: targets.length > 0 || input.providerMachines.length > 0 || retryBuild,
    summary: isRetryOnly(targets.length, input.providerMachines.length)
      ? input.resolve(msg("Rebuild and update the fork hosts"))
      : baseView.summary,
  };

  return {
    targets,
    moving,
    hasRefusal,
    view,
    updateServer,
    runWithHostRetry: async (
      serverCount: number,
      providerMachineCount: number,
      reportLocalError: ReportLocalUpdateError,
      execute: (runUpdate: typeof runUpdateEverything) => Promise<void>,
    ): Promise<void> => {
      if (isRetryOnly(serverCount, providerMachineCount)) {
        return retryHostBuild(toastHostBuildError, input.resolve);
      }
      const pending = retryBuild ? retryHostBuild(reportLocalError, input.resolve) : null;
      await execute(async (args) => {
        const outcome = await runUpdateEverything(args);
        await pending;
        return outcome;
      });
    },
  };
}
