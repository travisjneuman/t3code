// Fork-owned: clean multi-vendor, tier/intelligence, and version-aware model sorting for
// Settings & model pickers across Web, Desktop, Mobile, and Mobile-Nitro.
import type { ServerProviderModel } from "@t3tools/contracts/server";

import { MODEL_CATEGORY_META, resolveModelIntel } from "./forkModelIntel.ts";

export interface ForkSortableModelItem {
  readonly slug: string;
  readonly name?: string;
}

const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

interface ParsedModelSortKey {
  readonly vendor: string;
  readonly family: string;
  readonly version: ReadonlyArray<number>;
  readonly variant: string;
  readonly label: string;
}

const VERSION_TOKEN_RE = /(?:^|[-_./])v?(\d+(?:\.\d+)*)(?=$|[-_./])/g;

function parseModelSortKey(model: ForkSortableModelItem): ParsedModelSortKey {
  const rawSlug = model.slug.trim();
  const slashIndex = rawSlug.indexOf("/");
  const vendor = slashIndex > 0 ? rawSlug.slice(0, slashIndex).toLowerCase() : "";
  const rest = slashIndex > 0 ? rawSlug.slice(slashIndex + 1) : rawSlug;

  const normalizedRest = rest.toLowerCase();
  let bestVersion: number[] = [];
  let bestIndex = -1;
  let bestEnd = -1;

  for (const match of normalizedRest.matchAll(VERSION_TOKEN_RE)) {
    const numStr = match[1];
    if (!numStr) continue;
    const parts = numStr.split(".").map(Number);
    if (parts[0] !== undefined && parts[0] >= 1000) continue;
    bestVersion = parts;
    bestIndex = match.index ?? -1;
    bestEnd = bestIndex + match[0].length;
    break;
  }

  const family =
    bestIndex > 0 ? normalizedRest.slice(0, bestIndex).replace(/[-_./]+$/u, "") : normalizedRest;
  const variant = bestEnd >= 0 ? normalizedRest.slice(bestEnd).replace(/^[-_./]+/u, "") : "";

  return {
    vendor,
    family,
    version: bestVersion,
    variant,
    label: (model.name || model.slug).toLowerCase(),
  };
}

function compareVersionDesc(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return bv - av;
  }
  return 0;
}

/**
 * Returns a comparator rank map for unordered models when a provider exposes namespaced
 * multi-vendor slugs (`vendor/model`, e.g. Pi, OpenCode, Hermes), ordering by tier category
 * (Subscriptions -> Free Ultra-Fast -> Free Frontier -> Metered API), benchmark score desc,
 * and newest version first within each vendor family.
 */
export function buildForkModelFallbackOrder<T extends ForkSortableModelItem>(
  models: ReadonlyArray<T>,
): ReadonlyMap<string, number> | null {
  if (!models.some((model) => model.slug.includes("/"))) {
    return null;
  }

  const originalRank = new Map(models.map((model, index) => [model.slug, index] as const));
  const parsed = new Map(models.map((model) => [model.slug, parseModelSortKey(model)] as const));
  const intels = new Map(
    models.map((model) => [
      model.slug,
      resolveModelIntel({
        slug: model.slug,
        name: model.name ?? model.slug,
        isCustom: false,
        capabilities: null,
        ...("modelMeta" in model ? { modelMeta: (model as ServerProviderModel).modelMeta } : {}),
        ...("subProvider" in model
          ? { subProvider: (model as ServerProviderModel).subProvider }
          : {}),
      }),
    ]),
  );

  const sorted = [...models].sort((a, b) => {
    if (a.slug === "default") return -1;
    if (b.slug === "default") return 1;

    const intelA = intels.get(a.slug)!;
    const intelB = intels.get(b.slug)!;

    const catCmp =
      MODEL_CATEGORY_META[intelA.category].order - MODEL_CATEGORY_META[intelB.category].order;
    if (catCmp !== 0) return catCmp;

    if (intelA.score !== intelB.score) return intelB.score - intelA.score;

    const keyA = parsed.get(a.slug)!;
    const keyB = parsed.get(b.slug)!;

    const vendorCmp = NATURAL_COLLATOR.compare(keyA.vendor, keyB.vendor);
    if (vendorCmp !== 0) return vendorCmp;

    const familyCmp = NATURAL_COLLATOR.compare(keyA.family, keyB.family);
    if (familyCmp !== 0) return familyCmp;

    if (keyA.version.length > 0 || keyB.version.length > 0) {
      const verCmp = compareVersionDesc(keyA.version, keyB.version);
      if (verCmp !== 0) return verCmp;
    }

    const variantCmp = NATURAL_COLLATOR.compare(keyA.variant, keyB.variant);
    if (variantCmp !== 0) return variantCmp;

    const labelCmp = NATURAL_COLLATOR.compare(keyA.label, keyB.label);
    if (labelCmp !== 0) return labelCmp;

    return (originalRank.get(a.slug) ?? 0) - (originalRank.get(b.slug) ?? 0);
  });

  return new Map(sorted.map((model, index) => [model.slug, index] as const));
}
