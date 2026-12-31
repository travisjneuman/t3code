/**
 * Fork helpers for modelSelection.ts (retired model successor metadata and unavailable saved models).
 * Fork add-on: retired-models.
 * @module forkModelSelectionHooks
 */
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { normalizeCustomModelSlug, resolveSelectableModel } from "@t3tools/shared/model";

import type { AppModelOption } from "./modelSelection";
import type { ProviderInstanceEntry } from "./providerInstances";
import { isRuntimeModelDefaultAlias } from "./providerModels";

export interface ForkAppModelOptionFields {
  supersedes?: ReadonlyArray<string>;
}

/** Copies fork-owned model metadata onto an AppModelOption. */
export function withForkModelOptionFields<T extends ForkAppModelOptionFields>(
  option: T,
  model: Pick<ServerProvider["models"][number], "supersedes">,
): T {
  if (model.supersedes) option.supersedes = model.supersedes;
  return option;
}

/**
 * Ensures settings pickers keep showing a missing saved model as unavailable for any driver,
 * not only drivers with a dynamic runtime model catalog.
 */
export function appendForkUnavailableModelOption(
  options: AppModelOption[],
  settings: UnifiedSettings,
  entry: ProviderInstanceEntry,
  selectedModel: string | null | undefined,
): AppModelOption[] {
  const slug = normalizeCustomModelSlug(selectedModel);
  if (!slug) return options;
  if (isRuntimeModelDefaultAlias(entry.driverKind, slug)) return options;
  if (resolveSelectableModel(entry.driverKind, slug, entry.models) !== null) return options;
  const hiddenModels = settings.providerModelPreferences?.[entry.instanceId]?.hiddenModels ?? [];
  if (hiddenModels.includes(slug)) return options;
  if (options.some((option) => option.slug === slug)) return options;
  return [...options, { slug, name: slug, isCustom: false, isUnavailable: true }];
}
