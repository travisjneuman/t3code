/**
 * Fork helpers for collapsible-section-header.tsx (compact & sidebar size variants).
 * Fork add-on: core (bridges subagent-tree and compact-cards).
 * @module forkCollapsibleSectionHeaderHooks
 */
import type { ComponentProps, ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";

import { cn } from "../../lib/utils";

const tones = {
  muted: { label: "text-sidebar-muted-foreground", line: "bg-sidebar-border/50" },
  emphasized: { label: "text-sidebar-foreground/80", line: "bg-sidebar-foreground/25" },
  accent: { label: "text-primary", line: "bg-primary/50" },
} as const;

export function ForkCollapsibleSectionHeader({
  children,
  expanded,
  tone = "muted",
  variant = "default",
  size = "default",
  accessory,
  ...buttonProps
}: Omit<ComponentProps<"button">, "className" | "style" | "aria-expanded"> & {
  expanded?: boolean | undefined;
  tone?: keyof typeof tones;
  variant?: "default" | "panel";
  size?: "default" | "compact" | "sidebar" | undefined;
  accessory?: ReactNode;
}) {
  const className = cn(
    "flex w-full items-center rounded-md text-left font-medium",
    size === "compact"
      ? "h-5 gap-1.5 text-3xs"
      : size === "sidebar"
        ? // Same literal size as the sidebar agent lines.
          "h-5 gap-1.5 text-[10px]"
        : "h-8 gap-2 text-xs",
    expanded !== undefined
      ? "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      : "select-none",
    variant === "panel" ? "ps-2 pe-2.5" : "px-2",
    tones[tone].label,
  );
  const content = (
    <>
      <span className="min-w-0 truncate">{children}</span>
      <span
        aria-hidden
        // A header with a trailing count drops its rule so it doesn't read as a leader.
        className={cn("h-px min-w-2 flex-1", tones[tone].line, accessory && "invisible")}
      />
      {accessory}
      {expanded !== undefined ? (
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
        />
      ) : null}
    </>
  );
  if (expanded === undefined) {
    return <div className={className}>{content}</div>;
  }
  return (
    <button {...buttonProps} type="button" aria-expanded={expanded} className={className}>
      {content}
    </button>
  );
}
