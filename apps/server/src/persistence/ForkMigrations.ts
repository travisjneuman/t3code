/**
 * Fork add-on: fork migrations use their own `fork_sql_migrations` ledger, because upstream's
 * migrator skips every id at or below the highest recorded, so a fork id would mask a future
 * upstream one. Tables only, which upstream builds sharing `~/.t3` ignore.
 */
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import ForkMigration0001 from "./ForkMigrations/001_SessionInsightsReports.ts";
import ForkMigration0002 from "./ForkMigrations/002_SessionInsightsOutputs.ts";
import ForkMigration0003 from "./ForkMigrations/003_ProjectLinks.ts";
import ForkMigration0004 from "./ForkMigrations/003_TurnCacheStats.ts";
import { migrationManifest } from "./Migrations.ts";

/** Fork add-on(serve-efficiency): indexes for multi-GB receipt pruning and active thread scans. */
const ForkMigration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const receiptsTable = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'orchestration_command_receipts'
  `;
  if (receiptsTable.length > 0) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_fork_command_receipts_accepted_at
      ON orchestration_command_receipts(accepted_at)
    `;
  }
  const threadsTable = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
  `;
  if (threadsTable.length > 0) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_fork_threads_active_updated_at
      ON orchestration_v2_projection_threads(updated_at)
      WHERE deleted_at IS NULL
    `;
  }
});

export const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

/**
 * Key format `{id}_{name}`, as upstream's loader; ids are the fork's own sequence.
 * Keep every entry when an add-on is left out: the migrator skips ids below the highest run.
 */
const forkMigrationEntries = [
  [1, "SessionInsightsReports", ForkMigration0001], // Fork add-on(session-details)
  [2, "SessionInsightsOutputs", ForkMigration0002], // Fork add-on(session-details)
  [3, "ProjectLinks", ForkMigration0003], // Fork add-on(project-links)
  [4, "TurnCacheStats", ForkMigration0004], // Fork add-on(serve-efficiency)
  [5, "ServeEfficiencyIndexes", ForkMigration0005], // Fork add-on(serve-efficiency)
] as const;

const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);
export const FORK_MIGRATION_HEAD = Math.max(0, ...forkMigrationManifest.map(([id]) => id));
export type ForkMigrationRow = { readonly id: number; readonly name: string };

const forkManifestNames = new Map<number, string>(forkMigrationManifest);

/**
 * Validates recorded `fork_sql_migrations` rows against this build's fork migration manifest.
 * Allows any valid prefix (including empty) and rejects unknown, newer, duplicate, mismatched, or
 * skipped entries.
 */
export function checkForkMigrationHistory(
  recorded: ReadonlyArray<ForkMigrationRow>,
):
  | { readonly reason: string; readonly latest?: undefined }
  | { readonly reason?: undefined; readonly latest: number } {
  const seen = new Map<number, string>();
  let latest = 0;
  for (const row of recorded) {
    if (!Number.isSafeInteger(row.id) || row.id <= 0 || !forkManifestNames.has(row.id)) {
      return {
        reason: `This T3 Code build does not support fork database migration ${row.id}_${row.name}. Its latest fork migration is ${FORK_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
      };
    }
    if (seen.has(row.id)) {
      return {
        reason: `This database's fork migration history has a duplicate entry for ${row.id}_${row.name}. Start the build that wrote it or repair the migration history before switching builds.`,
      };
    }
    seen.set(row.id, row.name);
    if (row.id > latest) latest = row.id;
  }
  for (const [id, name] of forkMigrationManifest) {
    if (id > latest) continue;
    const actual = seen.get(id);
    if (actual !== name) {
      return {
        reason: `This database's fork migration history would skip or mismatch ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { latest };
}

/** Every migration this source runs, by ledger; fresh Mac desktop builds stamp it into the app. */
export const databaseMigrationManifest = {
  upstream: migrationManifest,
  fork: forkMigrationManifest,
};

const loader = Migrator.fromRecord(
  Object.fromEntries(
    forkMigrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
  ),
);

const run = Migrator.make({});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* () {
  const executed = yield* run({ loader, table: FORK_MIGRATIONS_TABLE });
  if (executed.length > 0) {
    yield* Effect.log("Fork migrations ran successfully").pipe(
      Effect.annotateLogs({ migrations: executed.map(([id, name]) => `${id}_${name}`) }),
    );
  }
  return executed;
});
