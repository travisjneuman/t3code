/**
 * Fork helpers for ProviderInstanceDetail.tsx (Hermes instance settings and model preferences note).
 * Fork add-on: core (bridges hermes and all-environments-providers).
 */
import { providerModelsForDisplay } from "@t3tools/client-runtime/provider-models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { lazy, Suspense, type ReactNode } from "react";

import { ModelPreferencesScopeNote } from "./AllEnvironmentsProviders";

const LazyHermesInstanceSettings = lazy(() =>
  import("../../hermes/HermesSettingsSection").then((module) => ({
    default: module.HermesInstanceSettings,
  })),
);

export interface ForkProviderInstanceModelsProps {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly hasDriverOption: boolean;
  readonly provider: ServerProvider | undefined;
  readonly customModels: ReadonlyArray<CustomModelDefinition>;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels: ReadonlyArray<string>,
  ) => Promise<boolean>;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly children: ReactNode;
}

/** Renders Hermes's dedicated models section when active and appends the multi-environment note. */
export function ForkProviderInstanceModelsSlot({
  environmentId,
  instanceId,
  instance,
  hasDriverOption,
  provider,
  customModels,
  onUpdate,
  hiddenModels,
  onHiddenModelsChange,
  readOnly,
  canWriteSettings,
  children,
}: ForkProviderInstanceModelsProps) {
  return (
    <>
      {instance.driver === "hermes" ? (
        <Suspense fallback={null}>
          <LazyHermesInstanceSettings
            environmentId={environmentId}
            instanceId={instanceId}
            instance={instance}
            models={providerModelsForDisplay(provider?.models, customModels)}
            onUpdate={onUpdate}
            hiddenModels={hiddenModels}
            onHiddenModelsChange={onHiddenModelsChange}
            readOnly={readOnly}
            canWritePreferences={canWriteSettings}
          />
        </Suspense>
      ) : (
        children
      )}
      {hasDriverOption ? <ModelPreferencesScopeNote environmentId={environmentId} /> : null}
    </>
  );
}
