// oxlint-disable effecttsgo/node-builtin-import -- read synchronously by the preflight subprocess.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { missingDatabaseError } from "../persistence/databaseMigrationHead.ts";
import {
  checkForkMigrationHistory,
  FORK_MIGRATION_HEAD,
  FORK_MIGRATIONS_TABLE,
  type ForkMigrationRow,
} from "../persistence/ForkMigrations.ts";
import { BUILD_MIGRATION_HEAD } from "../persistence/Migrations.ts";

// Long enough for a busy server writing WAL pages; preflight stays strictly read-only.
const READ_BUSY_TIMEOUT_MS = 2_000;
const UPSTREAM_MIGRATIONS_TABLE = "effect_sql_migrations";
const FIRST_V2_MIGRATION_ID = 55;

type ExistingDatabaseResolution =
  | { readonly kind: "exists"; readonly path: string; readonly importedFromV1: boolean }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly reason: string };

/** `untilRestart` as in `ServicePreflightResult`: false when a read failed, so a retry can pass. */
interface LedgerProblem {
  readonly reason: string;
  readonly untilRestart: boolean;
}

type LedgerReadResult =
  | { readonly kind: "ok"; readonly forkRecorded: ReadonlyArray<ForkMigrationRow> }
  | ({ readonly kind: "blocked" } & LedgerProblem);

/**
 * Resolves the live SQLite database that startup will open or import, distinguishing an existing
 * database from a truly fresh install while failing closed on broken links, orphaned WALs, or
 * unreadable paths.
 */
function resolveExistingDatabase(
  databasePath: string,
  importedFromV1 = false,
): ExistingDatabaseResolution {
  let entry: NodeFS.Stats | undefined;
  try {
    entry = NodeFS.lstatSync(databasePath, { throwIfNoEntry: false });
  } catch {
    return {
      kind: "error",
      reason: `Could not inspect ${databasePath} to confirm its migration state.`,
    };
  }
  if (entry !== undefined) {
    if (entry.isSymbolicLink()) {
      let target: NodeFS.Stats | undefined;
      try {
        target = NodeFS.statSync(databasePath, { throwIfNoEntry: false });
      } catch {
        return {
          kind: "error",
          reason: `Could not inspect ${databasePath} to confirm its migration state.`,
        };
      }
      if (target === undefined) {
        const missing = missingDatabaseError(databasePath);
        return {
          kind: "error",
          reason:
            missing?.message ?? `The database link at ${databasePath} points to a missing file.`,
        };
      }
    }
    return { kind: "exists", path: databasePath, importedFromV1 };
  }
  const missing = missingDatabaseError(databasePath);
  if (missing !== undefined) {
    return { kind: "error", reason: missing.message };
  }
  if (!importedFromV1 && NodePath.basename(databasePath) === "statev2.sqlite") {
    return resolveExistingDatabase(
      NodePath.join(NodePath.dirname(databasePath), "state.sqlite"),
      true,
    );
  }
  return { kind: "missing" };
}

// Check raw rows before coercion or Map deduplication can hide malformed values
// or duplicate V2 IDs. Preserve legacy and preview histories through ID 54.
function validateUpstreamLedger(
  db: NodeSqlite.DatabaseSync,
  version: string,
): LedgerProblem | undefined {
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(UPSTREAM_MIGRATIONS_TABLE);
    if (hasTable === undefined) return undefined;

    const rows = db
      .prepare(
        `SELECT migration_id, name, typeof(migration_id) AS id_type, typeof(name) AS name_type FROM ${UPSTREAM_MIGRATIONS_TABLE} ORDER BY migration_id`,
      )
      .all();
    const seenV2Ids = new Set<number>();
    for (const row of rows) {
      if (
        row.id_type !== "integer" ||
        typeof row.migration_id !== "number" ||
        !Number.isSafeInteger(row.migration_id) ||
        row.migration_id <= 0 ||
        row.name_type !== "text" ||
        typeof row.name !== "string"
      ) {
        return {
          reason: `This database's upstream migration ledger (${UPSTREAM_MIGRATIONS_TABLE}) contains an invalid entry and cannot be verified for t3@${version}. Start the build that wrote it or repair the migration history before switching builds.`,
          untilRestart: true,
        };
      }
      if (row.migration_id >= FIRST_V2_MIGRATION_ID) {
        if (seenV2Ids.has(row.migration_id)) {
          return {
            reason: `This database's migration history (${UPSTREAM_MIGRATIONS_TABLE}) has a duplicate entry for ${row.migration_id}_${row.name}. Start the build that wrote it or repair the migration history before switching builds.`,
            untilRestart: true,
          };
        }
        seenV2Ids.add(row.migration_id);
      }
    }
    return undefined;
  } catch {
    return {
      reason: `Could not read this database's upstream migration ledger (${UPSTREAM_MIGRATIONS_TABLE}) to confirm t3@${version} supports it.`,
      untilRestart: false,
    };
  }
}

/**
 * Reads recorded fork migrations and validates raw `effect_sql_migrations` rows (when present) on
 * a single read-only SQLite handle. Returns `forkRecorded: []` when `fork_sql_migrations` has not
 * been created yet, and `blocked` when the database or either ledger cannot be read or validated
 * cleanly.
 */
function readAndValidateLedgers(databasePath: string, version: string): LedgerReadResult {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, {
      readOnly: true,
      timeout: READ_BUSY_TIMEOUT_MS,
    });
  } catch {
    return {
      kind: "blocked",
      untilRestart: false,
      reason: `Could not read this database's fork migration ledger (${FORK_MIGRATIONS_TABLE}) to confirm t3@${version} supports it.`,
    };
  }
  try {
    const forkRecorded: Array<ForkMigrationRow> = [];
    const hasForkTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(FORK_MIGRATIONS_TABLE);
    if (hasForkTable !== undefined) {
      const rows = db
        .prepare(
          `SELECT migration_id, name, typeof(migration_id) AS id_type, typeof(name) AS name_type FROM ${FORK_MIGRATIONS_TABLE} ORDER BY migration_id`,
        )
        .all();
      for (const row of rows) {
        if (
          row.id_type !== "integer" ||
          typeof row.migration_id !== "number" ||
          !Number.isSafeInteger(row.migration_id) ||
          row.name_type !== "text" ||
          typeof row.name !== "string"
        ) {
          return {
            kind: "blocked",
            untilRestart: true,
            reason: `Could not read this database's fork migration ledger (${FORK_MIGRATIONS_TABLE}) to confirm t3@${version} supports it.`,
          };
        }
        forkRecorded.push({ id: row.migration_id, name: row.name });
      }
    }

    const upstreamBlocked = validateUpstreamLedger(db, version);
    if (upstreamBlocked !== undefined) {
      return { kind: "blocked", ...upstreamBlocked };
    }

    return { kind: "ok", forkRecorded };
  } catch {
    return {
      kind: "blocked",
      untilRestart: false,
      reason: `Could not read this database's fork migration ledger (${FORK_MIGRATIONS_TABLE}) to confirm t3@${version} supports it.`,
    };
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

// Validate both ledgers on the same read-only handle. Direct service installs lack
// a database backup, so they must also reject migrations and preview reconciliation
// on existing databases.
export function checkForkServicePreflight(input: {
  readonly databasePath: string;
  readonly version: string;
  readonly upstreamLatest: number;
  readonly upstreamPreview: boolean;
  readonly rejectPendingMigrations?: boolean | undefined;
}): ({ readonly status: "blocked"; readonly version: string } & LedgerProblem) | undefined {
  const existing = resolveExistingDatabase(input.databasePath);
  if (existing.kind === "error") {
    return {
      status: "blocked",
      version: input.version,
      reason: existing.reason,
      untilRestart: false,
    };
  }

  let forkLatest = 0;
  if (existing.kind === "exists") {
    const ledgers = readAndValidateLedgers(existing.path, input.version);
    if (ledgers.kind === "blocked") {
      return {
        status: "blocked",
        version: input.version,
        reason: ledgers.reason,
        untilRestart: ledgers.untilRestart,
      };
    }
    const forkCheck = checkForkMigrationHistory(ledgers.forkRecorded);
    if (forkCheck.reason !== undefined) {
      return {
        status: "blocked",
        version: input.version,
        reason: forkCheck.reason,
        untilRestart: true,
      };
    }
    forkLatest = forkCheck.latest;
  }

  if (!Number.isSafeInteger(input.upstreamLatest) || input.upstreamLatest < 0) {
    return {
      status: "blocked",
      version: input.version,
      reason: `Could not verify this database's upstream migration head (${String(input.upstreamLatest)}) for t3@${input.version}.`,
      untilRestart: false,
    };
  }

  if (input.rejectPendingMigrations !== true) {
    return undefined;
  }

  // Truly fresh installs (no existing statev2.sqlite or state.sqlite) have no live data to protect.
  const hasExistingDatabase =
    existing.kind === "exists" || input.upstreamLatest > 0 || input.upstreamPreview;
  if (!hasExistingDatabase) {
    return undefined;
  }

  const pending: Array<string> = [];
  if (input.upstreamPreview) {
    pending.push("V2 preview migration reconciliation");
  }
  if (input.upstreamLatest < BUILD_MIGRATION_HEAD) {
    pending.push(`upstream migrations (${input.upstreamLatest} -> ${BUILD_MIGRATION_HEAD})`);
  }
  if (forkLatest < FORK_MIGRATION_HEAD) {
    pending.push(`fork migrations (${forkLatest} -> ${FORK_MIGRATION_HEAD})`);
  }
  if (pending.length === 0) {
    return undefined;
  }

  const databaseLabel =
    existing.kind === "exists" && existing.importedFromV1
      ? `${existing.path} (imported into ${input.databasePath})`
      : input.databasePath;
  return {
    status: "blocked",
    version: input.version,
    // The Update queue can still install this release, so clients must keep offering it.
    untilRestart: false,
    reason: [
      `Refusing direct service-install of t3@${input.version} over existing database ${databaseLabel} because it would run pending ${pending.join(" and ")} without a database backup.`,
      "Nothing was stopped or changed.",
      "If the current launcher protocol still accepts a queued update, activate the update through the normal Update queue instead (which backs up the database first).",
      "If a launcher protocol change and database migration land together, follow the manual paired recovery steps in docs/operations/fork-host-releases.md. Before switching, preserve the previous runtime, launcher and service state together with a fresh, consistent database backup.",
    ].join(" "),
  };
}
