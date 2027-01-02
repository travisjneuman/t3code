/**
 * Fork add-on(core): Hermes MCP bridge authentication (hermes) and tool-discovery
 * forge lookup gating (serve-efficiency), extracted from McpHttpServer.ts.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import * as HermesMcpBridge from "../hermes/HermesMcpBridge.ts";
import {
  AmpHandoffPrepareToolkit,
  ampHandoffPrepareLayer,
} from "../orchestration-v2/forkAmpHandoff.ts";
import { NeedsEyesToolkit, needsEyesLayer } from "../orchestration-v2/forkNeedsEyesProjection.ts";
import { ColdArchiveReadToolkit, coldArchiveReadLayer } from "./forkColdArchiveTool.ts";
import { McpCodeModeToolkit, mcpCodeModeLayer } from "./forkMcpCodeMode.ts";
import { canonicalizeToolsListHttpResponse } from "./forkMcpPrefixStableProxy.ts";
import type * as McpHttpServer from "./McpHttpServer.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolExposure from "./McpToolExposure.ts";

class HermesBridgeRefusalError {
  readonly _tag = "HermesBridgeRefusalError" as const;
  readonly response: HttpServerResponse.HttpServerResponse;
  constructor(response: HttpServerResponse.HttpServerResponse) {
    this.response = response;
  }
}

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
    if (headerMethod === "tools/call") {
      const headerName = request.headers["mcp-name"]?.trim();
      if (headerName !== undefined && headerName.length > 0) {
        return headerName === McpToolExposure.TOOL_SEARCH;
      }
    } else {
      return false;
    }
  }
  const body = yield* Effect.orElseSucceed(request.json, () => undefined);
  return Array.isArray(body) ? body.some(messageNeedsForgeLookup) : messageNeedsForgeLookup(body);
});

/** Wraps `McpSessionRegistry.resolve` to also authenticate Hermes bridge keys and surface refusals. */
export const withHermesRegistry = Effect.fnUntraced(function* <
  TRegistry extends {
    readonly resolve: (
      token: string,
    ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  },
>(registry: TRegistry) {
  const hermesBridge = yield* Effect.serviceOption(HermesMcpBridge.HermesMcpBridge);
  return {
    ...registry,
    resolve: Effect.fnUntraced(function* (token: string) {
      const existing = yield* registry.resolve(token);
      if (existing !== undefined) return existing;
      if (Option.isNone(hermesBridge) || token.length === 0 || token.includes(".")) {
        return undefined;
      }
      const bridged = yield* hermesBridge.value.resolve(token);
      if (bridged === undefined) return undefined;
      if (bridged.refusal !== undefined) {
        const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
        if (Option.isSome(request)) {
          const refused = yield* HermesMcpBridge.refuseUnboundRequest(
            request.value,
            bridged.refusal,
          );
          if (refused !== undefined) {
            return yield* Effect.fail(new HermesBridgeRefusalError(refused));
          }
        }
      }
      return bridged.scope;
    }),
  };
});

/** Pipeable for `authenticateRequest` that turns Hermes bridge refusals into their HTTP response inside the span. */
export const catchHermesRefusal = <A, R>(
  effect: Effect.Effect<A, HermesBridgeRefusalError, R>,
): Effect.Effect<A | HttpServerResponse.HttpServerResponse, never, R> =>
  effect.pipe(
    Effect.catchTags({
      HermesBridgeRefusalError: (error) => Effect.succeed(error.response),
    }),
  );

/** Stabilizes buffered JSON `tools/list` responses for byte-0 KV-cache prefix preservation. */
export const stabilizeToolsListHttpResponse = canonicalizeToolsListHttpResponse;

/** Registers fork-owned MCP tools (cold archive slice/grep, sandboxed mcp_exec, needs-eyes, amp handoff). */
export const layerForkTools = (register: typeof McpHttpServer.toolkitRegistration) =>
  Layer.mergeAll(
    register(ColdArchiveReadToolkit, coldArchiveReadLayer),
    register(McpCodeModeToolkit, mcpCodeModeLayer),
    register(NeedsEyesToolkit, needsEyesLayer),
    register(AmpHandoffPrepareToolkit, ampHandoffPrepareLayer),
  );
