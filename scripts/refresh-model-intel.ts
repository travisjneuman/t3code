#!/usr/bin/env node
// Fork add-on(model-sorting): $0 Model Intelligence table sync script.
// Fetches live release timestamps, context lengths, and pricing from OpenRouter's free
// unauthenticated /api/v1/models endpoint and syncs the REFRESHED_MODEL_META table inside
// packages/client-runtime/src/forkModelIntel.ts (pass --apply to write, --check for drift,
// or --out <path> to also export JSON). Never writes unused sidecar cache files.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-fetch -- standalone plain Node CLI script.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

interface OpenRouterModel {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly created?: unknown;
  readonly context_length?: unknown;
  readonly pricing?: {
    readonly prompt?: unknown;
    readonly completion?: unknown;
  };
}

export interface CachedModelIntelEntry {
  readonly released: string | null;
  readonly contextWindow: number | null;
  readonly inputCostPerM: number | null;
  readonly outputCostPerM: number | null;
  readonly isFree: boolean;
}

export interface CachedModelIntelFile {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly source: "openrouter-public";
  readonly modelCount: number;
  readonly freeModelCount: number;
  readonly newestFreeModels: ReadonlyArray<{
    readonly id: string;
    readonly released: string | null;
    readonly contextWindow: number | null;
  }>;
  readonly models: Readonly<Record<string, CachedModelIntelEntry>>;
}

const SCRIPT_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const FORK_MODEL_INTEL_PATH = NodePath.resolve(
  SCRIPT_DIR,
  "../packages/client-runtime/src/forkModelIntel.ts",
);

const START_MARKER = "// <refresh-model-intel:start>";
const END_MARKER = "// <refresh-model-intel:end>";

const TRACKED_VENDOR_PREFIXES = new Set([
  "anthropic",
  "openai",
  "google",
  "x-ai",
  "deepseek",
  "meta-llama",
  "qwen",
  "nvidia",
  "moonshotai",
  "minimax",
  "prime-intellect",
  "stepfun",
  "z-ai",
]);

function epochToYearMonth(created: unknown): string | null {
  if (typeof created !== "number" || !Number.isFinite(created) || created <= 0) return null;
  const d = new Date(created * 1000);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function pricePerMillion(raw: unknown): number | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Number((n * 1_000_000).toFixed(4));
}

function shouldIncludeInBundleTable(id: string, entry: CachedModelIntelEntry): boolean {
  if (entry.isFree) return true;
  const slashIdx = id.indexOf("/");
  if (slashIdx <= 0) return false;
  const vendor = id.slice(0, slashIdx).toLowerCase();
  return TRACKED_VENDOR_PREFIXES.has(vendor);
}

function renderRefreshedTableBlock(
  entries: Readonly<Record<string, CachedModelIntelEntry>>,
): string {
  const keys = Object.keys(entries).sort();
  if (keys.length === 0) {
    return [
      START_MARKER,
      "// Updated by `node scripts/refresh-model-intel.ts --apply` (OpenRouter public catalog, $0).",
      "const REFRESHED_MODEL_META: Readonly<Record<string, RefreshedModelMetaEntry>> = {};",
      END_MARKER,
    ].join("\n");
  }

  const lines: string[] = [
    START_MARKER,
    "// Updated by `node scripts/refresh-model-intel.ts --apply` (OpenRouter public catalog, $0).",
    "const REFRESHED_MODEL_META: Readonly<Record<string, RefreshedModelMetaEntry>> = {",
  ];
  for (const key of keys) {
    const entry = entries[key];
    if (!entry) continue;
    lines.push(
      `  ${JSON.stringify(key)}: { released: ${JSON.stringify(entry.released)}, contextWindow: ${String(entry.contextWindow)}, inputCostPerM: ${String(entry.inputCostPerM)}, outputCostPerM: ${String(entry.outputCostPerM)}, isFree: ${String(entry.isFree)} },`,
    );
  }
  lines.push("};", END_MARKER);
  return lines.join("\n");
}

function replaceGeneratedBlock(
  source: string,
  nextBlock: string,
): { readonly updated: string; readonly changed: boolean } {
  const startIdx = source.indexOf(START_MARKER);
  const endIdx = source.indexOf(END_MARKER);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    throw new Error(
      `Missing ${START_MARKER} ... ${END_MARKER} markers in ${FORK_MODEL_INTEL_PATH}`,
    );
  }
  const endAfter = endIdx + END_MARKER.length;
  const currentBlock = source.slice(startIdx, endAfter);
  if (currentBlock === nextBlock) {
    return { updated: source, changed: false };
  }
  return {
    updated: `${source.slice(0, startIdx)}${nextBlock}${source.slice(endAfter)}`,
    changed: true,
  };
}

async function writeAtomic(targetPath: string, content: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${NodeCrypto.randomBytes(2).toString("hex")}.tmp`;
  try {
    await NodeFSP.writeFile(tmp, content, "utf8");
    await NodeFSP.rename(tmp, targetPath);
  } catch (error) {
    await NodeFSP.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

function parseOutPath(argv: ReadonlyArray<string>): string | null {
  const idx = argv.indexOf("--out");
  if (idx < 0) return null;
  const value = argv[idx + 1];
  if (!value || value.startsWith("--")) {
    throw new Error("--out requires a file path argument");
  }
  return NodePath.resolve(value);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply") && !argv.includes("--dry-run");
  const check = argv.includes("--check");
  const outPath = parseOutPath(argv);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  let rawData: OpenRouterModel[] = [];
  try {
    const resp = await fetch("https://openrouter.ai/api/v1/models", {
      headers: { Accept: "application/json", "User-Agent": "t3code-model-intel-refresh/2.0" },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`OpenRouter public models catalog returned HTTP ${resp.status}`);
    }
    const body = (await resp.json()) as { data?: unknown };
    if (!Array.isArray(body.data)) {
      throw new Error("Unexpected OpenRouter response shape");
    }
    rawData = body.data as OpenRouterModel[];
  } finally {
    clearTimeout(timer);
  }

  const allModels: Record<string, CachedModelIntelEntry> = {};
  const bundledModels: Record<string, CachedModelIntelEntry> = {};
  const freeModels: Array<{
    id: string;
    created: number;
    released: string | null;
    contextWindow: number | null;
  }> = [];

  for (const item of rawData) {
    if (typeof item.id !== "string" || item.id.trim().length === 0) continue;
    const id = item.id.trim();
    const released = epochToYearMonth(item.created);
    const contextWindow =
      typeof item.context_length === "number" && item.context_length > 0
        ? Math.round(item.context_length)
        : null;
    const inputCostPerM = pricePerMillion(item.pricing?.prompt);
    const outputCostPerM = pricePerMillion(item.pricing?.completion);
    const isFree = id.endsWith(":free") || (inputCostPerM === 0 && outputCostPerM === 0);

    const entry: CachedModelIntelEntry = {
      released,
      contextWindow,
      inputCostPerM,
      outputCostPerM,
      isFree,
    };
    allModels[id] = entry;
    if (shouldIncludeInBundleTable(id, entry)) {
      bundledModels[id] = entry;
    }
    if (isFree) {
      freeModels.push({
        id,
        created: typeof item.created === "number" ? item.created : 0,
        released,
        contextWindow,
      });
    }
  }

  freeModels.sort((a, b) => b.created - a.created);

  const source = await NodeFSP.readFile(FORK_MODEL_INTEL_PATH, "utf8");
  const nextBlock = renderRefreshedTableBlock(bundledModels);
  const { updated, changed } = replaceGeneratedBlock(source, nextBlock);

  if (apply && changed) {
    await writeAtomic(FORK_MODEL_INTEL_PATH, updated);
  }

  if (outPath) {
    const payload: CachedModelIntelFile = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      source: "openrouter-public",
      modelCount: Object.keys(allModels).length,
      freeModelCount: freeModels.length,
      newestFreeModels: freeModels.slice(0, 15).map(({ id, released, contextWindow }) => ({
        id,
        released,
        contextWindow,
      })),
      models: allModels,
    };
    await writeAtomic(outPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  const bundledCount = Object.keys(bundledModels).length;
  const modeLabel = apply
    ? changed
      ? "applied"
      : "up-to-date"
    : changed
      ? "dry-run (stale; pass --apply to update)"
      : "dry-run (up-to-date)";

  console.log(
    `[model-intel] ${modeLabel} ${FORK_MODEL_INTEL_PATH}: ${Object.keys(allModels).length} fetched, ${bundledCount} tracked (${freeModels.length} free).`,
  );
  if (outPath) {
    console.log(`[model-intel] wrote JSON snapshot to ${outPath}`);
  }
  console.log("[model-intel] Newest $0 free models:");
  for (const m of freeModels.slice(0, 8)) {
    const ctx = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}K` : "?";
    console.log(`  - ${m.id} (${m.released ?? "?"}, ${ctx})`);
  }

  if (check && changed) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(`[model-intel] error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
