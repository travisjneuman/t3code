// Fork-owned: clean multi-vendor and version-aware model sorting for Settings & model pickers.
// Keeps explicit user `modelOrder` pinned first, groups multi-vendor slugs (`vendor/model`,
// e.g. Pi, OpenCode, Hermes) cleanly by vendor, and orders versioned model families newest-first
// (e.g. gemini-4 before gemini-3.8 before gemini-2.5).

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
    // Skip 4-digit years / date stamps (e.g. 04-2026) when picking model generation version.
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
 * multi-vendor slugs (`vendor/model`, e.g. Pi, OpenCode, Hermes), grouping by vendor and placing
 * newer versions ahead of older ones within each family. Single-vendor curated lists without `/`
 * keep their upstream order.
 */
export function buildForkModelFallbackOrder<T extends ForkSortableModelItem>(
  models: ReadonlyArray<T>,
): ReadonlyMap<string, number> | null {
  if (!models.some((model) => model.slug.includes("/"))) {
    return null;
  }

  const originalRank = new Map(models.map((model, index) => [model.slug, index] as const));
  const parsed = new Map(models.map((model) => [model.slug, parseModelSortKey(model)] as const));
  const sorted = [...models].sort((a, b) => {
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
