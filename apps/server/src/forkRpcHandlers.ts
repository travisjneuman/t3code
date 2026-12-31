/**
 * WebSocket handlers for the fork's add-on RPCs, so ws.ts spreads them in with one line.
 *
 * @module forkRpcHandlers
 */
import * as Effect from "effect/Effect";

// fork-addons:begin
import type { SessionInsightsInput } from "@t3tools/contracts/forkExports"; // Fork add-on(session-details)
import { WS_METHODS } from "@t3tools/contracts/rpc"; // Fork add-on(session-details)
import * as ExistingCheckoutRpc from "./existing-checkout/ExistingCheckoutRpc.ts"; // Fork add-on(existing-checkout)
import * as ExternalSessionsRpc from "./external-sessions/ExternalSessionsRpc.ts"; // Fork add-on(other-agents)
import * as HermesSessionsRpc from "./hermes/HermesSessionsRpc.ts"; // Fork add-on(hermes)
import * as HostBackupsRpc from "./host-backups/HostBackupsRpc.ts"; // Fork add-on(host-backups)
import * as HostResourcesService from "./host-health/HostResourcesService.ts"; // Fork add-on(thread-retention)
import * as MaintenanceQueueRpc from "./maintenance-queue/MaintenanceQueueRpc.ts"; // Fork add-on(maintenance-queue)
import * as SaveToNotesRpc from "./save-to-notes/SaveToNotesRpc.ts"; // Fork add-on(save-to-notes)
import * as SessionInsights from "./sessionInsights/SessionInsights.ts"; // Fork add-on(session-details)
import * as SessionSearchRpc from "./session-search/SessionSearchRpc.ts"; // Fork add-on(session-search)
import * as ThreadExportRpc from "./thread-export/ThreadExportRpc.ts"; // Fork add-on(thread-export)
import * as ThreadRetentionRpc from "./thread-retention/ThreadRetentionRpc.ts"; // Fork add-on(thread-retention)

export const makeHandlers = Effect.gen(function* () {
  const sessionInsights = yield* SessionInsights.SessionInsights; // Fork add-on(session-details)
  return {
    [WS_METHODS.sessionInsightsGet]: (input: SessionInsightsInput) => sessionInsights.get(input), // Fork add-on(session-details)
    ...(yield* ExternalSessionsRpc.makeHandlers), // Fork add-on(other-agents)
    ...(yield* SessionSearchRpc.makeHandlers), // Fork add-on(session-search)
    ...(yield* ThreadExportRpc.makeHandlers), // Fork add-on(thread-export)
    ...(yield* SaveToNotesRpc.makeHandlers), // Fork add-on(save-to-notes)
    ...(yield* HermesSessionsRpc.makeHandlers), // Fork add-on(hermes)
    ...(yield* MaintenanceQueueRpc.makeHandlers), // Fork add-on(maintenance-queue)
    ...(yield* HostBackupsRpc.makeHandlers), // Fork add-on(host-backups)
    ...(yield* ExistingCheckoutRpc.makeHandlers), // Fork add-on(existing-checkout)
    ...(yield* ThreadRetentionRpc.makeHandlers), // Fork add-on(thread-retention)
    ...(yield* HostResourcesService.makeHandlers), // Fork add-on(thread-retention)
  };
});
// fork-addons:end
