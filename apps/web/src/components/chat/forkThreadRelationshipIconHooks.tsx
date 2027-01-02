/**
 * Fork helpers for ThreadRelationshipIcon.tsx (compact subagent-tree icon sizing).
 * Fork add-on: subagent-tree.
 * @module forkThreadRelationshipIconHooks
 */
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { BotIcon, type LucideIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import {
  hasInstanceBadge,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

export interface ForkThreadRelationshipIconProps {
  driver?: ProviderDriverKind | undefined;
  provider?: ServerProvider | undefined;
  providerEntries?: ReadonlyArray<ProviderInstanceEntry>;
  /** Whether any row in the same list may draw a badge, when `providerEntries` alone can't tell. */
  anyInstanceBadge?: boolean;
  status: string | null;
  fallbackIcon?: LucideIcon;
  compact?: boolean | undefined;
}

export function ForkThreadRelationshipIcon({
  driver,
  provider,
  providerEntries = [],
  anyInstanceBadge = hasInstanceBadge(providerEntries),
  status,
  fallbackIcon: FallbackIcon = BotIcon,
  compact = false,
}: ForkThreadRelationshipIconProps) {
  const iconClassName = `${compact ? "size-3" : "size-4"} shrink-0 text-muted-foreground`;
  const entry = driver
    ? providerEntries.find((candidate) => candidate.instanceId === provider?.instanceId)
    : undefined;
  const showInstanceBadge = entry !== undefined && shouldShowInstanceBadge(entry, providerEntries);
  return (
    <span
      className={`relative inline-flex ${compact ? "h-3 min-w-3" : "h-4 min-w-4"} shrink-0 items-center justify-center`}
    >
      {driver ? (
        <ProviderInstanceIcon
          driverKind={driver}
          displayName={entry?.displayName ?? provider?.displayName ?? driver}
          accentColor={entry?.accentColor}
          acpRegistryAgentId={entry?.acpRegistryAgentId}
          acpRegistryIconUrl={entry?.acpRegistryIconUrl ?? provider?.iconUrl}
          showBadge={showInstanceBadge}
          badgeText={entry?.initials}
          size="compact"
          iconClassName={iconClassName}
          className="z-auto"
        />
      ) : (
        <FallbackIcon className={iconClassName} />
      )}
      <span
        className={cn(
          compact
            ? "absolute left-2 size-1.5 rounded-full border border-card"
            : "absolute left-3 size-2 rounded-full border-2 border-card",
          anyInstanceBadge
            ? compact
              ? "-top-0.5"
              : "-top-1"
            : compact
              ? "-bottom-0.5"
              : "-bottom-1",
          status === "running" ||
            status === "in_progress" ||
            status === "pending" ||
            status === "waiting"
            ? "bg-info"
            : status === "failed" || status === "error"
              ? "bg-destructive"
              : status === "completed"
                ? "bg-success"
                : "bg-muted-foreground/45",
        )}
        aria-hidden="true"
      />
    </span>
  );
}
