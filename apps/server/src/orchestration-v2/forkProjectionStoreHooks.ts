/**
 * Fork add-on(serve-efficiency, thread-retention): cold-archive turn-item hydration and
 * untraced hot-path shell projection helpers extracted from ProjectionStore.ts.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { resolveColdArchivedOutput } from "../thread-retention/ColdArchive.ts";

export interface ForkShellForkRow {
  readonly thread_id: string;
  readonly created_at: string;
  readonly fork_run_ids_json: string | null;
  readonly source_thread_id: string;
  readonly source_ordinal: number | null;
  readonly runless_item_count: number;
}

export interface ForkShellForkRunRow {
  readonly thread_id: string;
  readonly run_id: string;
  readonly ordinal: number;
  readonly rolled_back_at: string | null;
  readonly item_count: number;
}

export interface ForkShellProviderThreadRow {
  readonly thread_id: string;
  readonly payload_json: string;
}

export interface ForkShellPendingTurnItemRow {
  readonly payload_json: string;
  readonly thread_id: string;
  readonly owning_provider_instance_id: string | null;
  readonly owed_delivery: number;
  readonly live_workflow_agents: number | null;
}

export type ForkShellPendingTurnItem = OrchestrationV2TurnItem & {
  readonly owningProviderInstanceId?: ProviderInstanceId;
  readonly owedDelivery?: boolean;
  readonly liveWorkflowAgents?: number;
};

export interface ForkShellThreadRowLike {
  readonly thread_id: string;
  readonly inherits_history: number;
  readonly active_run_id: string | null;
  readonly active_run_status: string | null;
}

export interface ForkShellItemCountRow {
  readonly thread_id: string;
  readonly item_count: number;
}

export interface ForkShellReadRows<
  Row extends ForkShellThreadRowLike,
  ForkRow extends ForkShellForkRow,
  RunRow extends ForkShellForkRunRow,
> {
  readonly threadRows: ReadonlyArray<Row>;
  readonly forkRows: ReadonlyArray<ForkRow>;
  readonly runRows: ReadonlyArray<RunRow>;
  readonly shellItemCountRows: ReadonlyArray<ForkShellItemCountRow>;
  readonly providerThreadRows: ReadonlyArray<ForkShellProviderThreadRow>;
  readonly pendingTurnItemRows: ReadonlyArray<ForkShellPendingTurnItemRow>;
}

export const make = Effect.gen(function* () {
  const coldArchiveDir = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerConfig.ServerConfig),
  )?.stateDir;

  const resolveTurnItem = (item: OrchestrationV2TurnItem | null): OrchestrationV2TurnItem | null =>
    item !== null && coldArchiveDir !== undefined
      ? resolveColdArchivedOutput(coldArchiveDir, item)
      : item;

  const makeShellIndexHelpers = <E1, E2, E3>(deps: {
    readonly decodeForkRunIds: (json: string) => Effect.Effect<ReadonlyArray<string>, E1>;
    readonly isRolledBackBeforeFork: (
      rolledBackAt: DateTime.Utc | null,
      forkCreatedAt: DateTime.Utc,
    ) => boolean;
    readonly decodeProviderThreadPayload: (
      payloadJson: string,
    ) => Effect.Effect<OrchestrationV2ThreadProjection["providerThreads"][number], E2>;
    readonly decodeTurnItemPayload: (
      payloadJson: string,
    ) => Effect.Effect<OrchestrationV2TurnItem, E3>;
  }) => {
    const shellForkCounts = Effect.fnUntraced(function* (
      forks: ReadonlyArray<ForkShellForkRow>,
      runs: ReadonlyArray<ForkShellForkRunRow>,
    ) {
      const bySource = Map.groupBy(runs, (run) => run.thread_id);
      for (const source of bySource.values()) {
        source.sort((a, b) => a.ordinal - b.ordinal);
      }
      const counts = new Map<string, { readonly sourceId: string; readonly count: number }>();
      for (const fork of forks) {
        // A fork still has a marker if its source exists but the chosen run is empty or missing.
        let count = 1;
        if (fork.source_ordinal !== null) {
          count += fork.runless_item_count;
          const createdAt = DateTime.makeUnsafe(fork.created_at);
          const membership =
            fork.fork_run_ids_json === null
              ? null
              : new Set<string>(yield* deps.decodeForkRunIds(fork.fork_run_ids_json));
          for (const run of bySource.get(fork.source_thread_id) ?? []) {
            if (run.ordinal > fork.source_ordinal) break;
            const inherited =
              membership?.has(run.run_id) ??
              (run.rolled_back_at === null ||
                !deps.isRolledBackBeforeFork(DateTime.makeUnsafe(run.rolled_back_at), createdAt));
            if (inherited) count += run.item_count;
          }
        }
        counts.set(fork.thread_id, { sourceId: fork.source_thread_id, count });
      }
      return counts;
    });

    const pendingBackgroundDataByThreadId = Effect.fnUntraced(function* (input: {
      readonly providerThreadRows: ReadonlyArray<ForkShellProviderThreadRow>;
      readonly pendingTurnItemRows: ReadonlyArray<ForkShellPendingTurnItemRow>;
    }) {
      const providerThreadsByThreadId = new Map<
        ThreadId,
        Array<OrchestrationV2ThreadProjection["providerThreads"][number]>
      >();
      for (const row of input.providerThreadRows) {
        const providerThread = yield* deps.decodeProviderThreadPayload(row.payload_json);
        const threadId =
          row.thread_id.length > 0 ? ThreadId.make(row.thread_id) : providerThread.appThreadId;
        if (threadId === null) {
          continue;
        }
        const existing = providerThreadsByThreadId.get(threadId) ?? [];
        existing.push(providerThread);
        providerThreadsByThreadId.set(threadId, existing);
      }

      const pendingTurnItemsByThreadId = new Map<ThreadId, Array<ForkShellPendingTurnItem>>();
      for (const row of input.pendingTurnItemRows) {
        const turnItem: ForkShellPendingTurnItem = {
          ...(yield* deps.decodeTurnItemPayload(row.payload_json)),
          ...(row.owning_provider_instance_id === null
            ? {}
            : {
                owningProviderInstanceId: ProviderInstanceId.make(row.owning_provider_instance_id),
              }),
          ...(row.owed_delivery === 1 ? { owedDelivery: true } : {}),
          ...(row.live_workflow_agents === null
            ? {}
            : { liveWorkflowAgents: Math.max(1, row.live_workflow_agents) }),
        };
        const threadId = ThreadId.make(row.thread_id);
        const existing = pendingTurnItemsByThreadId.get(threadId) ?? [];
        existing.push(turnItem);
        pendingTurnItemsByThreadId.set(threadId, existing);
      }

      return { providerThreadsByThreadId, pendingTurnItemsByThreadId };
    });

    return { shellForkCounts, pendingBackgroundDataByThreadId } as const;
  };

  const makeShellPipeline = <
    Row extends ForkShellThreadRowLike,
    ForkRow extends ForkShellForkRow,
    RunRow extends ForkShellForkRunRow,
    State extends { readonly itemCount: number },
    E1,
    E2,
    E3,
    E4,
    E5,
    E6,
    E7,
    E8,
  >(deps: {
    readonly selectShellForkRows: (
      forkIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<ForkRow>, E1>;
    readonly selectShellForkRuns: (
      forkRows: ReadonlyArray<ForkRow>,
    ) => Effect.Effect<ReadonlyArray<RunRow>, E2>;
    readonly selectShellItemCounts: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<ForkShellItemCountRow>, E3>;
    readonly selectShellProviderThreadRows: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<ForkShellProviderThreadRow>, E4>;
    readonly selectShellPendingTurnItemRows: (
      threadIds: ReadonlyArray<ThreadId>,
      activeRunIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ForkShellPendingTurnItemRow>, E5>;
    readonly shellForkCounts: (
      forks: ReadonlyArray<ForkRow>,
      runs: ReadonlyArray<RunRow>,
    ) => Effect.Effect<Map<string, { readonly sourceId: string; readonly count: number }>, E6>;
    readonly pendingBackgroundDataByThreadId: (input: {
      readonly providerThreadRows: ReadonlyArray<ForkShellProviderThreadRow>;
      readonly pendingTurnItemRows: ReadonlyArray<ForkShellPendingTurnItemRow>;
    }) => Effect.Effect<
      {
        readonly providerThreadsByThreadId: Map<
          ThreadId,
          Array<OrchestrationV2ThreadProjection["providerThreads"][number]>
        >;
        readonly pendingTurnItemsByThreadId: Map<ThreadId, Array<ForkShellPendingTurnItem>>;
      },
      E7
    >;
    readonly shellThreadStateFromRow: (input: {
      readonly row: Row;
      readonly itemCount: number;
      readonly providerThreadsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
      >;
      readonly pendingTurnItemsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<ForkShellPendingTurnItem>
      >;
    }) => Effect.Effect<State, E8>;
    readonly shellFromState: (input: {
      readonly state: State;
      readonly visibleItemCount: number;
    }) => OrchestrationV2ThreadShell;
  }) => {
    const readShellRows = Effect.fnUntraced(function* (
      threadRows: ReadonlyArray<Row>,
    ): Effect.fn.Return<ForkShellReadRows<Row, ForkRow, RunRow> | null, E1 | E2 | E3 | E4 | E5> {
      if (threadRows.length === 0) return null;
      const threadIds: Array<ThreadId> = [];
      const forkIds: Array<ThreadId> = [];
      const activeRunIds: Array<string> = [];
      for (const row of threadRows) {
        const id = ThreadId.make(row.thread_id);
        threadIds.push(id);
        if (row.inherits_history === 1) forkIds.push(id);
        if (row.active_run_id !== null && row.active_run_status === "running") {
          activeRunIds.push(row.active_run_id);
        }
      }
      const forkRows = forkIds.length === 0 ? [] : yield* deps.selectShellForkRows(forkIds);
      return {
        threadRows,
        forkRows,
        runRows: forkRows.length === 0 ? [] : yield* deps.selectShellForkRuns(forkRows),
        shellItemCountRows: yield* deps.selectShellItemCounts(threadIds),
        providerThreadRows: yield* deps.selectShellProviderThreadRows(threadIds),
        pendingTurnItemRows: yield* deps.selectShellPendingTurnItemRows(threadIds, activeRunIds),
      };
    });

    const decodeShells = Effect.fnUntraced(function* (
      rows: ForkShellReadRows<Row, ForkRow, RunRow> | null,
    ): Effect.fn.Return<Array<OrchestrationV2ThreadShell>, E6 | E7 | E8> {
      if (rows === null) return [];
      const forkCounts = yield* deps.shellForkCounts(rows.forkRows, rows.runRows);
      const itemCounts = new Map(
        rows.shellItemCountRows.map((row) => [row.thread_id, row.item_count]),
      );
      const background = yield* deps.pendingBackgroundDataByThreadId(rows);
      const shells: Array<OrchestrationV2ThreadShell> = [];
      for (const row of rows.threadRows) {
        const state = yield* deps.shellThreadStateFromRow({
          row,
          itemCount: itemCounts.get(row.thread_id) ?? 0,
          ...background,
        });
        let visibleItemCount = state.itemCount;
        if (row.inherits_history === 1) {
          const seen = new Set<string>();
          let id = row.thread_id;
          while (!seen.has(id)) {
            const fork = forkCounts.get(id);
            if (fork === undefined) break;
            seen.add(id);
            visibleItemCount += fork.count;
            id = fork.sourceId;
          }
        }
        shells.push(deps.shellFromState({ state, visibleItemCount }));
      }
      return shells;
    });

    return { readShellRows, decodeShells } as const;
  };

  return { resolveTurnItem, makeShellIndexHelpers, makeShellPipeline } as const;
});
