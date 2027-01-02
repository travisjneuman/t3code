// oxlint-disable effecttsgo/node-builtin-import -- isolated child worker sandbox for mcp_exec requires node:child_process.
/**
 * Fork add-on(agent-instructions): hard-sandboxed Node `mcp_exec` Code Mode (`--permission`,
 * zero inherited env, 64 MiB heap, 30s timeout, 25 tool calls, 64 KiB output cap).
 */
import * as NodeChildProcess from "node:child_process";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { foldLargeToolText } from "../agent-instructions/SmartLogFolding.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { prepareAmpHandoffFromProjection } from "../orchestration-v2/forkAmpHandoff.ts";
import { readNeedsEyesProjection } from "../orchestration-v2/forkNeedsEyesProjection.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  COLD_ARCHIVE_READ_TOOL_NAME,
  ColdArchiveReadInput,
  t3ColdArchiveRead,
} from "./forkColdArchiveTool.ts";
import * as McpGateway from "./McpGateway.ts";
import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import type { StdioServer } from "./StdioMcp.ts";

export const MCP_EXEC_TOOL_NAME = "mcp_exec";
export const MCP_EXEC_MAX_WALL_TIMEOUT_MS = 30_000;
export const MCP_EXEC_MAX_SYNC_TIMEOUT_MS = 10_000;
export const MCP_EXEC_MAX_TOOL_CALLS = 25;
export const MCP_EXEC_MAX_OUTPUT_BYTES = 64 * 1024;
export const MCP_EXEC_MAX_HEAP_MB = 64;
export const MCP_EXEC_MAX_CODE_BYTES = 64 * 1024;
export const MCP_EXEC_SIGKILL_GRACE_MS = 1_500;
const MCP_EXEC_FOLD_RESULT_MAX_CHARS = 12_000;
const MCP_EXEC_FOLD_RESULT_HEAD_CHARS = 4_000;
const MCP_EXEC_FOLD_RESULT_TAIL_CHARS = 4_000;
const MCP_EXEC_FOLD_LOGS_MAX_CHARS = 8_000;
const MCP_EXEC_FOLD_LOGS_HEAD_CHARS = 3_000;
const MCP_EXEC_FOLD_LOGS_TAIL_CHARS = 3_000;
const MCP_EXEC_FOLD_LEAF_MAX_CHARS = 4_000;
const MCP_EXEC_FOLD_LEAF_HEAD_CHARS = 1_500;
const MCP_EXEC_FOLD_LEAF_TAIL_CHARS = 1_500;

const SAFE_IDENTIFIER = /^[A-Za-z0-9_.:~-]{1,128}$/;
const FORBIDDEN_RECURSIVE_TOOLS: ReadonlySet<string> = new Set([
  MCP_EXEC_TOOL_NAME,
  "tool_call",
  "tool_search",
]);

export const McpCodeModeErrorCode = Schema.Literals([
  "invalid_code",
  "timeout",
  "cancelled",
  "call_limit_exceeded",
  "output_limit_exceeded",
  "permission_denied",
  "worker_failed",
  "execution_error",
]);
export type McpCodeModeErrorCode = typeof McpCodeModeErrorCode.Type;

export class McpCodeModeError extends Schema.TaggedError<McpCodeModeError>()("McpCodeModeError", {
  code: McpCodeModeErrorCode,
  message: Schema.String,
  logs: Schema.optional(Schema.Array(Schema.String)),
  toolCallsMade: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface McpCodeModeExecInput {
  readonly code: string;
  /** Optional narrower wall timeout in ms (clamped to `<= 30_000`). */
  readonly timeoutMs?: number | undefined;
  /** Optional narrower tool call budget (clamped to `<= 25`). */
  readonly maxToolCalls?: number | undefined;
  /** Optional narrower output cap in bytes (clamped to `<= 65_536`). */
  readonly maxOutputBytes?: number | undefined;
}

export interface McpCodeModeExecResult {
  readonly result: unknown;
  readonly logs: ReadonlyArray<string>;
  readonly toolCallsMade: number;
  readonly durationMs: number;
  readonly outputBytes: number;
  readonly truncatedLogs: boolean;
}

export type AuthorizedUpstreamTarget =
  | { readonly kind: "http"; readonly route: McpGateway.McpGatewayRoute }
  | { readonly kind: "stdio"; readonly route: StdioServer };

export interface McpCodeModeDispatcher<T3Error = Error, UpstreamError = Error> {
  /**
   * Executes an allowlisted built-in T3 tool under the calling thread's
   * `McpThreadInvocationScope` (must go through `McpToolAccess`-checked handlers).
   */
  readonly callT3Tool: (input: {
    readonly scope: McpInvocationContext.McpThreadInvocationScope;
    readonly tool: string;
    readonly args: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<unknown, T3Error>;
  /**
   * Executes a tool on an upstream MCP server AFTER parent-side `McpGateway`
   * route lookup and `gatewayStillAllows` verification have succeeded.
   */
  readonly callUpstreamTool: (input: {
    readonly scope: McpInvocationContext.McpThreadInvocationScope;
    readonly server: string;
    readonly target: AuthorizedUpstreamTarget;
    readonly tool: string;
    readonly args: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<unknown, UpstreamError>;
}

/**
 * Isolated worker bootstrap evaluated via `node --permission --max-old-space-size=64 -e`.
 * Runs user snippets inside a locked-down `node:vm` context with zero ambient host globals
 * (`process`, `require`, `fetch`, `WebSocket`, `eval`, `Function`, `WebAssembly` all absent)
 * and communicates exclusively through newline-delimited JSON frames over stdin/stdout.
 */
const WORKER_BOOTSTRAP_SCRIPT = String.raw`
"use strict";
const vm = require("node:vm");
const stdin = process.stdin;
const stdout = process.stdout;
const exitProcess = process.exit.bind(process);

for (const key of ["fetch", "WebSocket", "EventSource", "XMLHttpRequest", "Request", "Response", "Headers"]) {
  try {
    delete globalThis[key];
  } catch {}
}

let nextCallId = 1;
let finished = false;
let activeContext = null;
let activeDrainScript = null;
let activeSettleCall = null;
let activeSyncTimeoutMs = 10000;

function writeFrame(frame) {
  if (finished) return;
  try {
    stdout.write(JSON.stringify(frame) + "\n");
  } catch {
    stdout.write(JSON.stringify({ type: "error", message: "Failed to serialize worker IPC frame." }) + "\n");
  }
}

function failAndExit(messageText) {
  if (finished) return;
  writeFrame({
    type: "error",
    message: typeof messageText === "string" ? messageText : String(messageText),
  });
  finished = true;
  exitProcess(1);
}

// Built inside the VM realm so no host-realm Function, Proxy, Error, or constructor is reachable.
const VM_REALM_BOOTSTRAP = [
  '"use strict";',
  "(function(hostLog, hostInvokeTool, registerSettler, hostDone, hostError) {",
  "  const _Promise = Promise;",
  "  const _Map = Map;",
  "  const _Proxy = Proxy;",
  "  const _ObjectCreate = Object.create;",
  "  const _ObjectFreeze = Object.freeze;",
  "  const _ObjectDefineProperty = Object.defineProperty;",
  "  const _JSONParse = JSON.parse;",
  "  const _JSONStringify = JSON.stringify;",
  "  const _ArrayIsArray = Array.isArray;",
  "  const _TypeError = TypeError;",
  "  const _Error = Error;",
  "  const _String = String;",
  "  const _pending = new _Map();",
  "",
  "  function formatLogArg(value) {",
  '    if (typeof value === "string") return value;',
  '    if (value === undefined) return "undefined";',
  "    try {",
  "      const json = _JSONStringify(value);",
  '      return typeof json === "string" ? json : _String(value);',
  "    } catch {",
  "      try {",
  "        return _String(value);",
  "      } catch {",
  '        return "[unprintable]";',
  "      }",
  "    }",
  "  }",
  "",
  "  function emitLog(level, args) {",
  "    const parts = [];",
  "    for (let i = 0; i < args.length; i += 1) {",
  "      parts.push(formatLogArg(args[i]));",
  "    }",
  '    hostLog(level, parts.join(" "));',
  "  }",
  "",
  "  function invokeTool(server, tool, args) {",
  '    if (typeof server !== "string" || typeof tool !== "string") {',
  '      return _Promise.reject(new _TypeError("MCP server and tool names must be strings."));',
  "    }",
  "    const normalizedArgs = args === undefined ? {} : args;",
  '    if (normalizedArgs === null || typeof normalizedArgs !== "object" || _ArrayIsArray(normalizedArgs)) {',
  '      return _Promise.reject(new _TypeError("MCP tool arguments must be a plain JSON object."));',
  "    }",
  "    let argsJson;",
  "    try {",
  "      argsJson = _JSONStringify(normalizedArgs);",
  "    } catch {",
  '      return _Promise.reject(new _TypeError("MCP tool arguments must be JSON-serializable."));',
  "    }",
  '    if (typeof argsJson !== "string") {',
  '      return _Promise.reject(new _TypeError("MCP tool arguments must be JSON-serializable."));',
  "    }",
  "    return new _Promise((resolve, reject) => {",
  "      const callId = hostInvokeTool(server, tool, argsJson);",
  '      if (typeof callId !== "number" || callId <= 0) {',
  '        reject(new _Error("Failed to dispatch MCP tool call."));',
  "        return;",
  "      }",
  "      _pending.set(callId, { resolve, reject });",
  "    });",
  "  }",
  "",
  "  registerSettler((callId, ok, payloadJsonOrError) => {",
  "    const entry = _pending.get(callId);",
  "    if (entry === undefined) return;",
  "    _pending.delete(callId);",
  "    if (ok === true) {",
  "      try {",
  "        entry.resolve(_JSONParse(payloadJsonOrError));",
  "      } catch {",
  "        entry.resolve(null);",
  "      }",
  "    } else {",
  '      entry.reject(new _Error(typeof payloadJsonOrError === "string" ? payloadJsonOrError : "MCP tool call failed."));',
  "    }",
  "  });",
  "",
  "  const blockedProps = new _Map([",
  '    ["then", true],',
  '    ["constructor", true],',
  '    ["__proto__", true],',
  '    ["prototype", true],',
  '    ["toString", true],',
  '    ["valueOf", true],',
  "  ]);",
  "",
  "  const callFn = _ObjectFreeze(function call(server, tool, args) {",
  "    return invokeTool(server, tool, args);",
  "  });",
  "",
  "  const serverProxyCache = new _Map();",
  "  const mcpProxy = _ObjectFreeze(",
  "    new _Proxy(_ObjectCreate(null), {",
  "      get(_target, serverProp) {",
  '        if (serverProp === "call") return callFn;',
  '        if (typeof serverProp !== "string" || blockedProps.has(serverProp)) return undefined;',
  "        let serverProxy = serverProxyCache.get(serverProp);",
  "        if (serverProxy === undefined) {",
  "          serverProxy = _ObjectFreeze(",
  "            new _Proxy(_ObjectCreate(null), {",
  "              get(_serverTarget, toolProp) {",
  '                if (typeof toolProp !== "string" || blockedProps.has(toolProp)) return undefined;',
  "                return (args) => invokeTool(serverProp, toolProp, args);",
  "              },",
  "            }),",
  "          );",
  "          serverProxyCache.set(serverProp, serverProxy);",
  "        }",
  "        return serverProxy;",
  "      },",
  "    }),",
  "  );",
  "",
  "  const safeConsole = _ObjectFreeze({",
  '    log: (...args) => emitLog("log", args),',
  '    info: (...args) => emitLog("log", args),',
  '    warn: (...args) => emitLog("warn", args),',
  '    error: (...args) => emitLog("error", args),',
  "  });",
  "",
  '  _ObjectDefineProperty(globalThis, "mcp", {',
  "    value: mcpProxy,",
  "    writable: false,",
  "    enumerable: true,",
  "    configurable: false,",
  "  });",
  '  _ObjectDefineProperty(globalThis, "console", {',
  "    value: safeConsole,",
  "    writable: false,",
  "    enumerable: true,",
  "    configurable: false,",
  "  });",
  "",
  "  return function attachOutcome(promise) {",
  "    _Promise.resolve(promise).then(",
  "      (value) => {",
  "        let serialized;",
  "        try {",
  '          serialized = value === undefined ? "null" : _JSONStringify(value);',
  '          if (typeof serialized !== "string") serialized = _JSONStringify(_String(value));',
  "        } catch {",
  "          try {",
  "            serialized = _JSONStringify(_String(value));",
  "          } catch {",
  '            serialized = \'"[unserializable]"\';',
  "          }",
  "        }",
  "        hostDone(serialized);",
  "      },",
  "      (error) => {",
  "        let msg;",
  "        try {",
  '          msg = error && typeof error.message === "string" ? error.message : _String(error);',
  "        } catch {",
  '          msg = "Snippet execution failed.";',
  "        }",
  "        hostError(msg);",
  "      },",
  "    );",
  "  };",
  "})",
].join("\n");

function runSnippet(code, timeoutMs) {
  activeSyncTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
      ? Math.min(Math.max(100, Math.floor(timeoutMs)), 10000)
      : 10000;

  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, {
    name: "t3-mcp-exec-sandbox",
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: "afterEvaluate",
  });
  activeContext = context;
  activeDrainScript = new vm.Script("undefined", { filename: "mcp_exec_drain.js" });

  const hostLog = (level, text) => {
    try {
      if (typeof level === "string" && typeof text === "string") {
        writeFrame({ type: "log", level, text });
      }
    } catch {}
  };

  const hostInvokeTool = (server, tool, argsJson) => {
    try {
      if (
        finished ||
        typeof server !== "string" ||
        typeof tool !== "string" ||
        typeof argsJson !== "string"
      ) {
        return -1;
      }
      const parsedArgs = JSON.parse(argsJson);
      if (parsedArgs === null || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) {
        return -1;
      }
      const id = nextCallId++;
      writeFrame({ type: "tool_call", id, server, tool, args: parsedArgs });
      return id;
    } catch {
      return -1;
    }
  };

  const registerSettler = (fn) => {
    activeSettleCall = fn;
  };

  const hostDone = (jsonStr) => {
    if (finished) return;
    let value = null;
    try {
      value = typeof jsonStr === "string" ? JSON.parse(jsonStr) : null;
    } catch {
      value = typeof jsonStr === "string" ? jsonStr : null;
    }
    writeFrame({ type: "done", value });
    finished = true;
    exitProcess(0);
  };

  const hostError = (msg) => {
    failAndExit(msg);
  };

  const bootstrapFactory = new vm.Script(VM_REALM_BOOTSTRAP, {
    filename: "mcp_exec_bootstrap.js",
  }).runInContext(context, { timeout: 2000 });
  const attachOutcome = bootstrapFactory(
    hostLog,
    hostInvokeTool,
    registerSettler,
    hostDone,
    hostError,
  );

  const wrapped = "(async () => {\n" + code + "\n})()";
  const script = new vm.Script(wrapped, { filename: "mcp_exec_snippet.js" });
  const resultPromise = script.runInContext(context, { timeout: activeSyncTimeoutMs });
  attachOutcome(resultPromise);
  activeDrainScript.runInContext(context, { timeout: activeSyncTimeoutMs });
}

let buffer = "";
stdin.setEncoding("utf8");
stdin.on("data", (chunk) => {
  buffer += chunk;
  let newlineIndex;
  while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newlineIndex);
    buffer = buffer.slice(newlineIndex + 1);
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.type === "run" && typeof message.code === "string") {
      try {
        runSnippet(message.code, message.timeoutMs);
      } catch (error) {
        failAndExit(error instanceof Error ? error.message : String(error));
      }
    } else if (message.type === "tool_result" && typeof message.id === "number") {
      if (finished || activeSettleCall === null || activeContext === null || activeDrainScript === null) {
        continue;
      }
      const payload =
        message.ok === true
          ? JSON.stringify(message.value === undefined ? null : message.value)
          : typeof message.error === "string"
            ? message.error
            : "MCP tool call failed.";
      try {
        activeSettleCall(message.id, message.ok === true, payload);
        activeDrainScript.runInContext(activeContext, { timeout: activeSyncTimeoutMs });
      } catch (error) {
        failAndExit(error instanceof Error ? error.message : String(error));
      }
    }
  }
});
stdin.resume();
`;

type WorkerIncomingFrame =
  | {
      readonly type: "tool_call";
      readonly id: number;
      readonly server: string;
      readonly tool: string;
      readonly args: Record<string, unknown>;
    }
  | { readonly type: "log"; readonly level: string; readonly text: string }
  | { readonly type: "done"; readonly value: unknown }
  | { readonly type: "error"; readonly message: string };

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseWorkerFrame(line: string): WorkerIncomingFrame | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed) || typeof parsed.type !== "string") return undefined;
  switch (parsed.type) {
    case "tool_call":
      if (
        typeof parsed.id === "number" &&
        typeof parsed.server === "string" &&
        typeof parsed.tool === "string" &&
        isPlainRecord(parsed.args)
      ) {
        return {
          type: "tool_call",
          id: parsed.id,
          server: parsed.server,
          tool: parsed.tool,
          args: parsed.args,
        };
      }
      return undefined;
    case "log":
      if (typeof parsed.level === "string" && typeof parsed.text === "string") {
        return { type: "log", level: parsed.level, text: parsed.text };
      }
      return undefined;
    case "done":
      return { type: "done", value: parsed.value };
    case "error":
      return {
        type: "error",
        message: typeof parsed.message === "string" ? parsed.message : "Snippet execution failed.",
      };
    default:
      return undefined;
  }
}

/** Sends `SIGTERM` immediately and escalates to `SIGKILL` after grace period. */
function terminateWorker(child: NodeChildProcess.ChildProcess): Effect.Effect<void> {
  return Effect.suspend(() => {
    if (child.exitCode !== null || child.signalCode !== null) return Effect.void;
    try {
      child.kill("SIGTERM");
    } catch {
      return Effect.void;
    }
    return Effect.callback<void>((resume) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resume(Effect.void);
        return;
      }
      const onExit = () => resume(Effect.void);
      child.once("exit", onExit);
      return Effect.sync(() => {
        child.off("exit", onExit);
      });
    }).pipe(
      Effect.timeoutOption(Duration.millis(MCP_EXEC_SIGKILL_GRACE_MS)),
      Effect.andThen(
        Effect.sync(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Process already exited.
            }
          }
        }),
      ),
    );
  });
}

/**
 * Authorizes an upstream MCP server call against `McpGateway` and `gatewayStillAllows`
 * for the calling thread on every single proxied invocation.
 */
export const authorizeUpstreamProxyCall = Effect.fn("forkMcpCodeMode.authorizeUpstreamProxyCall")(
  function* (scope: McpInvocationContext.McpThreadInvocationScope, server: string) {
    const gateway = yield* McpGateway.McpGateway;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    const { threadId, providerSessionId } = scope.thread;
    let target: AuthorizedUpstreamTarget | undefined;
    if (server.startsWith("~")) {
      const stdioRoutes = yield* gateway.stdio(threadId, providerSessionId);
      const stdioRoute = stdioRoutes?.get(server);
      if (stdioRoute !== undefined) {
        target = { kind: "stdio", route: stdioRoute };
      }
    } else {
      const httpRoute = yield* gateway.upstream(scope, server);
      if (httpRoute !== undefined && (yield* httpRoute.active)) {
        target = { kind: "http", route: httpRoute };
      }
    }

    if (target === undefined) {
      return yield* new McpCodeModeError({
        code: "permission_denied",
        message: `MCP server "${server}" is not routed or active for this thread.`,
      });
    }

    const currentSettings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new McpCodeModeError({
            code: "permission_denied",
            message: "Unable to verify current MCP gateway policy settings.",
            cause,
          }),
      ),
    );
    const thread = yield* projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
    const policyUpstream = target.kind === "http" ? target.route.upstream : target.route;
    if (
      !gatewayStillAllows(
        currentSettings,
        thread?.deletedAt === null ? thread : null,
        policyUpstream,
      )
    ) {
      return yield* new McpCodeModeError({
        code: "permission_denied",
        message: `MCP gateway policy no longer allows server "${server}" for this thread.`,
      });
    }

    return target;
  },
);

type ToolCallOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

function runAbortableForkedCall<R>(
  runFork: (
    effect: Effect.Effect<ToolCallOutcome, never, R>,
  ) => Fiber.Fiber<ToolCallOutcome, never>,
  effect: Effect.Effect<ToolCallOutcome, never, R>,
  signal: AbortSignal,
): Promise<ToolCallOutcome> {
  if (signal.aborted) {
    return Promise.reject(new Error("mcp_exec worker terminated before tool call started."));
  }
  const fiber = runFork(effect);
  return new Promise<ToolCallOutcome>((resolve, reject) => {
    let removeObserver: (() => void) | undefined;
    const onAbort = () => {
      removeObserver?.();
      fiber.interruptUnsafe();
      reject(new Error("mcp_exec worker terminated before tool call completed."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    removeObserver = fiber.addObserver((exit) => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) return;
      if (exit._tag === "Success") {
        resolve(exit.value);
      } else {
        resolve({ ok: false, error: "MCP tool call was cancelled." });
      }
    });
  });
}

function encodeJsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function measureEncodedJsonBytes(value: unknown): number {
  const encoded = JSON.stringify(value ?? null) ?? "null";
  return Buffer.byteLength(encoded, "utf8");
}

function foldOversizedStringLeaves(baseDir: string | null, value: unknown): unknown {
  if (typeof value === "string") {
    return foldLargeToolText(baseDir, value, {
      maxChars: MCP_EXEC_FOLD_LEAF_MAX_CHARS,
      headChars: MCP_EXEC_FOLD_LEAF_HEAD_CHARS,
      tailChars: MCP_EXEC_FOLD_LEAF_TAIL_CHARS,
    }).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => foldOversizedStringLeaves(baseDir, item));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = foldOversizedStringLeaves(baseDir, entry);
    }
    return out;
  }
  return value;
}

function foldCodeModeResult(baseDir: string | null, value: unknown): unknown {
  if (typeof value === "string") {
    return foldLargeToolText(baseDir, value, {
      maxChars: MCP_EXEC_FOLD_RESULT_MAX_CHARS,
      headChars: MCP_EXEC_FOLD_RESULT_HEAD_CHARS,
      tailChars: MCP_EXEC_FOLD_RESULT_TAIL_CHARS,
    }).text;
  }
  const serialized = JSON.stringify(value ?? null) ?? "null";
  if (serialized.length <= MCP_EXEC_FOLD_RESULT_MAX_CHARS) {
    return value;
  }
  const leafFolded = foldOversizedStringLeaves(baseDir, value);
  const leafSerialized = JSON.stringify(leafFolded ?? null) ?? "null";
  if (leafSerialized.length <= MCP_EXEC_FOLD_RESULT_MAX_CHARS) {
    return leafFolded;
  }
  const folded = foldLargeToolText(baseDir, serialized, {
    maxChars: MCP_EXEC_FOLD_RESULT_MAX_CHARS,
    headChars: MCP_EXEC_FOLD_RESULT_HEAD_CHARS,
    tailChars: MCP_EXEC_FOLD_RESULT_TAIL_CHARS,
  });
  return {
    folded: true,
    preview: folded.text,
    ...(folded.marker === undefined ? {} : { archiveMarker: folded.marker }),
    ...(folded.omittedChars === undefined ? {} : { omittedChars: folded.omittedChars }),
    ...(folded.omittedLines === undefined ? {} : { omittedLines: folded.omittedLines }),
  };
}

function foldCodeModeLogs(
  baseDir: string | null,
  entries: ReadonlyArray<string>,
): { readonly logs: ReadonlyArray<string>; readonly folded: boolean } {
  if (entries.length === 0) return { logs: entries, folded: false };
  const joined = entries.join("\n");
  if (joined.length <= MCP_EXEC_FOLD_LOGS_MAX_CHARS) {
    return { logs: entries, folded: false };
  }
  const folded = foldLargeToolText(baseDir, joined, {
    maxChars: MCP_EXEC_FOLD_LOGS_MAX_CHARS,
    headChars: MCP_EXEC_FOLD_LOGS_HEAD_CHARS,
    tailChars: MCP_EXEC_FOLD_LOGS_TAIL_CHARS,
  });
  return folded.folded ? { logs: [folded.text], folded: true } : { logs: entries, folded: false };
}

/**
 * Executes a snippet inside an isolated child Node process (`--permission`,
 * `--max-old-space-size=64`, zero inherited env) with strict parent-side MCP
 * authorization and hard timeout/call/output limits.
 */
export const executeSandboxedMcpCode = Effect.fn("forkMcpCodeMode.executeSandboxedMcpCode")(
  function* <T3Error = Error, UpstreamError = Error>(
    scope: McpInvocationContext.McpThreadInvocationScope,
    input: McpCodeModeExecInput,
    dispatcher: McpCodeModeDispatcher<T3Error, UpstreamError>,
  ): Effect.fn.Return<
    McpCodeModeExecResult,
    McpCodeModeError,
    McpGateway.McpGateway | ServerSettings.ServerSettingsService | ProjectionStore.ProjectionStoreV2
  > {
    const code = input.code;
    if (typeof code !== "string" || code.trim().length === 0) {
      return yield* new McpCodeModeError({
        code: "invalid_code",
        message: "mcp_exec requires a non-empty JavaScript snippet.",
      });
    }
    if (Buffer.byteLength(code, "utf8") > MCP_EXEC_MAX_CODE_BYTES) {
      return yield* new McpCodeModeError({
        code: "invalid_code",
        message: `mcp_exec snippet exceeds the ${MCP_EXEC_MAX_CODE_BYTES} byte limit.`,
      });
    }

    const timeoutMs = Math.min(
      MCP_EXEC_MAX_WALL_TIMEOUT_MS,
      Math.max(100, Math.floor(input.timeoutMs ?? MCP_EXEC_MAX_WALL_TIMEOUT_MS)),
    );
    const syncTimeoutMs = Math.min(timeoutMs, MCP_EXEC_MAX_SYNC_TIMEOUT_MS);
    const maxToolCalls = Math.min(
      MCP_EXEC_MAX_TOOL_CALLS,
      Math.max(1, Math.floor(input.maxToolCalls ?? MCP_EXEC_MAX_TOOL_CALLS)),
    );
    const maxOutputBytes = Math.min(
      MCP_EXEC_MAX_OUTPUT_BYTES,
      Math.max(256, Math.floor(input.maxOutputBytes ?? MCP_EXEC_MAX_OUTPUT_BYTES)),
    );

    const coldArchiveDir =
      Option.getOrNull(yield* Effect.serviceOption(ServerConfig.ServerConfig))?.stateDir ?? null;
    const services = yield* Effect.context<
      | McpGateway.McpGateway
      | ServerSettings.ServerSettingsService
      | ProjectionStore.ProjectionStoreV2
    >();
    const runFork = Effect.runForkWith(services);

    const runAuthorizedCall = (
      server: string,
      tool: string,
      args: Readonly<Record<string, unknown>>,
      signal: AbortSignal,
    ): Promise<ToolCallOutcome> => {
      if (signal.aborted) {
        return Promise.reject(new Error("mcp_exec worker terminated before tool call started."));
      }
      if (!SAFE_IDENTIFIER.test(server) || !SAFE_IDENTIFIER.test(tool)) {
        return Promise.resolve({
          ok: false,
          error: "Invalid MCP server or tool identifier.",
        });
      }
      if (FORBIDDEN_RECURSIVE_TOOLS.has(tool)) {
        return Promise.resolve({
          ok: false,
          error: `Tool "${tool}" cannot be invoked recursively from mcp_exec.`,
        });
      }

      const effect: Effect.Effect<
        unknown,
        T3Error | UpstreamError | McpCodeModeError,
        | McpGateway.McpGateway
        | ServerSettings.ServerSettingsService
        | ProjectionStore.ProjectionStoreV2
      > =
        server === "t3"
          ? dispatcher.callT3Tool({ scope, tool, args })
          : authorizeUpstreamProxyCall(scope, server).pipe(
              Effect.flatMap((target) =>
                dispatcher.callUpstreamTool({ scope, server, target, tool, args }),
              ),
            );

      return runAbortableForkedCall(
        runFork,
        effect.pipe(
          Effect.map((value): ToolCallOutcome => ({ ok: true, value })),
          Effect.catchCause((cause) => {
            const squashed = Cause.squash(cause);
            return Effect.succeed<ToolCallOutcome>({
              ok: false,
              error:
                squashed instanceof Error
                  ? squashed.message
                  : typeof squashed === "object" && squashed !== null && "message" in squashed
                    ? String((squashed as { readonly message: unknown }).message)
                    : String(squashed),
            });
          }),
        ),
        signal,
      );
    };

    const startedAt = yield* Clock.currentTimeMillis;
    const logs: Array<string> = [];
    let toolCallsMade = 0;

    const outcome = yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(
          process.execPath,
          [
            "--permission",
            "--no-warnings",
            `--max-old-space-size=${MCP_EXEC_MAX_HEAP_MB}`,
            "-e",
            WORKER_BOOTSTRAP_SCRIPT,
          ],
          {
            stdio: ["pipe", "pipe", "pipe"],
            // CRITICAL SECURITY: ZERO inherited environment variables.
            // ELECTRON_RUN_AS_NODE=1 ensures Electron desktop runs Node instead of launching a second app.
            env: { NODE_OPTIONS: "", ELECTRON_RUN_AS_NODE: "1" },
            windowsHide: true,
          },
        ),
      ),
      (child) =>
        Effect.callback<Omit<McpCodeModeExecResult, "durationMs">, McpCodeModeError>((resume) => {
          let outputBytes = 0;
          let truncatedLogs = false;
          let settled = false;
          let stderrText = "";
          let stdoutBuffer = "";
          const activeAbortControllers = new Set<AbortController>();

          const writeToWorker = (frame: unknown) => {
            if (settled || child.stdin.destroyed || !child.stdin.writable) return;
            try {
              child.stdin.write(encodeJsonLine(frame));
            } catch {
              // Worker already closed.
            }
          };

          const onStderrData = (chunk: string) => {
            if (stderrText.length < 4_096) {
              stderrText += chunk.slice(0, 4_096 - stderrText.length);
            }
          };

          const onStdoutData = (chunk: string) => {
            if (settled) return;
            stdoutBuffer += chunk;
            if (Buffer.byteLength(stdoutBuffer, "utf8") > maxOutputBytes * 2) {
              finishFailure(
                new McpCodeModeError({
                  code: "output_limit_exceeded",
                  message: `mcp_exec output exceeded the ${maxOutputBytes} byte limit.`,
                  logs,
                  toolCallsMade,
                }),
              );
              return;
            }
            let newlineIndex: number;
            while ((newlineIndex = stdoutBuffer.indexOf("\n")) !== -1) {
              const line = stdoutBuffer.slice(0, newlineIndex);
              stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
              if (!line.trim()) continue;
              const frame = parseWorkerFrame(line);
              if (frame === undefined) continue;

              if (frame.type === "log") {
                const entry = frame.level === "log" ? frame.text : `[${frame.level}] ${frame.text}`;
                const entryBytes = Buffer.byteLength(entry, "utf8");
                if (outputBytes + entryBytes <= maxOutputBytes) {
                  logs.push(entry);
                  outputBytes += entryBytes;
                } else {
                  truncatedLogs = true;
                }
              } else if (frame.type === "tool_call") {
                if (toolCallsMade >= maxToolCalls) {
                  writeToWorker({
                    type: "tool_result",
                    id: frame.id,
                    ok: false,
                    error: `Tool call limit (${maxToolCalls}) exceeded.`,
                  });
                  finishFailure(
                    new McpCodeModeError({
                      code: "call_limit_exceeded",
                      message: `mcp_exec exceeded the maximum of ${maxToolCalls} tool calls per snippet.`,
                      logs,
                      toolCallsMade,
                    }),
                  );
                  return;
                }
                toolCallsMade += 1;
                const callController = new AbortController();
                activeAbortControllers.add(callController);
                void runAuthorizedCall(
                  frame.server,
                  frame.tool,
                  frame.args,
                  callController.signal,
                ).then(
                  (callOutcome) => {
                    activeAbortControllers.delete(callController);
                    if (settled || callController.signal.aborted) return;
                    writeToWorker({
                      type: "tool_result",
                      id: frame.id,
                      ...callOutcome,
                    });
                  },
                  () => {
                    activeAbortControllers.delete(callController);
                  },
                );
              } else if (frame.type === "done") {
                const resultBytes = measureEncodedJsonBytes(frame.value ?? null);
                if (outputBytes + resultBytes > maxOutputBytes) {
                  finishFailure(
                    new McpCodeModeError({
                      code: "output_limit_exceeded",
                      message: `mcp_exec return value plus logs exceeded the ${maxOutputBytes} byte cap.`,
                      logs,
                      toolCallsMade,
                    }),
                  );
                  return;
                }
                finishSuccess({
                  result: frame.value ?? null,
                  logs,
                  toolCallsMade,
                  outputBytes: outputBytes + resultBytes,
                  truncatedLogs,
                });
                return;
              } else if (frame.type === "error") {
                finishFailure(
                  new McpCodeModeError({
                    code: "execution_error",
                    message: frame.message,
                    logs,
                    toolCallsMade,
                  }),
                );
                return;
              }
            }
          };

          const onChildError = (error: Error) => {
            finishFailure(
              new McpCodeModeError({
                code: "worker_failed",
                message: `Failed to spawn isolated mcp_exec worker: ${error.message}`,
                logs,
                toolCallsMade,
              }),
            );
          };

          const onChildClose = (exitCode: number | null, signal: NodeJS.Signals | null) => {
            if (settled) return;
            finishFailure(
              new McpCodeModeError({
                code: "worker_failed",
                message:
                  stderrText.trim().length > 0
                    ? `mcp_exec worker exited (${exitCode ?? signal ?? "unknown"}): ${stderrText.trim()}`
                    : `mcp_exec worker exited unexpectedly (${exitCode ?? signal ?? "unknown"}).`,
                logs,
                toolCallsMade,
              }),
            );
          };

          const cleanup = () => {
            child.stdout.off("data", onStdoutData);
            child.stderr.off("data", onStderrData);
            child.off("error", onChildError);
            child.off("close", onChildClose);
            stdoutBuffer = "";
            for (const controller of activeAbortControllers) {
              controller.abort();
            }
            activeAbortControllers.clear();
          };

          const finishSuccess = (result: Omit<McpCodeModeExecResult, "durationMs">) => {
            if (settled) return;
            settled = true;
            cleanup();
            resume(Effect.succeed(result));
          };

          const finishFailure = (error: McpCodeModeError) => {
            if (settled) return;
            settled = true;
            cleanup();
            resume(Effect.fail(error));
          };

          child.stderr.setEncoding("utf8");
          child.stderr.on("data", onStderrData);
          child.stdout.setEncoding("utf8");
          child.stdout.on("data", onStdoutData);
          child.on("error", onChildError);
          child.on("close", onChildClose);

          writeToWorker({ type: "run", code, timeoutMs: syncTimeoutMs });

          return Effect.sync(() => {
            settled = true;
            cleanup();
          });
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(timeoutMs),
            orElse: () =>
              Effect.fail(
                new McpCodeModeError({
                  code: "timeout",
                  message: `mcp_exec exceeded the ${timeoutMs}ms wall timeout.`,
                  logs,
                  toolCallsMade,
                }),
              ),
          }),
        ),
      (child) => terminateWorker(child),
    );

    const finishedAt = yield* Clock.currentTimeMillis;
    const foldedResult = foldCodeModeResult(coldArchiveDir, outcome.result);
    const foldedLogs = foldCodeModeLogs(coldArchiveDir, outcome.logs);
    const foldedOutputBytes =
      measureEncodedJsonBytes(foldedResult) +
      foldedLogs.logs.reduce((sum, entry) => sum + Buffer.byteLength(entry, "utf8"), 0);
    return {
      ...outcome,
      result: foldedResult,
      logs: foldedLogs.logs,
      outputBytes: Math.min(outcome.outputBytes, foldedOutputBytes),
      truncatedLogs: outcome.truncatedLogs || foldedLogs.folded,
      durationMs: Math.max(0, finishedAt - startedAt),
    };
  },
);

export const McpCodeModeToolInput = Schema.Struct({
  code: TrimmedNonEmptyString,
  timeoutMs: Schema.optional(PositiveInt),
  maxToolCalls: Schema.optional(PositiveInt),
  maxOutputBytes: Schema.optional(PositiveInt),
});

export const McpCodeModeToolResult = Schema.Struct({
  result: Schema.Unknown,
  logs: Schema.Array(Schema.String),
  toolCallsMade: NonNegativeInt,
  durationMs: NonNegativeInt,
  outputBytes: NonNegativeInt,
  truncatedLogs: Schema.Boolean,
});

export const McpCodeModeTool = Tool.make(MCP_EXEC_TOOL_NAME, {
  description:
    "Execute a short sandboxed JavaScript snippet (Node --permission, 64 MiB heap, 30s timeout, 25 tool calls, 64 KiB output) that composes read-only T3 MCP tools via mcp.call('t3', tool, args).",
  parameters: McpCodeModeToolInput,
  success: McpCodeModeToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpGateway.McpGateway,
    ServerSettings.ServerSettingsService,
    ProjectionStore.ProjectionStoreV2,
    ServerConfig.ServerConfig,
    ServerEnvironment.ServerEnvironment,
    McpInvocationContext.McpInvocationContext,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const McpCodeModeToolkit = Toolkit.make(McpCodeModeTool);

const decodeColdArchiveReadInput = Schema.decodeUnknownEffect(ColdArchiveReadInput);

export const mcpCodeModeLayer = McpToolAccess.toLayer(McpCodeModeToolkit, {
  [MCP_EXEC_TOOL_NAME]: McpToolAccess.readsAsCaller((params) =>
    Effect.gen(function* () {
      const invocation = yield* McpInvocationContext.McpInvocationContext;
      const scope = yield* McpInvocationContext.requireThreadScope(invocation, MCP_EXEC_TOOL_NAME);
      const config = yield* ServerConfig.ServerConfig;
      const environment = yield* ServerEnvironment.ServerEnvironment;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      return yield* executeSandboxedMcpCode<McpCodeModeError, McpCodeModeError>(scope, params, {
        callT3Tool: ({ tool, args }) => {
          if (tool === COLD_ARCHIVE_READ_TOOL_NAME) {
            return decodeColdArchiveReadInput(args).pipe(
              Effect.mapError(
                (error) =>
                  new McpCodeModeError({
                    code: "execution_error",
                    message: String(error),
                  }),
              ),
              Effect.flatMap((input) =>
                t3ColdArchiveRead(input).pipe(
                  Effect.provideService(ServerConfig.ServerConfig, config),
                  Effect.mapError(
                    (error) =>
                      new McpCodeModeError({
                        code: "execution_error",
                        message: error.message,
                      }),
                  ),
                ),
              ),
            );
          }
          if (tool === "t3_needs_eyes") {
            const maxItems = typeof args.maxItems === "number" ? args.maxItems : undefined;
            return readNeedsEyesProjection({ maxItems }).pipe(
              Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
              Effect.provideService(ServerEnvironment.ServerEnvironment, environment),
              Effect.mapError(
                (error) =>
                  new McpCodeModeError({
                    code: "execution_error",
                    message: error instanceof Error ? error.message : String(error),
                  }),
              ),
            );
          }
          if (tool === "t3_amp_handoff_prepare") {
            const focusPrompt = typeof args.focusPrompt === "string" ? args.focusPrompt : undefined;
            const title = typeof args.title === "string" ? args.title : undefined;
            const format =
              args.format === "packet" || args.format === "both" ? args.format : "markdown";
            return prepareAmpHandoffFromProjection(scope.thread.threadId, {
              focusPrompt,
              title,
            }).pipe(
              Effect.map((prepared) =>
                prepared === undefined
                  ? undefined
                  : {
                      nextTitle: prepared.spawnSpec.title,
                      packetDigest: prepared.spawnSpec.packetDigest,
                      ...(format === "packet" ? {} : { markdown: prepared.markdown }),
                      ...(format === "markdown" ? {} : { packet: prepared.spawnSpec.packet }),
                    },
              ),
              Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
              Effect.mapError(
                (error) =>
                  new McpCodeModeError({
                    code: "execution_error",
                    message: error instanceof Error ? error.message : String(error),
                  }),
              ),
            );
          }
          return Effect.fail(
            new McpCodeModeError({
              code: "permission_denied",
              message: `Tool "${tool}" is not in the mcp_exec read-only built-in allowlist.`,
            }),
          );
        },
        callUpstreamTool: ({ server: upstreamName }) =>
          Effect.fail(
            new McpCodeModeError({
              code: "permission_denied",
              message: `Upstream server "${upstreamName}" must be invoked directly through its routed MCP tool rather than mcp_exec.`,
            }),
          ),
      }).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: error.code === "permission_denied" ? "capability_denied" : "invalid_request",
              message: error.message,
            }),
        ),
      );
    }),
  ),
});
