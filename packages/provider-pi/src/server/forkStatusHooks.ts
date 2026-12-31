/**
 * Fork add-on(model-brand-names): branded Pi model/provider labels and raw-provider
 * slug matching for active model availability, extracted from
 * `packages/provider-pi/src/server/status.ts`.
 */
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { brandPiModelName, brandProviderName } from "@t3tools/shared/modelBrandNames";

export function brandedPiModelMetadata(
  provider: string,
  id: string,
  rawName: string | undefined,
): { readonly name: string; readonly subProvider: string } {
  return {
    name: brandPiModelName(provider, id, rawName),
    subProvider: brandProviderName(provider),
  };
}

/** `subProvider` holds the branded display name, so match the raw provider id in the slug. */
export function hasDiscoveredPiProviderModels(
  discoveredModels: ReadonlyArray<ServerProviderModel>,
  activeProvider: string,
): boolean {
  return discoveredModels.some((model) => model.slug.startsWith(`${activeProvider}/`));
}
