/**
 * Fork add-on(core): Hermes MCP bridge authentication (hermes) and tool-discovery
 * forge lookup gating (serve-efficiency), extracted from McpHttpServer.ts.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as HermesMcpBridge from "../hermes/HermesMcpBridge.ts";
import * as McpToolExposure from "./McpToolExposure.ts";

const messageNeedsForgeLookup = (message: unknown): boolean => {
  if (!Predicate.isReadonlyObject(message)) return false;
  const method = message.method;
  if (method === "tools/list" || method === "initialize") return true;
  if (method === "tools/call") {
    const params = message.params;
    return Predicate.isReadonlyObject(params) && params.name === McpToolExposure.TOOL_SEARCH;
  }
  return false;
};

/** Only tool-discovery requests consult `hiddenWithoutForge`; skip forge lookups on normal calls. */
export const requestNeedsForgeLookup = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  if (request.method !== "POST") return false;
  const headerMethod = request.headers["mcp-method"]?.trim();
  if (headerMethod !== undefined && headerMethod.length > 0) {
    if (headerMethod === "tools/list" || headerMethod === "initialize") return true;
    if (headerMethod !== "tools/call") return false;
    const headerName = request.headers["mcp-name"]?.trim();
    if (headerName !== undefined && headerName.length > 0) {
      return headerName === McpToolExposure.TOOL_SEARCH;
    }
  }
  const body = yield* Effect.orElseSucceed(request.json, () => undefined);
  return Array.isArray(body) ? body.some(messageNeedsForgeLookup) : messageNeedsForgeLookup(body);
});

/** Resolves a Hermes instance bridge key as its running thread, or refuses unbound calls. */
export const makeHermesBridgeResolver = Effect.gen(function* () {
  const hermesBridge = yield* Effect.serviceOption(HermesMcpBridge.HermesMcpBridge);
  return Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest, token: string) {
    if (Option.isNone(hermesBridge) || token.length === 0 || token.includes(".")) {
      return undefined;
    }
    const bridged = yield* hermesBridge.value.resolve(token);
    if (bridged === undefined) return undefined;
    if (bridged.refusal !== undefined) {
      const refused = yield* HermesMcpBridge.refuseUnboundRequest(request, bridged.refusal);
      if (refused !== undefined) return refused;
    }
    return bridged.scope;
  });
});
