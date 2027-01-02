#!/usr/bin/env node
// Fork add-on(model-sorting): Weekly $0 Model Intelligence cache refresher.
// Pulls live release timestamps, context lengths, and pricing from OpenRouter's free
// unauthenticated /api/v1/models endpoint and writes a compact cache under
// ~/.t3/userdata/fork-model-intel-cache.json (zero API keys, zero paid requests).
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-fetch -- standalone plain Node CLI script.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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

const CACHE_PATH = NodePath.join(
  NodeOS.homedir(),
  ".t3",
  "userdata",
  "fork-model-intel-cache.json",
);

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

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  let rawData: OpenRouterModel[] = [];
  try {
    const resp = await fetch("https://openrouter.ai/api/v1/models", {
      headers: { Accept: "application/json", "User-Agent": "t3code-model-intel-refresh/1.0" },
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

  const models: Record<string, CachedModelIntelEntry> = {};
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

    models[id] = { released, contextWindow, inputCostPerM, outputCostPerM, isFree };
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

  const payload: CachedModelIntelFile = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    source: "openrouter-public",
    modelCount: Object.keys(models).length,
    freeModelCount: freeModels.length,
    newestFreeModels: freeModels.slice(0, 15).map(({ id, released, contextWindow }) => ({
      id,
      released,
      contextWindow,
    })),
    models,
  };

  if (!dryRun) {
    await NodeFSP.mkdir(NodePath.dirname(CACHE_PATH), { recursive: true });
    const tmp = `${CACHE_PATH}.${process.pid}.${NodeCrypto.randomBytes(2).toString("hex")}.tmp`;
    await NodeFSP.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await NodeFSP.rename(tmp, CACHE_PATH);
  }

  console.log(
    `[model-intel] ${dryRun ? "dry-run" : "updated"} ${CACHE_PATH}: ${payload.modelCount} models (${payload.freeModelCount} free).`,
  );
  console.log("[model-intel] Newest $0 free models:");
  for (const m of payload.newestFreeModels.slice(0, 8)) {
    const ctx = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}K` : "?";
    console.log(`  - ${m.id} (${m.released ?? "?"}, ${ctx})`);
  }
}

main().catch((error: unknown) => {
  console.error(`[model-intel] error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
