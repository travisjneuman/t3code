/**
 * Calm "Active Now" Command Center modal: zero-polling, zero-extra-API view of
 * running agents, threads needing eyes, and live provider quota headroom across
 * all connected hosts. Fork add-on(command-center).
 */
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { quietThreadShellList } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  remainingPercent,
  usageLimitDisplayPercent,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { formatDuration, formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ActivityIcon,
  AlertCircleIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  CpuIcon,
  EyeIcon,
  GaugeIcon,
  RadioIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { providerClients } from "../components/settings/providerDriverMeta";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Kbd } from "../components/ui/kbd";
import { barColor, limitBarColor } from "../components/usage/UsageLimits";
import {
  externalSessionEntriesAtom,
  externalSessionOriginLabel,
  externalSessionProductName,
  externalSessionTitle,
  shortModelLabel,
  type ExternalSessionEntry,
} from "../external-sessions/atoms";
import { FullMontyTelemetryStrip } from "../fork-ux/FullMontyTelemetryStrip";
import { useNowMinute } from "../hooks/useNowMinute";
import { useClientSettings } from "../hooks/useSettings";
import type { MessageResolver } from "../i18n/messages";
import { cn, isMacPlatform } from "../lib/utils";
import {
  deriveProviderEntriesByEnvironment,
  type ProviderInstanceEntry,
} from "../providerInstances";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { environmentThreadShells } from "../state/threads";
import { buildThreadRouteParams } from "../threadRoutes";
import { CompactApiCreditBudgets } from "../usage/ApiCreditBudgetsSection";

const RECENT_ITEMS_LIMIT = 8;

/**
 * Reseeds fresh timestamps from the already-mounted visible thread shells when
 * the modal opens, then holds through streaming timestamp churn while mounted.
 */
const commandCenterThreadShellsAtom = quietThreadShellList(
  environmentThreadShells.visibleThreadShellsAtom,
);

type HostTone = {
  readonly badge: string;
  readonly dot: string;
};

const HOST_TONES: ReadonlyArray<readonly [token: string, tone: HostTone]> = [
  [
    "DESK",
    {
      badge: "border-blue-500/20 bg-blue-500/10 text-blue-600 dark:text-blue-400",
      dot: "bg-blue-500",
    },
  ],
  [
    "OMARCHY",
    {
      badge: "border-violet-500/20 bg-violet-500/10 text-violet-600 dark:text-violet-400",
      dot: "bg-violet-500",
    },
  ],
  [
    "YOGA",
    {
      badge: "border-emerald-500/20 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
      dot: "bg-emerald-500",
    },
  ],
  [
    "SERVE",
    {
      badge: "border-amber-500/20 bg-amber-500/10 text-amber-600 dark:text-amber-400",
      dot: "bg-amber-500",
    },
  ],
  [
    "LOCAL",
    {
      badge: "border-cyan-500/20 bg-cyan-500/10 text-cyan-600 dark:text-cyan-400",
      dot: "bg-cyan-500",
    },
  ],
];

const FALLBACK_HOST_TONE: HostTone = {
  badge: "border-border/70 bg-muted/70 text-muted-foreground",
  dot: "bg-muted-foreground/60",
};

function resolveHostTone(label: string): HostTone {
  const upper = label.toUpperCase();
  for (const [token, tone] of HOST_TONES) {
    if (upper.includes(token)) return tone;
  }
  return FALLBACK_HOST_TONE;
}

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function formatElapsedCompact(startedAtMs: number, nowMs: number, m: MessageResolver): string {
  if (startedAtMs <= 0) return m(msg("now"));
  const elapsedMs = Math.max(0, nowMs - startedAtMs);
  if (elapsedMs < 60_000) return m(msg("<1m"));
  return formatDuration(elapsedMs, m);
}

function formatRelativeCompact(timestampMs: number, nowMs: number, m: MessageResolver): string {
  if (timestampMs <= 0) return "";
  const label = formatRelativeTimeLabel(new Date(timestampMs).toISOString(), m, nowMs);
  if (label === m(msg("just now")) || label === "just now") return m(msg("now"));
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

function isExternalSubagent(entry: ExternalSessionEntry): boolean {
  const { parentSessionKey, origin } = entry.session;
  if (parentSessionKey !== undefined && parentSessionKey !== null && parentSessionKey !== "") {
    return true;
  }
  return origin !== null && origin.toLowerCase().includes("subagent");
}

function isThreadSubagent(thread: EnvironmentThreadShell): boolean {
  return thread.lineage.relationshipToParent === "subagent";
}

function isThreadSnoozed(thread: EnvironmentThreadShell, nowMs: number): boolean {
  if (!thread.snoozedUntil) return false;
  const until = parseTimestamp(thread.snoozedUntil);
  return until > nowMs;
}

type AttentionBadge = {
  readonly label: string;
  readonly tone: "warning" | "info" | "error" | "muted";
  readonly urgent: boolean;
};

function resolveThreadAttention(thread: EnvironmentThreadShell): AttentionBadge | null {
  if (thread.hasPendingApprovals) {
    return { label: msg("Approval needed"), tone: "warning", urgent: true };
  }
  if (thread.hasPendingUserInput) {
    return { label: msg("Needs input"), tone: "warning", urgent: true };
  }
  if (thread.pendingSubagentRequest != null) {
    return { label: msg("Subagent input"), tone: "warning", urgent: true };
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return { label: msg("Guest message"), tone: "warning", urgent: true };
  }
  if (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) {
    return { label: msg("Plan ready"), tone: "info", urgent: true };
  }
  if (thread.latestRun?.status === "failed") {
    return { label: msg("Failed"), tone: "error", urgent: true };
  }
  if (
    thread.latestRun?.status === "interrupted" ||
    thread.latestRun?.status === "cancelled" ||
    thread.latestRun?.status === "rolled_back"
  ) {
    return { label: msg("Stopped"), tone: "muted", urgent: false };
  }
  if (thread.settledAt !== null || thread.settledOverride === "settled") {
    return { label: msg("Settled"), tone: "muted", urgent: false };
  }
  if (thread.latestRun !== null) {
    return { label: msg("Finished"), tone: "muted", urgent: false };
  }
  return null;
}

type JumpTarget =
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: EnvironmentThreadShell["id"];
    }
  | {
      readonly kind: "external";
      readonly environmentId: EnvironmentId;
      readonly sessionKey: string;
    };

interface ActiveItem {
  readonly key: string;
  readonly group: "t3" | "external";
  readonly title: string;
  readonly hostLabel: string;
  readonly agentLabel: string;
  readonly isSubagent: boolean;
  readonly startedAtMs: number;
  readonly icon: ReactNode;
  readonly target: JumpTarget;
}

interface AttentionItem {
  readonly key: string;
  readonly title: string;
  readonly hostLabel: string;
  readonly agentLabel: string;
  readonly badge: AttentionBadge;
  readonly timestampMs: number;
  readonly icon: ReactNode;
  readonly target: JumpTarget;
}

function buildThreadAgentLabel(
  thread: EnvironmentThreadShell,
  providerEntry: ProviderInstanceEntry | null,
  m: MessageResolver,
): string {
  const providerName =
    providerEntry?.displayName ??
    thread.runtime?.providerName ??
    providerClients.get(thread.modelSelection.instanceId as never)?.label ??
    null;
  const model = shortModelLabel(thread.modelSelection.model);
  return (
    [providerName, model].filter((segment): segment is string => Boolean(segment)).join(" · ") ||
    m(msg("Agent"))
  );
}

function buildThreadIcon(providerEntry: ProviderInstanceEntry | null): ReactNode {
  if (providerEntry !== null) {
    return (
      <ProviderInstanceIcon
        driverKind={providerEntry.driverKind}
        displayName={providerEntry.displayName}
        accentColor={providerEntry.accentColor}
        acpRegistryAgentId={providerEntry.acpRegistryAgentId}
        acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
        className="size-4 shrink-0"
        iconClassName="size-3.5"
      />
    );
  }
  return <CpuIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

function buildExternalIcon(entry: ExternalSessionEntry): ReactNode {
  return (
    <ProviderInstanceIcon
      driverKind={entry.session.driver}
      displayName={externalSessionProductName(entry.session)}
      className="size-4 shrink-0"
      iconClassName="size-3.5"
    />
  );
}

function buildExternalAgentLabel(entry: ExternalSessionEntry): string {
  const origin = externalSessionOriginLabel(entry.session);
  const model = shortModelLabel(entry.session.model);
  return model ? `${origin} · ${model}` : origin;
}

function HostBadge({ label }: { readonly label: string }) {
  const tone = resolveHostTone(label);
  return (
    <span
      className={cn(
        "inline-flex max-w-28 shrink-0 items-center gap-1.5 rounded-full border px-1.5 py-0.5 text-3xs leading-none font-medium tracking-wide",
        tone.badge,
      )}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", tone.dot)} />
      <span className="truncate">{label}</span>
    </span>
  );
}

function StatusPill({ badge }: { readonly badge: AttentionBadge }) {
  const m = useMessages();
  const toneClass =
    badge.tone === "warning"
      ? "bg-warning/12 text-warning-foreground border-warning/25"
      : badge.tone === "info"
        ? "bg-info/12 text-info-foreground border-info/25"
        : badge.tone === "error"
          ? "bg-destructive/12 text-destructive-foreground border-destructive/25"
          : "bg-muted/80 text-muted-foreground border-border/60";
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-3xs leading-none font-medium",
        toneClass,
      )}
    >
      {badge.tone === "error" ? (
        <AlertCircleIcon aria-hidden className="size-2.5 shrink-0" />
      ) : badge.tone === "muted" ? (
        <CheckCircle2Icon aria-hidden className="size-2.5 shrink-0 opacity-75" />
      ) : null}
      {m(badge.label)}
    </span>
  );
}

function SectionHeading({
  icon,
  title,
  count,
  trailing,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly count?: number | undefined;
  readonly trailing?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="inline-flex items-center gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {icon}
        {title}
      </span>
      {count !== undefined && count > 0 ? (
        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1.5 text-3xs font-medium text-foreground tabular-nums">
          {count}
        </span>
      ) : null}
      {trailing ? <div className="ms-auto flex items-center gap-2">{trailing}</div> : null}
    </div>
  );
}

function ActiveRow({
  item,
  nowMs,
  onJump,
}: {
  readonly item: ActiveItem;
  readonly nowMs: number;
  readonly onJump: (target: JumpTarget) => void;
}) {
  const m = useMessages();
  return (
    <button
      type="button"
      onClick={() => onJump(item.target)}
      className="group flex w-full cursor-pointer items-center gap-2.5 rounded-lg border border-border/50 bg-card/60 px-3 py-2 text-left transition-colors hover:border-border hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span className="relative flex shrink-0 items-center justify-center">{item.icon}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <CircleDashedIcon aria-hidden className="size-3 shrink-0 text-info-foreground" />
          <span className="min-w-0 truncate text-xs font-medium text-foreground">{item.title}</span>
          {item.isSubagent ? (
            <span className="shrink-0 rounded border border-border/60 bg-muted/70 px-1 py-px text-3xs leading-tight text-muted-foreground">
              <T>Subagent</T>
            </span>
          ) : null}
        </div>
        <span className="truncate text-2xs text-muted-foreground">{item.agentLabel}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <HostBadge label={item.hostLabel} />
        <span className="w-11 text-right text-2xs text-muted-foreground tabular-nums">
          {formatElapsedCompact(item.startedAtMs, nowMs, m)}
        </span>
        <ArrowUpRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-foreground"
        />
      </div>
    </button>
  );
}

function AttentionRow({
  item,
  nowMs,
  onJump,
}: {
  readonly item: AttentionItem;
  readonly nowMs: number;
  readonly onJump: (target: JumpTarget) => void;
}) {
  const m = useMessages();
  return (
    <button
      type="button"
      onClick={() => onJump(item.target)}
      className={cn(
        "group flex w-full cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-1.5 text-left transition-colors hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        item.badge.urgent
          ? "border-border/70 bg-card/70 hover:border-border"
          : "border-transparent bg-muted/25 hover:border-border/60",
      )}
    >
      <span className="shrink-0">{item.icon}</span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-xs font-medium text-foreground">{item.title}</span>
        <span className="truncate text-2xs text-muted-foreground">{item.agentLabel}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <StatusPill badge={item.badge} />
        <HostBadge label={item.hostLabel} />
        <span className="w-9 text-right text-2xs text-muted-foreground tabular-nums">
          {formatRelativeCompact(item.timestampMs, nowMs, m)}
        </span>
        <ArrowUpRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-foreground"
        />
      </div>
    </button>
  );
}

function QuotaWindowMeter({
  label,
  remaining,
  displayed,
  showUsed,
  color,
  pacePercent,
  resetLabel,
}: {
  readonly label: string;
  readonly remaining: number;
  readonly displayed: number;
  readonly showUsed: boolean;
  readonly color: string;
  readonly pacePercent: number | null;
  readonly resetLabel: string | null;
}) {
  const gt = useGT();
  const lowHeadroom = remaining <= 15;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-2xs">
        <span className="min-w-0 truncate text-muted-foreground">{label}</span>
        <span className="flex shrink-0 items-baseline gap-1.5 tabular-nums">
          <span
            className={cn(
              "font-medium",
              remaining === 0
                ? "text-destructive-foreground"
                : lowHeadroom
                  ? "text-warning-foreground"
                  : "text-foreground",
            )}
          >
            {showUsed ? gt`${{ percent: displayed }}% used` : gt`${{ percent: remaining }}% left`}
          </span>
          {resetLabel ? <span className="text-3xs text-muted-foreground">{resetLabel}</span> : null}
        </span>
      </div>
      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
        {displayed > 0 ? (
          <div
            className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: `${Math.min(100, Math.max(0, displayed))}%`, backgroundColor: color }}
          />
        ) : null}
        {pacePercent !== null ? (
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground/75"
            style={{ left: `${Math.min(100, Math.max(0, pacePercent))}%` }}
          />
        ) : null}
      </div>
    </div>
  );
}

function QuotaPoolCard({
  pool,
  nowMs,
  showUsed,
}: {
  readonly pool: LimitPool;
  readonly nowMs: number;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const windows = displayLimitWindows(pool);
  if (windows.length === 0) return null;
  const label =
    providerClients.get(pool.driver)?.label ??
    PROVIDER_DISPLAY_NAMES[pool.driver] ??
    String(pool.driver);
  const color = limitBarColor(pool.accounts[0]?.accentColor, barColor(pool.driver));

  const resolveWindowReset = (window: LimitPoolWindow): string | null => {
    const nextReset = window.resets.find((reset) => reset.at > nowMs);
    if (nextReset) return `↻ ${formatDuration(nextReset.at - nowMs, m)}`;
    const memberWindow = window.members[0]?.window;
    return memberWindow ? formatResetsIn(memberWindow, nowMs, m, "refill") : null;
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <ProviderInstanceIcon
          driverKind={pool.driver}
          displayName={label}
          accentColor={pool.accounts[0]?.accentColor}
          className="size-4 shrink-0"
          iconClassName="size-3.5"
        />
        <span className="min-w-0 truncate text-xs font-medium text-foreground">{label}</span>
        {pool.accounts.length > 1 ? (
          <span className="ms-auto shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs leading-none text-muted-foreground tabular-nums">
            {gt`${plural(
              { count: pool.accounts.length },
              {
                one: part`${{ count: pool.accounts.length }} acct`,
                other: part`${{ count: pool.accounts.length }} accts`,
              },
            )}`}
          </span>
        ) : null}
      </div>
      <div className="flex flex-col gap-2">
        {windows.map((window) => {
          const displayed = usageLimitDisplayPercent(window.remainingPercent, showUsed);
          const pacePercent =
            window.paceRemainingPercent === null
              ? null
              : usageLimitDisplayPercent(window.paceRemainingPercent, showUsed);
          return (
            <QuotaWindowMeter
              key={`${window.kind}:${window.id}`}
              label={window.label}
              remaining={window.remainingPercent}
              displayed={displayed}
              showUsed={showUsed}
              color={color}
              pacePercent={pacePercent}
              resetLabel={resolveWindowReset(window)}
            />
          );
        })}
      </div>
    </div>
  );
}

export function CommandCenterModal({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const threads = useAtomValue(commandCenterThreadShellsAtom);
  const externalSessions = useAtomValue(externalSessionEntriesAtom);
  const identities = useAtomValue(environmentSummaries.identitiesAtom);
  const connectedEnvironmentIds = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const nowMinute = useNowMinute();
  const [openedAt] = useState(() => Date.now());
  const nowMs = Math.max(openedAt, parseTimestamp(`${nowMinute}:00Z`));
  const isMac = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);

  const hostLabelById = new Map<EnvironmentId, string>(
    identities.map((identity) => [identity.environmentId, identity.label] as const),
  );
  const resolveHostLabel = (environmentId: EnvironmentId, fallback?: string | null): string =>
    hostLabelById.get(environmentId) ?? fallback ?? gt`Local`;

  const providerEntriesByEnvironment = deriveProviderEntriesByEnvironment(
    [...presentationsWithProviders].flatMap(([environmentId, presentation]) =>
      presentation.serverConfig === null
        ? []
        : [
            [
              environmentId,
              presentation.serverConfig.providers,
              presentation.serverConfig.settings,
            ] as const,
          ],
    ),
  );

  // 1. Active Now across all hosts: running T3 threads, running subagents, and running external sessions.
  const activeT3Items: ActiveItem[] = [];
  const urgentAttentionItems: AttentionItem[] = [];
  const recentSettledItems: AttentionItem[] = [];

  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const subagent = isThreadSubagent(thread);
    const providerEntry =
      providerEntriesByEnvironment
        .get(thread.environmentId)
        ?.get(thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId) ?? null;
    const hostLabel = resolveHostLabel(thread.environmentId);
    const agentLabel = buildThreadAgentLabel(thread, providerEntry, m);
    const icon = buildThreadIcon(providerEntry);
    const target: JumpTarget = {
      kind: "thread",
      environmentId: thread.environmentId,
      threadId: thread.id,
    };

    const working = isThreadWorking(thread) || (subagent && threadRuntimeIsActive(thread.runtime));
    if (working) {
      const startedAtMs =
        parseTimestamp(thread.runtime?.activityStartedAt) ||
        parseTimestamp(thread.latestRun?.startedAt) ||
        parseTimestamp(thread.latestRun?.requestedAt) ||
        parseTimestamp(thread.updatedAt);
      activeT3Items.push({
        key: `thread:${thread.environmentId}:${thread.id}`,
        group: "t3",
        title: thread.title.trim() || gt`Untitled thread`,
        hostLabel,
        agentLabel,
        isSubagent: subagent,
        startedAtMs,
        icon,
        target,
      });
      continue;
    }

    // Section 2 excludes subagents and snoozed threads.
    if (subagent || isThreadSnoozed(thread, nowMs)) continue;
    const badge = resolveThreadAttention(thread);
    if (badge === null) continue;
    const timestampMs = Math.max(
      parseTimestamp(thread.latestRun?.completedAt),
      parseTimestamp(thread.settledAt),
      parseTimestamp(thread.updatedAt),
    );
    const item: AttentionItem = {
      key: `thread:${thread.environmentId}:${thread.id}`,
      title: thread.title.trim() || gt`Untitled thread`,
      hostLabel,
      agentLabel,
      badge,
      timestampMs,
      icon,
      target,
    };
    if (badge.urgent) urgentAttentionItems.push(item);
    else recentSettledItems.push(item);
  }

  const activeExternalItems: ActiveItem[] = [];
  for (const entry of externalSessions) {
    const subagent = isExternalSubagent(entry);
    const hostLabel = resolveHostLabel(entry.environmentId, entry.environmentLabel);
    const agentLabel = buildExternalAgentLabel(entry);
    const icon = buildExternalIcon(entry);
    const target: JumpTarget = {
      kind: "external",
      environmentId: entry.environmentId,
      sessionKey: entry.session.key,
    };
    const updatedMs = parseTimestamp(entry.session.updatedAt);

    if (entry.session.liveness === "running") {
      activeExternalItems.push({
        key: `external:${entry.environmentId}:${entry.session.key}`,
        group: "external",
        title: externalSessionTitle(entry.session),
        hostLabel,
        agentLabel,
        isSubagent: subagent,
        startedAtMs: updatedMs,
        icon,
        target,
      });
      continue;
    }

    // Section 2 excludes subagents.
    if (subagent) continue;
    recentSettledItems.push({
      key: `external:${entry.environmentId}:${entry.session.key}`,
      title: externalSessionTitle(entry.session),
      hostLabel,
      agentLabel,
      badge: {
        label: entry.session.liveness === "idle" ? msg("Idle") : msg("Finished"),
        tone: "muted",
        urgent: false,
      },
      timestampMs: updatedMs,
      icon,
      target,
    });
  }

  activeT3Items.sort((left, right) => right.startedAtMs - left.startedAtMs);
  activeExternalItems.sort((left, right) => right.startedAtMs - left.startedAtMs);
  const totalActiveCount = activeT3Items.length + activeExternalItems.length;

  urgentAttentionItems.sort((left, right) => right.timestampMs - left.timestampMs);
  recentSettledItems.sort((left, right) => right.timestampMs - left.timestampMs);
  const attentionItems = [...urgentAttentionItems, ...recentSettledItems].slice(
    0,
    RECENT_ITEMS_LIMIT,
  );

  // 3. Live Quota Gauges from existing provider status snapshots (zero extra API calls).
  const limitAccounts = collectLimitAccounts(presentationsWithProviders);
  const limitPools = collectLimitPools(limitAccounts, nowMs).filter(
    (pool) => displayLimitWindows(pool).length > 0,
  );
  const httpQuotaSources = collectHttpQuotaSources(presentationsWithProviders).filter(
    (source) => (source.quotaAccounts?.length ?? 0) > 0,
  );

  const handleJump = (target: JumpTarget) => {
    onClose();
    if (target.kind === "thread") {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(target.environmentId, target.threadId)),
      });
      return;
    }
    void navigate({
      to: "/external/$environmentId/$sessionKey",
      params: { environmentId: target.environmentId, sessionKey: target.sessionKey },
    });
  };

  const handleOpenUsage = () => {
    onClose();
    void navigate({ to: "/usage" });
  };

  const handleOpenMaintenance = () => {
    onClose();
    void navigate({ to: "/settings/maintenance" });
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPopup className="max-h-[85dvh] sm:max-w-3xl">
        <DialogHeader>
          <div className="flex items-center gap-2.5 pe-8">
            <RadioIcon aria-hidden className="size-4 shrink-0 text-info-foreground" />
            <DialogTitle>
              <T>Active Now</T>
            </DialogTitle>
            {totalActiveCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-info/12 px-2 py-0.5 text-2xs font-medium text-info-foreground tabular-nums">
                <T>
                  <Var>{totalActiveCount}</Var> running
                </T>
              </span>
            ) : null}
            <Kbd className="ms-auto hidden sm:inline-flex">{isMac ? "⇧⌘A" : "Ctrl+Shift+A"}</Kbd>
          </div>
          <DialogDescription>
            {gt`${plural(
              { count: connectedEnvironmentIds.length },
              {
                one: part`${{ count: connectedEnvironmentIds.length }} host connected · live threads, agents, and quota headroom.`,
                other: part`${{ count: connectedEnvironmentIds.length }} hosts connected · live threads, agents, and quota headroom.`,
              },
            )}`}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-col gap-5">
            {/* Section 1: Active Now across all hosts */}
            <section className="flex flex-col gap-2.5">
              <SectionHeading
                icon={<ActivityIcon aria-hidden className="size-3.5 text-info-foreground" />}
                title={gt`Active Now`}
                count={totalActiveCount}
              />
              {totalActiveCount === 0 ? (
                <p className="rounded-lg border border-dashed border-border/60 px-3.5 py-3 text-xs text-muted-foreground">
                  <T>All quiet across connected hosts.</T>
                </p>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {activeT3Items.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      {activeExternalItems.length > 0 ? (
                        <span className="text-3xs font-medium tracking-wide text-muted-foreground/80 uppercase">
                          <T>T3 Threads &amp; Subagents</T>
                        </span>
                      ) : null}
                      {activeT3Items.map((item) => (
                        <ActiveRow key={item.key} item={item} nowMs={nowMs} onJump={handleJump} />
                      ))}
                    </div>
                  ) : null}
                  {activeExternalItems.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      {activeT3Items.length > 0 ? (
                        <span className="text-3xs font-medium tracking-wide text-muted-foreground/80 uppercase">
                          <T>External Agents</T>
                        </span>
                      ) : null}
                      {activeExternalItems.map((item) => (
                        <ActiveRow key={item.key} item={item} nowMs={nowMs} onJump={handleJump} />
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </section>

            {/* Section 2: Just Finished / Needs Eyes */}
            <section className="flex flex-col gap-2.5">
              <SectionHeading
                icon={<EyeIcon aria-hidden className="size-3.5" />}
                title={gt`Just Finished / Needs Eyes`}
                count={urgentAttentionItems.length > 0 ? urgentAttentionItems.length : undefined}
              />
              {attentionItems.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border/60 px-3.5 py-3 text-xs text-muted-foreground">
                  <T>Nothing awaiting review right now.</T>
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  {attentionItems.map((item) => (
                    <AttentionRow key={item.key} item={item} nowMs={nowMs} onJump={handleJump} />
                  ))}
                </div>
              )}
            </section>

            {/* Section 3: Live Quota Gauges */}
            <section className="flex flex-col gap-2.5">
              <SectionHeading
                icon={<GaugeIcon aria-hidden className="size-3.5" />}
                title={gt`Live Quota Gauges`}
                trailing={
                  <span className="text-3xs text-muted-foreground">
                    {showUsed ? <T>Showing % used</T> : <T>Showing % left</T>}
                  </span>
                }
              />
              {limitPools.length === 0 && httpQuotaSources.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border/60 px-3.5 py-3 text-xs text-muted-foreground">
                  <T>No rolling usage limits reported by connected providers.</T>
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {limitPools.map((pool) => (
                    <QuotaPoolCard
                      key={pool.driver}
                      pool={pool}
                      nowMs={nowMs}
                      showUsed={showUsed}
                    />
                  ))}
                  {httpQuotaSources.map((source) =>
                    source.quotaAccounts?.map((account) => (
                      <div
                        key={`${source.key}:${account.id}`}
                        className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5"
                      >
                        <div className="flex items-center gap-2">
                          <GaugeIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span className="min-w-0 truncate text-xs font-medium text-foreground">
                            {account.label}
                          </span>
                        </div>
                        <div className="flex flex-col gap-2">
                          {account.windows.map((window) => {
                            const remaining = remainingPercent(window);
                            const displayed = usageLimitDisplayPercent(remaining, showUsed);
                            return (
                              <QuotaWindowMeter
                                key={window.id}
                                label={window.label}
                                remaining={remaining}
                                displayed={displayed}
                                showUsed={showUsed}
                                color="var(--foreground)"
                                pacePercent={null}
                                resetLabel={formatResetsIn(window, nowMs, m, "refill")}
                              />
                            );
                          })}
                        </div>
                      </div>
                    )),
                  )}
                </div>
              )}
              <CompactApiCreditBudgets onNavigateUsage={handleOpenUsage} />
            </section>

            {/* Section 4: Full Monty & Fleet Telemetry */}
            <FullMontyTelemetryStrip onNavigateMaintenance={handleOpenMaintenance} nowMs={nowMs} />
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
