/**
 * Calm, zero-polling Full Monty & Fleet Telemetry Strip for the Command Center modal.
 * Fork add-on(command-center).
 */
import { useAtomValue } from "@effect/atom-react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { environmentRuntimeVersion } from "@t3tools/contracts/environment";
import {
  FORK_HEALTH_WS_METHODS,
  type DesktopHostReleaseStatus,
  type ForkHostResourcesResult,
} from "@t3tools/contracts/forkExports";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Stream from "effect/Stream";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  HardDriveIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ServerIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  describeRuntimeVersion,
  retryHostBuild,
  toastHostBuildError,
  useRefreshHostUpdateTarget,
} from "../host-release/hostRelease";
import type { MessageResolver } from "../i18n/messages";
import { formatBytes } from "../lib/formatBytes";
import { cn } from "../lib/utils";
import { useQueuedUpdates } from "../maintenance-queue/queueStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useDesktopUpdateState } from "../state/desktopUpdate";
import { environmentIdsKey } from "../state/environmentAtomList";
import { type EnvironmentPresentation, useEnvironments } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { environmentUpdateStatesAtom } from "../state/server";
import { hostAccentColor } from "./hostColors";

const COMPACT_DB_THRESHOLD_BYTES = 4 * 1024 ** 3;
const COMPACT_WAL_THRESHOLD_BYTES = 50 * 1024 ** 2;
const COMPACT_FREELIST_THRESHOLD_BYTES = 256 * 1024 ** 2;
const COMPACT_NON_INCREMENTAL_DB_BYTES = 256 * 1024 ** 2;

// Event-driven subscription to the local desktop bridge (zero polling, zero RPC).
const desktopHostReleaseStatusAtom = Atom.make(
  Stream.callback<DesktopHostReleaseStatus | null>((queue) =>
    Effect.gen(function* () {
      const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.hostRelease;
      if (bridge === undefined) {
        Queue.offerUnsafe(queue, null);
        return yield* Effect.never;
      }

      let receivedPush = false;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          bridge.onStatusChange((status) => {
            receivedPush = true;
            Queue.offerUnsafe(queue, status);
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );

      const initial = yield* Effect.tryPromise({
        try: () => bridge.getStatus(),
        catch: (): DesktopHostReleaseStatus | null => null,
      }).pipe(Effect.catch(Effect.succeed));

      if (!receivedPush) {
        Queue.offerUnsafe(queue, initial);
      }

      return yield* Effect.never;
    }),
  ),
  { initialValue: null },
).pipe(Atom.keepAlive, Atom.withLabel("fork-ux:desktop-host-release-status"));

// Cached on-demand `fork.hostResources` query (no `refreshIntervalMs` — zero polling).
const forkHostResourcesQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:fork-ux:host-resources",
  tag: FORK_HEALTH_WS_METHODS.hostResources,
  staleTimeMs: 60_000,
  idleTtlMs: 5 * 60_000,
});

const compactDatabaseCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:fork-ux:compact-database",
  tag: FORK_HEALTH_WS_METHODS.compactDatabase,
});

type HostParityStatus = "synced" | "updating" | "failed" | "lagging" | "offline";

interface FleetParitySummary {
  readonly totalEnabled: number;
  readonly syncedCount: number;
  readonly allSynced: boolean;
  readonly targetVersion: string | null;
  readonly hostStatusById: ReadonlyMap<EnvironmentId, HostParityStatus>;
  readonly updatingLabels: ReadonlyArray<string>;
  readonly failedLabels: ReadonlyArray<string>;
  readonly laggingLabels: ReadonlyArray<string>;
  readonly offlineLabels: ReadonlyArray<string>;
}

interface ParsedServicesDetail {
  readonly tags: ReadonlyArray<{
    readonly kind: "failed" | "held" | "drift";
    readonly label: string;
  }>;
  readonly summaryText: string;
}

function isLocalDesktopHost(environment: EnvironmentPresentation): boolean {
  return (
    environment.entry.target._tag === "PrimaryConnectionTarget" ||
    isDesktopLocalConnectionTarget(environment.entry.target)
  );
}

function formatShortVersionChip(runtimeVersion: string): string {
  const [semverPart = runtimeVersion, buildHash] = runtimeVersion.split("+", 2);
  if (buildHash !== undefined && buildHash.length > 0) {
    return buildHash.slice(0, 7);
  }
  const nightlyMatch = semverPart.match(/nightly\.(\d{8}\.\d+)/i);
  if (nightlyMatch?.[1] !== undefined) {
    return nightlyMatch[1];
  }
  return semverPart.startsWith("v") ? semverPart : `v${semverPart}`;
}

function formatRelativeAge(timestampMs: number, nowMs: number, m: MessageResolver): string {
  if (timestampMs <= 0) return "";
  const label = formatRelativeTimeLabel(new Date(timestampMs).toISOString(), m, nowMs);
  if (label === m(msg("just now")) || label === "just now") return m(msg("now"));
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

function pickCanonicalTargetVersion(
  enabledHosts: ReadonlyArray<EnvironmentPresentation>,
  releaseStatus: DesktopHostReleaseStatus | null,
): string | null {
  const stagedTarget =
    releaseStatus?.state === "succeeded" &&
    releaseStatus.targetVersion !== undefined &&
    releaseStatus.targetVersion.trim() !== ""
      ? releaseStatus.targetVersion.trim()
      : null;
  if (stagedTarget !== null) return stagedTarget;

  const versionCounts = new Map<string, number>();
  let localVersion: string | null = null;
  for (const host of enabledHosts) {
    if (host.connection.phase !== "connected" || host.serverConfig === null) continue;
    const runtimeVersion = environmentRuntimeVersion(host.serverConfig.environment);
    versionCounts.set(runtimeVersion, (versionCounts.get(runtimeVersion) ?? 0) + 1);
    if (localVersion === null && isLocalDesktopHost(host)) {
      localVersion = runtimeVersion;
    }
  }

  let bestVersion: string | null = null;
  for (const candidate of versionCounts.keys()) {
    if (bestVersion === null) {
      bestVersion = candidate;
      continue;
    }
    const [candidateSemver = candidate] = candidate.split("+", 1);
    const [bestSemver = bestVersion] = bestVersion.split("+", 1);
    const cmp = compareSemverVersions(candidateSemver, bestSemver);
    if (cmp > 0) {
      bestVersion = candidate;
    } else if (cmp === 0) {
      if (candidate === localVersion) {
        bestVersion = candidate;
      } else if (
        bestVersion !== localVersion &&
        (versionCounts.get(candidate) ?? 0) > (versionCounts.get(bestVersion) ?? 0)
      ) {
        bestVersion = candidate;
      }
    }
  }
  return bestVersion;
}

function deriveFleetParity(
  enabledHosts: ReadonlyArray<EnvironmentPresentation>,
  updateStateById: ReadonlyMap<EnvironmentId, ServerUpdateState>,
  queuedServerEnvIds: ReadonlySet<EnvironmentId>,
  releaseStatus: DesktopHostReleaseStatus | null,
): FleetParitySummary {
  const targetVersion = pickCanonicalTargetVersion(enabledHosts, releaseStatus);
  const hostStatusById = new Map<EnvironmentId, HostParityStatus>();
  const updatingLabels: string[] = [];
  const failedLabels: string[] = [];
  const laggingLabels: string[] = [];
  const offlineLabels: string[] = [];
  let syncedCount = 0;

  for (const host of enabledHosts) {
    const updateState = updateStateById.get(host.environmentId);
    const isQueued = queuedServerEnvIds.has(host.environmentId);

    if (updateState?.status === "running" || isQueued) {
      hostStatusById.set(host.environmentId, "updating");
      updatingLabels.push(host.label);
      continue;
    }
    if (updateState?.status === "failed") {
      hostStatusById.set(host.environmentId, "failed");
      failedLabels.push(host.label);
      continue;
    }
    if (host.connection.phase !== "connected" || host.serverConfig === null) {
      hostStatusById.set(host.environmentId, "offline");
      offlineLabels.push(host.label);
      continue;
    }

    const runtimeVersion = environmentRuntimeVersion(host.serverConfig.environment);
    if (targetVersion === null || runtimeVersion === targetVersion) {
      hostStatusById.set(host.environmentId, "synced");
      syncedCount += 1;
    } else {
      hostStatusById.set(host.environmentId, "lagging");
      laggingLabels.push(host.label);
    }
  }

  return {
    totalEnabled: enabledHosts.length,
    syncedCount,
    allSynced: enabledHosts.length > 0 && syncedCount === enabledHosts.length,
    targetVersion,
    hostStatusById,
    updatingLabels,
    failedLabels,
    laggingLabels,
    offlineLabels,
  };
}

function buildParityAttentionText(parity: FleetParitySummary, m: MessageResolver): string | null {
  const parts: string[] = [];
  if (parity.updatingLabels.length > 0) {
    parts.push(m(msg`Updating: ${{ hosts: parity.updatingLabels.join(", ") }}`));
  }
  if (parity.failedLabels.length > 0) {
    parts.push(m(msg`Failed: ${{ hosts: parity.failedLabels.join(", ") }}`));
  }
  if (parity.laggingLabels.length > 0) {
    parts.push(m(msg`Lagging: ${{ hosts: parity.laggingLabels.join(", ") }}`));
  }
  if (parity.offlineLabels.length > 0) {
    parts.push(m(msg`Offline: ${{ hosts: parity.offlineLabels.join(", ") }}`));
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function parseServicesDetail(detail: string | null): ParsedServicesDetail | null {
  if (detail === null) return null;
  const trimmed = detail.trim();
  if (trimmed === "") return null;

  const lower = trimmed.toLowerCase();
  const hasServicesMarker =
    lower.includes("[services-update]") ||
    lower.includes("services update") ||
    lower.includes("services-update");
  const hasDrift = lower.includes("cli drift") || lower.includes("drift=[");
  const hasHeld = lower.includes("held:") || lower.includes("held=[");
  const hasFailed =
    (hasServicesMarker && (lower.includes("failed:") || lower.includes("failed=["))) ||
    lower.includes("services-update exited");

  const tags: Array<{ readonly kind: "failed" | "held" | "drift"; readonly label: string }> = [];
  if (hasFailed) tags.push({ kind: "failed", label: msg("Services failed") });
  if (hasDrift) tags.push({ kind: "drift", label: msg("CLI drift") });
  if (hasHeld) tags.push({ kind: "held", label: msg("Held") });

  const summaryText = trimmed
    .replace(/^Services update issues\s*[:—-]\s*/i, "")
    .replace(/^\[services-update\]\s*/i, "");

  return {
    tags,
    summaryText,
  };
}

function needsCompactionAttention(data: ForkHostResourcesResult): boolean {
  if (data.walBytes >= COMPACT_WAL_THRESHOLD_BYTES) return true;
  if (data.freelistBytes !== undefined || data.autoVacuum !== undefined) {
    if ((data.freelistBytes ?? 0) >= COMPACT_FREELIST_THRESHOLD_BYTES) return true;
    if (
      data.autoVacuum !== undefined &&
      data.autoVacuum !== 2 &&
      data.dbBytes >= COMPACT_NON_INCREMENTAL_DB_BYTES
    ) {
      return true;
    }
    return false;
  }
  return data.dbBytes > COMPACT_DB_THRESHOLD_BYTES;
}

function formatAutoVacuumLabel(autoVacuum: number | undefined, m: MessageResolver): string {
  if (autoVacuum === 2) return "INCREMENTAL";
  if (autoVacuum === 1) return "FULL";
  if (autoVacuum === 0) return "NONE";
  return m(msg("unknown"));
}

function formatCompactColdArchive(data: ForkHostResourcesResult): string {
  if (data.coldArchiveFiles === 0 && data.coldArchiveBytes === 0) return "0 B";
  return formatBytes(data.coldArchiveBytes);
}

function TelemetryHostRow({
  environment,
  parityStatus,
}: {
  readonly environment: EnvironmentPresentation;
  readonly parityStatus: HostParityStatus;
}) {
  const gt = useGT();
  const m = useMessages();
  const queryAtom = forkHostResourcesQuery({ environmentId: environment.environmentId, input: {} });
  const query = useEnvironmentQuery(queryAtom);
  const canCompact = useAtomValue(compactDatabaseCommand.permissionAtom(environment.environmentId));
  const [compacting, setCompacting] = useState(false);

  const handleCompact = async () => {
    if (compacting) return;
    setCompacting(true);
    try {
      const result = await runAtomCommand(
        appAtomRegistry,
        compactDatabaseCommand,
        { environmentId: environment.environmentId, input: {} },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Compact failed on ${{ label: environment.label }}`,
              description: error instanceof Error ? error.message : gt`Could not compact database.`,
            }),
          );
        }
        return;
      }
      toastManager.add({
        type: "success",
        title: gt`Compacted ${{ label: environment.label }}`,
        description: result.value.message,
      });
      query.refresh();
    } finally {
      setCompacting(false);
    }
  };

  const data = query.data;
  const heavyDb = data !== null && needsCompactionAttention(data);
  const reclaimableFreelist =
    data !== null && (data.freelistBytes ?? 0) >= COMPACT_FREELIST_THRESHOLD_BYTES;
  const legacyLargeDb =
    data !== null &&
    data.freelistBytes === undefined &&
    data.autoVacuum === undefined &&
    data.dbBytes > COMPACT_DB_THRESHOLD_BYTES;
  const runtimeVersion =
    environment.serverConfig !== null
      ? environmentRuntimeVersion(environment.serverConfig.environment)
      : null;
  const accentColor = hostAccentColor(environment.label);

  const versionChipClass =
    parityStatus === "failed"
      ? "border-destructive/30 bg-destructive/10 text-destructive-foreground"
      : parityStatus === "updating"
        ? "border-info/30 bg-info/10 text-info-foreground"
        : parityStatus === "lagging"
          ? "border-warning/30 bg-warning/12 text-warning-foreground"
          : "border-border/60 bg-muted/60 text-muted-foreground";

  const coldArchiveTitle =
    data === null
      ? undefined
      : data.coldArchiveFiles === 0 && data.coldArchiveBytes === 0
        ? gt`Cold archive: none`
        : gt`${plural(
            { count: data.coldArchiveFiles },
            {
              one: part`Cold archive: ${{ size: formatBytes(data.coldArchiveBytes) }} across ${{ count: data.coldArchiveFiles }} file`,
              other: part`Cold archive: ${{ size: formatBytes(data.coldArchiveBytes) }} across ${{ count: data.coldArchiveFiles }} files`,
            },
          )}`;

  return (
    <div className={cn("flex flex-col gap-1 px-3 py-2 text-xs", heavyDb && "bg-warning/6")}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 sm:flex-nowrap">
        {/* Host identity + version chip */}
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:max-w-56 sm:flex-none">
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: accentColor }}
          />
          <span className="min-w-0 truncate font-medium text-foreground">{environment.label}</span>
          {runtimeVersion !== null ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className={cn(
                      "shrink-0 rounded border px-1 py-px font-mono text-3xs leading-tight tabular-nums",
                      versionChipClass,
                    )}
                  >
                    {parityStatus === "updating"
                      ? gt`updating`
                      : parityStatus === "failed"
                        ? gt`failed`
                        : formatShortVersionChip(runtimeVersion)}
                  </span>
                }
              />
              <TooltipPopup>{describeRuntimeVersion(runtimeVersion)}</TooltipPopup>
            </Tooltip>
          ) : null}
          {data?.detachedLaunchd === true ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="shrink-0 rounded-full border border-success/20 bg-success/10 px-1.5 py-px font-sans text-3xs leading-tight font-medium text-success">
                    <T>Detached</T>
                  </span>
                }
              />
              <TooltipPopup>
                <T>Detached macOS launchd server: UI updates swap in ~2s with zero session loss.</T>
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>

        {/* Compact single-line DB + Cold Archive + RSS metrics */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-2xs tabular-nums sm:justify-end">
          {data !== null ? (
            <>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      className={cn(
                        "inline-flex items-center gap-1",
                        heavyDb ? "font-medium text-warning-foreground" : "text-foreground",
                      )}
                    >
                      <span className="font-sans text-3xs text-muted-foreground">DB</span>
                      <span>{formatBytes(data.dbBytes)}</span>
                      {data.walBytes >= COMPACT_WAL_THRESHOLD_BYTES ? (
                        <span className="text-3xs text-warning-foreground">
                          <T>
                            +<Var>{formatBytes(data.walBytes)}</Var> WAL
                          </T>
                        </span>
                      ) : null}
                      {reclaimableFreelist && data.freelistBytes !== undefined ? (
                        <span className="rounded border border-warning/35 bg-warning/15 px-1 py-px font-sans text-3xs leading-none text-warning-foreground">
                          <T>
                            <Var>{formatBytes(data.freelistBytes)}</Var> freeable
                          </T>
                        </span>
                      ) : legacyLargeDb ? (
                        <span className="rounded border border-warning/35 bg-warning/15 px-1 py-px font-sans text-3xs leading-none text-warning-foreground">
                          <T>&gt;4 GB</T>
                        </span>
                      ) : null}
                    </span>
                  }
                />
                <TooltipPopup>
                  <T>
                    DB: <Var>{formatBytes(data.dbBytes)}</Var> · WAL:{" "}
                    <Var>{formatBytes(data.walBytes)}</Var>
                  </T>
                  {data.freelistBytes !== undefined ? (
                    <>
                      {" · "}
                      <T>
                        Freelist: <Var>{formatBytes(data.freelistBytes)}</Var>
                      </T>
                    </>
                  ) : null}
                  {data.autoVacuum !== undefined ? (
                    <>
                      {" · "}
                      {`auto_vacuum=${formatAutoVacuumLabel(data.autoVacuum, m)}`}
                    </>
                  ) : null}
                  {" · "}
                  <T>Auto-compacts &amp; cold-archives when idle</T>
                </TooltipPopup>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <span className="font-sans text-3xs">
                        <T>Cold</T>
                      </span>
                      <span className="text-foreground/85">{formatCompactColdArchive(data)}</span>
                    </span>
                  }
                />
                <TooltipPopup>{coldArchiveTitle}</TooltipPopup>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <span className="font-sans text-3xs">RSS</span>
                      <span className="text-foreground/85">{formatBytes(data.rssBytes)}</span>
                    </span>
                  }
                />
                <TooltipPopup>
                  <T>
                    T3 Server RSS: <Var>{formatBytes(data.rssBytes)}</Var> · Free RAM:{" "}
                    <Var>{formatBytes(data.freeMemBytes)}</Var> /{" "}
                    <Var>{formatBytes(data.totalMemBytes)}</Var>
                  </T>
                </TooltipPopup>
              </Tooltip>
            </>
          ) : query.error !== null ? (
            <span className="truncate font-sans text-2xs text-muted-foreground">
              <T>Metrics unavailable</T>
            </span>
          ) : (
            <span className="font-sans text-2xs text-muted-foreground">
              <T>Sampling…</T>
            </span>
          )}
        </div>

        {/* 1-click safe online DB compaction */}
        <div className="flex shrink-0 items-center">
          {data !== null && canCompact ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="micro"
                    variant={heavyDb ? "warning-outline" : "outline"}
                    disabled={compacting}
                    onClick={() => void handleCompact()}
                    aria-label={gt`Compact SQLite database on ${{ label: environment.label }}`}
                  >
                    <HardDriveIcon aria-hidden className="size-3" />
                    {compacting ? <T>Compacting…</T> : <T>Compact</T>}
                  </Button>
                }
              />
              <TooltipPopup>
                <T>
                  Runs full VACUUM + INCREMENTAL when idle, or online incremental reclaim if busy.
                </T>
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      </div>

      {heavyDb && canCompact ? (
        <p className="text-3xs leading-snug text-muted-foreground">
          <T>
            Safe while agents work: runs full VACUUM + INCREMENTAL when idle, or online incremental
            reclaim if busy.
          </T>
        </p>
      ) : null}
    </div>
  );
}

export function FullMontyTelemetryStrip({
  onNavigateMaintenance,
  nowMs,
}: {
  readonly onNavigateMaintenance: () => void;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const environmentIds = environmentIdsKey(environments.map(({ environmentId }) => environmentId));
  const updateStates = useAtomValue(environmentUpdateStatesAtom(environmentIds));
  const queuedUpdates = useQueuedUpdates();
  const desktopUpdate = useDesktopUpdateState();
  const releaseStatus = AsyncResult.getOrElse(
    useAtomValue(desktopHostReleaseStatusAtom),
    () => null,
  );
  const refreshHostTarget = useRefreshHostUpdateTarget();
  const [retryingBuild, setRetryingBuild] = useState(false);

  const enabledHosts = environments.filter((environment) => environment.entry.enabled);
  const connectedHosts = enabledHosts.filter(
    (environment) => environment.connection.phase === "connected",
  );

  if (enabledHosts.length === 0 && releaseStatus === null) return null;

  const updateStateById = new Map<EnvironmentId, ServerUpdateState>();
  for (let index = 0; index < environments.length; index += 1) {
    const environment = environments[index];
    const updateState = updateStates[index];
    if (environment !== undefined && updateState !== undefined) {
      updateStateById.set(environment.environmentId, updateState);
    }
  }

  const queuedServerEnvIds = new Set<EnvironmentId>();
  for (const job of queuedUpdates) {
    if (job.kind === "server") queuedServerEnvIds.add(job.environmentId);
  }

  const parity = deriveFleetParity(
    enabledHosts,
    updateStateById,
    queuedServerEnvIds,
    releaseStatus,
  );
  const parityAttentionText = buildParityAttentionText(parity, m);
  const parsedDetail = parseServicesDetail(releaseStatus?.detail ?? null);

  const handleRefreshHealth = () => {
    for (const host of connectedHosts) {
      appAtomRegistry.refresh(
        forkHostResourcesQuery({ environmentId: host.environmentId, input: {} }),
      );
    }
  };

  const handleRetryBuild = async () => {
    if (retryingBuild) return;
    setRetryingBuild(true);
    try {
      await retryHostBuild(toastHostBuildError);
      refreshHostTarget();
    } finally {
      setRetryingBuild(false);
    }
  };

  const maintenanceLinkLabel =
    desktopUpdate?.status === "downloaded"
      ? gt`Install Update`
      : desktopUpdate?.status === "available"
        ? gt`Update Ready`
        : gt`Maintenance`;

  const maintenanceLinkHighlighted =
    desktopUpdate?.status === "downloaded" || desktopUpdate?.status === "available";

  return (
    <section
      className="flex flex-col gap-2.5"
      aria-label={gt`Fleet and Full Monty telemetry`}
      data-slot="fork-full-monty-telemetry-strip"
    >
      {/* Section Header: Title + Fleet Version Parity Pill + Quick Refresh & Maintenance link */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          <ServerIcon aria-hidden className="size-3.5" />
          <T>Fleet &amp; Full Monty</T>
        </span>

        {parity.totalEnabled > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-3xs leading-none font-medium tabular-nums",
                    parity.allSynced
                      ? "border-success/25 bg-success/10 text-success-foreground"
                      : "border-warning/30 bg-warning/12 text-warning-foreground",
                  )}
                >
                  {parity.allSynced ? (
                    <CheckCircle2Icon aria-hidden className="size-2.5 shrink-0" />
                  ) : (
                    <TriangleAlertIcon aria-hidden className="size-2.5 shrink-0" />
                  )}
                  <span>
                    <T>
                      <Var>{parity.syncedCount}</Var>/<Var>{parity.totalEnabled}</Var> Synced
                    </T>
                  </span>
                  {parity.allSynced && parity.targetVersion !== null ? (
                    <span className="font-mono opacity-80">
                      · {formatShortVersionChip(parity.targetVersion)}
                    </span>
                  ) : null}
                </span>
              }
            />
            {parity.targetVersion !== null ? (
              <TooltipPopup>
                <T>
                  Target: <Var>{describeRuntimeVersion(parity.targetVersion)}</Var>
                </T>
              </TooltipPopup>
            ) : null}
          </Tooltip>
        ) : null}

        <div className="ms-auto flex items-center gap-2.5">
          {connectedHosts.length > 0 ? (
            <button
              type="button"
              onClick={handleRefreshHealth}
              className="inline-flex cursor-pointer items-center gap-1 text-3xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              aria-label={gt`Refresh fleet database and memory metrics`}
            >
              <RefreshCwIcon aria-hidden className="size-3" />
              <T>Refresh</T>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onNavigateMaintenance}
            className={cn(
              "inline-flex cursor-pointer items-center gap-0.5 text-3xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              maintenanceLinkHighlighted
                ? "text-info-foreground hover:opacity-85"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {maintenanceLinkLabel}
            <ArrowUpRightIcon aria-hidden className="size-3" />
          </button>
        </div>
      </div>

      {/* Unified Calm Telemetry Card */}
      <div className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60 bg-muted/20">
        {/* Parity Drift / Rollout Banner (only when not 100% synced) */}
        {!parity.allSynced && parityAttentionText !== null ? (
          <div className="flex flex-wrap items-center justify-between gap-2 bg-warning/8 px-3 py-1.5 text-2xs text-warning-foreground">
            <span className="min-w-0 truncate">{parityAttentionText}</span>
            {parity.targetVersion !== null ? (
              <span className="shrink-0 font-mono text-3xs opacity-85">
                <T>
                  target <Var>{formatShortVersionChip(parity.targetVersion)}</Var>
                </T>
              </span>
            ) : null}
          </div>
        ) : null}

        {/* Last Fleet Build & Services Outcome Row */}
        {releaseStatus !== null ? (
          <div className="flex flex-col gap-1.5 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              {releaseStatus.state === "succeeded" ? (
                parsedDetail !== null ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/12 px-2 py-0.5 text-3xs leading-none font-medium text-warning-foreground">
                    <TriangleAlertIcon aria-hidden className="size-2.5 shrink-0" />
                    <T>Build succeeded · Services warning</T>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full border border-success/25 bg-success/10 px-2 py-0.5 text-3xs leading-none font-medium text-success-foreground">
                    <CheckCircle2Icon aria-hidden className="size-2.5 shrink-0" />
                    <T>Fleet build succeeded</T>
                  </span>
                )
              ) : releaseStatus.state === "running" ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-info/30 bg-info/12 px-2 py-0.5 text-3xs leading-none font-medium text-info-foreground">
                  <CircleDashedIcon aria-hidden className="size-2.5 shrink-0" />
                  <T>Building fleet…</T>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full border border-destructive/30 bg-destructive/12 px-2 py-0.5 text-3xs leading-none font-medium text-destructive-foreground">
                  <AlertCircleIcon aria-hidden className="size-2.5 shrink-0" />
                  <T>Fleet build failed</T>
                </span>
              )}

              {releaseStatus.targetVersion !== undefined && releaseStatus.targetVersion !== "" ? (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {describeRuntimeVersion(releaseStatus.targetVersion)}
                </span>
              ) : releaseStatus.commit.length > 0 ? (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  <T>
                    commit <Var>{releaseStatus.commit.slice(0, 7)}</Var>
                  </T>
                </span>
              ) : null}

              {releaseStatus.startedAt > 0 ? (
                <span className="text-3xs text-muted-foreground tabular-nums">
                  · {formatRelativeAge(releaseStatus.startedAt, nowMs, m)}
                </span>
              ) : null}

              {releaseStatus.state === "failed" ? (
                <div className="ms-auto">
                  <Button
                    type="button"
                    size="micro"
                    variant="destructive-outline"
                    disabled={retryingBuild}
                    onClick={() => void handleRetryBuild()}
                  >
                    <RotateCcwIcon aria-hidden className="size-3" />
                    {retryingBuild ? <T>Retrying…</T> : <T>Retry</T>}
                  </Button>
                </div>
              ) : null}
            </div>

            {parsedDetail !== null ? (
              <div className="flex flex-wrap items-center gap-1.5 text-2xs">
                {parsedDetail.tags.map((tag) => (
                  <span
                    key={tag.kind}
                    className={cn(
                      "inline-flex shrink-0 items-center rounded border px-1.5 py-px text-3xs leading-tight font-medium",
                      tag.kind === "failed"
                        ? "border-destructive/30 bg-destructive/10 text-destructive-foreground"
                        : "border-warning/30 bg-warning/12 text-warning-foreground",
                    )}
                  >
                    {m(tag.label)}
                  </span>
                ))}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span
                        className={cn(
                          "min-w-0 truncate",
                          releaseStatus.state === "failed"
                            ? "text-destructive-foreground"
                            : "text-warning-foreground",
                        )}
                      >
                        {parsedDetail.summaryText}
                      </span>
                    }
                  />
                  {releaseStatus.detail !== null ? (
                    <TooltipPopup>{releaseStatus.detail}</TooltipPopup>
                  ) : null}
                </Tooltip>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Per-Host DB, Cold Archive, RSS & 1-Click Compact Grid */}
        {connectedHosts.length > 0 ? (
          <div className="divide-y divide-border/40">
            {connectedHosts.map((environment) => (
              <TelemetryHostRow
                key={environment.environmentId}
                environment={environment}
                parityStatus={parity.hostStatusById.get(environment.environmentId) ?? "synced"}
              />
            ))}
          </div>
        ) : (
          <p className="px-3 py-2.5 text-xs text-muted-foreground">
            <T>No connected hosts reporting live database or memory metrics.</T>
          </p>
        )}
      </div>
    </section>
  );
}
