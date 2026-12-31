/**
 * Fork hooks for UsagePage.tsx so slotted model rows and selection lookup stay out of upstream JSX.
 *
 * @module ForkUsagePageHooks
 */
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { chartSinceDay, parseUsageWindowDays } from "@t3tools/shared/forkUsageAllTime";
import { enumerateDays, formatDayShort, makeWindow } from "@t3tools/shared/usageFormat";
import type { ModelTotals } from "@t3tools/shared/usageMerge";
import { T, type useGT } from "gt-react";

import type { UsagePagePreferences } from "../components/usage/usagePagePreferences";
import { WINDOW_OPTIONS } from "../components/usage/usageShortcuts";
import { forkSlots } from "../forkSlots";
import { ApiCreditBudgetsSection } from "./ApiCreditBudgetsSection";
import { UsageEfficiencySection } from "./UsageEfficiencySection";

function isUsageWindowDays(value: number | "all"): value is UsagePagePreferences["windowDays"] {
  return WINDOW_OPTIONS.some((option) => option.days === value);
}

/** Creates a window selector supporting numeric day counts, "all", and string control values. */
export function createForkUsageWindowSelector(
  updatePreferences: (patch: Partial<UsagePagePreferences>) => void,
  setWindowSelection: (selection: {
    readonly days: UsagePagePreferences["windowDays"];
    readonly window: ReturnType<typeof makeWindow>;
  }) => void,
) {
  return (raw: number | "all" | string | null | undefined): void => {
    const days = typeof raw === "string" || raw == null ? parseUsageWindowDays(raw ?? null) : raw;
    if (!isUsageWindowDays(days)) return;
    updatePreferences({ windowDays: days });
    setWindowSelection({
      days,
      window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
    });
  };
}

/** Resolves chart days and day-range label with all-time window clamping. */
export function resolveForkUsageWindowDisplay(
  shownWindow: ReturnType<typeof makeWindow>,
  firstDailyDay: string | undefined,
  locale: string,
  gt: ReturnType<typeof useGT>,
) {
  const shownSinceDay = chartSinceDay(shownWindow, firstDailyDay);
  return {
    days: enumerateDays(shownSinceDay, shownWindow.untilDay),
    dayWindowLabel: gt`${{ start: formatDayShort(shownSinceDay, locale) }} to ${{ end: formatDayShort(shownWindow.untilDay, locale) }}`,
  };
}

export function findForkUsageModel(
  models: readonly ModelTotals[],
  selectedKey: string | null,
): ModelTotals | undefined {
  if (selectedKey === null) return undefined;
  return models.find(
    (candidate) =>
      (forkSlots.usageModelRows?.selectionKey(candidate) ??
        `${candidate.provider}:${candidate.model}`) === selectedKey,
  );
}

/** Renders the slotted model breakdown table, or null when the slot is absent so upstream runs. */
export function renderForkUsageModelTable(props: {
  readonly models: readonly ModelTotals[];
  readonly metric: "cost" | "tokens";
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
  readonly onSelectModel: (key: string) => void;
}) {
  const Body = forkSlots.usageModelRows?.Body;
  if (!Body) return null;
  return (
    <>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-right text-xs text-muted-foreground">
            <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
            <th className="w-full py-2 text-left font-normal">
              <T>Model</T>
            </th>
            <th className="py-2 pl-6 font-normal">
              <T>Cost</T>
            </th>
            <th className="hidden py-2 pl-6 font-normal sm:table-cell">
              <T context="column heading, percentage share">Share</T>
            </th>
            <th className="py-2 pr-2 pl-6 font-normal">
              <T>Tokens</T>
            </th>
          </tr>
        </thead>
        <Body
          models={props.models}
          metric={props.metric}
          loadingProviders={props.loadingProviders}
          onSelectModel={props.onSelectModel}
        />
      </table>
      <ApiCreditBudgetsSection models={props.models} loadingProviders={props.loadingProviders} />
      <UsageEfficiencySection
        models={props.models}
        metric={props.metric}
        loadingProviders={props.loadingProviders}
      />
    </>
  );
}
