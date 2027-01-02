// Fork add-on: host maintenance never opens the live database for writing.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- tjn-hosts runs this file on each host as plain Node, before dependencies exist and with no Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeStreamPromises from "node:stream/promises";
/* oxlint-disable t3code/namespace-node-imports -- the host payload inlines currentRuntime.ts ahead of this file, and it already binds NodeCrypto, NodeFSP and NodePath. */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
/* oxlint-enable t3code/namespace-node-imports */
import { compareSemverVersions } from "@t3tools/shared/semver";
import {
  currentRuntimePaths,
  syncCurrentRuntime,
} from "../../../apps/server/src/cloud/currentRuntime.ts";

export interface Host {
  ssh: string;
  os: "win32" | "linux";
  checkout: string;
  t3Home: string;
  cacheDir: string;
  node: string[];
  env: Record<string, string>;
  loginShell: boolean;
  service:
    | { kind: "task"; name: string; file: string }
    | { kind: "systemd"; unit: string; file: string };
  // A host that cannot download releases itself gets each one from this sibling over SSH.
  stageFrom?: string;
  // Opt-in: take the archive a same-OS sibling builds for the same commit instead of building it.
  archiveFrom?: ArchiveSource;
  // Opt-in: fail closed instead of falling back to a local build when archiveFrom cannot be used.
  requireArchive?: boolean;
  // Opt-in: per-host subset of coding-agent CLIs to update (`agy`, `codex`, `pi`, `claude`, `agent-browser`, `agent-desktop`, `opencode`, `aiup`).
  cliTools?: string[];
}
export interface ArchiveSource {
  host: string;
  // The alias the source host itself uses to reach this host over SSH.
  sshFromSource: string;
  // SHA-256 manifests of bundled native binaries already audited for this host's CPU.
  nativeManifests: string[];
}
export interface ArchiveReceiver {
  name: string;
  ssh: string;
  os: Host["os"];
  cacheDir: string;
}
export interface HostConfig {
  version: 1;
  repository?: string;
  hosts: Record<string, Host>;
  // Retained for old private inventories; local builds use every configured host.
  buildHosts?: Record<"win32-x64" | "linux-x64", string[]>;
  // Opt-in: fleet-wide override of coding-agent CLIs to update (`agy`, `codex`, `pi`, `claude`, `agent-browser`, `agent-desktop`, `opencode`, `aiup`).
  cliTools?: string[];
}
export interface State {
  protocol: number;
  activeVersion: string;
  update?: {
    id: string;
    fromVersion: string;
    targetVersion: string;
    status: string;
    dbPath?: string;
  };
}
interface Runtime {
  version: number;
  pid: number;
  serverVersion: string;
  serviceManaged: boolean;
  startedAt: string;
}
export interface Snapshot {
  state: State;
  runtime: Runtime | null;
  serviceStatus: string;
  serviceFileSha256: string;
  versions: string[];
  launcherVersion: string;
  launcherDirectory: string;
  releaseBaseUrlSet: boolean;
  backups: string[];
  backupVersions: Record<string, string>;
  backupErrors: Record<string, string>;
  stagingBackups: string[];
  environmentId: string;
}
export interface Request {
  host: Host;
  repository: string;
  action:
    | "ready"
    | "inspect"
    | "dist-manifest"
    | "extract-dist"
    | "build-and-stage"
    | "redeliver-archive"
    | "build-for-delivery"
    | "check-staged"
    | "remove-cache"
    | "prune"
    | "rollback"
    | "deliver"
    | "install"
    | "stage-archive"
    | "service-install-preflight"
    | "service-install";
  version?: string;
  sha?: string;
  sha256?: string;
  reuseDistDir?: string;
  to?: Host;
  expected?: Snapshot;
  migrationsUnchanged?: boolean;
  confirmIdle?: boolean;
  launcherProtocol?: number;
  deliverTo?: ArchiveReceiver[];
}
// oxlint-disable-next-line effecttsgo/extends-native-error -- the host payload has no Effect runtime; Refusal only carries the exit code back to tjn-hosts.
export class Refusal extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 3) {
    super(message);
    this.exitCode = exitCode;
  }
}
export function requireState(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Refusal(message);
  }
}
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function validateRepository(value: unknown): string {
  requireState(
    typeof value === "string" &&
      !/[\r\n\0]/.test(value) &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/.test(value) &&
      ![".", ".."].includes(value.split("/")[1]!),
    "Repository must be a GitHub owner/name.",
  );
  return value.toLowerCase();
}
export function githubRepository(url: string): string | undefined {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?$/.exec(
      url,
    );
  return match === null ? undefined : validateRepository(match[1]);
}
export function version(value: unknown): string {
  requireState(
    typeof value === "string" &&
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-nightly\.\d{8}\.(0|[1-9]\d*))?(?:\+[0-9a-f]{12})?$/.test(
        value,
      ),
    "Unsupported version; expected an exact stable or nightly version, optionally +<fork build>.",
  );
  requireState(
    releaseVersion(value)
      .split(/[.-]/)
      .filter((part) => /^\d+$/.test(part))
      .every((part) => Number.isSafeInteger(Number(part))),
    "Version has a numeric identifier outside the supported integer range.",
  );
  return value;
}
// A runtime id is the upstream nightly plus `+<fork build>`, the first 12 hex digits of the
// fork commit (apps/server/src/cloud/runtimeVersion.ts). Ordering ignores the build.
export const releaseVersion = (v: string) => v.split("+", 1)[0]!;
export function compareVersions(a: string, b: string): number {
  return compareSemverVersions(releaseVersion(version(a)), releaseVersion(version(b)));
}
// Mirrors isServiceUpdateTarget in serviceProtocol.ts: a newer nightly, or another fork build of it.
export const isUpdateTarget = (target: string, from: string) => {
  const order = compareVersions(target, from);
  return order > 0 || (order === 0 && target !== from);
};
export const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
export const psQuote = (s: string) => `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
export const powershellArgs = (script: string) => [
  "-NoProfile",
  "-NonInteractive",
  "-EncodedCommand",
  // With redirected output, Windows PowerShell serializes progress records as CLIXML into stderr.
  Buffer.from(
    `$ErrorActionPreference='Stop'\n$ProgressPreference='SilentlyContinue'\n${script}`,
    "utf16le",
  ).toString("base64"),
];

export async function run(
  command: string,
  args: string[],
  options: { cwd?: string; input?: string; log?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const log = options.log ? await fs.open(options.log, "ax", 0o600) : undefined;
  try {
    return await new Promise((resolve, reject) => {
      const child = NodeChildProcess.spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ["pipe", log?.fd ?? "pipe", log?.fd ?? "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let bytes = 0;
      let oversized = false;
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 1024 * 1024) {
          oversized = true;
        } else {
          stdout += chunk;
        }
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-16_384);
      });
      child.on("error", reject);
      child.stdin!.on("error", () => {
        // Exit status below is authoritative if the remote closes stdin.
      });
      child.on("close", (code) => {
        if (code !== 0) {
          const exitCode = code !== null && [1, 2, 3, 4, 255].includes(code) ? code : 1;
          reject(
            new Refusal(
              `${path.basename(command)} exited ${code ?? "without an exit code"}.${stderr ? `\n${stderr.trim()}` : ""}`,
              exitCode,
            ),
          );
        } else if (oversized) {
          reject(
            new Refusal(
              "Command output exceeded the bounded capture; refusing incomplete output.",
              1,
            ),
          );
        } else {
          resolve(stdout.trim());
        }
      });
      child.stdin!.end(options.input);
    });
  } finally {
    await log?.close();
  }
}
export const archiveFile = (os: Host["os"], v: string) =>
  `t3-${releaseVersion(v)}-${os}-x64.${os === "win32" ? "zip" : "tar.gz"}`;
export const deliveryDir = (v: string) => `deliver-${v}`;
// Windows OpenSSH's SFTP resolves `C:/...` against the home directory; absolute drive paths need `/C:/...`.
export const sftpPath = (os: Host["os"], file: string) => {
  const slashed = file.replaceAll("\\", "/");
  return os === "win32" ? `/${slashed}` : slashed;
};
const sftpQuote = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
/**
 * Resolves the fleet hosts.json path: `T3CODE_HOSTS_CONFIG` if set, else canonical
 * `~/.config/t3code-fork/hosts.json`, falling back to `~/.config/t3code-hosts.json` if present.
 */
export function resolveHostsConfigPath(): string {
  const fromEnv = process.env.T3CODE_HOSTS_CONFIG?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  const canonical = path.join(NodeOS.homedir(), ".config", "t3code-fork", "hosts.json");
  if (NodeFS.existsSync(canonical)) {
    return canonical;
  }
  const fallback = path.join(NodeOS.homedir(), ".config", "t3code-hosts.json");
  if (NodeFS.existsSync(fallback)) {
    return fallback;
  }
  return canonical;
}
/**
 * Returns OpenSSH ControlMaster multiplexing flags on POSIX clients only.
 * Windows OpenSSH lacks Unix domain sockets, so returns [] on win32.
 */
export function sshControlMasterArgs(): string[] {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone host orchestration helper.
  if (process.platform === "win32") {
    return [];
  }
  return ["-o", "ControlMaster=auto", "-o", "ControlPath=~/.ssh/cm-%C", "-o", "ControlPersist=120"];
}
const REMOTE_NODE_BOOTSTRAP =
  "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));if(d.e)Object.assign(process.env,d.e);new Function('__STDIN__',d.c)(d.p);";
const REMOTE_MODULE_RUNNER_SCRIPT =
  "const inc=JSON.parse(__STDIN__);const b64=Buffer.from(JSON.stringify(inc.p)).toString('base64');const r=require('child_process').spawnSync(process.execPath,['--input-type=module-typescript','-'],{input:'process.argv[2]='+JSON.stringify(b64)+';\\n'+inc.s,stdio:['pipe','inherit','inherit']});if(r.error){console.error(r.error.message);process.exitCode=1;}else if(r.status!==0){process.exitCode=r.status??1;}";
/**
 * Builds SSH argv running a fixed <400-char Node `-e` bootstrap so Windows `cmd.exe`'s
 * 8,191-char `-EncodedCommand` limit is never exceeded; script, payload, and `host.env` ride
 * over stdin JSON as `{ c, p, e }`.
 */
export function buildRemoteNodeArgs(host: Host): string[] {
  const nodeArgv = host.node.length > 0 ? host.node : ["node"];
  const argv = [...nodeArgv, "-e", REMOTE_NODE_BOOTSTRAP];
  let command: string;
  if (host.os === "win32") {
    const psScript = `& ${argv.map(psQuote).join(" ")}\nexit $LASTEXITCODE`;
    command = ["powershell.exe", ...powershellArgs(psScript)].join(" ");
  } else {
    command = argv.map(shellQuote).join(" ");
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
export function buildRemoteNodeStdin(
  host: Host,
  script: string,
  stdinPayload: unknown = "",
): string {
  return JSON.stringify({ c: script, p: stdinPayload, e: host.env });
}
export async function sshNodeJson(
  host: Host,
  script: string,
  stdinPayload: unknown = "",
): Promise<string> {
  return run("ssh", buildRemoteNodeArgs(host), {
    input: buildRemoteNodeStdin(host, script, stdinPayload),
  });
}
export function buildRemoteModuleStdin(
  host: Host,
  moduleSource: string,
  payloadValue: unknown,
): string {
  return buildRemoteNodeStdin(
    host,
    REMOTE_MODULE_RUNNER_SCRIPT,
    JSON.stringify({ s: moduleSource, p: payloadValue }),
  );
}
export async function sshNodeModule(
  host: Host,
  moduleSource: string,
  payloadValue: unknown,
): Promise<string> {
  return run("ssh", buildRemoteNodeArgs(host), {
    input: buildRemoteModuleStdin(host, moduleSource, payloadValue),
  });
}
/**
 * Runs one SFTP batch; SFTP preserves archive bytes, native stdout piped through PowerShell does not.
 * Its output goes to a log in `workDir`: Windows sftp with stdout and stderr on Node pipes stops
 * after the first batch command and then waits forever.
 */
export async function sftp(
  ssh: string,
  commands: Array<[string, ...string[]]>,
  workDir: string,
  options: { connectTimeoutSec?: number } = {},
) {
  const log = path.join(workDir, `sftp-${randomUUID()}.log`);
  const connectTimeout = options.connectTimeoutSec ?? 10;
  try {
    await run(
      "sftp",
      [
        "-b",
        "-",
        "-B",
        "131072",
        "-R",
        "128",
        "-o",
        "Ciphers=aes128-gcm@openssh.com,chacha20-poly1305@openssh.com",
        "-o",
        "BatchMode=yes",
        "-o",
        `ConnectTimeout=${connectTimeout}`,
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        ...sshControlMasterArgs(),
        ssh,
      ],
      {
        log,
        input: commands
          .map(([command, ...files]) => [command, ...files.map(sftpQuote)].join(" ") + "\n")
          .join(""),
      },
    );
  } catch (error) {
    const output = (await fs.readFile(log, "utf8").catch(() => "")).trim().slice(-16_384);
    if (error instanceof Refusal && output) {
      throw new Refusal(`${error.message}\n${output}`, error.exitCode);
    }
    throw error;
  } finally {
    await fs.rm(log, { force: true });
  }
}
/**
 * Resolves preferred LAN SSH alias candidates for SFTP archive delivery:
 * - If alias ends with `-lan` (e.g. `tjn-serve-lan`), tries it first and falls back to `tjn-serve`.
 * - Otherwise, if `<alias>-lan` is configured in `~/.ssh/config` (resolved via `ssh -G`), prefers
 *   `<alias>-lan` and falls back to `<alias>`.
 */
async function resolveSftpAliasCandidates(alias: string): Promise<string[]> {
  if (alias.endsWith("-lan") && alias.length > 4) {
    return [alias, alias.slice(0, -4)];
  }
  const lanAlias = `${alias}-lan`;
  try {
    const sshConfig = await fs.readFile(path.join(NodeOS.homedir(), ".ssh", "config"), "utf8");
    const escaped = lanAlias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hostLineRe = new RegExp(`^\\s*Host\\s+[^#\\r\\n]*(?:^|\\s)${escaped}(?:\\s|$)`, "im");
    if (hostLineRe.test(sshConfig)) {
      return [lanAlias, alias];
    }
  } catch {
    // ~/.ssh/config absent or unreadable; keep primary alias.
  }
  return [alias];
}
function isSftpDirectoryAlreadyExistsError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /couldn't create directory|file exists|already exists/i.test(msg);
}
let cachedLinuxPigz: boolean | undefined;
function hasLinuxPigz(): boolean {
  if (cachedLinuxPigz !== undefined) return cachedLinuxPigz;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- plain Node host helper.
  if (process.platform !== "linux") {
    cachedLinuxPigz = false;
    return false;
  }
  const res = NodeChildProcess.spawnSync("pigz", ["--version"], {
    encoding: "utf8",
    timeout: 3_000,
    stdio: "ignore",
  });
  cachedLinuxPigz = !res.error && res.status === 0;
  return cachedLinuxPigz;
}
function linuxTarGzipArgs(archivePath: string): string[] {
  if (archivePath.endsWith(".tar.gz") && hasLinuxPigz()) {
    return ["--use-compress-program=pigz"];
  }
  return [];
}
export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}
async function exists(file: string) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
async function realDirectory(dir: string) {
  const stat = await fs.lstat(dir);
  requireState(
    stat.isDirectory() && !stat.isSymbolicLink(),
    "Expected a real directory, not a link or other file.",
  );
  requireState(
    path.resolve(await fs.realpath(dir)) === path.resolve(dir),
    "A configured directory traverses a link; refusing mutation.",
  );
}
async function plainFile(file: string) {
  const stat = await fs.lstat(file);
  requireState(
    stat.isFile() && !stat.isSymbolicLink(),
    "Expected a regular file, not a link or other file.",
  );
}
async function mutableFile(file: string) {
  await plainFile(file);
  requireState(
    (await fs.stat(file)).nlink === 1 &&
      path.resolve(await fs.realpath(file)) === path.resolve(file),
    "Refusing a linked maintenance file.",
  );
}
async function cacheRoot(host: Host) {
  if (!(await exists(host.cacheDir))) {
    await realDirectory(path.dirname(host.cacheDir));
    await fs.mkdir(host.cacheDir, { mode: 0o700 });
  }
  await realDirectory(host.cacheDir);
}
async function json(file: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(file, "utf8"));
}
function decodeState(value: unknown): State {
  requireState(
    record(value) && Number.isSafeInteger(value.protocol) && Number(value.protocol) >= 3,
    "Unsupported service-state protocol.",
  );
  const activeVersion = version(value.activeVersion);
  if (value.update !== undefined) {
    const u = value.update;
    requireState(
      record(u) && typeof u.id === "string" && u.id.length > 0,
      "Invalid service update record.",
    );
    version(u.fromVersion);
    version(u.targetVersion);
    requireState(
      isUpdateTarget(String(u.targetVersion), String(u.fromVersion)),
      "Invalid service update version order.",
    );
    requireState(
      ["pending", "committed", "rolled-back", "failed"].includes(String(u.status)),
      "Unknown service update status.",
    );
    requireState(
      u.status !== "pending" || (typeof u.dbPath === "string" && u.dbPath.length > 0),
      "Pending service update has no database path.",
    );
    requireState(
      (u.status === "committed" ? u.targetVersion : u.fromVersion) === activeVersion,
      "Service state and update record disagree.",
    );
  }
  return value as unknown as State;
}
const runtimePath = (host: Host) => path.join(host.t3Home, "userdata", "server-runtime.json");
const statePath = (host: Host) => path.join(host.t3Home, "runtime", "service-state.json");
const versionsPath = (host: Host) => path.join(host.t3Home, "runtime", "versions");
const backupRoot = (host: Host) => path.join(host.t3Home, "backups");
const executable = (host: Host, v: string) =>
  path.join(versionsPath(host), version(v), host.os === "win32" ? "t3.exe" : "t3");
// The service runs `runtime/current`, a fixed path that OS rules keyed on the exact
// executable (Proton split tunneling) can name. Older service files name a version directory.
const currentRuntime = (host: Host) => currentRuntimePaths(host.t3Home, host.os);
const samePath = (host: Host, a: string, b: string) =>
  host.os === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
async function installed(host: Host, v: string) {
  await realDirectory(path.join(versionsPath(host), version(v)));
  await plainFile(executable(host, v));
  const sentinel = path.join(versionsPath(host), v, ".install-complete");
  await plainFile(sentinel);
  requireState(
    (await fs.readFile(sentinel, "utf8")).trim() === v,
    "Installed version is incomplete or has the wrong sentinel.",
  );
}
async function installedSourceSha(host: Host, v: string): Promise<string | undefined> {
  const file = path.join(versionsPath(host), version(v), ".fork-source-sha");
  if (!(await exists(file))) {
    return undefined;
  }
  await plainFile(file);
  const sha = (await fs.readFile(file, "utf8")).trim();
  requireState(/^[a-f0-9]{40}$/.test(sha), "Installed source SHA marker is invalid.");
  return sha;
}
async function removeBuildCache(host: Host, target: string) {
  const cache = path.join(host.cacheDir, version(target));
  if (!(await exists(cache))) {
    return;
  }
  await realDirectory(cache);
  await fs.rm(cache, { recursive: true });
}
async function readRuntime(host: Host): Promise<Runtime> {
  const value = await json(runtimePath(host));
  requireState(
    record(value) &&
      value.version === 1 &&
      Number.isSafeInteger(value.pid) &&
      Number(value.pid) > 0 &&
      value.serviceManaged === true &&
      typeof value.startedAt === "string",
    "Expected a service-managed server-runtime record with a positive pid.",
  );
  version(value.serverVersion);
  requireState(Number.isFinite(Date.parse(value.startedAt)), "Runtime start time is invalid.");
  return value as unknown as Runtime;
}
async function serviceStatus(host: Host) {
  if (host.service.kind === "systemd") {
    return run("systemctl", [
      "--user",
      "show",
      host.service.unit,
      "--property=ActiveState",
      "--value",
    ]);
  }
  return run(
    "powershell.exe",
    powershellArgs(`(Get-ScheduledTask -TaskName ${psQuote(host.service.name)}).State.ToString()`),
  );
}
function launcher(contents: string, host: Host) {
  const pattern =
    host.os === "win32"
      ? /"([^"\r\n]+\\t3\.exe)"\s+__service-launcher/g
      : /^ExecStart=(?:"([^"\r\n]+)"|([^\s"\r\n]+))\s+__service-launcher\s*$/gm;
  const matches = [...contents.matchAll(pattern)];
  requireState(
    matches.length === 1,
    "Service file must name exactly one quoted Windows launcher or one standalone systemd launcher.",
  );
  const match = matches[0]!;
  const entry = match[1] ?? match[2]!;
  if (samePath(host, path.normalize(entry), currentRuntime(host).entryPath)) {
    return { entry, version: undefined };
  }
  const v = version(path.basename(path.dirname(entry)));
  requireState(
    samePath(host, path.normalize(entry), executable(host, v)),
    "Service launcher is outside the configured runtime directory.",
  );
  return { entry, version: v };
}
async function launcherVersion(host: Host, named: ReturnType<typeof launcher>) {
  if (named.version !== undefined) {
    return named.version;
  }
  const sentinel = currentRuntime(host).sentinelPath;
  requireState(
    await exists(sentinel),
    "runtime/current is incomplete; the service cannot start from it.",
  );
  return version((await fs.readFile(sentinel, "utf8")).trim());
}
async function names(dir: string): Promise<string[]> {
  if (!(await exists(dir))) {
    return [];
  }
  await realDirectory(dir);
  return (await fs.readdir(dir)).sort();
}
async function inspect(host: Host): Promise<Snapshot> {
  const state = decodeState(await json(statePath(host)));
  const runtime = (await exists(runtimePath(host))) ? await readRuntime(host) : null;
  const file = await fs.readFile(host.service.file, "utf8");
  const named = launcher(file, host);
  const environmentId = (
    await fs.readFile(path.join(host.t3Home, "userdata", "environment-id"), "utf8")
  ).trim();
  const entries = await names(backupRoot(host));
  const stagingBackups = entries.filter((name) => name.startsWith(".cold-staging-"));
  const backups = entries.filter((name) => !name.startsWith(".cold-staging-"));
  const backupVersions: Record<string, string> = {};
  const backupErrors = new Map<string, string>();
  for (const name of backups) {
    try {
      backupVersions[name] = await validateBackup(host, name, { state, environmentId });
    } catch (error) {
      backupErrors.set(name, error instanceof Error ? error.message : String(error));
    }
  }
  return {
    state,
    runtime,
    serviceStatus: await serviceStatus(host),
    serviceFileSha256: createHash("sha256").update(file).digest("hex"),
    versions: await names(versionsPath(host)),
    launcherVersion: await launcherVersion(host, named),
    launcherDirectory: path.dirname(named.entry),
    releaseBaseUrlSet: /^\s*(?:set\s+"?|Environment="?)T3CODE_RELEASE_BASE_URL=/im.test(file),
    backups,
    backupVersions,
    backupErrors: Object.fromEntries(backupErrors),
    stagingBackups,
    environmentId,
  };
}
function running(
  snapshot: Snapshot,
  host: Host,
): asserts snapshot is Snapshot & { runtime: Runtime } {
  requireState(
    snapshot.state.update?.status !== "pending",
    "A service update is pending; no maintenance is allowed.",
  );
  requireState(
    snapshot.serviceStatus.toLowerCase() === (host.os === "win32" ? "running" : "active"),
    "Service is not running; refusing maintenance.",
  );
  requireState(
    snapshot.runtime !== null &&
      snapshot.runtime.serverVersion === releaseVersion(snapshot.state.activeVersion),
    "Runtime is absent or its version differs from activeVersion.",
  );
  requireState(snapshot.environmentId.length > 0, "Missing environment identity.");
}
function unchanged(before: Snapshot, now: Snapshot) {
  requireState(
    JSON.stringify(before) === JSON.stringify(now),
    "Host state changed since preflight; nothing was stopped.",
  );
}
async function unchangedAfterStop(host: Host, before: Snapshot) {
  // A clean shutdown may remove server-runtime.json; the durable baseline is authoritative here.
  await mutableFile(statePath(host));
  await mutableFile(host.service.file);
  const state = decodeState(await json(statePath(host)));
  const service = await fs.readFile(host.service.file, "utf8");
  const environmentId = (
    await fs.readFile(path.join(host.t3Home, "userdata", "environment-id"), "utf8")
  ).trim();
  requireState(
    state.update?.status !== "pending" && JSON.stringify(state) === JSON.stringify(before.state),
    "Service state changed while stopped or an update is pending; service-file/state writes were refused.",
  );
  requireState(
    createHash("sha256").update(service).digest("hex") === before.serviceFileSha256 &&
      environmentId === before.environmentId,
    "Service content or environment identity changed while stopped; service-file/state writes were refused.",
  );
  requireState(
    !(await exists(path.join(host.t3Home, "runtime", ".service-state.host-maintenance"))),
    "A maintenance transition appeared while stopped; service-file/state writes were refused.",
  );
  requireState(
    (await serviceStatus(host)).toLowerCase() === (host.os === "win32" ? "ready" : "inactive"),
    "Service is no longer stopped; service-file/state writes were refused.",
  );
}
/**
 * Builds the ancestry-verified Windows PowerShell conhost.exe process-tree stop script.
 * Shared by `remote.ts` maintenance/rollback and `activateIdle.ts` so `t3.exe` children
 * are always terminated cleanly before task restart.
 */
export function buildWindowsConhostStopScript(params: {
  readonly pid: number;
  readonly startedAt?: string | null | undefined;
  readonly expectedExecutables?: readonly string[] | undefined;
  readonly serviceFile: string;
  readonly taskName: string;
}): string {
  const execCheck =
    params.expectedExecutables && params.expectedExecutables.length > 0
      ? `if (!$server -or (${params.expectedExecutables.map((exe) => `$server.ExecutablePath -ine ${psQuote(exe)}`).join(" -and ")})) {\n  throw 'Runtime PID does not own the expected executable'\n}`
      : `if (!$server) {\n  throw 'Runtime PID not found'\n}`;
  const creationCheck = params.startedAt
    ? `if ($server.CreationDate -gt [datetime]${psQuote(params.startedAt)}) {\n  throw 'Runtime PID was reused after its record was written'\n}`
    : "";
  return `
$server = Get-CimInstance Win32_Process -Filter "ProcessId = ${params.pid}"
${execCheck}
${creationCheck}
$p = $server
$seen = @{}
$console = $null
for ($i=0; $i -lt 32; $i++) {
  if (!$p -or $seen.ContainsKey([string]$p.ProcessId)) {
    throw 'Broken process ancestry'
  }
  $seen[[string]$p.ProcessId] = $true
  if ($p.Name -ieq 'conhost.exe') {
    $console = $p
    break
  }
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($p.ParentProcessId)"
  if ($parent -and $parent.CreationDate -gt $p.CreationDate) {
    throw 'Reused parent PID'
  }
  $p = $parent
}
if (!$console -or !$console.CommandLine -or !$console.CommandLine.Contains(${psQuote(params.serviceFile)})) {
  throw 'No task-owned conhost ancestor'
}
$task = Get-ScheduledTask -TaskName ${psQuote(params.taskName)}
if ($task.Actions.Count -ne 1 -or !$task.Actions[0].Arguments -or !$task.Actions[0].Arguments.Contains(${psQuote(params.serviceFile)})) {
  throw 'Task action does not name the configured service file'
}
$descendants = @($seen.Keys | ForEach-Object { [int]$_ })
$prevErrorAction = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& taskkill.exe /PID $console.ProcessId /T /F 2>&1 | Out-Null
& schtasks.exe /end /tn ${psQuote(params.taskName)} 2>&1 | Out-Null
$schtasksExit = $LASTEXITCODE
$ErrorActionPreference = $prevErrorAction
if ($schtasksExit -ne 0) {
  $taskState = (Get-ScheduledTask -TaskName ${psQuote(params.taskName)}).State.ToString()
  if ($taskState -ine 'Ready') {
    $endDeadline = [DateTime]::UtcNow.AddSeconds(3)
    while ($taskState -ine 'Ready' -and [DateTime]::UtcNow -lt $endDeadline) {
      Start-Sleep -Milliseconds 200
      $taskState = (Get-ScheduledTask -TaskName ${psQuote(params.taskName)}).State.ToString()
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
  if ($surviving.Count -eq 0) {
    break
  }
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
`;
}
async function stop(host: Host, before: Snapshot & { runtime: Runtime }) {
  if (host.service.kind === "systemd") {
    const shown = await run("systemctl", [
      "--user",
      "show",
      host.service.unit,
      "--property=MainPID,FragmentPath,ActiveState",
    ]);
    const props: Record<string, string> = {};
    for (const line of shown.split(/\r?\n/)) {
      const eq = line.indexOf("=");
      if (eq !== -1) {
        props[line.slice(0, eq)] = line.slice(eq + 1);
      }
    }
    const mainPid = Number(props.MainPID);
    requireState(Number.isSafeInteger(mainPid) && mainPid > 0, "systemd has no launcher PID.");
    const fragment = props.FragmentPath ?? "";
    requireState(fragment === host.service.file, "systemd loaded a different service file.");
    const launcherExe = (await fs.readlink(`/proc/${mainPid}/exe`)).replace(/ \(deleted\)$/, "");
    const current = currentRuntime(host);
    requireState(
      launcherExe === executable(host, before.launcherVersion) ||
        (path.normalize(before.launcherDirectory) === current.currentDir &&
          // A remote update moves the running launcher's image aside until its next start.
          (launcherExe === current.entryPath ||
            launcherExe.startsWith(current.retiredDir + path.sep))),
      "systemd MainPID is not the configured launcher.",
    );
    const runtimeExe = await fs.readlink(`/proc/${before.runtime.pid}/exe`);
    requireState(
      runtimeExe === executable(host, before.state.activeVersion) ||
        (runtimeExe === current.entryPath &&
          (await fs.readFile(current.sentinelPath, "utf8")).trim() === before.state.activeVersion),
      "Runtime PID is not the active executable.",
    );
    const stat = await fs.readFile(`/proc/${before.runtime.pid}/stat`, "utf8");
    requireState(
      Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === mainPid,
      "Runtime PID is not the service launcher's child.",
    );
    await run("systemctl", ["--user", "stop", host.service.unit]);
  } else {
    // Never search for processes by name: the only root is the persisted server PID.
    const script = buildWindowsConhostStopScript({
      pid: before.runtime.pid,
      startedAt: before.runtime.startedAt,
      expectedExecutables: [
        executable(host, before.state.activeVersion),
        currentRuntime(host).entryPath,
      ],
      serviceFile: host.service.file,
      taskName: host.service.name,
    });
    await run("powershell.exe", powershellArgs(script));
  }
  const expectedStopped = host.os === "win32" ? "ready" : "inactive";
  let status = (await serviceStatus(host)).toLowerCase();
  if (host.os === "win32" && status !== expectedStopped) {
    const stopDeadline = Date.now() + 10_000;
    while (status !== expectedStopped && Date.now() < stopDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      status = (await serviceStatus(host)).toLowerCase();
    }
  }
  requireState(status === expectedStopped, "Service did not stop; no files were changed.");
  try {
    process.kill(before.runtime.pid, 0);
    throw new Refusal("Server PID is still alive; no files were changed.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}
async function start(host: Host) {
  if (host.service.kind === "systemd") {
    await run("systemctl", ["--user", "daemon-reload"]);
    await run("systemctl", ["--user", "start", host.service.unit]);
  } else {
    await run("schtasks.exe", ["/run", "/tn", host.service.name]);
  }
}
async function verifyRestart(host: Host, before: Snapshot & { runtime: Runtime }, target: string) {
  // One bounded startup window, not a recurring monitor or a repair/restart loop.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const now = await inspect(host);
      requireState(
        now.state.activeVersion === target,
        "activeVersion changed unexpectedly after restart; no pruning was performed.",
      );
      requireState(
        now.state.update?.status !== "pending",
        "An update began during restart; no pruning was performed.",
      );
      requireState(
        now.environmentId === before.environmentId,
        "Environment identity changed after restart.",
      );
      requireState(
        now.launcherVersion === target,
        "Service file no longer names the requested launcher.",
      );
      const isRunning =
        now.serviceStatus.toLowerCase() === (host.os === "win32" ? "running" : "active");
      if (
        isRunning &&
        now.runtime?.serverVersion === releaseVersion(target) &&
        now.runtime.pid !== before.runtime.pid &&
        now.runtime.startedAt !== before.runtime.startedAt
      ) {
        return now;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Refusal(
    "Restart was requested, but the expected version was not confirmed within 60 seconds; no pruning was performed.",
    4,
  );
}
async function validateBackup(
  host: Host,
  name: string,
  before: Pick<Snapshot, "state" | "environmentId">,
  dir = path.join(backupRoot(host), name),
  options: { verifyHashes?: boolean } = {},
) {
  const verifyHashes = options.verifyHashes === true;
  await realDirectory(dir);
  const cold = /^cold-(.+?)(?:-\d{8}T\d{9}Z)?$/.exec(name);
  const preFork = /^pre-fork-(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(name);
  requireState(cold || preFork, "Unrecognized backup directory; refusing retention.");
  const saved = decodeState(await json(path.join(dir, "service-state.json")));
  requireState(
    saved.update?.status !== "pending",
    "Cold backup records a pending update; refusing retention.",
  );
  const serviceFile = cold
    ? host.os === "win32"
      ? "service.cmd"
      : "service.unit"
    : path.basename(host.service.file);
  const required = ["statev2.sqlite", "service-state.json", serviceFile];
  const allowed = new Set([
    ...required,
    "statev2.sqlite-wal",
    "statev2.sqlite-shm",
    ...(cold ? ["backup.json"] : []),
  ]);
  const entries = await fs.readdir(dir);
  requireState(
    entries.every((entry) => allowed.has(entry)),
    "Cold backup contains unrecognized files; refusing retention.",
  );
  const entrySizes = new Map<string, number>();
  for (const entry of new Set([...required, ...entries])) {
    const entryPath = path.join(dir, entry);
    const stat = await fs.lstat(entryPath);
    requireState(
      stat.isFile() && !stat.isSymbolicLink(),
      "Expected a regular file, not a link or other file.",
    );
    entrySizes.set(entry, stat.size);
  }
  if (cold) {
    requireState(
      version(cold[1]) === saved.activeVersion,
      "Cold backup directory and service state versions disagree.",
    );
    const manifest = await json(path.join(dir, "backup.json"));
    requireState(
      record(manifest) &&
        manifest.complete === true &&
        manifest.version === saved.activeVersion &&
        manifest.environmentId === before.environmentId,
      "Cold backup is incomplete or belongs to another environment.",
    );
    if (manifest.fileSizes !== undefined) {
      requireState(record(manifest.fileSizes), "Cold backup file size receipt is malformed.");
    }
    const recordedSizes = record(manifest.fileSizes) ? manifest.fileSizes : undefined;
    if (manifest.files !== undefined) {
      requireState(record(manifest.files), "Cold backup file receipt is malformed.");
      const files = manifest.files;
      requireState(
        entries
          .filter((entry) => entry !== "backup.json")
          .every((entry) => Object.hasOwn(files, entry)),
        "Cold backup receipt omits a file.",
      );
      for (const [entry, hash] of Object.entries(files)) {
        requireState(
          entry !== "backup.json" &&
            allowed.has(entry) &&
            typeof hash === "string" &&
            /^[a-f0-9]{64}$/.test(hash),
          "Cold backup file receipt is invalid.",
        );
        const entryPath = path.join(dir, entry);
        let size = entrySizes.get(entry);
        if (size === undefined) {
          const stat = await fs.lstat(entryPath);
          requireState(
            stat.isFile() && !stat.isSymbolicLink(),
            "Expected a regular file, not a link or other file.",
          );
          size = stat.size;
        }
        const expectedSize =
          recordedSizes !== undefined && Object.hasOwn(recordedSizes, entry)
            ? recordedSizes[entry]
            : undefined;
        if (expectedSize !== undefined) {
          requireState(
            typeof expectedSize === "number" &&
              Number.isSafeInteger(expectedSize) &&
              expectedSize >= 0,
            "Cold backup file size receipt is invalid.",
          );
          requireState(
            size === expectedSize,
            "Cold backup file size mismatch; refusing retention.",
          );
        }
        requireState(
          size > 0 || entry === "statev2.sqlite-wal" || entry === "statev2.sqlite-shm",
          "Cold backup file is empty; refusing retention.",
        );
        if (verifyHashes) {
          requireState(
            (await hashFile(entryPath)) === hash,
            "Cold backup file checksum mismatch; refusing retention.",
          );
        }
      }
    }
  }
  return saved.activeVersion;
}

async function backup(host: Host, before: Snapshot) {
  const root = backupRoot(host);
  if (!(await exists(root))) {
    await fs.mkdir(root, { mode: 0o700 });
  }
  await realDirectory(root);
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[-:.]/g, "");
  const name = `cold-${version(before.state.activeVersion)}-${stamp}`;
  const destination = path.join(root, name);
  requireState(!(await exists(destination)), "Cold backup destination already exists.");
  // Incomplete copies stay separate from recovery points and are never pruned automatically.
  const dir = await fs.mkdtemp(path.join(root, ".cold-staging-"));
  const files: Record<string, string> = {};
  const fileSizes: Record<string, number> = {};
  const copy = async (source: string, name: string) => {
    await plainFile(source);
    const destination = path.join(dir, name);
    await fs.copyFile(source, destination);
    const handle = await fs.open(destination, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    fileSizes[name] = (await fs.lstat(destination)).size;
    files[name] = await hashFile(destination);
    requireState(
      files[name] === (await hashFile(source)),
      "Cold backup differs from its stopped source; no service or version files were changed.",
    );
  };
  for (const suffix of ["", "-wal", "-shm"]) {
    const source = path.join(host.t3Home, "userdata", `statev2.sqlite${suffix}`);
    if (suffix && !(await exists(source))) {
      continue;
    }
    await copy(source, `statev2.sqlite${suffix}`);
  }
  await copy(statePath(host), "service-state.json");
  await copy(host.service.file, host.os === "win32" ? "service.cmd" : "service.unit");
  const manifest = {
    version: before.state.activeVersion,
    environmentId: before.environmentId,
    complete: true,
    createdAt,
    files,
    fileSizes,
  };
  await fs.writeFile(path.join(dir, "backup.json"), JSON.stringify(manifest) + "\n", {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  if (host.os !== "win32") {
    for (const directory of [dir, root]) {
      const handle = await fs.open(directory, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
  }
  await validateBackup(host, name, before, dir, { verifyHashes: true });
  await fs.rename(dir, destination);
  if (host.os !== "win32") {
    const handle = await fs.open(root, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  return destination;
}
async function rewrittenService(host: Host, target: string, upstream: boolean, repository: string) {
  const old = await fs.readFile(host.service.file, "utf8");
  const named = launcher(old, host);
  const nextEntry = currentRuntime(host).entryPath;
  requireState(
    !/["%$!\r\n]/.test(nextEntry),
    "Launcher path contains unsupported service-file metacharacters.",
  );
  let next = old.replace(named.entry, nextEntry);
  if (upstream) {
    const releaseBase = `https://github.com/${repository}/releases/download`.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&",
    );
    const releaseLine = new RegExp(
      `^(?:set\\s+"?T3CODE_RELEASE_BASE_URL=${releaseBase}"?|Environment="?T3CODE_RELEASE_BASE_URL=${releaseBase}"?)\\s*$`,
      "i",
    );
    const lines = next.split(/(?<=\n)/);
    next = lines
      .filter((line) => {
        // cmd environment names are case-insensitive; systemd's are not.
        if (
          !(host.os === "win32" ? /T3CODE_RELEASE_BASE_URL/i : /T3CODE_RELEASE_BASE_URL/).test(line)
        ) {
          return true;
        }
        requireState(
          releaseLine.test(line.trim()),
          "Release-base environment line is not a standalone fork URL; refusing to rewrite it.",
        );
        return false;
      })
      .join("");
  }
  requireState(
    launcher(next, host).version === undefined,
    "Rewritten service launcher is ambiguous.",
  );
  return next;
}
// Yields a fetch body's chunks one read at a time, so the pipeline's backpressure paces the
// download; an early stop or failure cancels the body before releasing the reader.
async function* responseChunks(body: NonNullable<Response["body"]>) {
  const reader = body.getReader();
  let finished = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        finished = true;
        return;
      }
      yield chunk.value;
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}
// Downloads `name` from a release base URL and returns the SHA-256 its SHA256SUMS lists.
async function downloadVerified(base: string, name: string, file: string) {
  const sums = await fetch(`${base}/SHA256SUMS`, { signal: AbortSignal.timeout(60_000) });
  requireState(sums.ok, `Release checksums are unavailable at ${base}.`);
  const matches = (await sums.text())
    .split(/\r?\n/)
    .filter((line) => line.trim().endsWith(` ${name}`));
  requireState(
    matches.length === 1 && /^[a-f0-9]{64}  /.test(matches[0]!),
    "Missing or ambiguous release checksum.",
  );
  const response = await fetch(`${base}/${name}`, { signal: AbortSignal.timeout(600_000) });
  requireState(
    response.ok && response.body !== null,
    `Release archive ${name} is unavailable at ${base}.`,
  );
  await NodeStreamPromises.pipeline(
    responseChunks(response.body),
    NodeFS.createWriteStream(file, { flags: "wx", mode: 0o600 }),
  );
  const sha256 = matches[0]!.slice(0, 64);
  requireState((await hashFile(file)) === sha256, "Release archive checksum mismatch.");
  return sha256;
}
// Runs post-extraction invariants and publishes `versions/<target>` complete or not at all.
async function publishRuntimeDir(
  host: Host,
  target: string,
  staged: string,
  sameFilesystem: boolean,
  sourceSha?: string,
  verify?: (extracted: string) => Promise<void>,
) {
  const dir = path.join(versionsPath(host), target);
  requireState(!(await exists(dir)), "Version directory already exists; refusing to overwrite it.");
  await plainFile(path.join(staged, host.os === "win32" ? "t3.exe" : "t3"));
  await verify?.(staged);
  if (sourceSha !== undefined) {
    await fs.writeFile(path.join(staged, ".fork-source-sha"), `${sourceSha}\n`, {
      flag: "wx",
      mode: 0o444,
      flush: true,
    });
  }
  if (sameFilesystem) {
    await fs.writeFile(path.join(staged, ".install-complete"), target + "\n", {
      flag: "wx",
      flush: true,
    });
    await fs.rename(staged, dir);
  } else {
    // A cache on another volume cannot be renamed. Publish the sentinel only after the copy completes.
    await fs.mkdir(dir);
    try {
      await fs.cp(staged, dir, { recursive: true, force: false, errorOnExist: true });
      await fs.writeFile(path.join(dir, ".install-complete"), target + "\n", {
        flag: "wx",
        flush: true,
      });
    } catch (error) {
      // An incomplete version dir would block the next rollback and prune; this one is ours.
      await fs.rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
  await installed(host, target);
}
async function verifyStagedTree(staged: string) {
  await realDirectory(staged);
  const entries = await fs.readdir(staged, { recursive: true, withFileTypes: true });
  requireState(entries.length > 0, "Staged runtime directory is empty.");
  for (const entry of entries) {
    requireState(
      !entry.isSymbolicLink(),
      "Staged runtime contains symbolic links; refusing direct staging.",
    );
    if (!entry.isFile() && !entry.isDirectory()) {
      const stat = await fs.lstat(path.join(entry.parentPath, entry.name));
      requireState(
        !stat.isSymbolicLink() && (stat.isFile() || stat.isDirectory()),
        "Staged runtime contains special files; refusing direct staging.",
      );
    }
  }
  requireState(
    !(await exists(path.join(staged, ".install-complete"))) &&
      !(await exists(path.join(staged, ".fork-source-sha"))),
    "Staged runtime already contains install sentinel files.",
  );
}
// Directly stages a pre-assembled local runtime directory without decompressing the archive back onto the build host.
async function installStagedDir(
  host: Host,
  target: string,
  cache: string,
  stagedDir: string,
  sourceSha?: string,
  verify?: (extracted: string) => Promise<void>,
) {
  requireState(
    sourceSha === undefined || /^[a-f0-9]{40}$/.test(sourceSha),
    "Invalid installed source SHA.",
  );
  const dir = path.join(versionsPath(host), target);
  requireState(!(await exists(dir)), "Version directory already exists; refusing to overwrite it.");
  await realDirectory(versionsPath(host));
  await realDirectory(cache);
  await realDirectory(stagedDir);
  requireState(
    samePath(host, path.dirname(path.resolve(stagedDir)), path.resolve(cache)),
    "Staged runtime directory is outside the named version cache.",
  );
  const sameFilesystem =
    (await fs.stat(cache, { bigint: true })).dev ===
    (await fs.stat(versionsPath(host), { bigint: true })).dev;
  const staging = path.join(cache, `.staging-${target}`);
  requireState(!(await exists(staging)), "Staging directory already exists.");
  await fs.rename(stagedDir, staging);
  try {
    await verifyStagedTree(staging);
    await publishRuntimeDir(host, target, staging, sameFilesystem, sourceSha, verify);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
// Extracts a checked archive inside its cache, then publishes `versions/<target>` complete or not at all.
async function installArchive(
  host: Host,
  target: string,
  cache: string,
  archive: string,
  sourceSha?: string,
  verify?: (extracted: string) => Promise<void>,
) {
  requireState(
    sourceSha === undefined || /^[a-f0-9]{40}$/.test(sourceSha),
    "Invalid installed source SHA.",
  );
  const dir = path.join(versionsPath(host), target);
  requireState(!(await exists(dir)), "Version directory already exists; refusing to overwrite it.");
  await realDirectory(versionsPath(host));
  const sameFilesystem =
    (await fs.stat(cache, { bigint: true })).dev ===
    (await fs.stat(versionsPath(host), { bigint: true })).dev;
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  requireState(host.os !== "win32" || systemRoot, "Windows system tar location is unavailable.");
  const tar = host.os === "win32" ? path.join(systemRoot!, "System32", "tar.exe") : "tar";
  const pigzArgs = linuxTarGzipArgs(archive);
  // Single verbose listing pass validates both entry types (no symlinks/special files) and paths.
  const listing = (await run(tar, [...pigzArgs, "-tvf", archive])).split(/\r?\n/);
  requireState(
    listing.length > 0 && listing.every((entry) => /^[d-]/.test(entry)),
    "Archive contains links or special files; refusing extraction.",
  );
  const parseTarVerboseEntry = (line: string): string | undefined => {
    // GNU tar: "-rwxr-xr-x user/group 12345 2026-12-30 12:34 path/to/file"
    const gnu = /^[d-]\S+\s+\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/.exec(
      line,
    );
    if (gnu) return gnu[1];
    // BSD/libarchive tar (Windows System32\tar.exe):
    // "-rw-rw-rw-  0 0      0       12345 Dec 30 12:34 path/to/file"
    const bsd =
      /^[d-]\S+\s+\d+\s+\S+\s+\S+\s+\d+\s+(?:[^\s\d]+\s+\d{1,2}|\d{1,2}\s+[^\s\d]+)\s+(?:\d{2}:\d{2}|\d{4})\s+(.+)$/.exec(
        line,
      );
    if (bsd) return bsd[1];
    return undefined;
  };
  const entries = listing.map(parseTarVerboseEntry);
  // Linux archives root at a version-free folder; earlier releases, which a rollback can still
  // download, root at the archive's own name.
  const roots = [path.basename(archive).replace(/\.(zip|tar\.gz)$/, "")];
  if (host.os === "linux") {
    roots.push("t3-linux-x64");
  }
  const root = roots.find((name) => entries[0]?.startsWith(`${name}/`));
  requireState(
    root !== undefined &&
      entries.every(
        (entry): entry is string =>
          entry !== undefined &&
          entry.startsWith(`${root}/`) &&
          !entry.split(/[\\/]/).includes("..") &&
          !entry.includes("\\") &&
          !entry.includes(":"),
      ),
    "Unexpected release archive layout.",
  );
  // Extract in the named cache first; no incomplete runtime is made active.
  const extracted = path.join(cache, "extracted");
  await fs.mkdir(extracted);
  await run(tar, [...pigzArgs, "-xf", archive, "-C", extracted, "--strip-components=1"]);
  await publishRuntimeDir(host, target, extracted, sameFilesystem, sourceSha, verify);
}
async function downloadUpstream(host: Host, target: string) {
  const dir = path.join(versionsPath(host), target);
  if (await exists(dir)) {
    await installed(host, target);
    return false;
  }
  const cache = path.join(host.cacheDir, target);
  requireState(
    !(await exists(cache)),
    "Rollback cache already exists; refusing to reuse or overwrite it.",
  );
  await cacheRoot(host);
  await fs.mkdir(cache, { mode: 0o700 });
  await realDirectory(cache);
  const name = archiveFile(host.os, target);
  const archive = path.join(cache, name);
  await downloadVerified(
    `https://github.com/pingdotgg/t3code/releases/download/v${target}`,
    name,
    archive,
  );
  await installArchive(host, target, cache, archive);
  return true;
}
// Runs on the source host: fetch the published fork archive for `to` and put it in `to`'s
// delivery cache. The source's own cache copy is removed either way.
async function deliver(request: Request) {
  const { host, to } = request;
  const v = version(request.version);
  requireState(to !== undefined && to.os === host.os, "Delivery target must share the source OS.");
  const name = archiveFile(to.os, v);
  const cache = path.join(host.cacheDir, deliveryDir(v));
  requireState(
    !(await exists(cache)),
    "Delivery cache already exists on the source; inspect and remove it deliberately.",
  );
  await cacheRoot(host);
  await fs.mkdir(cache, { mode: 0o700 });
  try {
    const archive = path.join(cache, name);
    const sha256 = await downloadVerified(
      `https://github.com/${request.repository}/releases/download/v${releaseVersion(v)}`,
      name,
      archive,
    );
    const remoteCache = path.join(to.cacheDir, deliveryDir(v));
    // A leftover target cache fails `mkdir`, which stops the batch before anything is written.
    await sftp(
      to.ssh,
      [
        ["-mkdir", sftpPath(to.os, to.cacheDir)],
        ["mkdir", sftpPath(to.os, remoteCache)],
        ["put", archive.replaceAll("\\", "/"), sftpPath(to.os, path.join(remoteCache, name))],
      ],
      cache,
    );
    return { archive: name, sha256 };
  } finally {
    await fs.rm(cache, { recursive: true, force: true });
  }
}
// Runs on the delivery target. The in-app updater treats a complete `versions/<v>` as cached.
async function install(request: Request) {
  const { host } = request;
  const v = version(request.version);
  requireState(
    typeof request.sha256 === "string" && /^[a-f0-9]{64}$/.test(request.sha256),
    "Missing delivered archive checksum.",
  );
  await realDirectory(host.cacheDir);
  const cache = path.join(host.cacheDir, deliveryDir(v));
  await realDirectory(cache);
  try {
    const archive = path.join(cache, archiveFile(host.os, v));
    await plainFile(archive);
    requireState(
      (await hashFile(archive)) === request.sha256,
      "Delivered archive differs from the release checksum.",
    );
    await installArchive(host, v, cache, archive);
  } finally {
    await fs.rm(cache, { recursive: true, force: true });
  }
  return { staged: v };
}
async function backupSpace(host: Host) {
  const root = backupRoot(host);
  const filesystem = (await exists(root)) ? root : host.t3Home;
  await realDirectory(filesystem);
  let total = 0n;
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = path.join(host.t3Home, "userdata", `statev2.sqlite${suffix}`);
    if (suffix && !(await exists(file))) {
      continue;
    }
    await plainFile(file);
    total += (await fs.stat(file, { bigint: true })).size;
  }
  for (const file of [statePath(host), host.service.file]) {
    total += (await fs.stat(file, { bigint: true })).size;
  }
  const message =
    "Insufficient free space for a fresh cold backup; existing backups were preserved and the service was not stopped.";
  let available: bigint;
  try {
    const stats = await fs.statfs(filesystem, { bigint: true });
    available = stats.bavail * stats.bsize;
  } catch {
    throw new Refusal(message);
  }
  const headroom = total * 2n > 256n * 1024n * 1024n ? total * 2n : 256n * 1024n * 1024n;
  requireState(available >= total + headroom, message);
}
async function maintain(request: Request) {
  requireState(
    request.confirmIdle === true,
    "Maintenance requires --confirm-idle; service was not stopped.",
  );
  const { host, expected } = request;
  requireState(expected !== undefined, "Missing preflight snapshot.");
  const target = version(request.version);
  const before = await inspect(host);
  requireState(
    before.stagingBackups.length === 0,
    "An incomplete cold backup exists. No service was stopped; inspect the staging directory before maintenance.",
  );
  requireState(
    Object.keys(before.backupErrors).length === 0,
    "An invalid backup exists; inspect backupErrors before maintenance. No service was stopped.",
  );
  running(before, host);
  unchanged(expected, before);
  // Pre-mutation rollback/prune explicitly verifies full SHA-256 checksums on retained backups.
  for (const name of before.backups) {
    await validateBackup(host, name, before, undefined, { verifyHashes: true });
  }
  await realDirectory(host.t3Home);
  await realDirectory(path.join(host.t3Home, "runtime"));
  await realDirectory(versionsPath(host));
  await realDirectory(path.join(host.t3Home, "userdata"));
  await mutableFile(host.service.file);
  await mutableFile(statePath(host));
  await installed(host, before.state.activeVersion);
  await installed(host, before.launcherVersion);
  const pruning = request.action === "prune";
  let downloaded = false;
  if (pruning) {
    requireState(target === before.state.activeVersion, "Prune target differs from activeVersion.");
    requireState(
      Object.values(before.backupVersions).every(
        (v) => compareVersions(v, before.state.activeVersion) <= 0,
      ),
      "A backup is newer than activeVersion; refusing prune. No service was stopped.",
    );
    for (const v of before.versions) {
      version(v);
      await installed(host, v);
    }
  } else {
    requireState(
      request.migrationsUnchanged === true,
      "Rollback migration compatibility is not confirmed; service was not stopped. Manual restore needs owner's go. After prune, fix forward.",
    );
    requireState(
      isUpdateTarget(before.state.activeVersion, target),
      "Rollback target must be older than or a different build of activeVersion.",
    );
  }
  const serviceContents = await rewrittenService(
    host,
    target,
    !pruning && releaseVersion(target) === target,
    request.repository,
  );
  requireState(
    !(await exists(path.join(host.t3Home, "runtime", ".service-state.host-maintenance"))),
    "An unfinished maintenance state file exists; resolve it before maintenance.",
  );
  requireState(
    !(await exists(`${host.service.file}.host-maintenance`)),
    "An unfinished maintenance service file exists; resolve it before maintenance.",
  );
  await backupSpace(host);
  unchanged(before, await inspect(host));
  if (!pruning) {
    downloaded = await downloadUpstream(host, target);
  }
  await installed(host, target);
  unchanged(
    downloaded ? { ...before, versions: [...before.versions, target].sort() } : before,
    await inspect(host),
  );
  // The download may share the backup filesystem, so check again while the service still runs.
  await backupSpace(host);
  let stopped = false;
  try {
    await stop(host, before);
    stopped = true;
    await unchangedAfterStop(host, before);
    const keptBackup = await backup(host, before);
    await unchangedAfterStop(host, before);
    // Nothing runs from runtime/current while the service is stopped. Filled before the
    // service file names it, so a failure here leaves the old file still startable.
    await syncCurrentRuntime(host.t3Home, target, host.os);
    // A crash mid-write must leave the old or new service file, never a truncated one.
    const nextService = `${host.service.file}.host-maintenance`;
    const serviceMode = (await fs.stat(host.service.file)).mode & 0o777;
    await fs.writeFile(nextService, serviceContents, {
      flag: "wx",
      mode: serviceMode,
      flush: true,
    });
    // The umask can narrow the create mode; keep the old file's permissions exactly.
    await fs.chmod(nextService, serviceMode);
    await fs.rename(nextService, host.service.file);
    if (!pruning) {
      // A terminal update record is tied to its old activeVersion; archive it in the backup, not in the new state.
      // Protocol-3 launchers read only 3; protocol-4 launchers also accept 3.
      const next = { protocol: 3, activeVersion: target };
      const temporary = path.join(host.t3Home, "runtime", ".service-state.host-maintenance");
      await fs.writeFile(temporary, JSON.stringify(next) + "\n", {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      await fs.rename(temporary, statePath(host));
    }
    await start(host);
    stopped = false;
    const after = await verifyRestart(host, before, target);
    requireState(
      after.launcherVersion === target,
      "Launcher was not repointed; no retention was performed.",
    );
    if (pruning) {
      requireState(
        JSON.stringify(after.versions) === JSON.stringify(before.versions),
        "Version inventory changed during maintenance; no retention was performed.",
      );
      const expectedBackups = [...before.backups, path.basename(keptBackup)].sort();
      requireState(
        JSON.stringify(after.backups) === JSON.stringify(expectedBackups),
        "Backup inventory changed during maintenance; no retention was performed.",
      );
      await validateBackup(host, path.basename(keptBackup), before, undefined, {
        verifyHashes: true,
      });
      for (const v of before.versions) {
        if (v === target) {
          continue;
        }
        const current = await inspect(host);
        running(current, host);
        requireState(
          current.state.activeVersion === target && current.launcherVersion === target,
          "Host version changed during retention; remaining directories were preserved.",
        );
        const dir = path.join(versionsPath(host), v);
        await installed(host, v);
        await fs.rm(dir, { recursive: true });
      }
      for (const name of before.backups) {
        // A rollback's own recovery backup is newer than the live version and stays valid in
        // status; only retention refuses it.
        requireState(
          compareVersions(
            await validateBackup(host, name, before, undefined, { verifyHashes: true }),
            before.state.activeVersion,
          ) <= 0,
          "A backup is newer than activeVersion; refusing retention.",
        );
        await fs.rm(path.join(backupRoot(host), name), { recursive: true });
      }
      const retained = await inspect(host);
      running(retained, host);
      requireState(
        retained.state.activeVersion === target &&
          retained.launcherVersion === target &&
          retained.versions.length === 1 &&
          retained.versions[0] === target &&
          retained.backups.length === 1 &&
          retained.backups[0] === path.basename(keptBackup),
        "Retention did not leave the active launcher, one installed version and one current cold backup; inspect before continuing.",
      );
    }
    if (downloaded) {
      const cache = path.join(host.cacheDir, target);
      await realDirectory(cache);
      await fs.rm(cache, { recursive: true });
    }
    return {
      action: request.action,
      activeVersion: target,
      restarted: true,
      databaseRestored: false,
      backup: path.basename(keptBackup),
      pruned: pruning,
      ...(pruning ? { migrationRollback: "After prune, fix forward if migrations changed." } : {}),
    };
  } catch (error) {
    throw new Refusal(
      `${error instanceof Error ? error.message : String(error)} Maintenance may be partial; service ${stopped ? "was stopped and was not automatically restarted" : "state must be inspected"}. No automatic repair was attempted.`,
      4,
    );
  }
}
function validatedReuseDistDir(host: Host, raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || /[\r\n\0]/.test(raw)) {
    return undefined;
  }
  const resolved = path.resolve(raw);
  const expectedParent = path.resolve(host.cacheDir);
  const base = path.basename(resolved);
  if (
    !samePath(host, path.dirname(resolved), expectedParent) ||
    !/^dist-[a-f0-9]{12}$/.test(base)
  ) {
    return undefined;
  }
  return resolved;
}
async function cleanupReuseDist(dir: string) {
  if (await exists(dir)) {
    await realDirectory(dir);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  const tarball = `${dir}.tar.gz`;
  if (await exists(tarball)) {
    await plainFile(tarball);
    await fs.rm(tarball, { force: true, maxRetries: 5, retryDelay: 200 });
  }
}
const DIST_HASHED_ASSET_NAME_PATTERN = /^[^/\\]+-[A-Za-z0-9_-]{8,}(?:\.[^/\\]+)+$/u;
async function distManifest(host: Host): Promise<{ assets: Record<string, number> }> {
  const assetsDir = path.join(host.checkout, "apps", "web", "dist", "assets");
  try {
    const dirStat = await fs.lstat(assetsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return { assets: {} };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { assets: {} };
    }
    throw error;
  }
  const entries = await fs.readdir(assetsDir, { withFileTypes: true });
  const assets: Record<string, number> = {};
  await Promise.all(
    entries.map(async (entry) => {
      if (
        entry.isDirectory() ||
        entry.isSymbolicLink() ||
        !DIST_HASHED_ASSET_NAME_PATTERN.test(entry.name) ||
        entry.name.includes("..") ||
        entry.name.endsWith(".map")
      ) {
        return;
      }
      try {
        const stat = await fs.lstat(path.join(assetsDir, entry.name));
        if (stat.isFile() && !stat.isSymbolicLink() && Number.isSafeInteger(stat.size)) {
          assets[entry.name] = stat.size;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }),
  );
  return { assets };
}
async function extractDist(request: Request) {
  const { host } = request;
  requireState(
    typeof request.sha === "string" && /^[a-f0-9]{40}$/.test(request.sha),
    "Missing exact SHA for dist-bundle extraction.",
  );
  const sha12 = request.sha.slice(0, 12);
  await cacheRoot(host);
  const dest = path.join(host.cacheDir, `dist-${sha12}`);
  const tarball = `${dest}.tar.gz`;
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  requireState(host.os !== "win32" || systemRoot, "Windows system tar location is unavailable.");
  const tar = host.os === "win32" ? path.join(systemRoot!, "System32", "tar.exe") : "tar";
  const pigzArgs = linuxTarGzipArgs(tarball);
  try {
    await plainFile(tarball);
    const entries = (await run(tar, [...pigzArgs, "-tf", tarball]))
      .split(/\r?\n/)
      .map((entry) => entry.trim().replace(/^\.\//, ""))
      .filter((entry) => entry.length > 0);
    requireState(
      entries.length > 0 &&
        entries.every(
          (entry) =>
            !entry.split(/[\\/]/).includes("..") &&
            !entry.includes("\\") &&
            !entry.includes(":") &&
            !entry.startsWith("/") &&
            (entry === ".t3-dist-sha" ||
              entry === ".t3-delta-assets.json" ||
              entry === "web-dist" ||
              entry === "server-dist" ||
              entry.startsWith("web-dist/") ||
              entry.startsWith("server-dist/")),
        ),
      "Unexpected dist-bundle archive layout.",
    );
    if (await exists(dest)) {
      await realDirectory(dest);
      await fs.rm(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    await fs.mkdir(dest, { mode: 0o700 });
    await realDirectory(dest);
    await run(tar, [...pigzArgs, "-xf", tarball, "-C", dest]);
    await plainFile(path.join(dest, ".t3-dist-sha"));
    const deltaManifest = path.join(dest, ".t3-delta-assets.json");
    if (await exists(deltaManifest)) {
      await plainFile(deltaManifest);
    }
    await realDirectory(path.join(dest, "web-dist"));
    await realDirectory(path.join(dest, "server-dist"));
    requireState(
      (await fs.readFile(path.join(dest, ".t3-dist-sha"), "utf8")).trim() === request.sha,
      "Extracted dist-bundle .t3-dist-sha does not match the requested SHA.",
    );
    return { reuseDistDir: dest };
  } catch (error) {
    await cleanupReuseDist(dest).catch(() => undefined);
    throw error;
  }
}
async function buildArchive(request: Request, outDir?: string) {
  const { host } = request;
  const target = version(request.version);
  const v = releaseVersion(target);
  requireState(
    typeof request.sha === "string" && /^[a-f0-9]{40}$/.test(request.sha),
    "Missing exact build SHA.",
  );
  requireState(
    target.endsWith(`+${request.sha.slice(0, 12)}`),
    "Target runtime does not identify the requested source SHA.",
  );
  const git = (...args: string[]) => run("git", args, { cwd: host.checkout });
  await realDirectory(host.checkout);
  requireState(
    (await git("branch", "--show-current")) === "main",
    "Build checkout is not on main.",
  );
  const dirty = (await git("status", "--porcelain"))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const more = dirty.length > 5 ? ` and ${dirty.length - 5} more` : "";
  requireState(
    dirty.length === 0,
    `Build checkout is dirty: ${dirty.slice(0, 5).join(", ")}${more}.`,
  );
  requireState(
    githubRepository(await git("remote", "get-url", "origin")) === request.repository,
    "Build checkout origin is not the fork.",
  );
  await git("fetch", "origin", "main");
  // The Mac may push again while hosts build; the requested commit only has to be on main.
  requireState(
    await git("merge-base", "--is-ancestor", request.sha, "origin/main").then(
      () => true,
      () => false,
    ),
    "The requested SHA is not on origin/main.",
  );
  await git("merge-base", "--is-ancestor", "HEAD", request.sha);
  await git("merge", "--ff-only", request.sha);
  requireState(
    (await git("rev-parse", "HEAD")) === request.sha && (await git("status", "--porcelain")) === "",
    "Build checkout did not reach the exact clean SHA.",
  );
  const out = outDir ?? path.join(host.cacheDir, target);
  requireState(
    !(await exists(out)),
    "Build cache already exists; refusing to overwrite or silently reuse it.",
  );
  await cacheRoot(host);
  await fs.mkdir(out, { mode: 0o700 });
  await realDirectory(out);
  const log = path.join(out, "build.log");
  const reuseDistDir = validatedReuseDistDir(host, request.reuseDistDir);
  let activeReuseDistDir: string | undefined;
  if (reuseDistDir !== undefined && (await exists(reuseDistDir))) {
    await realDirectory(reuseDistDir);
    activeReuseDistDir = reuseDistDir;
  }
  const stagedDirOut = path.join(out, "staged-runtime");
  const args = [
    ...host.node.slice(1),
    "scripts/tjn-build-host-archive.ts",
    "--version",
    v,
    "--expect-sha",
    request.sha,
    "--out",
    out,
    "--staged-dir-out",
    stagedDirOut,
  ];
  if (activeReuseDistDir !== undefined) {
    args.push("--reuse-dist", activeReuseDistDir);
  }
  try {
    const options = { cwd: host.checkout, log, env: { ...process.env, ...host.env } };
    if (host.os === "win32") {
      // The configured prefix may start with a .cmd shim (for example a managed Node runner).
      // Builds share the host with a live server; children inherit the lowered priority class.
      const script = `(Get-Process -Id $PID).PriorityClass = "BelowNormal"
& ${[host.node[0]!, ...args].map(psQuote).join(" ")}\nexit $LASTEXITCODE`;
      await run("powershell.exe", powershellArgs(script), options);
    } else {
      await run("nice", ["-n", "10", host.node[0]!, ...args], options);
    }
  } catch (error) {
    const file = await fs.open(log, "r");
    try {
      const { size } = await file.stat();
      const bytes = Buffer.alloc(Math.min(size, 16_384));
      await file.read(bytes, 0, bytes.length, Math.max(0, size - bytes.length));
      const tail = bytes.toString("utf8");
      // The build script prints its failures last, so lead with them for the coordinator.
      const reason = tail
        .split("\n")
        .map((line) => line.trim())
        .findLast((line) => line !== "");
      throw new Refusal(
        `${reason === undefined ? "" : `${reason}\n`}${error instanceof Error ? error.message : String(error)}\nBuild log tail:\n${tail}`,
        1,
      );
    } finally {
      await file.close();
    }
  }
  const file = await fs.open(log, "r");
  let tail: string;
  try {
    const { size } = await file.stat();
    const bytes = Buffer.alloc(Math.min(size, 16_384));
    await file.read(bytes, 0, bytes.length, Math.max(0, size - bytes.length));
    tail = bytes.toString("utf8");
  } finally {
    await file.close();
  }
  // The log interleaves the shell's stderr, which can still follow the builder's final line.
  const line = tail.split(/\r?\n/).findLast((entry) => entry.startsWith('{"archive":'));
  requireState(line !== undefined, "Builder did not emit its final archive/hash JSON.");
  const result: unknown = JSON.parse(line);
  requireState(
    record(result) &&
      typeof result.archive === "string" &&
      typeof result.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(result.sha256),
    "Builder did not emit its final archive/hash JSON.",
  );
  // Older builders report no CPU findings; their archives are never sent to another host. The
  // builder bounds the list it prints, so the exact count decides portability.
  const cpuFindings =
    Array.isArray(result.cpuFindings) &&
    result.cpuFindings.every((entry) => typeof entry === "string") &&
    Number.isSafeInteger(result.cpuFindingCount)
      ? (result.cpuFindings as string[])
      : undefined;
  const cpuFindingCount = cpuFindings === undefined ? 1 : Number(result.cpuFindingCount);
  requireState(
    path.dirname(result.archive) === out,
    "Builder archive is outside the named version cache.",
  );
  await plainFile(result.archive);
  requireState(
    (await hashFile(result.archive)) === result.sha256,
    "Builder archive checksum disagrees with its receipt.",
  );
  requireState(
    (await git("status", "--porcelain")) === "" && (await git("rev-parse", "HEAD")) === request.sha,
    "Builder left a dirty or changed checkout.",
  );
  let stagedDir: string | undefined;
  if (
    typeof result.stagedDir === "string" &&
    result.stagedDir.length > 0 &&
    samePath(host, path.resolve(result.stagedDir), path.resolve(stagedDirOut)) &&
    (await exists(stagedDirOut))
  ) {
    await realDirectory(stagedDirOut);
    stagedDir = stagedDirOut;
  }
  const timings = record(result.timings) ? result.timings : undefined;
  return {
    archive: result.archive,
    sha256: result.sha256,
    stagedDir,
    timings,
    portableCpu: result.portableCpu === true && cpuFindingCount === 0 && cpuFindings?.length === 0,
    cpuFindingCount,
    cpuFindings: cpuFindings ?? ["builder reported no CPU flag scan"],
  };
}
type BuiltArchive = Awaited<ReturnType<typeof buildArchive>>;
type Delivery =
  | { name: string; status: "refused"; reason: string }
  | {
      name: string;
      status: "failed";
      reason: string;
      deliveryCacheState?: "cleaned" | "may-remain" | "preexisting-or-unreachable";
    }
  | {
      name: string;
      status: "delivered";
      archive: string;
      sha256: string;
      launcherProtocol: number;
    };
async function checkoutLauncherProtocol(checkout: string) {
  const match = /^export const SERVICE_LAUNCHER_PROTOCOL = (\d+) as const;$/m.exec(
    await fs.readFile(path.join(checkout, "apps/server/src/cloud/serviceProtocol.ts"), "utf8"),
  );
  requireState(match !== null, "Could not read SERVICE_LAUNCHER_PROTOCOL from the build checkout.");
  return Number(match[1]);
}
// Runs on the source after its own install, before its build cache is removed. Refusals and
// failures are reported per receiver rather than thrown, so the source stays staged while
// non-strict receivers fall back locally and requireArchive receivers fail closed.
async function deliverArchive(
  request: Request,
  target: string,
  cache: string,
  built: BuiltArchive,
): Promise<Delivery[]> {
  const receivers = request.deliverTo ?? [];
  const refuse = (reason: string) =>
    receivers.map(({ name }): Delivery => ({ name, status: "refused", reason }));
  if (receivers.length === 0) {
    return [];
  }
  if (!built.portableCpu) {
    return refuse(
      `Build flags go past x86-64-v2 plus AVX (${built.cpuFindingCount} finding(s)): ${built.cpuFindings.join("; ")}`,
    );
  }
  let protocol: number;
  try {
    protocol = await checkoutLauncherProtocol(request.host.checkout);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  if (protocol !== request.launcherProtocol) {
    return refuse(
      `Build launcher protocol ${protocol} differs from the requested commit's ${String(request.launcherProtocol)}.`,
    );
  }
  const deliveries: Delivery[] = [];
  for (const to of receivers) {
    let createdRemoteCache = false;
    let deliveryCacheState: "cleaned" | "may-remain" | "preexisting-or-unreachable" | undefined;
    try {
      requireState(
        typeof to.name === "string" &&
          to.name.length > 0 &&
          !/[\r\n\0]/.test(to.name) &&
          to.os === request.host.os &&
          /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(to.ssh) &&
          path.isAbsolute(to.cacheDir),
        "Invalid archive receiver.",
      );
      const name = archiveFile(to.os, target);
      const remoteCache = path.join(to.cacheDir, deliveryDir(target));
      const remoteArchive = path.join(remoteCache, name);
      // Create deliver-<target> alone first: a preexisting folder fails `mkdir` untouched, while a
      // failed `put` after our own `mkdir` removes only the file and empty folder we created.
      // Prefer `<alias>-lan` (e.g. `tjn-serve-lan`) when available, falling back automatically to
      // the primary alias (`tjn-serve`) if the LAN route is unreachable.
      const sftpCandidates = await resolveSftpAliasCandidates(to.ssh);
      let activeSsh = to.ssh;
      let mkdirError: unknown;
      for (let i = 0; i < sftpCandidates.length; i += 1) {
        const candidate = sftpCandidates[i]!;
        const hasFallback = i + 1 < sftpCandidates.length;
        try {
          await sftp(
            candidate,
            [
              ["-mkdir", sftpPath(to.os, to.cacheDir)],
              ["mkdir", sftpPath(to.os, remoteCache)],
            ],
            cache,
            hasFallback ? { connectTimeoutSec: 3 } : {},
          );
          activeSsh = candidate;
          mkdirError = undefined;
          break;
        } catch (error) {
          mkdirError = error;
          if (!hasFallback || isSftpDirectoryAlreadyExistsError(error)) {
            break;
          }
        }
      }
      if (mkdirError !== undefined) {
        deliveryCacheState = "preexisting-or-unreachable";
        throw mkdirError;
      }
      createdRemoteCache = true;
      try {
        await sftp(
          activeSsh,
          [["put", built.archive.replaceAll("\\", "/"), sftpPath(to.os, remoteArchive)]],
          cache,
        );
      } catch (error) {
        try {
          await sftp(
            activeSsh,
            [
              ["-rm", sftpPath(to.os, remoteArchive)],
              ["rmdir", sftpPath(to.os, remoteCache)],
            ],
            cache,
          );
          deliveryCacheState = "cleaned";
        } catch {
          deliveryCacheState = "may-remain";
        }
        throw error;
      }
      deliveries.push({
        name: to.name,
        status: "delivered",
        archive: name,
        sha256: built.sha256,
        launcherProtocol: protocol,
      });
    } catch (error) {
      deliveries.push({
        name: to.name,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
        ...(deliveryCacheState !== undefined
          ? { deliveryCacheState }
          : createdRemoteCache
            ? { deliveryCacheState: "may-remain" as const }
            : {}),
      });
    }
  }
  return deliveries;
}
// One summary line first (the coordinator's one-line reason), then what an approval needs.
// Bounded so the refusal fits the coordinator's 16 KiB stderr capture whole.
function manifestRefusal(
  manifest: { digest: string; lines: string[] },
  stagedDir: string,
  requireArchive: boolean,
) {
  const shown: string[] = [];
  let bytes = 0;
  for (const line of manifest.lines) {
    bytes += Buffer.byteLength(line) + 3;
    if (bytes > 6 * 1024) {
      break;
    }
    shown.push(`  ${line}`);
  }
  const hidden = manifest.lines.length - shown.length;
  return [
    `Native binary manifest ${manifest.digest} (${manifest.lines.length} files) is not approved for this host; the delivered archive was not installed.`,
    "Nothing is trusted automatically. To approve exactly this set, audit each binary below for this host's CPU, then add",
    `"${manifest.digest}" to this host's archiveFrom.nativeManifests in hosts.json. Any changed binary changes the digest.`,
    "sha256 and archive path of each binary in the digest:",
    ...shown,
    ...(hidden > 0
      ? [
          requireArchive
            ? `  ...and ${hidden} more not shown; inspect the source host's build for the full list (requireArchive disabled local fallback).`
            : `  ...and ${hidden} more not shown; this host's local build stages the same paths under ${stagedDir}.`,
        ]
      : []),
  ].join("\n");
}
// Bundled native binaries besides t3/t3.exe and the resource monitor; prebuilt addons keep this
// digest stable across commits. Windows preserves the legacy filter so approved digests stay valid;
// Linux hashes `.node`, `.so` / `.so.<ver>` shared libraries, and `spawn-helper`.
async function nativeManifest(dir: string, os: Host["os"]) {
  const lines: string[] = [];
  const isNativeFile = (name: string) =>
    os === "win32"
      ? /\.(node|dll|exe)$/i.test(name)
      : /\.(?:node|so(?:\.\d+)*)$/i.test(name) || name === "spawn-helper";
  const isExcludedMainBinary = (relative: string) =>
    os === "win32"
      ? /^(?:t3\.exe|resource-monitor\/[^/]+\/t3-resource-monitor\.exe)$/i.test(relative)
      : /^(?:t3|resource-monitor\/[^/]+\/t3-resource-monitor)$/.test(relative);
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !isNativeFile(entry.name)) {
      continue;
    }
    const file = path.join(entry.parentPath, entry.name);
    const relative = path.relative(dir, file).replaceAll("\\", "/");
    if (isExcludedMainBinary(relative)) {
      continue;
    }
    lines.push(`${await hashFile(file)}  ${relative}`);
  }
  lines.sort();
  return {
    digest: createHash("sha256")
      .update(lines.map((line) => `${line}\n`).join(""))
      .digest("hex"),
    lines,
  };
}
// A build normally takes minutes; a holder this old has a reused PID or is hung.
const HOST_BUILD_MAX_MS = 6 * 60 * 60 * 1000;
// A coordinator that dies (shutdown, kill) leaves its build running here, and the rerun that
// follows must not delete that build's cache or share its checkout. The Mac's per-host lock
// already serializes live coordinators, so this only has to outlast a dead one.
async function lockHostBuild(host: Host): Promise<() => Promise<void>> {
  await cacheRoot(host);
  const file = path.join(host.cacheDir, "build-and-stage.lock");
  const mine = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.writeFile(file, mine, { flag: "wx", mode: 0o600 });
      return async () => {
        if ((await fs.readFile(file, "utf8").catch(() => "")) === mine) {
          await fs.rm(file, { force: true });
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    const holder = await json(file).catch(() => undefined);
    const pid = record(holder) ? Number(holder.pid) : Number.NaN;
    const startedAt = record(holder) ? Date.parse(String(holder.startedAt)) : Number.NaN;
    let alive = false;
    if (
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      startedAt > Date.now() - NodeOS.uptime() * 1000 &&
      Date.now() - startedAt < HOST_BUILD_MAX_MS
    ) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (error) {
        alive = (error as NodeJS.ErrnoException).code === "EPERM";
      }
    }
    if (alive) {
      throw new Refusal(
        `A build from an earlier run (pid ${pid}, started ${new Date(startedAt).toISOString()}) is still running on this host; retry once it finishes. Nothing was changed.`,
      );
    }
    await fs.rm(file, { force: true });
  }
  throw new Refusal("Another build claimed this host first; nothing was changed.");
}
async function buildAndStage(request: Request) {
  requireState(
    request.host.requireArchive === undefined || typeof request.host.requireArchive === "boolean",
    "Invalid requireArchive configuration; refusing local build.",
  );
  requireState(
    request.host.requireArchive !== true,
    "Refusing local build on a host configured with requireArchive; stage a verified archive from its archiveFrom source instead.",
  );
  const unlock = await lockHostBuild(request.host);
  const reuseDistDir = validatedReuseDistDir(request.host, request.reuseDistDir);
  try {
    return await stageBuild(request);
  } finally {
    if (reuseDistDir !== undefined) {
      await cleanupReuseDist(reuseDistDir).catch(() => undefined);
    }
    await unlock();
  }
}
function stageTarget(request: Request) {
  const target = version(request.version);
  requireState(
    typeof request.sha === "string" && /^[a-f0-9]{40}$/.test(request.sha),
    "Missing exact build SHA.",
  );
  requireState(
    target.endsWith(`+${request.sha.slice(0, 12)}`),
    "Target runtime does not identify the requested source SHA.",
  );
  return { target, sha: request.sha };
}
// Shared by local builds and received archives: whether this exact build is already in place.
async function stagePreflight(host: Host, target: string, sha: string) {
  const before = await inspect(host);
  requireState(
    before.state.update?.status !== "pending",
    "A service update is already pending; finish or resolve it before staging another build.",
  );
  if (before.state.activeVersion === target) {
    await installed(host, target);
    const installedSha = await installedSourceSha(host, target);
    requireState(
      installedSha === undefined || installedSha === sha,
      "The active runtime has a different source SHA marker.",
    );
    return { targetVersion: target, status: "already-active" };
  }
  requireState(
    isUpdateTarget(target, before.state.activeVersion),
    `Target ${target} is not newer than the active runtime ${before.state.activeVersion}.`,
  );
  if (await exists(path.join(versionsPath(host), target))) {
    await installed(host, target);
    requireState(
      (await installedSourceSha(host, target)) === sha,
      "The staged runtime exists but cannot be confirmed as this exact source SHA.",
    );
    return { targetVersion: target, status: "already-staged" };
  }
  return undefined;
}
async function removeDeliveryCache(host: Host, target: string) {
  const cache = path.join(host.cacheDir, deliveryDir(version(target)));
  if (await exists(cache)) {
    await realDirectory(cache);
    await fs.rm(cache, { recursive: true });
  }
}
async function installLocalBuild(
  host: Host,
  target: string,
  cache: string,
  built: BuiltArchive,
  sourceSha: string,
): Promise<"direct" | "archive"> {
  if (built.stagedDir !== undefined) {
    try {
      await installStagedDir(host, target, cache, built.stagedDir, sourceSha);
      return "direct";
    } catch (error) {
      if (await exists(path.join(versionsPath(host), target))) {
        throw error;
      }
    }
  }
  await installArchive(host, target, cache, built.archive, sourceSha);
  return "archive";
}
async function stageBuild(request: Request) {
  const { host } = request;
  const { target, sha } = stageTarget(request);
  const nothingSent = (reason: string) =>
    (request.deliverTo ?? []).map(({ name }): Delivery => ({ name, status: "refused", reason }));

  const done = await stagePreflight(host, target, sha);
  if (done !== undefined) {
    await removeBuildCache(host, target);
    if (host.archiveFrom !== undefined) {
      await removeDeliveryCache(host, target);
    }
    return {
      ...done,
      // The source removes its archive once staged, so a Retry of this commit has none to send.
      deliveries: nothingSent(
        `the source was ${done.status} for this commit and keeps no archive after staging, so it had nothing to send`,
      ),
    };
  }

  const cache = path.join(host.cacheDir, target);
  await cacheRoot(host);
  await removeBuildCache(host, target);
  if (host.archiveFrom !== undefined) {
    // Building locally means this commit's delivered archive was not used. Only its own
    // deliver-<target> folder is removed; other versions' caches are left alone.
    await removeDeliveryCache(host, target);
  }
  try {
    const result = await buildArchive(request);
    // Overlap local staging with SFTP delivery to sibling receivers; wait for both to
    // settle before `finally` removes the intermediate cache directory.
    let stageMs = 0;
    let deliverMs = 0;
    const [installOutcome, deliveryOutcome] = await Promise.allSettled([
      (async () => {
        const startMs = Date.now();
        const mode = await installLocalBuild(host, target, cache, result, sha);
        stageMs = Date.now() - startMs;
        return mode;
      })(),
      (async () => {
        const startMs = Date.now();
        const deliveries = await deliverArchive(request, target, cache, result);
        deliverMs = Date.now() - startMs;
        return deliveries;
      })(),
    ]);
    if (installOutcome.status === "rejected") {
      throw installOutcome.reason;
    }
    if (deliveryOutcome.status === "rejected") {
      throw deliveryOutcome.reason;
    }
    const timings: Record<string, unknown> = {};
    if (result.timings !== undefined) {
      Object.assign(timings, result.timings);
    }
    timings.stageMs = stageMs;
    timings.deliverMs = deliverMs;
    timings.stageMode = installOutcome.value;
    return {
      targetVersion: target,
      status: "staged",
      deliveries: deliveryOutcome.value,
      timings,
    };
  } finally {
    await fs.rm(cache, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
// Removes deliver-<target> only when it is a real directory holding nothing outside this
// transfer's archive file (and extracted/ once this call starts extraction).
async function removeBoundedDeliveryCache(host: Host, target: string, allowExtracted: boolean) {
  const v = version(target);
  const cache = path.join(host.cacheDir, deliveryDir(v));
  if (!(await exists(cache))) {
    return false;
  }
  await realDirectory(cache);
  const expectedArchive = archiveFile(host.os, v);
  const entries = await fs.readdir(cache);
  for (const entry of entries) {
    if (entry === expectedArchive) {
      await plainFile(path.join(cache, entry));
    } else if (allowExtracted && entry === "extracted") {
      await realDirectory(path.join(cache, entry));
    } else {
      return false;
    }
  }
  await fs.rm(cache, { recursive: true, maxRetries: 5, retryDelay: 200 });
  return true;
}
// Runs on an opted-in receiver after its source delivered the archive for the exact commit.
// Any refusal leaves the host unchanged; non-strict receivers fall back locally, while
// requireArchive receivers fail closed.
async function stageArchive(request: Request) {
  const unlock = await lockHostBuild(request.host);
  try {
    return await installReceivedArchive(request);
  } finally {
    await unlock();
  }
}
async function installReceivedArchive(request: Request) {
  const { host } = request;
  requireState(
    host.requireArchive === undefined || typeof host.requireArchive === "boolean",
    "Invalid requireArchive configuration.",
  );
  const from = host.archiveFrom;
  requireState(from !== undefined, "This host is not configured to receive archives.");
  const { target, sha } = stageTarget(request);
  const sha256 = request.sha256;
  requireState(
    typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256),
    "Missing delivered archive checksum.",
  );
  // The coordinator already matched the source checkout's launcher protocol to the commit's.
  // Like a local build, staging never compares it with this host's running launcher: activation
  // and service-install own that step.
  requireState(
    Number.isSafeInteger(request.launcherProtocol) && Number(request.launcherProtocol) >= 3,
    "The delivery request carries no launcher protocol for this commit.",
  );
  const cache = path.join(host.cacheDir, deliveryDir(target));
  const expectedArchive = archiveFile(host.os, target);
  let failed = false;
  let startedExtract = false;
  try {
    const done = await stagePreflight(host, target, sha);
    if (done !== undefined) {
      return done;
    }
    await realDirectory(host.cacheDir);
    await realDirectory(cache);
    const entries = await fs.readdir(cache);
    requireState(
      entries.length === 1 && entries[0] === expectedArchive,
      "Delivery cache contains unexpected files; refusing to install or remove it.",
    );
    const archive = path.join(cache, expectedArchive);
    await plainFile(archive);
    requireState(
      (await hashFile(archive)) === sha256,
      "Delivered archive differs from the source build's checksum.",
    );
    startedExtract = true;
    await installArchive(host, target, cache, archive, sha, async (extracted) => {
      const manifest = await nativeManifest(extracted, host.os);
      requireState(
        from.nativeManifests.includes(manifest.digest),
        manifestRefusal(
          manifest,
          path.join(versionsPath(host), target),
          host.requireArchive === true,
        ),
      );
    });
    return { targetVersion: target, status: "staged", from: from.host };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) {
      await removeBoundedDeliveryCache(host, target, startedExtract).catch(() => false);
    } else {
      await removeBoundedDeliveryCache(host, target, startedExtract);
    }
  }
}
// Runs on an archive source: `redeliver-archive` rebuilds into ephemeral scratch on a later Retry
// when this host already staged or activated the exact commit; `build-for-delivery` builds into
// ephemeral scratch for one receiver even before staging here, without changing local installs.
async function redeliverArchive(request: Request) {
  const { host } = request;
  const buildForDelivery = request.action === "build-for-delivery";
  const operation = buildForDelivery ? "build-for-delivery" : "redelivery";
  requireState(
    host.requireArchive === undefined || typeof host.requireArchive === "boolean",
    "Invalid requireArchive configuration.",
  );
  requireState(
    host.archiveFrom === undefined && host.requireArchive !== true,
    "This host is not configured as an archive source.",
  );
  requireState(
    host.os === "win32" || host.os === "linux",
    buildForDelivery
      ? "Archive build-for-delivery is supported only on Windows or Linux hosts."
      : "Archive redelivery is supported only on Windows or Linux hosts.",
  );
  const { target, sha } = stageTarget(request);
  requireState(
    Number.isSafeInteger(request.launcherProtocol) && Number(request.launcherProtocol) >= 3,
    `The ${operation} request carries no valid launcher protocol for this commit.`,
  );
  const receivers = request.deliverTo;
  requireState(
    Array.isArray(receivers) && (buildForDelivery ? receivers.length === 1 : receivers.length > 0),
    buildForDelivery
      ? "The build-for-delivery request must name exactly one receiver."
      : "The redelivery request names no receivers.",
  );
  const seen = new Set<string>();
  for (const to of receivers) {
    requireState(
      record(to) &&
        typeof to.name === "string" &&
        to.name.length > 0 &&
        !/[\r\n\0]/.test(to.name) &&
        !seen.has(to.name) &&
        to.os === host.os &&
        typeof to.ssh === "string" &&
        !/[\r\n\0]/.test(to.ssh) &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(to.ssh) &&
        typeof to.cacheDir === "string" &&
        !/[\r\n\0]/.test(to.cacheDir) &&
        path.isAbsolute(to.cacheDir),
      buildForDelivery
        ? "Invalid archive build-for-delivery receiver."
        : "Invalid archive redelivery receiver.",
    );
    seen.add(to.name);
  }
  const unlock = await lockHostBuild(host);
  try {
    let status: string;
    if (buildForDelivery) {
      const before = await inspect(host);
      requireState(
        before.state.update?.status !== "pending",
        "A service update is already pending; finish or resolve it before building an archive for delivery.",
      );
      status = "built-for-delivery";
    } else {
      const done = await stagePreflight(host, target, sha);
      requireState(
        done !== undefined &&
          (done.status === "already-staged" || done.status === "already-active"),
        `Source host has not staged or activated ${target} at ${sha}; refusing archive redelivery.`,
      );
      status = done.status;
    }
    await cacheRoot(host);
    const scratchPrefix = buildForDelivery ? "build-for-delivery" : "redeliver";
    const scratch = path.join(host.cacheDir, `${scratchPrefix}-${target}-${randomUUID()}`);
    requireState(
      !(await exists(scratch)),
      buildForDelivery
        ? "Build-for-delivery scratch directory already exists; refusing to overwrite it."
        : "Redelivery scratch directory already exists; refusing to overwrite it.",
    );
    const formatError = (error: unknown) =>
      (error instanceof Error ? error.message : String(error)).replace(/[\r\n\0]+/g, " ").trim() ||
      "unknown error";
    let primaryError: unknown;
    let result:
      | {
          targetVersion: string;
          status: string;
          deliveries: Delivery[];
        }
      | undefined;
    try {
      const built = await buildArchive(request, scratch);
      result = {
        targetVersion: target,
        status,
        deliveries: await deliverArchive(request, target, scratch, built),
      };
    } catch (error) {
      primaryError = error;
    }
    let cleanupWarning: string | undefined;
    let unverifiedError: unknown;
    let hasUnverifiedError = false;
    let scratchVerified = false;
    try {
      if (await exists(scratch)) {
        await realDirectory(scratch);
        scratchVerified = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        unverifiedError = error;
        hasUnverifiedError = true;
        cleanupWarning = `Warning: refused to remove unverified ${operation} scratch ${scratch}: ${formatError(error)}`;
      }
    }
    if (scratchVerified) {
      try {
        await fs.rm(scratch, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        });
      } catch (error) {
        cleanupWarning = `Warning: failed to remove ${operation} scratch ${scratch}: ${formatError(error)}`;
      }
    }
    if (result === undefined) {
      if (cleanupWarning !== undefined) {
        // Keep primaryError first on stderr so hostFailureReason summarizes it before the warning.
        if (primaryError instanceof Refusal) {
          throw new Refusal(`${primaryError.message}\n${cleanupWarning}`, primaryError.exitCode);
        }
        throw new Error(
          `${primaryError instanceof Error ? primaryError.message : String(primaryError)}\n${cleanupWarning}`,
          { cause: primaryError },
        );
      }
      throw primaryError;
    }
    const completedDeliveries = result.deliveries.some(
      (delivery) => delivery.status === "delivered",
    );
    if (hasUnverifiedError && !completedDeliveries) {
      throw unverifiedError;
    }
    return cleanupWarning === undefined ? result : { ...result, cleanupWarning };
  } finally {
    await unlock();
  }
}
// Read-only check on any host: confirms whether this host already staged or activated the
// exact commit, and for archiveFrom receivers reports if deliver-<target> exists without cleanup.
async function checkStaged(request: Request) {
  const { host } = request;
  requireState(
    host.requireArchive === undefined || typeof host.requireArchive === "boolean",
    "Invalid requireArchive configuration.",
  );
  const unlock = await lockHostBuild(host);
  try {
    const { target, sha } = stageTarget(request);
    const done = await stagePreflight(host, target, sha);
    if (done !== undefined) {
      return done;
    }
    return {
      targetVersion: target,
      status: "not-staged",
      deliveryCacheExists:
        host.archiveFrom !== undefined
          ? await exists(path.join(host.cacheDir, deliveryDir(target)))
          : false,
    };
  } finally {
    await unlock();
  }
}
async function targetServiceInstallPreflight(host: Host, target: string, protocol: number) {
  // The same read-only check a remote update runs, now against the launcher it will get,
  // refusing pending migrations over an existing database because service-install takes no backup.
  let output: string;
  try {
    output = await run(
      executable(host, target),
      [
        "__service-preflight",
        "--database-path",
        path.join(host.t3Home, "userdata", "statev2.sqlite"),
        "--launcher-protocol",
        String(protocol),
        "--reject-pending-migrations",
      ],
      { env: { ...process.env, T3_SERVICE_LAUNCHER_CONTEXT: "" } },
    );
  } catch (error) {
    throw new Refusal(
      `Target preflight failed; service was not stopped. ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let preflight: unknown;
  try {
    preflight = JSON.parse(output);
  } catch {
    throw new Refusal("Target preflight returned unreadable output; service was not stopped.");
  }
  requireState(
    record(preflight) &&
      preflight.status === "ready" &&
      preflight.version === target &&
      preflight.launcherProtocol === protocol,
    `Target preflight refused; service was not stopped. ${record(preflight) && typeof preflight.reason === "string" ? preflight.reason : ""}`.trim(),
  );
}
// Shared read-only prerequisites for service-install (--dry-run, --all preflight, and actual install).
async function prepareServiceInstall(request: Request, options: { requireExpected: boolean }) {
  const { host, expected } = request;
  if (options.requireExpected) {
    requireState(expected !== undefined, "Missing preflight snapshot.");
  }
  const target = version(request.version);
  const protocol = request.launcherProtocol;
  requireState(
    typeof protocol === "number" && Number.isSafeInteger(protocol) && protocol >= 3,
    "Missing the target's launcher protocol.",
  );
  requireState(
    typeof request.sha === "string" &&
      /^[a-f0-9]{40}$/.test(request.sha) &&
      target.endsWith(`+${request.sha.slice(0, 12)}`),
    "Target runtime does not identify the requested source SHA.",
  );
  const before = await inspect(host);
  running(before, host);
  if (expected !== undefined) {
    unchanged(expected, before);
  }
  await installed(host, target);
  requireState(
    (await installedSourceSha(host, target)) === request.sha,
    "The staged runtime cannot be confirmed as this exact source SHA; run build-local first.",
  );
  if (
    before.state.activeVersion === target &&
    before.launcherVersion === target &&
    before.state.protocol === protocol
  ) {
    return { before, target, protocol, current: true as const };
  }
  requireState(
    before.state.activeVersion === target || isUpdateTarget(target, before.state.activeVersion),
    `Target ${target} is not newer than the active runtime ${before.state.activeVersion}.`,
  );
  await mutableFile(host.service.file);
  requireState(
    launcher(await fs.readFile(host.service.file, "utf8"), host).version === undefined,
    "Service file does not run runtime/current; refusing to change it.",
  );
  await mutableFile(statePath(host));
  requireState(
    !(await exists(path.join(host.t3Home, "runtime", ".service-state.host-maintenance"))),
    "An unfinished maintenance state file exists; resolve it before maintenance.",
  );
  await targetServiceInstallPreflight(host, target, protocol);
  return { before, target, protocol, current: false as const };
}
// Read-only preflight for service-install (--dry-run and pre-mutation --all check).
async function serviceInstallHostPreflight(request: Request) {
  const { before, target, protocol } = await prepareServiceInstall(request, {
    requireExpected: false,
  });
  return {
    action: "service-install-preflight",
    targetVersion: target,
    protocol,
    status: "ready",
    environmentId: before.environmentId,
  };
}
// Moves the service onto a staged build's own launcher: the local step a launcher protocol
// change needs, since a remote update only replaces the launcher's child. Works on both OSes
// without upstream `t3 service install`, which refuses Windows.
async function serviceInstall(request: Request) {
  requireState(
    request.confirmIdle === true,
    "service-install requires --confirm-idle; service was not stopped.",
  );
  const { host } = request;
  const { before, target, protocol, current } = await prepareServiceInstall(request, {
    requireExpected: true,
  });
  if (current) {
    return { action: request.action, activeVersion: target, protocol, restarted: false };
  }
  unchanged(before, await inspect(host));
  let stopped = false;
  try {
    await stop(host, before);
    stopped = true;
    await unchangedAfterStop(host, before);
    await syncCurrentRuntime(host.t3Home, target, host.os);
    // A terminal update record is tied to its old activeVersion, so the new state drops it.
    const temporary = path.join(host.t3Home, "runtime", ".service-state.host-maintenance");
    await fs.writeFile(temporary, JSON.stringify({ protocol, activeVersion: target }) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    await fs.rename(temporary, statePath(host));
    await start(host);
    stopped = false;
    const after = await verifyRestart(host, before, target);
    requireState(
      after.state.protocol === protocol,
      "Service state protocol changed after restart.",
    );
    return { action: request.action, activeVersion: target, protocol, restarted: true };
  } catch (error) {
    throw new Refusal(
      `${error instanceof Error ? error.message : String(error)} service-install may be partial; service ${stopped ? "was stopped and was not automatically restarted" : "state must be inspected"}. No automatic repair was attempted.`,
      4,
    );
  }
}
export async function runHost(request: Request) {
  validateRepository(request.repository);
  requireState(
    // oxlint-disable-next-line t3code/no-global-process-runtime -- the host payload runs without the Effect runtime, so HostProcess is not available.
    process.platform === request.host.os && process.arch === "x64",
    "Configured host OS/architecture does not match the executing host.",
  );
  switch (request.action) {
    case "ready":
      return { ready: true };
    case "inspect":
      return inspect(request.host);
    case "dist-manifest":
      return distManifest(request.host);
    case "extract-dist":
      return extractDist(request);
    case "build-and-stage":
      return buildAndStage(request);
    case "redeliver-archive":
    case "build-for-delivery":
      return redeliverArchive(request);
    case "check-staged":
      return checkStaged(request);
    case "prune":
    case "rollback":
      return maintain(request);
    case "deliver":
      return deliver(request);
    case "install":
      return install(request);
    case "stage-archive":
      return stageArchive(request);
    case "service-install-preflight":
      return serviceInstallHostPreflight(request);
    case "service-install":
      return serviceInstall(request);
    case "remove-cache": {
      const dir = path.join(request.host.cacheDir, version(request.version));
      await realDirectory(dir);
      await fs.rm(dir, { recursive: true });
      return { removedVersionCache: request.version };
    }
    default:
      throw new Refusal("Unknown host operation; no action was taken.");
  }
}
