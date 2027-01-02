/**
 * Fork add-on(model-brand-names,model-sorting): branded Pi model/provider labels, raw-provider
 * slug matching, server-side noise filtering for paid aggregator catalogs (OpenRouter/OpenCode),
 * configurable provider blocklisting, and live model metadata extraction (`contextWindow`,
 * `maxTokens`, `cost`, `reasoning`, `vision`).
 */
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Synchronous settings fallback for Pi model discovery filtering.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ForkServerModelMeta, ServerProviderModel } from "@t3tools/contracts/server";
import { brandPiModelName, brandProviderName } from "@t3tools/shared/modelBrandNames";

const CLOUDFLARE_PI_PROVIDERS = ["cloudflare-workers-ai", "cloudflare-ai-gateway"] as const;
const SETTINGS_BLOCKLIST_CACHE_TTL_MS = 5_000;

let cachedSettingsBlocklist: {
  readonly settingsPath: string;
  readonly expiresAt: number;
  readonly providers: ReadonlySet<string>;
} | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isZeroCostRawModel(rawModel: unknown): boolean {
  if (!isRecord(rawModel) || !isRecord(rawModel.cost)) return false;
  const input = finiteNonNeg(rawModel.cost.input);
  const output = finiteNonNeg(rawModel.cost.output);
  return input === 0 && output === 0;
}

function resolvePiSettingsPath(env: NodeJS.ProcessEnv): string {
  const customDir = env.PI_CODING_AGENT_DIR?.trim();
  if (customDir) {
    return NodePath.join(customDir, "settings.json");
  }
  const home = env.HOME?.trim() || NodeOS.homedir();
  return NodePath.join(home, ".pi", "agent", "settings.json");
}

function readSettingsBlockedProviders(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const settingsPath = resolvePiSettingsPath(env);
  const now = Date.now();
  if (
    cachedSettingsBlocklist !== null &&
    cachedSettingsBlocklist.settingsPath === settingsPath &&
    now < cachedSettingsBlocklist.expiresAt
  ) {
    return cachedSettingsBlocklist.providers;
  }

  const providers = new Set<string>();
  try {
    const raw = NodeFS.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/u, "");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && Array.isArray(parsed.blockedProviders)) {
      for (const item of parsed.blockedProviders) {
        if (typeof item === "string") {
          const trimmed = item.trim();
          if (trimmed.length > 0) providers.add(trimmed);
        }
      }
    }
  } catch {
    // Missing or unreadable settings.json leaves the default empty blocklist.
  }

  cachedSettingsBlocklist = {
    settingsPath,
    expiresAt: now + SETTINGS_BLOCKLIST_CACHE_TTL_MS,
    providers,
  };
  return providers;
}

function resolveBlockedPiProviders(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const envRaw = env.T3_PI_BLOCKED_PROVIDERS;
  const blocked =
    envRaw !== undefined
      ? new Set(
          envRaw
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
        )
      : new Set(readSettingsBlockedProviders(env));

  if (env.T3_PI_ALLOW_CLOUDFLARE === "1") {
    for (const provider of CLOUDFLARE_PI_PROVIDERS) {
      blocked.delete(provider);
    }
  }
  return blocked;
}

/**
 * Filters paid aggregator clutter at the server boundary while keeping free tiers and user providers.
 * Configure overrides via `T3_PI_SHOW_PAID_OPENROUTER`, `T3_PI_SHOW_PAID_OPENCODE`,
 * `T3_PI_BLOCKED_PROVIDERS`, `T3_PI_ALLOW_CLOUDFLARE`, or `~/.pi/agent/settings.json` `blockedProviders`.
 */
export function shouldIncludeDiscoveredPiModel(
  provider: string,
  id: string,
  rawModel: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (resolveBlockedPiProviders(env).has(provider)) {
    return false;
  }
  if (provider === "openrouter" && env.T3_PI_SHOW_PAID_OPENROUTER !== "1") {
    return id.endsWith(":free") || isZeroCostRawModel(rawModel);
  }
  if (provider === "opencode" && env.T3_PI_SHOW_PAID_OPENCODE !== "1") {
    return id.endsWith("-free") || id === "big-pickle" || isZeroCostRawModel(rawModel);
  }
  return true;
}

function extractPiModelMeta(rawModel: unknown): ForkServerModelMeta | undefined {
  if (!isRecord(rawModel)) return undefined;
  const contextWindow = positiveInt(rawModel.contextWindow);
  const maxTokens = positiveInt(rawModel.maxTokens);
  const cost = isRecord(rawModel.cost) ? rawModel.cost : undefined;
  const inputCostPerM = cost ? finiteNonNeg(cost.input) : undefined;
  const outputCostPerM = cost ? finiteNonNeg(cost.output) : undefined;
  const reasoning = typeof rawModel.reasoning === "boolean" ? rawModel.reasoning : undefined;
  const vision = Array.isArray(rawModel.input)
    ? rawModel.input.some((item) => item === "image")
    : undefined;

  if (
    contextWindow === undefined &&
    maxTokens === undefined &&
    inputCostPerM === undefined &&
    outputCostPerM === undefined &&
    reasoning === undefined &&
    vision === undefined
  ) {
    return undefined;
  }
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputCostPerM !== undefined ? { inputCostPerM } : {}),
    ...(outputCostPerM !== undefined ? { outputCostPerM } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(vision !== undefined ? { vision } : {}),
  };
}

export function brandedPiModelMetadata(
  provider: string,
  id: string,
  rawName: string | undefined,
  rawModel?: unknown,
): {
  readonly name: string;
  readonly subProvider: string;
  readonly modelMeta?: ForkServerModelMeta;
} {
  const modelMeta = extractPiModelMeta(rawModel);
  return {
    name: brandPiModelName(provider, id, rawName),
    subProvider: brandProviderName(provider),
    ...(modelMeta !== undefined ? { modelMeta } : {}),
  };
}

/** `subProvider` holds the branded display name, so match the raw provider id in the slug. */
export function hasDiscoveredPiProviderModels(
  discoveredModels: ReadonlyArray<ServerProviderModel>,
  activeProvider: string,
): boolean {
  return discoveredModels.some((model) => model.slug.startsWith(`${activeProvider}/`));
}
