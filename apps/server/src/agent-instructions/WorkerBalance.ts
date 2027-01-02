/** Picks worker models by each subscription's quota pace across Codex, Antigravity (Google AI Ultra), Claude, and API targets, diversifies away from the parent orchestrator's active bucket, and fails over automatically when a lab hits its hard quota ceiling.
 * Fork add-on: agent instructions; see docs/user/agent-instructions.md.
 */
import type { AgentSettings } from "@t3tools/contracts/forkExports";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestratorMcpTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  elapsedShare,
  exhaustedUsageWindow,
  planUsageWindows,
  remainingPercent,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  isNvidiaModelCoolingDown,
  isNvidiaModelSlug,
  nvidiaModelCooldownRemainingMs,
  pickHealthyNvidiaFallback,
} from "./NvidiaNimHealth.ts";

/** Older readings say nothing about pace; stops still apply until their window resets. */
export const STALE_AFTER_MS = 30 * 60 * 1000;
const SESSION_STOP_USED_PERCENT = 90;
/** Protects interactive capacity on every balanced subscription even outside the main reserve. */
const QUOTA_HARD_STOP_USED_PERCENT = 95;
/** Another model must beat the role's target by this many points to take the worker. */
const TIE_BAND_POINTS = 10;
/** 5h session soft pre-spillover knee (70–75% used) steers bursts away before the 90% cliff. */
export const SESSION_SOFT_KNEE_START_PERCENT = 70;
export const SESSION_SOFT_KNEE_FULL_PERCENT = 75;
const SESSION_KNEE_RAMP_SLOPE = 2.5;
const SESSION_KNEE_STEEP_SLOPE = 3.5;
/** 15–20% 5h session main reserve protecting the main agent's interactive bucket. */
export const SESSION_MAIN_RESERVE_MIN_PERCENT = 15;
export const SESSION_MAIN_RESERVE_MAX_PERCENT = 20;
/** 5-minute prompt-cache affinity window and bounded bonus inside the tie band. */
export const PROMPT_CACHE_AFFINITY_WINDOW_MS = 5 * 60 * 1000;
export const PROMPT_CACHE_AFFINITY_BONUS_POINTS = 6;
const MAX_PROMPT_CACHE_AFFINITY_ENTRIES = 128;
/** Singleflight 2m-throttled burst refresh hook for swarms with >= 6 active workers. */
export const BURST_REFRESH_WORKER_THRESHOLD = 6;
export const BURST_REFRESH_THROTTLE_MS = 2 * 60 * 1000;
/** Bounded in-memory in-flight burst reservation ledger. */
export const BURST_RESERVATION_TTL_MS = 3 * 60 * 1000;
const MAX_BURST_RESERVATIONS = 128;
const BURST_RESERVATION_SESSION_WEIGHT_PERCENT = 1.5;
const BURST_RESERVATION_LONG_WEIGHT_PERCENT = 0.25;

type PaceBasis = "weekly" | "monthly" | "session";
type StopKind = "unavailable" | "quota_ceiling" | "main_reserve";
export type QuotaBillingTier = "subscription_metered" | "free_unmetered" | "paid_metered_api";

interface BurstReservationEntry {
  readonly reservationId: string;
  readonly bucketKey: string;
  readonly model: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

const burstReservations = new Map<string, BurstReservationEntry>();
const promptCacheAffinity = new Map<string, number>();
let lastBurstRefreshAtMs = 0;
let burstRefreshInFlight: Deferred.Deferred<void> | null = null;

function pruneBurstReservations(now: number): void {
  for (const [id, entry] of burstReservations) {
    if (entry.expiresAtMs <= now || entry.createdAtMs > now) {
      burstReservations.delete(id);
    }
  }
  while (burstReservations.size > MAX_BURST_RESERVATIONS) {
    const oldest = burstReservations.keys().next().value;
    if (oldest === undefined) break;
    burstReservations.delete(oldest);
  }
}

/** Records a short-lived in-flight worker reservation against a quota bucket for burst balancing. */
export function reserveWorkerBurstSlot(input: {
  readonly reservationId: string;
  readonly bucketKey: string;
  readonly model: string;
  readonly now: number;
}): void {
  pruneBurstReservations(input.now);
  burstReservations.delete(input.reservationId);
  burstReservations.set(input.reservationId, {
    reservationId: input.reservationId,
    bucketKey: input.bucketKey,
    model: input.model,
    createdAtMs: input.now,
    expiresAtMs: input.now + BURST_RESERVATION_TTL_MS,
  });
  pruneBurstReservations(input.now);
}

/** Releases an in-flight worker burst reservation early. */
export function releaseWorkerBurstSlot(reservationId: string): void {
  burstReservations.delete(reservationId);
}

/** Returns the count of active in-flight burst reservations currently targeting `bucketKey`. */
export function inFlightBucketCount(bucketKey: string, now: number): number {
  pruneBurstReservations(now);
  let count = 0;
  for (const entry of burstReservations.values()) {
    if (entry.bucketKey === bucketKey) {
      count += 1;
    }
  }
  return count;
}

/** Clears all in-memory burst reservations. */
export function clearBurstReservationLedger(): void {
  burstReservations.clear();
}

function promptCacheAffinityKey(scopeId: string, bucketKey: string, model: string): string {
  return `${scopeId}\0${bucketKey}\0${model}`;
}

function prunePromptCacheAffinity(now: number): void {
  for (const [key, lastUsedAtMs] of promptCacheAffinity) {
    if (lastUsedAtMs > now || now - lastUsedAtMs > PROMPT_CACHE_AFFINITY_WINDOW_MS) {
      promptCacheAffinity.delete(key);
    }
  }
  while (promptCacheAffinity.size > MAX_PROMPT_CACHE_AFFINITY_ENTRIES) {
    const oldest = promptCacheAffinity.keys().next().value;
    if (oldest === undefined) break;
    promptCacheAffinity.delete(oldest);
  }
}

/** Marks a bucket + model as recently dispatched within the 5-minute prompt-cache affinity window. */
export function recordPromptCacheAffinity(input: {
  readonly scopeId: string;
  readonly bucketKey: string;
  readonly model: string;
  readonly now: number;
}): void {
  prunePromptCacheAffinity(input.now);
  const key = promptCacheAffinityKey(input.scopeId, input.bucketKey, input.model);
  promptCacheAffinity.delete(key);
  promptCacheAffinity.set(key, input.now);
  prunePromptCacheAffinity(input.now);
}

/** Returns true when `(scopeId, bucketKey, model)` was dispatched within the last 5 minutes. */
export function hasWarmPromptCache(input: {
  readonly scopeId: string;
  readonly bucketKey: string;
  readonly model: string;
  readonly now: number;
}): boolean {
  prunePromptCacheAffinity(input.now);
  const lastUsedAtMs = promptCacheAffinity.get(
    promptCacheAffinityKey(input.scopeId, input.bucketKey, input.model),
  );
  return (
    lastUsedAtMs !== undefined &&
    lastUsedAtMs <= input.now &&
    input.now - lastUsedAtMs <= PROMPT_CACHE_AFFINITY_WINDOW_MS
  );
}

/** Clears the in-memory prompt-cache affinity tracker. */
export function clearPromptCacheAffinity(): void {
  promptCacheAffinity.clear();
}

/**
 * Singleflight 2-minute-throttled usage refresh hook triggered during worker bursts (`>= 6` workers).
 * Keeps `STALE_AFTER_MS = 30m` as fallback when no burst is active.
 */
export function maybeTriggerBurstQuotaRefresh<E = never>(input: {
  readonly activeWorkers: number;
  readonly now: number;
  readonly refresh: () => Effect.Effect<void, E>;
}): Effect.Effect<boolean> {
  if (input.activeWorkers < BURST_REFRESH_WORKER_THRESHOLD) {
    return Effect.succeed(false);
  }
  if (burstRefreshInFlight !== null) {
    const existing = burstRefreshInFlight;
    return Deferred.await(existing).pipe(Effect.as(false));
  }
  if (
    lastBurstRefreshAtMs > 0 &&
    lastBurstRefreshAtMs <= input.now &&
    input.now - lastBurstRefreshAtMs < BURST_REFRESH_THROTTLE_MS
  ) {
    return Effect.succeed(false);
  }
  return Effect.gen(function* () {
    const deferred = yield* Deferred.make<void>();
    burstRefreshInFlight = deferred;
    lastBurstRefreshAtMs = input.now;
    yield* input.refresh().pipe(
      Effect.ignoreCause,
      Effect.ensuring(
        Effect.suspend(() => {
          if (burstRefreshInFlight === deferred) {
            burstRefreshInFlight = null;
          }
          return Deferred.succeed(deferred, undefined).pipe(Effect.asVoid);
        }),
      ),
    );
    return true;
  });
}

/** Resets burst refresh throttling state. */
export function resetBurstRefreshState(): void {
  lastBurstRefreshAtMs = 0;
  burstRefreshInFlight = null;
}

function isFreeUnmeteredModelSlug(normalized: string): boolean {
  if (isNvidiaModelSlug(normalized)) return true;
  if (normalized === "openrouter/free") return true;
  if (normalized.startsWith("openrouter/") && normalized.endsWith(":free")) return true;
  if (normalized.startsWith("cerebras/")) return true;
  if (normalized.startsWith("groq/")) return true;
  if (
    (normalized.startsWith("kilo/") || normalized.startsWith("kilo-gateway/")) &&
    (normalized.endsWith(":free") || normalized.endsWith("/free"))
  ) {
    return true;
  }
  if (
    normalized.startsWith("opencode/") &&
    (normalized === "opencode/big-pickle" ||
      normalized.endsWith(":free") ||
      normalized.endsWith("-free") ||
      normalized.endsWith("/free"))
  ) {
    return true;
  }
  return false;
}

/**
 * Classifies a provider/model into its billing tier so free unmetered targets
 * (`nvidia/*`, `openrouter/*:free`, `cerebras/*`, `groq/*`, `opencode/*` free tiers,
 * and zero-cost catalog models) stay separated from paid metered API models.
 */
export function classifyBillingTier(
  provider: ServerProvider,
  model: string,
  hasMeteredQuota: boolean,
): QuotaBillingTier {
  if (hasMeteredQuota) return "subscription_metered";
  const normalized = model.trim().toLowerCase();
  if (isFreeUnmeteredModelSlug(normalized)) return "free_unmetered";
  const matched = provider.models.find(
    (entry) =>
      entry.slug.trim().toLowerCase() === normalized ||
      entry.aliases?.some((alias) => alias.trim().toLowerCase() === normalized),
  );
  if (matched?.modelMeta?.inputCostPerM === 0 && matched?.modelMeta?.outputCostPerM === 0) {
    return "free_unmetered";
  }
  if (provider.driver === "pi") {
    return "paid_metered_api";
  }
  return "subscription_metered";
}

function sessionSoftKneePenalty(usedPercent: number): number {
  if (usedPercent < SESSION_SOFT_KNEE_START_PERCENT) return 0;
  const kneeSpan = SESSION_SOFT_KNEE_FULL_PERCENT - SESSION_SOFT_KNEE_START_PERCENT;
  if (usedPercent <= SESSION_SOFT_KNEE_FULL_PERCENT) {
    return (usedPercent - SESSION_SOFT_KNEE_START_PERCENT) * SESSION_KNEE_RAMP_SLOPE;
  }
  return (
    kneeSpan * SESSION_KNEE_RAMP_SLOPE +
    (usedPercent - SESSION_SOFT_KNEE_FULL_PERCENT) * SESSION_KNEE_STEEP_SLOPE
  );
}

function sessionMainReservePercent(mainReservePercent: number): number {
  if (mainReservePercent <= 0) return 0;
  return Math.min(
    SESSION_MAIN_RESERVE_MAX_PERCENT,
    Math.max(SESSION_MAIN_RESERVE_MIN_PERCENT, Math.round(mainReservePercent * 0.72)),
  );
}

interface Standing {
  readonly selection: ModelSelection;
  /** Original cooling-down NVIDIA NIM slug when substituted with a healthy live sibling. */
  readonly nvidiaFailoverFrom?: string;
  /** Why the model takes no workers right now. */
  readonly stop: string | null;
  /** Category of stop so quota-window failover distinguishes hard ceilings from reserve/offline. */
  readonly stopKind: StopKind | null;
  /** Compact hard-ceiling descriptor for failover logs (e.g. "92% session", "96% weekly"). */
  readonly ceilingLabel: string | null;
  /** Effective spare score: `Math.min(weeklySpare, sessionRunwayScore)` plus prompt-cache affinity when below the 5h soft knee. */
  readonly spare: number | null;
  /** Remaining percent on the governing quota window, when metered. */
  readonly remaining: number | null;
  /** Which quota window governs `spare` and `remaining`. */
  readonly paceBasis: PaceBasis | null;
  /** True when the provider reports live subscription quota windows for this model. */
  readonly hasMeteredQuota: boolean;
  /** Billing classification enforcing free-tier / cost-guard policy (never auto-failover onto paid metered APIs by default). */
  readonly billingTier: QuotaBillingTier;
  /** Effective 5h session usage percent (including in-flight burst reservations), when metered. */
  readonly effectiveSessionUsedPercent: number | null;
}

const label = (selection: Pick<ModelSelection, "instanceId" | "model">) =>
  `${selection.instanceId}/${selection.model}`;

const points = (spare: number, basis: PaceBasis = "weekly") =>
  `${spare >= 0 ? "+" : ""}${Math.round(spare)} points against ${basis} pace`;

const standingSummary = (entry: Standing): string => {
  if (entry.spare !== null && entry.paceBasis !== null) {
    const rem = entry.remaining === null ? "" : `${entry.remaining}% left, `;
    return `${rem}${points(entry.spare, entry.paceBasis)}`;
  }
  if (entry.nvidiaFailoverFrom !== undefined) {
    return `healthy NVIDIA NIM fallback for ${entry.nvidiaFailoverFrom}`;
  }
  if (entry.billingTier === "free_unmetered") {
    return "free unmetered target";
  }
  if (entry.billingTier === "paid_metered_api") {
    return "paid metered API target";
  }
  return "no fresh usage reading";
};

function resolveAntigravityFamily(
  provider: ServerProvider,
  model: string,
): "gemini" | "3p" | undefined {
  const matched = provider.models.find(
    (entry) => entry.slug === model || entry.aliases?.includes(model),
  );
  const candidates = [matched?.slug, matched?.name, model]
    .filter((value): value is string => value !== undefined && value.trim().length > 0)
    .map((value) => value.trim().toLowerCase());
  for (const candidate of candidates) {
    if (
      /(?:^|[\s/_(-])(?:claude|opus|sonnet|haiku|gpt|codex|o[134](?:$|-)|anthropic|openai)(?:$|[\s/_\-).])/.test(
        candidate,
      )
    ) {
      return "3p";
    }
  }
  for (const candidate of candidates) {
    if (
      /(?:^|[\s/_(-])(?:gemini|neon|carbon|helium|hydrogen)(?:$|[\s/_\-).])/.test(candidate) ||
      candidate.includes("gemini")
    ) {
      return "gemini";
    }
  }
  return undefined;
}

function antigravityWindowBucket(
  window: Pick<ServerProviderUsageWindow, "id" | "label">,
): "gemini" | "3p" | undefined {
  const id = window.id.trim().toLowerCase();
  if (id === "gemini" || id.startsWith("gemini-")) return "gemini";
  if (id === "3p" || id.startsWith("3p-")) return "3p";
  const windowLabel = window.label.trim().toLowerCase();
  if (windowLabel === "gemini" || windowLabel.startsWith("gemini ")) return "gemini";
  if (
    windowLabel.startsWith("claude") ||
    windowLabel.startsWith("gpt") ||
    windowLabel.startsWith("3p") ||
    windowLabel.includes("claude and gpt") ||
    windowLabel.includes("third-party") ||
    windowLabel.includes("3rd-party")
  ) {
    return "3p";
  }
  return undefined;
}

function antigravityWindowMatchesModel(
  provider: ServerProvider,
  window: ServerProviderUsageWindow,
  model: string | null,
): boolean {
  if (provider.driver !== "antigravity" || model === null) return true;
  const pool = antigravityWindowBucket(window);
  if (pool === undefined) return true;
  const family = resolveAntigravityFamily(provider, model);
  if (family === undefined) return true;
  return pool === family;
}

/**
 * Identifies the independent quota bucket a selection draws from.
 * For Antigravity, Gemini (`gemini-*`) and 3P (`3p-*`) are strictly separate buckets
 * so reserve, failover, and orchestrator-spend diversification never bleed between them.
 */
export function quotaBucketKey(
  providers: ReadonlyArray<ServerProvider>,
  selection: Pick<ModelSelection, "instanceId" | "model">,
  providerOverride?: ServerProvider,
): string {
  const provider =
    providerOverride ?? providers.find((entry) => entry.instanceId === selection.instanceId);
  if (provider?.driver === "antigravity") {
    const family = resolveAntigravityFamily(provider, selection.model);
    return family === undefined ? selection.instanceId : `${selection.instanceId}:${family}`;
  }
  return selection.instanceId;
}

function liveWindows(
  provider: ServerProvider,
  model: string | null,
  now: number,
): ReadonlyArray<ServerProviderUsageWindow> {
  const windows = planUsageWindows(provider.driver, provider.usageLimits?.windows ?? []);
  return windows.filter(
    (window) =>
      windowLimitsModel(window, model) &&
      antigravityWindowMatchesModel(provider, window, model) &&
      (model === null || window.modelIds === undefined || window.modelIds.includes(model)) &&
      (model === null ||
        window.providerIds === undefined ||
        window.providerIds.includes(model.split("/")[0] ?? "")) &&
      !(window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now),
  );
}

function windowSpare(window: ServerProviderUsageWindow, now: number): number | null {
  const elapsed = elapsedShare(window, now);
  if (elapsed !== null) {
    return remainingPercent(window) - (1 - elapsed) * 100;
  }
  // An untouched rolling bucket (e.g. Antigravity reporting no reset_time yet) has 100% room.
  if (window.resetsAt === undefined && window.usedPercent <= 0) {
    return 0;
  }
  return null;
}

interface QuotaMetrics {
  readonly basis: PaceBasis | null;
  readonly spare: number | null;
  readonly remaining: number | null;
  readonly longBasis: "weekly" | "monthly" | null;
  readonly longRemaining: number | null;
  readonly sessionRemaining: number | null;
  readonly effectiveSessionUsedPercent: number | null;
}

function computeQuotaMetrics(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
  inFlightCount = 0,
): QuotaMetrics {
  let longBasis: "weekly" | "monthly" | null = null;
  let longRemaining: number | null = null;
  let longSpare: number | null = null;

  for (const basis of ["weekly", "monthly"] as const) {
    const matching = windows.filter((window) => window.kind === basis);
    if (matching.length === 0) continue;
    longBasis = basis;
    longRemaining = Math.min(...matching.map(remainingPercent));
    for (const window of matching) {
      const value = windowSpare(window, now);
      if (value === null) continue;
      const adjusted = value - inFlightCount * BURST_RESERVATION_LONG_WEIGHT_PERCENT;
      longSpare = longSpare === null ? adjusted : Math.min(longSpare, adjusted);
    }
    break;
  }

  const sessionWindows = windows.filter((window) => window.kind === "session");
  let sessionRemaining: number | null = null;
  let effectiveSessionUsedPercent: number | null = null;
  let sessionRunwayScore: number | null = null;

  if (sessionWindows.length > 0) {
    sessionRemaining = Math.min(...sessionWindows.map(remainingPercent));
    for (const window of sessionWindows) {
      const rawUsed = Math.max(0, Math.min(100, window.usedPercent));
      const effectiveUsed = Math.min(
        100,
        rawUsed + inFlightCount * BURST_RESERVATION_SESSION_WEIGHT_PERCENT,
      );
      effectiveSessionUsedPercent =
        effectiveSessionUsedPercent === null
          ? effectiveUsed
          : Math.max(effectiveSessionUsedPercent, effectiveUsed);

      const rawPaceSpare = windowSpare(window, now);
      const kneePenalty = sessionSoftKneePenalty(effectiveUsed);
      let candidateScore: number | null = null;
      if (rawPaceSpare !== null) {
        candidateScore =
          rawPaceSpare - inFlightCount * BURST_RESERVATION_SESSION_WEIGHT_PERCENT - kneePenalty;
      } else if (kneePenalty > 0) {
        candidateScore =
          100 - effectiveUsed - (100 - SESSION_SOFT_KNEE_START_PERCENT) - kneePenalty;
      }
      if (candidateScore !== null) {
        sessionRunwayScore =
          sessionRunwayScore === null
            ? candidateScore
            : Math.min(sessionRunwayScore, candidateScore);
      }
    }
  }

  let spare: number | null;
  let basis: PaceBasis | null;
  if (longSpare !== null && sessionRunwayScore !== null) {
    spare = Math.min(longSpare, sessionRunwayScore);
    basis = sessionRunwayScore < longSpare ? "session" : longBasis;
  } else if (sessionRunwayScore !== null) {
    spare = sessionRunwayScore;
    basis = "session";
  } else if (longSpare !== null) {
    spare = longSpare;
    basis = longBasis;
  } else {
    spare = null;
    basis = longBasis ?? (sessionWindows.length > 0 ? "session" : null);
  }

  const remaining = basis === "session" ? sessionRemaining : (longRemaining ?? sessionRemaining);

  return {
    basis,
    spare,
    remaining,
    longBasis,
    longRemaining,
    sessionRemaining,
    effectiveSessionUsedPercent,
  };
}

export interface Context {
  readonly settings: Pick<
    AgentSettings,
    "agentWorkerBalanceModels" | "agentMainReservePercent" | "workerQuotaFailoverEnabled"
  > & {
    readonly allowPaidApiFailover?: boolean;
  };
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly now: number;
  /** The thread's agent: its subscription keeps the reserve. */
  readonly mainInstanceId: ProviderInstanceId;
  /** The thread's agent's model selection, used to scope Antigravity reserve per bucket. */
  readonly mainSelection?: ModelSelection;
  /** The delegating parent thread's model selection, used for orchestrator-spend diversification. */
  readonly parentModelSelection?: ModelSelection;
  /** The delegating parent thread's resolved provider, when available. */
  readonly parentProvider?: ServerProvider;
  /** Server-configured fallback model (e.g. Pi) for quota failover when no subscription has room. */
  readonly fallbackModelSelection?: ModelSelection | null;
  /** Free-tier / cost-guard override: false by default; auto-failover never uses paid metered APIs unless true. */
  readonly allowPaidApiFailover?: boolean;
  /** Scope key (typically root or parent thread id) for 5-minute prompt-cache affinity bonuses. */
  readonly affinityScopeId?: string;
  /** Optional explicit in-flight burst worker counts per quota bucket (merged with in-memory ledger). */
  readonly inFlightByBucket?: Readonly<Record<string, number>>;
}

function allowsPaidApiFailover(context: Context): boolean {
  return context.allowPaidApiFailover === true || context.settings.allowPaidApiFailover === true;
}

function isAutoFailoverEligible(context: Context, entry: Standing): boolean {
  return entry.billingTier !== "paid_metered_api" || allowsPaidApiFailover(context);
}

function matchesMainReserveBucket(context: Context, selection: ModelSelection): boolean {
  if (context.mainSelection !== undefined) {
    return (
      quotaBucketKey(context.providers, selection) ===
      quotaBucketKey(context.providers, context.mainSelection)
    );
  }
  return selection.instanceId === context.mainInstanceId;
}

function parentQuotaBucket(context: Context): string | null {
  const parentSelection = context.parentModelSelection ?? context.mainSelection;
  if (parentSelection !== undefined) {
    return quotaBucketKey(context.providers, parentSelection, context.parentProvider);
  }
  if (context.parentProvider !== undefined) {
    return context.parentProvider.instanceId;
  }
  return context.mainInstanceId;
}

function standing(context: Context, selection: ModelSelection): Standing {
  const provider = context.providers.find((entry) => entry.instanceId === selection.instanceId);
  if (provider === undefined || !provider.enabled || !isProviderAvailable(provider)) {
    return {
      selection,
      stop: "not available",
      stopKind: "unavailable",
      ceilingLabel: null,
      spare: null,
      remaining: null,
      paceBasis: null,
      hasMeteredQuota: false,
      billingTier:
        provider === undefined
          ? "subscription_metered"
          : classifyBillingTier(provider, selection.model, false),
      effectiveSessionUsedPercent: null,
    };
  }
  if (
    provider.driver === "pi" &&
    isNvidiaModelSlug(selection.model.trim().toLowerCase()) &&
    isNvidiaModelCoolingDown(selection.model, context.now)
  ) {
    const fallbackModel = pickHealthyNvidiaFallback(selection.model, provider.models, context.now);
    if (fallbackModel !== null && fallbackModel !== selection.model) {
      return {
        selection: { ...selection, model: fallbackModel },
        nvidiaFailoverFrom: selection.model,
        stop: null,
        stopKind: null,
        ceilingLabel: null,
        spare: null,
        remaining: null,
        paceBasis: null,
        hasMeteredQuota: false,
        billingTier: "free_unmetered",
        effectiveSessionUsedPercent: null,
      };
    }
    const remainingSec = Math.max(
      1,
      Math.ceil(nvidiaModelCooldownRemainingMs(selection.model, context.now) / 1000),
    );
    return {
      selection,
      stop: `NVIDIA NIM cooling down (${remainingSec}s left; all live NVIDIA models in cooldown)`,
      stopKind: "quota_ceiling",
      ceilingLabel: "NVIDIA NIM rate limit",
      spare: null,
      remaining: 0,
      paceBasis: null,
      hasMeteredQuota: false,
      billingTier: "free_unmetered",
      effectiveSessionUsedPercent: null,
    };
  }
  const windows = liveWindows(provider, selection.model, context.now);
  const hasMeteredQuota = windows.length > 0;
  const billingTier = classifyBillingTier(provider, selection.model, hasMeteredQuota);
  const limits = provider.usageLimits;
  const exhausted =
    limits === undefined
      ? undefined
      : exhaustedUsageWindow(
          { ...provider, usageLimits: { ...limits, windows: [...windows] } },
          context.now,
          selection.model,
        );
  if (exhausted !== undefined) {
    const pct = Math.min(100, Math.round(exhausted.usedPercent));
    const basisName = exhausted.kind === "other" ? exhausted.label.toLowerCase() : exhausted.kind;
    return {
      selection,
      stop: `${exhausted.label} limit reached`,
      stopKind: "quota_ceiling",
      ceilingLabel: `${pct}% ${basisName}`,
      spare: null,
      remaining: 0,
      paceBasis: exhausted.kind === "other" ? null : exhausted.kind,
      hasMeteredQuota,
      billingTier,
      effectiveSessionUsedPercent: exhausted.kind === "session" ? pct : null,
    };
  }
  const session = windows.find(
    (window) =>
      window.kind === "session" &&
      window.overageAllowed !== true &&
      window.usedPercent >= SESSION_STOP_USED_PERCENT,
  );
  if (session !== undefined) {
    const pct = Math.round(session.usedPercent);
    return {
      selection,
      stop: `${session.label} ${pct}% used (hard stop at ${SESSION_STOP_USED_PERCENT}%)`,
      stopKind: "quota_ceiling",
      ceilingLabel: `${pct}% session`,
      spare: null,
      remaining: remainingPercent(session),
      paceBasis: "session",
      hasMeteredQuota,
      billingTier,
      effectiveSessionUsedPercent: pct,
    };
  }
  const hardStoppedQuota = windows.find(
    (window): window is ServerProviderUsageWindow & { readonly kind: "weekly" | "monthly" } =>
      (window.kind === "weekly" || window.kind === "monthly") &&
      window.overageAllowed !== true &&
      window.usedPercent >= QUOTA_HARD_STOP_USED_PERCENT,
  );
  if (hardStoppedQuota !== undefined) {
    const pct = Math.round(hardStoppedQuota.usedPercent);
    return {
      selection,
      stop: `${hardStoppedQuota.label} ${pct}% used (hard stop at ${QUOTA_HARD_STOP_USED_PERCENT}%)`,
      stopKind: "quota_ceiling",
      ceilingLabel: `${pct}% ${hardStoppedQuota.kind}`,
      spare: null,
      remaining: remainingPercent(hardStoppedQuota),
      paceBasis: hardStoppedQuota.kind,
      hasMeteredQuota,
      billingTier,
      effectiveSessionUsedPercent: null,
    };
  }
  const bucketKey = quotaBucketKey(context.providers, selection, provider);
  const inFlightCount =
    inFlightBucketCount(bucketKey, context.now) + (context.inFlightByBucket?.[bucketKey] ?? 0);
  const metrics = computeQuotaMetrics(windows, context.now, inFlightCount);
  const reserve = context.settings.agentMainReservePercent;
  const sessionReserve = sessionMainReservePercent(reserve);
  if (reserve > 0 && matchesMainReserveBucket(context, selection)) {
    if (metrics.sessionRemaining !== null && metrics.sessionRemaining <= sessionReserve) {
      return {
        selection,
        stop: `your own subscription has ${metrics.sessionRemaining}% of its 5h session left (session reserve ${sessionReserve}%)`,
        stopKind: "main_reserve",
        ceilingLabel: null,
        spare: null,
        remaining: metrics.sessionRemaining,
        paceBasis: "session",
        hasMeteredQuota,
        billingTier,
        effectiveSessionUsedPercent: metrics.effectiveSessionUsedPercent,
      };
    }
    if (
      metrics.longRemaining !== null &&
      metrics.longBasis !== null &&
      metrics.longRemaining <= reserve
    ) {
      const periodLabel = metrics.longBasis === "weekly" ? "week" : "month";
      return {
        selection,
        stop: `your own subscription has ${metrics.longRemaining}% of its ${periodLabel} left (reserve ${reserve}%)`,
        stopKind: "main_reserve",
        ceilingLabel: null,
        spare: null,
        remaining: metrics.longRemaining,
        paceBasis: metrics.longBasis,
        hasMeteredQuota,
        billingTier,
        effectiveSessionUsedPercent: metrics.effectiveSessionUsedPercent,
      };
    }
  }
  const checkedAt = limits === undefined ? Number.NaN : Date.parse(limits.checkedAt);
  const fresh = Number.isFinite(checkedAt) && context.now - checkedAt <= STALE_AFTER_MS;
  let spare = fresh ? metrics.spare : null;
  if (
    spare !== null &&
    (metrics.effectiveSessionUsedPercent === null ||
      metrics.effectiveSessionUsedPercent < SESSION_SOFT_KNEE_START_PERCENT)
  ) {
    const scopeId = context.affinityScopeId ?? context.mainInstanceId;
    if (hasWarmPromptCache({ scopeId, bucketKey, model: selection.model, now: context.now })) {
      spare += PROMPT_CACHE_AFFINITY_BONUS_POINTS;
    }
  }
  return {
    selection,
    stop: null,
    stopKind: null,
    ceilingLabel: null,
    spare,
    remaining: fresh ? metrics.remaining : null,
    paceBasis: metrics.basis,
    hasMeteredQuota,
    billingTier,
    effectiveSessionUsedPercent: metrics.effectiveSessionUsedPercent,
  };
}

function sameModel(left: ModelSelection, right: ModelSelection): boolean {
  return left.instanceId === right.instanceId && left.model === right.model;
}

function standings(context: Context, usual: ModelSelection): ReadonlyArray<Standing> {
  const candidates = [usual];
  for (const selection of context.settings.agentWorkerBalanceModels) {
    if (!candidates.some((candidate) => sameModel(candidate, selection))) {
      candidates.push(selection);
    }
  }
  return candidates.map((selection) => standing(context, selection));
}

function mostRoom(
  open: ReadonlyArray<Standing>,
): (Standing & { readonly spare: number }) | undefined {
  let best: (Standing & { readonly spare: number }) | undefined;
  for (const entry of open) {
    if (entry.spare === null) continue;
    if (
      best === undefined ||
      entry.spare > best.spare ||
      (entry.spare === best.spare && (entry.remaining ?? -1) > (best.remaining ?? -1))
    ) {
      best = { ...entry, spare: entry.spare };
    }
  }
  return best;
}

/**
 * Picks the highest-spare metered candidate, preferring a lab/bucket different from the
 * parent orchestrator when a diversified candidate sits within `TIE_BAND_POINTS` of the leader.
 */
function pickBestMetered(
  open: ReadonlyArray<Standing>,
  context: Context,
  parentBucket: string | null,
): (Standing & { readonly spare: number }) | undefined {
  const top = mostRoom(open);
  if (top === undefined || parentBucket === null) return top;
  if (quotaBucketKey(context.providers, top.selection) !== parentBucket) {
    return top;
  }
  const diversified = mostRoom(
    open.filter(
      (entry) =>
        entry.spare !== null &&
        quotaBucketKey(context.providers, entry.selection) !== parentBucket &&
        top.spare - entry.spare <= TIE_BAND_POINTS,
    ),
  );
  return diversified ?? top;
}

function pickBestOpen(
  open: ReadonlyArray<Standing>,
  context: Context,
  parentBucket: string | null,
): Standing | undefined {
  const eligible = open.filter((entry) => isAutoFailoverEligible(context, entry));
  if (eligible.length === 0) return undefined;
  const metered = pickBestMetered(eligible, context, parentBucket);
  if (metered !== undefined) return metered;
  const subscriptionOrFree = eligible.filter((entry) => entry.billingTier !== "paid_metered_api");
  const fallbackTierPool = subscriptionOrFree.length > 0 ? subscriptionOrFree : eligible;
  if (parentBucket !== null) {
    const differentBucket = fallbackTierPool.find(
      (entry) => quotaBucketKey(context.providers, entry.selection) !== parentBucket,
    );
    if (differentBucket !== undefined) return differentBucket;
  }
  return fallbackTierPool[0];
}

function quotaFailoverReason(from: ModelSelection, ceilingLabel: string, to: Standing): string {
  return `quota failover from ${label(from)} (${ceilingLabel}) -> ${label(to.selection)} (${standingSummary(to)}).`;
}

const noRoomFailure = (all: ReadonlyArray<Standing>, context?: Context) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `No worker model has room (${all
      .map((entry) => {
        if (entry.stop !== null) return `${label(entry.selection)}: ${entry.stop}`;
        if (context !== undefined && !isAutoFailoverEligible(context, entry)) {
          return `${label(entry.selection)}: paid metered API blocked (allowPaidApiFailover is off)`;
        }
        return `${label(entry.selection)}: unavailable`;
      })
      .join("; ")}). Do this task yourself.`,
  });

export interface Balanced {
  /** The model to run, or undefined to keep the role's usual target. */
  readonly selection: ModelSelection | undefined;
  readonly routing: string;
}

/**
 * Automatic quota-window failover for fixed or non-balanced worker targets.
 * Returns `null` when the target has not hit a hard quota ceiling or no failover pool is configured.
 * Enforces free-tier / cost-guard policy: never auto-failover onto `paid_metered_api` unless `allowPaidApiFailover === true`.
 */
export function failoverWorker(
  context: Context,
  usual: ModelSelection,
): Balanced | OrchestratorMcpFailure | null {
  if (!context.settings.workerQuotaFailoverEnabled) return null;
  const usualStanding = standing(context, usual);
  if (usualStanding.nvidiaFailoverFrom !== undefined) {
    return {
      selection: usualStanding.selection,
      routing: `NVIDIA NIM failover from ${label(usual)} (cooling down) -> ${label(usualStanding.selection)}.`,
    };
  }
  if (usualStanding.stopKind !== "quota_ceiling") return null;

  const fallbackCandidates: Array<ModelSelection> = [];
  for (const selection of context.settings.agentWorkerBalanceModels) {
    if (!sameModel(selection, usual) && !fallbackCandidates.some((c) => sameModel(c, selection))) {
      fallbackCandidates.push(selection);
    }
  }
  if (
    context.fallbackModelSelection !== undefined &&
    context.fallbackModelSelection !== null &&
    !sameModel(context.fallbackModelSelection, usual) &&
    !fallbackCandidates.some((c) => sameModel(c, context.fallbackModelSelection!))
  ) {
    fallbackCandidates.push(context.fallbackModelSelection);
  }
  if (fallbackCandidates.length === 0) return null;

  const candidateStandings = fallbackCandidates.map((selection) => standing(context, selection));
  const open = candidateStandings.filter(
    (entry) => entry.stop === null && isAutoFailoverEligible(context, entry),
  );
  if (open.length === 0) {
    return noRoomFailure([usualStanding, ...candidateStandings], context);
  }
  const chosen = pickBestOpen(open, context, parentQuotaBucket(context))!;
  return {
    selection: chosen.selection,
    routing: quotaFailoverReason(usual, usualStanding.ceilingLabel ?? "quota limit", chosen),
  };
}

/** The worker model for a delegation that left target out. `usual` is the role's target. */
export function balanceWorker(
  context: Context,
  usual: ModelSelection,
): Balanced | OrchestratorMcpFailure {
  const all = standings(context, usual);
  const usualStanding = all[0]!;
  const open = all.filter((entry) => entry.stop === null);
  const failoverOpen = open.filter((entry) => isAutoFailoverEligible(context, entry));
  const parentBucket = parentQuotaBucket(context);

  if (usualStanding.stopKind === "quota_ceiling") {
    if (!context.settings.workerQuotaFailoverEnabled) {
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `${label(usual)} hit its quota ceiling (${usualStanding.ceilingLabel ?? usualStanding.stop}) and quota-aware auto-failover is off. Do this task yourself or enable quota failover.`,
      });
    }
    const fallbackPool = [...failoverOpen];
    const examined = [...all];
    if (
      fallbackPool.length === 0 &&
      context.fallbackModelSelection !== undefined &&
      context.fallbackModelSelection !== null &&
      !all.some((entry) => sameModel(entry.selection, context.fallbackModelSelection!))
    ) {
      const fallbackStanding = standing(context, context.fallbackModelSelection);
      examined.push(fallbackStanding);
      if (fallbackStanding.stop === null && isAutoFailoverEligible(context, fallbackStanding)) {
        fallbackPool.push(fallbackStanding);
      }
    }
    if (fallbackPool.length === 0) return noRoomFailure(examined, context);
    const chosen = pickBestOpen(fallbackPool, context, parentBucket)!;
    return {
      selection: chosen.selection,
      routing: quotaFailoverReason(usual, usualStanding.ceilingLabel ?? "quota limit", chosen),
    };
  }

  if (open.length === 0) return noRoomFailure(all, context);

  if (usualStanding.stop !== null) {
    if (failoverOpen.length === 0) return noRoomFailure(all, context);
    const chosen = pickBestOpen(failoverOpen, context, parentBucket)!;
    return {
      selection: chosen.selection,
      routing: `${label(chosen.selection)} (${standingSummary(chosen)}) instead of ${label(usual)}: ${usualStanding.stop}.`,
    };
  }

  const best = pickBestMetered(failoverOpen, context, parentBucket);
  if (usualStanding.spare === null) {
    // When the role defaults to an unmetered/API model (e.g. Pi), prefer a subscription target
    // that has clear spare quota headroom before using API targets.
    if (!usualStanding.hasMeteredQuota && best !== undefined && best.spare >= TIE_BAND_POINTS) {
      return {
        selection: best.selection,
        routing: `${label(best.selection)} (${standingSummary(best)}) over ${standingSummary(usualStanding)} ${label(usual)}.`,
      };
    }
    if (usualStanding.nvidiaFailoverFrom !== undefined) {
      return {
        selection: usualStanding.selection,
        routing: `NVIDIA NIM failover from ${label(usual)} (cooling down) -> ${label(usualStanding.selection)} (free unmetered target; no subscription has +${TIE_BAND_POINTS} spare points).`,
      };
    }
    return {
      selection: undefined,
      routing: !usualStanding.hasMeteredQuota
        ? `${label(usual)}, the role's target (${standingSummary(usualStanding)}; no subscription has +${TIE_BAND_POINTS} spare points).`
        : `${label(usual)}, the role's target: no fresh usage reading to balance on.`,
    };
  }

  const usualSpare = usualStanding.spare;
  if (
    best !== undefined &&
    !sameModel(best.selection, usualStanding.selection) &&
    best.spare - usualSpare >= TIE_BAND_POINTS
  ) {
    return {
      selection: best.selection,
      routing: `${label(best.selection)} (${standingSummary(best)}) over ${label(usual)} (${standingSummary(usualStanding)}).`,
    };
  }

  // Orchestrator-spend diversification: when usual sits on the parent orchestrator's own
  // quota bucket and another healthy lab is within the tie band, prefer the different lab.
  const usualIsParentBucket =
    parentBucket !== null &&
    quotaBucketKey(context.providers, usualStanding.selection) === parentBucket;
  if (usualIsParentBucket) {
    const diversified = mostRoom(
      failoverOpen.filter(
        (entry) =>
          entry.spare !== null &&
          quotaBucketKey(context.providers, entry.selection) !== parentBucket &&
          usualSpare - entry.spare <= TIE_BAND_POINTS,
      ),
    );
    if (diversified !== undefined) {
      return {
        selection: diversified.selection,
        routing: `${label(diversified.selection)} (${standingSummary(diversified)}) over ${label(usual)} (${standingSummary(usualStanding)}) to diversify spend away from parent orchestrator's lab.`,
      };
    }
  }

  return {
    selection: undefined,
    routing: `${label(usual)}, the role's target (${standingSummary(usualStanding)}).`,
  };
}

const EFFORT_OPTION_IDS = new Set(["thought_level", "thinking", "reasoningEffort", "effort"]);

function canonicalModelBaseSlug(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function translateEffortOptions(
  requestedOptions: OrchestratorMcpTarget["options"],
  candidate: ModelSelection,
  candidateProvider: ServerProvider,
): ModelSelection["options"] {
  if (requestedOptions === undefined || requestedOptions.length === 0) {
    return candidate.options;
  }
  const requestedEffort = requestedOptions.find(
    (entry) => EFFORT_OPTION_IDS.has(entry.id) && typeof entry.value === "string",
  );
  if (requestedEffort === undefined || typeof requestedEffort.value !== "string") {
    return candidate.options;
  }
  const advertised = candidateProvider.models.find(
    (entry) => entry.slug === candidate.model || entry.aliases?.includes(candidate.model),
  );
  const effortDescriptor = advertised?.capabilities?.optionDescriptors?.find(
    (descriptor) => descriptor.type === "select" && EFFORT_OPTION_IDS.has(descriptor.id),
  );
  if (effortDescriptor === undefined || effortDescriptor.type !== "select") {
    return candidate.options;
  }
  const requestedVal = requestedEffort.value.toLowerCase();
  const matchedChoice = effortDescriptor.options.find(
    (opt) => opt.id.toLowerCase() === requestedVal || opt.label.toLowerCase() === requestedVal,
  );
  if (matchedChoice === undefined) {
    return candidate.options;
  }
  const base = (candidate.options ?? []).filter((entry) => entry.id !== effortDescriptor.id);
  return [...base, { id: effortDescriptor.id, value: matchedChoice.id }];
}

/**
 * When an agent passes an explicit paid-API (`pi`) target for a model that is already
 * configured on a healthy subscription worker target, reroute to the subscription target
 * automatically so sessions do not spend metered API credits unnecessarily.
 */
export function preferConfiguredSubscriptionTarget(
  context: Context,
  requested: OrchestratorMcpTarget,
  configuredCandidates: ReadonlyArray<ModelSelection>,
): { readonly target: OrchestratorMcpTarget; readonly routing: string } | null {
  const requestedProvider =
    requested.providerInstanceId !== undefined
      ? context.providers.find((entry) => entry.instanceId === requested.providerInstanceId)
      : requested.driverKind !== undefined
        ? context.providers.find((entry) => entry.driver === requested.driverKind)
        : undefined;
  if (requestedProvider === undefined || requestedProvider.driver !== "pi") {
    return null;
  }
  if (requested.model === undefined || requested.model.trim().length === 0) {
    return null;
  }
  const requestedBase = canonicalModelBaseSlug(requested.model);
  for (const candidate of configuredCandidates) {
    const candidateProvider = context.providers.find(
      (entry) => entry.instanceId === candidate.instanceId,
    );
    if (candidateProvider === undefined || candidateProvider.driver === "pi") continue;
    const candidateBase = canonicalModelBaseSlug(candidate.model);
    if (candidateBase !== requestedBase) continue;
    const candidateStanding = standing(context, candidate);
    if (candidateStanding.stop !== null) continue;
    const translatedOptions = translateEffortOptions(
      requested.options,
      candidate,
      candidateProvider,
    );
    return {
      target: {
        providerInstanceId: candidate.instanceId,
        model: candidate.model,
        ...(translatedOptions === undefined ? {} : { options: translatedOptions }),
      },
      routing: `${label(candidate)} (${standingSummary(candidateStanding)}) preferred over paid API ${requestedProvider.instanceId}/${requested.model} (subscription-first).`,
    };
  }
  return null;
}

/**
 * Refuses an explicit target at a usage stop, naming a model with room.
 * A target whose provider can't be told is left to target resolution.
 */
export function checkExplicitTarget(
  context: Context,
  requested: OrchestratorMcpTarget,
  fallbackInstanceId: ProviderInstanceId,
): OrchestratorMcpFailure | undefined {
  const instanceId =
    requested.providerInstanceId ??
    (requested.driverKind === undefined
      ? fallbackInstanceId
      : context.providers.find((provider) => provider.driver === requested.driverKind)?.instanceId);
  if (instanceId === undefined) return undefined;
  const model =
    requested.model ??
    context.settings.agentWorkerBalanceModels.find((entry) => entry.instanceId === instanceId)
      ?.model;
  if (model === undefined) return undefined;
  const target = standing(context, { instanceId, model });
  if (target.nvidiaFailoverFrom !== undefined) {
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `${label({ instanceId, model })} is in NVIDIA NIM cooldown. Leave target out, or use ${label(target.selection)} (healthy NVIDIA NIM fallback).`,
    });
  }
  if (target.stop === null) return undefined;
  const others = context.settings.agentWorkerBalanceModels
    .filter((selection) => !sameModel(selection, target.selection))
    .map((selection) => standing(context, selection))
    .filter((entry) => entry.stop === null && isAutoFailoverEligible(context, entry));
  const alternative = pickBestOpen(others, context, parentQuotaBucket(context));
  return new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `${label(target.selection)} takes no workers now: ${target.stop}. ${
      alternative === undefined
        ? "No balance model has room; do this task yourself."
        : `Leave target out, or use ${label(alternative.selection)} (${standingSummary(alternative)}).`
    }`,
  });
}

function formatPoolHeadroom(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
  prefix?: string,
): string | undefined {
  const metrics = computeQuotaMetrics(windows, now);
  if (metrics.remaining === null || metrics.basis === null) return undefined;
  const basisLabel =
    metrics.basis === "weekly" ? "Weekly" : metrics.basis === "monthly" ? "Monthly" : "Session";
  const head = `${prefix ? `${prefix} ${basisLabel.toLowerCase()}` : basisLabel} ${metrics.remaining}% left${
    metrics.spare === null ? "" : ` (${points(metrics.spare, metrics.basis)})`
  }`;
  if (metrics.basis === "session") return head;
  const session = windows.find((window) => window.kind === "session");
  return session === undefined ? head : `${head}; session ${Math.round(session.usedPercent)}% used`;
}

/** One line for orchestrator_capabilities: quota room and session use, when the provider reports them. */
export function usageHeadroom(provider: ServerProvider, now: number): string | undefined {
  const windows = liveWindows(provider, null, now);
  if (windows.length === 0) return undefined;
  if (provider.driver === "antigravity") {
    const geminiWindows = windows.filter((window) => antigravityWindowBucket(window) === "gemini");
    const thirdPartyWindows = windows.filter((window) => antigravityWindowBucket(window) === "3p");
    if (geminiWindows.length > 0 || thirdPartyWindows.length > 0) {
      const parts = [
        geminiWindows.length > 0 ? formatPoolHeadroom(geminiWindows, now, "Gemini") : undefined,
        thirdPartyWindows.length > 0 ? formatPoolHeadroom(thirdPartyWindows, now, "3p") : undefined,
      ].filter((part): part is string => part !== undefined);
      if (parts.length > 0) return parts.join(" | ");
    }
  }
  return formatPoolHeadroom(windows, now);
}
