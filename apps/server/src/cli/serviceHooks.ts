/**
 * Fork add-on(host-releases): service runtime version shim for `cli/service.ts`
 * so upstream `packageJson.version` references include the fork build suffix
 * without repeating inline edits across service commands.
 *
 * @module cli/serviceHooks
 */
import { SERVICE_RUNTIME_VERSION } from "../cloud/runtimeVersion.ts";

export const servicePackageJson = {
  version: SERVICE_RUNTIME_VERSION,
} as const;
