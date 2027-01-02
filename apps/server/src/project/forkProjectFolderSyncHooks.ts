/**
 * Fork add-on(serve-efficiency): gates project folder syncs on a 5-minute due interval
 * before forking and moves semaphore acquisition outside the sync trace span.
 */
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export const FORK_FOLDER_SYNC_INTERVAL_MS = 5 * 60_000;
export const FORK_FOLDER_SYNC_DUE_MAX_ENTRIES = 2_048;

export const makeFolderSyncScheduler = Effect.fnUntraced(function* (
  intervalMs: number = FORK_FOLDER_SYNC_INTERVAL_MS,
) {
  const folderSyncDue = new Map<ProjectId, number>();
  const scanningRoots = new Set<string>();
  const folderScans = yield* Semaphore.make(1);

  const scheduleIfDue = Effect.fnUntraced(function* <
    Row extends { readonly projectId: ProjectId; readonly workspaceRoot: string },
    E,
  >(row: Row, scope: Scope.Scope, runSync: (row: Row, nowMs: number) => Effect.Effect<void, E>) {
    const now = yield* Clock.currentTimeMillis;
    if ((folderSyncDue.get(row.projectId) ?? 0) > now || scanningRoots.has(row.workspaceRoot)) {
      return;
    }
    scanningRoots.add(row.workspaceRoot);
    folderSyncDue.delete(row.projectId);
    if (folderSyncDue.size >= FORK_FOLDER_SYNC_DUE_MAX_ENTRIES) {
      const oldestProjectId = folderSyncDue.keys().next().value;
      if (oldestProjectId !== undefined) folderSyncDue.delete(oldestProjectId);
    }
    folderSyncDue.set(row.projectId, now + intervalMs);
    yield* folderScans
      .withPermits(1)(Effect.suspend(() => runSync(row, now)))
      .pipe(
        Effect.ensuring(Effect.sync(() => scanningRoots.delete(row.workspaceRoot))),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(scope),
      );
  });

  return { scheduleIfDue };
});
