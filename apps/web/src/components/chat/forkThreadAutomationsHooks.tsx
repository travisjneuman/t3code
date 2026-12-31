/**
 * Fork helpers for ThreadAutomationsPanel.tsx (theme status tokens and spoken last-run label).
 * Fork add-on: status-colors.
 */
import { type ScheduledTask, reportedScheduledRunStatus } from "@t3tools/contracts/scheduledTask";
import { msg, useMessages, type Msg } from "gt-react";
import { CalendarClockIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const STATUS_DOT_CLASS: Record<ReturnType<typeof reportedScheduledRunStatus>, string> = {
  never: "bg-muted-foreground/40",
  running: "bg-info",
  queued: "bg-warning",
  succeeded: "bg-success",
  failed: "bg-destructive",
};

const LAST_RUN_LABEL: Record<ScheduledTask["lastRunStatus"], string | Msg> = {
  never: msg("Not run yet"),
  running: msg({ context: "scheduled task run status" })`Running`,
  succeeded: msg("Last run succeeded"),
  failed: msg("Last run failed"),
};

/** Status icon with themed run-status dot, hover tooltip, and screen-reader label. */
export function ForkAutomationStatusIcon({ task }: { readonly task: ScheduledTask }) {
  const m = useMessages();
  const lastRunLabel = m(LAST_RUN_LABEL[task.lastRunStatus]);
  return (
    <SharedTooltipTrigger
      render={<span className="relative inline-flex size-4 shrink-0 items-center justify-center" />}
      label={lastRunLabel}
      side="left"
    >
      <CalendarClockIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span
        className={cn(
          "absolute -right-1 -top-1 size-1.5 rounded-full",
          STATUS_DOT_CLASS[reportedScheduledRunStatus(task)],
        )}
        aria-hidden
      />
      <span className="sr-only">{lastRunLabel}</span>
    </SharedTooltipTrigger>
  );
}
