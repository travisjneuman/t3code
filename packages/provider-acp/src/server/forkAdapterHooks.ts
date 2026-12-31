/**
 * Fork add-on(serve-efficiency,session-details): unified ACP adapter hooks for
 * terminal output projection/coalescing and live session insights, extracted
 * from adapter.ts to keep upstream diffs minimal.
 *
 * @module provider-acp/forkAdapterHooks
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  makeAcpAdapterEfficiencyHooks,
  type AcpAdapterEfficiencyHooksDeps,
  type AcpTerminalEfficiencyContext,
} from "./acpAdapterEfficiencyHooks.ts";
import { makeAcpSessionInsights } from "./acpSessionInsights.ts";
import {
  applyAcpAgentTerminalUpdate,
  decodeAcpAgentTerminalChunk,
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  type AcpToolCallState,
} from "./runtimeModel.ts";

export interface AcpForkTurnContext extends AcpTerminalEfficiencyContext {
  readonly nativeThreadId: string;
}

export interface AcpForkHooksDeps<
  Context extends AcpForkTurnContext,
> extends AcpAdapterEfficiencyHooksDeps<Context> {
  readonly readSessionMcpContext: (threadId: ThreadId | null) => Effect.Effect<{
    readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
    readonly acpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  }>;
  readonly contextUsageBySessionId: Ref.Ref<Map<string, ThreadTokenUsageSnapshot>>;
  readonly sessionScopedId: (sessionId: string, nativeId: string) => string;
  readonly onSettledTerminalExit: (sessionId: string) => Effect.Effect<void>;
  readonly streamCommandOutput: (
    context: Context,
    toolCall: AcpToolCallState,
    chunk: string,
  ) => Effect.Effect<boolean>;
  readonly holdsOutput: (
    context: Context,
    toolCallId: string,
    chunkLength: number,
    totalLength: number,
  ) => boolean;
}

export interface AcpForkHooksHandle<Context extends AcpForkTurnContext> {
  readonly clearPendingTool: (context: Context, toolCallId: string) => void;
  readonly flushAllTerminals: (context: Context) => Effect.Effect<void>;
  readonly rememberNotification: (notification: EffectAcpSchema.SessionNotification) => void;
  readonly sessionInsights: ProviderAdapter.ProviderAdapterSessionInsights;
}

export interface AcpForkHooksResult<Context extends AcpForkTurnContext> {
  readonly acpForkHooks: AcpForkHooksHandle<Context>;
  readonly releaseAgentTerminalOutput: (terminalKey: string) => void;
  readonly projectAgentTerminalUpdate: (
    notification: EffectAcpSchema.SessionNotification,
    context: Context | null,
  ) => Effect.Effect<boolean>;
}

export function makeAcpForkHooks<Context extends AcpForkTurnContext>(
  deps: AcpForkHooksDeps<Context>,
): AcpForkHooksResult<Context> {
  const acpInsights = makeAcpSessionInsights(
    deps.readSessionMcpContext,
    deps.contextUsageBySessionId,
  );
  const agentTerminalEfficiency = makeAcpAdapterEfficiencyHooks(deps);
  const releaseAgentTerminalOutput = agentTerminalEfficiency.releaseOutput;

  const projectAgentTerminalUpdate = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    context: Context | null,
  ) {
    const update = notification.update;
    if (
      update.sessionUpdate !== "terminal_update" &&
      update.sessionUpdate !== "terminal_output_chunk"
    ) {
      return false;
    }
    const terminalKey = deps.sessionScopedId(notification.sessionId, update.terminalId);
    const before = deps.agentTerminalsById.get(terminalKey);
    const next = applyAcpAgentTerminalUpdate(before, update);
    if (agentTerminalEfficiency.dropIfReleasedAfterExit(terminalKey, before, next)) return true;
    deps.agentTerminalsById.set(terminalKey, next);
    if (next.exitStatus !== undefined) {
      yield* deps.onSettledTerminalExit(notification.sessionId);
    }
    if (context === null || notification.sessionId !== context.nativeThreadId) {
      if (next.exitStatus !== undefined) releaseAgentTerminalOutput(terminalKey);
      return true;
    }
    const embeddedToolCallIds = deps.toolCallIdsByAgentTerminalId.get(terminalKey);
    const linked = embeddedToolCallIds !== undefined && embeddedToolCallIds.size > 0;
    const projectedToolCallIds = linked
      ? [...embeddedToolCallIds]
      : [`acp-agent-terminal:${update.terminalId}`];
    const chunk =
      update.sessionUpdate === "terminal_output_chunk" && next.exitStatus === undefined
        ? decodeAcpAgentTerminalChunk(before, update)
        : undefined;
    const batch = yield* agentTerminalEfficiency.beginUpdate(
      context,
      terminalKey,
      update.terminalId,
      update.sessionUpdate,
      next.exitStatus !== undefined,
    );
    for (const toolCallId of projectedToolCallIds) {
      const existing = context.tools.get(toolCallId);
      // It ended in an earlier turn, which has its row; its output is no longer held.
      if (existing === undefined && before?.exitStatus !== undefined) continue;
      if (
        !context.finalized &&
        chunk !== undefined &&
        existing !== undefined &&
        (yield* deps.streamCommandOutput(
          context,
          deps.setToolOutputText(existing, next.output),
          chunk,
        ))
      ) {
        continue;
      }
      // A tool can end while the terminal it started keeps printing.
      if (
        !context.finalized &&
        chunk !== undefined &&
        existing !== undefined &&
        deps.holdsOutput(context, toolCallId, chunk.length, next.output.length)
      ) {
        context.tools.set(
          toolCallId,
          deps.setToolOutputText(existing, next.output.slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS)),
        );
        yield* deps.rearmDeferredFinalize(context);
        continue;
      }
      yield* batch.emitOrCoalesce(next, toolCallId, linked);
    }
    batch.finish();
    return true;
  });

  return {
    acpForkHooks: {
      clearPendingTool: agentTerminalEfficiency.clearPendingTool,
      flushAllTerminals: agentTerminalEfficiency.flushAll,
      rememberNotification: acpInsights.remember,
      sessionInsights: acpInsights.insights,
    },
    releaseAgentTerminalOutput,
    projectAgentTerminalUpdate,
  };
}
