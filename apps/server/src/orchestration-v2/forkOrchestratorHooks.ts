/**
 * Fork add-on(core): combines delegated completion notice formatting (`agent-instructions`)
 * and imported-history handoff origin (`other-agents`) for Orchestrator.ts.
 */
export { formatFairDelegatedCompletionNotice } from "../agent-instructions/fairCompletionNotice.ts";
export { handoffHistoryOrigin } from "../external-sessions/importedHistory.ts";
