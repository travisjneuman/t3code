/**
 * Fork add-on(session-details): live session insights contract interface,
 * extracted from ProviderAdapter.ts to keep upstream diffs minimal.
 *
 * @module provider-core/server/forkProviderAdapterHooks
 */
import type { SessionContextBreakdown, SessionMcpServer } from "@t3tools/contracts/forkExports";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type * as Effect from "effect/Effect";

import type { ProviderAdapterError } from "./ProviderAdapter.ts";

/**
 * What a live session reports about itself, read on demand. Each method is
 * optional: a provider implements only what its protocol exposes.
 */
export interface ProviderAdapterSessionInsights {
  /** Null when the session cannot report a breakdown right now. */
  readonly contextBreakdown?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
  }) => Effect.Effect<SessionContextBreakdown | null, ProviderAdapterError>;
  /** Null when the session has no live query to ask. */
  readonly mcpServers?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
  }) => Effect.Effect<ReadonlyArray<SessionMcpServer> | null, ProviderAdapterError>;
}
