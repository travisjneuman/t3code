/**
 * The fork's WebSocket RPCs, spread into upstream's `WsRpcGroup` with one line.
 * Fork add-on; see docs/internals/fork-add-ons.md.
 */
// fork-addons:begin
import * as Rpc from "effect/rpc/Rpc"; // Fork add-on(session-details)
import * as Schema from "effect/Schema"; // Fork add-on(session-details)
import { EnvironmentAuthorizationError } from "./auth.ts"; // Fork add-on(session-details)
import { ExistingCheckoutRpcs } from "./existingCheckout.ts"; // Fork add-on(existing-checkout)
import { ExternalSessionsRpcs } from "./externalSessions.ts"; // Fork add-on(other-agents)
import { ForkHealthRpcs } from "./forkHealth.ts"; // Fork add-on(thread-retention)
import { HermesSessionsRpcs } from "./hermesSessions.ts"; // Fork add-on(hermes)
import { HostBackupsRpcs } from "./hostBackups.ts"; // Fork add-on(host-backups)
import { MaintenanceQueueRpcs } from "./maintenanceQueue.ts"; // Fork add-on(maintenance-queue)
import { SaveToNotesRpcs } from "./saveToNotes.ts"; // Fork add-on(save-to-notes)
import { SessionInsights, SessionInsightsError, SessionInsightsInput } from "./sessionInsights.ts"; // Fork add-on(session-details)
import { SessionSearchRpc } from "./sessionSearch.ts"; // Fork add-on(session-search)
import { ThreadExportRpc } from "./threadExport.ts"; // Fork add-on(thread-export)
import { ThreadRetentionRpcs } from "./threadRetention.ts"; // Fork add-on(thread-retention)

export const FORK_WS_METHODS = {
  sessionInsightsGet: "sessionInsights.get", // Fork add-on(session-details)
} as const;

const WsSessionInsightsGetRpc = Rpc.make(FORK_WS_METHODS.sessionInsightsGet, {
  payload: SessionInsightsInput,
  success: SessionInsights,
  error: Schema.Union([SessionInsightsError, EnvironmentAuthorizationError]),
});

export const FORK_WS_RPCS = [
  WsSessionInsightsGetRpc, // Fork add-on(session-details)
  ...ExternalSessionsRpcs, // Fork add-on(other-agents)
  SessionSearchRpc, // Fork add-on(session-search)
  ThreadExportRpc, // Fork add-on(thread-export)
  ...SaveToNotesRpcs, // Fork add-on(save-to-notes)
  ...HermesSessionsRpcs, // Fork add-on(hermes)
  ...MaintenanceQueueRpcs, // Fork add-on(maintenance-queue)
  ...HostBackupsRpcs, // Fork add-on(host-backups)
  ...ExistingCheckoutRpcs, // Fork add-on(existing-checkout)
  ...ThreadRetentionRpcs, // Fork add-on(thread-retention)
  ...ForkHealthRpcs, // Fork add-on(thread-retention)
] as const;
// fork-addons:end
