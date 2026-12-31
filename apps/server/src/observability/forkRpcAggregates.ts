/**
 * The `rpc.aggregate` span labels of the fork's add-on RPCs, spread into `RPC_AGGREGATES`.
 * Each entry is tagged with the add-on that owns it.
 *
 * @module observability/forkRpcAggregates
 */
// fork-addons:begin
import {
  EXTERNAL_SESSIONS_WS_METHODS, // Fork add-on(other-agents)
  HERMES_SESSIONS_WS_METHODS, // Fork add-on(hermes)
  SAVE_TO_NOTES_WS_METHODS, // Fork add-on(save-to-notes)
  SESSION_SEARCH_WS_METHODS, // Fork add-on(session-search)
  THREAD_EXPORT_WS_METHODS, // Fork add-on(thread-export)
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
};
// fork-addons:end
