/**
 * The `rpc.aggregate` span labels of the fork's add-on RPCs, spread into `RPC_AGGREGATES`.
 * Each entry is tagged with the add-on that owns it.
 *
 * @module observability/forkRpcAggregates
 */
// fork-addons:begin
import {
  EXISTING_CHECKOUT_WS_METHODS, // Fork add-on(existing-checkout)
  EXTERNAL_SESSIONS_WS_METHODS, // Fork add-on(other-agents)
  FORK_HEALTH_WS_METHODS, // Fork add-on(thread-retention)
  HERMES_SESSIONS_WS_METHODS, // Fork add-on(hermes)
  HOST_BACKUPS_WS_METHODS, // Fork add-on(host-backups)
  MAINTENANCE_QUEUE_WS_METHODS, // Fork add-on(maintenance-queue)
  SAVE_TO_NOTES_WS_METHODS, // Fork add-on(save-to-notes)
  SESSION_SEARCH_WS_METHODS, // Fork add-on(session-search)
  THREAD_EXPORT_WS_METHODS, // Fork add-on(thread-export)
  THREAD_RETENTION_WS_METHODS, // Fork add-on(thread-retention)
} from "@t3tools/contracts/forkExports";
import { WS_METHODS } from "@t3tools/contracts/rpc"; // Fork add-on(session-details)

const label = <const M extends Record<string, string>, const A extends string>(
  methods: M,
  aggregate: A,
) =>
  Object.fromEntries(Object.values(methods).map((method) => [method, aggregate])) as Record<
    M[keyof M],
    A
  >;

export const FORK_RPC_AGGREGATES = {
  [WS_METHODS.sessionInsightsGet]: "provider", // Fork add-on(session-details)
  ...label(EXTERNAL_SESSIONS_WS_METHODS, "externalSessions"), // Fork add-on(other-agents)
  ...label(SESSION_SEARCH_WS_METHODS, "sessionSearch"), // Fork add-on(session-search)
  ...label(THREAD_EXPORT_WS_METHODS, "threadExport"), // Fork add-on(thread-export)
  ...label(SAVE_TO_NOTES_WS_METHODS, "saveToNotes"), // Fork add-on(save-to-notes)
  ...label(HERMES_SESSIONS_WS_METHODS, "hermesSessions"), // Fork add-on(hermes)
  ...label(MAINTENANCE_QUEUE_WS_METHODS, "maintenanceQueue"), // Fork add-on(maintenance-queue)
  ...label(HOST_BACKUPS_WS_METHODS, "hostBackups"), // Fork add-on(host-backups)
  ...label(EXISTING_CHECKOUT_WS_METHODS, "existingCheckout"), // Fork add-on(existing-checkout)
  ...label(THREAD_RETENTION_WS_METHODS, "threadRetention"), // Fork add-on(thread-retention)
  ...label(FORK_HEALTH_WS_METHODS, "forkHealth"), // Fork add-on(thread-retention)
};
// fork-addons:end
