/**
 * Zero-overhead Workflow & Efficiency Insights card derived from already-loaded usage atoms.
 */
import { useAtomValue } from "@effect/atom-react";
import { withoutUsageProviders } from "@t3tools/client-runtime/state/usage";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSource,
  type UsageSummary,
} from "@t3tools/contracts/usage";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import {
  isCompatibleUsageContractVersion,
  isModelCostUnknown,
  mergeUsage,
  sourceIdentity,
  type EnvironmentUsage,
  type MergedUsage,
  type ModelTotals,
} from "@t3tools/shared/usageMerge";
import * as Option from "effect/Option";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, GaugeIcon } from "lucide-react";
import { useState } from "react";

import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { cacheHitRate, costPerMillionTokens } from "../components/usage/usageBreakdown";
import { usageModelTitle } from "../components/usage/usageModelRows";
import { readUsagePagePreferences } from "../components/usage/usagePagePreferences";
import { PROVIDER_PRESENTATION } from "../components/usage/usageProviders";
import type { MessageResolver } from "../i18n/messages";
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";

const USAGE_WINDOW_LABEL_PREFIX = "web-usage:window:";
const MIN_MODEL_INPUT_FOR_EXTREMES = 50_000;
const LIGHT_HOST_PATTERN = /\b(?:serve|server|laptop|mac|macbook|local|light)\b/i;
const WORKER_HOST_PATTERN = /\b(?:desk|desktop|workstation|worker|gpu|yoga|omarchy|linux)\b/i;

type Metric = "cost" | "tokens";

interface ModelCacheEntry {
  readonly key: string;
  readonly label: string;
  readonly provider: UsageProviderKind;
  readonly hitRate: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly costUsd: number;
}

interface HarnessLeverageRow {
  readonly provider: UsageProviderKind;
  readonly label: string;
  readonly sessions: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly avgCostPerSession: number | null;
  readonly avgTokensPerSession: number | null;
  readonly cacheHitRate: number | null;
}

interface HostWorkloadRow {
  readonly environmentId: string;
  readonly label: string;
  readonly role: "light" | "worker" | null;
  readonly sessions: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly sessionShare: number;
  readonly tokenShare: number;
  readonly costShare: number;
}

interface EfficiencyInsights {
  readonly hasData: boolean;
  readonly totalInputTokens: number;
  readonly cachedInputTokens: number;
  readonly uncachedInputTokens: number;
  readonly overallCacheHitRate: number | null;
  readonly cacheSavingsUsd: number | null;
  readonly cacheSavingsStatus: MergedUsage["costQuality"]["cacheSavingsStatus"] | null;
  readonly topCachedModels: readonly ModelCacheEntry[];
  readonly bottomCachedModels: readonly ModelCacheEntry[];
  readonly harnessRows: readonly HarnessLeverageRow[];
  readonly hostRows: readonly HostWorkloadRow[];
  readonly hostDataFiltered: boolean;
  readonly callouts: readonly string[];
}

function readActiveWindowEnvironments(): readonly EnvironmentUsageStatus[] | null {
  let fallback: readonly EnvironmentUsageStatus[] | null = null;
  for (const node of appAtomRegistry.getNodes().values()) {
    const labelName = node.atom.label?.[0];
    if (
      typeof labelName !== "string" ||
      !labelName.startsWith(USAGE_WINDOW_LABEL_PREFIX) ||
      node.currentState() === "removed"
    ) {
      continue;
    }
    const maybeValue = Option.getOrUndefined(node.valueOption());
    if (!Array.isArray(maybeValue)) continue;
    const statuses = maybeValue as readonly EnvironmentUsageStatus[];
    if (node.listeners.size > 0) {
      return statuses;
    }
    fallback = statuses;
  }
  return fallback;
}

function bucketTotalTokens(bucket: UsageBucket): number {
  return (
    bucket.totals.uncachedInputTokens +
    bucket.totals.cachedInputTokens +
    bucket.totals.cacheCreationTokens +
    bucket.totals.outputTokens
  );
}

function classifyHostRole(label: string): "light" | "worker" | null {
  if (LIGHT_HOST_PATTERN.test(label)) return "light";
  if (WORKER_HOST_PATTERN.test(label)) return "worker";
  return null;
}

function computeHostAndProviderCache(
  environments: readonly EnvironmentUsage[],
  metric: Metric,
): {
  readonly hostRows: readonly HostWorkloadRow[];
  readonly providerCache: ReadonlyMap<UsageProviderKind, { cached: number; totalInput: number }>;
} {
  if (environments.length === 0) {
    return { hostRows: [], providerCache: new Map() };
  }
  const sourceKey = sourceIdentity(
    environments.flatMap(({ summary }) => summary.sources.map(({ fingerprint }) => fingerprint)),
  );
  const ordered = [...environments].sort(
    (a, b) =>
      (Date.parse(b.summary.readAt) || 0) - (Date.parse(a.summary.readAt) || 0) ||
      a.environmentId.localeCompare(b.environmentId),
  );

  const ownerByFingerprint = new Map<
    string,
    { readonly environmentId: string; readonly source: UsageSource }
  >();
  for (const status of ["ok", "partial", "failed"] as const) {
    for (const env of ordered) {
      for (const source of env.summary.sources) {
        if (source.status !== status) continue;
        const key = sourceKey(source.fingerprint);
        if (!ownerByFingerprint.has(key)) {
          ownerByFingerprint.set(key, { environmentId: env.environmentId, source });
        }
      }
    }
  }

  const providerCache = new Map<UsageProviderKind, { cached: number; totalInput: number }>();
  const rawHosts: Array<{
    readonly environmentId: string;
    readonly label: string;
    readonly sessions: number;
    readonly totalTokens: number;
    readonly costUsd: number;
  }> = [];

  for (const env of environments) {
    const ownedProviders = new Set<UsageProviderKind>();
    const ownedSources = new Set<string>();
    let sessions = 0;

    for (const source of env.summary.sources) {
      if (source.status === "missing") continue;
      const key = sourceKey(source.fingerprint);
      if (ownerByFingerprint.get(key)?.source === source) {
        ownedProviders.add(source.fingerprint.provider);
        ownedSources.add(
          `${source.fingerprint.provider}\u0000${source.fingerprint.resolvedHomePath}`,
        );
        sessions += source.distinctSessions;
      }
    }

    let totalTokens = 0;
    let costUsd = 0;
    for (const bucket of env.summary.buckets) {
      const owned =
        bucket.sourcePath === undefined
          ? ownedProviders.has(bucket.provider)
          : ownedSources.has(`${bucket.provider}\u0000${bucket.sourcePath}`);
      if (!owned) continue;
      const tokens = bucketTotalTokens(bucket);
      totalTokens += tokens;
      costUsd += bucket.costUsd;

      const input =
        bucket.totals.uncachedInputTokens +
        bucket.totals.cachedInputTokens +
        bucket.totals.cacheCreationTokens;
      if (input > 0) {
        const entry = providerCache.get(bucket.provider) ?? { cached: 0, totalInput: 0 };
        entry.cached += bucket.totals.cachedInputTokens;
        entry.totalInput += input;
        providerCache.set(bucket.provider, entry);
      }
    }

    if (sessions > 0 || totalTokens > 0 || costUsd > 0) {
      rawHosts.push({
        environmentId: env.environmentId,
        label: env.label,
        sessions,
        totalTokens,
        costUsd,
      });
    }
  }

  const grandSessions = rawHosts.reduce((sum, host) => sum + host.sessions, 0);
  const grandTokens = rawHosts.reduce((sum, host) => sum + host.totalTokens, 0);
  const grandCost = rawHosts.reduce((sum, host) => sum + host.costUsd, 0);

  const hostRows: HostWorkloadRow[] = rawHosts
    .map((host) => ({
      environmentId: host.environmentId,
      label: host.label,
      role: classifyHostRole(host.label),
      sessions: host.sessions,
      totalTokens: host.totalTokens,
      costUsd: host.costUsd,
      sessionShare: grandSessions > 0 ? host.sessions / grandSessions : 0,
      tokenShare: grandTokens > 0 ? host.totalTokens / grandTokens : 0,
      costShare: grandCost > 0 ? host.costUsd / grandCost : 0,
    }))
    .toSorted((left, right) =>
      metric === "cost"
        ? right.costUsd - left.costUsd || right.totalTokens - left.totalTokens
        : right.totalTokens - left.totalTokens || right.sessions - left.sessions,
    );

  return { hostRows, providerCache };
}

function buildInsights(
  models: readonly ModelTotals[],
  metric: Metric,
  activeStatuses: readonly EnvironmentUsageStatus[] | null,
  resolve: MessageResolver,
): EfficiencyInsights {
  const hiddenProviders = new Set(readUsagePagePreferences().hiddenProviders ?? []);

  // Model-level cache metrics derive directly from the visible breakdown rows.
  let totalCachedInput = 0;
  let totalUncachedInput = 0;
  let totalCacheWrite = 0;
  let totalVisibleTokens = 0;
  let totalVisibleCost = 0;
  const cacheEntries: ModelCacheEntry[] = [];

  for (const model of models) {
    totalVisibleTokens += model.totalTokens;
    totalVisibleCost += model.costUsd;
    totalCachedInput += model.tokens.cachedInputTokens;
    totalUncachedInput += model.tokens.uncachedInputTokens;
    totalCacheWrite += model.tokens.cacheCreationTokens;

    const rate = cacheHitRate(model);
    const inputTokens =
      model.tokens.uncachedInputTokens +
      model.tokens.cachedInputTokens +
      model.tokens.cacheCreationTokens;
    if (rate !== null && inputTokens > 0) {
      cacheEntries.push({
        key: `${model.provider}:${model.model}`,
        label: usageModelTitle(model),
        provider: model.provider,
        hitRate: rate,
        inputTokens,
        uncachedInputTokens: model.tokens.uncachedInputTokens + model.tokens.cacheCreationTokens,
        costUsd: model.costUsd,
      });
    }
  }

  const totalInputTokens = totalUncachedInput + totalCachedInput + totalCacheWrite;
  const overallCacheHitRate = totalInputTokens > 0 ? totalCachedInput / totalInputTokens : null;

  const significantModels = cacheEntries.filter(
    (entry) =>
      entry.inputTokens >= MIN_MODEL_INPUT_FOR_EXTREMES ||
      (totalInputTokens > 0 && entry.inputTokens / totalInputTokens >= 0.01),
  );
  const rankingPool = significantModels.length > 0 ? significantModels : cacheEntries;
  const sortedByHitDesc = rankingPool.toSorted(
    (left, right) => right.hitRate - left.hitRate || right.inputTokens - left.inputTokens,
  );
  const topCachedModels = sortedByHitDesc.slice(0, 3);
  const topKeys = new Set(topCachedModels.map((entry) => entry.key));
  const bottomCachedModels = sortedByHitDesc
    .toReversed()
    .filter((entry) => !topKeys.has(entry.key))
    .slice(0, 3);

  // Pull already-loaded per-environment summaries from the active usage window atom (zero extra calls).
  const loadedEnvs: EnvironmentUsage[] = [];
  if (activeStatuses !== null) {
    const filteredStatuses = withoutUsageProviders(activeStatuses, hiddenProviders);
    for (const status of filteredStatuses) {
      const summary: UsageSummary | null = status.summary;
      if (
        summary !== null &&
        isCompatibleUsageContractVersion(summary.contractVersion, USAGE_CONTRACT_VERSION)
      ) {
        loadedEnvs.push({
          environmentId: status.environmentId,
          label: status.label,
          summary,
        });
      }
    }
  }

  let effectiveEnvs: readonly EnvironmentUsage[] = loadedEnvs;
  let hostDataFiltered = false;
  if (loadedEnvs.length > 1 && totalVisibleTokens > 0) {
    const fullMerged = mergeUsage(loadedEnvs, USAGE_CONTRACT_VERSION);
    if (Math.abs(fullMerged.totalTokens - totalVisibleTokens) > 10) {
      // The user narrowed UsagePage's environment filter; check if a single environment matches.
      const singleMatch = loadedEnvs.find((env) => {
        const single = mergeUsage([env], USAGE_CONTRACT_VERSION);
        return Math.abs(single.totalTokens - totalVisibleTokens) <= 10;
      });
      if (singleMatch !== undefined) {
        effectiveEnvs = [singleMatch];
      } else {
        hostDataFiltered = true;
      }
    }
  }

  const merged =
    effectiveEnvs.length > 0 ? mergeUsage(effectiveEnvs, USAGE_CONTRACT_VERSION) : null;
  const { hostRows, providerCache } = computeHostAndProviderCache(effectiveEnvs, metric);

  const harnessRows: HarnessLeverageRow[] =
    merged !== null
      ? merged.providers
          .filter((entry) => entry.sessions > 0 || entry.totalTokens > 0 || entry.costUsd > 0)
          .map((entry): HarnessLeverageRow => {
            const cache = providerCache.get(entry.provider);
            return {
              provider: entry.provider,
              label: PROVIDER_PRESENTATION[entry.provider].label,
              sessions: entry.sessions,
              totalTokens: entry.totalTokens,
              costUsd: entry.costUsd,
              avgCostPerSession: entry.sessions > 0 ? entry.costUsd / entry.sessions : null,
              avgTokensPerSession: entry.sessions > 0 ? entry.totalTokens / entry.sessions : null,
              cacheHitRate: cache && cache.totalInput > 0 ? cache.cached / cache.totalInput : null,
            };
          })
          .toSorted((left, right) => {
            if (metric === "cost") {
              return (
                (right.avgCostPerSession ?? -1) - (left.avgCostPerSession ?? -1) ||
                right.costUsd - left.costUsd
              );
            }
            return (
              (right.avgTokensPerSession ?? -1) - (left.avgTokensPerSession ?? -1) ||
              right.totalTokens - left.totalTokens
            );
          })
      : [];

  // Derive 2-4 concise, data-backed optimization callouts.
  const callouts: string[] = [];

  // 1. Cache efficiency / low-cache model callout.
  const lowCacheTarget = sortedByHitDesc
    .toReversed()
    .find(
      (entry) =>
        entry.hitRate < 0.5 && totalInputTokens > 0 && entry.inputTokens / totalInputTokens >= 0.02,
    );
  if (lowCacheTarget !== undefined) {
    callouts.push(
      resolve(
        msg`${{ model: lowCacheTarget.label }} has only ${{ hitRate: formatPercent(lowCacheTarget.hitRate) }} cache hits across ${{ inputTokens: formatTokens(lowCacheTarget.inputTokens) }} input tokens (${{ uncachedTokens: formatTokens(lowCacheTarget.uncachedInputTokens) }} uncached); longer persistent sessions or fewer prefix resets would cut burn.`,
      ),
    );
  } else if (overallCacheHitRate !== null) {
    const hasSavings =
      merged !== null &&
      merged.costQuality.cacheSavingsStatus !== "unavailable" &&
      merged.costQuality.cacheSavingsUsd > 0;
    const hitRate = formatPercent(overallCacheHitRate);
    if (overallCacheHitRate >= 0.75) {
      callouts.push(
        hasSavings
          ? resolve(
              msg`Strong prompt-cache reuse at ${{ hitRate }} overall (~${{ savings: formatUsd(merged.costQuality.cacheSavingsUsd) }} saved); keep multi-turn threads warm to preserve this rate.`,
            )
          : resolve(
              msg`Strong prompt-cache reuse at ${{ hitRate }} overall; keep multi-turn threads warm to preserve this rate.`,
            ),
      );
    } else {
      callouts.push(
        hasSavings
          ? resolve(
              msg`Overall cache hit rate sits at ${{ hitRate }} (~${{ savings: formatUsd(merged.costQuality.cacheSavingsUsd) }} saved); keeping context prefixes stable across turns can push more input into cache reads.`,
            )
          : resolve(
              msg`Overall cache hit rate sits at ${{ hitRate }}; keeping context prefixes stable across turns can push more input into cache reads.`,
            ),
      );
    }
  }

  // 2. Top model cost/token concentration callout.
  const topModel = models[0];
  if (topModel !== undefined && (totalVisibleCost > 0 || totalVisibleTokens > 0)) {
    const share =
      metric === "cost" && totalVisibleCost > 0
        ? topModel.costUsd / totalVisibleCost
        : totalVisibleTokens > 0
          ? topModel.totalTokens / totalVisibleTokens
          : 0;
    const perMillion = costPerMillionTokens(topModel);
    const title = usageModelTitle(topModel);
    const shareText = formatPercent(share);
    const amount =
      metric === "cost" && !isModelCostUnknown(topModel)
        ? formatUsd(topModel.costUsd)
        : formatTokens(topModel.totalTokens);
    if (share >= 0.35) {
      if (metric === "cost") {
        callouts.push(
          perMillion !== null
            ? resolve(
                msg`${{ model: title }} accounts for ${{ share: shareText }} of spend (${{ amount }}) at ${{ rate: formatUsd(perMillion) }}/1M tokens; routing routine lookups to a cheaper model would move the needle most.`,
              )
            : resolve(
                msg`${{ model: title }} accounts for ${{ share: shareText }} of spend (${{ amount }}); routing routine lookups to a cheaper model would move the needle most.`,
              ),
        );
      } else {
        callouts.push(
          perMillion !== null
            ? resolve(
                msg`${{ model: title }} accounts for ${{ share: shareText }} of tokens (${{ amount }}) at ${{ rate: formatUsd(perMillion) }}/1M tokens; routing routine lookups to a cheaper model would move the needle most.`,
              )
            : resolve(
                msg`${{ model: title }} accounts for ${{ share: shareText }} of tokens (${{ amount }}); routing routine lookups to a cheaper model would move the needle most.`,
              ),
        );
      }
    } else if (perMillion !== null) {
      const rate = formatUsd(perMillion);
      callouts.push(
        metric === "cost"
          ? resolve(
              msg`Usage is well-diversified across ${{ count: models.length }} models; lead model ${{ model: title }} represents ${{ share: shareText }} of spend (${{ rate }}/1M tokens).`,
            )
          : resolve(
              msg`Usage is well-diversified across ${{ count: models.length }} models; lead model ${{ model: title }} represents ${{ share: shareText }} of tokens (${{ rate }}/1M tokens).`,
            ),
      );
    }
  }

  // 3. Harness session-leverage spread callout.
  const meaningfulHarnesses = harnessRows.filter((row) => row.sessions >= 3);
  if (meaningfulHarnesses.length >= 2) {
    const heaviest = meaningfulHarnesses[0]!;
    const lightest = meaningfulHarnesses.at(-1)!;
    if (
      metric === "cost" &&
      heaviest.avgCostPerSession !== null &&
      lightest.avgCostPerSession !== null &&
      lightest.avgCostPerSession > 0
    ) {
      const ratio = heaviest.avgCostPerSession / lightest.avgCostPerSession;
      if (ratio >= 1.5) {
        callouts.push(
          resolve(
            msg`${{ heaviest: heaviest.label }} averages ${{ heaviestAvg: formatUsd(heaviest.avgCostPerSession) }}/session (${{ tokens: formatTokens(heaviest.avgTokensPerSession ?? 0) }} tok) vs. ${{ lightestAvg: formatUsd(lightest.avgCostPerSession) }}/session on ${{ lightest: lightest.label }} (${{ ratio: ratio.toFixed(1) }}x spend per session).`,
          ),
        );
      }
    } else if (
      heaviest.avgTokensPerSession !== null &&
      lightest.avgTokensPerSession !== null &&
      lightest.avgTokensPerSession > 0
    ) {
      const ratio = heaviest.avgTokensPerSession / lightest.avgTokensPerSession;
      if (ratio >= 1.5) {
        callouts.push(
          resolve(
            msg`${{ heaviest: heaviest.label }} burns ${{ heaviestAvg: formatTokens(heaviest.avgTokensPerSession) }} tokens/session vs. ${{ lightestAvg: formatTokens(lightest.avgTokensPerSession) }} on ${{ lightest: lightest.label }} (${{ ratio: ratio.toFixed(1) }}x heavier per session).`,
          ),
        );
      }
    }
  }

  // 4. Fleet workload split balance callout.
  if (hostRows.length >= 2) {
    const lightHosts = hostRows.filter((host) => host.role === "light");
    const lightTokenShare = lightHosts.reduce((sum, host) => sum + host.tokenShare, 0);
    const lightSessionShare = lightHosts.reduce((sum, host) => sum + host.sessionShare, 0);
    const leadHost = hostRows[0]!;
    if (lightHosts.length > 0 && (lightTokenShare >= 0.25 || lightSessionShare >= 0.3)) {
      const lightNames = lightHosts.map((host) => host.label).join(" + ");
      callouts.push(
        resolve(
          msg`Light host load check: ${{ hosts: lightNames }} carried ${{ tokenShare: formatPercent(lightTokenShare) }} of tokens (${{ sessionShare: formatPercent(lightSessionShare) }} of sessions); shift heavier agent runs onto worker hosts to keep light hosts lean.`,
        ),
      );
    } else if (lightHosts.length > 0) {
      const lightNames = lightHosts.map((host) => host.label).join(" + ");
      callouts.push(
        resolve(
          msg`Fleet balance looks healthy: ${{ hosts: lightNames }} stayed light at ${{ tokenShare: formatPercent(lightTokenShare) }} of tokens while ${{ leadHost: leadHost.label }} led workload share at ${{ leadShare: formatPercent(leadHost.tokenShare) }}.`,
        ),
      );
    } else {
      callouts.push(
        resolve(
          msg`${{ leadHost: leadHost.label }} carried ${{ tokenShare: formatPercent(leadHost.tokenShare) }} of fleet tokens (${{ sessions: formatCount(leadHost.sessions) }} sessions) across ${{ hostCount: hostRows.length }} active hosts.`,
        ),
      );
    }
  }

  return {
    hasData: models.length > 0 || harnessRows.length > 0 || hostRows.length > 0,
    totalInputTokens,
    cachedInputTokens: totalCachedInput,
    uncachedInputTokens: totalUncachedInput + totalCacheWrite,
    overallCacheHitRate,
    cacheSavingsUsd: merged ? merged.costQuality.cacheSavingsUsd : null,
    cacheSavingsStatus: merged ? merged.costQuality.cacheSavingsStatus : null,
    topCachedModels,
    bottomCachedModels,
    harnessRows,
    hostRows,
    hostDataFiltered,
    callouts: callouts.slice(0, 4),
  };
}

export function UsageEfficiencySection({
  models,
  metric,
  loadingProviders,
}: {
  readonly models: readonly ModelTotals[];
  readonly metric: Metric;
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(true);
  // Already mounted by UsagePage; keeps host labels in sync without creating any queries.
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const activeStatuses =
    presentations.size >= 0 && loadingProviders.size >= 0 ? readActiveWindowEnvironments() : null;
  const insights = buildInsights(models, metric, activeStatuses, m);

  if (!insights.hasData) return null;

  const summaryBits: string[] = [];
  if (insights.overallCacheHitRate !== null) {
    summaryBits.push(gt`${{ rate: formatPercent(insights.overallCacheHitRate) }} cache hit`);
  }
  if (
    insights.cacheSavingsUsd !== null &&
    insights.cacheSavingsStatus !== null &&
    insights.cacheSavingsStatus !== "unavailable"
  ) {
    summaryBits.push(gt`${{ amount: formatUsd(insights.cacheSavingsUsd) }} saved`);
  }
  if (insights.hostRows.length > 0) {
    summaryBits.push(
      m(
        msg`${plural(
          { count: insights.hostRows.length },
          {
            one: part`${{ count: insights.hostRows.length }} host`,
            other: part`${{ count: insights.hostRows.length }} hosts`,
          },
        )}`,
      ),
    );
  }

  return (
    <section
      aria-label={gt`Workflow & Efficiency Insights`}
      className="mt-6 rounded-lg border border-border bg-card/40"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40"
      >
        <span className="flex min-w-0 items-center gap-2">
          <GaugeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="text-sm font-medium text-foreground">
            <T>Workflow &amp; Efficiency Insights</T>
          </span>
          {summaryBits.length > 0 ? (
            <span className="hidden truncate text-xs text-muted-foreground tabular-nums sm:inline">
              · {summaryBits.join(" · ")}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            expanded && "rotate-180",
          )}
        />
      </button>

      {expanded ? (
        <div className="flex flex-col gap-5 border-t border-border/70 px-4 py-4">
          {/* 1. Actionable Optimization Callouts */}
          {insights.callouts.length > 0 ? (
            <div className="flex flex-col gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">
                <T>Optimization Callouts</T>
              </h3>
              <ul className="flex flex-col gap-1.5 text-xs leading-relaxed text-foreground/90">
                {insights.callouts.map((callout) => (
                  <li key={callout} className="flex items-start gap-2">
                    <span
                      aria-hidden
                      className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/70"
                    />
                    <span>{callout}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {/* 2. Cache Efficiency Scorecard */}
          <div className="flex flex-col gap-3 border-t border-border/50 pt-4">
            <h3 className="text-xs font-medium text-muted-foreground">
              <T>Cache Efficiency Scorecard</T>
            </h3>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
              <ScorecardStat
                label={gt`Overall Cache Hit`}
                value={
                  insights.overallCacheHitRate === null
                    ? "-"
                    : formatPercent(insights.overallCacheHitRate)
                }
              />
              <ScorecardStat
                label={gt`Est. Cache Savings`}
                value={
                  insights.cacheSavingsUsd === null ||
                  insights.cacheSavingsStatus === null ||
                  insights.cacheSavingsStatus === "unavailable"
                    ? "-"
                    : insights.cacheSavingsStatus === "partial"
                      ? `~${formatUsd(insights.cacheSavingsUsd)}`
                      : formatUsd(insights.cacheSavingsUsd)
                }
              />
              <ScorecardStat
                label={gt`Cached Input`}
                value={formatTokens(insights.cachedInputTokens)}
              />
              <ScorecardStat
                label={gt`Uncached + Writes`}
                value={formatTokens(insights.uncachedInputTokens)}
              />
            </dl>

            {insights.topCachedModels.length > 0 ? (
              <div className="grid gap-4 md:grid-cols-2">
                <CacheModelList title={gt`Highest Cache Hit`} entries={insights.topCachedModels} />
                {insights.bottomCachedModels.length > 0 ? (
                  <CacheModelList
                    title={gt`Lowest Cache Hit`}
                    entries={insights.bottomCachedModels}
                  />
                ) : null}
              </div>
            ) : null}
          </div>

          {/* 3. Session Leverage Ranking by Provider / Harness */}
          {insights.harnessRows.length > 0 ? (
            <div className="flex flex-col gap-2 border-t border-border/50 pt-4">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">
                  <T>Session Leverage by Harness</T>
                </h3>
                <span className="text-2xs text-muted-foreground">
                  {metric === "cost" ? (
                    <T>Sorted by avg cost / session</T>
                  ) : (
                    <T>Sorted by avg tokens / session</T>
                  )}
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border text-right text-2xs text-muted-foreground">
                      <th className="py-1.5 pr-3 text-left font-normal">
                        <T>Harness</T>
                      </th>
                      <th className="py-1.5 pl-4 font-normal">
                        <T>Sessions</T>
                      </th>
                      <th className="py-1.5 pl-4 font-normal">
                        <T>Avg Cost / Sess</T>
                      </th>
                      <th className="py-1.5 pl-4 font-normal">
                        <T>Avg Tokens / Sess</T>
                      </th>
                      <th className="hidden py-1.5 pl-4 font-normal sm:table-cell">
                        <T>Cache Hit</T>
                      </th>
                      <th className="py-1.5 pl-4 font-normal">
                        {metric === "cost" ? <T>Total Cost</T> : <T>Total Tokens</T>}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {insights.harnessRows.map((row) => {
                      const presentation = PROVIDER_PRESENTATION[row.provider];
                      return (
                        <tr
                          key={row.provider}
                          className="border-b border-border/40 text-right whitespace-nowrap text-muted-foreground tabular-nums last:border-b-0"
                        >
                          <td className="py-2 pr-3 text-left text-foreground">
                            <span className="flex items-center gap-2">
                              <span
                                aria-hidden
                                className="size-1.5 shrink-0 rounded-full"
                                style={{ backgroundColor: presentation.color }}
                              />
                              <ProviderInstanceIcon
                                driverKind={presentation.driverKind}
                                displayName={presentation.label}
                                iconClassName="size-3.5"
                              />
                              <span>{row.label}</span>
                            </span>
                          </td>
                          <td className="py-2 pl-4">{formatCount(row.sessions)}</td>
                          <td className="py-2 pl-4 text-foreground">
                            {row.avgCostPerSession === null
                              ? "-"
                              : formatUsd(row.avgCostPerSession)}
                          </td>
                          <td className="py-2 pl-4">
                            {row.avgTokensPerSession === null
                              ? "-"
                              : formatTokens(row.avgTokensPerSession)}
                          </td>
                          <td className="hidden py-2 pl-4 sm:table-cell">
                            {row.cacheHitRate === null ? "-" : formatPercent(row.cacheHitRate)}
                          </td>
                          <td className="py-2 pl-4 text-foreground">
                            {metric === "cost"
                              ? formatUsd(row.costUsd)
                              : formatTokens(row.totalTokens)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {/* 4. Fleet Workload Split per Host */}
          {insights.hostRows.length > 0 ? (
            <div className="flex flex-col gap-2.5 border-t border-border/50 pt-4">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">
                  <T>Fleet Workload Split</T>
                </h3>
                {insights.hostDataFiltered ? (
                  <span className="text-2xs text-muted-foreground">
                    <T>All connected hosts</T>
                  </span>
                ) : (
                  <span className="text-2xs text-muted-foreground">
                    <T>Share of sessions &amp; tokens by host</T>
                  </span>
                )}
              </div>
              <div className="flex flex-col gap-2">
                {insights.hostRows.map((host) => {
                  const primaryShare = metric === "cost" ? host.costShare : host.tokenShare;
                  const barWidth = primaryShare > 0 ? Math.max(2, primaryShare * 100) : 0;
                  return (
                    <div key={host.environmentId} className="flex flex-col gap-1">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-xs tabular-nums">
                        <span className="flex items-center gap-2 font-medium text-foreground">
                          <span>{host.label}</span>
                          {host.role === "light" ? (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-2xs font-normal text-muted-foreground">
                              <T>light host</T>
                            </span>
                          ) : host.role === "worker" ? (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-2xs font-normal text-muted-foreground">
                              <T>worker</T>
                            </span>
                          ) : null}
                        </span>
                        <span className="text-muted-foreground">
                          <T>
                            <span className="text-foreground">
                              <Var>{formatPercent(host.tokenShare)}</Var>
                            </span>{" "}
                            tokens (<Var>{formatTokens(host.totalTokens)}</Var>) ·{" "}
                            <span className="text-foreground">
                              <Var>{formatPercent(host.sessionShare)}</Var>
                            </span>{" "}
                            sessions (<Var>{formatCount(host.sessions)}</Var>) ·{" "}
                            <Var>{formatUsd(host.costUsd)}</Var>
                          </T>
                        </span>
                      </div>
                      <div
                        aria-hidden
                        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                      >
                        <div
                          className={cn(
                            "h-full rounded-full",
                            host.role === "light" && host.tokenShare >= 0.25
                              ? "bg-warning-foreground"
                              : "bg-foreground/65",
                          )}
                          style={{ width: `${barWidth}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function ScorecardStat({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-2xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium text-foreground tabular-nums">{value}</dd>
    </div>
  );
}

function CacheModelList({
  title,
  entries,
}: {
  readonly title: string;
  readonly entries: readonly ModelCacheEntry[];
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-2xs text-muted-foreground">{title}</span>
      <ul className="flex flex-col gap-1 text-xs tabular-nums">
        {entries.map((entry) => {
          const presentation = PROVIDER_PRESENTATION[entry.provider];
          return (
            <li
              key={entry.key}
              className="flex items-center justify-between gap-2 rounded bg-muted/30 px-2 py-1"
            >
              <span className="flex min-w-0 items-center gap-1.5 text-foreground">
                <ProviderInstanceIcon
                  driverKind={presentation.driverKind}
                  displayName={presentation.label}
                  iconClassName="size-3 shrink-0"
                />
                <span className="truncate">{entry.label}</span>
              </span>
              <span className="shrink-0 text-muted-foreground">
                <span className="font-medium text-foreground">{formatPercent(entry.hitRate)}</span>{" "}
                <span className="text-2xs">
                  <T>
                    (<Var>{formatTokens(entry.inputTokens)}</Var> in)
                  </T>
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
