/**
 * Fork helpers for ProviderSettingsPanel.tsx (provider mirroring, queued updates, removable providers).
 * Fork add-on: core (bridges all-environments-providers, maintenance-queue, and removable-providers).
 * @module forkProviderSettingsPanelHooks
 */
import type { AcpRegistryUrlAuthAction } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  type ProviderInstanceRow as ProviderInstanceRowModel,
  type ProviderInstanceSave,
  providerInstanceRemovalPrompt,
} from "@t3tools/client-runtime/provider-instance-settings";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { getMessages, useGT } from "gt-react";
import type { ReactNode } from "react";

import {
  ForkProviderMirrorSummary,
  mirroredRemovalNote,
  mirrorProjectOverride,
} from "../../fork-settings/ForkProviderSettingsHooks";
import { resetsOnProviderRemove } from "../../fork-settings/removableProviders";
import type {
  usePersistEnvironmentProviderInstanceMutation,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { useQueuedProviderUpdate } from "../../maintenance-queue/useQueuedUpdate";
import { serverEnvironment } from "../../state/server";
import { useProviderMirror } from "./AllEnvironmentsProviders";

export interface ForkProviderInstanceActions {
  readonly acceptUrlAuthentication: (
    instanceId: ProviderInstanceId,
    action: AcpRegistryUrlAuthAction,
  ) => void;
  readonly runProviderUpdate: (
    candidate: Pick<ServerProvider, "driver" | "instanceId">,
    targetVersion?: string,
  ) => Promise<void>;
  readonly updateInstance: (
    instanceId: ProviderInstanceId,
    previous: ProviderInstanceConfig,
    next: ProviderInstanceConfig,
  ) => Promise<ProviderInstanceSave>;
  readonly removeInstance: (row: ProviderInstanceRowModel) => Promise<void>;
  readonly writeProjectOverride: (
    instanceId: ProviderInstanceId,
    next: boolean | undefined,
  ) => void;
  readonly updateModelPreferences: (patch: ServerSettingsPatch) => Promise<boolean>;
}

async function confirmProviderInstanceRemoval(
  row: ProviderInstanceRowModel,
  alsoChanged: string,
): Promise<boolean> {
  const { question, consequence } = providerInstanceRemovalPrompt(row, await getMessages());
  const confirmed = await settlePromise(() =>
    ensureLocalApi().dialogs.confirm(`${question}\n${consequence}${alsoChanged}`, {
      variant: "destructive",
    }),
  );
  return confirmed._tag === "Success" && confirmed.value;
}

/** Wires All-environments mirroring and queued provider updates for EnvironmentProviderSettings. */
export function useForkProviderSettings<
  TRefreshArgs extends readonly unknown[],
  TRefreshResult,
>(input: {
  readonly environmentId: EnvironmentId;
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly serverProviders: readonly ServerProvider[];
  readonly updateSettings: ReturnType<typeof useUpdateEnvironmentSettings>;
  readonly persistProviderInstance: ReturnType<
    typeof usePersistEnvironmentProviderInstanceMutation
  >;
  readonly refreshServerProviders: (...args: TRefreshArgs) => TRefreshResult;
}) {
  const {
    environmentId,
    settings,
    serverProviders,
    updateSettings: rawUpdateSettings,
    persistProviderInstance: rawPersistProviderInstance,
    refreshServerProviders: rawRefreshServerProviders,
  } = input;
  const gt = useGT();
  const mirror = useProviderMirror(environmentId);
  const updateProvider = useQueuedProviderUpdate(serverEnvironment.updateProvider);

  const updateSettings: ReturnType<typeof useUpdateEnvironmentSettings> = (patch, options) => {
    if ("backgroundActivity" in patch && patch.backgroundActivity !== undefined) {
      mirror?.healthInterval(patch.backgroundActivity.overrides?.providerHealthRefreshInterval);
    }
    rawUpdateSettings(patch, options);
  };

  const persistProviderInstance: ReturnType<
    typeof usePersistEnvironmentProviderInstanceMutation
  > = async (mutation, patch) => {
    const result = await rawPersistProviderInstance(mutation, patch);
    if (mutation.operation === "remove" && result._tag !== "Failure") {
      const driver =
        settings.providerInstances?.[mutation.instanceId]?.driver ??
        serverProviders.find((candidate) => candidate.instanceId === mutation.instanceId)?.driver;
      if (driver !== undefined) mirror?.remove(mutation.instanceId, driver);
    }
    return result;
  };

  const refreshServerProviders = (...args: TRefreshArgs): TRefreshResult => {
    mirror?.refresh();
    return rawRefreshServerProviders(...args);
  };

  return {
    updateSettings,
    persistProviderInstance,
    refreshServerProviders,
    updateProvider,
    confirmRemoval: (row: ProviderInstanceRowModel): Promise<boolean> =>
      confirmProviderInstanceRemoval(row, mirroredRemovalNote(mirror, row, gt)),
    wrapActions: <T extends ForkProviderInstanceActions>(actions: T): T => ({
      ...actions,
      runProviderUpdate: (candidate, targetVersion) => {
        if (!targetVersion) mirror?.providerUpdate(candidate.instanceId, candidate.driver);
        return actions.runProviderUpdate(candidate, targetVersion);
      },
      updateInstance: (instanceId, previous, next) => {
        mirror?.instance(instanceId, previous, next);
        return actions.updateInstance(instanceId, previous, next);
      },
      writeProjectOverride: (instanceId, next) => {
        mirrorProjectOverride(mirror, settings, serverProviders, instanceId, next);
        actions.writeProjectOverride(instanceId, next);
      },
      updateModelPreferences: (patch) => {
        mirror?.modelPreferences(patch);
        return actions.updateModelPreferences(patch);
      },
    }),
    renderMirrorSummary: (
      openRow: Pick<ProviderInstanceRowModel, "instanceId" | "driver">,
      readOnly: boolean,
      onRunProviderUpdate: (
        candidate: Pick<ServerProvider, "driver" | "instanceId">,
      ) => Promise<void>,
    ): ReactNode => (
      <ForkProviderMirrorSummary
        mirror={mirror}
        openRow={openRow}
        serverProviders={serverProviders}
        readOnly={readOnly}
        onRunProviderUpdate={onRunProviderUpdate}
      />
    ),
  };
}

/** Computes reset vs. remove affordance for removable built-in provider instances. */
export function resolveForkProviderRemovalAction(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly explicitInstance: ProviderInstanceConfig | undefined;
  readonly isDefault: boolean;
  readonly removeInstance: (row: ProviderInstanceRowModel) => Promise<void>;
}): { readonly kind: "reset" | "remove"; readonly run: () => void } | undefined {
  if (input.isDefault && input.explicitInstance === undefined) return undefined;
  const resetsOnRemove = resetsOnProviderRemove(input.isDefault, input.driver);
  return {
    kind: resetsOnRemove ? "reset" : "remove",
    run: () =>
      void input.removeInstance({
        instanceId: input.instanceId,
        driver: input.driver,
        explicitInstance: input.explicitInstance,
        isDefault: resetsOnRemove,
      }),
  };
}
