/**
 * Fork add-on(session-details): live session MCP server insights for CursorAdapter,
 * extracted from adapter.ts to keep upstream diffs minimal.
 *
 * @module provider-cursor/forkAdapterHooks
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { sessionConfiguredMcpServers } from "@t3tools/provider-core/server/sessionInsights";
import * as Effect from "effect/Effect";

export function makeCursorSessionInsights<McpSession>(deps: {
  readonly readMcpSession: (threadId: ThreadId) => Effect.Effect<McpSession>;
  readonly defaultThreadId: ThreadId;
  readonly getMcpServers: (session: McpSession) => Record<string, unknown> | undefined;
}): ProviderAdapter.ProviderAdapterSessionInsights {
  return {
    mcpServers: ({ providerThread }) =>
      deps
        .readMcpSession(providerThread.appThreadId ?? deps.defaultThreadId)
        .pipe(
          Effect.map((mcp) =>
            sessionConfiguredMcpServers(Object.keys(deps.getMcpServers(mcp) ?? {})),
          ),
        ),
  };
}
