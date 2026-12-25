import { UsageDay, type UsageSummaryInput } from "@t3tools/contracts/usage";

/** Asks every server for all the usage it has kept; servers read no history before it. */
const ALL_TIME_SINCE_DAY = "2000-01-01";

export function allTimeWindow(untilDay: string, timeZone: string): UsageSummaryInput {
  return {
    sinceDay: UsageDay.make(ALL_TIME_SINCE_DAY),
    untilDay: UsageDay.make(untilDay),
    timeZone,
    resolution: "day",
  };
}

/** An all-time chart starts at the first day with usage instead of the window's placeholder start. */
export function chartSinceDay(
  window: UsageSummaryInput,
  firstUsageDay: string | undefined,
): string {
  if (window.sinceDay !== ALL_TIME_SINCE_DAY) return window.sinceDay;
  return firstUsageDay !== undefined && firstUsageDay < window.untilDay
    ? firstUsageDay
    : window.untilDay;
}

/** Reads a period picker value; anything that is not a known period is rejected by the caller. */
export function parseUsageWindowDays(value: string | null): number | "all" {
  return value === "all" ? value : Number(value);
}
