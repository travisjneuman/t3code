/**
 * Fork add-on(session-details): live session MCP server insights for OpenCodeAdapter,
 * extracted from adapter.ts to keep upstream diffs minimal.
 *
 * @module provider-opencode/openCodeAdapterHooks
 */
import type { McpStatus as OpenCodeMcpStatus, OpencodeClient } from "@opencode-ai/sdk/v2";
import type { SessionMcpServer } from "@t3tools/contracts/forkExports";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { sessionMcpServer } from "@t3tools/provider-core/server/sessionInsights";
import * as Effect from "effect/Effect";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

function openCodeMcpServers(statuses: {
  readonly [name: string]: OpenCodeMcpStatus;
}): ReadonlyArray<SessionMcpServer> {
  return Object.entries(statuses).flatMap(([name, status]) => {
    const server = sessionMcpServer({
      name,
      status:
        status.status === "needs_auth" || status.status === "needs_client_registration"
          ? "needs-auth"
          : status.status,
      error: "error" in status ? status.error : undefined,
    });
    return server === undefined ? [] : [server];
  });
}

// The client is bound to the session's directory, so this lists the servers every thread
// runs with. Not logged: status errors can echo a server's configured headers.
export const makeSessionInsights = (
  driver: ProviderDriverKind,
  client: Pick<OpencodeClient, "mcp">,
): ProviderAdapter.ProviderAdapterSessionInsights => ({
  mcpServers: () =>
    OpenCodeRuntime.runOpenCodeSdk("mcp.status", (signal) =>
      client.mcp.status(undefined, { signal, throwOnError: true }),
    ).pipe(
      Effect.map((response) => openCodeMcpServers(response.data ?? {})),
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: "OpenCode MCP status request failed",
            cause,
          }),
      ),
    ),
});
