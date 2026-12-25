import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  McpServerStatus,
  SDKControlGetContextUsageResponse,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type SessionContextBreakdown,
  type SessionContextCategory,
  SessionContextCategoryKind,
  type SessionContextContributor,
  type SessionMcpServer,
} from "@t3tools/contracts/forkExports";
import {
  sessionInsightText,
  sessionInsightTokens,
  sessionMcpServer,
} from "@t3tools/provider-core/server/sessionInsights";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const isCategoryKind = Schema.is(SessionContextCategoryKind);

/** CLIs that predate `kind` mark only deferred rows; everything else used the window. */
const categoryKind = (
  category: SDKControlGetContextUsageResponse["categories"][number],
): SessionContextCategoryKind => {
  if (isCategoryKind(category.kind)) return category.kind;
  return category.isDeferred === true ? "deferred" : "used";
};

const contributor = (
  name: string,
  source: string | undefined,
  tokens: number,
): SessionContextContributor | undefined => {
  const trimmedName = sessionInsightText(name);
  if (trimmedName === undefined) {
    return undefined;
  }
  const trimmedSource = sessionInsightText(source);
  return {
    name: trimmedName,
    ...(trimmedSource === undefined ? {} : { source: trimmedSource }),
    tokens: sessionInsightTokens(tokens),
  };
};

const contributors = <A>(
  rows: ReadonlyArray<A> | undefined,
  map: (row: A) => SessionContextContributor | undefined,
): ReadonlyArray<SessionContextContributor> =>
  (rows ?? []).flatMap((row) => {
    const mapped = map(row);
    return mapped === undefined ? [] : [mapped];
  });

/**
 * MCP tools are listed by their wire name, `mcp__<server>__<tool>`, where the
 * server part has the CLI's name normalization applied. The server is shown as
 * the source, so the prefix is dropped when it matches.
 */
const mcpToolName = (name: string, serverName: string): string => {
  const prefix = `mcp__${serverName.replace(/[^a-zA-Z0-9_-]/g, "_")}__`;
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name;
};

/** Memory files under the server's home read as `~/...`, as Claude Desktop shows them. */
const homeRelativePath = (path: string): string => {
  const home = NodeOS.homedir();
  return home.length > 1 && path.startsWith(home + NodePath.sep)
    ? `~${path.slice(home.length)}`
    : path;
};

/**
 * Skill rows name the plugin that ships them at runtime, a field the SDK's
 * types do not declare yet.
 */
const skillPluginName = (skill: object): string | undefined =>
  Predicate.hasProperty(skill, "pluginName") && typeof skill.pluginName === "string"
    ? skill.pluginName
    : undefined;

/**
 * Maps the CLI's `/context` report. `rawMaxTokens` is the window the CLI
 * measures usage against, which is the autocompact window when that is on.
 * Deferred MCP tools are already counted in their own category, so only the
 * loaded ones are listed as contributors.
 */
export const claudeContextBreakdown = (
  usage: SDKControlGetContextUsageResponse,
): SessionContextBreakdown => {
  const model = sessionInsightText(usage.model);
  const categories = usage.categories.flatMap((category): Array<SessionContextCategory> => {
    const name = sessionInsightText(category.name);
    return name === undefined
      ? []
      : [{ name, tokens: sessionInsightTokens(category.tokens), kind: categoryKind(category) }];
  });
  return {
    ...(model === undefined ? {} : { model }),
    totalTokens: sessionInsightTokens(usage.totalTokens),
    maxTokens: sessionInsightTokens(usage.rawMaxTokens),
    categories,
    mcpTools: contributors(usage.mcpTools, (tool) =>
      tool.isLoaded === false
        ? undefined
        : contributor(mcpToolName(tool.name, tool.serverName), tool.serverName, tool.tokens),
    ),
    memoryFiles: contributors(usage.memoryFiles, (file) =>
      contributor(homeRelativePath(file.path), file.type, file.tokens),
    ),
    agents: contributors(usage.agents, (agent) =>
      contributor(agent.agentType, agent.source, agent.tokens),
    ),
    skills: contributors(usage.skills?.skillFrontmatter, (skill) =>
      contributor(skill.name, skillPluginName(skill) ?? skill.source, skill.tokens),
    ),
    ...autoCompact(usage),
  };
};

/**
 * Whether the CLI compacts on its own, and the token count at which it does.
 * The threshold comes only while auto-compact is on. Older CLIs send neither,
 * and a missing or sub-token value is left off.
 */
const autoCompact = (
  usage: SDKControlGetContextUsageResponse,
): Pick<SessionContextBreakdown, "autoCompactEnabled" | "autoCompactThreshold"> => {
  const enabled: unknown = usage.isAutoCompactEnabled;
  if (typeof enabled !== "boolean") return {};
  const threshold = usage.autoCompactThreshold;
  return enabled && threshold !== undefined && Number.isFinite(threshold) && threshold >= 1
    ? { autoCompactEnabled: true, autoCompactThreshold: sessionInsightTokens(threshold) }
    : { autoCompactEnabled: enabled };
};

/** Claude's server statuses match the contract's one for one. */
export const claudeMcpServers = (
  servers: ReadonlyArray<McpServerStatus>,
): ReadonlyArray<SessionMcpServer> =>
  servers.flatMap((server) => {
    const mapped = sessionMcpServer({
      name: server.name,
      status: server.status,
      error: server.error,
      version: server.serverInfo?.version,
      toolCount: server.tools?.length,
    });
    return mapped === undefined ? [] : [mapped];
  });
