/**
 * Fork add-on(core): CLI runtime version (host-releases) and MCP hub
 * subcommand descriptor (mcp-hub), extracted from binCli.ts.
 */
import type { mcpCommand as ForkMcpCommand } from "./cli/forkMcp.ts";
import { SERVICE_RUNTIME_VERSION } from "./cloud/runtimeVersion.ts";

export type ForkMcpSubcommand = typeof ForkMcpCommand;

export const FORK_CLI_RUNTIME_VERSION = SERVICE_RUNTIME_VERSION;

export const FORK_MCP_SUBCOMMAND_ENTRY = {
  name: "mcp",
  description: "Connect outside agents to this environment over MCP.",
  load: (): Promise<ForkMcpSubcommand> => import("./cli/forkMcp.ts").then((m) => m.mcpCommand),
} as const;
