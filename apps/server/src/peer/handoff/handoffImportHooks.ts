/**
 * Fork add-on(serve-efficiency): fail-closed stray worktree usage check, stray
 * handoff worktree cleanup, and admin-marker commit composition for HandoffImport.ts.
 */
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import type * as HandoffGit from "./HandoffGit.ts";

export const make = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  git: HandoffGit.HandoffGit["Service"],
) {
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);

  const isWorktreeInUse = Effect.fn("HandoffImport.isWorktreeInUse")(function* (
    worktreePath: string,
  ) {
    if (Option.isNone(sqlOption)) return true;
    const sql = sqlOption.value;
    const real = yield* fileSystem
      .realPath(worktreePath)
      .pipe(Effect.orElseSucceed(() => worktreePath));
    const candidates = new Set([worktreePath, real]);
    if (real.startsWith("/private/")) candidates.add(real.slice("/private".length));
    for (const candidate of candidates) {
      const rows = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND CASE WHEN json_valid(payload_json)
            THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/'))
          END = lower(rtrim(replace(trim(${candidate}), '\\', '/'), '/'))
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => [{ inUse: 1 }]),
      );
      if (rows.length > 0) return true;
    }
    return false;
  });

  const cleanupStray = (repoRoot: string, handoffId: string) =>
    git.cleanupStrayWorktrees({ repoRoot, handoffId, isWorktreeInUse });

  const composeCommit = <E, R>(
    appliedCommit: Effect.Effect<void> | undefined,
    cleanupPendingUpload: Effect.Effect<void, E, R>,
  ) => (appliedCommit ?? Effect.void).pipe(Effect.andThen(cleanupPendingUpload));

  const applyWorktree = Effect.fnUntraced(function* (
    applyInput: Parameters<HandoffGit.HandoffGit["Service"]["apply"]>[0],
    cleanupPendingUpload: Effect.Effect<void>,
  ): Effect.fn.Return<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure> {
    yield* cleanupStray(applyInput.repoRoot, applyInput.handoffId);
    const applied = yield* git.apply(applyInput).pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            // Git setup failures occur before the imported thread is written.
            code: "invalid_request",
            message: error.message,
          }),
      ),
    );
    return {
      worktreePath: applied.worktreePath,
      branch: applied.branch,
      undo: applied.undo,
      commit: composeCommit(applied.commit, cleanupPendingUpload),
    } satisfies ThreadImportService.ImportedWorkspace;
  });

  return { cleanupStray, composeCommit, applyWorktree };
});
