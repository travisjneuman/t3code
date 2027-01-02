// Fork add-on: fleet resource health diagnostics (`doctor --resources`) and safe offline SQLite
// compaction (`compact <host>`).
// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- tjn-hosts runs as plain Node without an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  record,
  releaseVersion,
  requireState,
  run,
  sshNodeModule,
  type Host,
  type Snapshot,
} from "./remote.ts";

export const RESOURCE_THRESHOLDS = {
  dbBytes: 4 * 1024 ** 3,
  walBytes: 50 * 1024 ** 2,
  freelistBytes: 256 * 1024 ** 2,
  nonIncrementalDbBytes: 256 * 1024 ** 2,
  extents: 200_000,
  freeRamBytes: 2 * 1024 ** 3,
} as const;

export const COMPACT_SQL =
  "PRAGMA synchronous=NORMAL; PRAGMA auto_vacuum=INCREMENTAL; VACUUM; -- + rebuild FTS5 message search indexes; PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;";

// Pure-ASCII SQL mirror of apps/server/src/orchestration-v2/messageSearchIndex.ts so contentless
// FTS5 search indexes stay valid after VACUUM renumbers rowids across sqlite3, python, and node.
const FTS5_BOOTSTRAP_PROMPT =
  "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";
const FTS5_BOOTSTRAP_WS_SQL =
  "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
const FTS5_EXCLUDED_THREAD_SQL = `
  excluded_threads.deleted_at IS NOT NULL
  OR excluded_threads.archived_at IS NOT NULL
  OR (
    json_valid(excluded_threads.payload_json) IS 1
    AND (
      json_extract(excluded_threads.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(excluded_threads.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(excluded_threads.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(excluded_threads.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(excluded_threads.payload_json, '$.handoff.state') IS 'departed'
    )
  )
`;
const FTS5_INDEXED_MESSAGE_CONDITION_SQL = `
  messages.streaming = 0
  AND json_valid(messages.payload_json)
  AND (
    messages.role = 'assistant'
    OR (
      messages.role = 'user'
      AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS excluded_threads
    WHERE excluded_threads.thread_id = messages.thread_id
      AND (${FTS5_EXCLUDED_THREAD_SQL})
  )
  AND CASE
    WHEN NOT json_valid(messages.payload_json) THEN NULL
    WHEN substr(json_extract(messages.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(messages.payload_json, '$.text'), 12), ${FTS5_BOOTSTRAP_WS_SQL})
    ELSE json_extract(messages.payload_json, '$.text')
  END COLLATE BINARY <> '${FTS5_BOOTSTRAP_PROMPT.replaceAll("'", "''")}'
`;
const FTS5_SCHEMA_PROBE_SQL = `
  SELECT
    EXISTS(SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search') AS has_search,
    EXISTS(SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_cjk_search') AS has_cjk,
    EXISTS(SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages') WHERE name = 'search_text') AS has_search_text
`.trim();

export interface DbTableBreakdownEntry {
  readonly name: string;
  readonly bytes: number;
  readonly indexBytes: number;
  readonly unusedBytes: number;
  readonly rows: number | null;
}

export interface DbBreakdownReport {
  readonly dbPath: string;
  readonly dbExists: boolean;
  readonly dbBytes: number;
  readonly walBytes: number;
  readonly freelistBytes: number;
  readonly method: "dbstat" | "column-length" | "absent";
  readonly tables: readonly DbTableBreakdownEntry[];
  readonly error: string | null;
}

export interface DbBreakdownRow {
  readonly name: string;
  readonly osLabel: string;
  readonly report: DbBreakdownReport | null;
  readonly error: string | null;
}

export interface HostResourceReport {
  readonly hostname: string;
  readonly platform: string;
  readonly cpuCores: number;
  readonly load1m: number | null;
  readonly cpuPercent: number | null;
  readonly t3ServerPid: number | null;
  readonly t3ServerRssMb: number | null;
  readonly totalRamBytes: number;
  readonly freeRamBytes: number;
  readonly dbExists: boolean;
  readonly dbBytes: number;
  readonly walBytes: number;
  readonly autoVacuum: 0 | 1 | 2 | null;
  readonly freelistBytes: number | null;
  readonly extents: number | null;
  readonly coldArchiveBytes: number;
  readonly coldArchiveExists: boolean;
  readonly activeAgentProcesses: number;
}

export interface ResourceRow {
  readonly name: string;
  readonly osLabel: string;
  readonly report: HostResourceReport | null;
  readonly error: string | null;
}

export interface CompactPreflight {
  readonly dbPath: string;
  readonly dbBytes: number;
  readonly walBytes: number;
  readonly totalDbBytes: number;
  readonly freeDiskBytes: number;
  readonly requiredDiskBytes: number;
  readonly extents: number | null;
  readonly sqliteVersion: string;
  readonly activeRuns: number;
}

export interface CompactResult {
  readonly dbPath: string;
  readonly skippedBusy?: boolean;
  readonly activeRuns?: number;
  readonly preSnapshotPath?: string | null;
  readonly preSnapshotBytes?: number | null;
  readonly before: {
    readonly dbBytes: number;
    readonly walBytes: number;
    readonly totalDbBytes: number;
    readonly extents: number | null;
  };
  readonly after: {
    readonly dbBytes: number;
    readonly walBytes: number;
    readonly totalDbBytes: number;
    readonly extents: number | null;
  };
  readonly oldPid: number;
  readonly newPid: number;
  readonly durationMs: number;
}

const AGENT_BINARIES = new Set([
  "agy",
  "claude",
  "codex",
  "opencode",
  "hermes",
  "pi",
  "grok",
  "copilot",
  "openbot",
  "antigravity",
]);

const INTERPRETER_BINARIES = new Set(["node", "bun", "python", "python3", "uv", "deno"]);

const AGENT_ARG_PATTERN =
  /(?:^|[\s/\\])(?:@openai\/codex|@anthropic-ai\/claude-code|claude-code|opencode|hermes-agent|pi-coding-agent|openbot|github-copilot|copilot-cli)(?:[\s/\\.]|$)/i;

const SELF_IGNORE_PATTERN =
  /tjn-hosts\.ts|resources\.ts|server-runtime\.json|--input-type=module-typescript/i;

function isAgentProcess(comm: string, args: string): boolean {
  if (SELF_IGNORE_PATTERN.test(args)) return false;
  const base = NodePath.basename(comm.trim().replace(/^-/, ""))
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (AGENT_BINARIES.has(base)) return true;
  if (INTERPRETER_BINARIES.has(base) && AGENT_ARG_PATTERN.test(args)) return true;
  return false;
}

function readLocalFreeRamBytes(): number {
  if (process.platform === "darwin") {
    const res = NodeChildProcess.spawnSync("vm_stat", [], { encoding: "utf8", timeout: 4000 });
    if (res.status === 0) {
      const pageMatch = /page size of (\d+) bytes/i.exec(res.stdout);
      const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
      const pages = (label: string) => {
        const match = new RegExp(`${label}:\\s+(\\d+)\\.`, "i").exec(res.stdout);
        return match ? Number(match[1]) : 0;
      };
      const availPages =
        pages("Pages free") +
        pages("Pages inactive") +
        pages("Pages speculative") +
        pages("Pages purgeable");
      if (availPages > 0) return availPages * pageSize;
    }
  }
  return NodeOS.freemem();
}

function directoryBytes(rootDir: string): { exists: boolean; bytes: number } {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(rootDir);
  } catch {
    return { exists: false, bytes: 0 };
  }
  if (stat.isSymbolicLink()) return { exists: false, bytes: 0 };
  if (stat.isFile()) return { exists: true, bytes: stat.size };
  if (!stat.isDirectory()) return { exists: false, bytes: 0 };
  let bytes = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = NodePath.join(current, entry.name);
      if (entry.isFile()) {
        try {
          bytes += NodeFS.lstatSync(full).size;
        } catch {
          // Ignore transient files.
        }
      } else if (entry.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return { exists: true, bytes };
}

function readRuntimePid(t3Home: string): number | null {
  try {
    const raw = NodeFS.readFileSync(
      NodePath.join(t3Home, "userdata", "server-runtime.json"),
      "utf8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (record(parsed) && typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid)) {
      return parsed.pid > 0 ? parsed.pid : null;
    }
  } catch {
    // No active server-runtime.json.
  }
  return null;
}

function readLocalSqliteMeta(dbPath: string): {
  readonly autoVacuum: 0 | 1 | 2 | null;
  readonly freelistBytes: number | null;
} {
  try {
    const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    try {
      const avRow = db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum?: unknown } | undefined;
      const psRow = db.prepare("PRAGMA page_size").get() as { page_size?: unknown } | undefined;
      const flRow = db.prepare("PRAGMA freelist_count").get() as
        | { freelist_count?: unknown }
        | undefined;
      const rawAv = avRow === undefined ? null : Number(avRow.auto_vacuum);
      const autoVacuum: 0 | 1 | 2 | null = rawAv === 0 || rawAv === 1 || rawAv === 2 ? rawAv : null;
      const pageSize = psRow === undefined ? Number.NaN : Number(psRow.page_size);
      const freelistCount = flRow === undefined ? Number.NaN : Number(flRow.freelist_count);
      const freelistBytes =
        Number.isFinite(pageSize) &&
        pageSize > 0 &&
        Number.isFinite(freelistCount) &&
        freelistCount >= 0
          ? pageSize * freelistCount
          : null;
      return { autoVacuum, freelistBytes };
    } finally {
      db.close();
    }
  } catch {
    return { autoVacuum: null, freelistBytes: null };
  }
}

export function probeLocalResources(
  t3Home = NodePath.join(NodeOS.homedir(), ".t3"),
): HostResourceReport {
  const pid = readRuntimePid(t3Home);
  let t3ServerRssMb: number | null = null;
  if (pid !== null) {
    const ps = NodeChildProcess.spawnSync("ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 4000,
    });
    if (ps.status === 0) {
      const kb = Number.parseInt(ps.stdout.trim(), 10);
      if (Number.isFinite(kb) && kb > 0) t3ServerRssMb = kb / 1024;
    }
  }

  const dbPath = NodePath.join(t3Home, "userdata", "statev2.sqlite");
  const walPath = `${dbPath}-wal`;
  let dbExists = false;
  let dbBytes = 0;
  let walBytes = 0;
  try {
    dbBytes = NodeFS.statSync(dbPath).size;
    dbExists = true;
  } catch {
    // Absent DB.
  }
  try {
    walBytes = NodeFS.statSync(walPath).size;
  } catch {
    // Absent WAL.
  }
  const sqliteMeta = dbExists
    ? readLocalSqliteMeta(dbPath)
    : { autoVacuum: null, freelistBytes: null };

  let coldArchiveExists = false;
  let coldArchiveBytes = 0;
  for (const candidate of [
    NodePath.join(t3Home, "userdata", "cold-archive"),
    NodePath.join(t3Home, "cold-archive"),
  ]) {
    const info = directoryBytes(candidate);
    if (info.exists) {
      coldArchiveExists = true;
      coldArchiveBytes += info.bytes;
    }
  }

  let activeAgentProcesses = 0;
  const procs = NodeChildProcess.spawnSync("ps", ["-eo", "pid=,comm=,args="], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (procs.status === 0) {
    for (const line of procs.stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(line);
      if (!match) continue;
      const procPid = Number.parseInt(match[1]!, 10);
      if (procPid === process.pid || procPid === process.ppid) continue;
      if (isAgentProcess(match[2]!, match[3] ?? "")) {
        activeAgentProcesses += 1;
      }
    }
  }

  return {
    hostname: NodeOS.hostname().replace(/\.local$/i, ""),
    platform: process.platform,
    cpuCores: NodeOS.cpus().length,
    load1m: NodeOS.loadavg()[0] ?? null,
    cpuPercent: null,
    t3ServerPid: pid,
    t3ServerRssMb,
    totalRamBytes: NodeOS.totalmem(),
    freeRamBytes: readLocalFreeRamBytes(),
    dbExists,
    dbBytes,
    walBytes,
    autoVacuum: sqliteMeta.autoVacuum,
    freelistBytes: sqliteMeta.freelistBytes,
    extents: null,
    coldArchiveBytes,
    coldArchiveExists,
    activeAgentProcesses,
  };
}

// Self-contained read-only probe executed over SSH on each fleet host.
const RESOURCE_PROBE_SOURCE = `
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const AGENT_BINARIES = new Set([
  "agy",
  "claude",
  "codex",
  "opencode",
  "hermes",
  "pi",
  "grok",
  "copilot",
  "openbot",
  "antigravity",
]);
const INTERPRETER_BINARIES = new Set(["node", "bun", "python", "python3", "uv", "deno"]);
const AGENT_ARG_PATTERN =
  /(?:^|[\\s/\\\\])(?:@openai\\/codex|@anthropic-ai\\/claude-code|claude-code|opencode|hermes-agent|pi-coding-agent|openbot|github-copilot|copilot-cli)(?:[\\s/\\\\.]|$)/i;
const SELF_IGNORE_PATTERN =
  /tjn-hosts\\.ts|resources\\.ts|server-runtime\\.json|--input-type=module-typescript/i;

function isAgentProcess(comm, args) {
  if (SELF_IGNORE_PATTERN.test(args)) return false;
  const base = NodePath.basename(String(comm || "").trim().replace(/^-/, ""))
    .toLowerCase()
    .replace(/\\.exe$/, "");
  if (AGENT_BINARIES.has(base)) return true;
  if (INTERPRETER_BINARIES.has(base) && AGENT_ARG_PATTERN.test(args)) return true;
  return false;
}

function readRuntimePid(t3Home) {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(t3Home, "userdata", "server-runtime.json"), "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed?.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
      ? parsed.pid
      : null;
  } catch {
    return null;
  }
}

function directoryBytes(rootDir) {
  let stat;
  try {
    stat = NodeFS.lstatSync(rootDir);
  } catch {
    return { exists: false, bytes: 0 };
  }
  if (stat.isSymbolicLink()) return { exists: false, bytes: 0 };
  if (stat.isFile()) return { exists: true, bytes: stat.size };
  if (!stat.isDirectory()) return { exists: false, bytes: 0 };
  let bytes = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = NodePath.join(current, entry.name);
      if (entry.isFile()) {
        try {
          bytes += NodeFS.lstatSync(full).size;
        } catch {}
      } else if (entry.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return { exists: true, bytes };
}

function readLinuxFreeRamBytes() {
  try {
    const info = NodeFS.readFileSync("/proc/meminfo", "utf8");
    const match = /^MemAvailable:\\s+(\\d+)\\s+kB$/m.exec(info);
    if (match) return Number(match[1]) * 1024;
  } catch {}
  return NodeOS.freemem();
}

function readLinuxExtents(dbPath) {
  for (const bin of ["filefrag", "/usr/sbin/filefrag", "/sbin/filefrag"]) {
    const res = NodeChildProcess.spawnSync(bin, [dbPath], { encoding: "utf8", timeout: 10000 });
    if (res.status === 0) {
      const match = /(\\d+)\\s+extents?\\s+found/i.exec(res.stdout);
      if (match) return Number.parseInt(match[1], 10);
    }
  }
  return null;
}

function readLinuxRssMb(pid) {
  if (pid === null) return null;
  try {
    const status = NodeFS.readFileSync(\`/proc/\${pid}/status\`, "utf8");
    const match = /^VmRSS:\\s+(\\d+)\\s+kB$/m.exec(status);
    if (match) return Number(match[1]) / 1024;
  } catch {}
  const ps = NodeChildProcess.spawnSync("ps", ["-o", "rss=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 4000,
  });
  if (ps.status === 0) {
    const kb = Number.parseInt(ps.stdout.trim(), 10);
    if (Number.isFinite(kb) && kb > 0) return kb / 1024;
  }
  return null;
}

function countPosixAgents() {
  let count = 0;
  const res = NodeChildProcess.spawnSync("ps", ["-eo", "pid=,comm=,args="], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (res.status !== 0) return 0;
  for (const line of res.stdout.split(/\\r?\\n/)) {
    const match = /^\\s*(\\d+)\\s+(\\S+)\\s*(.*)$/.exec(line);
    if (!match) continue;
    const procPid = Number.parseInt(match[1], 10);
    if (procPid === process.pid || procPid === process.ppid) continue;
    if (isAgentProcess(match[2], match[3] || "")) count += 1;
  }
  return count;
}

function probeWindowsDynamic(pid) {
  const pidExpr = pid === null ? "$null" : String(pid);
  const psScript = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$ProgressPreference='SilentlyContinue'",
    "$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average",
    \`$targetPid = \${pidExpr}\`,
    "$rss = $null",
    "if ($targetPid) { $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue; if ($p) { $rss = [math]::Round($p.WorkingSet64 / 1MB, 2) } }",
    "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(agy|claude|codex|opencode|hermes|pi|grok|copilot|openbot|antigravity|node|bun|python|python3|uv|deno)(\\\\.exe)?$' } | ForEach-Object { @{ pid = [int]$_.ProcessId; name = [string]$_.Name; cmd = [string]$_.CommandLine } }",
    "@{ cpu = $cpu; rssMb = $rss; procs = @($procs) } | ConvertTo-Json -Compress -Depth 4",
  ].join("\\n");
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(psScript, "utf16le").toString("base64"),
  ];
  const res = NodeChildProcess.spawnSync("powershell.exe", args, {
    encoding: "utf8",
    timeout: 12000,
  });
  if (res.status !== 0 || !res.stdout.trim()) {
    return { cpuPercent: null, rssMb: null, agents: 0 };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim());
    const cpuPercent = typeof parsed.cpu === "number" && Number.isFinite(parsed.cpu) ? parsed.cpu : null;
    const rssMb = typeof parsed.rssMb === "number" && Number.isFinite(parsed.rssMb) ? parsed.rssMb : null;
    const list = Array.isArray(parsed.procs) ? parsed.procs : [];
    let agents = 0;
    for (const item of list) {
      if (!item || item.pid === process.pid || item.pid === process.ppid) continue;
      if (isAgentProcess(item.name || "", item.cmd || "")) agents += 1;
    }
    return { cpuPercent, rssMb, agents };
  } catch {
    return { cpuPercent: null, rssMb: null, agents: 0 };
  }
}

async function readSqliteMeta(dbPath) {
  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    try {
      const avRow = db.prepare("PRAGMA auto_vacuum").get();
      const psRow = db.prepare("PRAGMA page_size").get();
      const flRow = db.prepare("PRAGMA freelist_count").get();
      const rawAv = avRow === undefined ? null : Number(avRow.auto_vacuum);
      const autoVacuum = rawAv === 0 || rawAv === 1 || rawAv === 2 ? rawAv : null;
      const pageSize = psRow === undefined ? Number.NaN : Number(psRow.page_size);
      const freelistCount = flRow === undefined ? Number.NaN : Number(flRow.freelist_count);
      const freelistBytes =
        Number.isFinite(pageSize) &&
        pageSize > 0 &&
        Number.isFinite(freelistCount) &&
        freelistCount >= 0
          ? pageSize * freelistCount
          : null;
      return { autoVacuum, freelistBytes };
    } finally {
      db.close();
    }
  } catch {
    return { autoVacuum: null, freelistBytes: null };
  }
}

try {
  const payload = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
  const t3Home = payload.t3Home;
  const pid = readRuntimePid(t3Home);
  const dbPath = NodePath.join(t3Home, "userdata", "statev2.sqlite");
  const walPath = \`\${dbPath}-wal\`;
  let dbExists = false;
  let dbBytes = 0;
  let walBytes = 0;
  try {
    dbBytes = NodeFS.statSync(dbPath).size;
    dbExists = true;
  } catch {}
  try {
    walBytes = NodeFS.statSync(walPath).size;
  } catch {}
  const sqliteMeta = dbExists
    ? await readSqliteMeta(dbPath)
    : { autoVacuum: null, freelistBytes: null };

  let coldArchiveExists = false;
  let coldArchiveBytes = 0;
  for (const candidate of [
    NodePath.join(t3Home, "userdata", "cold-archive"),
    NodePath.join(t3Home, "cold-archive"),
  ]) {
    const info = directoryBytes(candidate);
    if (info.exists) {
      coldArchiveExists = true;
      coldArchiveBytes += info.bytes;
    }
  }

  let load1m = null;
  let cpuPercent = null;
  let t3ServerRssMb = null;
  let freeRamBytes = NodeOS.freemem();
  let extents = null;
  let activeAgentProcesses = 0;

  if (process.platform === "win32") {
    const win = probeWindowsDynamic(pid);
    cpuPercent = win.cpuPercent;
    t3ServerRssMb = win.rssMb;
    activeAgentProcesses = win.agents;
  } else {
    load1m = NodeOS.loadavg()[0] ?? null;
    freeRamBytes = readLinuxFreeRamBytes();
    t3ServerRssMb = readLinuxRssMb(pid);
    extents = dbExists ? readLinuxExtents(dbPath) : null;
    activeAgentProcesses = countPosixAgents();
  }

  console.log(
    JSON.stringify({
      hostname: NodeOS.hostname(),
      platform: process.platform,
      cpuCores: NodeOS.cpus().length,
      load1m,
      cpuPercent,
      t3ServerPid: pid,
      t3ServerRssMb,
      totalRamBytes: NodeOS.totalmem(),
      freeRamBytes,
      dbExists,
      dbBytes,
      walBytes,
      autoVacuum: sqliteMeta.autoVacuum,
      freelistBytes: sqliteMeta.freelistBytes,
      extents,
      coldArchiveBytes,
      coldArchiveExists,
      activeAgentProcesses,
    }),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`;

export async function probeHostResources(host: Host): Promise<HostResourceReport> {
  const output = await sshNodeModule(host, RESOURCE_PROBE_SOURCE, { t3Home: host.t3Home });
  const parsed: unknown = JSON.parse(output);
  requireState(
    record(parsed) &&
      typeof parsed.cpuCores === "number" &&
      typeof parsed.totalRamBytes === "number" &&
      typeof parsed.freeRamBytes === "number" &&
      typeof parsed.dbBytes === "number",
    "Invalid host resource probe response.",
  );
  return {
    ...(parsed as unknown as HostResourceReport),
    autoVacuum:
      parsed.autoVacuum === 0 || parsed.autoVacuum === 1 || parsed.autoVacuum === 2
        ? parsed.autoVacuum
        : null,
    freelistBytes:
      typeof parsed.freelistBytes === "number" && Number.isFinite(parsed.freelistBytes)
        ? parsed.freelistBytes
        : null,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function formatGb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function formatExtents(extents: number | null): string {
  if (extents === null) return "n/a";
  if (extents >= 1_000_000) return `${(extents / 1_000_000).toFixed(2)}M`;
  if (extents >= 1_000) return `${(extents / 1_000).toFixed(1)}k`;
  return String(extents);
}

interface DbCompactionIssue {
  readonly flag: string;
  readonly reason: string;
}

function evaluateDbCompactionIssues(report: HostResourceReport): DbCompactionIssue[] {
  if (!report.dbExists) return [];
  const issues: DbCompactionIssue[] = [];
  if (report.walBytes >= RESOURCE_THRESHOLDS.walBytes) {
    issues.push({
      flag: "WAL>=50MB",
      reason: `WAL is ${formatBytes(report.walBytes)} (>= 50 MB)`,
    });
  }
  if (report.freelistBytes !== null && report.freelistBytes >= RESOURCE_THRESHOLDS.freelistBytes) {
    issues.push({
      flag: "FREELIST>=256MB",
      reason: `freelist has ${formatBytes(report.freelistBytes)} reclaimable (>= 256 MB)`,
    });
  }
  if (
    report.autoVacuum !== null &&
    report.autoVacuum !== 2 &&
    report.dbBytes >= RESOURCE_THRESHOLDS.nonIncrementalDbBytes
  ) {
    const mode = report.autoVacuum === 0 ? "NONE" : "FULL";
    issues.push({
      flag: "AUTO_VACUUM!=INC",
      reason: `auto_vacuum=${mode} on ${formatBytes(report.dbBytes)} DB (expected INCREMENTAL)`,
    });
  }
  if (
    report.autoVacuum === null &&
    report.freelistBytes === null &&
    report.dbBytes > RESOURCE_THRESHOLDS.dbBytes
  ) {
    issues.push({
      flag: `DB>${formatGb(RESOURCE_THRESHOLDS.dbBytes).replace(".0 ", "")}`,
      reason: `statev2.sqlite is ${formatBytes(report.dbBytes)} (> 4 GB; pragma probe unavailable)`,
    });
  }
  return issues;
}

export function evaluateFlags(report: HostResourceReport): string[] {
  const flags = evaluateDbCompactionIssues(report).map((issue) => issue.flag);
  if (report.extents !== null && report.extents > RESOURCE_THRESHOLDS.extents) {
    flags.push("EXT>200k");
  }
  if (report.freeRamBytes < RESOURCE_THRESHOLDS.freeRamBytes) {
    flags.push("RAM<2GB");
  }
  return flags;
}

function useAnsiColor(): boolean {
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}

const ANSI_YELLOW = "\x1b[33m";
const ANSI_RED = "\x1b[31m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_RESET = "\x1b[0m";

export function formatResourcesTable(rows: readonly ResourceRow[]): string {
  const color = useAnsiColor();
  const headers = [
    "Host",
    "OS",
    "Cores",
    "Load / CPU",
    "T3 RSS",
    "RAM (free/tot)",
    "DB + WAL",
    "Extents",
    "Archive",
    "Agents",
    "Health",
  ];

  interface RenderedRow {
    readonly cells: string[];
    readonly severity: "ok" | "warn" | "error";
    readonly alerts: string[];
  }

  const rendered: RenderedRow[] = rows.map((row) => {
    if (row.report === null) {
      return {
        cells: [
          row.name,
          row.osLabel,
          "-",
          "-",
          "-",
          "-",
          "-",
          "-",
          "-",
          "-",
          `ERR (${row.error ?? "unreachable"})`,
        ],
        severity: "error",
        alerts: [`${row.name}: unreachable / probe failed (${row.error ?? "unknown error"})`],
      };
    }
    const r = row.report;
    const totalDb = r.dbBytes + r.walBytes;
    const dbText = !r.dbExists
      ? "absent"
      : r.walBytes >= 1024 ** 2
        ? `${formatBytes(totalDb)} (+${formatBytes(r.walBytes)})`
        : formatBytes(totalDb);
    const loadText =
      r.load1m !== null
        ? r.load1m.toFixed(2)
        : r.cpuPercent !== null
          ? `${Math.round(r.cpuPercent)}%`
          : "-";
    const rssText = r.t3ServerRssMb !== null ? `${Math.round(r.t3ServerRssMb)} MB` : "-";
    const ramText = `${formatGb(r.freeRamBytes)} / ${formatGb(r.totalRamBytes)}`;
    const archiveText = r.coldArchiveExists ? formatBytes(r.coldArchiveBytes) : "-";
    const dbIssues = evaluateDbCompactionIssues(r);
    const flags = evaluateFlags(r);
    const alerts: string[] = [];
    if (dbIssues.length > 0) {
      alerts.push(
        `${row.name}: statev2.sqlite compaction recommended (${dbIssues.map((issue) => issue.reason).join("; ")}) - consider \`node scripts/tjn-hosts.ts compact ${row.name} --confirm-idle\``,
      );
    }
    if (r.extents !== null && r.extents > RESOURCE_THRESHOLDS.extents) {
      alerts.push(
        `${row.name}: statev2.sqlite has ${r.extents.toLocaleString("en-US")} btrfs extents (> 200k) - offline VACUUM recommended`,
      );
    }
    if (r.freeRamBytes < RESOURCE_THRESHOLDS.freeRamBytes) {
      alerts.push(
        `${row.name}: free/available RAM is ${formatGb(r.freeRamBytes)} (< 2 GB of ${formatGb(r.totalRamBytes)})`,
      );
    }
    return {
      cells: [
        row.name,
        row.osLabel,
        String(r.cpuCores),
        loadText,
        rssText,
        ramText,
        dbText,
        formatExtents(r.extents),
        archiveText,
        String(r.activeAgentProcesses),
        flags.length === 0 ? "OK" : `WARN: ${flags.join(", ")}`,
      ],
      severity: flags.length === 0 ? "ok" : "warn",
      alerts,
    };
  });

  const rightAligned = new Set([2, 3, 4, 5, 6, 7, 8, 9]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rendered.map((item) => item.cells[index]!.length)),
  );
  const padCell = (value: string, index: number) =>
    rightAligned.has(index) ? value.padStart(widths[index]!) : value.padEnd(widths[index]!);

  const lines: string[] = [];
  const title = "Fleet Resources";
  lines.push("");
  lines.push(color ? `${ANSI_BOLD}${title}${ANSI_RESET}` : title);
  lines.push(headers.map((header, index) => padCell(header, index)).join("  "));
  lines.push(widths.map((width) => "-".repeat(width)).join("  "));

  for (const item of rendered) {
    const line = item.cells.map((cell, index) => padCell(cell, index)).join("  ");
    if (!color) {
      lines.push(line);
    } else if (item.severity === "error") {
      lines.push(`${ANSI_RED}${line}${ANSI_RESET}`);
    } else if (item.severity === "warn") {
      lines.push(`${ANSI_YELLOW}${line}${ANSI_RESET}`);
    } else {
      lines.push(
        item.cells
          .map((cell, index) => {
            const padded = padCell(cell, index);
            return index === headers.length - 1 ? `${ANSI_GREEN}${padded}${ANSI_RESET}` : padded;
          })
          .join("  "),
      );
    }
  }

  const allAlerts = rendered.flatMap((item) => item.alerts);
  if (allAlerts.length > 0) {
    lines.push("");
    lines.push(color ? `${ANSI_YELLOW}${ANSI_BOLD}Alerts:${ANSI_RESET}` : "Alerts:");
    for (const alert of allAlerts) {
      lines.push(`  ! ${alert}`);
    }
  }
  return lines.join("\n");
}

// Self-contained read-only per-table DB breakdown probe (`doctor --db-breakdown`).
const DB_BREAKDOWN_PROBE_SOURCE = `
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const PRIORITY_TABLES = [
  "orchestration_events",
  "orchestration_v2_events",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_messages",
  "projection_thread_messages",
  "orchestration_v2_message_search_data",
  "orchestration_v2_message_cjk_search_data",
  "thread_message_search",
];

function quoteIdent(name) {
  return '"' + String(name).replaceAll('"', '""') + '"';
}

async function probeDb(t3Home) {
  const dbPath = NodePath.join(t3Home, "userdata", "statev2.sqlite");
  let dbBytes = 0;
  let walBytes = 0;
  try {
    dbBytes = NodeFS.statSync(dbPath).size;
  } catch {
    return {
      dbPath,
      dbExists: false,
      dbBytes: 0,
      walBytes: 0,
      freelistBytes: 0,
      method: "absent",
      tables: [],
      error: null,
    };
  }
  try {
    walBytes = NodeFS.statSync(dbPath + "-wal").size;
  } catch {}

  let sqlite;
  try {
    sqlite = await import("node:sqlite");
  } catch (error) {
    return {
      dbPath,
      dbExists: true,
      dbBytes,
      walBytes,
      freelistBytes: 0,
      method: "absent",
      tables: [],
      error: "node:sqlite unavailable: " + (error instanceof Error ? error.message : String(error)),
    };
  }

  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 10000 });
  try {
    const pageSizeRow = db.prepare("PRAGMA page_size").get();
    const freelistRow = db.prepare("PRAGMA freelist_count").get();
    const pageSize = Number(pageSizeRow?.page_size ?? 4096);
    const freelistCount = Number(freelistRow?.freelist_count ?? 0);
    const freelistBytes = pageSize * freelistCount;

    try {
      const rows = db
        .prepare(\`
          SELECT
            COALESCE(
              CASE
                WHEN m.type = 'index' AND m.tbl_name IS NOT NULL THEN m.tbl_name
                ELSE s.name
              END,
              s.name
            ) AS table_name,
            SUM(s.pgsize) AS total_bytes,
            SUM(CASE WHEN m.type = 'index' THEN s.pgsize ELSE 0 END) AS index_bytes,
            SUM(s.unused) AS unused_bytes,
            SUM(CASE WHEN (m.type IS NULL OR m.type = 'table') AND s.pagetype = 'leaf' THEN s.ncell ELSE 0 END) AS row_estimate
          FROM dbstat AS s
          LEFT JOIN sqlite_master AS m ON m.name = s.name
          GROUP BY table_name
          ORDER BY total_bytes DESC
          LIMIT 20
        \`)
        .all();
      return {
        dbPath,
        dbExists: true,
        dbBytes,
        walBytes,
        freelistBytes,
        method: "dbstat",
        tables: rows.map((row) => ({
          name: String(row.table_name),
          bytes: Number(row.total_bytes ?? 0),
          indexBytes: Number(row.index_bytes ?? 0),
          unusedBytes: Number(row.unused_bytes ?? 0),
          rows: row.row_estimate === null || row.row_estimate === undefined ? null : Number(row.row_estimate),
        })),
        error: null,
      };
    } catch {
      // dbstat not compiled in; fall back to SUM(length(...)) over user tables.
    }

    const masterRows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND (sql IS NULL OR lower(sql) NOT LIKE 'create virtual table%')",
      )
      .all();
    const allNames = masterRows.map((row) => String(row.name));
    const priorityIndex = new Map(PRIORITY_TABLES.map((name, idx) => [name, idx]));
    allNames.sort((a, b) => {
      const pa = priorityIndex.has(a) ? priorityIndex.get(a) : 999;
      const pb = priorityIndex.has(b) ? priorityIndex.get(b) : 999;
      return pa !== pb ? pa - pb : a.localeCompare(b);
    });

    const tables = [];
    for (const tableName of allNames) {
      try {
        const cols = db.prepare("PRAGMA table_info(" + quoteIdent(tableName) + ")").all();
        if (!Array.isArray(cols) || cols.length === 0) continue;
        const sumExpr = cols
          .map((col) => "COALESCE(length(CAST(" + quoteIdent(String(col.name)) + " AS BLOB)), 0)")
          .join(" + ");
        const stat = db
          .prepare(
            "SELECT COUNT(*) AS row_count, COALESCE(SUM(" +
              sumExpr +
              "), 0) AS payload_bytes FROM " +
              quoteIdent(tableName),
          )
          .get();
        tables.push({
          name: tableName,
          bytes: Number(stat?.payload_bytes ?? 0),
          indexBytes: 0,
          unusedBytes: 0,
          rows: stat?.row_count === undefined ? null : Number(stat.row_count),
        });
      } catch {
        // Skip unreadable or shadow tables that require virtual module callbacks.
      }
    }
    tables.sort((a, b) => b.bytes - a.bytes);
    return {
      dbPath,
      dbExists: true,
      dbBytes,
      walBytes,
      freelistBytes,
      method: "column-length",
      tables: tables.slice(0, 20),
      error: null,
    };
  } catch (error) {
    return {
      dbPath,
      dbExists: true,
      dbBytes,
      walBytes,
      freelistBytes: 0,
      method: "absent",
      tables: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    db.close();
  }
}

try {
  const payload = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
  console.log(JSON.stringify(await probeDb(payload.t3Home)));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`;

export async function probeLocalDbBreakdown(
  t3Home = NodePath.join(NodeOS.homedir(), ".t3"),
): Promise<DbBreakdownReport> {
  const payload = Buffer.from(JSON.stringify({ t3Home })).toString("base64");
  const output = await run(process.execPath, ["--input-type=module-typescript", "-", payload], {
    input: DB_BREAKDOWN_PROBE_SOURCE,
  });
  const parsed: unknown = JSON.parse(output);
  requireState(
    record(parsed) && typeof parsed.dbPath === "string" && Array.isArray(parsed.tables),
    "Invalid local DB breakdown probe response.",
  );
  return parsed as unknown as DbBreakdownReport;
}

export async function probeHostDbBreakdown(host: Host): Promise<DbBreakdownReport> {
  const output = await sshNodeModule(host, DB_BREAKDOWN_PROBE_SOURCE, { t3Home: host.t3Home });
  const parsed: unknown = JSON.parse(output);
  requireState(
    record(parsed) && typeof parsed.dbPath === "string" && Array.isArray(parsed.tables),
    "Invalid host DB breakdown probe response.",
  );
  return parsed as unknown as DbBreakdownReport;
}

export function formatDbBreakdownTable(rows: readonly DbBreakdownRow[]): string {
  const color = useAnsiColor();
  const lines: string[] = [];
  const title = "Database Table Breakdown (read-only)";
  lines.push("");
  lines.push(color ? `${ANSI_BOLD}${title}${ANSI_RESET}` : title);

  for (const row of rows) {
    if (row.report === null) {
      const msg = `[${row.name}] (${row.osLabel}): ERR (${row.error ?? "unreachable"})`;
      lines.push(color ? `${ANSI_RED}${msg}${ANSI_RESET}` : msg);
      continue;
    }
    const r = row.report;
    if (!r.dbExists) {
      lines.push(`[${row.name}] (${row.osLabel}): absent (no statev2.sqlite)`);
      continue;
    }
    if (r.error !== null) {
      const msg = `[${row.name}] (${row.osLabel}): error (${r.error})`;
      lines.push(color ? `${ANSI_RED}${msg}${ANSI_RESET}` : msg);
      continue;
    }
    const totalDb = r.dbBytes + r.walBytes;
    const freeNote = r.freelistBytes > 0 ? `, freelist ${formatBytes(r.freelistBytes)}` : "";
    lines.push(
      `[${row.name}] (${row.osLabel}) DB ${formatBytes(r.dbBytes)} + WAL ${formatBytes(r.walBytes)} = ${formatBytes(totalDb)}${freeNote} [${r.method}]`,
    );
    if (r.tables.length === 0) {
      lines.push("  (no tables reported)");
      continue;
    }
    const headers = ["Table", "Size", "% DB", "Indexes", "Rows"];
    const baseBytes = r.dbBytes > 0 ? r.dbBytes : 1;
    const tableCells = r.tables.map((entry) => [
      entry.name,
      formatBytes(entry.bytes),
      `${((entry.bytes / baseBytes) * 100).toFixed(1)}%`,
      entry.indexBytes > 0 ? formatBytes(entry.indexBytes) : "-",
      entry.rows === null ? "-" : entry.rows.toLocaleString("en-US"),
    ]);
    const widths = headers.map((header, idx) =>
      Math.max(header.length, ...tableCells.map((cells) => cells[idx]!.length)),
    );
    const pad = (val: string, idx: number) =>
      idx === 0 ? val.padEnd(widths[idx]!) : val.padStart(widths[idx]!);
    lines.push("  " + headers.map((h, idx) => pad(h, idx)).join("  "));
    lines.push("  " + widths.map((w) => "-".repeat(w)).join("  "));
    for (const cells of tableCells) {
      lines.push("  " + cells.map((c, idx) => pad(c, idx)).join("  "));
    }
  }
  return lines.join("\n");
}

// Remote preflight + offline compact payload run on the target host over SSH.
const COMPACT_HOST_SOURCE = `
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const FTS5_SCHEMA_PROBE_SQL = ${JSON.stringify(FTS5_SCHEMA_PROBE_SQL)};
const FTS5_INDEXED_MESSAGE_CONDITION_SQL = ${JSON.stringify(FTS5_INDEXED_MESSAGE_CONDITION_SQL)};

class Refusal extends Error {
  constructor(message, exitCode = 3) {
    super(message);
    this.exitCode = exitCode;
  }
}

function requireState(condition, message, exitCode = 3) {
  if (!condition) throw new Refusal(message, exitCode);
}

function psQuote(value) {
  return "'" + String(value).replace(/['\\u2018\\u2019\\u201a\\u201b]/g, "$&$&") + "'";
}

function powershellArgs(script) {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(
      "$ErrorActionPreference='Stop'\\n$ProgressPreference='SilentlyContinue'\\n" + script,
      "utf16le",
    ).toString("base64"),
  ];
}

function runSync(command, args, timeout = 30000, input = undefined) {
  const res = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  if (res.error) throw new Refusal(\`\${command} failed: \${res.error.message}\`, 1);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Refusal(\`\${command} exited \${res.status}\${detail ? \`: \${detail}\` : ""}\`, 1);
  }
  return (res.stdout || "").trim();
}

function readExtents(dbPath) {
  if (process.platform !== "linux") return null;
  for (const bin of ["filefrag", "/usr/sbin/filefrag", "/sbin/filefrag"]) {
    const res = NodeChildProcess.spawnSync(bin, [dbPath], { encoding: "utf8", timeout: 15000 });
    if (res.status === 0) {
      const match = /(\\d+)\\s+extents?\\s+found/i.exec(res.stdout);
      if (match) return Number.parseInt(match[1], 10);
    }
  }
  return null;
}

function readDbSizes(dbPath) {
  const stat = NodeFS.lstatSync(dbPath);
  requireState(stat.isFile() && !stat.isSymbolicLink(), "statev2.sqlite must be a regular file.");
  const dbBytes = stat.size;
  let walBytes = 0;
  try {
    const walStat = NodeFS.lstatSync(\`\${dbPath}-wal\`);
    if (walStat.isFile()) walBytes = walStat.size;
  } catch {}
  return { dbBytes, walBytes, totalDbBytes: dbBytes + walBytes };
}

function readFreeDiskBytes(dir) {
  const fsStats = NodeFS.statfsSync(dir);
  return Number(fsStats.bavail) * Number(fsStats.bsize);
}

function detectCompactBackend() {
  const cli = NodeChildProcess.spawnSync("sqlite3", ["--version"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (!cli.error && cli.status === 0) {
    const version = (cli.stdout || "").trim().split(/\\s+/)[0] || "unknown";
    return { kind: "sqlite3", bin: "sqlite3", version };
  }

  // Fallback 1: python stdlib sqlite3 via stdin (avoids PowerShell/Windows quote stripping).
  const pyProbe = "import sqlite3\\nprint(sqlite3.sqlite_version)\\n";
  const pyCandidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const pyBin of pyCandidates) {
    const py = NodeChildProcess.spawnSync(pyBin, ["-"], {
      input: pyProbe,
      encoding: "utf8",
      timeout: 5000,
    });
    const out = (py.stdout || "").trim();
    if (!py.error && py.status === 0 && /^\\d+\\.\\d+/.test(out)) {
      return { kind: "python", bin: pyBin, version: \`\${out} (\${pyBin} sqlite3)\` };
    }
  }

  // Fallback 2: node:sqlite DatabaseSync via stdin using the active Node binary.
  const nodeProbe = [
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync(":memory:");',
    'try {',
    '  const row = db.prepare("SELECT sqlite_version() AS v").get();',
    '  console.log(String(row && row.v ? row.v : ""));',
    "} finally {",
    "  db.close();",
    "}",
  ].join("\\n");
  const node = NodeChildProcess.spawnSync(process.execPath, ["--input-type=module", "-"], {
    input: nodeProbe,
    encoding: "utf8",
    timeout: 5000,
  });
  const nodeOut = (node.stdout || "").trim();
  if (!node.error && node.status === 0 && /^\\d+\\.\\d+/.test(nodeOut)) {
    return { kind: "node", bin: process.execPath, version: \`\${nodeOut} (node:sqlite)\` };
  }

  throw new Refusal(
    "Neither sqlite3 CLI, python sqlite3, nor node:sqlite is available on this host; refusing to stop the service.",
  );
}

function probeSearchSchema(backend, dbPath) {
  const timeout = 30_000;
  let line = "";
  if (backend.kind === "sqlite3") {
    line = runSync(
      backend.bin,
      ["-batch", "-noheader", "-separator", "|", dbPath, FTS5_SCHEMA_PROBE_SQL],
      timeout,
    );
  } else if (backend.kind === "python") {
    const encoded = Buffer.from(
      JSON.stringify({ dbPath, sql: FTS5_SCHEMA_PROBE_SQL }),
      "utf8",
    ).toString("base64");
    const script = [
      "import base64, json, sqlite3",
      \`cfg = json.loads(base64.b64decode(\${JSON.stringify(encoded)}).decode("utf-8"))\`,
      'conn = sqlite3.connect(cfg["dbPath"], timeout=30.0)',
      "try:",
      '    row = conn.execute(cfg["sql"]).fetchone()',
      '    print("|".join(str(int(v)) for v in row))',
      "finally:",
      "    conn.close()",
    ].join("\\n");
    line = runSync(backend.bin, ["-"], timeout, script);
  } else {
    const encoded = Buffer.from(
      JSON.stringify({ dbPath, sql: FTS5_SCHEMA_PROBE_SQL }),
      "utf8",
    ).toString("base64");
    const nodeScript = [
      'import { DatabaseSync } from "node:sqlite";',
      \`const cfg = JSON.parse(Buffer.from(\${JSON.stringify(encoded)}, "base64").toString("utf8"));\`,
      "const db = new DatabaseSync(cfg.dbPath, { readOnly: true, timeout: 10000 });",
      "try {",
      "  const row = db.prepare(cfg.sql).get();",
      '  console.log([row.has_search, row.has_cjk, row.has_search_text].map((v) => Number(v ? 1 : 0)).join("|"));',
      "} finally {",
      "  db.close();",
      "}",
    ].join("\\n");
    line = runSync(backend.bin, ["--input-type=module", "-"], timeout, nodeScript);
  }
  const parts = line.trim().split("|");
  return {
    hasSearch: parts[0] === "1",
    hasCjk: parts[1] === "1",
    hasSearchText: parts[2] === "1",
  };
}

function buildCompactStatements(schema) {
  const statements = [
    "PRAGMA synchronous=NORMAL",
    "PRAGMA auto_vacuum=INCREMENTAL",
    "VACUUM",
  ];
  if (schema.hasSearch || schema.hasCjk) {
    // VACUUM can renumber implicit rowids on orchestration_v2_projection_messages.
    // Rebuild contentless FTS5 search indexes in one transaction matching messageSearchIndex.ts.
    const rawText = schema.hasSearchText
      ? "COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text'))"
      : "json_extract(messages.payload_json, '$.text')";
    const foldedText = \`replace(replace(\${rawText}, char(8217), ''''), char(8216), '''')\`;
    statements.push("BEGIN IMMEDIATE");
    if (schema.hasSearch) {
      statements.push(
        "INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search) VALUES ('delete-all')",
      );
      statements.push(
        \`INSERT INTO orchestration_v2_message_search (rowid, text) SELECT messages.rowid, \${foldedText} FROM orchestration_v2_projection_messages AS messages WHERE \${FTS5_INDEXED_MESSAGE_CONDITION_SQL} AND json_extract(messages.payload_json, '$.text') IS NOT NULL\`,
      );
    }
    if (schema.hasCjk) {
      statements.push(
        "INSERT INTO orchestration_v2_message_cjk_search (orchestration_v2_message_cjk_search) VALUES ('delete-all')",
      );
      statements.push(
        \`INSERT INTO orchestration_v2_message_cjk_search (rowid, text) SELECT messages.rowid, messages.cjk_bigrams FROM orchestration_v2_projection_messages AS messages WHERE messages.cjk_bigrams IS NOT NULL AND \${FTS5_INDEXED_MESSAGE_CONDITION_SQL}\`,
      );
    }
    statements.push("COMMIT");
    statements.push("PRAGMA incremental_vacuum");
  }
  statements.push("PRAGMA wal_checkpoint(TRUNCATE)");
  statements.push("PRAGMA optimize");
  return statements;
}

function countActiveRuns(backend, dbPath) {
  const sql =
    "SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_runs WHERE status IN ('preparing','queued','starting','running','waiting','pending')";
  const timeout = 15_000;
  // Prefer built-in node:sqlite read-only with 5s busy timeout; fall back to backend.
  const encoded = Buffer.from(JSON.stringify({ dbPath, sql }), "utf8").toString("base64");
  const nodeScript = [
    'import { DatabaseSync } from "node:sqlite";',
    \`const cfg = JSON.parse(Buffer.from(\${JSON.stringify(encoded)}, "base64").toString("utf8"));\`,
    "const db = new DatabaseSync(cfg.dbPath, { readOnly: true, timeout: 5000 });",
    "try {",
    "  const row = db.prepare(cfg.sql).get();",
    '  if (!row || typeof row.cnt !== "number" || !Number.isFinite(row.cnt)) { throw new Error("invalid active-run count"); }',
    "  console.log(String(row.cnt));",
    "} finally {",
    "  db.close();",
    "}",
  ].join("\\n");
  const nodeRes = NodeChildProcess.spawnSync(process.execPath, ["--input-type=module", "-"], {
    input: nodeScript,
    encoding: "utf8",
    timeout,
  });
  if (!nodeRes.error && nodeRes.status === 0 && /^\\d+$/.test((nodeRes.stdout || "").trim())) {
    return Number.parseInt((nodeRes.stdout || "").trim(), 10);
  }
  if (backend.kind === "sqlite3") {
    const out = runSync(
      backend.bin,
      ["-batch", "-noheader", "-cmd", ".timeout 5000", dbPath, sql],
      timeout,
    );
    if (/^\\d+$/.test(out)) return Number.parseInt(out, 10);
  } else if (backend.kind === "python") {
    const pyScript = [
      "import base64, json, sqlite3",
      \`cfg = json.loads(base64.b64decode(\${JSON.stringify(encoded)}).decode("utf-8"))\`,
      'conn = sqlite3.connect(cfg["dbPath"], timeout=5.0)',
      "try:",
      '    row = conn.execute(cfg["sql"]).fetchone()',
      "    print(int(row[0]))",
      "finally:",
      "    conn.close()",
    ].join("\\n");
    const out = runSync(backend.bin, ["-"], timeout, pyScript);
    if (/^\\d+$/.test(out)) return Number.parseInt(out, 10);
  }
  const detail = (nodeRes.stderr || nodeRes.stdout || "unknown error").trim();
  throw new Refusal(\`Active-run busy check failed (fail-closed, service not stopped): \${detail}\`, 3);
}

function verifyBackupQuickCheck(backend, backupPath) {
  const stat = NodeFS.statSync(backupPath);
  requireState(stat.isFile() && stat.size > 0, "Pre-compact SQLite backup is empty.");
  const timeout = 5 * 60 * 1000;
  let result = "";
  if (backend.kind === "sqlite3") {
    result = runSync(backend.bin, ["-batch", "-noheader", backupPath, "PRAGMA quick_check(1);"], timeout);
  } else if (backend.kind === "python") {
    const encoded = Buffer.from(JSON.stringify({ backupPath }), "utf8").toString("base64");
    const pyScript = [
      "import base64, json, sqlite3",
      \`cfg = json.loads(base64.b64decode(\${JSON.stringify(encoded)}).decode("utf-8"))\`,
      'conn = sqlite3.connect(cfg["backupPath"], timeout=10.0)',
      "try:",
      '    row = conn.execute("PRAGMA quick_check(1)").fetchone()',
      '    print(str(row[0]) if row else "")',
      "finally:",
      "    conn.close()",
    ].join("\\n");
    result = runSync(backend.bin, ["-"], timeout, pyScript);
  } else {
    const encoded = Buffer.from(JSON.stringify({ backupPath }), "utf8").toString("base64");
    const nodeScript = [
      'import { DatabaseSync } from "node:sqlite";',
      \`const cfg = JSON.parse(Buffer.from(\${JSON.stringify(encoded)}, "base64").toString("utf8"));\`,
      "const db = new DatabaseSync(cfg.backupPath, { readOnly: true, timeout: 10000 });",
      "try {",
      '  const row = db.prepare("PRAGMA quick_check(1)").get();',
      '  const val = row ? Object.values(row)[0] : "";',
      '  console.log(String(val || ""));',
      "} finally {",
      "  db.close();",
      "}",
    ].join("\\n");
    result = runSync(backend.bin, ["--input-type=module", "-"], timeout, nodeScript);
  }
  requireState(result.trim().toLowerCase() === "ok", \`Pre-compact backup quick_check failed: \${result}\`);
}

function pruneOldCompactSnapshots(snapshotDir, keepCount = 3) {
  try {
    const entries = NodeFS.readdirSync(snapshotDir)
      .filter((name) => name.startsWith("statev2-pre-compact-") && !name.endsWith(".tmp"))
      .sort();
    for (const stale of entries.slice(0, Math.max(0, entries.length - keepCount))) {
      try {
        NodeFS.rmSync(NodePath.join(snapshotDir, stale), { force: true });
      } catch {}
    }
  } catch {}
}

function takeVerifiedOnlinePreSnapshot(backend, host, dbPath) {
  const snapshotDir = NodePath.join(host.t3Home, "backups", "compact-snapshots");
  NodeFS.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:.]/g, "").replace(/Z$/, "Z");
  const rawBackupPath = NodePath.join(snapshotDir, \`statev2-pre-compact-\${stamp}.sqlite\`);
  const timeout = 30 * 60 * 1000;
  try {
    if (backend.kind === "sqlite3") {
      const escaped = rawBackupPath.replaceAll("'", "''");
      runSync(backend.bin, [dbPath, ".timeout 10000", \`.backup '\${escaped}'\`], timeout);
    } else if (backend.kind === "python") {
      const encoded = Buffer.from(JSON.stringify({ dbPath, rawBackupPath }), "utf8").toString("base64");
      const pyScript = [
        "import base64, json, sqlite3",
        \`cfg = json.loads(base64.b64decode(\${JSON.stringify(encoded)}).decode("utf-8"))\`,
        'src = sqlite3.connect(cfg["dbPath"], timeout=10.0)',
        'dst = sqlite3.connect(cfg["rawBackupPath"])',
        "try:",
        "    src.backup(dst)",
        "finally:",
        "    dst.close()",
        "    src.close()",
      ].join("\\n");
      runSync(backend.bin, ["-"], timeout, pyScript);
    } else {
      const encoded = Buffer.from(JSON.stringify({ dbPath, rawBackupPath }), "utf8").toString("base64");
      const nodeScript = [
        'import { DatabaseSync, backup } from "node:sqlite";',
        \`const cfg = JSON.parse(Buffer.from(\${JSON.stringify(encoded)}, "base64").toString("utf8"));\`,
        "const src = new DatabaseSync(cfg.dbPath, { readOnly: true, timeout: 10000 });",
        "try {",
        "  await backup(src, cfg.rawBackupPath);",
        "} finally {",
        "  src.close();",
        "}",
      ].join("\\n");
      runSync(backend.bin, ["--input-type=module", "-"], timeout, nodeScript);
    }
    verifyBackupQuickCheck(backend, rawBackupPath);

    // Compress verified backup with zstd -3 when zstd is available; verify archive before removing raw file.
    const zstdProbe = NodeChildProcess.spawnSync("zstd", ["--version"], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (!zstdProbe.error && zstdProbe.status === 0) {
      const zstPath = \`\${rawBackupPath}.zst\`;
      runSync("zstd", ["-3", "-T0", "-f", "-o", zstPath, rawBackupPath], timeout);
      runSync("zstd", ["-t", zstPath], timeout);
      NodeFS.rmSync(rawBackupPath, { force: true });
      pruneOldCompactSnapshots(snapshotDir, 3);
      return { path: zstPath, bytes: NodeFS.statSync(zstPath).size };
    }
    pruneOldCompactSnapshots(snapshotDir, 3);
    return { path: rawBackupPath, bytes: NodeFS.statSync(rawBackupPath).size };
  } catch (error) {
    try {
      NodeFS.rmSync(rawBackupPath, { force: true });
    } catch {}
    try {
      NodeFS.rmSync(\`\${rawBackupPath}.zst\`, { force: true });
    } catch {}
    throw error;
  }
}

function runCompactSql(backend, dbPath) {
  const timeout = 30 * 60 * 1000;
  const schema = probeSearchSchema(backend, dbPath);
  const statements = buildCompactStatements(schema);
  if (backend.kind === "sqlite3") {
    const sqlInput = statements.map((stmt) => stmt + ";").join("\\n") + "\\n";
    runSync(backend.bin, ["-bail", dbPath], timeout, sqlInput);
    return;
  }
  const encoded = Buffer.from(JSON.stringify({ dbPath, statements }), "utf8").toString(
    "base64",
  );
  if (backend.kind === "python") {
    const script = [
      "import base64, json, sqlite3",
      \`cfg = json.loads(base64.b64decode(\${JSON.stringify(encoded)}).decode("utf-8"))\`,
      'conn = sqlite3.connect(cfg["dbPath"], isolation_level=None, timeout=30.0)',
      "try:",
      '    for stmt in cfg["statements"]:',
      "        conn.execute(stmt)",
      "finally:",
      "    conn.close()",
    ].join("\\n");
    runSync(backend.bin, ["-"], timeout, script);
    return;
  }
  const nodeScript = [
    'import { DatabaseSync } from "node:sqlite";',
    \`const cfg = JSON.parse(Buffer.from(\${JSON.stringify(encoded)}, "base64").toString("utf8"));\`,
    "const db = new DatabaseSync(cfg.dbPath);",
    "try {",
    "  for (const stmt of cfg.statements) {",
    "    db.exec(stmt);",
    "  }",
    "} finally {",
    "  db.close();",
    "}",
  ].join("\\n");
  runSync(backend.bin, ["--input-type=module", "-"], timeout, nodeScript);
}

function readServiceStatus(host) {
  if (host.service.kind === "systemd") {
    return runSync("systemctl", [
      "--user",
      "show",
      host.service.unit,
      "--property=ActiveState",
      "--value",
    ]);
  }
  return runSync(
    "powershell.exe",
    powershellArgs(\`(Get-ScheduledTask -TaskName \${psQuote(host.service.name)}).State.ToString()\`),
  );
}

function readServiceState(host) {
  const raw = NodeFS.readFileSync(NodePath.join(host.t3Home, "runtime", "service-state.json"), "utf8");
  return JSON.parse(raw);
}

function readRuntime(host) {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(host.t3Home, "userdata", "server-runtime.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function stopService(host, before) {
  if (host.service.kind === "systemd") {
    const fragment = runSync("systemctl", [
      "--user",
      "show",
      host.service.unit,
      "--property=FragmentPath",
      "--value",
    ]);
    requireState(fragment === host.service.file, "systemd loaded a different service file.");
    runSync("systemctl", ["--user", "stop", host.service.unit], 30000);
  } else {
    const script = \`
$server = Get-CimInstance Win32_Process -Filter "ProcessId = \${before.runtime.pid}"
if (!$server) { throw 'Runtime PID not found' }
if ($server.CreationDate -gt [datetime]\${psQuote(before.runtime.startedAt)}) {
  throw 'Runtime PID was reused after its record was written'
}
$p = $server
$seen = @{}
$console = $null
for ($i=0; $i -lt 32; $i++) {
  if (!$p -or $seen.ContainsKey([string]$p.ProcessId)) { throw 'Broken process ancestry' }
  $seen[[string]$p.ProcessId] = $true
  if ($p.Name -ieq 'conhost.exe') { $console = $p; break }
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($p.ParentProcessId)"
  if ($parent -and $parent.CreationDate -gt $p.CreationDate) { throw 'Reused parent PID' }
  $p = $parent
}
if (!$console -or !$console.CommandLine -or !$console.CommandLine.Contains(\${psQuote(host.service.file)})) {
  throw 'No task-owned conhost ancestor'
}
$task = Get-ScheduledTask -TaskName \${psQuote(host.service.name)}
if ($task.Actions.Count -ne 1 -or !$task.Actions[0].Arguments -or !$task.Actions[0].Arguments.Contains(\${psQuote(host.service.file)})) {
  throw 'Task action does not name the configured service file'
}
$descendants = @($seen.Keys | ForEach-Object { [int]$_ })
$prevErrorAction = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& taskkill.exe /PID $console.ProcessId /T /F 2>&1 | Out-Null
& schtasks.exe /end /tn \${psQuote(host.service.name)} 2>&1 | Out-Null
$schtasksExit = $LASTEXITCODE
$ErrorActionPreference = $prevErrorAction
if ($schtasksExit -ne 0) {
  $taskState = (Get-ScheduledTask -TaskName \${psQuote(host.service.name)}).State.ToString()
  if ($taskState -ine 'Ready') {
    $endDeadline = [DateTime]::UtcNow.AddSeconds(3)
    while ($taskState -ine 'Ready' -and [DateTime]::UtcNow -lt $endDeadline) {
      Start-Sleep -Milliseconds 200
      $taskState = (Get-ScheduledTask -TaskName \${psQuote(host.service.name)}).State.ToString()
    }
    if ($taskState -ine 'Ready') {
      throw 'schtasks end failed'
    }
  }
}
$forceAfter = [DateTime]::UtcNow.AddSeconds(1)
$drainDeadline = [DateTime]::UtcNow.AddSeconds(15)
while ($true) {
  $surviving = @()
  foreach ($processId in $descendants) {
    if (Get-Process -Id $processId -ErrorAction SilentlyContinue) {
      $surviving += $processId
    }
  }
  if ($surviving.Count -eq 0) { break }
  if ([DateTime]::UtcNow -ge $drainDeadline) {
    throw 'Service process remains alive'
  }
  if ([DateTime]::UtcNow -ge $forceAfter) {
    $prevErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    foreach ($processId in $surviving) {
      Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
      if (Get-Process -Id $processId -ErrorAction SilentlyContinue) {
        & taskkill.exe /PID $processId /F 2>&1 | Out-Null
      }
    }
    $ErrorActionPreference = $prevErrorAction
  }
  Start-Sleep -Milliseconds 200
}
\`;
    runSync("powershell.exe", powershellArgs(script), 45000);
  }
  const expectedStopped = host.os === "win32" ? "ready" : "inactive";
  let status = readServiceStatus(host).toLowerCase();
  if (host.os === "win32" && status !== expectedStopped) {
    const stopDeadline = Date.now() + 10000;
    while (status !== expectedStopped && Date.now() < stopDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      status = readServiceStatus(host).toLowerCase();
    }
  }
  requireState(status === expectedStopped, \`Service did not stop (state: \${status}); database was not touched.\`);
  try {
    process.kill(before.runtime.pid, 0);
    throw new Refusal("Server PID is still alive; database was not touched.");
  } catch (error) {
    if (error instanceof Refusal) throw error;
    if (error && error.code !== "ESRCH") throw error;
  }
}

function startService(host) {
  if (host.service.kind === "systemd") {
    runSync("systemctl", ["--user", "daemon-reload"], 15000);
    runSync("systemctl", ["--user", "start", host.service.unit], 30000);
  } else {
    runSync("schtasks.exe", ["/run", "/tn", host.service.name], 30000);
  }
}

async function waitForRestart(host, before, expectedServerVersion) {
  const deadline = Date.now() + 60000;
  const expectedRunning = host.os === "win32" ? "running" : "active";
  while (Date.now() < deadline) {
    try {
      const status = readServiceStatus(host).toLowerCase();
      const rt = readRuntime(host);
      if (
        status === expectedRunning &&
        rt &&
        typeof rt.pid === "number" &&
        rt.serverVersion === expectedServerVersion &&
        (rt.pid !== before.runtime.pid || rt.startedAt !== before.runtime.startedAt)
      ) {
        return rt.pid;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Refusal("Service did not report a restarted server PID within 60 seconds.", 1);
}

try {
  const payload = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
  const { mode, host, before, expectedServerVersion, skipBusy } = payload;
  const dbPath = NodePath.join(host.t3Home, "userdata", "statev2.sqlite");
  requireState(NodeFS.existsSync(dbPath), \`Database not found at \${dbPath}.\`);

  const state = readServiceState(host);
  requireState(state.update?.status !== "pending", "A service update is pending; refusing compact.");
  const status = readServiceStatus(host).toLowerCase();
  requireState(
    status === (host.os === "win32" ? "running" : "active"),
    \`Service is not running (state: \${status}); refusing compact.\`,
  );
  requireState(
    before.runtime && typeof before.runtime.pid === "number",
    "Runtime PID is missing; refusing compact.",
  );

  const compactBackend = detectCompactBackend();
  const sqliteVersion = compactBackend.version;
  const activeRuns = countActiveRuns(compactBackend, dbPath);
  const beforeSizes = readDbSizes(dbPath);
  const freeDiskBytes = readFreeDiskBytes(NodePath.dirname(dbPath));
  const requiredDiskBytes = beforeSizes.totalDbBytes * 2;
  requireState(
    freeDiskBytes >= requiredDiskBytes,
    \`Insufficient free disk space for VACUUM: have \${freeDiskBytes} bytes free, need >= 2x DB size (\${requiredDiskBytes} bytes).\`,
  );
  const beforeExtents = readExtents(dbPath);

  if (mode === "preflight") {
    console.log(
      JSON.stringify({
        dbPath,
        dbBytes: beforeSizes.dbBytes,
        walBytes: beforeSizes.walBytes,
        totalDbBytes: beforeSizes.totalDbBytes,
        freeDiskBytes,
        requiredDiskBytes,
        extents: beforeExtents,
        sqliteVersion,
        activeRuns,
      }),
    );
    process.exit(0);
  }

  if (activeRuns > 0) {
    if (skipBusy === true) {
      console.log(
        JSON.stringify({
          dbPath,
          skippedBusy: true,
          activeRuns,
          preSnapshotPath: null,
          preSnapshotBytes: null,
          before: {
            dbBytes: beforeSizes.dbBytes,
            walBytes: beforeSizes.walBytes,
            totalDbBytes: beforeSizes.totalDbBytes,
            extents: beforeExtents,
          },
          after: {
            dbBytes: beforeSizes.dbBytes,
            walBytes: beforeSizes.walBytes,
            totalDbBytes: beforeSizes.totalDbBytes,
            extents: beforeExtents,
          },
          oldPid: before.runtime.pid,
          newPid: before.runtime.pid,
          durationMs: 0,
        }),
      );
      process.exit(0);
    }
    throw new Refusal(
      \`\${activeRuns} active run(s) in progress; refusing to stop service for compact (pass --skip-busy to skip busy hosts).\`,
      3,
    );
  }

  const startedAt = Date.now();
  // Take a verified online SQLite .backup -> zstd -3 pre-snapshot before stopping the service or running VACUUM.
  const preSnapshot = takeVerifiedOnlinePreSnapshot(compactBackend, host, dbPath);

  // Re-check active runs right after online backup in case a run started during the backup window.
  const postBackupActiveRuns = countActiveRuns(compactBackend, dbPath);
  if (postBackupActiveRuns > 0) {
    if (skipBusy === true) {
      console.log(
        JSON.stringify({
          dbPath,
          skippedBusy: true,
          activeRuns: postBackupActiveRuns,
          preSnapshotPath: preSnapshot.path,
          preSnapshotBytes: preSnapshot.bytes,
          before: {
            dbBytes: beforeSizes.dbBytes,
            walBytes: beforeSizes.walBytes,
            totalDbBytes: beforeSizes.totalDbBytes,
            extents: beforeExtents,
          },
          after: {
            dbBytes: beforeSizes.dbBytes,
            walBytes: beforeSizes.walBytes,
            totalDbBytes: beforeSizes.totalDbBytes,
            extents: beforeExtents,
          },
          oldPid: before.runtime.pid,
          newPid: before.runtime.pid,
          durationMs: Date.now() - startedAt,
        }),
      );
      process.exit(0);
    }
    throw new Refusal(
      \`\${postBackupActiveRuns} active run(s) started during pre-snapshot; refusing to stop service for compact.\`,
      3,
    );
  }

  await stopService(host, before);

  // Recheck sizes and free disk after a clean stop before mutating the database.
  const stoppedSizes = readDbSizes(dbPath);
  const stoppedFreeBytes = readFreeDiskBytes(NodePath.dirname(dbPath));
  if (stoppedFreeBytes < stoppedSizes.totalDbBytes * 2) {
    startService(host);
    throw new Refusal(
      \`Insufficient free disk space after stopping service: have \${stoppedFreeBytes} bytes free, need >= \${stoppedSizes.totalDbBytes * 2} bytes. Service was restarted.\`,
    );
  }

  let compactError = null;
  try {
    // Runs SQLite VACUUM & optimize directly; never touches btrfs No_COW so checksums + zstd remain intact.
    runCompactSql(compactBackend, dbPath);
  } catch (error) {
    compactError = error;
  }

  const afterSizes = readDbSizes(dbPath);
  const afterExtents = readExtents(dbPath);

  let restartError = null;
  let newPid = -1;
  try {
    startService(host);
    newPid = await waitForRestart(host, before, expectedServerVersion);
  } catch (error) {
    restartError = error;
  }

  if (compactError !== null) {
    const compactMsg = compactError instanceof Error ? compactError.message : String(compactError);
    const restartMsg =
      restartError === null
        ? \`Service was restarted (pid \${newPid}).\`
        : \`Service restart also failed: \${restartError instanceof Error ? restartError.message : String(restartError)}\`;
    throw new Refusal(\`sqlite3 compact failed: \${compactMsg}. \${restartMsg}\`, 1);
  }
  if (restartError !== null) {
    throw restartError;
  }

  console.log(
    JSON.stringify({
      dbPath,
      skippedBusy: false,
      activeRuns: 0,
      preSnapshotPath: preSnapshot.path,
      preSnapshotBytes: preSnapshot.bytes,
      before: {
        dbBytes: stoppedSizes.dbBytes,
        walBytes: stoppedSizes.walBytes,
        totalDbBytes: stoppedSizes.totalDbBytes,
        extents: beforeExtents,
      },
      after: {
        dbBytes: afterSizes.dbBytes,
        walBytes: afterSizes.walBytes,
        totalDbBytes: afterSizes.totalDbBytes,
        extents: afterExtents,
      },
      oldPid: before.runtime.pid,
      newPid,
      durationMs: Date.now() - startedAt,
    }),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Refusal ? error.exitCode : 1;
}
`;

export async function compactPreflight(host: Host, before: Snapshot): Promise<CompactPreflight> {
  requireState(before.runtime !== null, "Host has no active server runtime; refusing compact.");
  const output = await sshNodeModule(host, COMPACT_HOST_SOURCE, {
    mode: "preflight",
    host,
    before,
    expectedServerVersion: releaseVersion(before.state.activeVersion),
  });
  const parsed: unknown = JSON.parse(output);
  requireState(
    record(parsed) &&
      typeof parsed.dbPath === "string" &&
      typeof parsed.totalDbBytes === "number" &&
      typeof parsed.freeDiskBytes === "number" &&
      typeof parsed.sqliteVersion === "string" &&
      typeof parsed.activeRuns === "number",
    "Invalid host compact preflight response.",
  );
  return parsed as unknown as CompactPreflight;
}

export async function compactHost(
  host: Host,
  before: Snapshot,
  options: { readonly skipBusy?: boolean } = {},
): Promise<CompactResult> {
  requireState(before.runtime !== null, "Host has no active server runtime; refusing compact.");
  const output = await sshNodeModule(host, COMPACT_HOST_SOURCE, {
    mode: "compact",
    host,
    before,
    expectedServerVersion: releaseVersion(before.state.activeVersion),
    skipBusy: options.skipBusy === true,
  });
  const parsed: unknown = JSON.parse(output);
  requireState(
    record(parsed) &&
      record(parsed.before) &&
      record(parsed.after) &&
      typeof parsed.newPid === "number" &&
      typeof parsed.durationMs === "number",
    "Invalid host compact response.",
  );
  return parsed as unknown as CompactResult;
}

function formatDelta(before: number, after: number, formatter: (value: number) => string): string {
  const diff = after - before;
  const sign = diff > 0 ? "+" : "-";
  const pct = before > 0 ? `${sign}${((Math.abs(diff) / before) * 100).toFixed(1)}%` : "0.0%";
  return `${sign}${formatter(Math.abs(diff))} (${pct})`;
}

export function formatCompactReport(hostName: string, result: CompactResult): string {
  if (result.skippedBusy) {
    return `[${hostName}] skipped compact (${String(result.activeRuns ?? 1)} active run(s) in progress; --skip-busy)`;
  }
  const lines = [
    `[${hostName}] compact complete (service restarted, pid ${result.oldPid} -> ${result.newPid})`,
    `  DB size:  ${formatBytes(result.before.totalDbBytes)} (${formatBytes(result.before.dbBytes)} + ${formatBytes(result.before.walBytes)} WAL) -> ${formatBytes(result.after.totalDbBytes)} (${formatBytes(result.after.dbBytes)} + ${formatBytes(result.after.walBytes)} WAL)  [${formatDelta(result.before.totalDbBytes, result.after.totalDbBytes, formatBytes)}]`,
  ];
  if (result.preSnapshotPath) {
    const snapSize =
      typeof result.preSnapshotBytes === "number"
        ? ` (${formatBytes(result.preSnapshotBytes)})`
        : "";
    lines.push(`  Snapshot: ${result.preSnapshotPath}${snapSize}`);
  }
  if (result.before.extents !== null || result.after.extents !== null) {
    const beforeExt = result.before.extents;
    const afterExt = result.after.extents;
    const extDelta =
      beforeExt !== null && afterExt !== null
        ? `  [${formatDelta(beforeExt, afterExt, (n) => Math.round(n).toLocaleString("en-US"))}]`
        : "";
    lines.push(
      `  Extents:  ${beforeExt === null ? "n/a" : beforeExt.toLocaleString("en-US")} -> ${afterExt === null ? "n/a" : afterExt.toLocaleString("en-US")}${extDelta}`,
    );
  } else {
    lines.push("  Extents:  n/a");
  }
  lines.push(`  Duration: ${(result.durationMs / 1000).toFixed(1)}s`);
  return lines.join("\n");
}
