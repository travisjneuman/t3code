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

export interface ModelIntelInput {
  readonly slug: string;
  readonly name?: string;
  readonly isCustom?: boolean;
  readonly capabilities?: ServerProviderModel["capabilities"];
  readonly modelMeta?: ServerProviderModel["modelMeta"];
  readonly subProvider?: ServerProviderModel["subProvider"];
}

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

export interface RefreshedModelMetaEntry {
  readonly released: string | null;
  readonly contextWindow: number | null;
  readonly inputCostPerM: number | null;
  readonly outputCostPerM: number | null;
  readonly isFree: boolean;
}

// <refresh-model-intel:start>
// Updated by `node scripts/refresh-model-intel.ts --apply` (OpenRouter public catalog, $0).
const REFRESHED_MODEL_META: Readonly<Record<string, RefreshedModelMetaEntry>> = {};
// <refresh-model-intel:end>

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
  // Anthropic Claude 5 & 4.x
  {
    match: /(?:^|\/)claude-opus-5(?:[.-]\d+)?$/i,
    grade: "S+",
    score: 99,
    released: "2026-12",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "Flagship Claude 5 Opus coding & agent reasoning model (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)claude-sonnet-5(?:[.-]\d+)?$/i,
    grade: "S+",
    score: 97,
    released: "2026-11",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "Fast Claude 5 Sonnet flagship coding & agent workhorse (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)claude-haiku-5(?:[.-]\d+)?$/i,
    grade: "S",
    score: 92,
    released: "2026-11",
    size: "Fast",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Low-latency Claude 5 Haiku for fast scouting & subagents (1M ctx)",
  },
  {
    match: /(?:^|\/)claude-opus-4[.-]6$/i,
    grade: "S+",
    score: 98,
    released: "2026-02",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "Claude Opus 4.6 flagship for deep multi-file coding & architecture (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)claude-sonnet-4[.-]6$/i,
    grade: "S+",
    score: 96,
    released: "2026-02",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "Claude Sonnet 4.6 balanced flagship for everyday coding & agents (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)claude-opus-4[.-]5$/i,
    grade: "S",
    score: 94,
    released: "2025-11",
    size: "Frontier",
    contextWindow: 200_000,
    note: "Claude Opus 4.5 high-reliability coding & reasoning model",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)claude-sonnet-4[.-]5$/i,
    grade: "S",
    score: 93,
    released: "2025-09",
    size: "Frontier",
    contextWindow: 200_000,
    note: "Claude Sonnet 4.5 proven agentic coding workhorse",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)claude-haiku-4[.-]5$/i,
    grade: "A+",
    score: 89,
    released: "2025-10",
    size: "Fast",
    speed: "fast",
    contextWindow: 200_000,
    note: "Fast Claude Haiku 4.5 for rapid edits, triage & subagents",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)claude-opus-4[.-]1$/i,
    grade: "A+",
    score: 90,
    released: "2025-08",
    size: "Frontier",
    contextWindow: 200_000,
    note: "Claude Opus 4.1 previous-generation flagship",
  },
  {
    match: /(?:^|\/)claude-opus-4(?:[.-]0)?$/i,
    grade: "A",
    score: 87,
    released: "2025-05",
    size: "Frontier",
    contextWindow: 200_000,
    note: "Claude Opus 4 baseline reasoning & coding model",
  },
  {
    match: /(?:^|\/)claude-sonnet-4(?:[.-]0)?$/i,
    grade: "A",
    score: 86,
    released: "2025-05",
    size: "Frontier",
    contextWindow: 200_000,
    note: "Claude Sonnet 4 general coding & tool-use model",
  },

  // OpenAI & Codex Frontier (GPT-6.x & GPT-5.x)
  {
    match: /(?:^|\/)gpt-6\.3-astra(?:-\d+k)?$/i,
    grade: "S+",
    score: 99,
    released: "2026-12",
    size: "Frontier",
    contextWindow: 272_000,
    note: "Flagship OpenAI coding & agent reasoning model; top multi-file reliability",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gpt-6\.2-astra(?:-\d+k)?$/i,
    grade: "S+",
    score: 97,
    released: "2026-11",
    size: "Frontier",
    contextWindow: 272_000,
    note: "High-accuracy OpenAI coding & architecture model",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gpt-6\.2-sol(?:-\d+k)?$/i,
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
    match: /(?:^|\/)gpt-6\.1-(?:sol|terra)(?:-\d+k)?$/i,
    grade: "S",
    score: 93,
    released: "2026-10",
    size: "Frontier",
    contextWindow: 272_000,
    note: "Strong previous-gen OpenAI 6.1 workhorse",
  },
  {
    match: /(?:^|\/)gpt-6-(?:astra|luna|sol|cyber)(?:-\d+k)?$/i,
    grade: "A+",
    score: 91,
    released: "2026-09",
    size: "Frontier",
    contextWindow: 272_000,
    note: "OpenAI 6.0 generation reasoning & coding model",
  },
  {
    match: /(?:^|\/)gpt-5\.6-(?:luna|sol|terra|cyber)(?:-\d+k)?$/i,
    grade: "A+",
    score: 90,
    released: "2026-07",
    size: "Frontier",
    contextWindow: 272_000,
    note: "Proven GPT-5.6 coding & agent workhorse",
  },
  {
    match: /(?:^|\/)gpt-5\.5(?:-pro)?(?:-\d+k)?$/i,
    grade: "A+",
    score: 89,
    released: "2026-05",
    size: "Frontier",
    contextWindow: 272_000,
    note: "GPT-5.5 general & coding model",
  },
  {
    match: /(?:^|\/)gpt-5\.4-pro$/i,
    grade: "S",
    score: 95,
    released: "2026-03",
    size: "Frontier",
    contextWindow: 1_050_000,
    note: "GPT-5.4 Pro maximum-depth reasoning & architecture model (1M+ ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gpt-5\.4-mini$/i,
    grade: "A+",
    score: 88,
    released: "2026-03",
    size: "Fast",
    speed: "fast",
    contextWindow: 400_000,
    note: "Fast GPT-5.4 Mini for rapid coding, refactors & subagents (400K ctx)",
  },
  {
    match: /(?:^|\/)gpt-5\.4-nano$/i,
    grade: "A",
    score: 83,
    released: "2026-03",
    size: "Nano",
    speed: "fast",
    contextWindow: 400_000,
    note: "Lightweight GPT-5.4 Nano for high-throughput utility tasks (400K ctx)",
  },
  {
    match: /(?:^|\/)gpt-5\.4$/i,
    grade: "S",
    score: 93,
    released: "2026-03",
    size: "Frontier",
    contextWindow: 1_050_000,
    note: "GPT-5.4 flagship coding & reasoning model with 1M+ context",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gpt-5\.3-codex-spark$/i,
    grade: "A+",
    score: 90,
    released: "2026-02",
    size: "Ultra-Fast",
    speed: "ultra-fast",
    contextWindow: 128_000,
    note: "Ultra-fast Codex 5.3 Spark for near-instant interactive coding",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gpt-5\.3-codex$/i,
    grade: "A+",
    score: 91,
    released: "2026-02",
    size: "Coding",
    contextWindow: 400_000,
    note: "Dedicated Codex 5.3 agentic coding specialist (400K ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gpt-5\.2-codex$/i,
    grade: "A",
    score: 87,
    released: "2026-01",
    size: "Coding",
    contextWindow: 400_000,
    note: "Codex 5.2 coding & tool-use specialist (400K ctx)",
  },
  {
    match: /(?:^|\/)gpt-5\.2(?:-pro)?$/i,
    grade: "A",
    score: 86,
    released: "2025-12",
    size: "Frontier",
    contextWindow: 400_000,
    note: "GPT-5.2 general & reasoning model (400K ctx)",
  },
  {
    match: /(?:^|\/)gpt-5\.1-codex(?:-max|-mini)?$/i,
    grade: "A",
    score: 85,
    released: "2025-11",
    size: "Coding",
    contextWindow: 400_000,
    note: "Codex 5.1 agentic coding model (400K ctx)",
  },
  {
    match: /(?:^|\/)gpt-5(?:-codex|-pro|-mini|-nano)?$/i,
    grade: "A",
    score: 82,
    released: "2025-08",
    size: "Frontier",
    contextWindow: 400_000,
    note: "GPT-5 baseline generation model (400K ctx)",
  },
  {
    match: /(?:^|\/)o3(?:-pro|-mini)?$/i,
    grade: "A",
    score: 84,
    released: "2025-04",
    size: "Reasoning",
    contextWindow: 200_000,
    note: "OpenAI o3 deep reasoning model (200K ctx)",
  },
  {
    match: /(?:^|\/)o4-mini(?:-high)?$/i,
    grade: "A",
    score: 83,
    released: "2025-04",
    size: "Reasoning",
    speed: "fast",
    contextWindow: 200_000,
    note: "Fast OpenAI o4-mini coding & math reasoning model (200K ctx)",
  },

  // Google Gemini 4 Family & Gemini 3/2.5 (4th-gen preferred over pre-4th-gen)
  {
    match: /(?:^|\/)gemini-4-neon$/i,
    grade: "S+",
    score: 99,
    released: "2026-12",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "Primary Gemini 4 flagship (1M ctx); best quality-per-quota coding workhorse",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gemini-(?:4-)?helium$/i,
    grade: "S",
    score: 96,
    released: "2026-12",
    size: "Fast",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Fast, cost-efficient Gemini 4 tier (1M ctx); ideal for scouting & utility tasks",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gemini-4-carbon$/i,
    grade: "S",
    score: 95,
    released: "2026-12",
    size: "Heavy",
    contextWindow: 1_000_000,
    note: "Heaviest Gemini 4 tier (1M ctx); maximum depth with higher quota usage",
  },
  {
    match: /(?:^|\/)gemini-4-argon$/i,
    grade: "S",
    score: 93,
    released: "2026-12",
    size: "Balanced",
    contextWindow: 1_000_000,
    note: "Balanced Gemini 4 coding & multimodal workhorse (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)gemini-4-hydrogen$/i,
    grade: "A+",
    score: 91,
    released: "2026-11",
    size: "Fast",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Lightweight Gemini 4 fast tier (1M ctx); succeeded by Gemini 4 Helium",
  },
  {
    match: /(?:^|\/)gemini-3(?:\.\d+)?-pro(?:-preview|-high|-low)?$/i,
    grade: "A",
    score: 85,
    released: "2026-03",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "Gemini 3 Pro multimodal reasoning model (1M ctx)",
  },
  {
    match: /(?:^|\/)gemini-3\.8-flash$/i,
    grade: "B",
    score: 76,
    released: "2026-10",
    size: "Legacy",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Pre-4th-gen Gemini 3.8 Flash; prefer Gemini 4 Helium for 4th-gen quality",
  },
  {
    match: /(?:^|\/)gemini-3\.5-flash-lite$/i,
    grade: "B",
    score: 74,
    released: "2026-08",
    size: "Legacy Lite",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Pre-4th-gen Gemini 3.5 Flash-Lite; prefer Gemini 4 Helium",
  },
  {
    match: /(?:^|\/)gemini-3(?:\.\d+)?-flash(?:-preview|-high|-low)?$/i,
    grade: "B",
    score: 72,
    released: "2026-03",
    size: "Legacy Fast",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Pre-4th-gen Gemini 3 Flash model (1M ctx); prefer Gemini 4 Helium",
  },
  {
    match: /(?:^|\/)gemini-2\.5-pro$/i,
    grade: "A",
    score: 82,
    released: "2025-06",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "Gemini 2.5 Pro long-context coding model (1M ctx)",
  },
  {
    match: /(?:^|\/)gemini-2\.5-flash(?:-lite)?$/i,
    grade: "B",
    score: 77,
    released: "2025-06",
    size: "Fast",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Fast Gemini 2.5 Flash model (1M ctx)",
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
    match: /(?:^|\/)gemma-4-31b-it$/i,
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

  // DeepSeek V4 / V3 / R1
  {
    match: /(?:^|\/)deepseek-v4\.1-flash(?:-free)?$/i,
    grade: "S",
    score: 93,
    released: "2026-12",
    size: "MoE",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Fast DeepSeek V4.1 Flash coding specialist (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)deepseek-v4(?:\.\d+)?(?:-r\d|-reasoner|-chat|-free)?$/i,
    grade: "S",
    score: 95,
    released: "2026-09",
    size: "Frontier MoE",
    contextWindow: 1_000_000,
    note: "DeepSeek V4 frontier open-weights coding & reasoning MoE (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)deepseek-v3(?:\.\d+)?(?:-0324|-terminus|-exp|-chat)?$/i,
    grade: "A+",
    score: 89,
    released: "2025-08",
    size: "671B MoE",
    contextWindow: 163_840,
    note: "DeepSeek V3 high-efficiency open-weights coding & general MoE",
  },
  {
    match: /(?:^|\/)deepseek-r1(?:-0528|-distill-[a-z0-9.-]+)?$/i,
    grade: "A+",
    score: 88,
    released: "2025-05",
    size: "671B MoE",
    contextWindow: 163_840,
    note: "DeepSeek R1 open-weights chain-of-thought reasoning flagship",
  },

  // Meta Llama 4
  {
    match: /(?:^|\/)llama-4-behemoth(?:-[a-z0-9-]+)?$/i,
    grade: "S",
    score: 93,
    released: "2026-01",
    size: "2T MoE",
    contextWindow: 1_000_000,
    note: "Meta Llama 4 Behemoth flagship 2T MoE reasoning model (1M ctx)",
  },
  {
    match: /(?:^|\/)llama-4-maverick(?:-[a-z0-9-]+)?$/i,
    grade: "A+",
    score: 89,
    released: "2025-04",
    size: "400B MoE",
    contextWindow: 1_000_000,
    note: "Meta Llama 4 Maverick 17B-active/400B MoE multimodal coding model (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)llama-4-scout(?:-[a-z0-9-]+)?$/i,
    grade: "A",
    score: 85,
    released: "2025-04",
    size: "109B MoE",
    speed: "fast",
    contextWindow: 10_000_000,
    note: "Meta Llama 4 Scout 17B-active/109B MoE with 10M context window",
  },

  // Qwen 4 & Qwen 3.x
  {
    match: /(?:^|\/)qwen-?4(?:\.\d+)?-(?:max|coder-?plus|plus|480b|235b)[a-z0-9-]*$/i,
    grade: "S",
    score: 94,
    released: "2026-11",
    size: "Frontier MoE",
    contextWindow: 1_000_000,
    note: "Qwen 4 flagship coding & agentic reasoning MoE (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)qwen-?4-35b-a3b$/i,
    grade: "A+",
    score: 90,
    released: "2026-11",
    size: "35B MoE",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Qwen 4 35B-A3B coding MoE with 1M context",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)qwen-?4(?:\.\d+)?-(?:coder|72b|32b|30b|14b|flash)[a-z0-9-]*$/i,
    grade: "A+",
    score: 88,
    released: "2026-11",
    size: "Coding",
    speed: "fast",
    contextWindow: 262_144,
    note: "Qwen 4 fast open-weights coding & tool-use model (262K ctx)",
  },
  {
    match: /(?:^|\/)qwen-?3\.8-27b$/i,
    grade: "A",
    score: 87,
    released: "2026-10",
    size: "27B",
    speed: "ultra-fast",
    contextWindow: 131_072,
    note: "Ultra-fast Qwen 3.8 27B coding & vision model",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)qwen-?3-coder(?:-480b-a35b|-plus|-30b-a3b)?$/i,
    grade: "A+",
    score: 89,
    released: "2025-07",
    size: "480B MoE",
    contextWindow: 262_144,
    note: "Qwen 3 Coder agentic software engineering MoE (262K ctx)",
  },

  // Open-Weights & Free Frontier (NVIDIA NIM, OpenCode Zen, OpenRouter :free)
  {
    match: /(?:^|\/)kimi-k3\.1-pro$/i,
    grade: "S",
    score: 95,
    released: "2026-11",
    size: "Frontier MoE",
    contextWindow: 1_000_000,
    note: "1M-ctx Kimi K3.1 Pro coding & long-context MoE powerhouse",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)nemotron-3-ultra-550b-a55b$/i,
    grade: "S",
    score: 94,
    released: "2026-10",
    size: "550B MoE",
    contextWindow: 1_000_000,
    note: "550B MoE reasoning flagship (1M ctx); top open-weights spillover",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)glm-5\.3(?:-flash)?$/i,
    grade: "A+",
    score: 92,
    released: "2026-11",
    size: "Frontier",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "1M-ctx GLM 5.3 strong agentic tool-use & coding spillover",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)nemotron-3\.5-super-vl(?:-120b-a12b|-free)?$/i,
    grade: "A+",
    score: 91,
    released: "2026-12",
    size: "120B MoE",
    contextWindow: 1_000_000,
    note: "120B MoE multimodal vision + reasoning (1M ctx)",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)nemotron-3\.5-lightning(?:-30b-a3b|-free)?$/i,
    grade: "A+",
    score: 89,
    released: "2026-11",
    size: "30B MoE",
    speed: "fast",
    contextWindow: 1_000_000,
    note: "Fast 1M-ctx Nemotron 3.5 Lightning coding model",
  },
  {
    match: /(?:^|\/)prime-intellect\/intellect-4$/i,
    grade: "A+",
    score: 90,
    released: "2026-12",
    size: "Reasoning",
    contextWindow: 1_048_576,
    note: "Prime Intellect 4 reasoning model (1M ctx)",
  },
  {
    match: /(?:^|\/)step-5-preview$/i,
    grade: "A",
    score: 88,
    released: "2026-11",
    size: "Frontier",
    contextWindow: 1_000_000,
    note: "Step-5 Preview multimodal 1M-ctx reasoning model",
  },
  {
    match: /(?:^|\/)minimax-m3\.1-flash$/i,
    grade: "A",
    score: 87,
    released: "2026-10",
    size: "Fast",
    speed: "fast",
    contextWindow: 262_144,
    note: "MiniMax M3.1 Flash coding model (262K ctx)",
  },
  {
    match: /(?:^|\/)opencode\/big-pickle$/i,
    grade: "A+",
    score: 91,
    released: "2026-12",
    size: "Frontier",
    note: "OpenCode Zen flagship rotating coding model",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)mimo-v2\.6-flash(?:-free)?$/i,
    grade: "A",
    score: 87,
    released: "2026-12",
    size: "Fast",
    speed: "fast",
    note: "MiMo v2.6 Flash fast coding model",
  },
  {
    match: /(?:^|\/)flint-v1\.1(?:-free)?$/i,
    grade: "A",
    score: 86,
    released: "2026-12",
    size: "Fast",
    contextWindow: 262_144,
    note: "Recursive Flint v1.1 fast reasoning model (262K ctx)",
  },

  // Ultra-Fast Hardware (Cerebras & Groq)
  {
    match: /(?:^|\/)gpt-oss-120b$/i,
    grade: "A+",
    score: 90,
    released: "2026-08",
    size: "120B MoE",
    speed: "ultra-fast",
    contextWindow: 131_072,
    note: "Ultra-fast 120B MoE (~500-1500 tok/s); instant edits & triage",
    curatedPick: true,
  },
  {
    match: /(?:^|\/)inkling-2-small$/i,
    grade: "A+",
    score: 91,
    released: "2026-11",
    size: "Fast",
    speed: "ultra-fast",
    contextWindow: 262_144,
    note: "Ultra-fast Inkling 2 Small (262K ctx, vision)",
    curatedPick: true,
  },
];

const VENDOR_LABELS: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  "anthropic-api": "Anthropic API",
  claude: "Claude",
  "claude-code": "Claude",
  "openai-codex": "Codex",
  codex: "Codex",
  openai: "OpenAI",
  "openai-api": "OpenAI API",
  gemini: "Gemini",
  google: "Gemini API",
  "google-ai-ultra": "Google AI Ultra",
  "google-gemini-cli": "Gemini CLI",
  "google-antigravity": "Antigravity",
  "google-vertex": "Vertex AI",
  vertex: "Vertex AI",
  hermes: "Hermes",
  xai: "xAI Grok",
  "xai-oauth": "xAI Grok",
  nvidia: "NVIDIA NIM",
  groq: "Groq",
  cerebras: "Cerebras",
  opencode: "OpenCode Zen",
  openrouter: "OpenRouter",
  kilo: "Kilo",
  "kilo-gateway": "Kilo",
  deepseek: "DeepSeek",
  "meta-llama": "Meta Llama",
  qwen: "Qwen",
  "github-copilot": "GitHub Copilot",
  copilot: "GitHub Copilot",
  minimax: "MiniMax",
  moonshotai: "Moonshot",
};

const FREE_FAST_VENDORS = new Set(["groq", "cerebras"]);
const SUB_VENDORS = new Set([
  "google-ai-ultra",
  "google-gemini-cli",
  "google-antigravity",
  "openai",
  "openai-codex",
  "codex",
  "claude",
  "claude-code",
  "gemini",
  "hermes",
  "xai",
  "xai-oauth",
  "github-copilot",
  "copilot",
]);
const API_VENDORS = new Set([
  "openai-api",
  "google",
  "google-vertex",
  "vertex",
  "anthropic",
  "anthropic-api",
]);

const CURATED_VENDOR_CAPS: Readonly<Record<string, number>> = {
  anthropic: 3,
  "anthropic-api": 2,
  claude: 3,
  "claude-code": 3,
  "openai-codex": 3,
  codex: 3,
  openai: 3,
  "openai-api": 2,
  gemini: 2,
  google: 2,
  "google-ai-ultra": 2,
  "google-gemini-cli": 2,
  "google-antigravity": 2,
  hermes: 2,
  xai: 2,
  "xai-oauth": 2,
  cerebras: 2,
  groq: 1,
  nvidia: 4,
  opencode: 2,
  openrouter: 2,
  kilo: 2,
  "kilo-gateway": 2,
};

const MONTH_NAMES_SHORT = [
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
] as const;

const SEED_STRIP_SUFFIX_RE = /(?:\[1m\]|:(?:free|thinking|extended|exacto)|-\d{8})+$/i;
const HAS_1M_SUFFIX_RE = /\[1m\]$/i;
const SLUG_CTX_K_RE = /-(\d{2,4})k$/i;
const FAST_SLUG_RE = /flash|mini|nano|lite|lightning|fast|haiku|spark|helium|hydrogen|scout/i;

export const MODEL_CATEGORY_META: Readonly<
  Record<ModelCategoryId, { readonly label: string; readonly order: number }>
> = {
  sub: { label: msg("Subscriptions (Included)"), order: 0 },
  "free-fast": { label: msg("Free Ultra-Fast ($0 · Groq / Cerebras)"), order: 1 },
  "free-frontier": { label: msg("Free Frontier ($0 · NIM / Zen / OpenRouter)"), order: 2 },
  api: { label: msg("Metered API Credit (OpenAI / Gemini API)"), order: 3 },
  other: { label: msg("Other & Custom"), order: 4 },
};

/** Splits either `provider::model` (Hermes) or `provider/model` (Pi/OpenRouter) slugs identically. */
export function splitModelSlug(rawSlug: string): {
  readonly vendorId: string;
  readonly modelId: string;
} {
  const slug = rawSlug.trim();
  const doubleColonIdx = slug.indexOf("::");
  const slashIdx = slug.indexOf("/");
  if (doubleColonIdx > 0 && (slashIdx < 0 || doubleColonIdx < slashIdx)) {
    return {
      vendorId: slug.slice(0, doubleColonIdx).toLowerCase(),
      modelId: slug.slice(doubleColonIdx + 2),
    };
  }
  if (slashIdx > 0) {
    return {
      vendorId: slug.slice(0, slashIdx).toLowerCase(),
      modelId: slug.slice(slashIdx + 1),
    };
  }
  return { vendorId: "", modelId: slug };
}

function extractSlugContextHint(modelId: string): number | null {
  if (HAS_1M_SUFFIX_RE.test(modelId)) return 1_000_000;
  const match = SLUG_CTX_K_RE.exec(modelId);
  if (!match?.[1]) return null;
  const k = Number(match[1]);
  return Number.isFinite(k) && k >= 32 ? k * 1000 : null;
}

function classifyTierAndCategory(
  vendorId: string,
  modelId: string,
  inputCost: number | null,
  outputCost: number | null,
): { readonly billingTier: ModelBillingTier; readonly category: ModelCategoryId } {
  const lowerModel = modelId.toLowerCase();
  if (FREE_FAST_VENDORS.has(vendorId)) {
    return { billingTier: "free", category: "free-fast" };
  }
  if (
    vendorId === "nvidia" ||
    (vendorId === "openrouter" &&
      (lowerModel.endsWith(":free") || lowerModel === "openrouter/free")) ||
    ((vendorId === "kilo" || vendorId === "kilo-gateway") &&
      (lowerModel.endsWith(":free") || lowerModel.endsWith("/free"))) ||
    (vendorId === "opencode" && (lowerModel.endsWith("-free") || lowerModel === "big-pickle"))
  ) {
    return { billingTier: "free", category: "free-frontier" };
  }
  if (SUB_VENDORS.has(vendorId)) {
    return { billingTier: "sub", category: "sub" };
  }
  if (inputCost === 0 && outputCost === 0) {
    return { billingTier: "free", category: "free-frontier" };
  }
  if (API_VENDORS.has(vendorId)) {
    return { billingTier: "api", category: "api" };
  }
  if (vendorId === "") {
    if (lowerModel.endsWith(":free") || lowerModel.endsWith("-free")) {
      return { billingTier: "free", category: "free-frontier" };
    }
    if ((inputCost !== null && inputCost > 0) || (outputCost !== null && outputCost > 0)) {
      return { billingTier: "api", category: "api" };
    }
    return { billingTier: "sub", category: "sub" };
  }
  if (lowerModel.endsWith(":free")) {
    return { billingTier: "free", category: "free-frontier" };
  }
  return { billingTier: "api", category: "other" };
}

const REFRESHED_VENDOR_ALIASES: Readonly<Record<string, string>> = {
  xai: "x-ai",
  "google-ai-ultra": "google",
  "google-antigravity": "google",
  "google-gemini-cli": "google",
  "google-vertex": "google",
  "openai-api": "openai",
  "openai-codex": "openai",
};

const MODEL_INTEL_CACHE_MAX = 512;
const modelIntelCache = new Map<string, ModelIntel>();

function lookupRefreshedModelMeta(
  vendorId: string,
  modelId: string,
  normalizedSlug: string,
): RefreshedModelMetaEntry | null {
  const direct = REFRESHED_MODEL_META[modelId] ?? REFRESHED_MODEL_META[normalizedSlug];
  if (direct !== undefined) return direct;
  const aliasVendor = REFRESHED_VENDOR_ALIASES[vendorId];
  if (aliasVendor !== undefined) {
    const aliased = REFRESHED_MODEL_META[`${aliasVendor}/${modelId}`];
    if (aliased !== undefined) return aliased;
  }
  const stripped = modelId.replace(SEED_STRIP_SUFFIX_RE, "");
  if (stripped !== modelId) {
    const strippedDirect =
      REFRESHED_MODEL_META[stripped] ??
      (aliasVendor !== undefined
        ? REFRESHED_MODEL_META[`${aliasVendor}/${stripped}`]
        : undefined) ??
      (vendorId ? REFRESHED_MODEL_META[`${vendorId}/${stripped}`] : undefined);
    if (strippedDirect !== undefined) return strippedDirect;
  }
  return null;
}

export function resolveModelIntel(model: ModelIntelInput): ModelIntel {
  const meta = model.modelMeta;
  const cacheKey = `${model.slug}\0${model.subProvider ?? ""}\0${meta?.contextWindow ?? ""}\0${meta?.inputCostPerM ?? ""}\0${meta?.outputCostPerM ?? ""}\0${meta?.reasoning ?? ""}\0${meta?.vision ?? ""}`;
  const cached = modelIntelCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const { vendorId, modelId } = splitModelSlug(model.slug);
  const normalizedSlug = vendorId ? `${vendorId}/${modelId}` : modelId;
  const refreshed = lookupRefreshedModelMeta(vendorId, modelId, normalizedSlug);
  const inputCostPerM = meta?.inputCostPerM ?? refreshed?.inputCostPerM ?? null;
  const outputCostPerM = meta?.outputCostPerM ?? refreshed?.outputCostPerM ?? null;
  const { billingTier, category } = classifyTierAndCategory(
    vendorId,
    modelId,
    inputCostPerM,
    outputCostPerM,
  );

  const seedTarget = normalizedSlug.replace(SEED_STRIP_SUFFIX_RE, "");
  let seed: CatalogSeed | undefined;
  for (const candidate of CATALOG_SEEDS) {
    if (candidate.match.test(seedTarget)) {
      seed = candidate;
      break;
    }
  }

  const speed: ModelSpeedClass = FREE_FAST_VENDORS.has(vendorId)
    ? "ultra-fast"
    : (seed?.speed ?? (FAST_SLUG_RE.test(modelId) ? "fast" : "standard"));

  const slugCtx = extractSlugContextHint(modelId);
  const contextWindow =
    meta?.contextWindow ?? slugCtx ?? seed?.contextWindow ?? refreshed?.contextWindow ?? null;
  const baseScore =
    seed?.score ??
    (billingTier === "sub" ? 78 : billingTier === "free" ? 72 : 68) +
      (contextWindow !== null && contextWindow >= 1_000_000 ? 4 : 0) +
      (meta?.reasoning === true ? 3 : 0);

  const resolved: ModelIntel = {
    billingTier,
    category,
    vendorId,
    vendorLabel: model.subProvider || VENDOR_LABELS[vendorId] || vendorId || null,
    grade: seed?.grade ?? null,
    score: baseScore,
    released: seed?.released ?? refreshed?.released ?? null,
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
  if (modelIntelCache.size >= MODEL_INTEL_CACHE_MAX) {
    const oldest = modelIntelCache.keys().next().value;
    if (oldest !== undefined) modelIntelCache.delete(oldest);
  }
  modelIntelCache.set(cacheKey, resolved);
  return resolved;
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
  const idx = Number(month) - 1;
  const monthLabel = MONTH_NAMES_SHORT[idx];
  if (!year || !monthLabel) return released;
  return `${monthLabel} '${year.slice(-2)}`;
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

function billingTierRank(tier: ModelBillingTier): number {
  return tier === "free" ? 0 : tier === "sub" ? 1 : 2;
}

export function compareModelsBySortMode(
  a: ServerProviderModel,
  b: ServerProviderModel,
  intelA: ModelIntel,
  intelB: ModelIntel,
  mode: ModelSortMode,
): number {
  switch (mode) {
    case "recommended": {
      if (a.slug === "default") return b.slug === "default" ? 0 : -1;
      if (b.slug === "default") return 1;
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
      const td = billingTierRank(intelA.billingTier) - billingTierRank(intelB.billingTier);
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

/** Picks the top balanced models across tiers/vendors while preserving favorites and hiding the rest. */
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
    const vendorCounts: Record<string, number> = {};
    const hasGoogleAiUltra = distinctVendors.has("google-ai-ultra");

    for (const { model, intel } of scored) {
      if (picked.has(model.slug)) continue;
      // When $0 Google AI Ultra OAuth is available, prefer it over metered `google/*` API models.
      const cap =
        hasGoogleAiUltra && intel.vendorId === "google"
          ? 0
          : (CURATED_VENDOR_CAPS[intel.vendorId] ?? 2);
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

export const CURATE_BEST_MODELS_LABEL = msg("Curate best");

export const MODEL_FILTER_PRESET_OPTIONS: ReadonlyArray<{
  readonly id: ModelFilterPreset;
  readonly label: string;
}> = [
  { id: "all", label: msg("All") },
  { id: "free", label: msg("Free ($0)") },
  { id: "sub", label: msg("Subscriptions") },
  { id: "api", label: msg("API") },
  { id: "top-rated", label: msg("Top Rated") },
  { id: "1m-ctx", label: msg("1M+ Context") },
  { id: "ultra-fast", label: msg("Ultra-Fast") },
];

export const MODEL_SORT_MODE_OPTIONS: ReadonlyArray<{
  readonly id: ModelSortMode;
  readonly label: string;
}> = [
  { id: "recommended", label: msg("Recommended") },
  { id: "newest", label: msg("Newest") },
  { id: "free-first", label: msg("Free First") },
  { id: "context", label: msg("Largest Context") },
  { id: "vendor", label: msg("Vendor A-Z") },
];

export function nextModelFilterPreset(current: ModelFilterPreset): ModelFilterPreset {
  const index = MODEL_FILTER_PRESET_OPTIONS.findIndex((entry) => entry.id === current);
  return MODEL_FILTER_PRESET_OPTIONS[(index + 1) % MODEL_FILTER_PRESET_OPTIONS.length]!.id;
}

export function nextModelSortMode(current: ModelSortMode): ModelSortMode {
  const index = MODEL_SORT_MODE_OPTIONS.findIndex((entry) => entry.id === current);
  return MODEL_SORT_MODE_OPTIONS[(index + 1) % MODEL_SORT_MODE_OPTIONS.length]!.id;
}

export function modelFilterPresetLabel(preset: ModelFilterPreset): string {
  return MODEL_FILTER_PRESET_OPTIONS.find((entry) => entry.id === preset)?.label ?? msg("All");
}

export function modelSortModeLabel(mode: ModelSortMode): string {
  return MODEL_SORT_MODE_OPTIONS.find((entry) => entry.id === mode)?.label ?? msg("Recommended");
}

/** Compact inline badge tokens (billing, grade, context) for mobile & narrow-viewport rows. */
export function formatModelIntelSummaryParts(model: ServerProviderModel): ReadonlyArray<string> {
  const intel = resolveModelIntel(model);
  const parts: Array<string> = [formatBillingBadge(intel)];
  if (intel.grade !== null) parts.push(intel.grade);
  const ctx = formatContextShort(intel.contextWindow);
  if (ctx !== null) parts.push(ctx);
  return parts;
}

/** Applies Model Intel filter preset and sort mode to a `listProviderModels` result without mutating it. */
export function applyModelIntelToListing<
  T extends {
    readonly shown: ReadonlyArray<{ readonly model: ServerProviderModel; readonly group: string }>;
    readonly filtering: boolean;
  },
>(listing: T, filterPreset: ModelFilterPreset, sortMode: ModelSortMode): T {
  if (filterPreset === "all" && sortMode === "recommended") {
    return listing;
  }
  const filtered =
    filterPreset === "all"
      ? listing.shown
      : listing.shown.filter((row) =>
          matchesModelFilterPreset(row.model, resolveModelIntel(row.model), filterPreset),
        );
  const sorted =
    sortMode === "recommended"
      ? filtered
      : [...filtered].sort((left, right) => {
          if (left.group !== right.group) {
            const rank = (group: string) =>
              group === "favorite" ? 0 : group === "visible" ? 1 : 2;
            return rank(left.group) - rank(right.group);
          }
          return compareModelsBySortMode(
            left.model,
            right.model,
            resolveModelIntel(left.model),
            resolveModelIntel(right.model),
            sortMode,
          );
        });
  return {
    ...listing,
    shown: sorted,
    filtering: listing.filtering || filterPreset !== "all",
  };
}
