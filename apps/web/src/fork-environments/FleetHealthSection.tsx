/**
 * Live Fleet Health card in Settings → Environments with 1-click safe online
 * SQLite compaction for hosts with large DB or WAL files.
 * Queries `fork.hostResources` once on mount plus manual Refresh (zero polling).
 * Fork add-on: thread retention.
 */
import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_HEALTH_WS_METHODS,
  type ForkHostResourcesResult,
} from "@t3tools/contracts/forkExports";
import { part, plural, T, useGT, Var } from "gt-react";
import { ActivityIcon, HardDriveIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import { formatBytes } from "../lib/formatBytes";
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { type EnvironmentPresentation, useEnvironments } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";

const COMPACT_DB_THRESHOLD_BYTES = 4 * 1024 ** 3;
const COMPACT_WAL_THRESHOLD_BYTES = 50 * 1024 ** 2;
const COMPACT_FREELIST_THRESHOLD_BYTES = 256 * 1024 ** 2;
const COMPACT_NON_INCREMENTAL_DB_BYTES = 256 * 1024 ** 2;

// Idle TTL 0: reads once when Settings → Environments mounts and clears on unmount (zero polling).
const hostResourcesQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:fork-health:host-resources",
  tag: FORK_HEALTH_WS_METHODS.hostResources,
  idleTtlMs: 0,
});

const compactDatabaseCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:fork-health:compact-database",
  tag: FORK_HEALTH_WS_METHODS.compactDatabase,
});

function formatPlatform(platform: string): string {
  switch (platform) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return platform;
  }
}

function needsCompaction(data: ForkHostResourcesResult): boolean {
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

function formatColdArchive(data: ForkHostResourcesResult, gt: ReturnType<typeof useGT>): string {
  if (data.coldArchiveFiles === 0 && data.coldArchiveBytes === 0) return gt`None`;
  const countLabel = gt`${plural(
    { count: data.coldArchiveFiles },
    {
      one: part`${{ count: data.coldArchiveFiles }} file`,
      other: part`${{ count: data.coldArchiveFiles }} files`,
    },
  )}`;
  return `${formatBytes(data.coldArchiveBytes)} (${countLabel})`;
}

function MetricCell({
  label,
  value,
  tone = "default",
}: {
  readonly label: string;
  readonly value: string;
  readonly tone?: "default" | "warning";
}) {
  return (
    <div className="min-w-0">
      <div className="text-2xs text-muted-foreground">{label}</div>
      <div
        className={cn(
          "truncate font-mono text-xs tabular-nums",
          tone === "warning" ? "font-medium text-warning" : "text-foreground",
        )}
      >
        {value}
      </div>
    </div>
  );
}

function HostHealthRow({
  environment,
  compactLayout = false,
}: {
  readonly environment: EnvironmentPresentation;
  readonly compactLayout?: boolean;
}) {
  const gt = useGT();
  const queryAtom = hostResourcesQuery({ environmentId: environment.environmentId, input: {} });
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
  const showCompactButton = data !== null && canCompact && needsCompaction(data);
  const dbWarning = data !== null && needsCompaction(data);

  return (
    <div className="space-y-2 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-sm font-medium text-foreground">{environment.label}</span>
          {data !== null ? (
            <span className="truncate font-mono text-xs text-muted-foreground">
              {data.hostname} · {formatPlatform(data.platform)}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {showCompactButton ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={compacting}
              onClick={() => void handleCompact()}
            >
              {compacting ? <Spinner size="xs" /> : <HardDriveIcon className="size-3" />}
              {compacting ? <T>Compacting…</T> : <T>Compact</T>}
            </Button>
          ) : null}
          {compactLayout ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={query.isPending}
              onClick={() => query.refresh()}
              aria-label={gt`Refresh health for ${{ label: environment.label }}`}
            >
              <RefreshCwIcon className={cn("size-3", query.isPending && "animate-spin")} />
              <T>Refresh</T>
            </Button>
          ) : null}
        </div>
      </div>

      {data !== null ? (
        <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 lg:grid-cols-6">
          <MetricCell
            label={gt`CPU / Load`}
            value={`${data.cpuCores}c · ${data.load1m.toFixed(2)}`}
          />
          <MetricCell label={gt`T3 RAM`} value={formatBytes(data.rssBytes)} />
          <MetricCell
            label={gt`Free / Total RAM`}
            value={`${formatBytes(data.freeMemBytes)} / ${formatBytes(data.totalMemBytes)}`}
          />
          <MetricCell
            label={gt`DB + WAL`}
            value={`${formatBytes(data.dbBytes)} + ${formatBytes(data.walBytes)}`}
            tone={dbWarning ? "warning" : "default"}
          />
          <MetricCell label={gt`Cold Archive`} value={formatColdArchive(data, gt)} />
          <MetricCell label={gt`Active Workers`} value={String(data.activeWorkers)} />
        </div>
      ) : query.error !== null ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Health unavailable on this host (<Var>{query.error}</Var>)
          </T>
        </p>
      ) : (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Spinner size="xs" />
          <T>Sampling host resources…</T>
        </p>
      )}
    </div>
  );
}

/**
 * Renders live host health metrics inside Settings → Environments.
 * When `onlyEnvironmentId` is omitted, shows a unified Fleet Health card for all
 * connected hosts; when provided (e.g. inside Map view's selected host details),
 * shows a compact single-host health section.
 */
export function FleetHealthSection({
  onlyEnvironmentId,
}: {
  readonly onlyEnvironmentId?: EnvironmentId;
}) {
  const { environments } = useEnvironments();
  const connectedHosts = environments.filter(
    (environment) =>
      environment.entry.enabled &&
      environment.connection.phase === "connected" &&
      (onlyEnvironmentId === undefined || environment.environmentId === onlyEnvironmentId),
  );

  if (connectedHosts.length === 0) return null;

  if (onlyEnvironmentId !== undefined) {
    const target = connectedHosts[0];
    if (target === undefined) return null;
    return (
      <div className="mt-2 border-t border-border/50 pt-1">
        <div className="flex items-center gap-1.5 pt-1 text-xs font-medium text-muted-foreground">
          <ActivityIcon aria-hidden className="size-3.5" />
          <span>
            <T>Host Health</T>
          </span>
        </div>
        <HostHealthRow environment={target} compactLayout />
      </div>
    );
  }

  const refreshAll = () => {
    for (const host of connectedHosts) {
      appAtomRegistry.refresh(hostResourcesQuery({ environmentId: host.environmentId, input: {} }));
    }
  };

  return (
    <div className="px-3 py-3 sm:px-4">
      <div className="rounded-lg border border-border/60 bg-card/40 px-3 py-2.5 sm:px-4">
        <div className="flex items-center justify-between gap-2 pb-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <ActivityIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="truncate text-xs font-medium tracking-wide text-foreground uppercase">
              <T>Fleet Health</T>
            </h3>
            <span className="text-xs text-muted-foreground">
              <T>
                (<Var>{connectedHosts.length}</Var> connected)
              </T>
            </span>
          </div>
          <Button type="button" size="xs" variant="ghost-muted" onClick={refreshAll}>
            <RefreshCwIcon className="size-3" />
            <T>Refresh</T>
          </Button>
        </div>
        <div className="divide-y divide-border/50">
          {connectedHosts.map((environment) => (
            <HostHealthRow key={environment.environmentId} environment={environment} />
          ))}
        </div>
      </div>
    </div>
  );
}
