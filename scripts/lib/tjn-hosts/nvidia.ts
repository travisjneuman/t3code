// Fork add-on(tjn-fleet): live NVIDIA NIM catalog status, Pi models-store sync diff, and dynamic
// coding/reasoning tier ranking (`node scripts/tjn-hosts.ts nvidia-status`).
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-fetch -- tjn-hosts runs as plain Node without an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  powershellArgs,
  psQuote,
  record,
  shellQuote,
  sshControlMasterArgs,
  type Host,
} from "./remote.ts";

const NVIDIA_MODELS_URL = "https://integrate.api.nvidia.com/v1/models";
const FETCH_TIMEOUT_MS = 10_000;
const FLEET_PROBE_TIMEOUT_MS = 12_000;

const NON_CHAT_UTILITY_RE =
  /(?:embed|rerank|safety[-_]?guard|topic[-_]?control|(?:^|[-_/])clip(?:$|[-_/])|video[-_]?detector|translate|gliner|ising|decider)/i;

const ULTRA_TIER_RE =
  /(?:(?:^|[-_/])550b(?:$|[-_/])|(?:^|[-_/])ultra(?:$|[-_/])|(?:^|[-_/])opus(?:$|[-_/]))/i;
const HEAVY_TIER_RE =
  /(?:(?:^|[-_/])k3(?:\.\d+)?(?:$|[-_/])|(?:^|[-_/])pro(?:$|[-_/])|step-5|(?:^|[-_/])120b(?:$|[-_/])|(?:^|[-_/])super(?:$|[-_/])|(?:^|[-_/])large(?:$|[-_/]))/i;
const MID_TIER_RE =
  /(?:qwen4|(?:^|[-_/])glm(?:$|[-_/])|laguna|inkling-2-small|(?:^|[-_/])35b(?:$|[-_/])|(?:^|[-_/])30b(?:$|[-_/])|(?:^|[-_/])coder(?:$|[-_/]))/i;
const FAST_VARIANT_RE =
  /(?:(?:^|[-_/])flash(?:$|[-_/])|(?:^|[-_/])lightning(?:$|[-_/])|(?:^|[-_/])mini(?:$|[-_/])|(?:^|[-_/])bolt(?:$|[-_/])|(?:^|[-_/])nano(?:$|[-_/])|(?:^|[-_/])lite(?:$|[-_/])|(?:^|[-_/])e\d+b(?:$|[-_/]))/i;
const BOLT_TINY_RE = /(?:(?:^|[-_/])bolt(?:$|[-_/])|(?:^|[-_/])e\d+b(?:$|[-_/]))/i;
const PARAM_SIZE_RE = /(?:^|[-_/])(\d+(?:\.\d+)?)b(?:$|[-_/])/gi;
const REASONING_NAME_RE = /(?:reasoning|thinking)/i;

export interface PiNvidiaModelMeta {
  readonly id: string;
  readonly name: string | null;
  readonly contextWindow: number | null;
  readonly reasoning: boolean | null;
}

export interface RankedLiveNvidiaModel {
  readonly id: string;
  readonly name: string | null;
  readonly contextWindow: number | null;
  readonly reasoning: boolean | null;
  readonly score: number;
  readonly tier: 1 | 2;
  readonly synced: boolean;
}

interface FleetPiNvidiaCount {
  readonly host: string;
  readonly count: number | null;
  readonly error: string | null;
}

export interface NvidiaStatusOptions {
  readonly localOnly?: boolean;
}

function isNonChatUtilityModel(id: string): boolean {
  return NON_CHAT_UTILITY_RE.test(id);
}

function largestParamBillions(text: string): number {
  let maxB = 0;
  PARAM_SIZE_RE.lastIndex = 0;
  for (const match of text.matchAll(PARAM_SIZE_RE)) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > maxB) {
      maxB = parsed;
    }
  }
  return maxB;
}

function scoreAndClassifyModel(
  id: string,
  meta: PiNvidiaModelMeta | undefined,
): { readonly score: number; readonly tier: 1 | 2 } {
  const normalized = `${id} ${meta?.name ?? ""}`.toLowerCase();
  const paramB = largestParamBillions(normalized);
  const isFastVariant = FAST_VARIANT_RE.test(normalized);

  let baseScore = 45;
  if (ULTRA_TIER_RE.test(normalized) || paramB >= 400) {
    baseScore = 100;
  } else if (HEAVY_TIER_RE.test(normalized) || paramB >= 100) {
    baseScore = 80;
    if (
      /(?:^|[-_/])k3(?:\.\d+)?(?:$|[-_/])/i.test(normalized) &&
      /(?:^|[-_/])pro(?:$|[-_/])/i.test(normalized)
    ) {
      baseScore += 5;
    }
  } else if (MID_TIER_RE.test(normalized) || paramB >= 30) {
    baseScore = 55;
  } else if (isFastVariant || (paramB > 0 && paramB < 30)) {
    baseScore = 30;
  }

  let score = baseScore;
  if (isFastVariant && baseScore > 30) {
    score -= 15;
  }
  if (BOLT_TINY_RE.test(normalized)) {
    score -= 5;
  }

  if (paramB >= 400) {
    score += 12;
  } else if (paramB >= 100) {
    score += 8;
  } else if (paramB >= 30) {
    score += 4;
  } else if (paramB >= 12) {
    score += 2;
  }

  if (meta?.reasoning === true || REASONING_NAME_RE.test(normalized)) {
    score += 10;
  }

  const contextWindow = meta?.contextWindow ?? null;
  if (contextWindow !== null) {
    if (contextWindow >= 900_000) {
      score += 8;
    } else if (contextWindow >= 250_000) {
      score += 4;
    } else if (contextWindow >= 120_000) {
      score += 2;
    }
  }

  const tier: 1 | 2 = !isFastVariant && score >= 60 ? 1 : 2;
  return { score, tier };
}

function formatContextWindow(tokens: number | null): string {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) {
    return "-";
  }
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

/**
 * Fetches the public NVIDIA NIM model listing (zero auth required; never reads or sends secrets).
 */
async function fetchLiveNvidiaCatalog(): Promise<{
  readonly totalRaw: number;
  readonly filteredUtility: number;
  readonly chatModelIds: ReadonlyArray<string>;
}> {
  const response = await fetch(NVIDIA_MODELS_URL, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`NVIDIA NIM catalog request failed with HTTP ${response.status}.`);
  }
  const body: unknown = await response.json();
  if (!record(body) || !Array.isArray(body.data)) {
    throw new Error("NVIDIA NIM catalog returned an unexpected JSON shape.");
  }
  const seen = new Set<string>();
  const chatModelIds: Array<string> = [];
  let totalRaw = 0;
  let filteredUtility = 0;
  for (const entry of body.data) {
    if (!record(entry) || typeof entry.id !== "string") continue;
    const id = entry.id.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    totalRaw += 1;
    if (isNonChatUtilityModel(id)) {
      filteredUtility += 1;
      continue;
    }
    chatModelIds.push(id);
  }
  return { totalRaw, filteredUtility, chatModelIds };
}

/**
 * Reads only non-secret model metadata (`id`, `name`, `contextWindow`, `reasoning`) from
 * `~/.pi/agent/models-store.json` under the `nvidia` provider key. Never reads headers or keys.
 */
async function readLocalPiNvidiaCatalog(): Promise<{
  readonly exists: boolean;
  readonly path: string;
  readonly models: ReadonlyMap<string, PiNvidiaModelMeta>;
  readonly error: string | null;
}> {
  const storePath = NodePath.join(NodeOS.homedir(), ".pi", "agent", "models-store.json");
  const models = new Map<string, PiNvidiaModelMeta>();
  let rawText: string;
  try {
    rawText = await NodeFSP.readFile(storePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, path: storePath, models, error: null };
    }
    return {
      exists: false,
      path: storePath,
      models,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    const nvidiaEntry = record(parsed) ? parsed.nvidia : undefined;
    const list = record(nvidiaEntry) && Array.isArray(nvidiaEntry.models) ? nvidiaEntry.models : [];
    for (const item of list) {
      if (!record(item) || typeof item.id !== "string") continue;
      const id = item.id.trim();
      if (id.length === 0) continue;
      const name =
        typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : null;
      const contextWindow =
        typeof item.contextWindow === "number" &&
        Number.isFinite(item.contextWindow) &&
        item.contextWindow > 0
          ? Math.round(item.contextWindow)
          : null;
      const reasoning = typeof item.reasoning === "boolean" ? item.reasoning : null;
      models.set(id, { id, name, contextWindow, reasoning });
    }
    return { exists: true, path: storePath, models, error: null };
  } catch (error) {
    return {
      exists: true,
      path: storePath,
      models,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const REMOTE_PI_NVIDIA_COUNT_SCRIPT = `
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const storePath = path.join(os.homedir(), ".pi", "agent", "models-store.json");
if (!fs.existsSync(storePath)) {
  console.log(JSON.stringify({ count: null, missing: true }));
} else {
  const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
  const models = parsed && typeof parsed === "object" && parsed.nvidia && Array.isArray(parsed.nvidia.models)
    ? parsed.nvidia.models
    : [];
  console.log(JSON.stringify({ count: models.length, missing: false }));
}
`;

function remoteCountArgs(host: Host): string[] {
  const argv = [...host.node, "--input-type=module", "-"];
  let command: string;
  if (host.os === "win32") {
    const env = Object.entries(host.env)
      .map(([key, value]) => `$env:${key}=${psQuote(value)}`)
      .join("\n");
    const script = `${env}\n& ${argv.map(psQuote).join(" ")}\nexit $LASTEXITCODE`;
    command = ["powershell.exe", ...powershellArgs(script)].join(" ");
  } else {
    const env = Object.entries(host.env).map(([key, value]) => shellQuote(`${key}=${value}`));
    command = ["env", ...env, ...argv.map(shellQuote)].join(" ");
    if (host.loginShell) {
      command = `bash -lc ${shellQuote(command)}`;
    }
  }
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=1",
    ...sshControlMasterArgs(),
    host.ssh,
    command,
  ];
}

function probeHostPiNvidiaCount(name: string, host: Host): Promise<FleetPiNvidiaCount> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn("ssh", remoteCountArgs(host), {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: FLEET_PROBE_TIMEOUT_MS,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      resolve({ host: name, count: null, error: error.message });
    });
    child.on("close", (code) => {
      if (code !== 0) {
        const detail = stderr.trim().split(/\r?\n/)[0] || `ssh exit ${code ?? "?"}`;
        resolve({ host: name, count: null, error: detail });
        return;
      }
      try {
        const line = stdout.trim().split(/\r?\n/).at(-1) ?? "";
        const parsed: unknown = JSON.parse(line);
        if (record(parsed) && typeof parsed.count === "number") {
          resolve({ host: name, count: parsed.count, error: null });
        } else if (record(parsed) && parsed.missing === true) {
          resolve({ host: name, count: null, error: "models-store.json missing" });
        } else {
          resolve({ host: name, count: null, error: "unexpected response" });
        }
      } catch {
        resolve({ host: name, count: null, error: "unparseable response" });
      }
    });
    child.stdin.end(REMOTE_PI_NVIDIA_COUNT_SCRIPT);
  });
}

function formatTierTable(models: ReadonlyArray<RankedLiveNvidiaModel>): string[] {
  if (models.length === 0) {
    return ["  (none)"];
  }
  const idWidth = Math.max(24, ...models.map((entry) => entry.id.length));
  const nameWidth = Math.max(12, ...models.map((entry) => (entry.name ?? "-").length));
  const lines = [
    `  ${"Score".padEnd(6)} ${"Model ID".padEnd(idWidth)}  ${"Name".padEnd(nameWidth)}  ${"Ctx".padEnd(6)}  ${"Reason".padEnd(7)}  Sync`,
    `  ${"-".repeat(6)} ${"-".repeat(idWidth)}  ${"-".repeat(nameWidth)}  ${"-".repeat(6)}  ${"-".repeat(7)}  ----------`,
  ];
  for (const entry of models) {
    const scoreText = String(entry.score).padEnd(6);
    const idText = entry.id.padEnd(idWidth);
    const nameText = (entry.name ?? "-").padEnd(nameWidth);
    const ctxText = formatContextWindow(entry.contextWindow).padEnd(6);
    const reasoningText = (
      entry.reasoning === true ? "yes" : entry.reasoning === false ? "no" : "-"
    ).padEnd(7);
    const syncText = entry.synced ? "synced" : "new on NIM";
    lines.push(`  ${scoreText} ${idText}  ${nameText}  ${ctxText}  ${reasoningText}  ${syncText}`);
  }
  return lines;
}

/**
 * Fetches live NVIDIA NIM coding/reasoning models, compares them against local Pi's
 * `models-store.json` (and optionally configured fleet hosts), and prints a dynamic tier ranking.
 */
export async function nvidiaStatus(
  hosts?: Record<string, Host>,
  options?: NvidiaStatusOptions,
): Promise<number> {
  const localOnly = options?.localOnly === true;
  const hostEntries = !localOnly && hosts !== undefined ? Object.entries(hosts) : [];

  const [liveResult, localCatalog, fleetCounts] = await Promise.all([
    fetchLiveNvidiaCatalog().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
    readLocalPiNvidiaCatalog(),
    Promise.all(hostEntries.map(([name, host]) => probeHostPiNvidiaCount(name, host))),
  ]);

  if (!liveResult.ok) {
    console.error(`NVIDIA NIM status error: ${liveResult.error}`);
    return 1;
  }

  const live = liveResult.value;
  const liveSet = new Set(live.chatModelIds);
  const syncedChatIds = [...localCatalog.models.keys()].filter((id) => !isNonChatUtilityModel(id));
  const newlyAdded = live.chatModelIds.filter((id) => !localCatalog.models.has(id)).sort();
  const retired = syncedChatIds.filter((id) => !liveSet.has(id)).sort();

  const ranked: Array<RankedLiveNvidiaModel> = live.chatModelIds.map((id) => {
    const meta = localCatalog.models.get(id);
    const { score, tier } = scoreAndClassifyModel(id, meta);
    return {
      id,
      name: meta?.name ?? null,
      contextWindow: meta?.contextWindow ?? null,
      reasoning: meta?.reasoning ?? null,
      score,
      tier,
      synced: meta !== undefined,
    };
  });
  ranked.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    return left.id.localeCompare(right.id);
  });

  const tier1 = ranked.filter((entry) => entry.tier === 1);
  const tier2 = ranked.filter((entry) => entry.tier === 2);

  console.log("NVIDIA NIM Live Catalog Status");
  console.log(
    `  Live NIM API:     ${live.chatModelIds.length} coding/reasoning models (${live.totalRaw} total, ${live.filteredUtility} non-chat utility filtered)`,
  );
  if (localCatalog.error !== null) {
    console.log(`  Local Pi catalog: error reading ${localCatalog.path} (${localCatalog.error})`);
  } else if (!localCatalog.exists) {
    console.log(`  Local Pi catalog: absent (${localCatalog.path})`);
  } else {
    console.log(
      `  Local Pi catalog: ${localCatalog.models.size} nvidia models synced (${syncedChatIds.length} coding/reasoning)`,
    );
  }

  if (fleetCounts.length > 0) {
    const summary = fleetCounts
      .map((item) =>
        item.count !== null
          ? `${item.host}: ${item.count}`
          : `${item.host}: ${item.error ?? "unavailable"}`,
      )
      .join(" | ");
    console.log(`  Fleet Pi counts:  ${summary}`);
  }

  console.log(
    `  Catalog diff:     +${newlyAdded.length} new on NIM, -${retired.length} retired from NIM`,
  );
  if (newlyAdded.length > 0) {
    console.log(`  Newly added:      ${newlyAdded.join(", ")}`);
  }
  if (retired.length > 0) {
    console.log(`  Retired / stale:  ${retired.join(", ")}`);
  }

  console.log("");
  console.log(`Tier 1 — Flagship Coding & Heavy Reasoning (${tier1.length})`);
  for (const line of formatTierTable(tier1)) {
    console.log(line);
  }

  console.log("");
  console.log(`Tier 2 — Fast / High-Throughput Backup (${tier2.length})`);
  for (const line of formatTierTable(tier2)) {
    console.log(line);
  }

  return 0;
}
