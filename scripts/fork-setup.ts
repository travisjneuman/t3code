#!/usr/bin/env node
// Fork add-on: standalone zero-friction onboarding and readiness CLI for single-machine or fleet setups.
// Uses only Node built-ins so it works before `vp i`.
// oxlint-disable effecttsgo/node-builtin-import -- standalone Node CLI using only built-ins.
// oxlint-disable effecttsgo/global-console -- standalone CLI writes directly to stdout/stderr.
// oxlint-disable t3code/no-global-process-runtime -- standalone CLI runs outside Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const PACKAGE_JSON_PATH = NodePath.join(REPO_ROOT, "package.json");
const EXAMPLE_HOSTS_PATH = NodePath.join(REPO_ROOT, "scripts", "tjn-hosts.example.json");
const DEFAULT_LAUNCHD_LABEL = "dev.neuman.t3code.server";
const DEFAULT_APP_BUNDLE_PATH = "/Applications/ndev.t3code.app";

const USAGE = `Usage: node scripts/fork-setup.ts <command> [options]

Commands:
  status                 Inspect Node, vp, git remotes, Playwright flag, optional fleet config, and macOS launchd
  guard-upstream         Set 'upstream' push URL to 'no_push' when an 'upstream' remote exists
  init-hosts [--force]   Copy scripts/tjn-hosts.example.json to ~/.config/t3code-fork/hosts.json
`;

const FALLBACK_HOSTS_TEMPLATE = `${JSON.stringify(
  {
    version: 1,
    repository: "your-owner/t3code",
    hosts: {
      "linux-box": {
        ssh: "my-linux-host",
        os: "linux",
        checkout: "/home/you/t3code",
        t3Home: "/home/you/.t3",
        cacheDir: "/home/you/.cache/t3code-build",
        node: ["node"],
        env: {
          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
        },
        loginShell: true,
        service: {
          kind: "systemd",
          unit: "t3code-server.service",
          file: "/home/you/.config/systemd/user/t3code-server.service",
        },
      },
      "windows-box": {
        ssh: "my-windows-host",
        os: "win32",
        checkout: "C:\\Users\\you\\t3code",
        t3Home: "C:\\Users\\you\\.t3",
        cacheDir: "C:\\Users\\you\\AppData\\Local\\t3code-build",
        node: ["node"],
        env: {
          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
        },
        loginShell: false,
        service: {
          kind: "task",
          name: "T3CodeServer",
          file: "C:\\Users\\you\\.t3\\service\\t3code-server.cmd",
        },
      },
    },
  },
  null,
  2,
)}\n`;

interface CommandOutput {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface SemverTuple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly cwd?: string; readonly shell?: boolean },
): CommandOutput {
  const result = NodeChildProcess.spawnSync(command, [...args], {
    encoding: "utf8",
    cwd: options?.cwd,
    shell: options?.shell ?? false,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function isFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return NodeFS.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseSemver(raw: string): SemverTuple | null {
  const match = /(\d+)\.(\d+)\.(\d+)/u.exec(raw);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return null;
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function readRequiredNodeEngine(): string | null {
  if (!isFile(PACKAGE_JSON_PATH)) return null;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(PACKAGE_JSON_PATH, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const engines = (parsed as Record<string, unknown>).engines;
    if (typeof engines !== "object" || engines === null || Array.isArray(engines)) return null;
    const node = (engines as Record<string, unknown>).node;
    return typeof node === "string" && node.trim().length > 0 ? node.trim() : null;
  } catch {
    return null;
  }
}

function resolveFleetConfigPath(): string {
  const fromEnv = process.env.T3CODE_HOSTS_CONFIG?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return NodePath.resolve(fromEnv);
  }
  return NodePath.join(NodeOS.homedir(), ".config", "t3code-fork", "hosts.json");
}

function resolveLegacyFleetConfigPath(): string {
  return NodePath.join(NodeOS.homedir(), ".config", "t3code-hosts.json");
}

function gitRemoteUrl(remote: string, push = false): string | null {
  const args = push ? ["remote", "get-url", "--push", remote] : ["remote", "get-url", remote];
  const res = runCommand("git", args, { cwd: REPO_ROOT });
  if (res.status !== 0) return null;
  const trimmed = res.stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function inspectFleetConfig(filePath: string): {
  readonly exists: boolean;
  readonly hostCount?: number;
  readonly error?: string;
} {
  if (!isFile(filePath)) return { exists: false };
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { exists: true, error: "expected a JSON object" };
    }
    const hosts = (parsed as Record<string, unknown>).hosts;
    if (typeof hosts !== "object" || hosts === null || Array.isArray(hosts)) {
      return { exists: true, error: "missing 'hosts' object" };
    }
    return { exists: true, hostCount: Object.keys(hosts).length };
  } catch (cause) {
    return {
      exists: true,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

function inspectMacLaunchd(): {
  readonly label: string;
  readonly plistPath: string;
  readonly plistPresent: boolean;
  readonly loaded: boolean;
  readonly pid?: number;
  readonly state?: string;
  readonly bundlePath: string;
  readonly bundlePresent: boolean;
} {
  const label = process.env.T3CODE_LAUNCHD_LABEL?.trim() || DEFAULT_LAUNCHD_LABEL;
  const bundlePath = process.env.T3CODE_APP_BUNDLE_PATH?.trim() || DEFAULT_APP_BUNDLE_PATH;
  const plistPath = NodePath.join(NodeOS.homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const plistPresent = isFile(plistPath);
  const bundlePresent = isDirectory(bundlePath);
  const uid = process.getuid?.();
  if (uid === undefined) {
    return { label, plistPath, plistPresent, loaded: false, bundlePath, bundlePresent };
  }
  const res = runCommand("launchctl", ["print", `gui/${String(uid)}/${label}`]);
  if (res.status !== 0) {
    return { label, plistPath, plistPresent, loaded: false, bundlePath, bundlePresent };
  }
  const pidMatch = /\bpid\s*=\s*(\d+)/u.exec(res.stdout);
  const stateMatch = /\bstate\s*=\s*([^\n]+)/u.exec(res.stdout);
  const parsedPid = pidMatch?.[1] !== undefined ? Number.parseInt(pidMatch[1], 10) : Number.NaN;
  const state = stateMatch?.[1]?.trim();
  return {
    label,
    plistPath,
    plistPresent,
    loaded: true,
    ...(Number.isInteger(parsedPid) && parsedPid > 0 ? { pid: parsedPid } : {}),
    ...(state !== undefined && state.length > 0 ? { state } : {}),
    bundlePath,
    bundlePresent,
  };
}

function runStatus(): void {
  const isWindows = process.platform === "win32";
  const isMac = process.platform === "darwin";
  const currentNode = process.versions.node;
  const requiredNode = readRequiredNodeEngine();
  const parsedCurrent = parseSemver(currentNode);
  const parsedRequired = requiredNode !== null ? parseSemver(requiredNode) : null;
  const nodeMeetsRequirement =
    parsedCurrent !== null && parsedRequired !== null
      ? compareSemver(parsedCurrent, parsedRequired) >= 0
      : null;

  const vpCheck = runCommand("vp", ["--version"], { shell: isWindows });
  const vpVersion = vpCheck.status === 0 ? vpCheck.stdout.trim().split(/\r?\n/u)[0] : null;

  const originFetch = gitRemoteUrl("origin", false);
  const originPush = gitRemoteUrl("origin", true);
  const upstreamFetch = gitRemoteUrl("upstream", false);
  const upstreamPush = gitRemoteUrl("upstream", true);
  const upstreamGuarded = upstreamPush === "no_push";

  const skipPlaywright = process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD === "1";
  const utilityCascade = process.env.T3_UTILITY_CASCADE?.trim() || null;
  const blockedProviders = process.env.T3_PI_BLOCKED_PROVIDERS?.trim() || null;
  const fleetPath = resolveFleetConfigPath();
  const legacyFleetPath = resolveLegacyFleetConfigPath();
  const fleet = inspectFleetConfig(fleetPath);
  const legacyFleet =
    !fleet.exists && legacyFleetPath !== fleetPath
      ? inspectFleetConfig(legacyFleetPath)
      : { exists: false };

  console.log(`T3 Code Fork Setup Readiness (${process.platform}/${process.arch})`);
  console.log("");

  if (requiredNode === null) {
    console.log(`[INFO] Node.js: v${currentNode} (could not read engines.node from package.json)`);
  } else if (nodeMeetsRequirement === true) {
    console.log(`[OK]   Node.js: v${currentNode} (matches engines.node ${requiredNode})`);
  } else if (nodeMeetsRequirement === false) {
    console.log(
      `[WARN] Node.js: v${currentNode} is older than package.json engines.node (${requiredNode})`,
    );
  } else {
    console.log(`[INFO] Node.js: v${currentNode} (package.json engines.node: ${requiredNode})`);
  }

  if (vpVersion != null && vpVersion.length > 0) {
    console.log(`[OK]   vp CLI:  ${vpVersion}`);
  } else {
    console.log("[WARN] vp CLI:  not found on PATH (install Vite+ / `vp` before running `vp i`)");
  }

  if (originFetch !== null) {
    const pushNote =
      originPush !== null && originPush !== originFetch ? ` (push: ${originPush})` : "";
    console.log(`[OK]   git origin:   ${originFetch}${pushNote}`);
  } else {
    console.log("[INFO] git origin:   not configured");
  }

  if (upstreamFetch === null) {
    console.log("[INFO] git upstream: not configured (optional; needed only to pull upstream)");
  } else if (upstreamGuarded) {
    console.log(`[OK]   git upstream: ${upstreamFetch} (push locked to no_push)`);
  } else {
    console.log(
      `[WARN] git upstream: ${upstreamFetch} (push URL is '${upstreamPush ?? "unset"}', not 'no_push')`,
    );
    console.log("       Run: node scripts/fork-setup.ts guard-upstream");
  }

  if (skipPlaywright) {
    console.log(
      "[OK]   PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 (browser downloads skipped during `vp i`)",
    );
  } else {
    console.log(
      "[NOTE] PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is not set; set it to 1 when running `vp i` to skip browser downloads.",
    );
  }

  if (utilityCascade !== null) {
    console.log(`[OK]   T3_UTILITY_CASCADE: ${utilityCascade}`);
  } else {
    console.log(
      "[INFO] T3_UTILITY_CASCADE: default (optional comma-separated utility model fallback cascade)",
    );
  }

  if (blockedProviders !== null) {
    console.log(`[OK]   T3_PI_BLOCKED_PROVIDERS: ${blockedProviders}`);
  } else {
    console.log(
      "[INFO] T3_PI_BLOCKED_PROVIDERS: unset (optional comma-separated Pi provider blocklist for auth-sync)",
    );
  }

  if (fleet.exists) {
    if (fleet.error !== undefined) {
      console.log(`[WARN] Fleet config: ${fleetPath} is unreadable (${fleet.error})`);
    } else {
      console.log(
        `[OK]   Fleet config: ${fleetPath} (${String(fleet.hostCount ?? 0)} host(s) configured)`,
      );
    }
  } else if (legacyFleet.exists && legacyFleet.error === undefined) {
    console.log(
      `[OK]   Fleet config: ${legacyFleetPath} (${String(legacyFleet.hostCount ?? 0)} host(s) configured; fallback path)`,
    );
  } else {
    console.log(
      `[INFO] Fleet config: absent (${fleetPath}) — single-machine mode active (optional)`,
    );
  }

  if (isMac) {
    const launchd = inspectMacLaunchd();
    const stateParts = [
      launchd.state !== undefined ? `state=${launchd.state}` : null,
      launchd.pid !== undefined ? `pid=${String(launchd.pid)}` : null,
    ].filter((part): part is string => part !== null);
    const detail = stateParts.length > 0 ? ` (${stateParts.join(", ")})` : "";
    if (launchd.plistPresent && launchd.loaded) {
      console.log(`[OK]   macOS launchd: ${launchd.label} loaded${detail}`);
    } else if (launchd.plistPresent) {
      console.log(`[WARN] macOS launchd: plist present (${launchd.plistPath}) but not loaded`);
    } else {
      console.log(
        `[INFO] macOS launchd: optional detached server not installed (label=${launchd.label}, bundle=${launchd.bundlePath}${launchd.bundlePresent ? "" : " [absent]"})`,
      );
    }
  } else {
    console.log(`[INFO] macOS launchd: N/A on ${process.platform}`);
  }

  console.log("");
  console.log("Next steps — single-machine setup:");
  if (upstreamFetch !== null && !upstreamGuarded) {
    console.log("  node scripts/fork-setup.ts guard-upstream");
  }
  if (isWindows) {
    console.log('  $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1"; vp i');
    console.log('  # Optional overrides: $env:T3_UTILITY_CASCADE="provider/model,..."');
    console.log('  #                     $env:T3_PI_BLOCKED_PROVIDERS="provider1,provider2"');
  } else {
    console.log("  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 vp i");
    console.log('  # Optional overrides: export T3_UTILITY_CASCADE="provider/model,..."');
    console.log('  #                     export T3_PI_BLOCKED_PROVIDERS="provider1,provider2"');
  }
  console.log("  vp run dev");
  if (isMac) {
    console.log("  # Optional detached macOS server (keeps sessions alive across UI restarts):");
    console.log("  node scripts/tjn-mac-server-launchd.ts install");
    console.log("  node scripts/tjn-mac-server-launchd.ts upgrade-if-idle");
  }

  console.log("");
  console.log("Next steps — optional multi-host fleet setup:");
  if (!fleet.exists && !legacyFleet.exists) {
    console.log("  node scripts/fork-setup.ts init-hosts");
  }
  console.log(
    `  # Edit ${fleetPath} with your own SSH host aliases and absolute paths (or set T3CODE_HOSTS_CONFIG)`,
  );
  if (isWindows) {
    console.log('  $env:T3CODE_FORK_REPOSITORY="your-owner/your-repo"');
    console.log('  $env:T3CODE_PUSH_SAFE_OWNERS="your-owner"');
  } else {
    console.log('  export T3CODE_FORK_REPOSITORY="your-owner/your-repo"');
    console.log('  export T3CODE_PUSH_SAFE_OWNERS="your-owner"');
    if (isMac) {
      console.log(
        "  # Optional macOS rebrand overrides: T3CODE_LAUNCHD_LABEL, T3CODE_APP_BUNDLE_PATH",
      );
    }
  }
  console.log("  node scripts/tjn-hosts.ts status");
  console.log("  node scripts/tjn-hosts.ts auth-sync --dry-run");
  console.log("  node scripts/tjn-hosts.ts activate-idle --dry-run");
  console.log("  node scripts/tjn-hosts.ts full-monty --dry-run");
}

function runGuardUpstream(): void {
  const upstreamFetch = gitRemoteUrl("upstream", false);
  if (upstreamFetch === null) {
    console.log("No 'upstream' git remote is configured; nothing to guard.");
    return;
  }
  const currentPush = gitRemoteUrl("upstream", true);
  if (currentPush === "no_push") {
    console.log(`'upstream' push URL is already locked to 'no_push' (fetch: ${upstreamFetch}).`);
    return;
  }
  const setRes = runCommand("git", ["remote", "set-url", "--push", "upstream", "no_push"], {
    cwd: REPO_ROOT,
  });
  if (setRes.status !== 0) {
    const detail = `${setRes.stderr}\n${setRes.stdout}`.trim();
    throw new Error(`Failed to set 'upstream' push URL to 'no_push': ${detail}`);
  }
  const verifiedPush = gitRemoteUrl("upstream", true);
  if (verifiedPush !== "no_push") {
    throw new Error(
      `Expected 'upstream' push URL to be 'no_push', got '${verifiedPush ?? "unset"}'.`,
    );
  }
  console.log(`Locked 'upstream' push URL to 'no_push' (fetch URL preserved: ${upstreamFetch}).`);
}

function runInitHosts(force: boolean): void {
  const targetPath = resolveFleetConfigPath();
  if (NodeFS.existsSync(targetPath) && !force) {
    throw new Error(`Fleet config already exists at ${targetPath}. Pass --force to overwrite it.`);
  }

  NodeFS.mkdirSync(NodePath.dirname(targetPath), { recursive: true });
  const fromExample = isFile(EXAMPLE_HOSTS_PATH);
  const content = fromExample
    ? NodeFS.readFileSync(EXAMPLE_HOSTS_PATH, "utf8")
    : FALLBACK_HOSTS_TEMPLATE;
  NodeFS.writeFileSync(targetPath, content, { encoding: "utf8", mode: 0o600 });

  console.log(
    fromExample
      ? `Copied ${EXAMPLE_HOSTS_PATH} -> ${targetPath}`
      : `Created starter fleet config at ${targetPath}`,
  );
  console.log("");
  console.log("Next steps:");
  console.log(`  1. Edit ${targetPath} with your own SSH host aliases, OS, checkout, t3Home,`);
  console.log("     cacheDir, and service definitions (keep this file outside the repo).");
  console.log(
    '  2. Set T3CODE_FORK_REPOSITORY="your-owner/your-repo" and T3CODE_PUSH_SAFE_OWNERS="your-owner"',
  );
  console.log("     if you are running from your own fork repository.");
  console.log("  3. Verify your setup with: node scripts/fork-setup.ts status");
}

function main(): void {
  const args = process.argv.slice(2);
  const command = args[0];
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(USAGE.trimEnd());
    return;
  }

  const rest = args.slice(1);
  let force = false;
  for (const arg of rest) {
    if (arg === "--force" && command === "init-hosts") {
      force = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE.trimEnd());
      return;
    } else {
      throw new Error(`Unknown argument '${arg}' for '${command}'.\n\n${USAGE.trimEnd()}`);
    }
  }

  if (command === "status") {
    runStatus();
  } else if (command === "guard-upstream") {
    runGuardUpstream();
  } else if (command === "init-hosts") {
    runInitHosts(force);
  } else {
    throw new Error(`Unknown command '${command}'.\n\n${USAGE.trimEnd()}`);
  }
}

try {
  main();
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Error: ${message}`);
  process.exitCode = 1;
}
