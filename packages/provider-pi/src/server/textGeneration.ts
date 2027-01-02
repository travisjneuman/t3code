// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Fork add-on(utility-cascade): direct OpenAI-compatible REST fast path using Pi auth.json keys without changing PiTextGeneration's Effect service requirements.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@t3tools/provider-core/server/compatibility";
import { parseGenericCliVersion } from "@t3tools/provider-core/server/snapshotProbe";
import type { PiSettings } from "../settings.ts";

import { makePiRpcConnection, piRecordField, piRecordString, resolvePiModelSlug } from "./rpc.ts";
import { buildPiRpcLaunch, resolvePiLaunchArgs } from "./mcpInjection.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { isPiThinkingLevel } from "./modelCapabilities.ts";
import { runPiVersionCommand } from "./status.ts";

const PI_TIMEOUT_MS = 180_000;
const PI_VERSION_CACHE_TTL_MS = 5 * 60 * 1000; // Fork add-on(utility-cascade)
const PI_AUTH_CACHE_TTL_MS = 30_000; // Fork add-on(utility-cascade)
const DIRECT_REST_TIMEOUT_MS = 10_000; // Fork add-on(utility-cascade)
const CEREBRAS_MAX_COMPLETION_TOKENS = 1024; // Fork add-on(utility-cascade)
const GEMINI_NO_CACHE_MIN_PROMPT_CHARS = 4_000; // Fork add-on(utility-cascade)

const OPENAI_COMPAT_ENDPOINTS: Readonly<
  Record<string, { readonly url: string; readonly envVars: ReadonlyArray<string> }>
> = {
  cerebras: {
    url: "https://api.cerebras.ai/v1/chat/completions",
    envVars: ["CEREBRAS_API_KEY"],
  },
  groq: {
    url: "https://api.groq.com/openai/v1/chat/completions",
    envVars: ["GROQ_API_KEY"],
  },
  google: {
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    envVars: ["OPENROUTER_API_KEY"],
  },
  nvidia: {
    url: "https://integrate.api.nvidia.com/v1/chat/completions",
    envVars: ["NVIDIA_API_KEY"],
  },
  "openai-api": {
    url: "https://api.openai.com/v1/chat/completions",
    envVars: ["OPENAI_API_KEY"],
  },
};

let cachedPiAuth: {
  readonly path: string;
  readonly expiresAt: number;
  readonly keys: ReadonlyMap<string, string>;
} | null = null;

const piVersionCache = new Map<
  string,
  { readonly version: string | null; readonly expiresAt: number }
>();

function resolvePiAuthPath(environment: NodeJS.ProcessEnv): string {
  const customDir = environment.PI_CODING_AGENT_DIR?.trim();
  if (customDir) return NodePath.join(customDir, "auth.json");
  const home = environment.HOME?.trim() || NodeOS.homedir();
  return NodePath.join(home, ".pi", "agent", "auth.json");
}

async function readPiProviderApiKey(
  provider: string,
  environment: NodeJS.ProcessEnv,
  nowMs: number,
): Promise<string | null> {
  const endpoint = OPENAI_COMPAT_ENDPOINTS[provider];
  if (endpoint === undefined) return null;
  for (const envVar of endpoint.envVars) {
    const raw = environment[envVar]?.trim();
    if (raw && raw.length > 0) return raw;
  }
  const authPath = resolvePiAuthPath(environment);
  if (cachedPiAuth !== null && cachedPiAuth.path === authPath && nowMs < cachedPiAuth.expiresAt) {
    return cachedPiAuth.keys.get(provider) ?? null;
  }
  const keys = new Map<string, string>();
  try {
    const raw = await NodeFSP.readFile(authPath, "utf8");
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/u, ""));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof entry === "string" && entry.trim().length > 0) {
          keys.set(key, entry.trim());
        } else if (typeof entry === "object" && entry !== null) {
          const rec = entry as Record<string, unknown>;
          if (rec.type === "api_key" && typeof rec.key === "string" && rec.key.trim().length > 0) {
            keys.set(key, rec.key.trim());
          }
        }
      }
    }
  } catch {
    // Missing or unreadable auth.json falls back cleanly to Pi RPC.
  }
  cachedPiAuth = { path: authPath, expiresAt: nowMs + PI_AUTH_CACHE_TTL_MS, keys };
  return keys.get(provider) ?? null;
}

function splitDirectRestSlug(
  slug: string,
): { readonly provider: string; readonly modelId: string } | null {
  const slash = slug.indexOf("/");
  if (slash <= 0 || slash === slug.length - 1) return null;
  const provider = slug.slice(0, slash);
  const modelId = slug.slice(slash + 1);
  if (!(provider in OPENAI_COMPAT_ENDPOINTS)) return null;
  return { provider, modelId };
}

function extractChatCompletionText(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) return "";
  const choices = (payload as { readonly choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const message = (choices[0] as { readonly message?: unknown } | undefined)?.message;
  if (typeof message !== "object" || message === null) return "";
  const content = (message as { readonly content?: unknown }).content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "object" &&
        part !== null &&
        typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("")
      .trim();
  }
  return "";
}

/**
 * Fork add-on(utility-cascade): Direct OpenAI-compatible REST `/chat/completions` fast path
 * for Cerebras, Groq, Gemini 4 API, and other API-key Pi providers — eliminates fresh cold `pi`
 * CLI spawns inside the 3.5s cascade window (5x–15x lower latency).
 */
async function tryDirectPiRestTextGeneration(input: {
  readonly operation: string;
  readonly modelSlug: string;
  readonly prompt: string;
  readonly thinking: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly nowMs: number;
}): Promise<
  | { readonly kind: "skip" }
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "error"; readonly detail: string }
> {
  if (input.environment.T3_PI_DIRECT_REST === "0") return { kind: "skip" };
  const parsed = splitDirectRestSlug(input.modelSlug);
  if (parsed === null) return { kind: "skip" };
  const endpoint = OPENAI_COMPAT_ENDPOINTS[parsed.provider];
  if (endpoint === undefined) return { kind: "skip" };
  const apiKey = await readPiProviderApiKey(parsed.provider, input.environment, input.nowMs);
  if (apiKey === null) return { kind: "skip" };

  const body: Record<string, unknown> = {
    model: parsed.modelId,
    messages: [{ role: "user", content: input.prompt }],
    temperature: 0,
  };

  if (parsed.provider === "cerebras") {
    body.max_completion_tokens = CEREBRAS_MAX_COMPLETION_TOKENS;
    if (input.thinking === "off") {
      body.disable_reasoning = true;
    } else if (input.thinking === "low" || input.thinking === "minimal") {
      body.reasoning_effort = "low";
    }
  } else if (parsed.provider === "groq") {
    body.max_completion_tokens = 2048;
    if (input.thinking === "low" || input.thinking === "minimal" || input.prompt.length < 4_000) {
      body.reasoning_effort = "low";
    } else if (input.thinking === "off") {
      body.reasoning_effort = "none";
    }
  } else if (parsed.provider === "google") {
    // Ahead of Jan 12 Gemini 4 1.25x implicit cache-write surcharge on >=4K one-shot prompts.
    if (
      input.prompt.length >= GEMINI_NO_CACHE_MIN_PROMPT_CHARS &&
      /(?:gemini-4|gemini-helium)/i.test(parsed.modelId)
    ) {
      body.cache_control = { mode: "off" };
    }
    if (input.thinking === "minimal" || input.thinking === "off") {
      body.reasoning_effort = "minimal";
    } else if (input.thinking === "low") {
      body.reasoning_effort = "low";
    }
  }

  const executeFetch = async (requestBody: Record<string, unknown>) =>
    fetch(endpoint.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(DIRECT_REST_TIMEOUT_MS),
    });

  try {
    let response = await executeFetch(body);
    // If provider rejected an optional reasoning/cache_control knob with HTTP 400, retry once cleanly.
    if (
      response.status === 400 &&
      ("disable_reasoning" in body || "reasoning_effort" in body || "cache_control" in body)
    ) {
      const retryBody: Record<string, unknown> = {
        model: parsed.modelId,
        messages: [{ role: "user", content: input.prompt }],
        temperature: 0,
        ...(parsed.provider === "cerebras"
          ? { max_completion_tokens: CEREBRAS_MAX_COMPLETION_TOKENS }
          : {}),
      };
      response = await executeFetch(retryBody);
    }
    if (!response.ok) {
      return {
        kind: "error",
        detail: `Pi could not generate text: the model provider returned HTTP ${response.status}.`,
      };
    }
    const json: unknown = await response.json();
    const text = extractChatCompletionText(json);
    if (!text) {
      return { kind: "error", detail: "Pi returned empty output." };
    }
    return { kind: "ok", text };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { kind: "error", detail: "Pi direct REST request timed out." };
    }
    return { kind: "skip" };
  }
}

const isTextGenerationError = Schema.is(TextGenerationError);

// Pi's `errorMessage` is the provider's raw response text and can echo
// credentials, so only a leading HTTP status reaches the error detail.
const piTurnErrorDetail = (errorMessage: string | undefined) => {
  const status = errorMessage?.match(/^([45]\d\d)\b/)?.[1];
  return status === undefined
    ? "Pi could not generate text: the model provider reported an error."
    : `Pi could not generate text: the model provider returned HTTP ${status}.`;
};

export const makePiTextGeneration = Effect.fn("makePiTextGeneration")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv = process.env,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const rpcConcurrencyGate = Semaphore.makeUnsafe(2); // Fork add-on(utility-cascade)

  const runPiJson: TextGenerationOperations.Runner = Effect.fn("PiTextGeneration.runPiJson")(
    function* (request) {
      const { operation, cwd, prompt, modelSelection } = request;
      const thinking = getModelSelectionStringOptionValue(modelSelection, "thinking");

      // Fork add-on(utility-cascade): Direct REST fast path avoids cold Pi CLI spawn for API-key rungs.
      if (modelSelection.model !== "default") {
        const nowMs = yield* Clock.currentTimeMillis;
        const direct = yield* Effect.promise(() =>
          tryDirectPiRestTextGeneration({
            operation,
            modelSlug: modelSelection.model,
            prompt,
            thinking,
            environment,
            nowMs,
          }),
        );
        if (direct.kind === "ok") {
          return yield* TextGenerationOperations.decodeJsonReply(request, "Pi", direct.text);
        }
        if (direct.kind === "error") {
          return yield* new TextGenerationError({ operation, detail: direct.detail });
        }
      }

      if (thinking !== undefined && isPiThinkingLevel(thinking)) {
        const versionKey = piSettings.binaryPath || "pi";
        const now = yield* Clock.currentTimeMillis;
        const cached = piVersionCache.get(versionKey);
        let version: string | null;
        if (cached !== undefined && now < cached.expiresAt) {
          version = cached.version;
        } else {
          const output = yield* runPiVersionCommand(piSettings, environment, cwd).pipe(
            Effect.timeoutOption(4_000),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          version =
            Option.isSome(output) && output.value.code === 0
              ? parseGenericCliVersion(`${output.value.stdout}\n${output.value.stderr}`)
              : null;
          piVersionCache.set(versionKey, { version, expiresAt: now + PI_VERSION_CACHE_TTL_MS });
        }
        const broken =
          version === null
            ? "T3 Code could not determine the Pi version. Update Pi and try again."
            : brokenVersionDetail({
                name: "Pi",
                version,
                advisory: yield* compatibility(ProviderDriverKind.make("pi"), version),
              });
        if (broken !== undefined) {
          return yield* new TextGenerationError({ operation, detail: broken });
        }
      }

      const resolvedLaunchArgs = resolvePiLaunchArgs(piSettings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* new TextGenerationError({
          operation,
          detail: resolvedLaunchArgs.message,
        });
      }
      const launch = buildPiRpcLaunch({
        launchArgs: resolvedLaunchArgs.args,
        environment,
        mcpSession: undefined,
        extensionPath: undefined,
        ephemeral: true,
        shortLived: true,
        disableExtensions: true,
        // Background naming/content helpers must never mutate the workspace.
        disableTools: true,
      });
      return yield* rpcConcurrencyGate.withPermits(1)(
        Effect.gen(function* () {
          const connection = yield* makePiRpcConnection({
            command: piSettings.binaryPath || "pi",
            args: launch.args,
            cwd,
            env: launch.env,
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

          if (modelSelection.model !== "default") {
            // Fast path: if slug is already `provider/modelId`, skip `get_available_models` round-trip.
            const directSlash = modelSelection.model.indexOf("/");
            const parsed =
              directSlash > 0 && directSlash < modelSelection.model.length - 1
                ? {
                    provider: modelSelection.model.slice(0, directSlash),
                    modelId: modelSelection.model.slice(directSlash + 1),
                  }
                : resolvePiModelSlug(
                    modelSelection.model,
                    piRecordField(
                      yield* connection
                        .request({ type: "get_available_models" })
                        .pipe(Effect.orElseSucceed(() => undefined)),
                      "models",
                    ),
                  );
            if (parsed === null) {
              return yield* new TextGenerationError({
                operation,
                detail: `Pi model '${modelSelection.model}' must use provider/model format.`,
              });
            }
            yield* connection
              .request({ type: "set_model", provider: parsed.provider, modelId: parsed.modelId })
              .pipe(
                // Model discovery loads extensions that this background helper disables.
                Effect.mapError((error) =>
                  error._tag === "PiRpcError" && error.operation === "set_model"
                    ? new TextGenerationError({
                        operation,
                        detail:
                          `Pi rejected model '${modelSelection.model}': ${error.detail ?? "unknown error"}. ` +
                          "If the model comes from a Pi extension or package, text generation cannot use it " +
                          "because it runs Pi with --no-extensions. Pick a built-in Pi model or one defined " +
                          "in Pi's models.json.",
                        cause: error,
                      })
                    : error,
                ),
              );
          }

          if (thinking !== undefined && isPiThinkingLevel(thinking)) {
            // Pi rejects xhigh/max for models without a thinkingLevelMap entry; a stale saved
            // level falls back to Pi's default instead of failing the whole generation.
            yield* connection
              .request({ type: "set_thinking_level", level: thinking })
              .pipe(Effect.catchTags({ PiRpcError: () => Effect.void }));
          }

          yield* connection.request({ type: "prompt", message: prompt });
          // Provider failures (bad key, rate limit, 5xx) arrive on the assistant
          // `message_end`. Keep only the latest, since Pi can retry and still answer.
          let turnError: string | undefined;
          while (true) {
            const event = yield* Queue.take(connection.events);
            if (event["type"] === "agent_settled") break;
            const message = event["message"];
            if (
              event["type"] === "message_end" &&
              piRecordString(message, "role") === "assistant"
            ) {
              turnError =
                piRecordString(message, "stopReason") === "error"
                  ? piTurnErrorDetail(piRecordString(message, "errorMessage"))
                  : undefined;
            }
          }
          if (turnError !== undefined) {
            return yield* new TextGenerationError({ operation, detail: turnError });
          }
          const data = yield* connection.request({ type: "get_last_assistant_text" });
          const text =
            typeof data === "object" &&
            data !== null &&
            typeof (data as { text?: unknown }).text === "string"
              ? (data as { text: string }).text.trim()
              : "";
          if (!text) {
            return yield* new TextGenerationError({
              operation,
              detail: "Pi returned empty output.",
            });
          }
          return yield* TextGenerationOperations.decodeJsonReply(request, "Pi", text);
        }),
      );
    },
    (effect, request) => {
      const { operation } = request;
      return effect.pipe(
        Effect.timeoutOption(PI_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(new TextGenerationError({ operation, detail: "Pi request timed out." })),
            onSome: (value) => Effect.succeed(value),
          }),
        ),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "Pi text generation failed.",
                cause,
              }),
        ),
        Effect.scoped,
      );
    },
  );

  return TextGenerationOperations.fromRunner(
    "PiTextGeneration",
    TextGenerationOperations.withoutInvestigation("Pi", runPiJson),
  );
});
