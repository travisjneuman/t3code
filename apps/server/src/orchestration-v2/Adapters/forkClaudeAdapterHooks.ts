/**
 * Fork add-on(agent-instructions, session-details): Claude native subagent blocking,
 * scoped agent instructions injection, Agents-setting relaunch tracking, and session-details
 * insights re-exports extracted from ClaudeAdapter.ts.
 *
 * @module orchestration-v2/Adapters/forkClaudeAdapterHooks
 */
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type ForkAgentScope,
  type ForkAgentThread,
  forkAgentBlocksNativeSubagents,
  forkAgentInstructions,
  forkAgentInstructionsBlock,
} from "@t3tools/provider-core/server/forkAgentInstructions";
import * as Effect from "effect/Effect";

import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterSupport.ts";

export {
  makeSessionInsights,
  queryRequests,
  type ProtocolLogEvent,
} from "./claudeInsightsHooks.ts";

/** Claude's own subagent tools, disabled at launch and refused live when Agents settings block them. */
const NATIVE_SUBAGENT_TOOLS: ReadonlyArray<string> = ["Agent", "Task", "Workflow"];

const nativeSubagentGuard =
  (scope: ForkAgentScope): HookCallback =>
  (input) =>
    Promise.resolve(
      input.hook_event_name === "PreToolUse" &&
        NATIVE_SUBAGENT_TOOLS.includes(input.tool_name) &&
        forkAgentBlocksNativeSubagents(scope)
        ? {
            hookSpecificOutput: {
              hookEventName: "PreToolUse" as const,
              permissionDecision: "deny" as const,
              permissionDecisionReason:
                "T3 Code's Agents settings for this thread turn off native subagents (Solo, delegation off, or Block native subagents). Do this work yourself.",
            },
          }
        : {},
    );

/** Changes when the thread's Agents settings would launch Claude differently. */
function forkAgentLaunchKey(scope: ForkAgentScope): string {
  return JSON.stringify([forkAgentInstructions(scope), forkAgentBlocksNativeSubagents(scope)]);
}

const launchKeyByOptions = new WeakMap<ClaudeAgentSdkQueryOptions, string>();

type MutableQueryOptions = {
  -readonly [K in keyof ClaudeAgentSdkQueryOptions]: ClaudeAgentSdkQueryOptions[K];
};

/** Whether Claude's system prompt already carries upstream `orchestrationInstructions.ts` guidance. */
function hasOrchestrationInstructions(
  systemPrompt: ClaudeAgentSdkQueryOptions["systemPrompt"],
): boolean {
  return (
    typeof systemPrompt === "object" &&
    systemPrompt !== null &&
    "append" in systemPrompt &&
    typeof systemPrompt.append === "string" &&
    systemPrompt.append.includes("## T3 Code orchestration")
  );
}

/**
 * Applies thread-scoped Agents instructions, PreToolUse native-subagent guard, and
 * `disallowedTools` onto a freshly constructed `ClaudeAgentSdkQueryOptions` object, and
 * records its launch key for reuse checks.
 */
export function applyAgentOptions(
  options: ClaudeAgentSdkQueryOptions,
  thread: ForkAgentThread,
  provider: ProviderDriverKind,
  backgroundMoveMarker: string,
): void {
  const scope: ForkAgentScope = {
    thread,
    provider,
    orchestrationInstructionsDelivered: hasOrchestrationInstructions(options.systemPrompt),
  };
  const mutable: MutableQueryOptions = options;
  const systemPrompt = options.systemPrompt;
  if (
    typeof systemPrompt === "object" &&
    systemPrompt !== null &&
    "append" in systemPrompt &&
    typeof systemPrompt.append === "string"
  ) {
    const markerIndex = systemPrompt.append.indexOf(backgroundMoveMarker);
    if (markerIndex !== -1) {
      const before = systemPrompt.append.slice(0, markerIndex);
      const unscopedBlock = forkAgentInstructionsBlock(undefined);
      const base =
        unscopedBlock !== "" && before.endsWith(unscopedBlock)
          ? before.slice(0, -unscopedBlock.length)
          : before;
      const scopedBlock = forkAgentInstructionsBlock(scope);
      const nextAppend = `${base}${scopedBlock}${systemPrompt.append.slice(markerIndex)}`;
      if (nextAppend !== systemPrompt.append) {
        mutable.systemPrompt = { ...systemPrompt, append: nextAppend };
      }
    }
  }
  if (forkAgentBlocksNativeSubagents(scope)) {
    mutable.disallowedTools = [...(options.disallowedTools ?? []), ...NATIVE_SUBAGENT_TOOLS];
  }
  mutable.hooks = {
    ...options.hooks,
    PreToolUse: [
      ...(options.hooks?.PreToolUse ?? []),
      {
        matcher: NATIVE_SUBAGENT_TOOLS.join("|"),
        hooks: [nativeSubagentGuard(scope)],
      },
    ],
  };
  launchKeyByOptions.set(options, forkAgentLaunchKey(scope));
}

/**
 * A changed Agents setting relaunches Claude with the new prompt, except while background
 * work runs; the PreToolUse guard and `delegate_task` refusal still apply.
 */
export const keepsLaunch = <Live extends { readonly options: ClaudeAgentSdkQueryOptions }, E, R>(
  live: Live,
  thread: ForkAgentThread,
  provider: ProviderDriverKind,
  liveProcessRunsBackgroundWork: (live: Live) => Effect.Effect<boolean, E, R>,
): Effect.Effect<boolean, E, R> => {
  const key = forkAgentLaunchKey({
    thread,
    provider,
    orchestrationInstructionsDelivered: hasOrchestrationInstructions(live.options.systemPrompt),
  });
  return launchKeyByOptions.get(live.options) === key
    ? Effect.succeed(true)
    : liveProcessRunsBackgroundWork(live);
};
