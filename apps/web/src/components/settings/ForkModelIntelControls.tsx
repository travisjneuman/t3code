// Fork-owned: Model Intelligence UI controls (filter chips, sort mode selector,
// 1-click "Curate best" preset button, inline billing/benchmark/spec pills, and
// collapsible category headers) for Settings -> Providers -> Models.
import { ChevronDownIcon, ChevronRightIcon, SlidersHorizontalIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  formatContextShort,
  formatReleasedShort,
  MODEL_CATEGORY_META,
  type ModelCategoryId,
  type ModelFilterPreset,
  type ModelIntel,
  type ModelSortMode,
} from "@t3tools/client-runtime/fork-model-intel";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const FILTER_PRESETS: ReadonlyArray<{ readonly id: ModelFilterPreset; readonly label: string }> = [
  { id: "all", label: msg("All") },
  { id: "free", label: msg("Free ($0)") },
  { id: "sub", label: msg("Subscriptions") },
  { id: "api", label: msg("API") },
  { id: "top-rated", label: msg("Top Rated") },
  { id: "1m-ctx", label: msg("1M+ Context") },
  { id: "ultra-fast", label: msg("Ultra-Fast") },
];

const SORT_MODES: ReadonlyArray<{ readonly id: ModelSortMode; readonly label: string }> = [
  { id: "recommended", label: msg("Recommended") },
  { id: "newest", label: msg("Newest") },
  { id: "free-first", label: msg("Free First") },
  { id: "context", label: msg("Largest Context") },
  { id: "vendor", label: msg("Vendor A-Z") },
];

function formatPriceAmount(value: number): string {
  return value < 1 ? value.toFixed(2) : value % 1 === 0 ? String(value) : value.toFixed(1);
}

export function ForkModelIntelToolbar({
  filterPreset,
  onFilterPresetChange,
  sortMode,
  onSortModeChange,
  canCurate,
  isCurating,
  onCurateBest,
}: {
  readonly filterPreset: ModelFilterPreset;
  readonly onFilterPresetChange: (next: ModelFilterPreset) => void;
  readonly sortMode: ModelSortMode;
  readonly onSortModeChange: (next: ModelSortMode) => void;
  readonly canCurate: boolean;
  readonly isCurating: boolean;
  readonly onCurateBest: () => void;
}) {
  const gt = useGT();
  const m = useMessages();

  return (
    <div className="flex flex-wrap items-center gap-1.5 pb-1">
      <div
        className="flex flex-wrap items-center gap-1"
        role="group"
        aria-label={gt`Filter models`}
      >
        {FILTER_PRESETS.map((preset) => {
          const active = filterPreset === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              aria-pressed={active}
              onClick={() => onFilterPresetChange(preset.id)}
              className={cn(
                "rounded-full border px-2 py-0.5 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                active
                  ? "border-primary/40 bg-primary/15 text-foreground"
                  : "border-border/70 bg-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground",
              )}
            >
              {m(preset.label)}
            </button>
          );
        })}
      </div>
      <div className="ms-auto flex items-center gap-1.5">
        <label className="flex items-center gap-1 text-2xs text-muted-foreground">
          <span className="sr-only">
            <T>Sort models</T>
          </span>
          <select
            value={sortMode}
            onChange={(event) => onSortModeChange(event.target.value as ModelSortMode)}
            className="h-6 rounded-md border border-border/80 bg-background px-1.5 text-2xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {SORT_MODES.map((mode) => (
              <option key={mode.id} value={mode.id}>
                {gt`Sort: ${{ mode: m(mode.label) }}`}
              </option>
            ))}
          </select>
        </label>
        {canCurate ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isCurating}
                onClick={onCurateBest}
              />
            }
            label={gt`Enable the top ~15-20 ranked models across Subscriptions, Free Fast, Free Frontier & API and hide the rest`}
          >
            <SlidersHorizontalIcon className="size-3" />
            <T>Curate best</T>
          </SharedTooltipTrigger>
        ) : null}
      </div>
    </div>
  );
}

export function ForkModelCategoryHeader({
  category,
  count,
  collapsed,
  onToggle,
}: {
  readonly category: ModelCategoryId;
  readonly count: number;
  readonly collapsed: boolean;
  readonly onToggle: () => void;
}) {
  const m = useMessages();
  const meta = MODEL_CATEGORY_META[category];
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      className="mt-2 mb-0.5 flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {collapsed ? (
        <ChevronRightIcon className="size-3.5 shrink-0" />
      ) : (
        <ChevronDownIcon className="size-3.5 shrink-0" />
      )}
      <span>{m(meta.label)}</span>
      <span className="text-3xs opacity-70">({count})</span>
    </button>
  );
}

export function ForkModelIntelBadges({
  model,
  intel,
}: {
  readonly model: ServerProviderModel;
  readonly intel: ModelIntel;
}) {
  const gt = useGT();
  const ctxLabel = formatContextShort(intel.contextWindow);
  const relLabel = formatReleasedShort(intel.released);
  const billingLabel =
    intel.billingTier === "free"
      ? gt`FREE`
      : intel.billingTier === "sub"
        ? gt`SUB`
        : intel.inputCostPerM !== null && intel.outputCostPerM !== null && intel.inputCostPerM > 0
          ? gt`API ${{ pricing: `$${formatPriceAmount(intel.inputCostPerM)}/$${formatPriceAmount(intel.outputCostPerM)}` }}`
          : gt`API`;
  const vendorLabel = intel.vendorLabel ?? gt`Built-in`;

  const billingStyle =
    intel.billingTier === "free"
      ? "border-success/35 bg-success/10 text-success-foreground"
      : intel.billingTier === "sub"
        ? "border-info/35 bg-info/10 text-info-foreground"
        : "border-warning/35 bg-warning/10 text-warning-foreground";

  const gradeStyle =
    intel.grade === "S+"
      ? "border-primary/40 bg-primary/15 text-foreground"
      : intel.grade === "S"
        ? "border-primary/30 bg-primary/10 text-foreground"
        : "border-border/70 bg-muted/40 text-muted-foreground";

  const tooltipLines = [
    `${model.name} (${model.slug})`,
    gt`Tier: ${{ tier: billingLabel }} · Vendor: ${{ vendor: vendorLabel }}`,
    [
      intel.grade ? gt`Rank: ${{ grade: intel.grade }} (${{ score: intel.score }}/100)` : null,
      intel.size ? gt`Size: ${{ size: intel.size }}` : null,
      ctxLabel ? gt`Context: ${{ context: ctxLabel }}` : null,
      relLabel ? gt`Released: ${{ released: relLabel }}` : null,
      intel.speed === "ultra-fast" ? gt`Speed: Ultra-Fast (500-1500 tok/s)` : null,
    ]
      .filter(Boolean)
      .join(" · "),
    intel.note,
  ].filter(Boolean);

  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          className="inline-flex shrink-0 items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={<span className="whitespace-pre-line text-xs">{tooltipLines.join("\n")}</span>}
      align="end"
    >
      <span
        className={cn("rounded border px-1.5 py-0 text-3xs font-medium leading-4", billingStyle)}
      >
        {billingLabel}
      </span>
      {intel.grade ? (
        <span
          className={cn(
            "hidden rounded border px-1 py-0 text-3xs font-semibold leading-4 @min-[34rem]/models:inline",
            gradeStyle,
          )}
        >
          {intel.grade}
        </span>
      ) : null}
      {ctxLabel ? (
        <span className="hidden rounded border border-border/60 bg-muted/30 px-1 py-0 text-3xs leading-4 text-muted-foreground @min-[34rem]/models:inline">
          {ctxLabel}
        </span>
      ) : null}
      {intel.size ? (
        <span className="hidden rounded border border-border/50 px-1 py-0 text-3xs leading-4 text-muted-foreground @min-[44rem]/models:inline">
          {intel.size}
        </span>
      ) : null}
      {intel.speed === "ultra-fast" ? (
        <span className="rounded border border-info/35 bg-info/10 px-1 py-0 text-3xs font-medium leading-4 text-info-foreground">
          <T>Fast</T>
        </span>
      ) : null}
      {relLabel ? (
        <span className="hidden text-3xs text-muted-foreground/80 @min-[48rem]/models:inline">
          {relLabel}
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}
