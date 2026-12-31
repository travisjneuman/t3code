/**
 * Fork helpers for ModelPickerContent.tsx (hermes grouped navigation & retired-models fallback).
 * Fork add-on: core (bridges hermes and retired-models).
 * @module forkModelPickerHooks
 */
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

/** Wraps Hermes grouped model-picker sections and row rendering for ModelPickerContent. */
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
}) {
  const hermes = useHermesModelPickerSections(input);

  return {
    sections: hermes.sections,
    expandedGroups: hermes.expandedGroups,
    groupKeys: hermes.groupKeys,
    toggleGroup: hermes.toggleGroup,
    hasGroup: (key: string) => hermes.groupFor(key) !== undefined,
    renderGroupRow: (key: string, index: number): ReactNode => {
      const group = hermes.groupFor(key);
      return group ? <HermesModelGroupRow index={index} group={group} /> : null;
    },
    subProviderFor: (model: T): string | undefined =>
      hermes.showProvider(model) ? model.subProvider : undefined,
  };
}
