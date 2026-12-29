import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

// fork-addons:begin
import { HERMES_DRIVER } from "./hermes/hermesSessions"; // Fork add-on(hermes)

/** Drivers whose agents keep their own session store and work in their own folders, not the T3 project's. */
export const FORK_OWN_WORKSPACE_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  HERMES_DRIVER, // Fork add-on(hermes)
]);
// fork-addons:end
