/**
 * Fork add-on(serve-efficiency): pure fleet, context HUD, swarm tree, wake-up digest,
 * and mobile home widget selectors shared across web, desktop, and mobile clients.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HomeWidgetContent,
  HomeWidgetElement,
  HomeWidgetListItem,
  HomeWidgetTone,
} from "@t3tools/contracts/homeWidget";
import * as DateTime from "effect/DateTime";
import { type M, mSource, msg } from "gt-i18n";

export const CONTEXT_HUD_ROLLOVER_THRESHOLD_TOKENS = 150_000;
export const SWARM_MAX_LIVE_WORKERS = 20;
export const SWARM_MAX_DEPTH = 2;
export const SWARM_DEFAULT_STALL_MS = 5 * 60 * 1000;

const HOME_WIDGET_TITLE_MAX_CHARS = 60;
const HOME_WIDGET_TEXT_MAX_CHARS = 200;
const HOME_WIDGET_LIST_MAX_ITEMS = 8;

/** Flexible token usage input accepted by `selectContextHudMetrics`. */
export interface ContextHudUsageInput {
  readonly usedTokens?: number | null | undefined;
  readonly totalTokens?: number | null | undefined;
  readonly inputTokens?: number | null | undefined;
  readonly cachedInputTokens?: number | null | undefined;
  readonly cacheCreationTokens?: number | null | undefined;
  readonly outputTokens?: number | null | undefined;
  /** Optional 4-column turn cache telemetry (`fork_turn_cache_stats`). */
  readonly logicalInput?: number | null | undefined;
  readonly cacheRead?: number | null | undefined;
  readonly cacheWrite?: number | null | undefined;
  /** Optional precomputed cache hit ratio in `[0, 1]`. */
  readonly cacheHitRatio?: number | null | undefined;
  readonly previousTotalTokens?: number | null | undefined;
  readonly lastTurnDeltaTokens?: number | null | undefined;
  readonly turnCount?: number | null | undefined;
  /** Optional recent per-turn cumulative token totals (oldest to newest). */
  readonly recentTurnTotals?: ReadonlyArray<number> | null | undefined;
  readonly maxTokens?: number | null | undefined;
  readonly rolloverThresholdTokens?: number | null | undefined;
}

export interface ContextHudMetrics {
  readonly totalTokens: number;
  readonly cacheHitPct: number;
  readonly velocityPerTurn: number;
  readonly needsRollover: boolean;
  readonly rolloverThresholdTokens: number;
  readonly maxTokens: number | null;
  readonly usedPercentage: number | null;
}

export type SwarmNodeStatus = "running" | "waiting" | "stalled" | "completed" | "failed" | "idle";

/** Structural thread input compatible with `EnvironmentThreadShell` and mobile summaries. */
export interface SwarmThreadNodeInput {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly updatedAt: string;
  readonly createdAt?: string | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly deletedAt?: string | null | undefined;
  readonly lineage?:
    | {
        readonly parentThreadId?: ThreadId | null | undefined;
        readonly relationshipToParent?: string | null | undefined;
      }
    | null
    | undefined;
  readonly runtime?:
    | {
        readonly status?: string | null | undefined;
        readonly lastError?: string | null | undefined;
      }
    | null
    | undefined;
  readonly latestRun?:
    | {
        readonly status?: string | null | undefined;
        readonly startedAt?: string | null | undefined;
        readonly completedAt?: string | null | undefined;
      }
    | null
    | undefined;
  readonly interactionMode?: string | null | undefined;
  readonly remoteWorking?: boolean | undefined;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly hasPendingApprovals?: boolean | undefined;
  readonly hasPendingUserInput?: boolean | undefined;
  readonly hasActionableProposedPlan?: boolean | undefined;
  readonly pendingSubagentRequest?: unknown | null | undefined;
  readonly pendingGuestMessageCount?: number | undefined;
  /** Optional token total reported for this thread (or batch member). */
  readonly tokenTotal?: number | null | undefined;
  readonly hostLabel?: string | null | undefined;
  readonly providerLabel?: string | null | undefined;
  readonly stalled?: boolean | null | undefined;
}

export interface SelectSwarmTreeOptions {
  readonly nowMs?: number | undefined;
  readonly stallThresholdMs?: number | undefined;
  readonly maxLiveWorkers?: number | undefined;
  readonly rootThreadId?: ThreadId | null | undefined;
}

export interface SwarmNodeBase {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly status: SwarmNodeStatus;
  readonly isLive: boolean;
  readonly isStalled: boolean;
  readonly ownTokens: number;
  readonly subtreeTokens: number;
  readonly hostLabel: string | null;
  readonly providerLabel: string | null;
  readonly updatedAtMs: number;
}

export interface SwarmLeafNode extends SwarmNodeBase {
  readonly depth: 2;
  readonly parentId: ThreadId;
  readonly leadId: ThreadId;
  /** Number of deeper descendants clamped under this depth-2 leaf. */
  readonly overflowChildCount: number;
}

export interface SwarmLeadNode extends SwarmNodeBase {
  readonly depth: 1;
  readonly parentId: ThreadId;
  readonly liveWorkerCount: number;
  readonly stalledCount: number;
  readonly totalWorkerCount: number;
  readonly leaves: ReadonlyArray<SwarmLeafNode>;
}

export interface SwarmParentNode extends SwarmNodeBase {
  readonly depth: 0;
  readonly liveWorkerCount: number;
  readonly stalledCount: number;
  readonly totalWorkerCount: number;
  readonly leads: ReadonlyArray<SwarmLeadNode>;
}

export interface SwarmTreeSelection {
  readonly roots: ReadonlyArray<SwarmParentNode>;
  readonly liveCount: number;
  readonly maxLiveWorkers: number;
  readonly maxDepth: typeof SWARM_MAX_DEPTH;
  readonly atCapacity: boolean;
  readonly stalledCount: number;
  readonly stalledThreadIds: ReadonlyArray<ThreadId>;
  readonly batchTokenTotal: number;
  readonly totalNodes: number;
}

export type WakeupAttentionReason = "approval" | "input" | "plan" | "subagent" | "guest" | "error";

export interface WakeupDigestEntry {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly hostLabel: string | null;
  readonly updatedAtMs: number;
  readonly tokenTotal: number;
  readonly status: SwarmNodeStatus;
  readonly attentionReason: WakeupAttentionReason | null;
}

export interface SelectWakeupDigestOptions {
  readonly nowMs?: number | undefined;
  readonly stallThresholdMs?: number | undefined;
}

export interface WakeupDigest {
  readonly sinceMs: number;
  readonly completed: ReadonlyArray<WakeupDigestEntry>;
  readonly needsYou: ReadonlyArray<WakeupDigestEntry>;
  readonly stalled: ReadonlyArray<WakeupDigestEntry>;
  readonly stillRunningCount: number;
  readonly totalChangedCount: number;
  readonly totalTokens: number;
  readonly isEmpty: boolean;
}

export interface WakeupDigestMarkdownLabels {
  readonly title?: string | undefined;
  readonly generatedForWindow?: string | undefined;
  readonly needsYouHeading?: string | undefined;
  readonly stalledHeading?: string | undefined;
  readonly completedHeading?: string | undefined;
  readonly emptyLine?: string | undefined;
  readonly summaryHeading?: string | undefined;
}

export interface MobileHomeWidgetSummaryInput {
  readonly swarm?: SwarmTreeSelection | null | undefined;
  readonly digest?: WakeupDigest | null | undefined;
  readonly contextHud?: ContextHudMetrics | null | undefined;
  readonly onlineHosts?: number | null | undefined;
  readonly totalHosts?: number | null | undefined;
  readonly activeHostLabel?: string | null | undefined;
}

export interface MobileHomeWidgetSet {
  readonly fleetGlance: HomeWidgetContent;
  readonly needsYou: HomeWidgetContent;
  readonly wakeupBrief: HomeWidgetContent;
  readonly all: readonly [HomeWidgetContent, HomeWidgetContent, HomeWidgetContent];
}

function asNonNegativeNumber(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function asPositiveNumber(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clipWidgetText(raw: string, maxLength: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return "-";
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

/** Formats token counts cleanly for compact pills and widgets (e.g., `118k`, `1.2M`, `850`). */
export function formatCompactTokenCount(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
  if (safe >= 1_000_000) {
    const millions = safe / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`;
  }
  if (safe >= 1_000) {
    const thousands = safe / 1_000;
    return `${thousands >= 10 ? Math.round(thousands) : Number(thousands.toFixed(1))}k`;
  }
  return String(safe);
}

/** Formats the compact composer HUD readout (`118k · 91%⚡ · +6k/t`). */
export function formatContextHudLabel(metrics: ContextHudMetrics): string {
  const totalLabel = formatCompactTokenCount(metrics.totalTokens);
  const velocityLabel = formatCompactTokenCount(metrics.velocityPerTurn);
  return `${totalLabel} · ${metrics.cacheHitPct}%⚡ · +${velocityLabel}/t`;
}

/**
 * Pure selector deriving composer Context HUD metrics and the 150K rollover flag.
 */
export function selectContextHudMetrics(
  usage: ContextHudUsageInput | null | undefined,
): ContextHudMetrics {
  const threshold =
    asPositiveNumber(usage?.rolloverThresholdTokens) ?? CONTEXT_HUD_ROLLOVER_THRESHOLD_TOKENS;
  const maxTokens = asPositiveNumber(usage?.maxTokens);

  if (usage == null) {
    return {
      totalTokens: 0,
      cacheHitPct: 0,
      velocityPerTurn: 0,
      needsRollover: false,
      rolloverThresholdTokens: threshold,
      maxTokens,
      usedPercentage: null,
    };
  }

  const usedTokens = asNonNegativeNumber(usage.usedTokens);
  const explicitTotal = asNonNegativeNumber(usage.totalTokens);
  const logicalInput = asNonNegativeNumber(usage.logicalInput);
  const inputTokens = asNonNegativeNumber(usage.inputTokens);
  const cachedInputTokens = asNonNegativeNumber(usage.cachedInputTokens);
  const cacheCreationTokens = asNonNegativeNumber(usage.cacheCreationTokens);
  const outputTokens = asNonNegativeNumber(usage.outputTokens) ?? 0;

  let totalTokens: number;
  if (usedTokens !== null) {
    totalTokens = Math.round(usedTokens);
  } else if (explicitTotal !== null) {
    totalTokens = Math.round(explicitTotal);
  } else if (logicalInput !== null) {
    totalTokens = Math.round(logicalInput + outputTokens);
  } else {
    const inferredInput = Math.max(
      inputTokens ?? 0,
      (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0),
    );
    totalTokens = Math.round(inferredInput + outputTokens);
  }

  const directRatio = asNonNegativeNumber(usage.cacheHitRatio);
  const cacheRead = asNonNegativeNumber(usage.cacheRead);
  let cacheRatio = 0;
  if (directRatio !== null) {
    cacheRatio = clampUnit(directRatio);
  } else if (logicalInput !== null && logicalInput > 0 && cacheRead !== null) {
    cacheRatio = clampUnit(cacheRead / logicalInput);
  } else if (inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null) {
    cacheRatio = clampUnit(cachedInputTokens / inputTokens);
  } else if (cachedInputTokens !== null && cacheCreationTokens !== null) {
    const denom = cachedInputTokens + cacheCreationTokens;
    cacheRatio = denom > 0 ? clampUnit(cachedInputTokens / denom) : 0;
  }
  const cacheHitPct = Math.round(cacheRatio * 100);

  let velocityPerTurn = 0;
  const explicitDelta = asNonNegativeNumber(usage.lastTurnDeltaTokens);
  if (explicitDelta !== null) {
    velocityPerTurn = Math.round(explicitDelta);
  } else if (usage.recentTurnTotals != null && usage.recentTurnTotals.length >= 2) {
    const finiteTotals = usage.recentTurnTotals.filter(
      (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
    );
    if (finiteTotals.length >= 2) {
      const windowStart = Math.max(1, finiteTotals.length - 4);
      let deltaSum = 0;
      let deltaCount = 0;
      for (let index = windowStart; index < finiteTotals.length; index += 1) {
        const current = finiteTotals[index] ?? 0;
        const previous = finiteTotals[index - 1] ?? 0;
        if (current >= previous) {
          deltaSum += current - previous;
          deltaCount += 1;
        }
      }
      velocityPerTurn = deltaCount > 0 ? Math.round(deltaSum / deltaCount) : 0;
    }
  } else {
    const previousTotal = asNonNegativeNumber(usage.previousTotalTokens);
    const turnCount = asPositiveNumber(usage.turnCount);
    if (previousTotal !== null) {
      velocityPerTurn = Math.max(0, Math.round(totalTokens - previousTotal));
    } else if (turnCount !== null) {
      velocityPerTurn = Math.max(0, Math.round(totalTokens / turnCount));
    }
  }

  const usedPercentage =
    maxTokens !== null ? Math.min(100, Math.round((totalTokens / maxTokens) * 100)) : null;

  return {
    totalTokens,
    cacheHitPct,
    velocityPerTurn,
    needsRollover: totalTokens >= threshold,
    rolloverThresholdTokens: threshold,
    maxTokens,
    usedPercentage,
  };
}

function isThreadArchivedOrDeleted(thread: SwarmThreadNodeInput): boolean {
  return (
    (thread.archivedAt !== undefined && thread.archivedAt !== null) ||
    (thread.deletedAt !== undefined && thread.deletedAt !== null)
  );
}

function threadActivityMs(thread: SwarmThreadNodeInput): number {
  return Math.max(
    parseIsoMs(thread.latestRun?.completedAt),
    parseIsoMs(thread.latestRun?.startedAt),
    parseIsoMs(thread.updatedAt),
    parseIsoMs(thread.createdAt),
  );
}

function isRunStatusLive(status: string | null | undefined): boolean {
  return (
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting" ||
    status === "in_progress"
  );
}

function isRunStatusFailed(status: string | null | undefined): boolean {
  return status === "error" || status === "failed";
}

function isRunStatusCompleted(status: string | null | undefined): boolean {
  return status === "completed" || status === "done" || status === "settled";
}

function classifySwarmNodeStatus(
  thread: SwarmThreadNodeInput,
  referenceMs: number,
  stallThresholdMs: number,
): { readonly status: SwarmNodeStatus; readonly isLive: boolean; readonly isStalled: boolean } {
  const runtimeStatus = thread.runtime?.status ?? null;
  const runStatus = thread.latestRun?.status ?? null;
  const updatedAtMs = threadActivityMs(thread);

  const hasError =
    isRunStatusFailed(runtimeStatus) ||
    isRunStatusFailed(runStatus) ||
    Boolean(thread.runtime?.lastError);

  const liveByState =
    Boolean(thread.remoteWorking) || isRunStatusLive(runtimeStatus) || isRunStatusLive(runStatus);

  const timedOutStall =
    liveByState &&
    updatedAtMs > 0 &&
    referenceMs > updatedAtMs &&
    referenceMs - updatedAtMs >= stallThresholdMs;

  const isStalled = thread.stalled === true || Boolean(thread.blockedOnThreadWait) || timedOutStall;

  if (isStalled) {
    return { status: "stalled", isLive: liveByState || thread.stalled === true, isStalled: true };
  }
  if (hasError && !liveByState) {
    return { status: "failed", isLive: false, isStalled: false };
  }
  if (liveByState) {
    const waiting =
      runtimeStatus === "waiting" ||
      runStatus === "waiting" ||
      Boolean(thread.hasPendingApprovals) ||
      Boolean(thread.hasPendingUserInput);
    return { status: waiting ? "waiting" : "running", isLive: true, isStalled: false };
  }
  if (isRunStatusCompleted(runStatus) || thread.latestRun?.completedAt != null) {
    return { status: "completed", isLive: false, isStalled: false };
  }
  return { status: "idle", isLive: false, isStalled: false };
}

function nodePriorityRank(status: SwarmNodeStatus): number {
  switch (status) {
    case "stalled":
      return 0;
    case "waiting":
      return 1;
    case "running":
      return 2;
    case "failed":
      return 3;
    case "completed":
      return 4;
    case "idle":
      return 5;
  }
}

function compareNodes<T extends SwarmNodeBase>(left: T, right: T): number {
  return (
    nodePriorityRank(left.status) - nodePriorityRank(right.status) ||
    right.updatedAtMs - left.updatedAtMs ||
    left.id.localeCompare(right.id)
  );
}

/**
 * Pure selector assembling a depth-capped (`d2`) Parent -> Depth-1 Lead -> Depth-2 Leaf
 * swarm tree with `liveCount / 20`, stalled badges, and batch token totals.
 */
export function selectSwarmTree(
  threads: ReadonlyArray<SwarmThreadNodeInput>,
  options?: SelectSwarmTreeOptions,
): SwarmTreeSelection {
  const maxLiveWorkers = asPositiveNumber(options?.maxLiveWorkers) ?? SWARM_MAX_LIVE_WORKERS;
  const stallThresholdMs = asPositiveNumber(options?.stallThresholdMs) ?? SWARM_DEFAULT_STALL_MS;

  const activeThreads = threads.filter((thread) => !isThreadArchivedOrDeleted(thread));
  let latestObservedMs = 0;
  for (const thread of activeThreads) {
    const ms = threadActivityMs(thread);
    if (ms > latestObservedMs) latestObservedMs = ms;
  }
  const referenceMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : latestObservedMs;

  const byId = new Map<ThreadId, SwarmThreadNodeInput>();
  const childrenByParent = new Map<ThreadId, Array<SwarmThreadNodeInput>>();

  for (const thread of activeThreads) {
    byId.set(thread.id, thread);
  }

  for (const thread of activeThreads) {
    const parentId = thread.lineage?.parentThreadId ?? null;
    if (parentId !== null && parentId !== thread.id && byId.has(parentId)) {
      const siblings = childrenByParent.get(parentId);
      if (siblings !== undefined) {
        siblings.push(thread);
      } else {
        childrenByParent.set(parentId, [thread]);
      }
    }
  }

  const candidateRoots: Array<SwarmThreadNodeInput> = [];
  if (options?.rootThreadId != null) {
    const explicitRoot = byId.get(options.rootThreadId);
    if (explicitRoot !== undefined) candidateRoots.push(explicitRoot);
  } else {
    for (const thread of activeThreads) {
      const parentId = thread.lineage?.parentThreadId ?? null;
      const hasKnownParent = parentId !== null && parentId !== thread.id && byId.has(parentId);
      const hasChildren = (childrenByParent.get(thread.id)?.length ?? 0) > 0;
      const isSubagent = thread.lineage?.relationshipToParent === "subagent";
      if (!hasKnownParent && (hasChildren || isSubagent)) {
        candidateRoots.push(thread);
      }
    }
  }

  const stalledThreadIds: Array<ThreadId> = [];
  let totalLiveWorkers = 0;
  let totalStalled = 0;
  let batchTokenTotal = 0;
  let totalNodes = 0;

  const countOverflowDescendants = (
    startId: ThreadId,
    visited: Set<ThreadId>,
  ): { readonly count: number; readonly tokens: number; readonly live: number } => {
    const direct = childrenByParent.get(startId) ?? [];
    let count = 0;
    let tokens = 0;
    let live = 0;
    for (const child of direct) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const state = classifySwarmNodeStatus(child, referenceMs, stallThresholdMs);
      const ownTokens = Math.round(asNonNegativeNumber(child.tokenTotal) ?? 0);
      count += 1;
      tokens += ownTokens;
      if (state.isLive) live += 1;
      if (state.isStalled) {
        totalStalled += 1;
        stalledThreadIds.push(child.id);
      }
      const nested = countOverflowDescendants(child.id, visited);
      count += nested.count;
      tokens += nested.tokens;
      live += nested.live;
    }
    return { count, tokens, live };
  };

  const roots: Array<SwarmParentNode> = [];
  const globalVisited = new Set<ThreadId>();

  for (const rootThread of candidateRoots) {
    if (globalVisited.has(rootThread.id)) continue;
    globalVisited.add(rootThread.id);
    totalNodes += 1;

    const rootState = classifySwarmNodeStatus(rootThread, referenceMs, stallThresholdMs);
    const rootOwnTokens = Math.round(asNonNegativeNumber(rootThread.tokenTotal) ?? 0);
    if (rootState.isStalled) {
      totalStalled += 1;
      stalledThreadIds.push(rootThread.id);
    }

    const leads: Array<SwarmLeadNode> = [];
    let rootSubtreeTokens = rootOwnTokens;
    let rootLiveWorkers = 0;
    let rootStalledCount = rootState.isStalled ? 1 : 0;
    let rootTotalWorkers = 0;

    for (const leadThread of childrenByParent.get(rootThread.id) ?? []) {
      if (globalVisited.has(leadThread.id)) continue;
      globalVisited.add(leadThread.id);
      totalNodes += 1;

      const leadState = classifySwarmNodeStatus(leadThread, referenceMs, stallThresholdMs);
      const leadOwnTokens = Math.round(asNonNegativeNumber(leadThread.tokenTotal) ?? 0);
      if (leadState.isLive) {
        totalLiveWorkers += 1;
        rootLiveWorkers += 1;
      }
      if (leadState.isStalled) {
        totalStalled += 1;
        stalledThreadIds.push(leadThread.id);
      }

      const leaves: Array<SwarmLeafNode> = [];
      let leadSubtreeTokens = leadOwnTokens;
      let leadLiveWorkers = leadState.isLive ? 1 : 0;
      let leadStalledCount = leadState.isStalled ? 1 : 0;
      let leadTotalWorkers = 1;

      for (const leafThread of childrenByParent.get(leadThread.id) ?? []) {
        if (globalVisited.has(leafThread.id)) continue;
        globalVisited.add(leafThread.id);
        totalNodes += 1;

        const leafState = classifySwarmNodeStatus(leafThread, referenceMs, stallThresholdMs);
        const leafOwnTokens = Math.round(asNonNegativeNumber(leafThread.tokenTotal) ?? 0);
        const overflow = countOverflowDescendants(leafThread.id, globalVisited);
        totalNodes += overflow.count;

        const leafSubtreeTokens = leafOwnTokens + overflow.tokens;
        const leafLiveCount = (leafState.isLive ? 1 : 0) + overflow.live;

        if (leafState.isLive) totalLiveWorkers += 1;
        totalLiveWorkers += overflow.live;
        if (leafState.isStalled) {
          totalStalled += 1;
          stalledThreadIds.push(leafThread.id);
        }

        leadSubtreeTokens += leafSubtreeTokens;
        leadLiveWorkers += leafLiveCount;
        leadStalledCount += leafState.isStalled ? 1 : 0;
        leadTotalWorkers += 1 + overflow.count;
        rootLiveWorkers += leafLiveCount;

        leaves.push({
          id: leafThread.id,
          environmentId: leafThread.environmentId,
          title: leafThread.title.trim() || leafThread.id,
          depth: 2,
          parentId: rootThread.id,
          leadId: leadThread.id,
          status: leafState.status,
          isLive: leafState.isLive,
          isStalled: leafState.isStalled,
          ownTokens: leafOwnTokens,
          subtreeTokens: leafSubtreeTokens,
          hostLabel: leafThread.hostLabel ?? null,
          providerLabel: leafThread.providerLabel ?? null,
          updatedAtMs: threadActivityMs(leafThread),
          overflowChildCount: overflow.count,
        });
      }

      leaves.sort(compareNodes);
      rootSubtreeTokens += leadSubtreeTokens;
      rootStalledCount += leadStalledCount;
      rootTotalWorkers += leadTotalWorkers;

      leads.push({
        id: leadThread.id,
        environmentId: leadThread.environmentId,
        title: leadThread.title.trim() || leadThread.id,
        depth: 1,
        parentId: rootThread.id,
        status: leadState.status,
        isLive: leadState.isLive,
        isStalled: leadState.isStalled,
        ownTokens: leadOwnTokens,
        subtreeTokens: leadSubtreeTokens,
        liveWorkerCount: leadLiveWorkers,
        stalledCount: leadStalledCount,
        totalWorkerCount: leadTotalWorkers,
        hostLabel: leadThread.hostLabel ?? null,
        providerLabel: leadThread.providerLabel ?? null,
        updatedAtMs: threadActivityMs(leadThread),
        leaves,
      });
    }

    leads.sort(compareNodes);
    batchTokenTotal += rootSubtreeTokens;

    roots.push({
      id: rootThread.id,
      environmentId: rootThread.environmentId,
      title: rootThread.title.trim() || rootThread.id,
      depth: 0,
      status: rootState.status,
      isLive: rootState.isLive,
      isStalled: rootState.isStalled,
      ownTokens: rootOwnTokens,
      subtreeTokens: rootSubtreeTokens,
      liveWorkerCount: rootLiveWorkers,
      stalledCount: rootStalledCount,
      totalWorkerCount: rootTotalWorkers,
      hostLabel: rootThread.hostLabel ?? null,
      providerLabel: rootThread.providerLabel ?? null,
      updatedAtMs: threadActivityMs(rootThread),
      leads,
    });
  }

  roots.sort(compareNodes);

  return {
    roots,
    liveCount: totalLiveWorkers,
    maxLiveWorkers,
    maxDepth: SWARM_MAX_DEPTH,
    atCapacity: totalLiveWorkers >= maxLiveWorkers,
    stalledCount: totalStalled,
    stalledThreadIds,
    batchTokenTotal,
    totalNodes,
  };
}

/** Collects all live (or all) thread IDs inside a swarm parent or lead subtree for 1-click Stop Subtree. */
export function collectSubtreeThreadIds(
  node: SwarmParentNode | SwarmLeadNode | SwarmLeafNode,
  liveOnly = true,
): ReadonlyArray<ThreadId> {
  const ids: Array<ThreadId> = [];
  const push = (entry: SwarmNodeBase) => {
    if (!liveOnly || entry.isLive || entry.isStalled) {
      ids.push(entry.id);
    }
  };
  push(node);
  if (node.depth === 0) {
    for (const lead of node.leads) {
      push(lead);
      for (const leaf of lead.leaves) {
        push(leaf);
      }
    }
  } else if (node.depth === 1) {
    for (const leaf of node.leaves) {
      push(leaf);
    }
  }
  return ids;
}

function detectAttentionReason(
  thread: SwarmThreadNodeInput,
  status: SwarmNodeStatus,
): WakeupAttentionReason | null {
  if (thread.hasPendingApprovals) return "approval";
  if (thread.hasPendingUserInput) return "input";
  if (thread.pendingSubagentRequest != null) return "subagent";
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return "guest";
  if (thread.hasActionableProposedPlan && status !== "running") return "plan";
  if (status === "failed") return "error";
  return null;
}

/**
 * Pure, zero-LLM "While You Were Away" grouped summary (`completed`, `needsYou`, `stalled`).
 */
export function selectWakeupDigest(
  threads: ReadonlyArray<SwarmThreadNodeInput>,
  sinceMs: number,
  options?: SelectWakeupDigestOptions,
): WakeupDigest {
  const safeSinceMs = Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : 0;
  const stallThresholdMs = asPositiveNumber(options?.stallThresholdMs) ?? SWARM_DEFAULT_STALL_MS;
  const activeThreads = threads.filter((thread) => !isThreadArchivedOrDeleted(thread));

  let latestObservedMs = safeSinceMs;
  for (const thread of activeThreads) {
    const ms = threadActivityMs(thread);
    if (ms > latestObservedMs) latestObservedMs = ms;
  }
  const referenceMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : latestObservedMs;

  const needsYou: Array<WakeupDigestEntry> = [];
  const stalled: Array<WakeupDigestEntry> = [];
  const completed: Array<WakeupDigestEntry> = [];
  let stillRunningCount = 0;
  let totalTokens = 0;

  for (const thread of activeThreads) {
    const updatedAtMs = threadActivityMs(thread);
    const { status, isLive, isStalled } = classifySwarmNodeStatus(
      thread,
      referenceMs,
      stallThresholdMs,
    );
    const attentionReason = detectAttentionReason(thread, status);
    const tokenTotal = Math.round(asNonNegativeNumber(thread.tokenTotal) ?? 0);
    const changedSince = updatedAtMs >= safeSinceMs;

    const entry: WakeupDigestEntry = {
      id: thread.id,
      environmentId: thread.environmentId,
      title: thread.title.trim() || thread.id,
      hostLabel: thread.hostLabel ?? null,
      updatedAtMs,
      tokenTotal,
      status,
      attentionReason,
    };

    if (attentionReason !== null && (attentionReason !== "error" || changedSince)) {
      needsYou.push(entry);
      totalTokens += tokenTotal;
      continue;
    }

    if (isStalled) {
      stalled.push(entry);
      totalTokens += tokenTotal;
      continue;
    }

    if (isLive) {
      stillRunningCount += 1;
      if (changedSince) totalTokens += tokenTotal;
      continue;
    }

    const completedAtMs = parseIsoMs(thread.latestRun?.completedAt) || updatedAtMs;
    if (completedAtMs >= safeSinceMs && (status === "completed" || changedSince)) {
      completed.push(entry);
      totalTokens += tokenTotal;
    }
  }

  const byNewest = (left: WakeupDigestEntry, right: WakeupDigestEntry) =>
    right.updatedAtMs - left.updatedAtMs || left.id.localeCompare(right.id);

  needsYou.sort(byNewest);
  stalled.sort(byNewest);
  completed.sort(byNewest);

  const totalChangedCount = needsYou.length + stalled.length + completed.length;

  return {
    sinceMs: safeSinceMs,
    completed,
    needsYou,
    stalled,
    stillRunningCount,
    totalChangedCount,
    totalTokens,
    isEmpty: totalChangedCount === 0 && stillRunningCount === 0,
  };
}

/** Deterministic, zero-LLM Markdown formatter for 1-click "File Brief to Notes". */
export function formatWakeupDigestMarkdown(
  digest: WakeupDigest,
  labels?: WakeupDigestMarkdownLabels,
): string {
  const sinceIso =
    digest.sinceMs > 0 ? DateTime.formatIso(DateTime.makeUnsafe(digest.sinceMs)) : "session start";
  const lines: Array<string> = [
    `# ${labels?.title ?? "While You Were Away"}`,
    "",
    `${labels?.generatedForWindow ?? "Window since"}: \`${sinceIso}\``,
    "",
    `## ${labels?.summaryHeading ?? "Summary"}`,
    `- Needs You: ${digest.needsYou.length}`,
    `- Stalled: ${digest.stalled.length}`,
    `- Completed: ${digest.completed.length}`,
    `- Still Running: ${digest.stillRunningCount}`,
    `- Tokens Observed: ${formatCompactTokenCount(digest.totalTokens)}`,
  ];

  const appendSection = (heading: string, entries: ReadonlyArray<WakeupDigestEntry>) => {
    lines.push("", `## ${heading}`);
    if (entries.length === 0) {
      lines.push(`- ${labels?.emptyLine ?? "None"}`);
      return;
    }
    for (const entry of entries) {
      const meta: Array<string> = [];
      if (entry.attentionReason !== null) meta.push(entry.attentionReason);
      if (entry.hostLabel !== null) meta.push(entry.hostLabel);
      if (entry.tokenTotal > 0) meta.push(`${formatCompactTokenCount(entry.tokenTotal)} tok`);
      const suffix = meta.length > 0 ? ` (${meta.join(" · ")})` : "";
      lines.push(`- ${entry.title}${suffix}`);
    }
  };

  appendSection(labels?.needsYouHeading ?? "Needs You", digest.needsYou);
  appendSection(labels?.stalledHeading ?? "Stalled", digest.stalled);
  appendSection(labels?.completedHeading ?? "Completed", digest.completed);

  return `${lines.join("\n")}\n`;
}

function attentionReasonShortLabel(
  reason: WakeupAttentionReason | null,
  resolve: M = mSource,
): string {
  switch (reason) {
    case "approval":
      return resolve(msg("Approval"));
    case "input":
      return resolve(msg("Input"));
    case "plan":
      return resolve(msg("Plan"));
    case "subagent":
      return resolve(msg("Subagent"));
    case "guest":
      return resolve(msg("Guest"));
    case "error":
      return resolve(msg("Failed"));
    case null:
      return resolve(msg("Review"));
  }
}

/**
 * Pure selector producing strict `HomeWidgetElement` primitives (`Fleet Glance`,
 * `Needs You`, `Wake-Up Brief`) for `apps/mobile-nitro` TestFlight Home Screen widgets.
 */
export function selectMobileHomeWidgets(
  summary: MobileHomeWidgetSummaryInput,
): MobileHomeWidgetSet {
  const swarm = summary.swarm ?? null;
  const digest = summary.digest ?? null;
  const contextHud = summary.contextHud ?? null;

  const liveCount = swarm?.liveCount ?? digest?.stillRunningCount ?? 0;
  const maxLiveWorkers = swarm?.maxLiveWorkers ?? SWARM_MAX_LIVE_WORKERS;
  const stalledCount = swarm?.stalledCount ?? digest?.stalled.length ?? 0;
  const onlineHosts = asNonNegativeNumber(summary.onlineHosts);
  const totalHosts = asNonNegativeNumber(summary.totalHosts);

  // 1. Fleet Glance widget
  const fleetRowItems: Array<Extract<HomeWidgetElement, { readonly type: "text" }>> = [
    {
      type: "text",
      text: clipWidgetText(`${liveCount}/${maxLiveWorkers} live`, HOME_WIDGET_TEXT_MAX_CHARS),
      style: "metric",
      tone: liveCount >= maxLiveWorkers ? "warning" : liveCount > 0 ? "accent" : "secondary",
    },
  ];
  if (onlineHosts !== null && totalHosts !== null && totalHosts > 0) {
    fleetRowItems.push({
      type: "text",
      text: clipWidgetText(`${onlineHosts}/${totalHosts} hosts`, HOME_WIDGET_TEXT_MAX_CHARS),
      style: "metric",
      tone: onlineHosts === totalHosts ? "success" : "warning",
    });
  }
  if (contextHud !== null) {
    fleetRowItems.push({
      type: "text",
      text: clipWidgetText(`${contextHud.cacheHitPct}% cache`, HOME_WIDGET_TEXT_MAX_CHARS),
      style: "metric",
      tone: contextHud.cacheHitPct >= 70 ? "success" : "secondary",
    });
  }

  const fleetLoadTone: HomeWidgetTone =
    stalledCount > 0 ? "warning" : liveCount >= maxLiveWorkers ? "danger" : "accent";

  const fleetElements: Array<HomeWidgetElement> = [
    { type: "row", items: fleetRowItems },
    {
      type: "gauge",
      label: clipWidgetText(`Swarm capacity (d${SWARM_MAX_DEPTH})`, HOME_WIDGET_TEXT_MAX_CHARS),
      value: clampUnit(maxLiveWorkers > 0 ? liveCount / maxLiveWorkers : 0),
      valueText: clipWidgetText(`${liveCount}/${maxLiveWorkers}`, HOME_WIDGET_TEXT_MAX_CHARS),
      tone: fleetLoadTone,
    },
  ];

  if (contextHud !== null) {
    const contextRatio = clampUnit(
      contextHud.maxTokens !== null && contextHud.maxTokens > 0
        ? contextHud.totalTokens / contextHud.maxTokens
        : contextHud.totalTokens / contextHud.rolloverThresholdTokens,
    );
    fleetElements.push({
      type: "gauge",
      label: clipWidgetText("Context window", HOME_WIDGET_TEXT_MAX_CHARS),
      value: contextRatio,
      valueText: clipWidgetText(formatContextHudLabel(contextHud), HOME_WIDGET_TEXT_MAX_CHARS),
      tone: contextHud.needsRollover ? "warning" : "primary",
    });
  }

  const fleetCaptionParts: Array<string> = [];
  if (summary.activeHostLabel) fleetCaptionParts.push(summary.activeHostLabel);
  if (stalledCount > 0) fleetCaptionParts.push(`${stalledCount} stalled`);
  if (swarm !== null && swarm.batchTokenTotal > 0) {
    fleetCaptionParts.push(`${formatCompactTokenCount(swarm.batchTokenTotal)} batch tok`);
  }
  fleetElements.push({
    type: "text",
    text: clipWidgetText(
      fleetCaptionParts.length > 0 ? fleetCaptionParts.join(" · ") : "Fleet nominal",
      HOME_WIDGET_TEXT_MAX_CHARS,
    ),
    style: "caption",
    tone: stalledCount > 0 ? "warning" : "secondary",
  });

  const fleetGlance: HomeWidgetContent = {
    title: clipWidgetText("Fleet Glance", HOME_WIDGET_TITLE_MAX_CHARS),
    elements: fleetElements,
  };

  // 2. Needs You widget
  const needsItems = digest?.needsYou ?? [];
  const needsElements: Array<HomeWidgetElement> = [
    {
      type: "text",
      text: clipWidgetText(
        needsItems.length > 0 ? `${needsItems.length} waiting` : "All clear",
        HOME_WIDGET_TEXT_MAX_CHARS,
      ),
      style: "metric",
      tone: needsItems.length > 0 ? "warning" : "success",
    },
  ];
  if (needsItems.length > 0) {
    const listItems: Array<HomeWidgetListItem> = needsItems
      .slice(0, HOME_WIDGET_LIST_MAX_ITEMS)
      .map((entry) => ({
        text: clipWidgetText(entry.title, HOME_WIDGET_TEXT_MAX_CHARS),
        detail: clipWidgetText(
          entry.hostLabel
            ? `${attentionReasonShortLabel(entry.attentionReason)} · ${entry.hostLabel}`
            : attentionReasonShortLabel(entry.attentionReason),
          HOME_WIDGET_TEXT_MAX_CHARS,
        ),
      }));
    needsElements.push({ type: "list", items: listItems });
  } else {
    needsElements.push({
      type: "text",
      text: clipWidgetText("No pending approvals, prompts, or errors", HOME_WIDGET_TEXT_MAX_CHARS),
      style: "caption",
      tone: "secondary",
    });
  }

  const needsYou: HomeWidgetContent = {
    title: clipWidgetText("Needs You", HOME_WIDGET_TITLE_MAX_CHARS),
    elements: needsElements,
  };

  // 3. Wake-Up Brief widget
  const completedCount = digest?.completed.length ?? 0;
  const needsCount = needsItems.length;
  const briefStalledCount = digest?.stalled.length ?? stalledCount;

  const briefElements: Array<HomeWidgetElement> = [
    {
      type: "row",
      items: [
        {
          type: "text",
          text: clipWidgetText(`${completedCount} done`, HOME_WIDGET_TEXT_MAX_CHARS),
          style: "metric",
          tone: completedCount > 0 ? "success" : "secondary",
        },
        {
          type: "text",
          text: clipWidgetText(`${needsCount} need you`, HOME_WIDGET_TEXT_MAX_CHARS),
          style: "metric",
          tone: needsCount > 0 ? "warning" : "secondary",
        },
        {
          type: "text",
          text: clipWidgetText(`${briefStalledCount} stalled`, HOME_WIDGET_TEXT_MAX_CHARS),
          style: "metric",
          tone: briefStalledCount > 0 ? "danger" : "secondary",
        },
      ],
    },
  ];

  const highlightItems: Array<HomeWidgetListItem> = [];
  if (digest !== null) {
    for (const entry of digest.needsYou) {
      if (highlightItems.length >= HOME_WIDGET_LIST_MAX_ITEMS) break;
      highlightItems.push({
        text: clipWidgetText(entry.title, HOME_WIDGET_TEXT_MAX_CHARS),
        detail: clipWidgetText(
          attentionReasonShortLabel(entry.attentionReason),
          HOME_WIDGET_TEXT_MAX_CHARS,
        ),
        done: false,
      });
    }
    for (const entry of digest.stalled) {
      if (highlightItems.length >= HOME_WIDGET_LIST_MAX_ITEMS) break;
      highlightItems.push({
        text: clipWidgetText(entry.title, HOME_WIDGET_TEXT_MAX_CHARS),
        detail: clipWidgetText("Stalled", HOME_WIDGET_TEXT_MAX_CHARS),
        done: false,
      });
    }
    for (const entry of digest.completed) {
      if (highlightItems.length >= HOME_WIDGET_LIST_MAX_ITEMS) break;
      highlightItems.push({
        text: clipWidgetText(entry.title, HOME_WIDGET_TEXT_MAX_CHARS),
        done: true,
      });
    }
  }

  if (highlightItems.length > 0) {
    briefElements.push({ type: "list", items: highlightItems });
  } else {
    briefElements.push({
      type: "text",
      text: clipWidgetText(
        "Quiet window: no completed or blocked threads",
        HOME_WIDGET_TEXT_MAX_CHARS,
      ),
      style: "caption",
      tone: "secondary",
    });
  }

  const runningSummary = digest?.stillRunningCount ?? liveCount;
  const briefTokens = digest?.totalTokens ?? swarm?.batchTokenTotal ?? 0;
  briefElements.push({
    type: "text",
    text: clipWidgetText(
      briefTokens > 0
        ? `${runningSummary} running · ${formatCompactTokenCount(briefTokens)} tok`
        : `${runningSummary} running`,
      HOME_WIDGET_TEXT_MAX_CHARS,
    ),
    style: "caption",
    tone: "secondary",
  });

  const wakeupBrief: HomeWidgetContent = {
    title: clipWidgetText("Wake-Up Brief", HOME_WIDGET_TITLE_MAX_CHARS),
    elements: briefElements,
  };

  return {
    fleetGlance,
    needsYou,
    wakeupBrief,
    all: [fleetGlance, needsYou, wakeupBrief],
  };
}

export type AttentionQueueTier = "blocker" | "captain" | "error" | "running" | "unread";

export interface AttentionQueueInput extends SwarmThreadNodeInput {
  readonly isCaptain?: boolean | null | undefined;
  readonly hasUnseenCompletion?: boolean | undefined;
}

export interface AttentionQueueItem {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly tier: AttentionQueueTier;
  readonly priority: number;
  readonly sortMs: number;
}

const ATTENTION_PRIORITY: Readonly<Record<AttentionQueueTier, number>> = {
  blocker: 0,
  captain: 1,
  error: 2,
  running: 3,
  unread: 4,
};

/**
 * Unified "Needs You" attention queue selector shared across Web, Desktop, Mobile, and Mobile-Nitro.
 * Ranks threads strictly by human-unblock urgency: blockers -> captain escalations -> failed -> running -> unread.
 */
export function selectAttentionQueue(
  threads: ReadonlyArray<AttentionQueueInput>,
): ReadonlyArray<AttentionQueueItem> {
  const items: Array<AttentionQueueItem> = [];
  for (const thread of threads) {
    if (thread.deletedAt != null || thread.archivedAt != null) continue;
    const isBlocker =
      thread.hasPendingApprovals === true ||
      thread.hasPendingUserInput === true ||
      thread.hasActionableProposedPlan === true ||
      thread.pendingSubagentRequest != null ||
      (thread.pendingGuestMessageCount ?? 0) > 0;
    const isFailed =
      thread.runtime?.status === "error" ||
      thread.latestRun?.status === "failed" ||
      Boolean(thread.runtime?.lastError);
    const isRunning =
      thread.remoteWorking === true ||
      thread.runtime?.status === "running" ||
      thread.latestRun?.status === "running" ||
      thread.latestRun?.status === "queued" ||
      thread.latestRun?.status === "preparing" ||
      thread.latestRun?.status === "starting" ||
      thread.latestRun?.status === "waiting";
    let tier: AttentionQueueTier | null = null;
    if (isBlocker) {
      tier = "blocker";
    } else if (thread.isCaptain === true && (thread.hasUnseenCompletion === true || isFailed)) {
      tier = "captain";
    } else if (isFailed) {
      tier = "error";
    } else if (isRunning) {
      tier = "running";
    } else if (thread.hasUnseenCompletion === true) {
      tier = "unread";
    }
    if (tier === null) continue;
    const sortMs = Math.max(
      Date.parse(thread.latestRun?.completedAt ?? "") || 0,
      Date.parse(thread.latestRun?.startedAt ?? "") || 0,
      Date.parse(thread.updatedAt) || 0,
    );
    items.push({
      id: thread.id,
      environmentId: thread.environmentId,
      title: thread.title,
      tier,
      priority: ATTENTION_PRIORITY[tier],
      sortMs,
    });
  }
  items.sort(
    (left, right) =>
      left.priority - right.priority ||
      right.sortMs - left.sortMs ||
      left.id.localeCompare(right.id),
  );
  return items;
}
