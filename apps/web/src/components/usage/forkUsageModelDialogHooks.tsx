/**
 * Fork helpers for UsageModelDialog.tsx (grouped model dialog data and route breakdown).
 * Fork add-on: usage-by-model.
 * @module forkUsageModelDialogHooks
 */
import {
  mergeAnsweredUsage,
  type EnvironmentUsageStatus,
} from "@t3tools/client-runtime/state/usage-selection";
import type { ModelTotals } from "@t3tools/shared/usageMerge";
import type { ReactNode } from "react";

import { UsageModelRouteTable } from "./UsageModelBreakdown";
import {
  usageModelBucketFilter,
  usageModelChartProviders,
  usageModelRouteSummary,
  usageModelTitle,
} from "./usageModelRows";

/** Resolves grouped usage series, providers, headings, and per-route breakdown for UsageModelDialog. */
export function resolveForkUsageModelDialog(
  model: ModelTotals,
  environments: readonly EnvironmentUsageStatus[],
): {
  readonly usage: ReturnType<typeof mergeAnsweredUsage>;
  readonly providers: ReturnType<typeof usageModelChartProviders>;
  readonly title: string;
  readonly routeSummary: string;
  readonly routeTable: ReactNode;
} {
  return {
    usage: mergeAnsweredUsage(environments, usageModelBucketFilter(model)),
    providers: usageModelChartProviders(model),
    title: usageModelTitle(model),
    routeSummary: usageModelRouteSummary(model),
    routeTable: <UsageModelRouteTable model={model} />,
  };
}
