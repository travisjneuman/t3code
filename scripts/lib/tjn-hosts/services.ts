// Fork add-on(fleet-service-updates): runs the service updaters listed in the private hosts.json
// `services` array and updates PATH-installed coding-agent CLIs (`agy`, `codex`, `pi`) across
// configured hosts and the local Mac. Each service updater owns its own idle gate, lock and
// restart, and prints one JSON line `{state, from, to, detail}` last on stdout, with state
// updated | current | held | failed.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers -- tjn-hosts runs as plain Node without an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { powershellArgs, psQuote, record, requireState, shellQuote, type Host } from "./remote.ts";

type State = "updated" | "current" | "held" | "failed";
export type CliToolState = "updated" | "current" | "skipped" | "held" | "failed";

interface Service {
  name: string;
  host: string | null;
  after?: string;
  command: string[];
}
interface Outcome {
  name: string;
  state: State;
  from: string | null;
  to: string | null;
  detail: string | null;
}

export interface CliToolOutcome {
  tool: "agy" | "codex" | "pi";
  state: CliToolState;
  from: string | null;
  to: string | null;
  detail: string | null;
}

export interface CliHostOutcome {
  host: string;
  tools: CliToolOutcome[];
  error: string | null;
}

export interface CliUpdateOptions {
  dryRun?: boolean;
  idleGate?: boolean;
  includeLocal?: boolean;
}

export interface ServicesUpdateOptions {
  withClis?: boolean;
  idleGate?: boolean;
}

// Updaters wait up to 20 minutes for their service to go idle before they hold.
const SERVICE_TIMEOUT_MS = 45 * 60 * 1000;
// Per-host CLI update ceiling (agy + aiup update + version probes).
const CLI_HOST_TIMEOUT_MS = 12 * 60 * 1000;
const STATES: readonly string[] = ["updated", "current", "held", "failed"];
const CLI_STATES: readonly string[] = ["updated", "current", "skipped", "held", "failed"];
const CLI_TOOLS: readonly CliToolOutcome["tool"][] = ["agy", "codex", "pi"];
const line = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value);

export function services(raw: unknown, hosts: Record<string, Host>): Service[] {
  if (raw === undefined) return [];
  requireState(Array.isArray(raw), "services must be an array.");
  const seen = new Set<string>();
  return raw.map((entry: unknown) => {
    requireState(
      record(entry) &&
        line(entry.name) &&
        !seen.has(entry.name) &&
        (entry.host === null || (line(entry.host) && Object.hasOwn(hosts, entry.host))) &&
        (entry.after === undefined || (line(entry.after) && seen.has(entry.after))) &&
        Array.isArray(entry.command) &&
        entry.command.length > 0 &&
        entry.command.every(line),
      "Each service needs a unique name, a configured host or null, an earlier `after` " +
        "and a command argv.",
    );
    seen.add(entry.name);
    return entry as unknown as Service;
  });
}

function argv(service: Service, hosts: Record<string, Host>): [string, string[]] {
  if (service.host === null) return [service.command[0]!, service.command.slice(1)];
  const host = hosts[service.host]!;
  const remote =
    host.os === "win32"
      ? [
          "powershell.exe",
          ...powershellArgs(`& ${service.command.map(psQuote).join(" ")}\nexit $LASTEXITCODE`),
        ].join(" ")
      : service.command.map(shellQuote).join(" ");
  return [
    "ssh",
    [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      host.ssh,
      remote,
    ],
  ];
}

function remoteNodeArgs(host: Host, payloadValue: unknown): string[] {
  const payload = Buffer.from(JSON.stringify(payloadValue)).toString("base64");
  const nodeArgv = [...host.node, "--input-type=module-typescript", "-", payload];
  let command: string;
  if (host.os === "win32") {
    const env = Object.entries(host.env)
      .map(([key, value]) => `$env:${key}=${psQuote(value)}`)
      .join("\n");
    const script = `${env}\n& ${nodeArgv.map(psQuote).join(" ")}\nexit $LASTEXITCODE`;
    command = ["powershell.exe", ...powershellArgs(script)].join(" ");
  } else {
    const env = Object.entries(host.env).map(([key, value]) => shellQuote(`${key}=${value}`));
    command = ["env", ...env, ...nodeArgv.map(shellQuote)].join(" ");
    if (host.loginShell) {
      command = `bash -lc ${shellQuote(command)}`;
    }
  }
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    host.ssh,
    command,
  ];
}

function outcome(name: string, stdout: string, code: number | null): Outcome {
  for (const text of stdout.trim().split(/\r?\n/).reverse()) {
    try {
      const value: unknown = JSON.parse(text);
      if (record(value) && typeof value.state === "string" && STATES.includes(value.state)) {
        const field = (key: string) => {
          const item = value[key];
          return typeof item === "string" ? item : null;
        };
        const state = value.state as State;
        return { name, state, from: field("from"), to: field("to"), detail: field("detail") };
      }
    } catch {
      // Not the result line.
    }
  }
  const detail = `The updater exited ${code ?? "on a signal"} without a result.`;
  return { name, state: "failed", from: null, to: null, detail };
}

function runService(service: Service, hosts: Record<string, Host>): Promise<Outcome> {
  const [command, args] = argv(service, hosts);
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-65_536);
    });
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(`[${service.name}] ${chunk}`));
    const timer = setTimeout(() => child.kill("SIGTERM"), SERVICE_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ name: service.name, state: "failed", from: null, to: null, detail: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(outcome(service.name, stdout, code));
    });
  });
}

// Self-contained Node payload executed locally on Mac and remotely over SSH on Linux/Windows hosts.
// Updates PATH-installed `agy` (via `agy update`) and aiup-managed `codex`/`pi` (via
// `aiup only --no-install --no-sudo --plain ...`) without hanging or printing secrets.
const CLI_UPDATE_PAYLOAD = `
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const request = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
const dryRun = Boolean(request.dryRun);
const idleGate = Boolean(request.idleGate);
const isWin = process.platform === "win32";
const home = os.homedir();

function buildEnv() {
  const env = { ...process.env, NO_COLOR: "1" };
  if (!isWin) env.TERM = "dumb";
  const current = (env.PATH || env.Path || "").split(path.delimiter).filter(Boolean);
  const extras = isWin
    ? [
        path.join(home, ".local", "bin"),
        path.join(home, ".local", "share", "aiup", "npm", "bin"),
        ...(env.LOCALAPPDATA
          ? [
              path.join(env.LOCALAPPDATA, "aiup", "npm", "bin"),
              path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin"),
            ]
          : []),
        ...(env.APPDATA ? [path.join(env.APPDATA, "npm")] : []),
      ]
    : [
        path.join(home, ".local", "bin"),
        path.join(home, ".local", "share", "aiup", "npm", "bin"),
        path.join(home, ".cargo", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
      ];
  const seen = new Set(current.map((entry) => (isWin ? entry.toLowerCase() : entry)));
  for (const dir of extras) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    try {
      if (fs.statSync(dir).isDirectory()) {
        current.push(dir);
        seen.add(key);
      }
    } catch {
      // Directory does not exist on this host.
    }
  }
  env.PATH = current.join(path.delimiter);
  if (isWin && "Path" in env) delete env.Path;
  return env;
}

const toolEnv = buildEnv();

function psQuoteLocal(value) {
  return "'" + String(value).replace(/['\\u2018\\u2019\\u201a\\u201b]/g, "$&$&") + "'";
}

function findExecutable(name) {
  const dirs = (toolEnv.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = isWin ? [".exe", ".cmd", ".bat", ".ps1"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  if (isWin) {
    const res = cp.spawnSync("where.exe", [name], {
      env: toolEnv,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout) {
      for (const rawLine of res.stdout.split(/\\r?\\n/)) {
        const candidate = rawLine.trim();
        if (!candidate) continue;
        const lower = candidate.toLowerCase();
        if (exts.some((ext) => lower.endsWith(ext))) {
          try {
            if (fs.statSync(candidate).isFile()) return candidate;
          } catch {
            // Skip invalid candidate.
          }
        }
      }
    }
  }
  return null;
}

function execTool(binPath, args, timeoutMs) {
  return new Promise((resolve) => {
    let command = binPath;
    let spawnArgs = args;
    if (isWin) {
      const ext = path.extname(binPath).toLowerCase();
      if (ext !== ".exe" && ext !== ".com") {
        const invoked = [psQuoteLocal(binPath), ...args.map(psQuoteLocal)].join(" ");
        const script =
          "$ErrorActionPreference='Continue'\\n" +
          "$ProgressPreference='SilentlyContinue'\\n" +
          "& " +
          invoked +
          "\\nexit $LASTEXITCODE";
        command = "powershell.exe";
        spawnArgs = [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64"),
        ];
      }
    }
    const child = cp.spawn(command, spawnArgs, {
      env: toolEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let exitCode = null;
    let drainTimer = null;
    let killGraceTimer = null;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-65_536);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-65_536);
    });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (drainTimer) clearTimeout(drainTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      resolve({ code, stdout, stderr, timedOut });
    };
    const killTree = () => {
      if (isWin && child.pid) {
        try {
          cp.spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } catch {
          // Best-effort process-tree cleanup.
        }
        try {
          child.kill();
        } catch {
          // Process may have already exited.
        }
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          // Process may have already exited.
        }
        setTimeout(() => {
          if (!settled) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Process may have already exited.
            }
          }
        }, 2000).unref();
      }
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree();
      killGraceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(exitCode);
      }, 3000);
      killGraceTimer.unref();
    }, timeoutMs);
    child.on("error", (error) => {
      stderr = error && error.message ? error.message : String(error);
      finish(-1);
    });
    // Windows updaters can leave detached grandchildren holding inherited stdout/stderr handles;
    // drain briefly after exit instead of hanging forever waiting for 'close'.
    child.on("exit", (code) => {
      exitCode = code;
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, 2000);
      drainTimer.unref();
    });
    child.on("close", (code) => {
      finish(code ?? exitCode);
    });
  });
}

function stripAnsi(text) {
  return String(text || "").replace(/\\x1B\\[[0-?]*[ -/]*[@-~]/g, "");
}

function sanitizeDetail(text, fallback) {
  const cleaned = stripAnsi(text)
    .split(/\\r?\\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !entry.startsWith("#< CLIXML"));
  if (cleaned.length === 0) return fallback;
  const chosen = cleaned[cleaned.length - 1]
    .replace(/Bearer\\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\\b(?:sk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_-]{8,}\\b/g, "[redacted]")
    .replace(/(token|api[_-]?key|secret|password)\\s*[:=]\\s*\\S+/gi, "$1=[redacted]")
    .replace(/(https?:\\/\\/)[^\\s/@]+@/gi, "$1[redacted]@")
    .replace(/\\s+/g, " ")
    .trim();
  return chosen.length > 0 ? chosen.slice(0, 140) : fallback;
}

function parseVersion(text) {
  const lines = stripAnsi(text)
    .split(/\\r?\\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const first of lines.slice(0, 3)) {
    const match = /\\bv?(\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z._-]+)?)\\b/.exec(first);
    if (match) return match[1];
  }
  if (lines[0] && lines[0].length <= 48 && /\\d/.test(lines[0])) return lines[0];
  return null;
}

async function readVersion(binPath) {
  if (!binPath) return null;
  const res = await execTool(binPath, ["--version"], 15_000);
  return parseVersion(res.stdout || res.stderr);
}

function detectActiveTools() {
  const active = new Set();
  if (!idleGate) return active;
  if (isWin) {
    const res = cp.spawnSync("tasklist", ["/FO", "CSV", "/NH"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout) {
      for (const rawLine of res.stdout.split(/\\r?\\n/)) {
        const match = /^"([^"]+)"/.exec(rawLine.trim());
        if (!match) continue;
        const name = match[1].toLowerCase();
        if (name === "agy.exe") active.add("agy");
        if (name === "codex.exe") active.add("codex");
        if (name === "pi.exe") active.add("pi");
      }
    }
    return active;
  }
  const res = cp.spawnSync("ps", ["-eo", "comm=,args="], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (res.status === 0 && res.stdout) {
    const ignore = /tjn-hosts|cli-update|\\baiup\\b|--input-type=module-typescript/i;
    for (const rawLine of res.stdout.split(/\\r?\\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || ignore.test(trimmed)) continue;
      const space = trimmed.search(/\\s/);
      const comm = (space === -1 ? trimmed : trimmed.slice(0, space)).replace(/^-/, "");
      const args = space === -1 ? "" : trimmed.slice(space + 1);
      const base = path.basename(comm).toLowerCase();
      if (base === "agy") active.add("agy");
      if (
        base === "codex" ||
        ((base === "node" || base === "bun") && /(?:^|[\\s/])(?:@openai\\/codex|codex)(?:[\\s/]|$)/i.test(args))
      ) {
        active.add("codex");
      }
      if (
        base === "pi" ||
        ((base === "node" || base === "bun") && /pi-coding-agent/i.test(args))
      ) {
        active.add("pi");
      }
    }
  }
  return active;
}

async function readAiupInventory(aiupPath) {
  const res = await execTool(aiupPath, ["inventory", "--json"], 20_000);
  if (res.code !== 0) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    if (parsed && Array.isArray(parsed.items)) return parsed.items;
  } catch {
    // Older aiup or non-JSON output; caller falls back to PATH detection.
  }
  return null;
}

async function updateAgy(active) {
  const agyPath = findExecutable("agy");
  if (!agyPath) {
    return { tool: "agy", state: "skipped", from: null, to: null, detail: "not installed on PATH" };
  }
  const before = await readVersion(agyPath);
  if (dryRun) {
    return {
      tool: "agy",
      state: "skipped",
      from: before,
      to: before,
      detail: "dry-run (would run agy update)",
    };
  }
  if (active.has("agy")) {
    return {
      tool: "agy",
      state: "held",
      from: before,
      to: before,
      detail: "agy process is active",
    };
  }
  const res = await execTool(agyPath, ["update"], 300_000);
  const after = await readVersion(findExecutable("agy") || agyPath);
  if (res.timedOut) {
    return {
      tool: "agy",
      state: "failed",
      from: before,
      to: after ?? before,
      detail: "agy update timed out after 300s",
    };
  }
  if (res.code !== 0) {
    return {
      tool: "agy",
      state: "failed",
      from: before,
      to: after ?? before,
      detail: sanitizeDetail(res.stderr || res.stdout, "agy update exited " + String(res.code)),
    };
  }
  if (before && after && before !== after) {
    return { tool: "agy", state: "updated", from: before, to: after, detail: null };
  }
  return { tool: "agy", state: "current", from: before, to: after ?? before, detail: null };
}

async function updateAiupTools(active) {
  const names = ["codex", "pi"];
  const aiupPath = findExecutable("aiup");
  const initial = new Map();
  for (const name of names) {
    const bin = findExecutable(name);
    initial.set(name, { bin, version: await readVersion(bin) });
  }
  if (!aiupPath) {
    return names.map((name) => {
      const info = initial.get(name);
      return {
        tool: name,
        state: "skipped",
        from: info.version,
        to: info.version,
        detail: info.bin ? "aiup not installed" : "not installed on PATH",
      };
    });
  }
  const inventory = await readAiupInventory(aiupPath);
  const results = new Map();
  const toUpdate = [];
  for (const name of names) {
    const info = initial.get(name);
    let before = info.version;
    if (inventory !== null) {
      const matches = inventory.filter(
        (item) => item && (item.id === name || item.catalog_id === name),
      );
      const managed = matches.some((item) => item.managed === true);
      if (!before) {
        const versioned = matches.find(
          (item) => typeof item.version === "string" && item.version.trim().length > 0,
        );
        if (versioned) before = parseVersion(versioned.version) || versioned.version.trim();
      }
      info.version = before;
      if (!managed) {
        results.set(name, {
          tool: name,
          state: "skipped",
          from: before,
          to: before,
          detail: info.bin || matches.length > 0 ? "not managed by aiup" : "not installed",
        });
        continue;
      }
    } else if (!info.bin) {
      results.set(name, {
        tool: name,
        state: "skipped",
        from: null,
        to: null,
        detail: "not installed on PATH",
      });
      continue;
    }
    if (dryRun) {
      results.set(name, {
        tool: name,
        state: "skipped",
        from: before,
        to: before,
        detail: "dry-run (would run aiup only " + name + ")",
      });
      continue;
    }
    if (active.has(name)) {
      results.set(name, {
        tool: name,
        state: "held",
        from: before,
        to: before,
        detail: name + " process is active",
      });
      continue;
    }
    toUpdate.push(name);
  }
  if (toUpdate.length > 0) {
    const res = await execTool(
      aiupPath,
      ["only", "--no-install", "--no-sudo", "--plain", ...toUpdate],
      300_000,
    );
    let afterInventory;
    for (const name of toUpdate) {
      const info = initial.get(name);
      const before = info.version;
      let after = await readVersion(findExecutable(name) || info.bin);
      if (!after) {
        if (afterInventory === undefined) afterInventory = await readAiupInventory(aiupPath);
        const versioned = afterInventory?.find(
          (item) =>
            item &&
            (item.id === name || item.catalog_id === name) &&
            typeof item.version === "string" &&
            item.version.trim().length > 0,
        );
        if (versioned) after = parseVersion(versioned.version) || versioned.version.trim();
      }
      if (before && after && before !== after) {
        results.set(name, {
          tool: name,
          state: "updated",
          from: before,
          to: after,
          detail:
            res.code !== 0 ? "updated before aiup exited " + String(res.code ?? "error") : null,
        });
      } else if (res.timedOut) {
        results.set(name, {
          tool: name,
          state: "failed",
          from: before,
          to: after ?? before,
          detail: "aiup only timed out after 300s",
        });
      } else if (res.code !== 0) {
        results.set(name, {
          tool: name,
          state: "failed",
          from: before,
          to: after ?? before,
          detail: sanitizeDetail(res.stderr || res.stdout, "aiup only exited " + String(res.code)),
        });
      } else {
        results.set(name, {
          tool: name,
          state: "current",
          from: before,
          to: after ?? before,
          detail: null,
        });
      }
    }
  }
  return names.map((name) => results.get(name));
}

try {
  const active = detectActiveTools();
  const agy = await updateAgy(active);
  const aiupTools = await updateAiupTools(active);
  console.log(JSON.stringify({ tools: [agy, ...aiupTools] }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`;

function parseCliHostOutcome(
  hostName: string,
  stdout: string,
  stderr: string,
  code: number | null,
): CliHostOutcome {
  for (const text of stdout.trim().split(/\r?\n/).reverse()) {
    try {
      const value: unknown = JSON.parse(text);
      if (record(value) && Array.isArray(value.tools)) {
        const tools: CliToolOutcome[] = [];
        let valid = true;
        for (const item of value.tools) {
          if (
            record(item) &&
            typeof item.tool === "string" &&
            (CLI_TOOLS as readonly string[]).includes(item.tool) &&
            typeof item.state === "string" &&
            CLI_STATES.includes(item.state)
          ) {
            tools.push({
              tool: item.tool as CliToolOutcome["tool"],
              state: item.state as CliToolState,
              from: typeof item.from === "string" ? item.from : null,
              to: typeof item.to === "string" ? item.to : null,
              detail: typeof item.detail === "string" ? item.detail : null,
            });
          } else {
            valid = false;
            break;
          }
        }
        if (valid && tools.length > 0) {
          return { host: hostName, tools, error: null };
        }
      }
    } catch {
      // Not the JSON result line.
    }
  }
  const firstErr = stderr
    .trim()
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && !entry.startsWith("#< CLIXML"));
  return {
    host: hostName,
    tools: [],
    error: firstErr
      ? firstErr.slice(0, 160)
      : `CLI updater exited ${code ?? "on a signal"} without a result.`,
  };
}

function runCliUpdateOnTarget(
  hostName: string,
  host: Host | null,
  payload: { dryRun: boolean; idleGate: boolean },
): Promise<CliHostOutcome> {
  const [command, args] =
    host === null
      ? [
          process.execPath,
          [
            "--input-type=module-typescript",
            "-",
            Buffer.from(JSON.stringify(payload)).toString("base64"),
          ],
        ]
      : ["ssh", remoteNodeArgs(host, payload)];
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-65_536);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-16_384);
    });
    child.stdin.on("error", () => {
      // Remote ssh may close stdin early on connection error.
    });
    child.stdin.end(CLI_UPDATE_PAYLOAD);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, CLI_HOST_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ host: hostName, tools: [], error: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          host: hostName,
          tools: [],
          error: `CLI update timed out after ${Math.round(CLI_HOST_TIMEOUT_MS / 60_000)}m.`,
        });
        return;
      }
      resolve(parseCliHostOutcome(hostName, stdout, stderr, code));
    });
  });
}

function formatToolOutcome(item: CliToolOutcome): string {
  const versionText =
    item.state === "updated"
      ? ` (${item.from ?? "?"} -> ${item.to ?? "?"})`
      : item.state === "failed" && item.from && item.to && item.from !== item.to
        ? ` (${item.from} -> ${item.to})`
        : item.to || item.from
          ? ` (${item.to ?? item.from})`
          : "";
  const detailText = item.detail ? ` - ${item.detail}` : "";
  return `${item.tool}: ${item.state}${versionText}${detailText}`;
}

export function printCliOutcomes(outcomes: readonly CliHostOutcome[]): void {
  for (const hostOutcome of outcomes) {
    if (hostOutcome.error !== null) {
      console.log(`${hostOutcome.host}: failed - ${hostOutcome.error}`);
      continue;
    }
    console.log(`${hostOutcome.host}:`);
    for (const tool of hostOutcome.tools) {
      console.log(`  ${formatToolOutcome(tool)}`);
    }
  }
}

function cliExitCode(outcomes: readonly CliHostOutcome[]): number {
  if (
    outcomes.some(
      (hostOutcome) =>
        hostOutcome.error !== null || hostOutcome.tools.some((tool) => tool.state === "failed"),
    )
  ) {
    return 1;
  }
  if (outcomes.some((hostOutcome) => hostOutcome.tools.some((tool) => tool.state === "held"))) {
    return 3;
  }
  return 0;
}

export async function runCliUpdateTargets(
  hosts: Record<string, Host>,
  selectedHosts: readonly string[],
  options: CliUpdateOptions = {},
): Promise<CliHostOutcome[]> {
  const payload = {
    dryRun: options.dryRun === true,
    idleGate: options.idleGate === true,
  };
  const targets: Array<{ name: string; host: Host | null }> = [
    ...(options.includeLocal ? [{ name: "local", host: null }] : []),
    ...selectedHosts.map((name) => ({ name, host: hosts[name]! })),
  ];
  return Promise.all(
    targets.map((target) => runCliUpdateOnTarget(target.name, target.host, payload)),
  );
}

export async function cliUpdate(
  hosts: Record<string, Host>,
  selectedHosts: readonly string[],
  options: CliUpdateOptions = {},
): Promise<number> {
  const outcomes = await runCliUpdateTargets(hosts, selectedHosts, options);
  printCliOutcomes(outcomes);
  return cliExitCode(outcomes);
}

export async function servicesUpdate(
  list: Service[],
  hosts: Record<string, Host>,
  resultFile: string,
  options: ServicesUpdateOptions = {},
) {
  const withClis = options.withClis !== false;
  const idleGate = options.idleGate !== false;
  let serviceOutcomes: Outcome[] = [];
  if (list.length === 0) {
    console.log("No services are configured in hosts.json.");
  } else {
    const started = new Map<string, Promise<Outcome>>();
    for (const service of list) {
      const before = service.after === undefined ? undefined : started.get(service.after)!;
      started.set(
        service.name,
        (async () => {
          const dependency = before === undefined ? undefined : await before;
          if (dependency && dependency.state !== "updated" && dependency.state !== "current") {
            const detail = `Waits for ${dependency.name}, which is ${dependency.state}.`;
            const held: Outcome = {
              name: service.name,
              state: "held",
              from: null,
              to: null,
              detail,
            };
            return held;
          }
          return runService(service, hosts);
        })(),
      );
    }
    serviceOutcomes = await Promise.all(started.values());
    for (const item of serviceOutcomes) {
      const versions = item.from || item.to ? ` (${item.from ?? "?"} -> ${item.to ?? "?"})` : "";
      console.log(
        `${item.name}: ${item.state}${versions}${item.detail ? ` - ${item.detail}` : ""}`,
      );
    }
  }

  let cliOutcomes: CliHostOutcome[] = [];
  if (withClis) {
    console.log("Updating coding-agent CLIs across fleet...");
    cliOutcomes = await runCliUpdateTargets(hosts, Object.keys(hosts), {
      dryRun: false,
      idleGate,
      includeLocal: true,
    });
    printCliOutcomes(cliOutcomes);
  }

  await NodeFSP.mkdir(NodePath.dirname(resultFile), { recursive: true });
  const body = {
    finishedAt: new Date().toISOString(),
    services: serviceOutcomes,
    ...(withClis ? { clis: cliOutcomes } : {}),
  };
  await NodeFSP.writeFile(`${resultFile}.tmp`, `${JSON.stringify(body, null, 2)}\n`, {
    mode: 0o600,
  });
  await NodeFSP.rename(`${resultFile}.tmp`, resultFile);
  const serviceCode = serviceOutcomes.some((item) => item.state === "failed")
    ? 1
    : serviceOutcomes.some((item) => item.state === "held")
      ? 3
      : 0;
  const cliCode = withClis ? cliExitCode(cliOutcomes) : 0;
  if (serviceCode === 1 || cliCode === 1) return 1;
  if (serviceCode === 3 || cliCode === 3) return 3;
  return 0;
}
