/**
 * Fork add-on(provider-runtime-updates): Antigravity runs a managed runtime that T3 Code
 * downloads itself. Its version advisory covers updating an installed one; Settings and Update
 * everything decide here whether a missing, damaged or unadvised one needs installing.
 */
import { canUpdateProvider } from "@t3tools/client-runtime/provider-update";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";

const ACTIVE_PHASES: ReadonlySet<ProviderInstallState["phase"]> = new Set([
  "downloading",
  "extracting",
  "verifying",
]);
export const TERMINAL_INSTALL_PHASES: ReadonlySet<ProviderInstallState["phase"]> = new Set([
  "succeeded",
  "failed",
  "cancelled",
]);

export function isRuntimeInstallActive(
  install: Pick<ProviderInstallState, "phase"> | null,
): boolean {
  return install !== null && ACTIVE_PHASES.has(install.phase);
}

function customBinaryPath(instance: ProviderInstanceConfig): boolean {
  const config = instance.config;
  if (typeof config !== "object" || config === null) return false;
  const binaryPath = (config as Record<string, unknown>).binaryPath;
  return typeof binaryPath === "string" && binaryPath.trim().length > 0;
}

/** The managed runtime is behind the published one, or missing or unusable on an enabled instance. */
export function runtimeNeedsInstall(found: {
  readonly instance: ProviderInstanceConfig;
  readonly live: ServerProvider | undefined;
  readonly install: Pick<ProviderInstallState, "phase" | "version" | "installedVersion"> | null;
}): boolean {
  const { instance, live, install } = found;
  if (!live?.setup?.canInstall || install === null) return false;
  // The provider's own update already replaces the runtime.
  if (canUpdateProvider(live)) return false;
  if (ACTIVE_PHASES.has(install.phase) || customBinaryPath(instance)) return false;
  if (install.installedVersion !== null) {
    return install.version !== null && install.version !== install.installedVersion;
  }
  // A legacy (pre-CLI) or damaged runtime still reads as installed but resolves to no version
  // with a failed phase; installing replaces it.
  return resolveProviderInstanceEnabled(instance) && (!live.installed || install.phase === "failed");
}
