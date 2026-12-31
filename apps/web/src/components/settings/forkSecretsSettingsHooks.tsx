/**
 * Fork helpers for SecretsSettings.tsx (All-environments secret providers view).
 * Fork add-on: all-environments-secrets.
 * @module forkSecretsSettingsHooks
 */
import type { ReactNode } from "react";

import { AllEnvironmentsSecretProviders } from "../../secrets/AllEnvironmentsSecretProviders";
import { useSettingsScope } from "./SettingsScopeContext";

/** Returns the All-environments secret providers panel when scope is "all" with connected hosts, else null. */
export function useForkAllEnvironmentsSecretsView(): ReactNode {
  const { scope, connectedEnvironments } = useSettingsScope();
  return scope.kind === "all" && connectedEnvironments.length > 0 ? (
    <AllEnvironmentsSecretProviders connectedEnvironments={connectedEnvironments} />
  ) : null;
}
