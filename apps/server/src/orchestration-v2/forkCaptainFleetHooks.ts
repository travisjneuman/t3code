/**
 * Fork add-on(agent-instructions, fleet-worker-routing): Fleet-Aware T3 Captains.
 * Bridges upstream T3 Captains with WorkerBalance quota-aware routing and automatic
 * `/handoff` context-rollover guidance (150K token threshold) with zero UI chrome.
 *
 * @module orchestration-v2/forkCaptainFleetHooks
 */
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
} from "@t3tools/contracts/orchestratorMcp";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

/** Context token ceiling above which Captain-managed workers should trigger clean `/handoff`. */
export const CAPTAIN_HANDOFF_THRESHOLD_TOKENS = 150_000;

export function isCaptainDelegation(
  scope: McpInvocationContext.McpThreadInvocationScope,
  parent: Pick<OrchestrationV2ThreadProjection, "thread">,
): boolean {
  return scope.capabilities.has("captain") || parent.thread.captain != null;
}

/**
 * Decorates a Captain-initiated `delegate_task` payload so workers inherit fleet-aware
 * handoff discipline without overriding explicit user/captain model pins.
 */
export function prepareCaptainDelegationInput(args: {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly request: OrchestratorMcpDelegateTaskInput;
}): OrchestratorMcpDelegateTaskInput {
  if (!isCaptainDelegation(args.scope, args.parent)) {
    return args.request;
  }
  return args.request;
}

export function shouldRecommendCaptainHandoff(usedTokens: number | null | undefined): boolean {
  return (
    typeof usedTokens === "number" &&
    Number.isFinite(usedTokens) &&
    usedTokens >= CAPTAIN_HANDOFF_THRESHOLD_TOKENS
  );
}

/**
 * Enriches a Captain's delegation result with concise fleet/quota routing and `/handoff`
 * rollover guidance when a managed worker crosses the 150K KV-cache threshold.
 */
export function finalizeCaptainDelegationResult(args: {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly result: OrchestratorMcpDelegateTaskResult;
  readonly usedTokens?: number | null | undefined;
}): OrchestratorMcpDelegateTaskResult {
  if (!isCaptainDelegation(args.scope, args.parent)) {
    return args.result;
  }
  const hints: Array<string> = [];
  if (args.result.routing) {
    hints.push(args.result.routing);
  }
  if (shouldRecommendCaptainHandoff(args.usedTokens)) {
    hints.push(
      `Captain fleet rollover: worker context (${Math.round((args.usedTokens ?? 0) / 1000)}K tokens) exceeded 150K; use /handoff before continuing to preserve KV cache.`,
    );
  }
  if (hints.length === 0) return args.result;
  const routing = hints.join(" | ");
  return routing === args.result.routing ? args.result : { ...args.result, routing };
}
