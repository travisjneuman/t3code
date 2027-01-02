/**
 * Fork add-on(serve-efficiency): Codex-only running-event retention predicate and
 * 30-day auth/receipt retention pruning extracted from ProjectionMaintenance.ts.
 */
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

const AUTH_AND_RECEIPT_RETENTION = Duration.days(30);

/** Only Codex usage history reads historical running `run.updated` events. */
export const codexRunningPredicate = (sql: SqlClient.SqlClient) => sql`(
  (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.status') END) IS 'running'
  AND NOT (
    COALESCE(
      (CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.providerThreadId') END)
        IN (
          SELECT pt.provider_thread_id FROM orchestration_v2_projection_provider_threads AS pt
          WHERE pt.driver <> 'codex'
        ),
      0
    )
    OR (
      (CASE WHEN json_valid(metadata_json)
        THEN json_extract(metadata_json, '$.driver') END) IS NOT NULL
      AND (CASE WHEN json_valid(metadata_json)
        THEN json_extract(metadata_json, '$.driver') END) <> 'codex'
    )
    OR (
      NOT COALESCE(
        (CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.providerThreadId') END)
          IN (SELECT pt.provider_thread_id FROM orchestration_v2_projection_provider_threads AS pt),
        0
      )
      AND (CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.providerInstanceId') END)
        IN ('claudeAgent', 'opencode', 'antigravity', 'copilot', 'githubCopilot', 'cursor', 'pi', 'grok', 'muse', 'openbot', 'gemini')
    )
  )
)`;

/** Prune expired/revoked auth rows and command receipts older than 30 days. */
export const pruneExpiredAuthAndReceipts = Effect.fnUntraced(function* (input: {
  readonly sql: SqlClient.SqlClient;
  readonly now: DateTime.Utc;
  readonly offline: boolean;
  readonly receiptRowId: number;
  readonly pageSize: number;
  readonly purgeBatchSize: number;
  readonly betweenPages: Effect.Effect<void>;
  readonly readChanges: () => Effect.Effect<number, SqlError.SqlError>;
}) {
  const { sql, now, offline, receiptRowId, pageSize, purgeBatchSize, betweenPages, readChanges } =
    input;
  const retentionCutoffIso = DateTime.formatIso(
    DateTime.subtract(now, { milliseconds: Duration.toMillis(AUTH_AND_RECEIPT_RETENTION) }),
  );
  if (offline) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          DELETE FROM auth_sessions
          WHERE (revoked_at IS NOT NULL AND revoked_at < ${retentionCutoffIso})
            OR expires_at < ${retentionCutoffIso}
        `;
        yield* sql`
          DELETE FROM auth_pairing_links
          WHERE (revoked_at IS NOT NULL AND revoked_at < ${retentionCutoffIso})
            OR (consumed_at IS NOT NULL AND consumed_at < ${retentionCutoffIso})
            OR expires_at < ${retentionCutoffIso}
        `;
        if (receiptRowId <= 0) return 0;
        yield* sql`
          DELETE FROM orchestration_command_receipts
          WHERE rowid <= ${receiptRowId}
            AND accepted_at < ${retentionCutoffIso}
        `;
        return yield* readChanges();
      }),
    );
  }
  let deletedOldReceiptCount = 0;
  for (;;) {
    const expiredSessions = yield* sql<{ readonly session_id: string }>`
      SELECT session_id
      FROM auth_sessions
      WHERE (revoked_at IS NOT NULL AND revoked_at < ${retentionCutoffIso})
        OR expires_at < ${retentionCutoffIso}
      LIMIT ${purgeBatchSize}
    `.pipe(NodeSqliteClient.readOnly);
    if (expiredSessions.length === 0) break;
    const ids = expiredSessions.map((row) => row.session_id);
    yield* Effect.yieldNow;
    yield* sql`DELETE FROM auth_sessions WHERE session_id IN ${sql.in(ids)}`;
    yield* Effect.yieldNow;
    yield* betweenPages;
    if (expiredSessions.length < purgeBatchSize) break;
  }
  for (;;) {
    const expiredLinks = yield* sql<{ readonly id: string }>`
      SELECT id
      FROM auth_pairing_links
      WHERE (revoked_at IS NOT NULL AND revoked_at < ${retentionCutoffIso})
        OR (consumed_at IS NOT NULL AND consumed_at < ${retentionCutoffIso})
        OR expires_at < ${retentionCutoffIso}
      LIMIT ${purgeBatchSize}
    `.pipe(NodeSqliteClient.readOnly);
    if (expiredLinks.length === 0) break;
    const ids = expiredLinks.map((row) => row.id);
    yield* Effect.yieldNow;
    yield* sql`DELETE FROM auth_pairing_links WHERE id IN ${sql.in(ids)}`;
    yield* Effect.yieldNow;
    yield* betweenPages;
    if (expiredLinks.length < purgeBatchSize) break;
  }
  let cursor: { readonly acceptedAt: string; readonly rowId: number } | undefined;
  for (; receiptRowId > 0;) {
    const oldReceipts = yield* (
      cursor === undefined
        ? sql<{
            readonly row_id: number;
            readonly command_id: string;
            readonly accepted_at: string;
          }>`
            SELECT rowid AS row_id, command_id, accepted_at
            FROM orchestration_command_receipts
            WHERE accepted_at < ${retentionCutoffIso}
              AND rowid <= ${receiptRowId}
            ORDER BY accepted_at ASC, rowid ASC
            LIMIT ${pageSize}
          `
        : sql<{
            readonly row_id: number;
            readonly command_id: string;
            readonly accepted_at: string;
          }>`
            SELECT rowid AS row_id, command_id, accepted_at
            FROM orchestration_command_receipts
            WHERE accepted_at < ${retentionCutoffIso}
              AND accepted_at >= ${cursor.acceptedAt}
              AND (accepted_at > ${cursor.acceptedAt} OR rowid > ${cursor.rowId})
              AND rowid <= ${receiptRowId}
            ORDER BY accepted_at ASC, rowid ASC
            LIMIT ${pageSize}
          `
    ).pipe(NodeSqliteClient.readOnly);
    if (oldReceipts.length === 0) break;
    const ids = oldReceipts.map((row) => row.command_id);
    yield* Effect.yieldNow;
    yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id IN ${sql.in(ids)}`;
    deletedOldReceiptCount += ids.length;
    yield* Effect.yieldNow;
    yield* betweenPages;
    if (oldReceipts.length < pageSize) break;
    const last = oldReceipts.at(-1);
    if (last === undefined) break;
    cursor = { acceptedAt: last.accepted_at, rowId: last.row_id };
  }
  return deletedOldReceiptCount;
});
