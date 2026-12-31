/**
 * Fork helpers for ProviderSettingsPanel.tsx (All environments provider mirroring).
 * Fork add-on: all-environments-providers.
 *
 * @module ForkProviderSettingsHooks
 */
import type { ProviderInstanceRow } from "@t3tools/client-runtime/provider-instance-settings";
import { canUpdateProvider, isProviderUpdateActive } from "@t3tools/client-runtime/provider-update";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { useGT } from "gt-react";

import {
  AllEnvironmentsProviderSummary,
  ProviderMirrorProvider,
  type ProviderMirror,
} from "../components/settings/AllEnvironmentsProviders";
import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

/** Names the other environments a confirmed removal or reset also changes. */
export function mirroredRemovalNote(
  mirror: ProviderMirror | null,
  row: ProviderInstanceRow,
  gt: ReturnType<typeof useGT>,
): string {
  const labels = mirror?.labelsWith(row.instanceId, row.driver);
  if (!labels || labels.length === 0) return "";
  const environments = labels.join(", ");
  const sentence = row.isDefault
    ? gt`It will also be reset on ${{ environments }}.`
    : gt`It will also be removed from ${{ environments }}.`;
  return ` ${sentence}`;
}

export function mirrorProjectOverride(
  mirror: ProviderMirror | null,
  settings: Pick<ServerSettings, "providerInstances">,
  serverProviders: readonly ServerProvider[],
  instanceId: ProviderInstanceId,
  next: boolean | undefined,
): void {
  if (!mirror) return;
  const driver =
    settings.providerInstances?.[instanceId]?.driver ??
    serverProviders.find((provider) => provider.instanceId === instanceId)?.driver;
  if (driver) mirror.projectOverride(instanceId, driver, next);
}

/** Renders the All environments summary banner and wires the lead's mirrored update trigger. */
export function ForkProviderMirrorSummary({
  mirror,
  openRow,
  serverProviders,
  readOnly,
  onRunProviderUpdate,
}: {
  readonly mirror: ProviderMirror | null;
  readonly openRow: Pick<ProviderInstanceRow, "instanceId" | "driver">;
  readonly serverProviders: readonly ServerProvider[];
  readonly readOnly: boolean;
  readonly onRunProviderUpdate: (
    candidate: Pick<ServerProvider, "driver" | "instanceId">,
  ) => Promise<void>;
}) {
  if (!mirror) return null;
  const live = serverProviders.find((provider) => provider.instanceId === openRow.instanceId);
  const onUpdateLead =
    live && canUpdateProvider(live) && !isProviderUpdateActive(live)
      ? () => void onRunProviderUpdate(live)
      : undefined;
  return (
    <AllEnvironmentsProviderSummary
      mirror={mirror}
      instanceId={openRow.instanceId}
      driver={openRow.driver}
      readOnly={readOnly}
      onUpdateLead={onUpdateLead}
    />
  );
}

/** Wraps ProviderSettingsPanel with All-environments provider mirroring when no single machine is scoped. */
export function ForkSettingsProvidersPanel({
  environment,
  instanceId,
}: {
  readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
  readonly instanceId: ProviderInstanceId | undefined;
}) {
  const { scope, connectedEnvironments } = useSettingsScope();
  const projectIdsOn = (environmentId: EnvironmentId) =>
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members
          .filter((member) => member.environmentId === environmentId)
          .map((member) => member.id)
      : [];
  const mirrorTargets =
    scope.kind === "environment"
      ? []
      : connectedEnvironments
          .filter((candidate) => candidate.environmentId !== environment.environmentId)
          .map(({ environmentId, label }) => ({
            environmentId,
            label,
            projectIds: projectIdsOn(environmentId),
          }));
  return (
    <ProviderMirrorProvider
      leadId={environment.environmentId}
      leadLabel={environment.label}
      targets={mirrorTargets}
    >
      <ProviderSettingsPanel
        environmentId={environment.environmentId}
        instanceId={instanceId}
        projectIds={projectIdsOn(environment.environmentId)}
      />
    </ProviderMirrorProvider>
  );
}
