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
import {
  isNvidiaModelCoolingDown,
  isNvidiaModelSlug,
  nvidiaModelCooldownRemainingMs,
  pickHealthyNvidiaFallback,
} from "./NvidiaNimHealth.ts";

/** Older readings say nothing about pace; stops still apply until their window resets. */
const STALE_AFTER_MS = 30 * 60 * 1000;
const SESSION_STOP_USED_PERCENT = 90;
/** Protects interactive capacity on every balanced subscription even outside the main reserve. */
const QUOTA_HARD_STOP_USED_PERCENT = 95;
/** Another model must beat the role's target by this many points to take the worker. */
const TIE_BAND_POINTS = 10;

type PaceBasis = "weekly" | "monthly" | "session";
type StopKind = "unavailable" | "quota_ceiling" | "main_reserve";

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
  /** Percent left minus percent of the quota window left, on its governing window. */
  readonly spare: number | null;
  /** Remaining percent on the governing quota window, when metered. */
  readonly remaining: number | null;
  /** Which quota window governs `spare` and `remaining`. */
  readonly paceBasis: PaceBasis | null;
  /** True when the provider reports live subscription quota windows for this model. */
  readonly hasMeteredQuota: boolean;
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
  if (!entry.hasMeteredQuota) {
    return "unmetered API target";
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

function computeQuotaMetrics(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
): {
  readonly basis: PaceBasis | null;
  readonly spare: number | null;
  readonly remaining: number | null;
} {
  for (const basis of ["weekly", "monthly", "session"] as const) {
    const matching = windows.filter((window) => window.kind === basis);
    if (matching.length === 0) continue;
    const remaining = Math.min(...matching.map(remainingPercent));
    let spare: number | null = null;
    for (const window of matching) {
      const value = windowSpare(window, now);
      if (value === null) continue;
      spare = spare === null ? value : Math.min(spare, value);
    }
    return { basis, spare, remaining };
  }
  return { basis: null, spare: null, remaining: null };
}

export interface Context {
  readonly settings: Pick<
    AgentSettings,
    "agentWorkerBalanceModels" | "agentMainReservePercent" | "workerQuotaFailoverEnabled"
  >;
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
    };
  }
  if (
    provider.driver === "pi" &&
    isNvidiaModelSlug(selection.model) &&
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
    };
  }
  const windows = liveWindows(provider, selection.model, context.now);
  const hasMeteredQuota = windows.length > 0;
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
    };
  }
  const metrics = computeQuotaMetrics(windows, context.now);
  const reserve = context.settings.agentMainReservePercent;
  if (
    reserve > 0 &&
    matchesMainReserveBucket(context, selection) &&
    metrics.remaining !== null &&
    metrics.basis !== null &&
    metrics.remaining <= reserve
  ) {
    const periodLabel =
      metrics.basis === "weekly" ? "week" : metrics.basis === "monthly" ? "month" : "session";
    return {
      selection,
      stop: `your own subscription has ${metrics.remaining}% of its ${periodLabel} left (reserve ${reserve}%)`,
      stopKind: "main_reserve",
      ceilingLabel: null,
      spare: null,
      remaining: metrics.remaining,
      paceBasis: metrics.basis,
      hasMeteredQuota,
    };
  }
  const checkedAt = limits === undefined ? Number.NaN : Date.parse(limits.checkedAt);
  const fresh = Number.isFinite(checkedAt) && context.now - checkedAt <= STALE_AFTER_MS;
  return {
    selection,
    stop: null,
    stopKind: null,
    ceilingLabel: null,
    spare: fresh ? metrics.spare : null,
    remaining: fresh ? metrics.remaining : null,
    paceBasis: metrics.basis,
    hasMeteredQuota,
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
  const metered = pickBestMetered(open, context, parentBucket);
  if (metered !== undefined) return metered;
  if (parentBucket !== null) {
    const differentBucket = open.find(
      (entry) => quotaBucketKey(context.providers, entry.selection) !== parentBucket,
    );
    if (differentBucket !== undefined) return differentBucket;
  }
  return open[0];
}

function quotaFailoverReason(from: ModelSelection, ceilingLabel: string, to: Standing): string {
  return `quota failover from ${label(from)} (${ceilingLabel}) -> ${label(to.selection)} (${standingSummary(to)}).`;
}

const noRoomFailure = (all: ReadonlyArray<Standing>) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `No worker model has room (${all.map((entry) => `${label(entry.selection)}: ${entry.stop}`).join("; ")}). Do this task yourself.`,
  });

export interface Balanced {
  /** The model to run, or undefined to keep the role's usual target. */
  readonly selection: ModelSelection | undefined;
  readonly routing: string;
}

/**
 * Automatic quota-window failover for fixed or non-balanced worker targets.
 * Returns `null` when the target has not hit a hard quota ceiling or no failover pool is configured.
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
  const open = candidateStandings.filter((entry) => entry.stop === null);
  if (open.length === 0) {
    return noRoomFailure([usualStanding, ...candidateStandings]);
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
  const parentBucket = parentQuotaBucket(context);

  if (usualStanding.stopKind === "quota_ceiling") {
    if (!context.settings.workerQuotaFailoverEnabled) {
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `${label(usual)} hit its quota ceiling (${usualStanding.ceilingLabel ?? usualStanding.stop}) and quota-aware auto-failover is off. Do this task yourself or enable quota failover.`,
      });
    }
    const fallbackPool = [...open];
    if (
      fallbackPool.length === 0 &&
      context.fallbackModelSelection !== undefined &&
      context.fallbackModelSelection !== null &&
      !all.some((entry) => sameModel(entry.selection, context.fallbackModelSelection!))
    ) {
      const fallbackStanding = standing(context, context.fallbackModelSelection);
      if (fallbackStanding.stop === null) {
        fallbackPool.push(fallbackStanding);
      }
    }
    if (fallbackPool.length === 0) return noRoomFailure(all);
    const chosen = pickBestOpen(fallbackPool, context, parentBucket)!;
    return {
      selection: chosen.selection,
      routing: quotaFailoverReason(usual, usualStanding.ceilingLabel ?? "quota limit", chosen),
    };
  }

  if (open.length === 0) return noRoomFailure(all);

  if (usualStanding.stop !== null) {
    const chosen = pickBestOpen(open, context, parentBucket)!;
    return {
      selection: chosen.selection,
      routing: `${label(chosen.selection)} (${standingSummary(chosen)}) instead of ${label(usual)}: ${usualStanding.stop}.`,
    };
  }

  const best = pickBestMetered(open, context, parentBucket);
  if (usualStanding.spare === null) {
    // When the role defaults to an unmetered/API model (e.g. Pi), prefer a subscription target
    // that has clear spare quota headroom before spending API credits.
    if (!usualStanding.hasMeteredQuota && best !== undefined && best.spare >= TIE_BAND_POINTS) {
      return {
        selection: best.selection,
        routing: `${label(best.selection)} (${standingSummary(best)}) over unmetered ${label(usual)}.`,
      };
    }
    if (usualStanding.nvidiaFailoverFrom !== undefined) {
      return {
        selection: usualStanding.selection,
        routing: `NVIDIA NIM failover from ${label(usual)} (cooling down) -> ${label(usualStanding.selection)} (unmetered API; no subscription has +${TIE_BAND_POINTS} spare points).`,
      };
    }
    return {
      selection: undefined,
      routing: !usualStanding.hasMeteredQuota
        ? `${label(usual)}, the role's target (unmetered API; no subscription has +${TIE_BAND_POINTS} spare points).`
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
      open.filter(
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
 * configured on a healthy subscription worker target (e.g. `antigravity/gemini-4-neon`),
 * reroute to the subscription target automatically so sessions do not burn API credits
 * when the user asked for a model name like "Neon High".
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
    .filter((entry) => entry.stop === null);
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
