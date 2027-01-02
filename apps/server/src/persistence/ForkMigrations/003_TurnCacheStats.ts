import * as Effect from "effect/Effect";

/**
 * Fork add-on(serve-efficiency): fork-only migration id 4 (retired no-op).
 * Kept in `fork_sql_migrations` so existing and fresh databases preserve a monotonic
 * migration ledger without creating unused tables or indexes.
 */
export default Effect.void;
