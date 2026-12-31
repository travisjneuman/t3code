/**
 * Fork helpers for ProviderSetupSection.tsx (mirroring managed runtime installs across environments).
 * Fork add-on: all-environments-providers.
 * @module forkProviderSetupSectionHooks
 */
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { useProviderMirror } from "./AllEnvironmentsProviders";

/** Mirrors a successful managed runtime install to other connected environments in All-environments mode. */
export function useForkMirroredStartInstall<TArgs extends readonly unknown[], A, E>(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind | undefined,
  startInstall: (...args: TArgs) => Promise<AtomCommandResult<A, E>>,
): (...args: TArgs) => Promise<AtomCommandResult<A, E>> {
  const mirror = useProviderMirror(environmentId);
  return async (...args) => {
    const result = await startInstall(...args);
    if (result._tag === "Success" && driver !== undefined) {
      mirror?.runtimeInstall(instanceId, driver);
    }
    return result;
  };
}
