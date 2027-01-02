/**
 * Fork add-on(utility-cascade): 3.5s fail-fast circuit-breaker cascade for lightweight utility
 * turns via enabled Pi instances with env-configurable rungs, timeouts, and quota awareness.
 */
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

interface CascadeRung {
  readonly models: ReadonlyArray<string>;
  readonly timeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 3_500;
const FINAL_RUNG_TIMEOUT_MS = 10_000;
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const CONSECUTIVE_TIMEOUT_TRIP_THRESHOLD = 3;
const DEFAULT_DEDUP_CACHE_MAX_ENTRIES = 128;
const DEFAULT_DEDUP_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_COOLDOWN_ENTRIES = 128;

interface UtilityDedupCacheEntry {
  readonly value: unknown;
  readonly expiresAtMs: number;
}

export interface UtilityDedupCacheOptions {
  readonly maxEntries?: number | undefined;
  readonly ttlMs?: number | undefined;
}

export interface UtilityDedupCache {
  readonly get: <A>(key: string, nowMs: number) => A | undefined;
  readonly set: (key: string, value: unknown, nowMs: number) => void;
  readonly clear: () => void;
  readonly size: () => number;
}

function stripVolatileCacheFields(input: unknown): unknown {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "modelSelection" || key === "responseTimeout") continue;
    normalized[key] = value;
  }
  return normalized;
}

/** Deterministic `(operation, hash(prompt))` cache key for utility text generation deduplication. */
export function computeUtilityCacheKey(operation: string, promptInput: unknown): string {
  return `${operation}:${canonicalJsonDigest(stripVolatileCacheFields(promptInput))}`;
}

/** Bounded LRU + TTL cache (default 128 entries, 5 minutes) for repeated utility prompts. */
export function createUtilityDedupCache(options: UtilityDedupCacheOptions = {}): UtilityDedupCache {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_DEDUP_CACHE_MAX_ENTRIES));
  const ttlMs = Math.max(1_000, Math.floor(options.ttlMs ?? DEFAULT_DEDUP_CACHE_TTL_MS));
  const entries = new Map<string, UtilityDedupCacheEntry>();

  const pruneExpired = (nowMs: number) => {
    for (const [key, entry] of entries) {
      if (nowMs >= entry.expiresAtMs) {
        entries.delete(key);
      }
    }
  };

  return {
    get: <A>(key: string, nowMs: number): A | undefined => {
      const existing = entries.get(key);
      if (existing === undefined) return undefined;
      if (nowMs >= existing.expiresAtMs) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, existing);
      return existing.value as A;
    },
    set: (key: string, value: unknown, nowMs: number): void => {
      if (entries.size >= maxEntries) {
        pruneExpired(nowMs);
      }
      entries.delete(key);
      entries.set(key, { value, expiresAtMs: nowMs + ttlMs });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    clear: () => {
      entries.clear();
    },
    size: () => entries.size,
  };
}

const defaultUtilityDedupCache = createUtilityDedupCache();
const inFlightUtilityRequests = new Map<string, Deferred.Deferred<unknown, TextGenerationError>>();
let loggedZeroCascadeMatches = false;

/**
 * Singleflight coalescing for concurrent identical utility text-generation requests.
 * Shares one in-flight execution per cache key so duplicate bursts never fan out to LLMs.
 */
export function coalesceUtilityRequest<A, R>(
  cacheKey: string | undefined,
  run: Effect.Effect<A, TextGenerationError, R>,
): Effect.Effect<A, TextGenerationError, R> {
  if (cacheKey === undefined) return run;
  return Effect.suspend(() => {
    const existing = inFlightUtilityRequests.get(cacheKey);
    if (existing !== undefined) {
      return Deferred.await(existing) as Effect.Effect<A, TextGenerationError>;
    }
    return Effect.gen(function* () {
      const deferred = yield* Deferred.make<unknown, TextGenerationError>();
      inFlightUtilityRequests.set(cacheKey, deferred);
      const exit = yield* Effect.exit(run).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlightUtilityRequests.get(cacheKey) === deferred) {
              inFlightUtilityRequests.delete(cacheKey);
            }
          }),
        ),
      );
      yield* Deferred.done(deferred, exit);
      if (Exit.isSuccess(exit)) return exit.value;
      return yield* Effect.failCause(exit.cause);
    });
  });
}

const DEFAULT_CASCADE_RUNG_ALIASES: ReadonlyArray<ReadonlyArray<string>> = [
  ["cerebras/inkling-2-small"],
  ["groq/openai/gpt-oss-120b"],
  [
    "google-ai-ultra/gemini-helium",
    "google-ai-ultra/gemini-4-helium",
    "google-antigravity/gemini-4-helium",
  ],
];

const ELIGIBLE_OPERATIONS = new Set([
  "generateThreadTitle",
  "generateBranchName",
  "generateCommitMessage",
  "generatePrContent",
  "generateTranscriptionPostProcessing",
]);

const PROVIDER_FAULT_ERROR_RE =
  /\b(429|rate[\s_-]?limit|too\s+many\s+requests|quota|exhausted|401|403|unauthori[sz]ed|forbidden|invalid[\s_-]?api[\s_-]?key|auth(?:entication)?|502|503|504|unavailable|overloaded|service\s+unavailable|bad\s+gateway|econnrefused|enotfound|fetch\s+failed)\b/i;
const TIMEOUT_ERROR_RE = /\b(timed?\s*out|timeout|deadline\s+exceeded)\b/i;
const INPUT_LIMIT_ERROR_RE =
  /\b(context[_\s-]?length|max(?:imum)?\s+context|too\s+many\s+tokens|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|payload\s+too\s+large|request\s+(?:entity\s+)?too\s+large|http\s*(?:400|413|422)|400|413|422)\b/i;

const cooldownUntilByRung = new Map<string, number>();
const consecutiveTimeoutsByRung = new Map<string, number>();

function pruneCooldownMaps(nowMs: number): void {
  if (cooldownUntilByRung.size <= MAX_COOLDOWN_ENTRIES) return;
  for (const [key, until] of cooldownUntilByRung) {
    if (until <= nowMs) cooldownUntilByRung.delete(key);
  }
  while (cooldownUntilByRung.size > MAX_COOLDOWN_ENTRIES) {
    const oldest = cooldownUntilByRung.keys().next().value;
    if (oldest === undefined) break;
    cooldownUntilByRung.delete(oldest);
  }
}

function parsePositiveIntEnv(name: string, fallback: number, allowZero = false): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
  return allowZero ? (parsed >= 0 ? parsed : fallback) : parsed > 0 ? parsed : fallback;
}

function resolveCascadeTimeoutMs(): number {
  return parsePositiveIntEnv("T3_UTILITY_CASCADE_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
}

function resolveCascadeCooldownMs(): number {
  return parsePositiveIntEnv("T3_UTILITY_CASCADE_COOLDOWN_MS", DEFAULT_COOLDOWN_MS, true);
}

function resolveCascadeRungs(maxTimeoutMs?: number): ReadonlyArray<CascadeRung> {
  const timeoutMs = resolveCascadeTimeoutMs();
  const finalCeiling =
    maxTimeoutMs !== undefined && maxTimeoutMs > 0
      ? Math.min(FINAL_RUNG_TIMEOUT_MS, maxTimeoutMs)
      : FINAL_RUNG_TIMEOUT_MS;
  const raw = process.env.T3_UTILITY_CASCADE_RUNGS?.trim();
  const groups: ReadonlyArray<ReadonlyArray<string>> =
    raw && raw.length > 0
      ? raw
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
          .map((entry) => [entry])
      : DEFAULT_CASCADE_RUNG_ALIASES;
  return groups.map((models, index) => {
    const rawBudget = index < groups.length - 1 ? timeoutMs : finalCeiling;
    return {
      models,
      timeoutMs:
        maxTimeoutMs !== undefined && maxTimeoutMs > 0
          ? Math.min(rawBudget, maxTimeoutMs)
          : rawBudget,
    };
  });
}

function resolveRungThinkingOption(model: string): string {
  const lower = model.toLowerCase();
  if (lower.startsWith("cerebras/")) return "off";
  if (lower.startsWith("groq/")) return "low";
  if (
    lower.startsWith("google-ai-ultra/") ||
    lower.startsWith("google-antigravity/") ||
    lower.startsWith("google/")
  ) {
    return "minimal";
  }
  return "low";
}

function classifyFailure(
  detail: string,
  timedOut: boolean,
): "provider_fault" | "timeout" | "input_limit" {
  if (INPUT_LIMIT_ERROR_RE.test(detail)) return "input_limit";
  if (PROVIDER_FAULT_ERROR_RE.test(detail)) return "provider_fault";
  if (timedOut || TIMEOUT_ERROR_RE.test(detail)) return "timeout";
  return "provider_fault";
}

export function isUtilityOperation(operation: string): boolean {
  return ELIGIBLE_OPERATIONS.has(operation);
}

export function isUtilityCascadeEnabled(): boolean {
  const raw = process.env.T3_UTILITY_CASCADE?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

export const tryUtilityCascade = Effect.fn("ForkUtilityCascade.tryUtilityCascade")(function* <
  A,
>(input: {
  readonly operation: string;
  readonly projectId: ProjectId | null;
  readonly snapshots: ReadonlyArray<ServerProvider>;
  /** Precomputed cache key from caller to avoid hashing large prompts/diffs twice. */
  readonly cacheKey?: string | undefined;
  readonly cacheInput?: unknown;
  readonly dedupCache?: UtilityDedupCache | undefined;
  /** Optional overall response budget (e.g. `generateBranchName`'s `admissionTimeout`). */
  readonly maxTimeoutMs?: number | undefined;
  readonly getSettings: () => Effect.Effect<ServerSettings | null>;
  readonly resolvePiService: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderTextGeneration, TextGenerationError>;
  readonly executeGated: <R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<R, TextGenerationError>,
  ) => Effect.Effect<R, TextGenerationError>;
  readonly invoke: (
    service: ProviderTextGeneration,
    modelSelection: ModelSelection,
  ) => Effect.Effect<A, TextGenerationError>;
}) {
  if (!ELIGIBLE_OPERATIONS.has(input.operation)) {
    return null;
  }

  const dedupCache = input.dedupCache ?? defaultUtilityDedupCache;
  const cacheKey =
    input.cacheKey !== undefined
      ? input.cacheKey
      : input.cacheInput !== undefined
        ? computeUtilityCacheKey(input.operation, input.cacheInput)
        : undefined;
  if (cacheKey !== undefined && input.cacheKey === undefined) {
    const cached = dedupCache.get<A>(cacheKey, yield* Clock.currentTimeMillis);
    if (cached !== undefined) {
      return cached;
    }
  }

  if (!isUtilityCascadeEnabled()) {
    return null;
  }

  const candidateInstances = input.snapshots.filter(
    (provider) =>
      provider.driver === "pi" &&
      provider.enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      provider.status !== "error" &&
      isProviderAvailable(provider) &&
      isProviderTextGenerationCapable(provider),
  );
  if (candidateInstances.length === 0) {
    return null;
  }

  const settings = yield* input.getSettings();
  const eligibleInstances = candidateInstances
    .filter(
      (provider) =>
        settings === null ||
        resolveProjectProviderInstanceEnabled(settings, input.projectId, provider.instanceId),
    )
    .map((provider) => ({
      provider,
      discoveredSlugs: new Set(
        provider.models
          .filter((model) => model.supportsTextGeneration !== false)
          .map((model) => model.slug),
      ),
    }));
  if (eligibleInstances.length === 0) {
    return null;
  }

  const startedAtMs = yield* Clock.currentTimeMillis;
  const deadlineMs =
    input.maxTimeoutMs !== undefined && input.maxTimeoutMs > 0
      ? startedAtMs + input.maxTimeoutMs
      : undefined;
  const rungs = resolveCascadeRungs(input.maxTimeoutMs);
  const cooldownMs = resolveCascadeCooldownMs();
  let matchedAnyRung = false;

  for (const rung of rungs) {
    for (const { provider, discoveredSlugs } of eligibleInstances) {
      const matchedModel = rung.models.find((candidate) => discoveredSlugs.has(candidate));
      if (matchedModel === undefined) continue;
      matchedAnyRung = true;

      const nowMs = yield* Clock.currentTimeMillis;
      if (deadlineMs !== undefined && nowMs >= deadlineMs) {
        return null;
      }
      if (exhaustedUsageWindow(provider, nowMs, matchedModel) !== undefined) {
        continue;
      }

      const rungKey = `${provider.instanceId}\0${matchedModel}`;
      const cooldownUntil = cooldownUntilByRung.get(rungKey);
      if (cooldownUntil !== undefined && cooldownUntil > nowMs) {
        continue;
      }

      const thinkingLevel = resolveRungThinkingOption(matchedModel);
      const selection = ModelSelection.make({
        instanceId: provider.instanceId,
        model: matchedModel,
        options: [{ id: "thinking", value: thinkingLevel }],
      });

      const effectiveTimeoutMs =
        deadlineMs !== undefined
          ? Math.max(250, Math.min(rung.timeoutMs, deadlineMs - nowMs))
          : rung.timeoutMs;

      let timedOut = false;
      // Apply timeoutOrElse inside the installation gate so lock waits do not burn the rung budget.
      const gatedAttempt = input.executeGated(
        provider.instanceId,
        input.resolvePiService(provider.instanceId).pipe(
          Effect.flatMap((service) =>
            input.invoke(service, selection).pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(effectiveTimeoutMs),
                orElse: () => {
                  timedOut = true;
                  return Effect.fail(
                    new TextGenerationError({
                      operation: input.operation,
                      detail: `Utility cascade rung ${matchedModel} exceeded ${effectiveTimeoutMs}ms timeout.`,
                    }),
                  );
                },
              }),
            ),
          ),
        ),
      );

      const outcome = yield* Effect.result(gatedAttempt);
      if (outcome._tag === "Success") {
        cooldownUntilByRung.delete(rungKey);
        consecutiveTimeoutsByRung.delete(rungKey);
        if (cacheKey !== undefined) {
          dedupCache.set(cacheKey, outcome.success, yield* Clock.currentTimeMillis);
        }
        return outcome.success;
      }

      const failNow = yield* Clock.currentTimeMillis;
      pruneCooldownMaps(failNow);
      const failureKind = classifyFailure(outcome.failure.detail, timedOut);

      if (failureKind === "input_limit") {
        yield* Effect.logWarning(
          `[utility-cascade] ${input.operation} rung '${matchedModel}' (${provider.instanceId}) rejected input (${outcome.failure.detail}); failing over without tripping circuit breaker.`,
        );
        continue;
      }

      if (failureKind === "timeout") {
        const streak = (consecutiveTimeoutsByRung.get(rungKey) ?? 0) + 1;
        if (streak >= CONSECUTIVE_TIMEOUT_TRIP_THRESHOLD) {
          consecutiveTimeoutsByRung.delete(rungKey);
          if (cooldownMs > 0) cooldownUntilByRung.set(rungKey, failNow + cooldownMs);
          yield* Effect.logWarning(
            `[utility-cascade] ${input.operation} rung '${matchedModel}' (${provider.instanceId}) timed out ${streak}x in a row (${outcome.failure.detail}); cooling down for ${Math.round(cooldownMs / 1000)}s and failing over.`,
          );
        } else {
          consecutiveTimeoutsByRung.set(rungKey, streak);
          yield* Effect.logWarning(
            `[utility-cascade] ${input.operation} rung '${matchedModel}' (${provider.instanceId}) timed out (${streak}/${CONSECUTIVE_TIMEOUT_TRIP_THRESHOLD}); failing over without tripping circuit breaker.`,
          );
        }
        continue;
      }

      consecutiveTimeoutsByRung.delete(rungKey);
      if (cooldownMs > 0) cooldownUntilByRung.set(rungKey, failNow + cooldownMs);
      yield* Effect.logWarning(
        `[utility-cascade] ${input.operation} rung '${matchedModel}' (${provider.instanceId}) failed (${outcome.failure.detail}); cooling down for ${Math.round(cooldownMs / 1000)}s and failing over.`,
      );
    }
  }

  if (!matchedAnyRung && !loggedZeroCascadeMatches) {
    loggedZeroCascadeMatches = true;
    yield* Effect.logWarning(
      "[utility-cascade] None of the configured utility cascade rungs matched any discovered Pi model.",
    );
  }

  return null;
});
