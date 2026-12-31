/**
 * Fork add-on(agent-instructions): Pi RPC launch environment injection for
 * T3 agent instructions, extracted from `packages/provider-pi/src/server/mcpInjection.ts`.
 */
import {
  type ForkAgentScope,
  forkAgentInstructionsBlock,
} from "@t3tools/provider-core/server/forkAgentInstructions";
import { T3_AGENT_INSTRUCTIONS_ENV } from "./mcpExtensionSource.ts";

export interface PiRpcLaunchForkInput {
  readonly agentScope?: ForkAgentScope | undefined;
}

export function forkAgentInstructionsEnv(
  hasT3Extension: boolean,
  agentScope: ForkAgentScope | undefined,
): Record<string, string> {
  return hasT3Extension
    ? { [T3_AGENT_INSTRUCTIONS_ENV]: forkAgentInstructionsBlock(agentScope) }
    : {};
}
