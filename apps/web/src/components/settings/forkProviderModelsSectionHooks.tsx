// Fork-owned: plug-in hooks & controls for ProviderModelsSection.tsx (Model Intelligence
// filter chips, sort modes, collapsible categories, persisted preferences, memoized intel
// resolution, filter-aware bulk hide/show, Curate Best preset, and disabled reorder tooltips).
// Fork add-on(model-sorting).
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useState } from "react";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  bulkHideModels,
  foldProviderModels,
  type ListedModel,
  type ProviderModelListing,
} from "@t3tools/client-runtime/provider-models";
import {
  compareModelsBySortMode,
  computeCuratedModelSelection,
  matchesModelFilterPreset,
  type ModelCategoryId,
  type ModelFilterPreset,
  type ModelIntel,
  type ModelSortMode,
  resolveModelIntel,
} from "@t3tools/client-runtime/fork-model-intel";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  ForkModelCategoryHeader,
  ForkModelIntelBadges,
  ForkModelIntelToolbar,
} from "./ForkModelIntelControls";

export const FORK_NO_HELD: ReadonlyMap<string, boolean> = new Map();
export { ForkModelIntelBadges };

const UNDO_TOAST_MS = 10_000;
const STORAGE_KEY_PREFIX = "t3:fork:model-intel:";

const VALID_FILTER_PRESETS = new Set<ModelFilterPreset>([
  "all",
  "free",
  "sub",
  "api",
  "top-rated",
  "1m-ctx",
  "ultra-fast",
]);

const VALID_SORT_MODES = new Set<ModelSortMode>([
  "recommended",
  "newest",
  "free-first",
  "context",
  "vendor",
]);

const EMPTY_COLLAPSED: ReadonlySet<string> = new Set();

interface ForkModelIntelPrefs {
  readonly filterPreset: ModelFilterPreset;
  readonly sortMode: ModelSortMode;
  readonly collapsedCategories: ReadonlySet<string>;
}

const DEFAULT_PREFS: ForkModelIntelPrefs = {
  filterPreset: "all",
  sortMode: "recommended",
  collapsedCategories: EMPTY_COLLAPSED,
};

const prefsCache = new Map<string, ForkModelIntelPrefs>();

function readForkModelIntelPrefs(instanceId: ProviderInstanceId): ForkModelIntelPrefs {
  const cached = prefsCache.get(instanceId);
  if (cached !== undefined) return cached;
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_KEY_PREFIX}${instanceId}`);
    if (!raw) {
      prefsCache.set(instanceId, DEFAULT_PREFS);
      return DEFAULT_PREFS;
    }
    const parsed = JSON.parse(raw) as {
      filterPreset?: unknown;
      sortMode?: unknown;
      collapsedCategories?: unknown;
    };
    const filterPreset =
      typeof parsed.filterPreset === "string" &&
      VALID_FILTER_PRESETS.has(parsed.filterPreset as ModelFilterPreset)
        ? (parsed.filterPreset as ModelFilterPreset)
        : "all";
    const sortMode =
      typeof parsed.sortMode === "string" && VALID_SORT_MODES.has(parsed.sortMode as ModelSortMode)
        ? (parsed.sortMode as ModelSortMode)
        : "recommended";
    const collapsedCategories = Array.isArray(parsed.collapsedCategories)
      ? new Set(
          parsed.collapsedCategories.filter((item): item is string => typeof item === "string"),
        )
      : EMPTY_COLLAPSED;
    const resolved: ForkModelIntelPrefs = { filterPreset, sortMode, collapsedCategories };
    prefsCache.set(instanceId, resolved);
    return resolved;
  } catch {
    prefsCache.set(instanceId, DEFAULT_PREFS);
    return DEFAULT_PREFS;
  }
}

function writeForkModelIntelPrefs(
  instanceId: ProviderInstanceId,
  prefs: ForkModelIntelPrefs,
): void {
  prefsCache.set(instanceId, prefs);
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      `${STORAGE_KEY_PREFIX}${instanceId}`,
      JSON.stringify({
        filterPreset: prefs.filterPreset,
        sortMode: prefs.sortMode,
        collapsedCategories: [...prefs.collapsedCategories],
      }),
    );
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export interface ForkProviderModelRowMeta {
  readonly intel: ModelIntel;
  readonly categoryKey: string;
  readonly showCategoryHeader: boolean;
  readonly categoryCount: number;
  readonly isCategoryCollapsed: boolean;
}

export interface UseForkProviderModelsInput {
  readonly instanceId: ProviderInstanceId;
  readonly listing: ProviderModelListing;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly keptSlugs: ReadonlySet<string>;
  readonly showAll: boolean;
  readonly canWritePreferences: boolean;
  readonly isBulkSaving: boolean;
  readonly setIsBulkSaving: (saving: boolean) => void;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels: ReadonlyArray<string>,
  ) => void | Promise<boolean>;
}

export interface ForkProviderModelsState {
  readonly filterPreset: ModelFilterPreset;
  readonly setFilterPreset: (next: ModelFilterPreset) => void;
  readonly clearFilterPreset: () => void;
  readonly sortMode: ModelSortMode;
  readonly setSortMode: (next: ModelSortMode) => void;
  readonly hasMultipleCategories: boolean;
  readonly isFiltering: boolean;
  readonly shown: ReadonlyArray<ListedModel>;
  readonly visibleRows: ReadonlyArray<ListedModel>;
  readonly canFold: boolean;
  readonly bulk: ReturnType<typeof bulkHideModels>;
  readonly reorderDisabledReason: string | null;
  readonly rowMeta: ReadonlyArray<ForkProviderModelRowMeta>;
  readonly toggleCategoryCollapsed: (key: string) => void;
  readonly canCurate: boolean;
  readonly isCurating: boolean;
  readonly handleCurateBest: () => Promise<void>;
}

export function useForkProviderModels({
  instanceId,
  listing,
  models,
  hiddenModels,
  favoriteModels,
  modelOrder,
  keptSlugs,
  showAll,
  canWritePreferences,
  isBulkSaving,
  setIsBulkSaving,
  onHiddenModelsChange,
}: UseForkProviderModelsInput): ForkProviderModelsState {
  const gt = useGT();
  const [prefsByInstance, setPrefsByInstance] = useState<
    Readonly<Record<string, ForkModelIntelPrefs>>
  >(() => ({ [instanceId]: readForkModelIntelPrefs(instanceId) }));

  const prefs = prefsByInstance[instanceId] ?? readForkModelIntelPrefs(instanceId);
  const { filterPreset, sortMode, collapsedCategories } = prefs;

  const updatePrefs = (updater: (current: ForkModelIntelPrefs) => ForkModelIntelPrefs) => {
    setPrefsByInstance((prev) => {
      const current = prev[instanceId] ?? readForkModelIntelPrefs(instanceId);
      const next = updater(current);
      writeForkModelIntelPrefs(instanceId, next);
      return { ...prev, [instanceId]: next };
    });
  };

  const setFilterPreset = (next: ModelFilterPreset) => {
    updatePrefs((current) =>
      current.filterPreset === next ? current : { ...current, filterPreset: next },
    );
  };

  const setSortMode = (next: ModelSortMode) => {
    updatePrefs((current) =>
      current.sortMode === next ? current : { ...current, sortMode: next },
    );
  };

  const toggleCategoryCollapsed = (key: string) => {
    updatePrefs((current) => {
      const nextCollapsed = new Set(current.collapsedCategories);
      if (nextCollapsed.has(key)) nextCollapsed.delete(key);
      else nextCollapsed.add(key);
      return { ...current, collapsedCategories: nextCollapsed };
    });
  };

  // React Compiler memoizes derived values so typing in the search filter
  // avoids re-running regexes across 600+ Pi models or breaking ProviderModelRow memoization.
  const intelBySlug = new Map<string, ModelIntel>();
  for (const model of models) {
    intelBySlug.set(model.slug, resolveModelIntel(model));
  }
  for (const slug of favoriteModels) {
    if (!intelBySlug.has(slug)) {
      intelBySlug.set(slug, resolveModelIntel({ slug, name: slug, capabilities: null }));
    }
  }

  let hasMultipleCategories = false;
  {
    const categories = new Set<ModelCategoryId>();
    for (const intel of intelBySlug.values()) {
      categories.add(intel.category);
      if (categories.size > 1) {
        hasMultipleCategories = true;
        break;
      }
    }
  }

  const isFiltering = listing.filtering || filterPreset !== "all";

  const filteredShown =
    filterPreset === "all"
      ? listing.shown
      : listing.shown.filter(({ model }) => {
          const intel = intelBySlug.get(model.slug) ?? resolveModelIntel(model);
          return matchesModelFilterPreset(model, intel, filterPreset);
        });
  // Recommended mode preserves `listing.rows` order (modelOrder first, then
  // buildForkModelFallbackOrder), guaranteeing 1-to-1 parity with Model Picker and reorder swaps.
  const shown =
    sortMode === "recommended"
      ? filteredShown
      : (["favorite", "visible", "hidden"] as const).flatMap((group) =>
          filteredShown
            .filter((row) => row.group === group)
            .sort((a, b) =>
              compareModelsBySortMode(
                a.model,
                b.model,
                intelBySlug.get(a.model.slug) ?? resolveModelIntel(a.model),
                intelBySlug.get(b.model.slug) ?? resolveModelIntel(b.model),
                sortMode,
              ),
            ),
        );

  const bulk = bulkHideModels({ ...listing, shown });

  const folded = foldProviderModels(shown, keptSlugs);
  const canFold = folded.length < shown.length;
  const visibleRows = showAll ? shown : folded;

  // Suppress category headers when custom `modelOrder` is active so interleaved custom ordering
  // never emits duplicate category headers.
  const useCategoryHeaders =
    hasMultipleCategories && sortMode === "recommended" && modelOrder.length === 0;

  const categoryCounts = new Map<string, number>();
  if (useCategoryHeaders) {
    for (const row of visibleRows) {
      if (row.group === "favorite") continue;
      const intel = intelBySlug.get(row.model.slug) ?? resolveModelIntel(row.model);
      const key = `${row.group}:${intel.category}`;
      categoryCounts.set(key, (categoryCounts.get(key) ?? 0) + 1);
    }
  }
  const seenCategories = new Set<string>();
  const rowMeta: ReadonlyArray<ForkProviderModelRowMeta> = visibleRows.map((row, index) => {
    const intel = intelBySlug.get(row.model.slug) ?? resolveModelIntel(row.model);
    const showHeadersForGroup = useCategoryHeaders && row.group !== "favorite";
    const categoryKey = `${row.group}:${intel.category}`;
    const prevRow = visibleRows[index - 1];
    const prevIntel = prevRow
      ? (intelBySlug.get(prevRow.model.slug) ?? resolveModelIntel(prevRow.model))
      : undefined;
    const showCategoryHeader =
      showHeadersForGroup &&
      !seenCategories.has(categoryKey) &&
      (index === 0 || prevRow?.group !== row.group || prevIntel?.category !== intel.category);
    if (showCategoryHeader) {
      seenCategories.add(categoryKey);
    }
    return {
      intel,
      categoryKey,
      showCategoryHeader,
      categoryCount: showCategoryHeader ? (categoryCounts.get(categoryKey) ?? 0) : 0,
      isCategoryCollapsed: showHeadersForGroup && collapsedCategories.has(categoryKey),
    };
  });

  const reorderDisabledReason =
    sortMode === "recommended" ? null : gt`Switch sort to Recommended to reorder`;

  const handleCurateBest = async () => {
    if (!canWritePreferences || isBulkSaving) return;
    const { keepVisible, hideSlugs } = computeCuratedModelSelection(models, { favoriteModels });
    const previousHidden = hiddenModels;
    const affected = [...new Set([...previousHidden, ...hideSlugs])];
    setIsBulkSaving(true);
    const saved = await onHiddenModelsChange(hideSlugs, affected);
    setIsBulkSaving(false);
    if (saved === false) return;
    setFilterPreset("all");
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Curated top ${{ kept: keepVisible.length }} models (${{ hidden: hideSlugs.length }} hidden)`,
        timeout: UNDO_TOAST_MS,
        actionProps: {
          children: gt`Undo`,
          onClick: () => {
            toastManager.close(toastId);
            void onHiddenModelsChange(previousHidden, affected);
          },
        },
      }),
    );
  };

  return {
    filterPreset,
    setFilterPreset,
    clearFilterPreset: () => setFilterPreset("all"),
    sortMode,
    setSortMode,
    hasMultipleCategories,
    isFiltering,
    shown,
    visibleRows,
    canFold,
    bulk,
    reorderDisabledReason,
    rowMeta,
    toggleCategoryCollapsed,
    canCurate: canWritePreferences && listing.builtIn.length > 6,
    isCurating: isBulkSaving,
    handleCurateBest,
  };
}

export function ForkProviderModelIntelToolbar({
  forkIntel,
  showFilter,
}: {
  readonly forkIntel: ForkProviderModelsState;
  readonly showFilter: boolean;
}) {
  if (!showFilter && !forkIntel.hasMultipleCategories) return null;
  return (
    <ForkModelIntelToolbar
      filterPreset={forkIntel.filterPreset}
      onFilterPresetChange={forkIntel.setFilterPreset}
      sortMode={forkIntel.sortMode}
      onSortModeChange={forkIntel.setSortMode}
      canCurate={forkIntel.canCurate}
      isCurating={forkIntel.isCurating}
      onCurateBest={() => void forkIntel.handleCurateBest()}
    />
  );
}

export function ForkProviderModelCategoryHeader({
  meta,
  onToggle,
}: {
  readonly meta: ForkProviderModelRowMeta;
  readonly onToggle: (key: string) => void;
}) {
  if (!meta.showCategoryHeader) return null;
  return (
    <ForkModelCategoryHeader
      category={meta.intel.category}
      count={meta.categoryCount}
      collapsed={meta.isCategoryCollapsed}
      onToggle={() => onToggle(meta.categoryKey)}
    />
  );
}

const REVEALED_ON_ROW =
  "opacity-0 group-hover/model:opacity-100 group-has-[:focus-visible]/model:opacity-100 pointer-coarse:opacity-100";

export function ForkDisabledReorderButtons({
  name,
  isHidden,
  reason,
}: {
  readonly name: string;
  readonly isHidden: boolean;
  readonly reason: string;
}) {
  const gt = useGT();
  return (
    <span className={cn("flex shrink-0", isHidden ? "invisible" : REVEALED_ON_ROW)}>
      <SharedTooltipTrigger
        render={
          <span
            tabIndex={0}
            className="inline-flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label={reason}
      >
        <Button size="icon-xs" variant="ghost-muted" disabled aria-label={gt`Move ${{ name }} up`}>
          <ArrowUpIcon />
        </Button>
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        render={
          <span
            tabIndex={0}
            className="inline-flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label={reason}
      >
        <Button
          size="icon-xs"
          variant="ghost-muted"
          disabled
          aria-label={gt`Move ${{ name }} down`}
        >
          <ArrowDownIcon />
        </Button>
      </SharedTooltipTrigger>
    </span>
  );
}
