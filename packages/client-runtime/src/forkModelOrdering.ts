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
  readonly paramSizeBillions: number;
  readonly dateRank: number;
  readonly variant: string;
  readonly label: string;
}

// ISO date (2026-01-15 / 20250514), year-month (2026-01 / 202601), or standalone year (2026).
const DATE_TOKEN_RE =
  /(?:^|[-_./])(20\d{2})(?:(?:[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01]))|(?:[-_.](0[1-9]|1[0-2]))|(?:(0[1-9]|1[0-2])))?(?=$|[-_./:])/g;

// Parameter count tokens: MoE (`8x22b`), billions (`70b`, `8b`, `1.5b`), or trillions (`1t`).
// Excludes active-parameter tags like `a3b` / `a55b` because of the leading boundary.
const PARAM_SIZE_RE = /(?:^|[-_./])(?:(\d+)x(\d+(?:\.\d+)?)b|(\d+(?:\.\d+)?)([bt]))(?=$|[-_./:])/g;

// Matches delimited (`gpt-5.4`, `deepseek-v4.1`, `claude-opus-4-6`) and letter-attached
// (`qwen4`, `o3`, `o4-mini`, `deepseek-r1`, `kimi-k3.1`) version tokens while rejecting
// parameter/context suffixes (`b`, `k`, `m`, `t`).
const VERSION_TOKEN_RE =
  /(?:(?:^|[-_./])v?|(?<=[a-z]))(\d+(?:\.\d+)*)(?:-(?=\d(?=$|[-_./:]))(\d))?(?![bkmt](?=$|[-_./:]))(?=$|[-_./:]|[a-z](?=$|[-_./:]))/g;

function extractDateRank(input: string): { readonly dateRank: number; readonly stripped: string } {
  let bestRank = 0;
  let bestStart = -1;
  let bestEnd = -1;

  for (const match of input.matchAll(DATE_TOKEN_RE)) {
    const year = Number(match[1]);
    const month = Number(match[2] ?? match[4] ?? match[5] ?? 0);
    const day = Number(match[3] ?? 0);
    const rank = year * 10_000 + month * 100 + day;
    if (rank >= bestRank) {
      bestRank = rank;
      bestStart = match.index ?? -1;
      bestEnd = bestStart + match[0].length;
    }
  }

  if (bestStart < 0) {
    return { dateRank: 0, stripped: input };
  }
  const stripped = `${input.slice(0, bestStart)}${input.slice(bestEnd)}`.replace(/^[-_./]+/u, "");
  return { dateRank: bestRank, stripped };
}

function extractParamSize(input: string): {
  readonly paramSizeBillions: number;
  readonly stripped: string;
} {
  let bestSize = 0;
  let bestStart = -1;
  let bestEnd = -1;

  for (const match of input.matchAll(PARAM_SIZE_RE)) {
    let size = 0;
    if (match[1] !== undefined && match[2] !== undefined) {
      size = Number(match[1]) * Number(match[2]);
    } else if (match[3] !== undefined && match[4] !== undefined) {
      const value = Number(match[3]);
      size = match[4] === "t" ? value * 1000 : value;
    }
    if (size > bestSize) {
      bestSize = size;
      bestStart = match.index ?? -1;
      bestEnd = bestStart + match[0].length;
    }
  }

  if (bestStart < 0) {
    return { paramSizeBillions: 0, stripped: input };
  }
  const stripped = `${input.slice(0, bestStart)}${input.slice(bestEnd)}`.replace(/^[-_./]+/u, "");
  return { paramSizeBillions: bestSize, stripped };
}

function parseModelSortKey(model: ForkSortableModelItem): ParsedModelSortKey {
  const rawSlug = model.slug.trim();
  const slashIndex = rawSlug.indexOf("/");
  const vendor = slashIndex > 0 ? rawSlug.slice(0, slashIndex).toLowerCase() : "";
  const rest = slashIndex > 0 ? rawSlug.slice(slashIndex + 1) : rawSlug;

  const normalizedRest = rest.toLowerCase();
  const { dateRank, stripped: withoutDate } = extractDateRank(normalizedRest);
  const { paramSizeBillions, stripped: cleaned } = extractParamSize(withoutDate);

  let bestVersion: number[] = [];
  let bestIndex = -1;
  let bestEnd = -1;

  for (const match of cleaned.matchAll(VERSION_TOKEN_RE)) {
    const numStr = match[1];
    if (!numStr) continue;
    // Skip 4+ digit numeric tags (e.g. MMDD build stamps like `0528` or years).
    if (!numStr.includes(".") && numStr.length >= 4) continue;
    const parts = numStr.split(".").map(Number);
    if (parts[0] !== undefined && parts[0] >= 1000) continue;
    if (match[2] !== undefined) {
      parts.push(Number(match[2]));
    }
    bestVersion = parts;
    bestIndex = match.index ?? -1;
    bestEnd = bestIndex + match[0].length;
    break;
  }

  const family =
    bestIndex > 0
      ? cleaned.slice(0, bestIndex).replace(/[-_./]+$/u, "")
      : cleaned.replace(/[-_./]+$/u, "");
  const variant = bestEnd >= 0 ? cleaned.slice(bestEnd).replace(/^[-_./]+/u, "") : "";

  return {
    vendor,
    family,
    version: bestVersion,
    paramSizeBillions,
    dateRank,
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
 * Returns a deterministic comparator rank map for unordered models across both namespaced
 * (`vendor/model`, e.g. Pi, OpenCode, Hermes) and single-vendor providers so Settings and
 * Model Picker always agree: tier category -> intelligence score desc -> release date desc ->
 * vendor/family -> newest version -> largest parameter size -> newest date suffix.
 */
export function buildForkModelFallbackOrder<T extends ForkSortableModelItem>(
  models: ReadonlyArray<T>,
): ReadonlyMap<string, number> | null {
  if (models.length <= 1) {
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

    const relA = intelA.released ?? "0000-00";
    const relB = intelB.released ?? "0000-00";
    if (relA !== relB) return relB.localeCompare(relA);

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

    if (keyA.paramSizeBillions !== keyB.paramSizeBillions) {
      return keyB.paramSizeBillions - keyA.paramSizeBillions;
    }

    if (keyA.dateRank !== keyB.dateRank) {
      return keyB.dateRank - keyA.dateRank;
    }

    const variantCmp = NATURAL_COLLATOR.compare(keyA.variant, keyB.variant);
    if (variantCmp !== 0) return variantCmp;

    const labelCmp = NATURAL_COLLATOR.compare(keyA.label, keyB.label);
    if (labelCmp !== 0) return labelCmp;

    return (originalRank.get(a.slug) ?? 0) - (originalRank.get(b.slug) ?? 0);
  });

  return new Map(sorted.map((model, index) => [model.slug, index] as const));
}
