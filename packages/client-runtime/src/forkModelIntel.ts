// Fork-owned: Model Intelligence Engine for Settings & model pickers.
// Provides zero-latency billing tier classification, collapsible category grouping,
// curated coding/agent benchmark rankings, release dates, model sizes, filter chips,
// sort modes, and 1-click "Curate Best Models" preset selection.
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";

export type ModelBillingTier = "sub" | "free" | "api";
export type ModelCategoryId = "sub" | "free-fast" | "free-frontier" | "api" | "other";
export type ModelRankGrade = "S+" | "S" | "A+" | "A" | "B";
export type ModelSpeedClass = "ultra-fast" | "fast" | "standard";

export type ModelFilterPreset =
  | "all"
  | "free"
  | "sub"
  | "api"
  | "top-rated"
  | "1m-ctx"
  | "ultra-fast";

export type ModelSortMode = "recommended" | "newest" | "free-first" | "context" | "vendor";

export interface ModelIntel {
  readonly billingTier: ModelBillingTier;
  readonly category: ModelCategoryId;
  readonly vendorId: string;
  readonly vendorLabel: string | null;
  readonly grade: ModelRankGrade | null;
  readonly score: number;
  readonly released: string | null; // YYYY-MM
  readonly size: string | null;
  readonly speed: ModelSpeedClass;
  readonly contextWindow: number | null;
  readonly inputCostPerM: number | null;
  readonly outputCostPerM: number | null;
  readonly reasoning: boolean | null;
  readonly vision: boolean | null;
  readonly note: string | null;
  readonly curatedPick: boolean;
}

interface CatalogSeed {
  readonly match: RegExp;
  readonly grade: ModelRankGrade;
  readonly score: number;
  readonly released: string;
  readonly size: string;
  readonly speed?: ModelSpeedClass;
  readonly contextWindow?: number;
  readonly note: string;
  readonly curatedPick?: boolean;
}

const CATALOG_SEEDS: ReadonlyArray<CatalogSeed> = [
  // OpenAI Frontier (OpenAI Subscription & OpenAI API)
  {
    match: /(?:^|\/)gpt-6\.3-astra$/i,
    grade: "S+",
    score: 99,
    released: "2026-12",
    size: "Frontier",
    contextWindow: 272_000,
    note: "Flagship OpenAI coding & agent reasoning model; top multi-file reliability",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gpt-6\.2-astra$/i,
    grade: "S+",
    score: 97,
    released: "2026-11",
    size: "Frontier",
    contextWindow: 272_000,
    note: "High-accuracy OpenAI coding & architecture model",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gpt-6\.2-sol$/i,
    grade: "S",
    score: 95,
    released: "2026-11",
    size: "Frontier",
    speed: "fast",
    contextWindow: 272_000,
    note: "Fast OpenAI flagship balance of speed and strong coding quality",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gpt-6\.1-(?:sol|terra)$/i,
    grade: "S",
    score: 93,
    released: "2026-10",
    size: "Frontier",
    contextWindow: 272_000,
    note: "Strong previous-gen OpenAI 6.1 workhorse",
  },
  {
    match: /(?:^|\/)gpt-6-(?:astra|luna|sol|cyber)$/i,
    grade: "A+",
    score: 91,
    released: "2026-09",
    size: "Frontier",
    contextWindow: 272_000,
    note: "OpenAI 6.0 generation reasoning & coding model",
  },
  {
    match: /(?:^|\/)gpt-5\.6-(?:luna|sol|terra|cyber)$/i,
    grade: "A+",
    score: 89,
    released: "2026-07",
    size: "Frontier",
    contextWindow: 272_000,
    note: "Proven GPT-5.6 coding model",
  },
  {
    match: /(?:^|\/)gpt-5\.5(?:-pro)?$/i,
    grade: "A",
    score: 86,
    released: "2026-05",
    size: "Frontier",
    contextWindow: 272_000,
    note: "GPT-5.5 general & coding model",
  },
  {
    match: /(?:^|\/)gpt-5\.4(?:-pro|-mini|-nano)?$/i,
    grade: "A",
    score: 84,
    released: "2026-03",
    size: "Frontier",
    contextWindow: 272_000,
    note: "GPT-5.4 generation model",
  },
  {
    match: /(?:^|\/)gpt-5\.3-codex$/i,
    grade: "A",
    score: 85,
    released: "2026-02",
    size: "Coding",
    contextWindow: 400_000,
    note: "Dedicated Codex 5.3 coding specialist (400K ctx)",
  },

  // Google Gemini (Ultra Sub & Gemini API; 4th gen Neon + Helium preferred over pre-4th gen)
  {
    match: /(?:^|\/)gemini-4-neon$/i,
    grade: "S+",
    score: 99,
    released: "2026-12",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "Primary Gemini 4 flagship ($3/$15 equiv, 1M ctx); best quality-per-quota coding workhorse",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gemini-helium$/i,
    grade: "S",
    score: 96,
    released: "2026-12",
    size: "Fast",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Cheapest Gemini 4 generation model ($1.50/$7.50 equiv, 1M ctx); half Neon's Ultra burn, best fast scouting & utility fallback",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gemini-4-carbon$/i,
    grade: "S",
    score: 94,
    released: "2026-12",
    size: "Heavy",
    contextWindow: 1_000_000,
    note: "Heaviest/priciest Gemini 4 tier ($4/$20 equiv, 1M ctx); 1.33x Neon & 2.7x Helium quota burn",
  },
  {
    match: /(?:^|\/)gemini-4-hydrogen$/i,
    grade: "A+",
    score: 91,
    released: "2026-11",
    size: "Fast",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Earlier Gemini 4 cheap tier ($1.50/$7.50 equiv); succeeded by Gemini Helium",
  },
  {
    match: /(?:^|\/)gemini-3\.8-flash$/i,
    grade: "B",
    score: 76,
    released: "2026-10",
    size: "Legacy",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Pre-4th-gen Gemini 3.8 Flash; prefer Gemini Helium for 4th-gen quality",
  },
  {
    match: /(?:^|\/)gemini-3\.5-flash-lite$/i,
    grade: "B",
    score: 74,
    released: "2026-08",
    size: "Legacy Lite",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Pre-4th-gen Gemini 3.5 Flash-Lite ($0.30/$2.50 equiv); prefer Gemini Helium",
  },
  {
    match: /(?:^|\/)deep-research-max-preview/i,
    grade: "S",
    score: 94,
    released: "2026-04",
    size: "Research",
    contextWindow: 1_000_000,
    note: "Deep multi-step web & document synthesis specialist",
  },
  {
    match: /(?:^|\/)gemma-4-31b-it(?::free)?$/i,
    grade: "A",
    score: 84,
    released: "2026-10",
    size: "31B",
    contextWindow: 262_144,
    note: "Open-weights Gemma 4 31B with vision (262K ctx)",
  },

  // xAI Grok
  {
    match: /(?:^|\/)grok-5-beta$/i,
    grade: "S+",
    score: 97,
    released: "2026-12",
    size: "Frontier",
    contextWindow: 576_000,
    note: "Latest Grok 5 Beta flagship (576K ctx, strong coding & reasoning)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)grok-4\.7$/i,
    grade: "S",
    score: 95,
    released: "2026-11",
    size: "Frontier",
    contextWindow: 500_000,
    note: "Stable Grok 4.7 flagship (500K ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)grok-4\.6$/i,
    grade: "A+",
    score: 91,
    released: "2026-09",
    size: "Frontier",
    contextWindow: 500_000,
    note: "Grok 4.6 reasoning model (500K ctx)",
  },
  {
    match: /(?:^|\/)grok-4\.5$/i,
    grade: "A",
    score: 88,
    released: "2026-07",
    size: "Frontier",
    contextWindow: 500_000,
    note: "Grok 4.5 general & coding model",
  },

  // $0 Free Frontier (NVIDIA NIM, OpenCode Zen, OpenRouter :free)
  {
    match: /kimi-k3\.1-pro(?::free)?$/i,
    grade: "S",
    score: 95,
    released: "2026-11",
    size: "Frontier MoE",
    contextWindow: 1_000_000,
    note: "$0 1M-ctx Kimi K3.1 Pro coding & long-context powerhouse on NIM",
    curatedPick: true,
  },
  {
    match: /nemotron-3-ultra-550b-a55b(?::free)?$/i,
    grade: "S",
    score: 94,
    released: "2026-10",
    size: "550B MoE",
    contextWindow: 1_000_000,
    note: "$0 550B MoE reasoning flagship (1M ctx); top open-weights spillover",
    curatedPick: true,
  },
  {
    match: /deepseek-v4\.1-flash-free$/i,
    grade: "S",
    score: 93,
    released: "2026-12",
    size: "MoE",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "$0 DeepSeek v4.1 Flash coding specialist via OpenCode Zen",
    curatedPick: true,
  },
  {
    match: /glm-5\.3(?:-flash|:free)?$/i,
    grade: "A+",
    score: 92,
    released: "2026-11",
    size: "Frontier",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "$0 1M-ctx GLM 5.3 strong agentic tool-use & coding spillover",
    curatedPick: true,
  },
  {
    match: /nemotron-3\.5-super-vl(?:-120b-a12b|-free|:free)?$/i,
    grade: "A+",
    score: 91,
    released: "2026-12",
    size: "120B MoE",
    contextWindow: 1_000_000,
    note: "$0 120B MoE multimodal vision + reasoning (1M ctx)",
    curatedPick: true,
  },
  {
    match: /nemotron-3\.5-lightning(?:-30b-a3b|-free|:free)?$/i,
    grade: "A+",
    score: 89,
    released: "2026-11",
    size: "30B MoE",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "$0 fast 1M-ctx Nemotron 3.5 Lightning",
  },
  {
    match: /prime-intellect\/intellect-4(?::free)?$/i,
    grade: "A+",
    score: 90,
    released: "2026-12",
    size: "Reasoning",
    contextWindow: 1_048_576,
    note: "$0 Prime Intellect 4 reasoning model (1M ctx) on OpenRouter",
  },
  {
    match: /qwen4-35b-a3b$/i,
    grade: "A+",
    score: 90,
    released: "2026-11",
    size: "35B MoE",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "$0 Qwen4 35B-A3B coding MoE with 1M context on NIM",
    curatedPick: true,
  },
  {
    match: /step-5-preview$/i,
    grade: "A",
    score: 88,
    released: "2026-11",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "$0 Step-5 Preview multimodal 1M-ctx reasoning on NIM",
  },
  {
    match: /minimax-m3\.1-flash$/i,
    grade: "A",
    score: 87,
    released: "2026-10",
    size: "Fast",
    speed: "fast",
    contextWindow: 262_144,
    note: "$0 MiniMax M3.1 Flash coding model on NIM",
  },
  {
    match: /opencode\/big-pickle$/i,
    grade: "A+",
    score: 91,
    released: "2026-12",
    size: "Frontier",
    note: "$0 OpenCode Zen flagship stealth/rotating coding model",
    curatedPick: true,
  },
  {
    match: /mimo-v2\.6-flash-free$/i,
    grade: "A",
    score: 87,
    released: "2026-12",
    size: "Fast",
    speed: "fast",
    note: "$0 MiMo v2.6 Flash via OpenCode Zen",
  },
  {
    match: /flint-v1\.1(?:-free|:free)?$/i,
    grade: "A",
    score: 86,
    released: "2026-12",
    size: "Fast",
    contextWindow: 262_144,
    note: "$0 Recursive Flint v1.1 (262K ctx)",
  },

  // $0 Free Ultra-Fast Hardware (Cerebras & Groq)
  {
    match: /(?:^|\/)gpt-oss-120b$/i,
    grade: "A+",
    score: 90,
    released: "2026-08",
    size: "120B MoE",
    speed: "ultra-fast",
    contextWindow: 131_072,
    note: "$0 ultra-fast 120B MoE (~500-1500 tok/s); instant edits & triage",
    curatedPick: true,
  },
  {
    match: /inkling-2-small$/i,
    grade: "A+",
    score: 91,
    released: "2026-11",
    size: "Fast",
    speed: "ultra-fast",
    contextWindow: 262_144,
    note: "$0 ultra-fast Inkling 2 Small (262K ctx, vision) on Cerebras",
    curatedPick: true,
  },
  {
    match: /qwen-?3\.8-27b$/i,
    grade: "A",
    score: 87,
    released: "2026-10",
    size: "27B",
    speed: "ultra-fast",
    contextWindow: 131_072,
    note: "$0 ultra-fast Qwen 3.8 27B coding & vision model",
    curatedPick: true,
  },
];

const VENDOR_LABELS: Readonly<Record<string, string>> = {
  "google-ai-ultra": "Google AI Ultra",
  openai: "OpenAI",
  "openai-api": "OpenAI API",
  google: "Gemini API",
  xai: "xAI Grok",
  nvidia: "NVIDIA NIM",
  groq: "Groq",
  cerebras: "Cerebras",
  opencode: "OpenCode Zen",
  openrouter: "OpenRouter",
};

export const MODEL_CATEGORY_META: Readonly<
  Record<ModelCategoryId, { readonly label: string; readonly order: number }>
> = {
  sub: { label: msg("Subscriptions (Included)"), order: 0 },
  "free-fast": { label: msg("Free Ultra-Fast ($0 · Groq / Cerebras)"), order: 1 },
  "free-frontier": { label: msg("Free Frontier ($0 · NIM / Zen / OpenRouter)"), order: 2 },
  api: { label: msg("Metered API Credit (OpenAI / Gemini API)"), order: 3 },
  other: { label: msg("Other & Custom"), order: 4 },
};

function extractVendorId(slug: string): string {
  const idx = slug.indexOf("/");
  return idx > 0 ? slug.slice(0, idx).toLowerCase() : "";
}

function classifyTierAndCategory(
  slug: string,
  vendorId: string,
  inputCost: number | null,
  outputCost: number | null,
): { readonly billingTier: ModelBillingTier; readonly category: ModelCategoryId } {
  if (vendorId === "groq" || vendorId === "cerebras") {
    return { billingTier: "free", category: "free-fast" };
  }
  if (
    vendorId === "nvidia" ||
    (vendorId === "openrouter" && slug.endsWith(":free")) ||
    (vendorId === "opencode" && (slug.endsWith("-free") || slug === "opencode/big-pickle"))
  ) {
    return { billingTier: "free", category: "free-frontier" };
  }
  if (vendorId === "google-ai-ultra" || vendorId === "openai" || vendorId === "xai") {
    return { billingTier: "sub", category: "sub" };
  }
  if (vendorId === "openai-api" || vendorId === "google") {
    return { billingTier: "api", category: "api" };
  }
  if (inputCost === 0 && outputCost === 0) {
    return { billingTier: "free", category: "free-frontier" };
  }
  if (vendorId === "") {
    if (slug.endsWith(":free")) {
      return { billingTier: "free", category: "free-frontier" };
    }
    if ((inputCost !== null && inputCost > 0) || (outputCost !== null && outputCost > 0)) {
      return { billingTier: "api", category: "api" };
    }
    return { billingTier: "sub", category: "sub" };
  }
  return { billingTier: "api", category: "other" };
}

export function resolveModelIntel(model: ServerProviderModel): ModelIntel {
  const vendorId = extractVendorId(model.slug);
  const meta = model.modelMeta;
  const inputCostPerM = meta?.inputCostPerM ?? null;
  const outputCostPerM = meta?.outputCostPerM ?? null;
  const { billingTier, category } = classifyTierAndCategory(
    model.slug,
    vendorId,
    inputCostPerM,
    outputCostPerM,
  );

  const seed = CATALOG_SEEDS.find((candidate) => candidate.match.test(model.slug));
  const speed: ModelSpeedClass =
    seed?.speed ??
    (vendorId === "groq" || vendorId === "cerebras"
      ? "ultra-fast"
      : /flash|mini|nano|lite|lightning|fast/i.test(model.slug)
        ? "fast"
        : "standard");

  const contextWindow = meta?.contextWindow ?? seed?.contextWindow ?? null;
  const baseScore =
    seed?.score ??
    (billingTier === "sub" ? 78 : billingTier === "free" ? 72 : 68) +
      (contextWindow !== null && contextWindow >= 1_000_000 ? 4 : 0) +
      (meta?.reasoning === true ? 3 : 0);

  return {
    billingTier,
    category,
    vendorId,
    vendorLabel: model.subProvider || VENDOR_LABELS[vendorId] || vendorId || null,
    grade: seed?.grade ?? null,
    score: baseScore,
    released: seed?.released ?? null,
    size: seed?.size ?? null,
    speed,
    contextWindow,
    inputCostPerM,
    outputCostPerM,
    reasoning: meta?.reasoning ?? null,
    vision: meta?.vision ?? null,
    note: seed?.note ?? null,
    curatedPick: seed?.curatedPick === true,
  };
}

export function formatContextShort(tokens: number | null): string | null {
  if (tokens === null || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

export function formatReleasedShort(released: string | null): string | null {
  if (!released) return null;
  const [year, month] = released.split("-");
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const idx = Number(month) - 1;
  if (!year || idx < 0 || idx > 11) return released;
  return `${months[idx]} '${year.slice(-2)}`;
}

export function formatBillingBadge(intel: ModelIntel): string {
  if (intel.billingTier === "free") return "FREE";
  if (intel.billingTier === "sub") return "SUB";
  if (intel.inputCostPerM !== null && intel.outputCostPerM !== null && intel.inputCostPerM > 0) {
    const fmt = (n: number) => (n < 1 ? n.toFixed(2) : n % 1 === 0 ? String(n) : n.toFixed(1));
    return `API $${fmt(intel.inputCostPerM)}/$${fmt(intel.outputCostPerM)}`;
  }
  return "API";
}

export function matchesModelFilterPreset(
  model: ServerProviderModel,
  intel: ModelIntel,
  preset: ModelFilterPreset,
): boolean {
  switch (preset) {
    case "all":
      return true;
    case "free":
      return intel.billingTier === "free";
    case "sub":
      return intel.billingTier === "sub";
    case "api":
      return intel.billingTier === "api";
    case "top-rated":
      return intel.grade === "S+" || intel.grade === "S" || intel.score >= 93;
    case "1m-ctx":
      return intel.contextWindow !== null && intel.contextWindow >= 1_000_000;
    case "ultra-fast":
      return intel.speed === "ultra-fast";
  }
}

const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareModelsBySortMode(
  a: ServerProviderModel,
  b: ServerProviderModel,
  intelA: ModelIntel,
  intelB: ModelIntel,
  mode: ModelSortMode,
): number {
  switch (mode) {
    case "recommended": {
      const catDiff =
        MODEL_CATEGORY_META[intelA.category].order - MODEL_CATEGORY_META[intelB.category].order;
      if (catDiff !== 0) return catDiff;
      if (intelA.score !== intelB.score) return intelB.score - intelA.score;
      const ra = intelA.released ?? "0000-00";
      const rb = intelB.released ?? "0000-00";
      if (ra !== rb) return rb.localeCompare(ra);
      return NATURAL_COLLATOR.compare(a.name, b.name);
    }
    case "newest": {
      const ra = intelA.released ?? "0000-00";
      const rb = intelB.released ?? "0000-00";
      if (ra !== rb) return rb.localeCompare(ra);
      if (intelA.score !== intelB.score) return intelB.score - intelA.score;
      return NATURAL_COLLATOR.compare(a.name, b.name);
    }
    case "free-first": {
      const tierRank = (t: ModelBillingTier) => (t === "free" ? 0 : t === "sub" ? 1 : 2);
      const td = tierRank(intelA.billingTier) - tierRank(intelB.billingTier);
      if (td !== 0) return td;
      if (intelA.score !== intelB.score) return intelB.score - intelA.score;
      return NATURAL_COLLATOR.compare(a.name, b.name);
    }
    case "context": {
      const ca = intelA.contextWindow ?? 0;
      const cb = intelB.contextWindow ?? 0;
      if (ca !== cb) return cb - ca;
      if (intelA.score !== intelB.score) return intelB.score - intelA.score;
      return NATURAL_COLLATOR.compare(a.name, b.name);
    }
    case "vendor": {
      const vc = NATURAL_COLLATOR.compare(intelA.vendorLabel ?? "", intelB.vendorLabel ?? "");
      if (vc !== 0) return vc;
      if (intelA.score !== intelB.score) return intelB.score - intelA.score;
      return NATURAL_COLLATOR.compare(a.name, b.name);
    }
  }
}

/**
 * 1-Click "Curate Best Models" preset: picks the top ~15-18 highest-ranked models balanced
 * across Subscriptions, Free Ultra-Fast, Free Frontier, and API fallbacks (or top 6 for
 * single-vendor providers), always preserving starred favorites and hiding the rest.
 */
export function computeCuratedModelSelection(
  models: ReadonlyArray<ServerProviderModel>,
  options?: { readonly favoriteModels?: ReadonlyArray<string> | ReadonlySet<string> },
): {
  readonly keepVisible: ReadonlyArray<string>;
  readonly hideSlugs: ReadonlyArray<string>;
} {
  const builtIn = models.filter((m) => !m.isCustom);
  const favorites =
    options?.favoriteModels instanceof Set
      ? options.favoriteModels
      : new Set(options?.favoriteModels ?? []);
  const scored = builtIn
    .map((model) => ({ model, intel: resolveModelIntel(model) }))
    .sort((a, b) => compareModelsBySortMode(a.model, b.model, a.intel, b.intel, "recommended"));

  const picked = new Set<string>();
  for (const { model } of scored) {
    if (model.slug === "default" || favorites.has(model.slug)) {
      picked.add(model.slug);
    }
  }

  const distinctVendors = new Set(
    scored.filter(({ model }) => model.slug !== "default").map(({ intel }) => intel.vendorId),
  );
  const isSingleVendor = distinctVendors.size <= 1;

  if (isSingleVendor) {
    let curatedNonDefault = scored.filter(
      ({ model }) => model.slug !== "default" && picked.has(model.slug),
    ).length;
    for (const { model } of scored) {
      if (curatedNonDefault >= 6) break;
      if (picked.has(model.slug)) continue;
      picked.add(model.slug);
      curatedNonDefault += 1;
    }
  } else {
    const vendorCaps: Record<string, number> = {
      "google-ai-ultra": 2,
      openai: 3,
      xai: 2,
      cerebras: 2,
      groq: 1,
      nvidia: 4,
      opencode: 2,
      openrouter: 2,
      "openai-api": 2,
      google: 2,
    };
    const vendorCounts: Record<string, number> = {};

    for (const { model, intel } of scored) {
      if (picked.has(model.slug)) continue;
      const cap = vendorCaps[intel.vendorId] ?? 2;
      const cur = vendorCounts[intel.vendorId] ?? 0;
      if (cur >= cap) continue;
      // Prefer curated flagship picks or S/A+ rated models.
      if (intel.curatedPick || intel.score >= 88 || cur === 0) {
        picked.add(model.slug);
        vendorCounts[intel.vendorId] = cur + 1;
      }
    }
  }

  // Safety fallback if nothing was picked.
  if (picked.size === 0) {
    for (const { model } of scored.slice(0, 6)) {
      picked.add(model.slug);
    }
  }

  const keepVisible = builtIn.filter((m) => picked.has(m.slug)).map((m) => m.slug);
  const hideSlugs = builtIn.filter((m) => !picked.has(m.slug)).map((m) => m.slug);
  return { keepVisible, hideSlugs };
}
