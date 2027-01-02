/**
 * Fork helpers for ModelPickerContent.tsx (hermes grouped navigation & retired-models fallback).
 * Fork add-on: core (bridges hermes and retired-models).
 * @module forkModelPickerHooks
 */
import type { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import type { LegendListRef } from "@legendapp/list/react";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ReactNode, RefObject } from "react";

import { HermesModelGroupRow } from "../../hermes/HermesModelGroupRow";
import { useHermesModelPickerSections } from "../../hermes/useHermesModelPickerSections";
import type { ModelEsque } from "./providerIconUtils";

/** Resolves an exact model slug or its superseding replacement for retired models. */
export function resolveForkModelOption(
  options: ReadonlyArray<ModelEsque>,
  model: string,
): ModelEsque | undefined {
  const exact = options.find((option) => option.slug === model);
  return exact ?? options.find((option) => option.supersedes?.includes(model));
}

/** Wraps Hermes grouped model-picker sections, combobox keys/selection, and list rendering. */
export function useForkModelPicker<
  T extends {
    readonly slug: string;
    readonly instanceId: ProviderInstanceId;
    readonly subProvider?: string | undefined;
  },
>(input: {
  readonly activeDriverKind: ProviderDriverKind | undefined;
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeModelSlug: string;
  readonly selectedInstanceId: ProviderInstanceId | "favorites";
  readonly entryByInstanceId: ReadonlyMap<
    ProviderInstanceId,
    { readonly driverKind: ProviderDriverKind }
  >;
  readonly isSearching: boolean;
  readonly filteredModels: ReadonlyArray<T>;
  readonly flatModels: Parameters<typeof useHermesModelPickerSections<T>>[0]["flatModels"];
  readonly modelListRef: RefObject<LegendListRef | null>;
  readonly baseVisibleModels: ReadonlyArray<T>;
}) {
  const hermes = useHermesModelPickerSections(input);

  const visibleModels: ReadonlyArray<T> = hermes.sections
    ? hermes.sections.visibleModels.map((model) =>
        hermes.showProvider(model) ? model : { ...model, subProvider: undefined },
      )
    : input.baseVisibleModels;

  const resolveFilteredKeys = (baseFilteredItemKeys: ReadonlyArray<string>): string[] =>
    hermes.sections ? [...hermes.sections.itemKeys] : [...baseFilteredItemKeys];

  return {
    visibleModels,
    toggleGroup: hermes.toggleGroup,
    comboboxItems: (
      baseAllItemKeys: ReadonlyArray<string>,
      baseFilteredItemKeys: ReadonlyArray<string>,
    ) => ({
      items: [...baseAllItemKeys, ...hermes.groupKeys],
      filteredItems: resolveFilteredKeys(baseFilteredItemKeys),
    }),
    onSelect:
      (
        selectedModelKeySet: ReadonlySet<string>,
        onSelectModelKey: (
          modelKey: string,
          details: ComboboxPrimitive.Root.ChangeEventDetails,
        ) => void,
      ) =>
      (
        value: string | string[] | null,
        details: ComboboxPrimitive.Root.ChangeEventDetails,
      ): void => {
        const modelKey = Array.isArray(value)
          ? (value.find((key) => !selectedModelKeySet.has(key)) ??
            [...selectedModelKeySet].find((key) => !value.includes(key)))
          : value;
        if (typeof modelKey !== "string") return;
        if (hermes.toggleGroup(modelKey)) return;
        onSelectModelKey(modelKey, details);
      },
    listMeta: <TExtra extends Record<string, unknown>>(
      baseFilteredItemKeys: ReadonlyArray<string>,
      extraData: TExtra,
    ) => ({
      itemKeys: resolveFilteredKeys(baseFilteredItemKeys),
      extraData: { ...extraData, expandedHermesGroups: hermes.expandedGroups },
    }),
    renderItem:
      (baseRenderItem: (props: { item: string; index: number }) => ReactNode) =>
      (entry: { item: string; index: number }): ReactNode => {
        const group = hermes.groupFor(entry.item);
        if (group !== undefined) {
          return <HermesModelGroupRow index={entry.index} group={group} />;
        }
        return baseRenderItem(entry);
      },
  };
}
