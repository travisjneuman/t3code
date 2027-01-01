import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Fork add-on(serve-efficiency): fork-only migration id 4 (`fork_turn_cache_stats`,
 * `fork_harness_teleports`), safely ignored by upstream builds sharing the database.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_turn_cache_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      provider_turn_id TEXT,
      logical_input INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      prefix_bust_count INTEGER NOT NULL DEFAULT 0,
      auth_route TEXT NOT NULL DEFAULT 'unknown',
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_fork_turn_cache_stats_thread_created
    ON fork_turn_cache_stats (thread_id, created_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_fork_turn_cache_stats_run
    ON fork_turn_cache_stats (run_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_harness_teleports (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      target_harness TEXT NOT NULL,
      packet_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_fork_harness_teleports_thread_status
    ON fork_harness_teleports (thread_id, status, created_at DESC)
  `;
});
