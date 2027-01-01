/**
 * Fork add-on(project-links, serve-efficiency): decorates `ProjectStoreV2` with batched
 * `linkKey` reads, transactional `project.meta-updated` link persistence, and
 * revision-invalidated bounded-TTL `listShells` memoization.
 */
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeProjectLinks } from "../persistence/ProjectLinks.ts";
import type { ProjectRow, ProjectStoreV2, ProjectStoreV2Error } from "./ProjectStore.ts";

const LIST_SHELLS_CACHE_TTL_MS = 30_000;
const MAX_CACHED_PROJECT_SHELLS = 1_000;

interface CachedProjectShells {
  readonly revision: number;
  readonly cachedAtMs: number;
  readonly expiresAtMs: number;
  readonly shells: ReadonlyArray<OrchestrationProjectShell>;
}

function filterCachedShells(
  shells: ReadonlyArray<OrchestrationProjectShell>,
  options?: {
    readonly projectIds?: ReadonlyArray<ProjectId>;
    readonly workspaceRoots?: ReadonlyArray<string>;
  },
): ReadonlyArray<OrchestrationProjectShell> {
  const projectIds = options?.projectIds === undefined ? undefined : new Set(options.projectIds);
  const workspaceRoots =
    options?.workspaceRoots === undefined ? undefined : new Set(options.workspaceRoots);
  if (projectIds === undefined && workspaceRoots === undefined) return shells;
  return shells.filter(
    (shell) =>
      (projectIds === undefined || projectIds.has(shell.id)) &&
      (workspaceRoots === undefined || workspaceRoots.has(shell.workspaceRoot)),
  );
}

type MapStoreError = (
  operation: string,
) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, ProjectStoreV2Error, R>;

export const wrapProjectStoreWithLinks = Effect.fnUntraced(function* (
  base: ProjectStoreV2["Service"],
  mapError: MapStoreError,
): Effect.fn.Return<ProjectStoreV2["Service"], never, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const projectLinks = yield* makeProjectLinks;

  const readLinkKeys = Effect.fnUntraced(function* (projectIds: ReadonlyArray<ProjectId>) {
    if (projectIds.length === 0) return new Map<ProjectId, string>();
    const rows = yield* sql<{
      readonly projectId: ProjectId;
      readonly linkKey: string;
    }>`
      SELECT project_id AS "projectId", link_key AS "linkKey"
      FROM fork_project_links
      WHERE ${sql.in("project_id", projectIds)}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catchIf(
        (cause) => String(cause).includes("no such table"),
        () =>
          Effect.succeed(
            [] as ReadonlyArray<{
              readonly projectId: ProjectId;
              readonly linkKey: string;
            }>,
          ),
      ),
    );
    return new Map(rows.map((row) => [row.projectId, row.linkKey] as const));
  });

  const withRowLink = (
    operation: string,
    rowOption: Option.Option<ProjectRow>,
  ): Effect.Effect<Option.Option<ProjectRow>, ProjectStoreV2Error> =>
    Option.isNone(rowOption)
      ? Effect.succeed(rowOption)
      : readLinkKeys([rowOption.value.projectId]).pipe(
          Effect.map((links) =>
            Option.some<ProjectRow>({
              ...rowOption.value,
              linkKey: links.get(rowOption.value.projectId) ?? null,
            }),
          ),
          mapError(operation),
        );

  const withRowsLinks = (
    operation: string,
    rows: ReadonlyArray<ProjectRow>,
  ): Effect.Effect<ReadonlyArray<ProjectRow>, ProjectStoreV2Error> =>
    readLinkKeys(rows.map((row) => row.projectId)).pipe(
      Effect.map((links) =>
        rows.map((row) => ({
          ...row,
          linkKey: links.get(row.projectId) ?? null,
        })),
      ),
      mapError(operation),
    );

  const withShellLink = (
    shellOption: Option.Option<OrchestrationProjectShell>,
  ): Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectStoreV2Error> =>
    Option.isNone(shellOption)
      ? Effect.succeed(shellOption)
      : readLinkKeys([shellOption.value.id]).pipe(
          Effect.map((links) =>
            Option.some<OrchestrationProjectShell>({
              ...shellOption.value,
              linkKey: links.get(shellOption.value.id) ?? null,
            }),
          ),
          mapError("get"),
        );

  const withShellsLinks = (
    shells: ReadonlyArray<OrchestrationProjectShell>,
  ): Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectStoreV2Error> =>
    readLinkKeys(shells.map((shell) => shell.id)).pipe(
      Effect.map((links) =>
        shells.map((shell) => ({
          ...shell,
          linkKey: links.get(shell.id) ?? null,
        })),
      ),
      mapError("list"),
    );

  let revision = 0;
  let pendingWrites = 0;
  let cachedAllShells: CachedProjectShells | undefined;

  return {
    apply: Effect.fnUntraced(function* (event) {
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          revision += 1;
          cachedAllShells = undefined;
          pendingWrites += 1;
        }),
        () =>
          Effect.gen(function* () {
            yield* base.apply(event);
            if (event.type === "project.meta-updated" && event.payload.linkKey !== undefined) {
              const existing = yield* base.get(event.payload.projectId, { includeDeleted: true });
              if (Option.isSome(existing)) {
                yield* projectLinks.apply(event.payload).pipe(mapError("apply"));
              }
            }
          }),
        () =>
          Effect.sync(() => {
            revision += 1;
            cachedAllShells = undefined;
            pendingWrites -= 1;
          }),
      );
    }),
    get: (projectId, options) =>
      base.get(projectId, options).pipe(Effect.flatMap((row) => withRowLink("get", row))),
    list: (options) =>
      base.list(options).pipe(Effect.flatMap((rows) => withRowsLinks("list", rows))),
    findActiveByWorkspaceRoot: (workspaceRoot) =>
      base
        .findActiveByWorkspaceRoot(workspaceRoot)
        .pipe(Effect.flatMap((row) => withRowLink("findActiveByWorkspaceRoot", row))),
    getShell: (projectId) => base.getShell(projectId).pipe(Effect.flatMap(withShellLink)),
    listShells: Effect.fnUntraced(function* (options) {
      const isUnfiltered =
        options?.projectIds === undefined && options?.workspaceRoots === undefined;
      if (pendingWrites === 0 && cachedAllShells !== undefined) {
        const nowMs = yield* Clock.currentTimeMillis;
        if (
          cachedAllShells.revision === revision &&
          nowMs >= cachedAllShells.cachedAtMs &&
          nowMs < cachedAllShells.expiresAtMs
        ) {
          return filterCachedShells(cachedAllShells.shells, options);
        }
        if (nowMs < cachedAllShells.cachedAtMs || nowMs >= cachedAllShells.expiresAtMs) {
          cachedAllShells = undefined;
        }
      }
      const readRevision = revision;
      const shells = yield* base.listShells(options).pipe(Effect.flatMap(withShellsLinks));
      if (
        isUnfiltered &&
        pendingWrites === 0 &&
        readRevision === revision &&
        shells.length <= MAX_CACHED_PROJECT_SHELLS
      ) {
        const nowMs = yield* Clock.currentTimeMillis;
        cachedAllShells = {
          revision: readRevision,
          cachedAtMs: nowMs,
          expiresAtMs: nowMs + LIST_SHELLS_CACHE_TTL_MS,
          shells,
        };
      }
      return shells;
    }),
  };
});
