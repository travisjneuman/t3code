/**
 * API Credit Budgets: local-only, zero-RPC budget tracking for metered API credit pools
 * (Google Gemini API, OpenAI API, Anthropic API, OpenRouter, or custom route matchers).
 * Fork add-on(usage-all-time).
 */
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSource,
  type UsageSummary,
} from "@t3tools/contracts/usage";
import { brandProviderName } from "@t3tools/shared/modelBrandNames";
import {
  isCompatibleUsageContractVersion,
  sourceIdentity,
  type ModelTotals,
} from "@t3tools/shared/usageMerge";
import { isUsageModelRow } from "@t3tools/shared/usageModelGroups";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const API_CREDIT_BUDGETS_STORAGE_KEY = "t3.fork.apiCreditBudgets.v1";

export type ApiCreditMatchKey = "google" | "openai" | "anthropic" | "openrouter" | "custom";
export type ApiCreditCycleMode = "calendar-month" | "monthly-day" | "rolling-pool";
export type ApiCreditPaceStatus = "ok" | "warm" | "hot" | "over";

export interface ApiCreditBudget {
  readonly id: string;
  readonly label: string;
  readonly matchKey: ApiCreditMatchKey;
  readonly customMatch?: string;
  readonly creditPoolUsd: number;
  readonly spendCapUsd: number | null;
  readonly cycleMode: ApiCreditCycleMode;
  readonly resetDay?: number;
  readonly anchorBalanceUsd?: number | null;
  readonly anchorDate?: string | null;
  readonly consoleUrl?: string;
}

export interface ApiCreditCycleWindow {
  readonly startDate: string | null;
  readonly endDate: string;
  readonly nextResetDate: string | null;
  readonly daysRemaining: number | null;
  readonly cycleElapsedFraction: number | null;
}

export interface ApiCreditUsageData {
  readonly buckets?: readonly UsageBucket[];
  readonly models?: readonly ModelTotals[];
  readonly windowSinceDay?: string | null;
  readonly windowUntilDay?: string | null;
}

export interface ApiCreditBudgetEvaluation {
  readonly budget: ApiCreditBudget;
  readonly cycle: ApiCreditCycleWindow;
  readonly hasUsageData: boolean;
  readonly trackedCycleSpendUsd: number;
  readonly spentUsd: number;
  readonly effectiveLimitUsd: number;
  readonly remainingPoolUsd: number;
  readonly capHeadroomUsd: number | null;
  readonly utilizationPct: number;
  readonly poolUtilizationPct: number;
  readonly paceStatus: ApiCreditPaceStatus;
  readonly anchorActive: boolean;
  readonly anchorStale: boolean;
  readonly partialWindowCoverage: boolean;
  readonly windowSinceDay: string | null;
  readonly windowUntilDay: string | null;
  readonly matchedRouteCount: number;
}

export interface CachedUsageWindow {
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly readAtMs: number;
  readonly buckets: readonly UsageBucket[];
  readonly activeListeners: number;
}

export const DEFAULT_API_CREDIT_BUDGETS: readonly ApiCreditBudget[] = [
  {
    id: "google-gemini-api",
    label: msg("Google Gemini API"),
    matchKey: "google",
    creditPoolUsd: 145,
    spendCapUsd: 115,
    cycleMode: "calendar-month",
    consoleUrl: "https://aistudio.google.com/spend",
  },
  {
    id: "openai-api",
    label: msg("OpenAI API"),
    matchKey: "openai",
    creditPoolUsd: 100,
    spendCapUsd: 100,
    cycleMode: "monthly-day",
    resetDay: 4,
    consoleUrl: "https://platform.openai.com/settings/organization/billing/overview",
  },
];

const YMD_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const USAGE_WINDOW_LABEL_PREFIX = "web-usage:window:";
const USAGE_SUMMARY_LABEL_PREFIX = "environment-data:server:usage-summary:";

const VALID_MATCH_KEYS = new Set<ApiCreditMatchKey>([
  "google",
  "openai",
  "anthropic",
  "openrouter",
  "custom",
]);
const VALID_CYCLE_MODES = new Set<ApiCreditCycleMode>([
  "calendar-month",
  "monthly-day",
  "rolling-pool",
]);

/** Harnesses that can carry metered API-key traffic (as opposed to subscription-only CLIs). */
const API_GATEWAY_PROVIDERS = new Set<UsageProviderKind>(["pi", "opencode", "hermes", "openbot"]);

const GOOGLE_API_PREFIXES = new Set([
  "google",
  "gemini",
  "google-api",
  "gemini-api",
  "google-ai-studio",
  "google-generative-ai",
]);
const OPENAI_API_PREFIXES = new Set(["openai", "openai-api"]);
const ANTHROPIC_API_PREFIXES = new Set(["anthropic", "anthropic-api"]);
const OPENROUTER_API_PREFIXES = new Set(["openrouter"]);

const SUBSCRIPTION_OR_EXCLUDED_PREFIXES = new Set([
  "openai-codex",
  "codex",
  "chatgpt",
  "google-antigravity",
  "antigravity",
  "google-gemini-cli",
  "gemini-cli",
  "github-copilot",
  "copilot",
  "kilo",
  "kilo-gateway",
  "xai-oauth",
]);

export function sanitizeConsoleUrl(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function toLocalYmd(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatUtcYmd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcYmdToMs(ymd: string): number {
  const [y = 1970, m = 1, d = 1] = ymd.split("-").map((part) => Number.parseInt(part, 10));
  return Date.UTC(y, m - 1, d);
}

function isValidYmd(value: unknown): value is string {
  if (typeof value !== "string" || !YMD_PATTERN.test(value)) return false;
  const ms = utcYmdToMs(value);
  return Number.isFinite(ms) && formatUtcYmd(ms) === value;
}

function clampNonNegative(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
}

function clampResetDay(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.min(28, Math.max(1, Math.round(value)));
}

function normalizeBudget(candidate: unknown): ApiCreditBudget | null {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
  const record = candidate as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const label = typeof record.label === "string" ? record.label.trim() : "";
  if (!id || !label) return null;

  const matchKey: ApiCreditMatchKey =
    typeof record.matchKey === "string" &&
    VALID_MATCH_KEYS.has(record.matchKey as ApiCreditMatchKey)
      ? (record.matchKey as ApiCreditMatchKey)
      : "custom";

  const cycleMode: ApiCreditCycleMode =
    typeof record.cycleMode === "string" &&
    VALID_CYCLE_MODES.has(record.cycleMode as ApiCreditCycleMode)
      ? (record.cycleMode as ApiCreditCycleMode)
      : "calendar-month";

  const creditPoolUsd = clampNonNegative(record.creditPoolUsd, 0);
  const spendCapUsd =
    record.spendCapUsd === null || record.spendCapUsd === undefined
      ? null
      : clampNonNegative(record.spendCapUsd, 0);

  const customMatch =
    typeof record.customMatch === "string" && record.customMatch.trim().length > 0
      ? record.customMatch.trim()
      : undefined;

  const resetDay = cycleMode === "monthly-day" ? clampResetDay(record.resetDay) : undefined;

  const anchorBalanceUsd =
    typeof record.anchorBalanceUsd === "number" &&
    Number.isFinite(record.anchorBalanceUsd) &&
    record.anchorBalanceUsd >= 0
      ? record.anchorBalanceUsd
      : null;

  const anchorDate =
    anchorBalanceUsd !== null && isValidYmd(record.anchorDate) ? record.anchorDate : null;

  const consoleUrl = sanitizeConsoleUrl(
    typeof record.consoleUrl === "string" ? record.consoleUrl : undefined,
  );

  return {
    id,
    label,
    matchKey,
    ...(customMatch !== undefined ? { customMatch } : {}),
    creditPoolUsd,
    spendCapUsd,
    cycleMode,
    ...(resetDay !== undefined ? { resetDay } : {}),
    ...(anchorBalanceUsd !== null && anchorDate !== null
      ? { anchorBalanceUsd, anchorDate }
      : { anchorBalanceUsd: null, anchorDate: null }),
    ...(consoleUrl !== undefined ? { consoleUrl } : {}),
  };
}

export function readApiCreditBudgets(): readonly ApiCreditBudget[] {
  if (typeof window === "undefined") return DEFAULT_API_CREDIT_BUDGETS;
  try {
    const raw = window.localStorage.getItem(API_CREDIT_BUDGETS_STORAGE_KEY);
    if (raw === null) return DEFAULT_API_CREDIT_BUDGETS;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_API_CREDIT_BUDGETS;
    const normalized = parsed
      .map(normalizeBudget)
      .filter((entry): entry is ApiCreditBudget => entry !== null);
    return normalized;
  } catch {
    return DEFAULT_API_CREDIT_BUDGETS;
  }
}

export const apiCreditBudgetsAtom = Atom.make<readonly ApiCreditBudget[]>(
  readApiCreditBudgets(),
).pipe(Atom.keepAlive, Atom.withLabel("usage:fork:api-credit-budgets"));

let storageListenerInstalled = false;
function ensureStorageSync(): void {
  if (storageListenerInstalled || typeof window === "undefined") return;
  storageListenerInstalled = true;
  window.addEventListener("storage", (event) => {
    if (event.key === API_CREDIT_BUDGETS_STORAGE_KEY || event.key === null) {
      appAtomRegistry.set(apiCreditBudgetsAtom, readApiCreditBudgets());
    }
  });
}
ensureStorageSync();

export function saveApiCreditBudgets(
  budgets: readonly ApiCreditBudget[],
): readonly ApiCreditBudget[] {
  const normalized = budgets
    .map(normalizeBudget)
    .filter((entry): entry is ApiCreditBudget => entry !== null);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(API_CREDIT_BUDGETS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota / private-mode errors; keep in-memory atom updated.
    }
  }
  appAtomRegistry.set(apiCreditBudgetsAtom, normalized);
  return normalized;
}

export function upsertApiCreditBudget(budget: ApiCreditBudget): readonly ApiCreditBudget[] {
  const current = appAtomRegistry.get(apiCreditBudgetsAtom);
  const index = current.findIndex((item) => item.id === budget.id);
  const next =
    index === -1
      ? [...current, budget]
      : current.map((item, idx) => (idx === index ? budget : item));
  return saveApiCreditBudgets(next);
}

export function removeApiCreditBudget(id: string): readonly ApiCreditBudget[] {
  const current = appAtomRegistry.get(apiCreditBudgetsAtom);
  return saveApiCreditBudgets(current.filter((item) => item.id !== id));
}

export function resetApiCreditBudgets(): readonly ApiCreditBudget[] {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(API_CREDIT_BUDGETS_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
  const defaults = [...DEFAULT_API_CREDIT_BUDGETS];
  appAtomRegistry.set(apiCreditBudgetsAtom, defaults);
  return defaults;
}

export function createBudgetId(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${slug || "budget"}-${suffix}`;
}

export function computeBudgetCycleWindow(
  budget: Pick<ApiCreditBudget, "cycleMode" | "resetDay" | "anchorDate">,
  now: Date = new Date(),
): ApiCreditCycleWindow {
  const todayYmd = toLocalYmd(now);
  const year = now.getFullYear();
  const month = now.getMonth() + 1; // 1-12
  const dayOfMonth = now.getDate(); // 1-31
  const todayMs = Date.UTC(year, month - 1, dayOfMonth);
  const timeOfDayFraction =
    (now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()) / 86_400;

  if (budget.cycleMode === "rolling-pool") {
    return {
      startDate: isValidYmd(budget.anchorDate) ? budget.anchorDate : null,
      endDate: todayYmd,
      nextResetDate: null,
      daysRemaining: null,
      cycleElapsedFraction: null,
    };
  }

  let startMs: number;
  let nextResetMs: number;

  if (budget.cycleMode === "calendar-month") {
    startMs = Date.UTC(year, month - 1, 1);
    nextResetMs = Date.UTC(year, month, 1);
  } else {
    const resetDay = clampResetDay(budget.resetDay);
    if (dayOfMonth >= resetDay) {
      startMs = Date.UTC(year, month - 1, resetDay);
      nextResetMs = Date.UTC(year, month, resetDay);
    } else {
      startMs = Date.UTC(year, month - 2, resetDay);
      nextResetMs = Date.UTC(year, month - 1, resetDay);
    }
  }

  const endMs = nextResetMs - DAY_MS;
  const totalDays = Math.max(1, Math.round((nextResetMs - startMs) / DAY_MS));
  const elapsedDays = Math.max(0, (todayMs - startMs) / DAY_MS + timeOfDayFraction);
  const daysRemaining = Math.max(1, Math.round((nextResetMs - todayMs) / DAY_MS));

  return {
    startDate: formatUtcYmd(startMs),
    endDate: formatUtcYmd(endMs),
    nextResetDate: formatUtcYmd(nextResetMs),
    daysRemaining,
    cycleElapsedFraction: Math.min(1, Math.max(0, elapsedDays / totalDays)),
  };
}

/** Matches metered API buckets for `budget` while excluding subscription harnesses and routes. */
export function bucketMatchesApiCreditBudget(
  budget: Pick<ApiCreditBudget, "matchKey" | "customMatch">,
  provider: UsageProviderKind,
  rawModel: string,
): boolean {
  const trimmed = rawModel.trim();
  if (!trimmed || trimmed === "Tools/summaries") return false;
  const lower = trimmed.toLowerCase();

  if (budget.matchKey === "custom") {
    const pattern = budget.customMatch?.trim().toLowerCase() ?? "";
    if (!pattern) return false;
    const tokens = pattern
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (tokens.length === 0) return false;
    const firstSlash = lower.indexOf("/");
    const prefix = firstSlash > 0 ? lower.slice(0, firstSlash) : null;
    const routeBrand = prefix ? brandProviderName(prefix).toLowerCase() : "";
    const haystack = `${provider}/${lower} ${routeBrand}`;
    return tokens.some((token) => haystack.includes(token));
  }

  // Subscription-only / non-API harnesses never count against direct API credit budgets.
  if (!API_GATEWAY_PROVIDERS.has(provider)) return false;

  const firstSlash = lower.indexOf("/");
  const prefix = firstSlash > 0 ? lower.slice(0, firstSlash) : null;
  const bare = firstSlash > 0 ? lower.slice(lower.lastIndexOf("/") + 1) : lower;

  if (budget.matchKey === "openrouter") {
    return prefix !== null && OPENROUTER_API_PREFIXES.has(prefix);
  }

  // Reject subscription/aggregator prefixes before checking vendor-direct API keys.
  if (prefix !== null) {
    if (SUBSCRIPTION_OR_EXCLUDED_PREFIXES.has(prefix) || OPENROUTER_API_PREFIXES.has(prefix)) {
      return false;
    }
    if (budget.matchKey === "google") return GOOGLE_API_PREFIXES.has(prefix);
    if (budget.matchKey === "openai") return OPENAI_API_PREFIXES.has(prefix);
    if (budget.matchKey === "anthropic") return ANTHROPIC_API_PREFIXES.has(prefix);
    return false;
  }

  // Pi always emits `<provider>/<model>`; bare models come from gateways like OpenCode/Hermes/OpenBot.
  if (provider === "pi") return false;
  if (bare.endsWith(":free") || bare.endsWith("-free")) return false;

  if (budget.matchKey === "google") {
    return (
      bare.startsWith("gemini-") &&
      !bare.includes("antigravity") &&
      !bare.includes("cli") &&
      !bare.includes("copilot")
    );
  }
  if (budget.matchKey === "openai") {
    return (
      (bare.startsWith("gpt-") || /^o\d/.test(bare)) &&
      !bare.includes("codex") &&
      !bare.includes("copilot")
    );
  }
  if (budget.matchKey === "anthropic") {
    return bare.startsWith("claude-") && !bare.includes("copilot");
  }
  return false;
}

function modelRowMatchesBudget(
  budget: Pick<ApiCreditBudget, "matchKey" | "customMatch">,
  model: ModelTotals,
): { readonly costUsd: number; readonly routesMatched: number } {
  if (isUsageModelRow(model)) {
    let costUsd = 0;
    let routesMatched = 0;
    for (const route of model.grouping.routes) {
      const matched =
        route.rawModels.length > 0
          ? route.rawModels.every((raw) =>
              bucketMatchesApiCreditBudget(budget, route.provider, raw),
            )
          : bucketMatchesApiCreditBudget(budget, route.provider, route.model);
      if (matched) {
        costUsd += route.costUsd;
        routesMatched += 1;
      }
    }
    return { costUsd, routesMatched };
  }
  if (bucketMatchesApiCreditBudget(budget, model.provider, model.model)) {
    return { costUsd: model.costUsd, routesMatched: 1 };
  }
  return { costUsd: 0, routesMatched: 0 };
}

function resolvePaceStatus(
  spentUsd: number,
  effectiveLimitUsd: number,
  remainingPoolUsd: number,
  creditPoolUsd: number,
  capHeadroomUsd: number | null,
  cycleElapsedFraction: number | null,
): ApiCreditPaceStatus {
  if (
    (effectiveLimitUsd > 0 && spentUsd >= effectiveLimitUsd) ||
    (creditPoolUsd > 0 && remainingPoolUsd <= 0) ||
    (capHeadroomUsd !== null && capHeadroomUsd <= 0)
  ) {
    return "over";
  }
  const utilizationPct = effectiveLimitUsd > 0 ? (spentUsd / effectiveLimitUsd) * 100 : 0;
  const projectedRatio =
    effectiveLimitUsd > 0 && cycleElapsedFraction !== null && cycleElapsedFraction >= 0.15
      ? spentUsd / effectiveLimitUsd / cycleElapsedFraction
      : null;

  if (
    utilizationPct >= 85 ||
    (projectedRatio !== null && projectedRatio >= 1.25 && utilizationPct >= 50)
  ) {
    return "hot";
  }
  if (
    utilizationPct >= 65 ||
    (projectedRatio !== null && projectedRatio >= 1.05 && utilizationPct >= 30)
  ) {
    return "warm";
  }
  return "ok";
}

export function evaluateApiCreditBudget(
  budget: ApiCreditBudget,
  usageData: ApiCreditUsageData | null,
  now: Date = new Date(),
): ApiCreditBudgetEvaluation {
  const cycle = computeBudgetCycleWindow(budget, now);
  const hasValidAnchor =
    typeof budget.anchorBalanceUsd === "number" &&
    Number.isFinite(budget.anchorBalanceUsd) &&
    budget.anchorBalanceUsd >= 0 &&
    isValidYmd(budget.anchorDate);

  const anchorActive =
    hasValidAnchor &&
    (budget.cycleMode === "rolling-pool" ||
      cycle.startDate === null ||
      (budget.anchorDate as string) >= cycle.startDate);
  const anchorStale = hasValidAnchor && !anchorActive;

  const effectiveStartDate = anchorActive ? (budget.anchorDate as string) : cycle.startDate;

  const windowSinceDay = usageData?.windowSinceDay ?? null;
  const windowUntilDay = usageData?.windowUntilDay ?? null;
  const hasBuckets = usageData?.buckets !== undefined;
  const hasModels = usageData?.models !== undefined && usageData.models.length > 0;
  const hasUsageData = hasBuckets || hasModels;

  let trackedCycleSpendUsd = 0;
  let anchorSpentUsd = 0;
  const matchedRoutes = new Set<string>();

  if (usageData?.buckets !== undefined) {
    for (const bucket of usageData.buckets) {
      if (!bucketMatchesApiCreditBudget(budget, bucket.provider, bucket.model)) continue;
      const inCycle =
        (cycle.startDate === null || bucket.day >= cycle.startDate) && bucket.day <= cycle.endDate;
      if (inCycle) {
        trackedCycleSpendUsd += bucket.costUsd;
        matchedRoutes.add(`${bucket.provider}:${bucket.model}`);
      }
      if (
        anchorActive &&
        bucket.day >= (budget.anchorDate as string) &&
        bucket.day <= cycle.endDate
      ) {
        anchorSpentUsd += bucket.costUsd;
        matchedRoutes.add(`${bucket.provider}:${bucket.model}`);
      }
    }
  } else if (usageData?.models !== undefined) {
    for (const model of usageData.models) {
      const matched = modelRowMatchesBudget(budget, model);
      if (matched.routesMatched > 0) {
        trackedCycleSpendUsd += matched.costUsd;
        if (anchorActive) anchorSpentUsd += matched.costUsd;
        matchedRoutes.add(`${model.provider}:${model.model}`);
      }
    }
  }

  const remainingPoolUsd = anchorActive
    ? Math.max(0, (budget.anchorBalanceUsd as number) - anchorSpentUsd)
    : Math.max(0, budget.creditPoolUsd - trackedCycleSpendUsd);

  const impliedSpentFromAnchor = Math.max(0, budget.creditPoolUsd - remainingPoolUsd);
  const spentUsd = anchorActive
    ? Math.max(anchorSpentUsd, impliedSpentFromAnchor)
    : trackedCycleSpendUsd;

  const effectiveLimitUsd =
    budget.spendCapUsd !== null && budget.spendCapUsd > 0
      ? budget.creditPoolUsd > 0
        ? Math.min(budget.spendCapUsd, budget.creditPoolUsd)
        : budget.spendCapUsd
      : budget.creditPoolUsd;

  const capHeadroomUsd = budget.spendCapUsd !== null ? budget.spendCapUsd - spentUsd : null;

  const utilizationPct = effectiveLimitUsd > 0 ? (spentUsd / effectiveLimitUsd) * 100 : 0;
  const poolUtilizationPct = budget.creditPoolUsd > 0 ? (spentUsd / budget.creditPoolUsd) * 100 : 0;

  const paceStatus = resolvePaceStatus(
    spentUsd,
    effectiveLimitUsd,
    remainingPoolUsd,
    budget.creditPoolUsd,
    capHeadroomUsd,
    cycle.cycleElapsedFraction,
  );

  const partialWindowCoverage =
    hasUsageData &&
    effectiveStartDate !== null &&
    windowSinceDay !== null &&
    windowSinceDay > effectiveStartDate;

  return {
    budget,
    cycle,
    hasUsageData,
    trackedCycleSpendUsd,
    spentUsd,
    effectiveLimitUsd,
    remainingPoolUsd,
    capHeadroomUsd,
    utilizationPct,
    poolUtilizationPct,
    paceStatus,
    anchorActive,
    anchorStale,
    partialWindowCoverage,
    windowSinceDay,
    windowUntilDay,
    matchedRouteCount: matchedRoutes.size,
  };
}

/**
 * Deduplicates `UsageBucket` entries across multiple `UsageSummary` snapshots using the exact
 * `sourceIdentity` owner-claiming algorithm from `mergeUsage` so multi-host / shared-folder
 * environments never double-count spend.
 */
function dedupeSummaryBuckets(summaries: readonly UsageSummary[]): readonly UsageBucket[] {
  const compatible = summaries.filter((summary) =>
    isCompatibleUsageContractVersion(summary.contractVersion, USAGE_CONTRACT_VERSION),
  );
  if (compatible.length === 0) return [];

  const sourceKey = sourceIdentity(
    compatible.flatMap((summary) => summary.sources.map((source) => source.fingerprint)),
  );
  const ordered = [...compatible].sort(
    (left, right) => (Date.parse(right.readAt) || 0) - (Date.parse(left.readAt) || 0),
  );

  const ownerByFingerprint = new Map<string, UsageSource>();
  for (const status of ["ok", "partial", "failed"] as const) {
    for (const summary of ordered) {
      for (const source of summary.sources) {
        if (source.status !== status) continue;
        const key = sourceKey(source.fingerprint);
        if (!ownerByFingerprint.has(key)) {
          ownerByFingerprint.set(key, source);
        }
      }
    }
  }

  const ownedBuckets: UsageBucket[] = [];
  for (const summary of ordered) {
    const ownedProviders = new Set<UsageProviderKind>();
    const ownedSources = new Set<string>();
    for (const source of summary.sources) {
      if (source.status === "missing") continue;
      const key = sourceKey(source.fingerprint);
      if (ownerByFingerprint.get(key) === source) {
        ownedProviders.add(source.fingerprint.provider);
        ownedSources.add(
          `${source.fingerprint.provider}\u0000${source.fingerprint.resolvedHomePath}`,
        );
      }
    }
    for (const bucket of summary.buckets) {
      const owned =
        bucket.sourcePath === undefined
          ? ownedProviders.has(bucket.provider)
          : ownedSources.has(`${bucket.provider}\u0000${bucket.sourcePath}`);
      if (owned) ownedBuckets.push(bucket);
    }
  }
  return ownedBuckets;
}

function isUsageSummaryLike(value: unknown): value is UsageSummary {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.contractVersion === "number" &&
    typeof candidate.sinceDay === "string" &&
    typeof candidate.untilDay === "string" &&
    Array.isArray(candidate.buckets) &&
    Array.isArray(candidate.sources)
  );
}

/**
 * Session-scoped in-memory cache of already-loaded usage windows observed in `appAtomRegistry`.
 * Never persists raw usage data and never triggers any RPC or polling.
 */
const sessionCachedWindows = new Map<string, CachedUsageWindow>();

/**
 * Reads already-cached usage windows directly from `appAtomRegistry` with ZERO network calls
 * and ZERO background polling. Retains observed windows in memory for the current session so
 * switching to a narrower window on `/usage` or opening Command Center after visiting `/usage`
 * keeps full-cycle coverage available immediately.
 */
export function readCachedUsageSnapshots(): readonly CachedUsageWindow[] {
  const summariesByWindow = new Map<
    string,
    {
      sinceDay: string;
      untilDay: string;
      readAtMs: number;
      activeListeners: number;
      summaries: UsageSummary[];
    }
  >();

  const recordSummary = (summary: UsageSummary, activeListeners: number) => {
    if (!isCompatibleUsageContractVersion(summary.contractVersion, USAGE_CONTRACT_VERSION)) return;
    if (summary.notModified === true) return;
    const key = `${summary.sinceDay}:${summary.untilDay}`;
    const readAtMs = Date.parse(summary.readAt) || 0;
    const existing = summariesByWindow.get(key);
    if (existing === undefined) {
      summariesByWindow.set(key, {
        sinceDay: summary.sinceDay,
        untilDay: summary.untilDay,
        readAtMs,
        activeListeners,
        summaries: [summary],
      });
      return;
    }
    existing.readAtMs = Math.max(existing.readAtMs, readAtMs);
    existing.activeListeners = Math.max(existing.activeListeners, activeListeners);
    if (!existing.summaries.includes(summary)) {
      existing.summaries.push(summary);
    }
  };

  for (const node of appAtomRegistry.getNodes().values()) {
    if (node.currentState() === "removed") continue;
    const labelName = node.atom.label?.[0];
    const maybeValue = Option.getOrUndefined(node.valueOption());
    if (maybeValue === undefined) continue;

    if (
      typeof labelName === "string" &&
      labelName.startsWith(USAGE_WINDOW_LABEL_PREFIX) &&
      Array.isArray(maybeValue)
    ) {
      const statuses = maybeValue as readonly EnvironmentUsageStatus[];
      for (const status of statuses) {
        if (status?.summary != null && isUsageSummaryLike(status.summary)) {
          recordSummary(status.summary, node.listeners.size);
        }
      }
      continue;
    }

    if (
      (typeof labelName === "string" && labelName.startsWith(USAGE_SUMMARY_LABEL_PREFIX)) ||
      labelName === undefined
    ) {
      if (AsyncResult.isAsyncResult(maybeValue) && AsyncResult.isSuccess(maybeValue)) {
        if (isUsageSummaryLike(maybeValue.value)) {
          recordSummary(maybeValue.value, node.listeners.size);
        }
      }
    }
  }

  for (const [key, entry] of summariesByWindow) {
    const cached: CachedUsageWindow = {
      sinceDay: entry.sinceDay,
      untilDay: entry.untilDay,
      readAtMs: entry.readAtMs,
      buckets: dedupeSummaryBuckets(entry.summaries),
      activeListeners: entry.activeListeners,
    };
    const previous = sessionCachedWindows.get(key);
    if (
      previous === undefined ||
      cached.readAtMs >= previous.readAtMs ||
      cached.buckets.length >= previous.buckets.length
    ) {
      sessionCachedWindows.set(key, cached);
    }
  }

  return [...sessionCachedWindows.values()];
}

export function selectBestUsageWindowForBudget(
  budget: ApiCreditBudget,
  windows: readonly CachedUsageWindow[],
  now: Date = new Date(),
): CachedUsageWindow | null {
  if (windows.length === 0) return null;
  const cycle = computeBudgetCycleWindow(budget, now);
  const anchorActive =
    typeof budget.anchorBalanceUsd === "number" &&
    isValidYmd(budget.anchorDate) &&
    (budget.cycleMode === "rolling-pool" ||
      cycle.startDate === null ||
      budget.anchorDate >= cycle.startDate);
  const neededSince = anchorActive ? (budget.anchorDate as string) : cycle.startDate;

  const covering =
    neededSince === null ? windows : windows.filter((window) => window.sinceDay <= neededSince);

  const pool = covering.length > 0 ? covering : windows;
  return (
    [...pool].sort((left, right) => {
      // Prefer the widest coverage when falling back to partial windows, and freshest scan otherwise.
      if (covering.length === 0) {
        const sinceCmp = left.sinceDay.localeCompare(right.sinceDay);
        if (sinceCmp !== 0) return sinceCmp;
      }
      const untilCmp = right.untilDay.localeCompare(left.untilDay);
      if (untilCmp !== 0) return untilCmp;
      return right.readAtMs - left.readAtMs || right.activeListeners - left.activeListeners;
    })[0] ?? null
  );
}

export function evaluateApiCreditBudgets(
  budgets: readonly ApiCreditBudget[],
  options?: {
    readonly fallbackModels?: readonly ModelTotals[];
    readonly now?: Date;
  },
): readonly ApiCreditBudgetEvaluation[] {
  const now = options?.now ?? new Date();
  const cachedWindows = readCachedUsageSnapshots();
  return budgets.map((budget) => {
    const bestWindow = selectBestUsageWindowForBudget(budget, cachedWindows, now);
    if (bestWindow !== null) {
      return evaluateApiCreditBudget(
        budget,
        {
          buckets: bestWindow.buckets,
          windowSinceDay: bestWindow.sinceDay,
          windowUntilDay: bestWindow.untilDay,
        },
        now,
      );
    }
    if (options?.fallbackModels !== undefined && options.fallbackModels.length > 0) {
      return evaluateApiCreditBudget(budget, { models: options.fallbackModels }, now);
    }
    return evaluateApiCreditBudget(budget, null, now);
  });
}

export function describeBudgetMatcher(
  budget: Pick<ApiCreditBudget, "matchKey" | "customMatch">,
  resolve: MessageResolver = mSource,
): string {
  switch (budget.matchKey) {
    case "google":
      return resolve(msg`${{ pattern: "google/*" }} API`);
    case "openai":
      return resolve(msg`${{ pattern: "openai/*" }} API`);
    case "anthropic":
      return resolve(msg`${{ pattern: "anthropic/*" }} API`);
    case "openrouter":
      return "openrouter/*";
    case "custom":
      return budget.customMatch?.trim() || resolve(msg("custom match"));
  }
}
