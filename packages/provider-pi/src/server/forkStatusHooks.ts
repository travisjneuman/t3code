/**
 * Fork add-on(model-brand-names,model-intel): branded Pi model/provider labels, raw-provider
 * slug matching, server-side noise filtering for paid aggregator catalogs (OpenRouter/OpenCode),
 * and live model metadata extraction (`contextWindow`, `maxTokens`, `cost`, `reasoning`, `vision`).
 */
import type { ForkServerModelMeta, ServerProviderModel } from "@t3tools/contracts/server";
import { brandPiModelName, brandProviderName } from "@t3tools/shared/modelBrandNames";

const BLOCKED_RULE8_PI_PROVIDERS = new Set(["cloudflare-workers-ai", "cloudflare-ai-gateway"]);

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

/**
 * Cuts ~480 paid OpenRouter/OpenCode clutter models at the server boundary (~88% smaller WS
 * payload) while keeping all $0 free tiers and all user subscription / direct API providers.
 * Override with `T3_PI_SHOW_PAID_OPENROUTER=1` or `T3_PI_SHOW_PAID_OPENCODE=1` if ever needed.
 */
export function shouldIncludeDiscoveredPiModel(
  provider: string,
  id: string,
  rawModel: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (BLOCKED_RULE8_PI_PROVIDERS.has(provider)) {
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
