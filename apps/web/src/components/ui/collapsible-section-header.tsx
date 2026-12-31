import type { ReactNode } from "react";

export { ForkCollapsibleSectionHeader as CollapsibleSectionHeader } from "./forkCollapsibleSectionHeaderHooks"; // Fork add-on(subagent-tree,compact-cards)

export function SectionHeaderStatus({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 text-3xs leading-none text-destructive-foreground">{children}</span>
  );
}
