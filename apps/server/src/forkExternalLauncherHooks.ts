/**
 * Fork add-on(serve-efficiency): longer discovery cache TTLs for external editor scans
 * (15m) and remote open target probes (10m) to avoid 60s rescan churn.
 */
export const FORK_EDITOR_DISCOVERY_CACHE_TTL = "15 minutes" as const;
export const FORK_REMOTE_OPEN_TARGETS_CACHE_TTL = "10 minutes" as const;
