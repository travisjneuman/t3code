/**
 * Fork add-on(model-brand-names,model-sorting): branded Pi model/provider labels, raw-provider
 * slug matching, server-side noise filtering for paid aggregator catalogs (OpenRouter/OpenCode),
 * configurable provider blocklisting, and live model metadata extraction (`contextWindow`,
 * `maxTokens`, `cost`, `reasoning`, `vision`).
 */
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Cached async settings refresh for Pi model discovery filtering.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ForkServerModelMeta, ServerProviderModel } from "@t3tools/contracts/server";
import { brandPiModelName, brandProviderName } from "@t3tools/shared/modelBrandNames";

const CLOUDFLARE_PI_PROVIDERS = ["cloudflare-workers-ai", "cloudflare-ai-gateway"] as const;
const SETTINGS_BLOCKLIST_CACHE_TTL_MS = 30_000;

/**
 * Paid OpenRouter meta-routers report `cost: { input: 0, output: 0 }` in raw catalogs because
 * pricing is dynamic per routed backend — never treat them as zero-cost free models.
 */
const PAID_OPENROUTER_META_ROUTERS = new Set([
  "openrouter/auto",
  "openrouter/auto-beta",
  "openrouter/auto-code",
  "openrouter/fusion",
  "openrouter/pareto-code",
  "auto",
  "auto-beta",
  "auto-code",
  "fusion",
  "pareto-code",
]);

let cachedSettingsBlocklist: {
  readonly settingsPath: string;
  readonly expiresAt: number;
  readonly providers: ReadonlySet<string>;
} | null = null;
let settingsRefreshInFlight: string | null = null;

let cachedResolvedBlockedSet: {
  readonly cacheKey: string;
  readonly settingsRef: ReadonlySet<string> | null;
  readonly blocked: ReadonlySet<string>;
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

function isPaidOpenRouterMetaRouter(id: string): boolean {
  const lower = id.trim().toLowerCase();
  if (PAID_OPENROUTER_META_ROUTERS.has(lower)) return true;
  return lower.startsWith("openrouter/auto") || lower.startsWith("auto-");
}

function isZeroCostRawModel(provider: string, id: string, rawModel: unknown): boolean {
  if (provider === "openrouter" && isPaidOpenRouterMetaRouter(id)) return false;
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

function parseBlockedProvidersFromJson(raw: string): ReadonlySet<string> {
  const providers = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/u, ""));
    if (isRecord(parsed) && Array.isArray(parsed.blockedProviders)) {
      for (const item of parsed.blockedProviders) {
        if (typeof item === "string") {
          const trimmed = item.trim();
          if (trimmed.length > 0) providers.add(trimmed);
        }
      }
    }
  } catch {
    // Malformed settings.json leaves the default empty blocklist.
  }
  return providers;
}

function scheduleAsyncSettingsRefresh(settingsPath: string): void {
  if (settingsRefreshInFlight === settingsPath) return;
  settingsRefreshInFlight = settingsPath;
  void NodeFS.promises
    .readFile(settingsPath, "utf8")
    .then(
      (raw) => parseBlockedProvidersFromJson(raw),
      () => new Set<string>(),
    )
    .then((providers) => {
      cachedSettingsBlocklist = {
        settingsPath,
        expiresAt: Date.now() + SETTINGS_BLOCKLIST_CACHE_TTL_MS,
        providers,
      };
      cachedResolvedBlockedSet = null;
    })
    .finally(() => {
      if (settingsRefreshInFlight === settingsPath) {
        settingsRefreshInFlight = null;
      }
    });
}

function readSettingsBlockedProviders(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const settingsPath = resolvePiSettingsPath(env);
  const now = Date.now();
  if (cachedSettingsBlocklist !== null && cachedSettingsBlocklist.settingsPath === settingsPath) {
    if (now >= cachedSettingsBlocklist.expiresAt) {
      // Refresh asynchronously in the background so hot discovery loops never stall on sync disk I/O.
      scheduleAsyncSettingsRefresh(settingsPath);
    }
    return cachedSettingsBlocklist.providers;
  }

  // First-ever cold read: seed synchronously once, then stay strictly async on subsequent refreshes.
  let providers: ReadonlySet<string> = new Set<string>();
  try {
    providers = parseBlockedProvidersFromJson(NodeFS.readFileSync(settingsPath, "utf8"));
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

export function resolveBlockedPiProviders(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> {
  const envRaw = env.T3_PI_BLOCKED_PROVIDERS;
  const allowCf = env.T3_PI_ALLOW_CLOUDFLARE === "1";
  const settingsRef = envRaw === undefined ? readSettingsBlockedProviders(env) : null;
  const cacheKey = `${envRaw ?? "\0settings"}\0${allowCf ? "1" : "0"}`;
  if (
    cachedResolvedBlockedSet !== null &&
    cachedResolvedBlockedSet.cacheKey === cacheKey &&
    cachedResolvedBlockedSet.settingsRef === settingsRef
  ) {
    return cachedResolvedBlockedSet.blocked;
  }

  const blocked =
    envRaw !== undefined
      ? new Set(
          envRaw
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
        )
      : new Set(settingsRef);

  if (allowCf) {
    for (const provider of CLOUDFLARE_PI_PROVIDERS) {
      blocked.delete(provider);
    }
  }
  cachedResolvedBlockedSet = { cacheKey, settingsRef, blocked };
  return blocked;
}

/**
 * Creates a reusable model inclusion predicate for a single discovery pass so the blocked-provider
 * set and env flags are resolved once instead of once per model (600–1,000x).
 */
export function createPiModelFilter(
  env: NodeJS.ProcessEnv = process.env,
): (provider: string, id: string, rawModel: unknown) => boolean {
  const blocked = resolveBlockedPiProviders(env);
  const showPaidOpenRouter = env.T3_PI_SHOW_PAID_OPENROUTER === "1";
  const showPaidOpenCode = env.T3_PI_SHOW_PAID_OPENCODE === "1";
  const showPaidKilo = env.T3_PI_SHOW_PAID_KILO === "1";

  return (provider, id, rawModel) => {
    if (blocked.has(provider)) {
      return false;
    }
    if (provider === "openrouter" && !showPaidOpenRouter) {
      if (isPaidOpenRouterMetaRouter(id)) return false;
      return id.endsWith(":free") || isZeroCostRawModel(provider, id, rawModel);
    }
    if (provider === "opencode" && !showPaidOpenCode) {
      return (
        id.endsWith("-free") ||
        id.endsWith(":free") ||
        id === "big-pickle" ||
        isZeroCostRawModel(provider, id, rawModel)
      );
    }
    if ((provider === "kilo" || provider === "kilo-gateway") && !showPaidKilo) {
      return (
        id.endsWith(":free") || id.endsWith("/free") || isZeroCostRawModel(provider, id, rawModel)
      );
    }
    return true;
  };
}

/**
 * Filters paid aggregator clutter at the server boundary while keeping free tiers and user providers.
 * Configure overrides via `T3_PI_SHOW_PAID_OPENROUTER`, `T3_PI_SHOW_PAID_OPENCODE`,
 * `T3_PI_SHOW_PAID_KILO`, `T3_PI_BLOCKED_PROVIDERS`, `T3_PI_ALLOW_CLOUDFLARE`, or
 * `~/.pi/agent/settings.json` `blockedProviders`.
 */
export function shouldIncludeDiscoveredPiModel(
  provider: string,
  id: string,
  rawModel: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return createPiModelFilter(env)(provider, id, rawModel);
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
