/**
 * Compact 24px Fleet Pulse Strip for the sidebar with 1-click host filtering.
 * Uses only already-mounted sidebar atoms — zero new RPCs, zero polling, zero continuous animations.
 * Fork add-on(compact-cards).
 */
import { useAtom, useAtomValue } from "@effect/atom-react";
import { connectionListStatus } from "@t3tools/client-runtime/connection";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { externalSessionEntriesAtom } from "../external-sessions/atoms";
import type { MessageResolver } from "../i18n/messages";
import { cn } from "../lib/utils";
import { type EnvironmentPresentation, useEnvironments } from "../state/environments";
import { environmentThreadShells } from "../state/threads";
import { hostAccentColor } from "./hostColors";

/** Active 1-click sidebar host filter (`null` = show all hosts). */
export const fleetHostFilterAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("fork-ux:fleet-host-filter"),
);

interface HostActivityCounts {
  readonly t3: number;
  readonly external: number;
}

function sameHostActivityMap(
  left: ReadonlyMap<EnvironmentId, HostActivityCounts>,
  right: ReadonlyMap<EnvironmentId, HostActivityCounts>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [environmentId, counts] of right) {
    const prior = left.get(environmentId);
    if (prior === undefined || prior.t3 !== counts.t3 || prior.external !== counts.external) {
      return false;
    }
  }
  return true;
}

/**
 * Per-host active agent counts derived strictly from already-mounted sidebar atoms.
 * Preserves map identity unless a host's active count actually changes.
 */
const fleetHostActivityAtom = Atom.make((get) => {
  const counts = new Map<EnvironmentId, { t3: number; external: number }>();
  const bump = (environmentId: EnvironmentId, kind: "t3" | "external") => {
    const existing = counts.get(environmentId);
    if (existing !== undefined) {
      existing[kind] += 1;
    } else {
      counts.set(environmentId, kind === "t3" ? { t3: 1, external: 0 } : { t3: 0, external: 1 });
    }
  };

  for (const thread of get(environmentThreadShells.quietThreadShellsAtom)) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const isSubagent = thread.lineage.relationshipToParent === "subagent";
    if (isThreadWorking(thread) || (isSubagent && threadRuntimeIsActive(thread.runtime))) {
      bump(thread.environmentId, "t3");
    }
  }

  for (const entry of get(externalSessionEntriesAtom)) {
    if (entry.session.liveness === "running") {
      bump(entry.environmentId, "external");
    }
  }

  const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, HostActivityCounts>>());
  return previous !== null && sameHostActivityMap(previous, counts) ? previous : counts;
}).pipe(Atom.withLabel("fork-ux:fleet-host-activity"));

function formatCompactHostTag(label: string): string {
  const upper = label.trim().toUpperCase();
  if (upper.includes("MPM")) return "MPM";
  if (upper.includes("DESK") || upper.includes("DSK")) return "DSK";
  if (upper.includes("SERVE") || upper.includes("SRV")) return "SRV";
  if (upper.includes("YOGA") || upper.includes("YOG")) return "YOG";
  if (upper.includes("OMARCHY") || upper.includes("OMR")) return "OMR";
  const compact = upper.replace(/[^A-Z0-9]/g, "");
  return compact.slice(0, 3) || "HST";
}

function formatRouteSummary(
  environment: EnvironmentPresentation,
  m: MessageResolver,
): string | null {
  switch (environment.entry.target._tag) {
    case "PrimaryConnectionTarget":
      return m(msg("Local"));
    case "RelayConnectionTarget":
      return m(msg("Relay"));
    case "SshConnectionTarget":
      return environment.displayUrl ? `SSH · ${environment.displayUrl}` : "SSH";
    case "BearerConnectionTarget": {
      if (!environment.displayUrl) return m(msg("Direct"));
      try {
        return new URL(environment.displayUrl).hostname || m(msg("Direct"));
      } catch {
        return environment.displayUrl;
      }
    }
  }
}

function formatActivitySummary(counts: HostActivityCounts | undefined, m: MessageResolver): string {
  const t3 = counts?.t3 ?? 0;
  const external = counts?.external ?? 0;
  if (t3 === 0 && external === 0) return m(msg("Idle"));
  if (t3 > 0 && external > 0) {
    return m(msg`${{ t3 }} T3 · ${{ external }} external active`);
  }
  if (t3 > 0) {
    return m(msg`${{ t3 }} T3 active`);
  }
  return m(msg`${{ external }} external active`);
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** Compact 24px fleet host strip with 1-click host filtering. */
export function FleetPulseStrip() {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const [selectedHostId, setSelectedHostId] = useAtom(fleetHostFilterAtom);
  const activityByEnvironment = useAtomValue(fleetHostActivityAtom);

  const hasValidSelection =
    selectedHostId !== null &&
    environments.some((environment) => environment.environmentId === selectedHostId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers a global Escape listener only while a host filter is active so users can clear the filter cleanly
  useEffect(() => {
    if (!hasValidSelection) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (isEditableElement(event.target)) return;
      if (document.querySelector('[role="dialog"], [data-slot="popover-popup"]')) return;
      setSelectedHostId(null);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [hasValidSelection, setSelectedHostId]);

  if (environments.length < 2) return null;

  return (
    <div
      className="mt-1 px-0.5"
      role="group"
      aria-label={gt`Fleet hosts`}
      data-slot="fork-fleet-pulse-strip"
    >
      <div className="flex h-6 items-center gap-1 overflow-x-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {environments.map((environment) => {
          const isConnected =
            environment.entry.enabled && environment.connection.phase === "connected";
          const isError =
            environment.connection.phase === "error" ||
            environment.connection.phase === "unsupported";
          const accentColor = hostAccentColor(environment.label);
          const tag = formatCompactHostTag(environment.label);
          const counts = activityByEnvironment.get(environment.environmentId);
          const totalActive = (counts?.t3 ?? 0) + (counts?.external ?? 0);
          const isSelected = hasValidSelection && selectedHostId === environment.environmentId;
          const statusText = connectionListStatus(
            environment.connection,
            environment.entry.enabled,
            m,
          );
          const routeText = formatRouteSummary(environment, m);

          return (
            <Tooltip key={environment.environmentId}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    aria-label={
                      isSelected
                        ? gt`Clear host filter for ${{ host: environment.label }}`
                        : gt`Filter sidebar to ${{ host: environment.label }}`
                    }
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() =>
                      setSelectedHostId((current) =>
                        current === environment.environmentId ? null : environment.environmentId,
                      )
                    }
                    style={isSelected ? { borderColor: accentColor } : undefined}
                    className={cn(
                      "inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-1.5 text-2xs leading-none select-none transition-colors focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                      isSelected
                        ? "bg-sidebar-row-hover text-sidebar-foreground ring-1 ring-inset ring-sidebar-foreground/20"
                        : "border-sidebar-border/60 bg-transparent text-sidebar-muted-foreground hover:border-sidebar-border hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                      hasValidSelection && !isSelected && "opacity-55 hover:opacity-90",
                      !isConnected && !isSelected && "opacity-65",
                    )}
                  />
                }
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    !isConnected && (isError ? "bg-error/80" : "bg-warning/80"),
                  )}
                  style={isConnected ? { backgroundColor: accentColor } : undefined}
                />
                <span
                  className={cn(
                    "font-mono text-3xs font-medium tracking-tight",
                    totalActive > 0 || isSelected
                      ? "text-sidebar-foreground"
                      : "text-sidebar-muted-foreground",
                  )}
                >
                  {tag}
                </span>
                {totalActive > 0 ? (
                  <span className="font-mono text-3xs font-medium text-sidebar-foreground tabular-nums">
                    {totalActive}
                  </span>
                ) : null}
              </TooltipTrigger>
              <TooltipPopup side="top" className="max-w-60">
                <div className="space-y-0.5 text-left">
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: accentColor }}
                    />
                    <span className="truncate">{environment.label}</span>
                  </div>
                  <div className="text-2xs text-muted-foreground">
                    {routeText ? `${statusText} · ${routeText}` : statusText}
                  </div>
                  <div className="text-2xs text-muted-foreground tabular-nums">
                    {formatActivitySummary(counts, m)}
                  </div>
                  <div className="pt-0.5 text-3xs text-muted-foreground/75">
                    {isSelected ? (
                      <T>Filtered · Click or press Esc to clear</T>
                    ) : (
                      <T>Click to filter sidebar</T>
                    )}
                  </div>
                </div>
              </TooltipPopup>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}
