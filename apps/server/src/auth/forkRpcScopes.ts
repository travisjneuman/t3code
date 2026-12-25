/**
 * Scopes for the fork's add-on RPCs, spread into `RPC_REQUIRED_SCOPES` with one line.
 *
 * @module auth/forkRpcScopes
 */
// fork-addons:begin
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth"; // Fork add-on(session-search,thread-export)
import {
  COMPARE_AGENTS_RPC_SCOPES, // Fork add-on(compare-agents)
  EXISTING_CHECKOUT_RPC_SCOPES, // Fork add-on(existing-checkout)
  EXTERNAL_SESSIONS_RPC_SCOPES, // Fork add-on(other-agents)
  HERMES_SESSIONS_RPC_SCOPES, // Fork add-on(hermes)
  HOST_BACKUPS_RPC_SCOPES, // Fork add-on(host-backups)
  MAINTENANCE_QUEUE_RPC_SCOPES, // Fork add-on(maintenance-queue)
  OPENBOT_SESSIONS_RPC_SCOPES, // Fork add-on(openbot)
  SAVE_TO_NOTES_RPC_SCOPES, // Fork add-on(save-to-notes)
  SESSION_SEARCH_WS_METHODS, // Fork add-on(session-search)
  THREAD_EXPORT_WS_METHODS, // Fork add-on(thread-export)
  THREAD_RETENTION_RPC_SCOPES, // Fork add-on(thread-retention)
} from "@t3tools/contracts/forkExports";

export const FORK_RPC_REQUIRED_SCOPES = {
  ...EXTERNAL_SESSIONS_RPC_SCOPES, // Fork add-on(other-agents)
  [SESSION_SEARCH_WS_METHODS.search]: AuthOrchestrationReadScope, // Fork add-on(session-search)
  [THREAD_EXPORT_WS_METHODS.export]: AuthOrchestrationReadScope, // Fork add-on(thread-export)
  ...SAVE_TO_NOTES_RPC_SCOPES, // Fork add-on(save-to-notes)
  ...COMPARE_AGENTS_RPC_SCOPES, // Fork add-on(compare-agents)
  ...HERMES_SESSIONS_RPC_SCOPES, // Fork add-on(hermes)
  ...OPENBOT_SESSIONS_RPC_SCOPES, // Fork add-on(openbot)
  ...MAINTENANCE_QUEUE_RPC_SCOPES, // Fork add-on(maintenance-queue)
  ...HOST_BACKUPS_RPC_SCOPES, // Fork add-on(host-backups)
  ...EXISTING_CHECKOUT_RPC_SCOPES, // Fork add-on(existing-checkout)
  ...THREAD_RETENTION_RPC_SCOPES, // Fork add-on(thread-retention)
} as const;
// fork-addons:end
