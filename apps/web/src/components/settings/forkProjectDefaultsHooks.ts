/**
 * Fork helpers for ProjectDefaultsSettings.tsx.
 * Fork add-on: core.
 *
 * @module forkProjectDefaultsHooks
 */
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  createModelSelection,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { getProviderModelCapabilities } from "../../providerModels";
import type { ScopedSettingsPatch } from "@t3tools/client-runtime/state/scoped-server-settings";

/**
 * Persists the resolved primary effort/select option explicitly so hosts with
 * different local provider defaults (e.g. ~/.codex/config.toml) honor the saved selection.
 */
export function withExplicitPrimarySelectOption(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  value: ModelSelection,
): ModelSelection {
  const entry = entries.find((candidate) => candidate.instanceId === value.instanceId);
  if (!entry) return value;
  const caps = getProviderModelCapabilities(entry.models, value.model, entry.driverKind);
  const descriptors = getProviderOptionDescriptors({ caps, selections: value.options });
  const primarySelect = descriptors.find((descriptor) => descriptor.type === "select");
  if (
    !primarySelect ||
    primarySelect.type !== "select" ||
    value.options?.some((option) => option.id === primarySelect.id)
  ) {
    return value;
  }
  const resolvedValue = getProviderOptionCurrentValue(primarySelect);
  if (
    typeof resolvedValue !== "string" ||
    resolvedValue.length === 0 ||
    resolvedValue === DEFAULT_VARIANT_CHOICE_ID ||
    primarySelect.promptInjectedValues?.includes(resolvedValue)
  ) {
    return value;
  }
  return createModelSelection(value.instanceId, value.model, [
    ...(value.options ?? []),
    { id: primarySelect.id, value: resolvedValue },
  ]);
}

/** Wraps scoped settings updates so saved default/fallback models carry an explicit primary option. */
export function withExplicitModelDefaultsUpdater<Args extends readonly unknown[]>(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  updateSettings: (patch: ScopedSettingsPatch, ...rest: Args) => void,
): (patch: ScopedSettingsPatch, ...rest: Args) => void {
  return (patch, ...rest) => {
    const nextDefault =
      patch.defaultModelSelection != null
        ? withExplicitPrimarySelectOption(entries, patch.defaultModelSelection)
        : undefined;
    const nextFallback =
      patch.fallbackModelSelection != null
        ? withExplicitPrimarySelectOption(entries, patch.fallbackModelSelection)
        : undefined;
    if (nextDefault === undefined && nextFallback === undefined) {
      updateSettings(patch, ...rest);
      return;
    }
    updateSettings(
      {
        ...patch,
        ...(nextDefault !== undefined ? { defaultModelSelection: nextDefault } : {}),
        ...(nextFallback !== undefined ? { fallbackModelSelection: nextFallback } : {}),
      },
      ...rest,
    );
  };
}
