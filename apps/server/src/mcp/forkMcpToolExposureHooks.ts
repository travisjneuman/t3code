/**
 * Fork add-on(serve-efficiency): track whether loading searched MCP tools actually
 * adds a non-direct tool for the session before announcing `tools/list_changed`,
 * extracted from `McpToolExposure.ts`.
 *
 * @module mcp/forkMcpToolExposureHooks
 */
import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";

import { shouldSuppressListChanged } from "./forkMcpPrefixStableProxy.ts";

export function addLoadedToolsAndDetectChange(
  loaded: Map<string, Set<string>>,
  providerSessionId: string,
  names: ReadonlyArray<string>,
  directTools: ReadonlySet<string>,
  maxSessions: number,
): boolean {
  const listed = loaded.get(providerSessionId) ?? new Set<string>();
  loaded.delete(providerSessionId);
  loaded.set(providerSessionId, listed);
  let changed = false;
  for (const name of names) {
    if (!directTools.has(name) && !listed.has(name)) changed = true;
    listed.add(name);
  }
  for (const oldest of loaded.keys()) {
    if (loaded.size <= maxSessions) break;
    loaded.delete(oldest);
  }
  return changed;
}

export function loadAndAnnounceIfChanged(
  loaded: Map<string, Set<string>>,
  providerSessionId: string,
  found: ReadonlyArray<{ readonly name: string }>,
  directTools: ReadonlySet<string>,
  maxSessions: number,
  announceListChanged: () => Effect.Effect<void>,
  mode?: McpToolExposureMode,
): Effect.Effect<void> {
  if (shouldSuppressListChanged(mode)) return Effect.void;
  if (
    found.length > 0 &&
    addLoadedToolsAndDetectChange(
      loaded,
      providerSessionId,
      found.map((tool) => tool.name),
      directTools,
      maxSessions,
    )
  ) {
    return announceListChanged();
  }
  return Effect.void;
}
