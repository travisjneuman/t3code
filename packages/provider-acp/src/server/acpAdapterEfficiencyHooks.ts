/**
 * Fork add-on(serve-efficiency): ACP v2 terminal output snapshot coalescing (400 ms after first
 * chunk) and released terminal buffer guards, extracted from adapter.ts to keep upstream diffs
 * minimal.
 *
 * @module provider-acp/acpAdapterEfficiencyHooks
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

import {
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  type AcpAgentTerminalState,
  type AcpToolCallState,
} from "./runtimeModel.ts";

// Coalesce ACP v2 terminal output snapshots after the first chunk.
const ACP_AGENT_TERMINAL_FLUSH_INTERVAL_MS = 400;

interface AgentTerminalSnapshotState {
  lastOutputEmittedAt: number | null;
  pending: {
    readonly terminalId: string;
    readonly toolCallIds: Set<string>;
  } | null;
  flushFiber: Fiber.Fiber<void, never> | undefined;
}

export interface AcpTerminalEfficiencyContext {
  readonly tools: Map<string, AcpToolCallState>;
  readonly toolUpdatesSkipped: Map<string, number>;
  readonly liveCommandRows: Map<string, "stored" | "streaming">;
  readonly finalized: boolean;
  readonly finalizedStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
}

export interface AcpAdapterEfficiencyHooksDeps<Context extends AcpTerminalEfficiencyContext> {
  readonly agentTerminalsById: Map<string, AcpAgentTerminalState>;
  readonly toolCallIdsByAgentTerminalId: Map<string, Set<string>>;
  readonly sessionScope: Scope.Scope;
  readonly toolUpdatePersistEvery: number;
  readonly setToolOutputText: (toolCall: AcpToolCallState, text: string) => AcpToolCallState;
  readonly emitTool: (
    context: Context,
    incoming: AcpToolCallState,
    projectedStatus?: "completed" | "failed" | "interrupted" | undefined,
  ) => Effect.Effect<void>;
  readonly rearmDeferredFinalize: (context: Context) => Effect.Effect<void>;
  readonly shouldTerminalizeTool: (existing: AcpToolCallState) => boolean;
}

export interface AcpTerminalUpdateBatch {
  readonly emitOrCoalesce: (
    terminal: AcpAgentTerminalState,
    toolCallId: string,
    linked: boolean,
  ) => Effect.Effect<void>;
  readonly finish: () => void;
}

export interface AcpAdapterEfficiencyHooks<Context extends AcpTerminalEfficiencyContext> {
  readonly releaseOutput: (terminalKey: string) => void;
  readonly dropIfReleasedAfterExit: (
    terminalKey: string,
    before: AcpAgentTerminalState | undefined,
    next: AcpAgentTerminalState,
  ) => boolean;
  readonly clearPendingTool: (context: Context, toolCallId: string) => void;
  readonly flushAll: (context: Context) => Effect.Effect<void>;
  readonly beginUpdate: (
    context: Context,
    terminalKey: string,
    terminalId: string,
    sessionUpdate: "terminal_update" | "terminal_output_chunk",
    exited: boolean,
  ) => Effect.Effect<AcpTerminalUpdateBatch>;
}

export const makeAcpAdapterEfficiencyHooks = <Context extends AcpTerminalEfficiencyContext>(
  deps: AcpAdapterEfficiencyHooksDeps<Context>,
): AcpAdapterEfficiencyHooks<Context> => {
  const {
    agentTerminalsById,
    toolCallIdsByAgentTerminalId,
    sessionScope,
    toolUpdatePersistEvery,
    setToolOutputText,
    emitTool,
    rearmDeferredFinalize,
    shouldTerminalizeTool,
  } = deps;

  // Track released terminal buffers so a dropped buffer is never projected or re-buffered.
  const releasedAgentTerminalOutputs = new Set<string>();
  const snapshotsByTurn = new WeakMap<Context, Map<string, AgentTerminalSnapshotState>>();

  const getOrCreateTurnSnapshots = (context: Context) => {
    let map = snapshotsByTurn.get(context);
    if (map === undefined) {
      map = new Map<string, AgentTerminalSnapshotState>();
      snapshotsByTurn.set(context, map);
    }
    return map;
  };

  /** Release an ended terminal's output buffer and mark it released. */
  const releaseOutput = (terminalKey: string): void => {
    const terminal = agentTerminalsById.get(terminalKey);
    if (terminal === undefined) return;
    releasedAgentTerminalOutputs.add(terminalKey);
    if (terminal.outputBytes === 0) return;
    agentTerminalsById.set(terminalKey, { ...terminal, output: "", outputBytes: 0 });
  };

  /** Never project or re-buffer output after an exited terminal's buffer was dropped. */
  const dropIfReleasedAfterExit = (
    terminalKey: string,
    before: AcpAgentTerminalState | undefined,
    next: AcpAgentTerminalState,
  ): boolean => {
    if (before?.exitStatus !== undefined && releasedAgentTerminalOutputs.has(terminalKey)) {
      agentTerminalsById.set(terminalKey, { ...next, output: "", outputBytes: 0 });
      return true;
    }
    return false;
  };

  /** Clear coalesced terminal pending flag once this tool row is emitted. */
  const clearPendingTool = (context: Context, toolCallId: string): void => {
    const snapshots = snapshotsByTurn.get(context);
    if (snapshots === undefined) return;
    for (const state of snapshots.values()) {
      state.pending?.toolCallIds.delete(toolCallId);
    }
  };

  /** Project a terminal's current buffered output onto a tool row. */
  const emitAgentTerminalTool = Effect.fnUntraced(function* (
    context: Context,
    terminal: AcpAgentTerminalState,
    toolCallId: string,
    linked: boolean,
    forcePersist: boolean,
  ) {
    const status =
      terminal.exitStatus === undefined
        ? ("inProgress" as const)
        : terminal.exitStatus.exitCode === 0
          ? ("completed" as const)
          : ("failed" as const);
    const existing = context.tools.get(toolCallId);
    if (forcePersist) {
      context.toolUpdatesSkipped.set(toolCallId, toolUpdatePersistEvery);
    }
    const seeded: AcpToolCallState =
      existing ??
      ({
        toolCallId,
        kind: "execute",
        title: terminal.command ?? "Terminal",
        status,
        ...(terminal.command === undefined ? {} : { command: terminal.command }),
        data: { toolCallId },
      } satisfies AcpToolCallState);
    yield* emitTool(
      context,
      setToolOutputText(
        {
          ...seeded,
          // An agent-reported tool owns its status; terminal state only drives the synthetic one.
          status: (linked ? existing?.status : undefined) ?? status,
          ...(terminal.command === undefined ? {} : { command: terminal.command }),
        },
        terminal.output.slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS),
      ),
      // A deferred finalize can have closed the row while the terminal still prints.
      context.finalized &&
        (linked || terminal.exitStatus === undefined) &&
        existing !== undefined &&
        !context.liveCommandRows.has(toolCallId) &&
        shouldTerminalizeTool(existing)
        ? context.finalizedStatus === "completed"
          ? "completed"
          : context.finalizedStatus === "failed"
            ? "failed"
            : "interrupted"
        : undefined,
    );
  });

  /** Flush a single terminal's waiting coalesced snapshot. */
  const flushSnapshot = Effect.fnUntraced(function* (
    context: Context,
    terminalKey: string,
    fromTimer: boolean,
  ) {
    const state = snapshotsByTurn.get(context)?.get(terminalKey);
    if (state === undefined) return;
    if (fromTimer) {
      state.flushFiber = undefined;
      if (context.finalized) return;
    } else if (state.flushFiber !== undefined) {
      const fiber = state.flushFiber;
      state.flushFiber = undefined;
      yield* Fiber.interrupt(fiber).pipe(Effect.forkDetach, Effect.asVoid);
    }
    const pending = state.pending;
    state.pending = null;
    if (pending === null || pending.toolCallIds.size === 0) return;
    if (releasedAgentTerminalOutputs.has(terminalKey)) return;
    const terminal = agentTerminalsById.get(terminalKey);
    if (terminal === undefined) return;
    const embeddedToolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
    const linked = embeddedToolCallIds !== undefined && embeddedToolCallIds.size > 0;
    for (const toolCallId of pending.toolCallIds) {
      yield* emitAgentTerminalTool(context, terminal, toolCallId, linked, true);
    }
    state.lastOutputEmittedAt = yield* Clock.currentTimeMillis;
  });

  /** Flush all waiting coalesced terminal snapshots at turn end. */
  const flushAll = Effect.fnUntraced(function* (context: Context) {
    const snapshots = snapshotsByTurn.get(context);
    if (snapshots === undefined) return;
    for (const terminalKey of snapshots.keys()) {
      yield* flushSnapshot(context, terminalKey, false);
    }
  });

  /** Coordinate per-update coalescing for `projectAgentTerminalUpdate`. */
  const beginUpdate = Effect.fnUntraced(function* (
    context: Context,
    terminalKey: string,
    terminalId: string,
    sessionUpdate: "terminal_update" | "terminal_output_chunk",
    exited: boolean,
  ) {
    let state = snapshotsByTurn.get(context)?.get(terminalKey);
    const hadPendingForTool = new Set(state?.pending?.toolCallIds ?? []);
    const isOutputChunk =
      sessionUpdate === "terminal_output_chunk" && !exited && !context.finalized;
    if (!isOutputChunk && state !== undefined) {
      if (state.flushFiber !== undefined) {
        const fiber = state.flushFiber;
        state.flushFiber = undefined;
        yield* Fiber.interrupt(fiber).pipe(Effect.forkDetach, Effect.asVoid);
      }
      state.pending = null;
    }
    const now = isOutputChunk ? yield* Clock.currentTimeMillis : 0;
    let emittedOutputChunkNow = false;

    const emitOrCoalesce = Effect.fnUntraced(function* (
      terminal: AcpAgentTerminalState,
      toolCallId: string,
      linked: boolean,
    ) {
      const existing = context.tools.get(toolCallId);
      // Emit first output chunk immediately, then coalesce subsequent snapshots to at most once every 400 ms per terminal.
      if (
        isOutputChunk &&
        existing !== undefined &&
        state?.lastOutputEmittedAt !== undefined &&
        state.lastOutputEmittedAt !== null &&
        now - state.lastOutputEmittedAt < ACP_AGENT_TERMINAL_FLUSH_INTERVAL_MS
      ) {
        context.tools.set(
          toolCallId,
          setToolOutputText(existing, terminal.output.slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS)),
        );
        if (state.pending === null) {
          state.pending = {
            terminalId,
            toolCallIds: new Set([toolCallId]),
          };
        } else {
          state.pending.toolCallIds.add(toolCallId);
        }
        if (state.flushFiber === undefined) {
          const remainingMs = Math.max(
            1,
            state.lastOutputEmittedAt + ACP_AGENT_TERMINAL_FLUSH_INTERVAL_MS - now,
          );
          state.flushFiber = yield* Effect.sleep(Duration.millis(remainingMs)).pipe(
            Effect.andThen(flushSnapshot(context, terminalKey, true)),
            Effect.forkIn(sessionScope),
          );
        }
        yield* rearmDeferredFinalize(context);
        return;
      }
      yield* emitAgentTerminalTool(
        context,
        terminal,
        toolCallId,
        linked,
        hadPendingForTool.has(toolCallId),
      );
      if (isOutputChunk) emittedOutputChunkNow = true;
    });

    const finish = (): void => {
      if (!emittedOutputChunkNow) return;
      if (state === undefined) {
        state = { lastOutputEmittedAt: now, pending: null, flushFiber: undefined };
        getOrCreateTurnSnapshots(context).set(terminalKey, state);
      } else {
        state.lastOutputEmittedAt = now;
      }
    };

    return { emitOrCoalesce, finish };
  });

  return {
    releaseOutput,
    dropIfReleasedAfterExit,
    clearPendingTool,
    flushAll,
    beginUpdate,
  };
};
