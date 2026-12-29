/** Picks worker models by each subscription's quota pace across Codex, Antigravity (Google AI Ultra), Claude, and API targets, and refuses ones at a usage stop.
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

/** Older readings say nothing about pace; stops still apply until their window resets. */
const STALE_AFTER_MS = 30 * 60 * 1000;
const SESSION_STOP_USED_PERCENT = 90;
/** Protects interactive capacity on every balanced subscription even outside the main reserve. */
const QUOTA_HARD_STOP_USED_PERCENT = 95;
/** Another model must beat the role's target by this many points to take the worker. */
const TIE_BAND_POINTS = 10;

type PaceBasis = "weekly" | "monthly" | "session";

interface Standing {
  readonly selection: ModelSelection;
  /** Why the model takes no workers right now. */
  readonly stop: string | null;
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
  const candidate = (matched?.slug ?? model).trim().toLowerCase();
  if (/^(?:claude|gpt|o[134](?:$|-)|codex|opus|sonnet|haiku)/.test(candidate)) {
    return "3p";
  }
  if (
    /^(?:gemini|neon|carbon|helium|hydrogen)/.test(candidate) ||
    candidate.includes("gemini")
  ) {
    return "gemini";
  }
  return undefined;
}

function antigravityWindowMatchesModel(
  provider: ServerProvider,
  window: ServerProviderUsageWindow,
  model: string | null,
): boolean {
  if (provider.driver !== "antigravity" || model === null) return true;
  const pool = /^(gemini|3p)-/i.exec(window.id)?.[1]?.toLowerCase();
  if (pool === undefined) return true;
  const family = resolveAntigravityFamily(provider, model);
  if (family === undefined) return true;
  return pool === family;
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

interface Context {
  readonly settings: Pick<AgentSettings, "agentWorkerBalanceModels" | "agentMainReservePercent">;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly now: number;
  /** The thread's agent: its subscription keeps the reserve. */
  readonly mainInstanceId: ProviderInstanceId;
}

function standing(context: Context, selection: ModelSelection): Standing {
  const provider = context.providers.find((entry) => entry.instanceId === selection.instanceId);
  if (provider === undefined || !provider.enabled || !isProviderAvailable(provider)) {
    return {
      selection,
      stop: "not available",
      spare: null,
      remaining: null,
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
    return {
      selection,
      stop: `${exhausted.label} limit reached`,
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
    return {
      selection,
      stop: `${session.label} ${Math.round(session.usedPercent)}% used (hard stop at ${SESSION_STOP_USED_PERCENT}%)`,
      spare: null,
      remaining: remainingPercent(session),
      paceBasis: "session",
      hasMeteredQuota,
    };
  }
  const hardStoppedQuota = windows.find(
    (window) =>
      (window.kind === "weekly" || window.kind === "monthly") &&
      window.overageAllowed !== true &&
      window.usedPercent >= QUOTA_HARD_STOP_USED_PERCENT,
  );
  if (hardStoppedQuota !== undefined) {
    return {
      selection,
      stop: `${hardStoppedQuota.label} ${Math.round(hardStoppedQuota.usedPercent)}% used (hard stop at ${QUOTA_HARD_STOP_USED_PERCENT}%)`,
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
    selection.instanceId === context.mainInstanceId &&
    metrics.remaining !== null &&
    metrics.basis !== null &&
    metrics.remaining <= reserve
  ) {
    const periodLabel =
      metrics.basis === "weekly" ? "week" : metrics.basis === "monthly" ? "month" : "session";
    return {
      selection,
      stop: `your own subscription has ${metrics.remaining}% of its ${periodLabel} left (reserve ${reserve}%)`,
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

function mostRoom(open: ReadonlyArray<Standing>): (Standing & { readonly spare: number }) | undefined {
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

/** The worker model for a delegation that left target out. `usual` is the role's target. */
export function balanceWorker(
  context: Context,
  usual: ModelSelection,
): Balanced | OrchestratorMcpFailure {
  const all = standings(context, usual);
  const usualStanding = all[0]!;
  const open = all.filter((entry) => entry.stop === null);
  if (open.length === 0) return noRoomFailure(all);
  const best = mostRoom(open);
  if (usualStanding.stop !== null) {
    const chosen = best ?? open[0]!;
    return {
      selection: chosen.selection,
      routing: `${label(chosen.selection)} (${standingSummary(chosen)}) instead of ${label(usual)}: ${usualStanding.stop}.`,
    };
  }
  if (usualStanding.spare === null) {
    // When the role defaults to an unmetered/API model (e.g. Pi), prefer a subscription target
    // that has clear spare quota headroom before spending API credits.
    if (!usualStanding.hasMeteredQuota && best !== undefined && best.spare >= TIE_BAND_POINTS) {
      return {
        selection: best.selection,
        routing: `${label(best.selection)} (${standingSummary(best)}) over unmetered ${label(usual)}.`,
      };
    }
    return {
      selection: undefined,
      routing: !usualStanding.hasMeteredQuota
        ? `${label(usual)}, the role's target (unmetered API; no subscription has +${TIE_BAND_POINTS} spare points).`
        : `${label(usual)}, the role's target: no fresh usage reading to balance on.`,
    };
  }
  if (
    best === undefined ||
    sameModel(best.selection, usualStanding.selection) ||
    best.spare - usualStanding.spare < TIE_BAND_POINTS
  ) {
    return {
      selection: undefined,
      routing: `${label(usual)}, the role's target (${standingSummary(usualStanding)}).`,
    };
  }
  return {
    selection: best.selection,
    routing: `${label(best.selection)} (${standingSummary(best)}) over ${label(usual)} (${standingSummary(usualStanding)}).`,
  };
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
      : context.providers.find((provider) => provider.driver === requested.driverKind)
          ?.instanceId);
  if (instanceId === undefined) return undefined;
  const model =
    requested.model ??
    context.settings.agentWorkerBalanceModels.find((entry) => entry.instanceId === instanceId)
      ?.model;
  if (model === undefined) return undefined;
  const target = standing(context, { instanceId, model });
  if (target.stop === null) return undefined;
  const others = context.settings.agentWorkerBalanceModels
    .filter((selection) => !sameModel(selection, target.selection))
    .map((selection) => standing(context, selection))
    .filter((entry) => entry.stop === null);
  const alternative = mostRoom(others) ?? others[0];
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
    metrics.basis === "weekly"
      ? "Weekly"
      : metrics.basis === "monthly"
        ? "Monthly"
        : "Session";
  const head = `${prefix ? `${prefix} ${basisLabel.toLowerCase()}` : basisLabel} ${metrics.remaining}% left${
    metrics.spare === null ? "" : ` (${points(metrics.spare, metrics.basis)})`
  }`;
  if (metrics.basis === "session") return head;
  const session = windows.find((window) => window.kind === "session");
  return session === undefined
    ? head
    : `${head}; session ${Math.round(session.usedPercent)}% used`;
}

/** One line for orchestrator_capabilities: quota room and session use, when the provider reports them. */
export function usageHeadroom(provider: ServerProvider, now: number): string | undefined {
  const windows = liveWindows(provider, null, now);
  if (windows.length === 0) return undefined;
  if (provider.driver === "antigravity") {
    const geminiWindows = windows.filter((window) => window.id.toLowerCase().startsWith("gemini-"));
    const thirdPartyWindows = windows.filter((window) => window.id.toLowerCase().startsWith("3p-"));
    if (geminiWindows.length > 0 || thirdPartyWindows.length > 0) {
      const parts = [
        geminiWindows.length > 0 ? formatPoolHeadroom(geminiWindows, now, "Gemini") : undefined,
        thirdPartyWindows.length > 0
          ? formatPoolHeadroom(thirdPartyWindows, now, "3p")
          : undefined,
      ].filter((part): part is string => part !== undefined);
      if (parts.length > 0) return parts.join(" | ");
    }
  }
  return formatPoolHeadroom(windows, now);
}
