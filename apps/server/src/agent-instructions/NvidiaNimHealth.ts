/**
 * Passive zero-polling circuit breaker and dynamic live-catalog ranking for NVIDIA NIM models (`nvidia/*`).
 * Fork add-on: agent-instructions.
 */
import type { ServerProviderModel } from "@t3tools/contracts/server";

const INITIAL_COOLDOWN_MS = 90_000;
const MAX_COOLDOWN_MS = 300_000;
const MAX_TRACKED_MODELS = 128;
const COOLDOWN_SCORE_PENALTY = 1_000;

const AVAILABILITY_ERROR_RE =
  /(?:\b429\b|\b503\b|\b504\b|too many requests|rate[\s_-]?limit|service unavailable|gateway timeout|overloaded|capacity|temporarily unavailable|timed out|econnreset)/i;

const NON_CHAT_UTILITY_RE =
  /(?:embed|rerank|safety[-_]?guard|topic[-_]?control|(?:^|[-_/])clip(?:$|[-_/])|video[-_]?detector|translate|gliner|ising|decider)/i;

const ULTRA_TIER_RE =
  /(?:(?:^|[-_/])550b(?:$|[-_/])|(?:^|[-_/])ultra(?:$|[-_/])|(?:^|[-_/])opus(?:$|[-_/]))/i;
const HEAVY_TIER_RE =
  /(?:(?:^|[-_/])k3(?:\.\d+)?(?:$|[-_/])|(?:^|[-_/])pro(?:$|[-_/])|step-5|(?:^|[-_/])120b(?:$|[-_/])|(?:^|[-_/])super(?:$|[-_/])|(?:^|[-_/])large(?:$|[-_/]))/i;
const MID_TIER_RE =
  /(?:qwen4|(?:^|[-_/])glm(?:$|[-_/])|laguna|inkling-2-small|(?:^|[-_/])35b(?:$|[-_/])|(?:^|[-_/])30b(?:$|[-_/])|(?:^|[-_/])coder(?:$|[-_/]))/i;
const FAST_VARIANT_RE =
  /(?:(?:^|[-_/])flash(?:$|[-_/])|(?:^|[-_/])lightning(?:$|[-_/])|(?:^|[-_/])mini(?:$|[-_/])|(?:^|[-_/])bolt(?:$|[-_/])|(?:^|[-_/])nano(?:$|[-_/])|(?:^|[-_/])lite(?:$|[-_/])|(?:^|[-_/])e\d+b(?:$|[-_/]))/i;
const BOLT_TINY_RE = /(?:(?:^|[-_/])bolt(?:$|[-_/])|(?:^|[-_/])e\d+b(?:$|[-_/]))/i;
const PARAM_SIZE_RE = /(?:^|[-_/])(\d+(?:\.\d+)?)b(?:$|[-_/])/gi;
const REASONING_NAME_RE = /(?:reasoning|thinking)/i;

interface CooldownEntry {
  readonly until: number;
  readonly failures: number;
}

export interface RankedNvidiaModel {
  readonly model: ServerProviderModel;
  readonly score: number;
  readonly coolingDown: boolean;
}

const cooldowns = new Map<string, CooldownEntry>();

function currentTimeMs(): number {
  // oxlint-disable-next-line effecttsgo/global-date -- Passive in-memory health state is called from synchronous WorkerBalance and event pump hooks.
  return Date.now();
}

function pruneCooldowns(now: number): void {
  for (const [slug, entry] of cooldowns) {
    if (entry.until <= now) {
      cooldowns.delete(slug);
    }
  }
}

export function isNvidiaModelSlug(model: string): boolean {
  return model.startsWith("nvidia/");
}

export function isNvidiaUtilitySlug(modelSlugOrId: string): boolean {
  return NON_CHAT_UTILITY_RE.test(modelSlugOrId);
}

export function isNvidiaAvailabilityError(errorText: string): boolean {
  return errorText.length > 0 && AVAILABILITY_ERROR_RE.test(errorText);
}

/**
 * Records a transient NVIDIA NIM availability error with exponential cooldown
 * (`90s -> 180s -> 300s` max). Ignores non-NVIDIA slugs and non-availability errors.
 */
export function recordNvidiaModelFailure(
  model: string,
  errorText: string,
  now: number = currentTimeMs(),
): boolean {
  if (!isNvidiaModelSlug(model) || !isNvidiaAvailabilityError(errorText)) {
    return false;
  }
  const existing = cooldowns.get(model);
  const failures =
    existing !== undefined && now < existing.until + MAX_COOLDOWN_MS ? existing.failures + 1 : 1;
  const cooldownMs = Math.min(MAX_COOLDOWN_MS, INITIAL_COOLDOWN_MS * 2 ** (failures - 1));
  const until = now + cooldownMs;

  if (cooldowns.has(model)) {
    cooldowns.delete(model);
  } else if (cooldowns.size >= MAX_TRACKED_MODELS) {
    pruneCooldowns(now);
    if (cooldowns.size >= MAX_TRACKED_MODELS) {
      const oldest = cooldowns.keys().next().value;
      if (oldest !== undefined) {
        cooldowns.delete(oldest);
      }
    }
  }
  cooldowns.set(model, { until, failures });
  return true;
}

/** Immediately clears any active cooldown for an NVIDIA model after a successful turn. */
export function recordNvidiaModelSuccess(model: string): void {
  if (!isNvidiaModelSlug(model)) {
    return;
  }
  cooldowns.delete(model);
}

export function isNvidiaModelCoolingDown(model: string, now: number = currentTimeMs()): boolean {
  if (!isNvidiaModelSlug(model)) {
    return false;
  }
  const entry = cooldowns.get(model);
  if (entry === undefined) {
    return false;
  }
  if (entry.until <= now) {
    cooldowns.delete(model);
    return false;
  }
  return true;
}

export function nvidiaModelCooldownRemainingMs(
  model: string,
  now: number = currentTimeMs(),
): number {
  if (!isNvidiaModelSlug(model)) {
    return 0;
  }
  const entry = cooldowns.get(model);
  if (entry === undefined) {
    return 0;
  }
  if (entry.until <= now) {
    cooldowns.delete(model);
    return 0;
  }
  return entry.until - now;
}

function largestParamBillions(text: string): number {
  let maxB = 0;
  PARAM_SIZE_RE.lastIndex = 0;
  for (const match of text.matchAll(PARAM_SIZE_RE)) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > maxB) {
      maxB = parsed;
    }
  }
  return maxB;
}

function hasReasoningCapability(model: ServerProviderModel): boolean {
  const descriptors = model.capabilities?.optionDescriptors;
  if (
    descriptors?.some(
      (descriptor) =>
        descriptor.id === "thinking" ||
        descriptor.id === "reasoning" ||
        descriptor.role === "reasoning",
    )
  ) {
    return true;
  }
  return REASONING_NAME_RE.test(model.slug) || REASONING_NAME_RE.test(model.name);
}

function readContextWindow(model: ServerProviderModel): number | null {
  const raw =
    model.modelMeta?.contextWindow ?? (model as { readonly contextWindow?: unknown }).contextWindow;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
}

/**
 * Deterministic dynamic strength score derived from capability metadata and generic scale/tier
 * tokens rather than a hardcoded model list.
 */
export function scoreNvidiaModel(model: ServerProviderModel): number {
  const normalized = `${model.slug} ${model.name}`.toLowerCase();
  const paramB = largestParamBillions(normalized);
  const isFastVariant = FAST_VARIANT_RE.test(normalized);

  let baseScore = 45;
  if (ULTRA_TIER_RE.test(normalized) || paramB >= 400) {
    baseScore = 100;
  } else if (HEAVY_TIER_RE.test(normalized) || paramB >= 100) {
    baseScore = 80;
    if (
      /(?:^|[-_/])k3(?:\.\d+)?(?:$|[-_/])/i.test(normalized) &&
      /(?:^|[-_/])pro(?:$|[-_/])/i.test(normalized)
    ) {
      baseScore += 5;
    }
  } else if (MID_TIER_RE.test(normalized) || paramB >= 30) {
    baseScore = 55;
  } else if (isFastVariant || (paramB > 0 && paramB < 30)) {
    baseScore = 30;
  }

  let score = baseScore;
  if (isFastVariant && baseScore > 30) {
    score -= 15;
  }
  if (BOLT_TINY_RE.test(normalized)) {
    score -= 5;
  }

  if (paramB >= 400) {
    score += 12;
  } else if (paramB >= 100) {
    score += 8;
  } else if (paramB >= 30) {
    score += 4;
  } else if (paramB >= 12) {
    score += 2;
  }

  if (hasReasoningCapability(model)) {
    score += 10;
  }

  const contextWindow = readContextWindow(model);
  if (contextWindow !== null) {
    if (contextWindow >= 900_000) {
      score += 8;
    } else if (contextWindow >= 250_000) {
      score += 4;
    } else if (contextWindow >= 120_000) {
      score += 2;
    }
  }

  return score;
}

/**
 * Ranks live `nvidia/*` chat/coding models from Pi's live catalog dynamically, excluding utility
 * models and penalizing any model currently in cooldown.
 */
export function rankNvidiaModels(
  models: ReadonlyArray<ServerProviderModel>,
  now: number = currentTimeMs(),
): ReadonlyArray<RankedNvidiaModel> {
  const ranked: Array<RankedNvidiaModel> = [];
  for (const model of models) {
    if (
      !isNvidiaModelSlug(model.slug) ||
      model.isLegacy === true ||
      isNvidiaUtilitySlug(model.slug)
    ) {
      continue;
    }
    const coolingDown = isNvidiaModelCoolingDown(model.slug, now);
    const score = scoreNvidiaModel(model) - (coolingDown ? COOLDOWN_SCORE_PENALTY : 0);
    ranked.push({ model, score, coolingDown });
  }
  ranked.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    return left.model.slug.localeCompare(right.model.slug);
  });
  return ranked;
}

/**
 * Returns `requestedModel` when it is not cooling down; otherwise returns the highest-ranked
 * non-cooling live `nvidia/*` model different from `requestedModel`, or `null` when all live
 * NVIDIA models are cooling down.
 */
export function pickHealthyNvidiaFallback(
  requestedModel: string,
  models: ReadonlyArray<ServerProviderModel>,
  now: number = currentTimeMs(),
): string | null {
  if (!isNvidiaModelCoolingDown(requestedModel, now)) {
    return requestedModel;
  }
  const ranked = rankNvidiaModels(models, now);
  const healthy = ranked.find((entry) => !entry.coolingDown && entry.model.slug !== requestedModel);
  return healthy === undefined ? null : healthy.model.slug;
}
