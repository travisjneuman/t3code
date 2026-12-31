// Fork add-on(fleet-service-updates): runs the service updaters listed in the private hosts.json
// `services` array and updates PATH-installed coding-agent CLIs (`agy`, `codex`, `pi`, `claude`)
// across configured hosts and the local Mac. Each service updater owns its own idle gate, lock and
// restart, and prints one JSON line `{state, from, to, detail}` last on stdout, with state
// updated | current | held | failed.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers -- tjn-hosts runs as plain Node without an Effect runtime.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  powershellArgs,
  psQuote,
  record,
  requireState,
  shellQuote,
  sshControlMasterArgs,
  type Host,
} from "./remote.ts";

type State = "updated" | "current" | "held" | "failed";
export type CliToolName =
  | "agy"
  | "codex"
  | "pi"
  | "claude"
  | "agent-browser"
  | "agent-desktop"
  | "opencode"
  | "aiup";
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
  tool: CliToolName;
  state: CliToolState;
  from: string | null;
  to: string | null;
  detail: string | null;
  shadowedPaths?: string[];
}

export interface CliHostOutcome {
  host: string;
  tools: CliToolOutcome[];
  error: string | null;
}

export interface CliToolParity {
  tool: CliToolName;
  status: "ok" | "DRIFT";
  version: string | null;
  versions: Record<string, string>;
  missingHosts: string[];
  unreachableHosts: string[];
}

export interface CliUpdateOptions {
  dryRun?: boolean;
  idleGate?: boolean;
  includeLocal?: boolean;
  cliTools?: readonly CliToolName[];
  fullAiup?: boolean;
}

export interface ServicesUpdateOptions {
  withClis?: boolean;
  idleGate?: boolean;
  cliTools?: readonly CliToolName[];
  fullAiup?: boolean;
}

// Updaters wait up to 20 minutes for their service to go idle before they hold.
const SERVICE_TIMEOUT_MS = 45 * 60 * 1000;
const fullAiupScope = new NodeAsyncHooks.AsyncLocalStorage<boolean>();

export function withFullAiupDefault<T>(enabled: boolean, fn: () => T): T {
  return fullAiupScope.run(enabled, fn);
}
// Per-host CLI update ceiling (agy + aiup update + claude update + version probes).
const CLI_HOST_TIMEOUT_MS = 12 * 60 * 1000;
const STATES: readonly string[] = ["updated", "current", "held", "failed"];
const CLI_STATES: readonly string[] = ["updated", "current", "skipped", "held", "failed"];
export const DEFAULT_CLI_TOOLS: readonly CliToolName[] = ["agy", "codex", "pi", "claude"];
export const EXTENDED_AIUP_CLI_TOOLS: readonly CliToolName[] = [
  "agent-browser",
  "agent-desktop",
  "opencode",
  "aiup",
];
export const FULL_CLI_TOOLS: readonly CliToolName[] = [
  ...DEFAULT_CLI_TOOLS,
  ...EXTENDED_AIUP_CLI_TOOLS,
];
const CLI_TOOLS: readonly CliToolName[] = FULL_CLI_TOOLS;
const line = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value);

function normalizeCliTools(raw: unknown): CliToolName[] | undefined {
  if (raw === undefined) return undefined;
  requireState(
    Array.isArray(raw) &&
      raw.every(
        (item): item is CliToolName =>
          typeof item === "string" && (CLI_TOOLS as readonly string[]).includes(item),
      ),
    `cliTools must be an array of supported tools (${CLI_TOOLS.join(", ")}).`,
  );
  return [...new Set(raw)];
}

async function readConfiguredCliTools(): Promise<CliToolName[] | undefined> {
  const configPath = NodePath.join(NodeOS.homedir(), ".config", "t3code-fork", "hosts.json");
  let rawText: string;
  try {
    rawText = await NodeFSP.readFile(configPath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  return record(parsed) ? normalizeCliTools(parsed.cliTools) : undefined;
}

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
  let remote: string;
  if (host.os === "win32") {
    const cmd0 = NodePath.win32.basename(service.command[0]!).toLowerCase();
    const isPowerShell =
      cmd0 === "powershell" || cmd0 === "powershell.exe" || cmd0 === "pwsh" || cmd0 === "pwsh.exe";
    const directSafe = isPowerShell && service.command.every((arg) => !/[$`"'&|<>^%()]/.test(arg));
    if (directSafe) {
      // Avoid PowerShell-in-PowerShell: invoke the configured PowerShell executable directly.
      remote = service.command.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ");
    } else {
      remote = [
        "powershell.exe",
        ...powershellArgs(`& ${service.command.map(psQuote).join(" ")}\nexit $LASTEXITCODE`),
      ].join(" ");
    }
  } else {
    remote = service.command.map(shellQuote).join(" ");
  }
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
      ...sshControlMasterArgs(),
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
    ...sshControlMasterArgs(),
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
// Updates PATH-installed `agy` (via `agy update`), aiup-managed tools (via `aiup only`, probing
// `sudo -n true` on POSIX to omit `--no-sudo` when passwordless sudo works), `aiup self-update
// --plain`, and native `claude update` without hanging or printing secrets.
const CLI_UPDATE_PAYLOAD = `
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const request = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
const dryRun = Boolean(request.dryRun);
const idleGate = Boolean(request.idleGate);
const requestedTools = Array.isArray(request.tools)
  ? request.tools.filter((name) => typeof name === "string")
  : ["agy", "codex", "pi", "claude"];
const isWin = process.platform === "win32";
const home = os.homedir();

function buildEnv() {
  const env = {
    ...process.env,
    NO_COLOR: "1",
    DO_NOT_TRACK: "1",
    DISABLE_TELEMETRY: "1",
    TELEMETRY_DISABLED: "1",
    OPENCODE_DISABLE_TELEMETRY: "1",
  };
  if (!isWin) env.TERM = "dumb";
  const current = (env.PATH || env.Path || "").split(path.delimiter).filter(Boolean);
  const extras = isWin
    ? [
        path.join(home, ".local", "bin"),
        path.join(home, ".claude", "local"),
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
        path.join(home, ".claude", "local"),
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

let cachedPosixPasswordlessSudo = null;
function hasPasswordlessSudo() {
  if (isWin) return true;
  if (cachedPosixPasswordlessSudo !== null) return cachedPosixPasswordlessSudo;
  const res = cp.spawnSync("sudo", ["-n", "true"], {
    env: toolEnv,
    stdio: "ignore",
    timeout: 3000,
  });
  cachedPosixPasswordlessSudo = !res.error && res.status === 0;
  return cachedPosixPasswordlessSudo;
}

function psQuoteLocal(value) {
  return "'" + String(value).replace(/['\\u2018\\u2019\\u201a\\u201b]/g, "$&$&") + "'";
}

const WRAPPER_MAX_BYTES = 8192;
const REVERSE_LAUNCHER_MAX_BYTES = 512;
const GENERIC_SYSTEM_DIRS = new Set([
  "/",
  "/bin",
  "/sbin",
  "/usr/bin",
  "/usr/sbin",
  "c:/windows",
  "c:/windows/system32",
]);

function normalizeSlashes(value) {
  return String(value).replace(/\\\\/g, "/");
}

function normalizeDirKey(dirPath) {
  const resolved = path.resolve(dirPath);
  return isWin ? resolved.toLowerCase() : resolved;
}

function resolveRealPath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function isKnownWrapperDir(filePath) {
  const norm = normalizeSlashes(filePath).toLowerCase();
  return (
    norm.includes("/aihomeproxy/") ||
    norm.includes("/agent-accounts/bin/") ||
    norm.includes("/shims/")
  );
}

function readSmallTextFile(filePath, maxBytes) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
    const buf = fs.readFileSync(filePath);
    if (buf.length === 0 || buf.length > maxBytes || buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function isWrapperScriptText(text) {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith("#!") ||
    /@echo\\b/i.test(text) ||
    /\\b(?:exec|call|cmd(?:\\.exe)?)\\s+/i.test(text) ||
    /(?:^|[\\r\\n])\\s*&\\s+["']?[^\\s"']+/.test(text)
  );
}

function bodyContainsPath(normBody, normBodyLower, candidatePath) {
  if (!candidatePath) return false;
  const normCand = normalizeSlashes(candidatePath).replace(/\\/+$/, "");
  if (!normCand) return false;
  if (isWin) {
    const candLower = normCand.toLowerCase();
    if (normBodyLower.includes(candLower)) return true;
    const winVars = [
      ["%userprofile%", home],
      ["%appdata%", toolEnv.APPDATA],
      ["%localappdata%", toolEnv.LOCALAPPDATA],
    ];
    for (const [token, base] of winVars) {
      if (!base) continue;
      const normBase = normalizeSlashes(base).replace(/\\/+$/, "").toLowerCase();
      if (normBase && candLower.startsWith(normBase + "/")) {
        if (normBodyLower.includes(token + candLower.slice(normBase.length))) return true;
      }
    }
    return false;
  }
  if (normBody.includes(normCand)) return true;
  const normHome = normalizeSlashes(home).replace(/\\/+$/, "");
  if (normHome && normCand.startsWith(normHome + "/")) {
    const rel = normCand.slice(normHome.length);
    if (
      normBody.includes("$HOME" + rel) ||
      normBody.includes("$" + "{HOME}" + rel) ||
      normBody.includes("~" + rel)
    ) {
      return true;
    }
  }
  return false;
}

// Returns "explicit", "generic", or null so PATH-forwarding wrappers only cover one downstream hop.
function isIntentionalWrapper(wrapperEntry, targetEntry, opts) {
  const text = readSmallTextFile(wrapperEntry.candidate, opts.maxBytes);
  if (text === null) return null;
  const body = text.replace(/^#!.*(?:\\r?\\n|$)/, "");
  const normBody = normalizeSlashes(body);
  const normBodyLower = normBody.toLowerCase();

  if (isWrapperScriptText(text)) {
    const targetPaths = [targetEntry.candidate, targetEntry.real, ...targetEntry.aliases];
    for (const refPath of targetPaths) {
      if (bodyContainsPath(normBody, normBodyLower, refPath)) return "explicit";
      const parentDir = path.dirname(refPath);
      const parentKey = normalizeSlashes(parentDir).replace(/\\/+$/, "").toLowerCase();
      if (parentKey && !GENERIC_SYSTEM_DIRS.has(parentKey)) {
        if (bodyContainsPath(normBody, normBodyLower, parentDir)) return "explicit";
      }
    }
    if (/\\baiup\\b/i.test(body)) return "explicit";
    if (opts.allowNodeModules && normBodyLower.includes("node_modules")) return "explicit";
    if (
      opts.allowTinySystemDelegation &&
      (normBody.includes("/usr/local/bin/") || normBody.includes("/.local/bin/"))
    ) {
      return "explicit";
    }
    const stripsPathAndForwards =
      /(?:^|[\\r\\n;\\s])(?:export\\s+|set\\s+"?)?PATH\\s*=/i.test(body) &&
      /\\b(?:exec|call|cmd(?:\\.exe)?)\\s+/i.test(body);
    if (stripsPathAndForwards) return "generic";
  }

  if (wrapperEntry.aliases.some(isKnownWrapperDir) || isKnownWrapperDir(wrapperEntry.real)) {
    return "generic";
  }
  return null;
}

function detectShadowedPaths(matches) {
  if (matches.length <= 1) return [];
  const unique = [];
  const byRealKey = new Map();
  for (const item of matches) {
    const existing = byRealKey.get(item.realKey);
    if (existing) {
      existing.aliases.push(item.candidate);
      continue;
    }
    const entry = {
      candidate: item.candidate,
      real: item.real,
      realKey: item.realKey,
      aliases: [item.candidate],
      genericForwardUsed: false,
    };
    byRealKey.set(item.realKey, entry);
    unique.push(entry);
  }
  if (unique.length <= 1) return [];

  const chain = [unique[0]];
  const shadowedPaths = [];
  for (const item of unique.slice(1)) {
    let wrappedForward = false;
    let wrappedReverse = false;
    for (const known of chain) {
      const forward = isIntentionalWrapper(known, item, {
        maxBytes: WRAPPER_MAX_BYTES,
        allowNodeModules: true,
        allowTinySystemDelegation: false,
      });
      if (forward === "explicit") {
        wrappedForward = true;
        break;
      }
      if (forward === "generic" && !known.genericForwardUsed) {
        known.genericForwardUsed = true;
        wrappedForward = true;
        break;
      }
      const itemInWrapperDir =
        item.aliases.some(isKnownWrapperDir) || isKnownWrapperDir(item.real);
      const reverse = isIntentionalWrapper(item, known, {
        maxBytes: itemInWrapperDir ? WRAPPER_MAX_BYTES : REVERSE_LAUNCHER_MAX_BYTES,
        allowNodeModules: false,
        allowTinySystemDelegation: true,
      });
      if (reverse !== null) {
        wrappedReverse = true;
        break;
      }
    }
    if (wrappedForward) {
      chain.push(item);
    } else if (!wrappedReverse) {
      shadowedPaths.push(item.candidate);
    }
  }
  return shadowedPaths;
}

function findExecutableInfo(name) {
  const dirs = (toolEnv.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = isWin ? [".exe", ".cmd", ".bat", ".ps1"] : [""];
  const matches = [];
  const seenDirs = new Set();
  for (const dir of dirs) {
    const dirKey = normalizeDirKey(dir);
    // At most one winner per normalized PATH directory so Windows shim pairs never self-shadow.
    if (seenDirs.has(dirKey)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        seenDirs.add(dirKey);
        const real = resolveRealPath(candidate);
        matches.push({ candidate, real, realKey: isWin ? real.toLowerCase() : real });
        break;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  if (isWin && matches.length === 0) {
    const res = cp.spawnSync("where.exe", [name], {
      env: toolEnv,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout) {
      const byDir = new Map();
      for (const rawLine of res.stdout.split(/\\r?\\n/)) {
        const candidate = rawLine.trim();
        if (!candidate) continue;
        const lower = candidate.toLowerCase();
        const extRank = exts.findIndex((ext) => lower.endsWith(ext));
        if (extRank === -1) continue;
        const dirKey = normalizeDirKey(path.dirname(candidate));
        const existing = byDir.get(dirKey);
        if (existing && existing.extRank <= extRank) continue;
        try {
          if (!fs.statSync(candidate).isFile()) continue;
          const real = resolveRealPath(candidate);
          byDir.set(dirKey, {
            extRank,
            candidate,
            real,
            realKey: real.toLowerCase(),
          });
        } catch {
          // Skip invalid candidate.
        }
      }
      for (const entry of byDir.values()) {
        matches.push({ candidate: entry.candidate, real: entry.real, realKey: entry.realKey });
      }
    }
  }
  if (matches.length === 0) return { primary: null, shadowedPaths: [] };
  return { primary: matches[0].candidate, shadowedPaths: detectShadowedPaths(matches) };
}

function findExecutable(name) {
  return findExecutableInfo(name).primary;
}

function isCmdSafeArg(value) {
  return !/[\\r\\n\\0"&|<>^%!]/.test(String(value));
}

function execTool(binPath, args, timeoutMs) {
  return new Promise((resolve) => {
    let command = binPath;
    let spawnArgs = args;
    let windowsVerbatimArguments = false;
    if (isWin) {
      const ext = path.extname(binPath).toLowerCase();
      if ((ext === ".cmd" || ext === ".bat") && isCmdSafeArg(binPath) && args.every(isCmdSafeArg)) {
        // Fast cmd.exe dispatch for npm .cmd/.bat shims without booting a PowerShell CLR host.
        const cmdLine =
          '"' + [binPath, ...args].map((entry) => '"' + String(entry) + '"').join(" ") + '"';
        command = process.env.ComSpec || "cmd.exe";
        spawnArgs = ["/d", "/s", "/c", cmdLine];
        windowsVerbatimArguments = true;
      } else if (ext !== ".exe" && ext !== ".com") {
        // PowerShell only for .ps1 scripts or paths containing cmd metacharacters.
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
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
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
  const ignore = /tjn-hosts|cli-update|--input-type=module-typescript/i;
  if (isWin) {
    const psScript = [
      "$ErrorActionPreference='Stop'",
      "$ProgressPreference='SilentlyContinue'",
      "@(Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine,ExecutablePath) | ConvertTo-Json -Compress -Depth 3",
    ].join("\\n");
    const res = cp.spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(psScript, "utf16le").toString("base64"),
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
    );
    if (res.error || res.status !== 0 || !res.stdout || !res.stdout.trim()) {
      // Fail closed on probe error/timeout so we never overwrite an active CLI session.
      return new Set(requestedTools);
    }
    let parsed;
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch {
      return new Set(requestedTools);
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
      if (!item || item.ProcessId === process.pid || item.ProcessId === process.ppid) continue;
      const name = String(item.Name || "").toLowerCase();
      const cmd = String(item.CommandLine || "");
      const exe = String(item.ExecutablePath || "");
      if (cmd && ignore.test(cmd)) continue;
      if (
        name === "aiup.exe" ||
        ((name === "node.exe" || name === "bun.exe") &&
          /(?:^|[\\s/\\\\])aiup(?:[\\s/\\\\."']|$)/i.test(cmd))
      ) {
        active.add("aiup");
        continue;
      }
      if (cmd && /\\baiup\\b/i.test(cmd)) continue;
      if (name === "agy.exe") active.add("agy");
      if (
        name === "codex.exe" ||
        ((name === "node.exe" || name === "bun.exe") &&
          /(?:^|[\\s/\\\\])(?:@openai[/\\\\]codex|codex)(?:[\\s/\\\\."']|$)/i.test(cmd))
      ) {
        active.add("codex");
      }
      if (
        name === "pi.exe" ||
        ((name === "node.exe" || name === "bun.exe") && /pi-coding-agent/i.test(cmd))
      ) {
        active.add("pi");
      }
      const isClaudeDesktop = /AnthropicClaude/i.test(exe) || /AnthropicClaude/i.test(cmd);
      if (
        !isClaudeDesktop &&
        (name === "claude.exe" ||
          ((name === "node.exe" || name === "bun.exe") &&
            /(?:^|[\\s/\\\\])(?:@anthropic-ai[/\\\\]claude-code|claude-code)(?:[\\s/\\\\."']|$)/i.test(cmd)))
      ) {
        active.add("claude");
      }
      if (
        name === "agent-browser.exe" ||
        ((name === "node.exe" || name === "bun.exe") &&
          /(?:^|[\\s/\\\\])agent-browser(?:[\\s/\\\\."']|$)/i.test(cmd))
      ) {
        active.add("agent-browser");
      }
      if (
        name === "agent-desktop.exe" ||
        ((name === "node.exe" || name === "bun.exe") &&
          /(?:^|[\\s/\\\\])agent-desktop(?:[\\s/\\\\."']|$)/i.test(cmd))
      ) {
        active.add("agent-desktop");
      }
      if (
        name === "opencode.exe" ||
        ((name === "node.exe" || name === "bun.exe") &&
          /(?:^|[\\s/\\\\])opencode(?:[\\s/\\\\."']|$)/i.test(cmd))
      ) {
        active.add("opencode");
      }
    }
    return active;
  }
  const res = cp.spawnSync("ps", ["-eo", "comm=,args="], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (res.error || res.status !== 0 || !res.stdout) {
    // Fail closed on probe error/timeout so we never overwrite an active CLI session.
    return new Set(requestedTools);
  }
  for (const rawLine of res.stdout.split(/\\r?\\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || ignore.test(trimmed)) continue;
    const space = trimmed.search(/\\s/);
    const comm = (space === -1 ? trimmed : trimmed.slice(0, space)).replace(/^-/, "");
    const args = space === -1 ? "" : trimmed.slice(space + 1);
    const base = path.basename(comm).toLowerCase();
    if (
      base === "aiup" ||
      ((base === "node" || base === "bun") && /(?:^|[\\s/])aiup(?:[\\s/]|$)/i.test(args))
    ) {
      active.add("aiup");
      continue;
    }
    if (/\\baiup\\b/i.test(trimmed)) continue;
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
    const isClaudeDesktop = /Claude\\.app/i.test(comm) || /Claude\\.app/i.test(args);
    if (
      !isClaudeDesktop &&
      (base === "claude" ||
        /\\.local\\/share\\/claude\\/versions\\//i.test(comm) ||
        /\\.local\\/share\\/claude\\/versions\\//i.test(args) ||
        ((base === "node" || base === "bun") &&
          /(?:^|[\\s/])(?:@anthropic-ai\\/claude-code|claude-code|claude)(?:[\\s/]|$)/i.test(args)))
    ) {
      active.add("claude");
    }
    if (
      base === "agent-browser" ||
      ((base === "node" || base === "bun") && /(?:^|[\\s/])agent-browser(?:[\\s/]|$)/i.test(args))
    ) {
      active.add("agent-browser");
    }
    if (
      base === "agent-desktop" ||
      ((base === "node" || base === "bun") && /(?:^|[\\s/])agent-desktop(?:[\\s/]|$)/i.test(args))
    ) {
      active.add("agent-desktop");
    }
    if (
      base === "opencode" ||
      ((base === "node" || base === "bun") && /(?:^|[\\s/])opencode(?:[\\s/]|$)/i.test(args))
    ) {
      active.add("opencode");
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

function withShadowed(outcome, shadowedPaths) {
  return shadowedPaths && shadowedPaths.length > 0 ? { ...outcome, shadowedPaths } : outcome;
}

async function updateAgy(active) {
  const found = findExecutableInfo("agy");
  const agyPath = found.primary;
  if (!agyPath) {
    return { tool: "agy", state: "skipped", from: null, to: null, detail: "not installed on PATH" };
  }
  const before = await readVersion(agyPath);
  if (dryRun) {
    return withShadowed(
      {
        tool: "agy",
        state: "skipped",
        from: before,
        to: before,
        detail: "dry-run (would run agy update)",
      },
      found.shadowedPaths,
    );
  }
  if (active.has("agy")) {
    return withShadowed(
      {
        tool: "agy",
        state: "held",
        from: before,
        to: before,
        detail: "agy process is active",
      },
      found.shadowedPaths,
    );
  }
  const res = await execTool(agyPath, ["update"], 300_000);
  const afterInfo = findExecutableInfo("agy");
  const after = await readVersion(afterInfo.primary || agyPath);
  const shadowed = afterInfo.primary ? afterInfo.shadowedPaths : found.shadowedPaths;
  if (res.timedOut) {
    return withShadowed(
      {
        tool: "agy",
        state: "failed",
        from: before,
        to: after ?? before,
        detail: "agy update timed out after 300s",
      },
      shadowed,
    );
  }
  if (res.code !== 0) {
    return withShadowed(
      {
        tool: "agy",
        state: "failed",
        from: before,
        to: after ?? before,
        detail: sanitizeDetail(res.stderr || res.stdout, "agy update exited " + String(res.code)),
      },
      shadowed,
    );
  }
  if (before && after && before !== after) {
    return withShadowed({ tool: "agy", state: "updated", from: before, to: after, detail: null }, shadowed);
  }
  return withShadowed({ tool: "agy", state: "current", from: before, to: after ?? before, detail: null }, shadowed);
}

async function updateNativeClaude(info, active) {
  const claudePath = info.bin;
  const before = info.version;
  if (!claudePath) {
    return withShadowed(
      {
        tool: "claude",
        state: "skipped",
        from: before,
        to: before,
        detail: "not installed on PATH",
      },
      info.shadowedPaths,
    );
  }
  if (dryRun) {
    return withShadowed(
      {
        tool: "claude",
        state: "skipped",
        from: before,
        to: before,
        detail: "dry-run (would run claude update)",
      },
      info.shadowedPaths,
    );
  }
  if (active.has("claude")) {
    return withShadowed(
      {
        tool: "claude",
        state: "held",
        from: before,
        to: before,
        detail: "claude process is active",
      },
      info.shadowedPaths,
    );
  }
  const res = await execTool(claudePath, ["update"], 300_000);
  const afterInfo = findExecutableInfo("claude");
  const after = await readVersion(afterInfo.primary || claudePath);
  const shadowed = afterInfo.primary ? afterInfo.shadowedPaths : info.shadowedPaths;
  if (before && after && before !== after) {
    return withShadowed(
      {
        tool: "claude",
        state: "updated",
        from: before,
        to: after,
        detail:
          res.code !== 0
            ? "updated before claude update exited " + String(res.code ?? "error")
            : null,
      },
      shadowed,
    );
  }
  if (res.timedOut) {
    return withShadowed(
      {
        tool: "claude",
        state: "failed",
        from: before,
        to: after ?? before,
        detail: "claude update timed out after 300s",
      },
      shadowed,
    );
  }
  if (res.code !== 0) {
    return withShadowed(
      {
        tool: "claude",
        state: "failed",
        from: before,
        to: after ?? before,
        detail: sanitizeDetail(res.stderr || res.stdout, "claude update exited " + String(res.code)),
      },
      shadowed,
    );
  }
  return withShadowed({ tool: "claude", state: "current", from: before, to: after ?? before, detail: null }, shadowed);
}

async function updateManagedAndNativeTools(names, active) {
  if (names.length === 0) return new Map();
  const aiupPath = findExecutable("aiup");
  const initial = new Map();
  for (const name of names) {
    const found = findExecutableInfo(name);
    initial.set(name, { bin: found.primary, shadowedPaths: found.shadowedPaths, version: null });
  }
  const inventory = aiupPath ? await readAiupInventory(aiupPath) : null;
  // Seed pre-update versions from aiup inventory to skip redundant --version spawns;
  // probe --version in parallel only for tools missing a version from inventory.
  const versionMissing = [];
  for (const name of names) {
    const info = initial.get(name);
    if (inventory !== null) {
      const matches = inventory.filter(
        (item) => item && (item.id === name || item.catalog_id === name),
      );
      const versioned = matches.find(
        (item) => typeof item.version === "string" && item.version.trim().length > 0,
      );
      if (versioned) {
        info.version = parseVersion(versioned.version) || versioned.version.trim();
      }
    }
    if (!info.version && info.bin) {
      versionMissing.push(name);
    }
  }
  if (versionMissing.length > 0) {
    await Promise.all(
      versionMissing.map(async (name) => {
        const info = initial.get(name);
        info.version = await readVersion(info.bin);
      }),
    );
  }

  const results = new Map();
  const toUpdateAiup = [];
  let nativeClaudeInfo = null;
  let selfUpdateAiupInfo = null;
  for (const name of names) {
    const info = initial.get(name);
    const before = info.version;
    if (aiupPath && inventory !== null) {
      if (name === "aiup") {
        selfUpdateAiupInfo = info;
        continue;
      }
      const matches = inventory.filter(
        (item) => item && (item.id === name || item.catalog_id === name),
      );
      const managed = matches.some((item) => item.managed === true);
      if (!managed) {
        if (name === "claude" && info.bin) {
          nativeClaudeInfo = info;
          continue;
        }
        results.set(
          name,
          withShadowed(
            {
              tool: name,
              state: "skipped",
              from: before,
              to: before,
              detail: info.bin || matches.length > 0 ? "not managed by aiup" : "not installed",
            },
            info.shadowedPaths,
          ),
        );
        continue;
      }
    } else if (!aiupPath) {
      if (name === "claude" && info.bin) {
        nativeClaudeInfo = info;
        continue;
      }
      results.set(
        name,
        withShadowed(
          {
            tool: name,
            state: "skipped",
            from: before,
            to: before,
            detail: info.bin ? "aiup not installed" : "not installed on PATH",
          },
          info.shadowedPaths,
        ),
      );
      continue;
    } else {
      // aiup exists, but inventory --json was unavailable; fall back to PATH detection.
      if (!info.bin) {
        results.set(name, {
          tool: name,
          state: "skipped",
          from: null,
          to: null,
          detail: "not installed on PATH",
        });
        continue;
      }
      if (name === "claude" && !/aiup/i.test(info.bin)) {
        nativeClaudeInfo = info;
        continue;
      }
      if (name === "aiup") {
        selfUpdateAiupInfo = info;
        continue;
      }
    }
    if (dryRun) {
      results.set(
        name,
        withShadowed(
          {
            tool: name,
            state: "skipped",
            from: before,
            to: before,
            detail: "dry-run (would run aiup only " + name + ")",
          },
          info.shadowedPaths,
        ),
      );
      continue;
    }
    if (active.has(name)) {
      results.set(
        name,
        withShadowed(
          {
            tool: name,
            state: "held",
            from: before,
            to: before,
            detail: name + " process is active",
          },
          info.shadowedPaths,
        ),
      );
      continue;
    }
    toUpdateAiup.push(name);
  }

  const runAiupBatch = async () => {
    if (toUpdateAiup.length === 0 || !aiupPath) return;
    const aiupOnlyArgs = ["only", "--no-install"];
    if (!isWin && !hasPasswordlessSudo()) {
      aiupOnlyArgs.push("--no-sudo");
    }
    aiupOnlyArgs.push("--plain", ...toUpdateAiup);
    const res = await execTool(aiupPath, aiupOnlyArgs, 300_000);
    const probed = await Promise.all(
      toUpdateAiup.map(async (name) => {
        const info = initial.get(name);
        const afterInfo = findExecutableInfo(name);
        const after = await readVersion(afterInfo.primary || info.bin);
        const shadowed = afterInfo.primary ? afterInfo.shadowedPaths : info.shadowedPaths;
        return { name, after, shadowed };
      }),
    );
    let afterInventory;
    if (probed.some((entry) => !entry.after)) {
      afterInventory = await readAiupInventory(aiupPath);
    }
    for (const entry of probed) {
      const info = initial.get(entry.name);
      const before = info.version;
      let after = entry.after;
      if (!after && afterInventory) {
        const versioned = afterInventory.find(
          (item) =>
            item &&
            (item.id === entry.name || item.catalog_id === entry.name) &&
            typeof item.version === "string" &&
            item.version.trim().length > 0,
        );
        if (versioned) after = parseVersion(versioned.version) || versioned.version.trim();
      }
      if (before && after && before !== after) {
        results.set(
          entry.name,
          withShadowed(
            {
              tool: entry.name,
              state: "updated",
              from: before,
              to: after,
              detail:
                res.code !== 0 ? "updated before aiup exited " + String(res.code ?? "error") : null,
            },
            entry.shadowed,
          ),
        );
      } else if (res.timedOut) {
        results.set(
          entry.name,
          withShadowed(
            {
              tool: entry.name,
              state: "failed",
              from: before,
              to: after ?? before,
              detail: "aiup only timed out after 300s",
            },
            entry.shadowed,
          ),
        );
      } else if (res.code !== 0) {
        results.set(
          entry.name,
          withShadowed(
            {
              tool: entry.name,
              state: "failed",
              from: before,
              to: after ?? before,
              detail: sanitizeDetail(
                res.stderr || res.stdout,
                "aiup only exited " + String(res.code),
              ),
            },
            entry.shadowed,
          ),
        );
      } else {
        results.set(
          entry.name,
          withShadowed(
            {
              tool: entry.name,
              state: "current",
              from: before,
              to: after ?? before,
              detail: null,
            },
            entry.shadowed,
          ),
        );
      }
    }
  };

  const runSelfUpdateAiup = async () => {
    if (selfUpdateAiupInfo === null || !aiupPath) return;
    const before = selfUpdateAiupInfo.version;
    if (dryRun) {
      results.set(
        "aiup",
        withShadowed(
          {
            tool: "aiup",
            state: "skipped",
            from: before,
            to: before,
            detail: "dry-run (would run aiup self-update)",
          },
          selfUpdateAiupInfo.shadowedPaths,
        ),
      );
      return;
    }
    if (active.has("aiup")) {
      results.set(
        "aiup",
        withShadowed(
          {
            tool: "aiup",
            state: "held",
            from: before,
            to: before,
            detail: "aiup process is active",
          },
          selfUpdateAiupInfo.shadowedPaths,
        ),
      );
      return;
    }
    const res = await execTool(aiupPath, ["self-update", "--plain"], 300_000);
    const afterInfo = findExecutableInfo("aiup");
    const after = await readVersion(afterInfo.primary || aiupPath);
    const shadowed = afterInfo.primary ? afterInfo.shadowedPaths : selfUpdateAiupInfo.shadowedPaths;
    if (before && after && before !== after) {
      results.set(
        "aiup",
        withShadowed(
          {
            tool: "aiup",
            state: "updated",
            from: before,
            to: after,
            detail:
              res.code !== 0
                ? "updated before aiup self-update exited " + String(res.code ?? "error")
                : null,
          },
          shadowed,
        ),
      );
    } else if (res.timedOut) {
      results.set(
        "aiup",
        withShadowed(
          {
            tool: "aiup",
            state: "failed",
            from: before,
            to: after ?? before,
            detail: "aiup self-update timed out after 300s",
          },
          shadowed,
        ),
      );
    } else if (res.code !== 0) {
      results.set(
        "aiup",
        withShadowed(
          {
            tool: "aiup",
            state: "failed",
            from: before,
            to: after ?? before,
            detail: sanitizeDetail(
              res.stderr || res.stdout,
              "aiup self-update exited " + String(res.code),
            ),
          },
          shadowed,
        ),
      );
    } else {
      results.set(
        "aiup",
        withShadowed(
          {
            tool: "aiup",
            state: "current",
            from: before,
            to: after ?? before,
            detail: null,
          },
          shadowed,
        ),
      );
    }
  };

  // Run aiup only before aiup self-update so aiup never replaces its own binary mid-batch.
  await Promise.all([
    runAiupBatch().then(() => runSelfUpdateAiup()),
    nativeClaudeInfo !== null
      ? updateNativeClaude(nativeClaudeInfo, active).then((res) => {
          results.set("claude", res);
        })
      : Promise.resolve(),
  ]);
  return results;
}

try {
  const active = detectActiveTools();
  const byTool = new Map();
  const otherNames = requestedTools.filter((name) => name !== "agy");
  const [agyOutcome, otherResults] = await Promise.all([
    requestedTools.includes("agy") ? updateAgy(active) : Promise.resolve(null),
    updateManagedAndNativeTools(otherNames, active),
  ]);
  if (agyOutcome !== null) {
    byTool.set("agy", agyOutcome);
  }
  for (const [name, outcome] of otherResults) {
    byTool.set(name, outcome);
  }
  const ordered = requestedTools.map((name) => byTool.get(name)).filter(Boolean);
  console.log(JSON.stringify({ tools: ordered }));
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
            const shadowedPaths = Array.isArray(item.shadowedPaths)
              ? item.shadowedPaths.filter(
                  (entry): entry is string => typeof entry === "string" && entry.length > 0,
                )
              : [];
            tools.push({
              tool: item.tool as CliToolOutcome["tool"],
              state: item.state as CliToolState,
              from: typeof item.from === "string" ? item.from : null,
              to: typeof item.to === "string" ? item.to : null,
              detail: typeof item.detail === "string" ? item.detail : null,
              ...(shadowedPaths.length > 0 ? { shadowedPaths } : {}),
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
  payload: { dryRun: boolean; idleGate: boolean; tools: readonly CliToolName[] },
): Promise<CliHostOutcome> {
  if (payload.tools.length === 0) {
    return Promise.resolve({ host: hostName, tools: [], error: null });
  }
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
  const shadowedWarnings: Array<{ host: string; tool: CliToolName; paths: string[] }> = [];
  for (const hostOutcome of outcomes) {
    if (hostOutcome.error !== null) {
      console.log(`${hostOutcome.host}: failed - ${hostOutcome.error}`);
      continue;
    }
    console.log(`${hostOutcome.host}:`);
    for (const tool of hostOutcome.tools) {
      console.log(`  ${formatToolOutcome(tool)}`);
      if (tool.shadowedPaths && tool.shadowedPaths.length > 0) {
        shadowedWarnings.push({
          host: hostOutcome.host,
          tool: tool.tool,
          paths: tool.shadowedPaths,
        });
      }
    }
  }
  if (shadowedWarnings.length > 0) {
    console.log("Shadowed PATH binaries:");
    for (const warning of shadowedWarnings) {
      console.log(`  WARNING ${warning.host} ${warning.tool}: ${warning.paths.join(", ")}`);
    }
  }
}

export function computeCliParity(
  outcomes: readonly CliHostOutcome[],
  tools: readonly CliToolName[] = DEFAULT_CLI_TOOLS,
): CliToolParity[] {
  return tools.map((tool) => {
    const versions: Record<string, string> = {};
    const missingHosts: string[] = [];
    const unreachableHosts: string[] = [];
    for (const hostOutcome of outcomes) {
      if (hostOutcome.error !== null) {
        unreachableHosts.push(hostOutcome.host);
        continue;
      }
      const match = hostOutcome.tools.find((item) => item.tool === tool);
      const finalVersion = match?.to ?? match?.from ?? null;
      if (finalVersion !== null) {
        versions[hostOutcome.host] = finalVersion;
      } else {
        missingHosts.push(hostOutcome.host);
      }
    }
    const uniqueVersions = [...new Set(Object.values(versions))];
    const status = uniqueVersions.length > 1 ? "DRIFT" : "ok";
    return {
      tool,
      status,
      version: status === "ok" ? (uniqueVersions[0] ?? null) : null,
      versions,
      missingHosts,
      unreachableHosts,
    };
  });
}

export function printCliParity(parity: readonly CliToolParity[]): void {
  if (parity.length === 0) return;
  console.log("Fleet CLI Parity:");
  for (const item of parity) {
    const notes: string[] = [];
    if (item.missingHosts.length > 0) {
      notes.push(`not installed on ${item.missingHosts.join(", ")}`);
    }
    if (item.unreachableHosts.length > 0) {
      notes.push(`unreachable: ${item.unreachableHosts.join(", ")}`);
    }
    const noteSuffix = notes.length > 0 ? `; ${notes.join("; ")}` : "";
    if (item.status === "DRIFT") {
      const pairs = Object.entries(item.versions)
        .map(([host, ver]) => `${host}->${ver}`)
        .join(", ");
      console.log(`  ${item.tool}: DRIFT (${pairs}${noteSuffix})`);
      continue;
    }
    const installedCount = Object.keys(item.versions).length;
    if (installedCount === 0 || item.version === null) {
      console.log(`  ${item.tool}: ok (not installed${noteSuffix})`);
    } else {
      const hostWord = installedCount === 1 ? "host" : "hosts";
      console.log(
        `  ${item.tool}: ok (${item.version} across ${installedCount} ${hostWord}${noteSuffix})`,
      );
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

async function resolveDefaultCliTools(
  optionsTools: readonly CliToolName[] | undefined,
  fullAiup?: boolean,
): Promise<CliToolName[]> {
  const fromOptions = normalizeCliTools(optionsTools);
  if (fromOptions !== undefined) return fromOptions;
  if (fullAiup === true) return [...FULL_CLI_TOOLS];
  const fromConfig = await readConfiguredCliTools();
  return fromConfig ?? [...DEFAULT_CLI_TOOLS];
}

function resolveHostCliTools(
  host: Host,
  defaultTools: readonly CliToolName[],
  fullAiup?: boolean,
): CliToolName[] {
  const configured = normalizeCliTools(host.cliTools);
  if (fullAiup === true) {
    return [...new Set([...(configured ?? defaultTools), ...EXTENDED_AIUP_CLI_TOOLS])];
  }
  return configured ?? [...defaultTools];
}

export async function runCliUpdateTargets(
  hosts: Record<string, Host>,
  selectedHosts: readonly string[],
  options: CliUpdateOptions = {},
): Promise<CliHostOutcome[]> {
  const defaultTools = await resolveDefaultCliTools(options.cliTools, options.fullAiup);
  const targets: Array<{ name: string; host: Host | null; tools: CliToolName[] }> = [
    ...(options.includeLocal ? [{ name: "local", host: null, tools: defaultTools }] : []),
    ...selectedHosts.map((name) => {
      const host = hosts[name]!;
      const hostTools = resolveHostCliTools(host, defaultTools, options.fullAiup);
      return { name, host, tools: hostTools };
    }),
  ];
  return Promise.all(
    targets.map((target) =>
      runCliUpdateOnTarget(target.name, target.host, {
        dryRun: options.dryRun === true,
        idleGate: options.idleGate === true,
        tools: target.tools,
      }),
    ),
  );
}

export async function cliUpdate(
  hosts: Record<string, Host>,
  selectedHosts: readonly string[],
  options: CliUpdateOptions = {},
): Promise<number> {
  const defaultTools = await resolveDefaultCliTools(options.cliTools, options.fullAiup);
  const outcomes = await runCliUpdateTargets(hosts, selectedHosts, {
    ...options,
    cliTools: defaultTools,
  });
  const parityTools = [
    ...new Set([
      ...defaultTools,
      ...selectedHosts.flatMap((name) =>
        hosts[name] ? resolveHostCliTools(hosts[name]!, defaultTools, options.fullAiup) : [],
      ),
    ]),
  ];
  printCliOutcomes(outcomes);
  printCliParity(computeCliParity(outcomes, parityTools));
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
  const effectiveFullAiup = options.fullAiup ?? fullAiupScope.getStore();

  const runServicesWork = async (): Promise<Outcome[]> => {
    if (list.length === 0) {
      return [];
    }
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
    return Promise.all(started.values());
  };

  const runClisWork = async (): Promise<{
    cliOutcomes: CliHostOutcome[];
    parity: CliToolParity[];
  }> => {
    if (!withClis) {
      return { cliOutcomes: [], parity: [] };
    }
    const defaultTools = await resolveDefaultCliTools(options.cliTools, effectiveFullAiup);
    const hostNames = Object.keys(hosts);
    console.log("Updating coding-agent CLIs across fleet...");
    const cliOutcomes = await runCliUpdateTargets(hosts, hostNames, {
      dryRun: false,
      idleGate,
      includeLocal: true,
      cliTools: defaultTools,
      ...(effectiveFullAiup !== undefined ? { fullAiup: effectiveFullAiup } : {}),
    });
    const parityTools = [
      ...new Set([
        ...defaultTools,
        ...hostNames.flatMap((name) =>
          hosts[name] ? resolveHostCliTools(hosts[name]!, defaultTools, effectiveFullAiup) : [],
        ),
      ]),
    ];
    const parity = computeCliParity(cliOutcomes, parityTools);
    return { cliOutcomes, parity };
  };

  // Run configured services (e.g. Hermes on SERVE) and 5-host CLI updates concurrently.
  const [serviceOutcomes, { cliOutcomes, parity }] = await Promise.all([
    runServicesWork(),
    runClisWork(),
  ]);

  if (list.length === 0) {
    console.log("No services are configured in hosts.json.");
  } else {
    for (const item of serviceOutcomes) {
      const versions = item.from || item.to ? ` (${item.from ?? "?"} -> ${item.to ?? "?"})` : "";
      console.log(
        `${item.name}: ${item.state}${versions}${item.detail ? ` - ${item.detail}` : ""}`,
      );
    }
  }
  if (withClis) {
    printCliOutcomes(cliOutcomes);
    printCliParity(parity);
  }

  await NodeFSP.mkdir(NodePath.dirname(resultFile), { recursive: true });
  const body = {
    finishedAt: new Date().toISOString(),
    services: serviceOutcomes,
    ...(withClis ? { clis: cliOutcomes, parity } : {}),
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
