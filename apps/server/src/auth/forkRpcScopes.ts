/**
 * Scopes for the fork's add-on RPCs, spread into `RPC_REQUIRED_SCOPES` with one line.
 *
 * @module auth/forkRpcScopes
 */
// fork-addons:begin
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth"; // Fork add-on(session-details,session-search,thread-export)
import {
  EXISTING_CHECKOUT_RPC_SCOPES, // Fork add-on(existing-checkout)
  EXTERNAL_SESSIONS_RPC_SCOPES, // Fork add-on(other-agents)
  FORK_HEALTH_RPC_SCOPES, // Fork add-on(thread-retention)
  HERMES_SESSIONS_RPC_SCOPES, // Fork add-on(hermes)
  HOST_BACKUPS_RPC_SCOPES, // Fork add-on(host-backups)
  MAINTENANCE_QUEUE_RPC_SCOPES, // Fork add-on(maintenance-queue)
  SAVE_TO_NOTES_RPC_SCOPES, // Fork add-on(save-to-notes)
  SESSION_SEARCH_WS_METHODS, // Fork add-on(session-search)
  THREAD_EXPORT_WS_METHODS, // Fork add-on(thread-export)
  THREAD_RETENTION_RPC_SCOPES, // Fork add-on(thread-retention)
} from "@t3tools/contracts/forkExports";
import { WS_METHODS } from "@t3tools/contracts/rpc"; // Fork add-on(session-details)

export const FORK_RPC_REQUIRED_SCOPES = {
  [WS_METHODS.sessionInsightsGet]: AuthOrchestrationReadScope, // Fork add-on(session-details)
  ...EXTERNAL_SESSIONS_RPC_SCOPES, // Fork add-on(other-agents)
  [SESSION_SEARCH_WS_METHODS.search]: AuthOrchestrationReadScope, // Fork add-on(session-search)
  [THREAD_EXPORT_WS_METHODS.export]: AuthOrchestrationReadScope, // Fork add-on(thread-export)
  ...SAVE_TO_NOTES_RPC_SCOPES, // Fork add-on(save-to-notes)
  ...HERMES_SESSIONS_RPC_SCOPES, // Fork add-on(hermes)
  ...MAINTENANCE_QUEUE_RPC_SCOPES, // Fork add-on(maintenance-queue)
  ...HOST_BACKUPS_RPC_SCOPES, // Fork add-on(host-backups)
  ...EXISTING_CHECKOUT_RPC_SCOPES, // Fork add-on(existing-checkout)
  ...THREAD_RETENTION_RPC_SCOPES, // Fork add-on(thread-retention)
  ...FORK_HEALTH_RPC_SCOPES, // Fork add-on(thread-retention)
} as const;
// fork-addons:end
