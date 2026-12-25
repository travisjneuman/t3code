import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { ProviderMirrorProvider } from "../components/settings/AllEnvironmentsProviders"; // Fork add-on(all-environments-providers)
import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
} from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope, connectedEnvironments, configPending } = useSettingsScope(); // Fork add-on(all-environments-providers)
  const gt = useGT();
  if (!environment && configPending) {
    return (
      <SettingsPageContainer>
        <SettingsLoadingNotice />
      </SettingsPageContainer>
    );
  }
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to set up its providers.`
          : gt`Connect an environment to set up its providers.`}
      </p>
    );
  }
  // Fork add-on(all-environments-providers): without one selected machine, the lead mirrors to the rest.
  const projectIdsOn = (environmentId: EnvironmentId) =>
    // Fork add-on(all-environments-providers)
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members
          .filter((member) => member.environmentId === environmentId)
          .map((member) => member.id)
      : [];
  const mirrorTargets = // Fork add-on(all-environments-providers)
    scope.kind === "environment" // Fork add-on(all-environments-providers)
      ? [] // Fork add-on(all-environments-providers)
      : connectedEnvironments // Fork add-on(all-environments-providers)
          .filter((candidate) => candidate.environmentId !== environment.environmentId) // Fork add-on(all-environments-providers)
          .map(({ environmentId, label }) => ({
            environmentId,
            label,
            projectIds: projectIdsOn(environmentId),
          })); // Fork add-on(all-environments-providers)
  return (
    <ProviderMirrorProvider // Fork add-on(all-environments-providers)
      leadId={environment.environmentId} // Fork add-on(all-environments-providers)
      leadLabel={environment.label} // Fork add-on(all-environments-providers)
      targets={mirrorTargets} // Fork add-on(all-environments-providers)
    >
      <ProviderSettingsPanel
        environmentId={environment.environmentId}
        instanceId={target.instanceId}
        projectIds={projectIdsOn(environment.environmentId)} // Fork add-on(all-environments-providers)
      />
    </ProviderMirrorProvider> // Fork add-on(all-environments-providers)
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId; instanceId?: ProviderInstanceId | undefined } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));
    return {
      ...(environmentId ? { environmentId } : {}),
      // An explicit undefined stops an invalid raw id from surviving the router's search merge.
      instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
    };
  },
  component: SettingsProvidersRoute,
});
