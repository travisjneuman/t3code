/**
 * Fork helpers for updateEverything.logic.ts (host-releases & maintenance-queue).
 * Fork add-on: core (bridges host-releases and maintenance-queue).
 *
 * @module forkUpdateEverythingLogicHooks
 */
import { serverUpdateSkipReason } from "@t3tools/client-runtime/update-servers";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSelfUpdateCapability } from "@t3tools/contracts/environment";
import { msg } from "gt-react";

import { hostReleaseSourceOf, nonForkBulkSkipReason } from "~/host-release/hostReleaseSource";
import type { MessageResolver } from "~/i18n/messages";
import { resolveRuntimeVersionMismatch, resolveServerSelfUpdateCapability } from "~/versionSkew";
import type { SkippedMachine, UpdateEverythingMachine } from "./updateEverything.logic";

export type ForkFollowingMachines = ReadonlyArray<Pick<SkippedMachine, "environmentId" | "label">>;
export type ForkUpdateRowApp = "after-this-app";

/** Prechecks fork runtime version equality, skip reasons, and non-fork release-source exclusions. */
export function forkPrecheckServerUpdateTarget(
  machine: UpdateEverythingMachine,
  targetVersion: string,
  resolve: MessageResolver,
  skip: (reason: string) => void,
): {
  readonly config: NonNullable<UpdateEverythingMachine["serverConfig"]>;
  readonly selfUpdate: ServerSelfUpdateCapability;
} | null {
  const config = machine.serverConfig;
  if (
    config !== null &&
    resolveRuntimeVersionMismatch(config.environment, targetVersion) === null
  ) {
    return null;
  }
  const reason = serverUpdateSkipReason(machine, targetVersion, resolve);
  const selfUpdate = resolveServerSelfUpdateCapability(config);
  if (config === null || selfUpdate === null || reason !== null) {
    skip(reason ?? resolve(msg("not connected")));
    return null;
  }
  const sourceSkip = nonForkBulkSkipReason(hostReleaseSourceOf(config.environment));
  if (sourceSkip !== undefined) {
    skip(sourceSkip);
    return null;
  }
  return { config, selfUpdate };
}

/** Builds the Update Everything progress pill counting "This app" when included in the run. */
export function forkUpdateRunProgressPill(
  done: number,
  machineCount: number,
  local: unknown,
  resolve: MessageResolver,
) {
  const total = machineCount + (local === null ? 0 : 1);
  return {
    tone: "default" as const,
    label: resolve(msg`${{ done }} of ${{ total }} updated`),
    action: null,
  };
}

/** Registers hosts that follow after this app's update has staged their build. */
export function applyForkFollowingRows(
  following: ForkFollowingMachines | undefined,
  update: (
    environmentId: EnvironmentId | null,
    label: string,
    change: { readonly app: ForkUpdateRowApp },
  ) => void,
): void {
  for (const machine of following ?? []) {
    update(machine.environmentId, machine.label, { app: "after-this-app" });
  }
}
