/**
 * Fork add-on(agent-instructions, session-details): Codex native subagent blocking,
 * turn-start agent instructions context injection, and session-insights token usage
 * tracking extracted from CodexAdapter.ts.
 *
 * @module orchestration-v2/Adapters/forkCodexAdapterHooks
 */
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  FORK_AGENT_INSTRUCTIONS_TAG,
  type ForkAgentThread,
  forkAgentBlocksNativeSubagents,
} from "@t3tools/provider-core/server/forkAgentInstructions";
import type * as Effect from "effect/Effect";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexSchema from "effect-codex-app-server/schema";

import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../../provider/CodexDeveloperInstructions.ts";
import { codexForkAgentContext } from "../../provider/codexForkAgentContext.ts";
import * as CodexInsightsHooks from "./codexInsightsHooks.ts";
import type { CodexTokenUsage } from "./codexSessionInsights.ts";

const insightsTokenUsageBySession = new WeakMap<object, Map<string, CodexTokenUsage>>();

const tokenUsageMapFor = (sessionKey: object): Map<string, CodexTokenUsage> => {
  let map = insightsTokenUsageBySession.get(sessionKey);
  if (map === undefined) {
    map = new Map<string, CodexTokenUsage>();
    insightsTokenUsageBySession.set(sessionKey, map);
  }
  return map;
};

/** Thread config disabling Codex's native multi-agent features when blocked by Agents settings. */
export const nativeSubagentConfig = (
  threadId: string | undefined,
  provider: ProviderDriverKind,
): Record<string, boolean> =>
  forkAgentBlocksNativeSubagents({ threadId, provider })
    ? { "features.multi_agent": false, "features.multi_agent_v2": false }
    : {};

const RUNTIME_EFFORT_SUFFIX_RE = / (Running with \S+ reasoning effort\.)(?=<\/runtime_info>)/;

/** Replaces unscoped agent instructions entries in `turn/start` additionalContext with thread-scoped ones. */
export const withTurnStartAgentContext =
  (hasT3Mcp: boolean, thread: ForkAgentThread, provider: ProviderDriverKind) =>
  <
    T extends {
      readonly additionalContext?:
        | Readonly<Record<string, CodexSchema.V2AdditionalContextEntry>>
        | undefined;
    },
  >(
    params: T,
  ): T => {
    if (!hasT3Mcp || params.additionalContext === undefined) return params;
    const prefix = `${FORK_AGENT_INSTRUCTIONS_TAG}_`;
    const orchestrationInstructionsDelivered = Object.keys(params.additionalContext).some((key) =>
      key.startsWith("t3_code_orchestration_"),
    );
    const scoped = codexForkAgentContext(
      { thread, provider, orchestrationInstructionsDelivered },
      CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
    );
    const next: Record<string, CodexSchema.V2AdditionalContextEntry> = {};
    let inserted = false;
    let hoistedEffort: string | undefined;
    for (const [key, value] of Object.entries(params.additionalContext)) {
      if (key.startsWith(prefix)) continue;
      if (!inserted && (key === "t3_code_workspace" || value.kind === "untrusted")) {
        Object.assign(next, scoped);
        inserted = true;
      }
      // Hoist volatile reasoning effort out of `t3_code_runtime` to the end so static prefix stays cache-hot.
      if (key === "t3_code_runtime" && value.kind === "application") {
        const match = RUNTIME_EFFORT_SUFFIX_RE.exec(value.value);
        if (match !== null) {
          hoistedEffort = match[1];
          next[key] = { ...value, value: value.value.replace(RUNTIME_EFFORT_SUFFIX_RE, "") };
          continue;
        }
      }
      next[key] = value;
    }
    if (!inserted) Object.assign(next, scoped);
    if (hoistedEffort !== undefined) {
      next["t3_z_runtime_effort"] = { kind: "application", value: hoistedEffort };
    }
    return { ...params, additionalContext: next };
  };

/** Records the latest `thread/tokenUsage/updated` snapshot for session-details insights. */
export const recordTokenUsage = (
  sessionKey: object,
  threadId: string,
  tokenUsage: CodexTokenUsage,
): void => {
  tokenUsageMapFor(sessionKey).set(threadId, tokenUsage);
};

/** Builds Codex's live session-insights provider bound to the session's tracked token usage map. */
export const makeSessionInsights = <E>(
  client: CodexClient.CodexAppServerClient["Service"],
  ensureInitialized: Effect.Effect<void, E>,
  getNativeThreadId: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<string, ProviderAdapter.ProviderAdapterProtocolError>,
  cwd: string | null,
  sessionKey: object,
  mcpServersError: (cause: unknown) => ProviderAdapter.ProviderAdapterProtocolError,
): ProviderAdapter.ProviderAdapterSessionInsights =>
  CodexInsightsHooks.makeSessionInsights({
    client,
    ensureInitialized,
    getNativeThreadId,
    cwd,
    tokenUsage: tokenUsageMapFor(sessionKey),
    mcpServersError,
  });
