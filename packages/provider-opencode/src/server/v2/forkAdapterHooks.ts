/**
 * Fork add-on(session-details): live session MCP server insights for OpenCode v2 adapter,
 * extracted from v2/adapter.ts to keep upstream diffs minimal.
 *
 * @module provider-opencode/v2/forkAdapterHooks
 */
import type { Mcp } from "@opencode/schema/mcp";
import type { SessionMcpServer } from "@t3tools/contracts/forkExports";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { sessionMcpServer } from "@t3tools/provider-core/server/sessionInsights";
import * as Effect from "effect/Effect";

const sessionMcpServers = (servers: ReadonlyArray<Mcp.Server>): ReadonlyArray<SessionMcpServer> =>
  servers.flatMap((server) => {
    const status = server.status;
    const mapped = sessionMcpServer({
      name: server.name,
      status: status.status === "needs_auth" ? "needs-auth" : status.status,
      error: "error" in status ? status.error : undefined,
    });
    return mapped === undefined ? [] : [mapped];
  });

/**
 * MCP servers are configured per location, so a thread lists those of the directory
 * its session runs in.
 */
export function makeOpenCodeSessionInsights<E>(deps: {
  readonly driver: ProviderDriverKind;
  readonly sessionIdOf: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<string, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly threads: ReadonlyMap<string, { readonly directory: string }>;
  readonly listMcpServers: (
    directory: string,
  ) => Effect.Effect<{ readonly data: ReadonlyArray<Mcp.Server> }, E>;
}): ProviderAdapter.ProviderAdapterSessionInsights {
  return {
    mcpServers: Effect.fn("OpenCode2Adapter.sessionMcpServers")(function* ({ providerThread }) {
      const sessionId = yield* deps.sessionIdOf(providerThread);
      const state = deps.threads.get(sessionId);
      if (state === undefined) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: deps.driver,
          detail: `OpenCode session ${sessionId} is not open in this provider session`,
        });
      }
      const response = yield* deps.listMcpServers(state.directory).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: deps.driver,
              detail: "OpenCode MCP server list failed",
              cause,
            }),
        ),
      );
      return sessionMcpServers(response.data);
    }),
  };
}
