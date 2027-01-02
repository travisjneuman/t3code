#!/usr/bin/env node
// Fork add-on: opt-in detached macOS launchd LaunchAgent manager for the local T3 Code server.
// Running the local server under launchd with `localEnvironmentEnabled: false` in T3 Desktop
// lets Mac UI updates restart in ~2s with zero local session loss.
// oxlint-disable effecttsgo/node-builtin-import -- standalone Node CLI using only built-ins.
// oxlint-disable effecttsgo/global-console -- standalone CLI writes directly to stdout/stderr.
// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- standalone CLI polls launchd and HTTP readiness without Effect runtime.
// oxlint-disable effecttsgo/global-fetch -- standalone CLI probes local HTTP health without Effect runtime.
// oxlint-disable t3code/no-global-process-runtime -- standalone CLI runs outside Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const DEFAULT_LAUNCHD_LABEL = "dev.neuman.t3code.server";
const DEFAULT_APP_BUNDLE_PATH = "/Applications/ndev.t3code.app";
const DEFAULT_BUNDLE_EXECUTABLE = "ndev.t3code";

const LAUNCHD_LABEL = process.env.T3CODE_LAUNCHD_LABEL?.trim() || DEFAULT_LAUNCHD_LABEL;
const PLIST_FILENAME = `${LAUNCHD_LABEL}.plist`;
const DEFAULT_SERVER_HOST = "127.0.0.1";
const NETWORK_SERVER_HOST = "0.0.0.0";
const SERVER_PORT = 3773;
const SERVER_PROBE_URL = `http://127.0.0.1:${String(SERVER_PORT)}/`;
const HEALTH_PROBE_TIMEOUT_MS = 15_000;
const HEALTH_PROBE_INTERVAL_MS = 250;
const BOOTOUT_WAIT_TIMEOUT_MS = 8_000;
const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const APP_BUNDLE_PATH = process.env.T3CODE_APP_BUNDLE_PATH?.trim() || DEFAULT_APP_BUNDLE_PATH;
const SNAPSHOT_DIR_NAME = "mac-server-snapshot";
const SNAPSHOT_APP_NAME = NodePath.basename(APP_BUNDLE_PATH);
const DEFAULT_LAUNCHD_PATH_ENTRIES = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
] as const;

const USAGE = `Usage: node scripts/tjn-mac-server-launchd.ts <command> [options]

Commands:
  status                    Inspect LaunchAgent, APFS snapshot, HTTP 200 on :${String(SERVER_PORT)}, and localEnvironmentEnabled
  install [--dry-run]       Stage APFS snapshot, write ${PLIST_FILENAME}, and bootstrap with launchctl
  upgrade-if-idle [--force] [--expect-sha <sha>]
                            Refresh APFS snapshot from ${APP_BUNDLE_PATH} and reload launchd when idle (auto-rolls back on health failure)
  pair [--open]             Mint a 1-click pairing URL for the detached local server (--open launches fork app)
  uninstall [--dry-run]     Bootout the LaunchAgent and remove ${PLIST_FILENAME}
`;

interface Paths {
  readonly homeDir: string;
  readonly t3Home: string;
  readonly launchAgentsDir: string;
  readonly plistPath: string;
  readonly logsDir: string;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
  readonly snapshotRoot: string;
  readonly snapshotAppPath: string;
  readonly runtimeCurrentLauncher: string;
  readonly userdataDir: string;
  readonly dbPath: string;
  readonly serverRuntimeJsonPath: string;
  readonly settingsJsonPath: string;
  readonly desktopSettingsJsonPath: string;
}

interface ServerRuntimeSpec {
  readonly kind: "app-snapshot" | "runtime-current";
  readonly bindHost: string;
  readonly programArguments: ReadonlyArray<string>;
  readonly environment: Readonly<Record<string, string>>;
  readonly available: boolean;
  readonly description: string;
}

interface CommandOutput {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function resolvePaths(): Paths {
  const homeDir = NodeOS.homedir();
  const t3Home = NodePath.join(homeDir, ".t3");
  const launchAgentsDir = NodePath.join(homeDir, "Library", "LaunchAgents");
  const logsDir = NodePath.join(homeDir, "Library", "Logs");
  const userdataDir = NodePath.join(t3Home, "userdata");
  const snapshotRoot = NodePath.join(t3Home, "runtime", SNAPSHOT_DIR_NAME);
  const logPrefix = LAUNCHD_LABEL === DEFAULT_LAUNCHD_LABEL ? "ndev.t3code-server" : LAUNCHD_LABEL;
  return {
    homeDir,
    t3Home,
    launchAgentsDir,
    plistPath: NodePath.join(launchAgentsDir, PLIST_FILENAME),
    logsDir,
    stdoutLogPath: NodePath.join(logsDir, `${logPrefix}.out.log`),
    stderrLogPath: NodePath.join(logsDir, `${logPrefix}.err.log`),
    snapshotRoot,
    snapshotAppPath: NodePath.join(snapshotRoot, SNAPSHOT_APP_NAME),
    runtimeCurrentLauncher: NodePath.join(t3Home, "runtime", "current", "t3"),
    userdataDir,
    dbPath: NodePath.join(userdataDir, "statev2.sqlite"),
    serverRuntimeJsonPath: NodePath.join(userdataDir, "server-runtime.json"),
    settingsJsonPath: NodePath.join(userdataDir, "settings.json"),
    desktopSettingsJsonPath: NodePath.join(userdataDir, "desktop-settings.json"),
  };
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const EPHEMERAL_AGENT_SHIM_PATH_PATTERN =
  /\/(?:\.gemini\/antigravity\/plugin_(?:cli_shims|bin)|plugin_cli_shims)\b|agy-plugin-cli-|\/var\/run\/com\.apple\.security\.cryptexd\/|\/pkg\/env\/global\/bin\b/u;

function buildLaunchdPath(homeDir: string): string {
  const candidates = [
    NodePath.join(homeDir, ".local", "bin"),
    ...(process.env.PATH ? process.env.PATH.split(":").filter((entry) => entry.length > 0) : []),
    ...DEFAULT_LAUNCHD_PATH_ENTRIES,
  ];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const entry of candidates) {
    if (
      !NodePath.isAbsolute(entry) ||
      EPHEMERAL_AGENT_SHIM_PATH_PATTERN.test(entry) ||
      seen.has(entry)
    ) {
      continue;
    }
    seen.add(entry);
    ordered.push(entry);
  }
  return ordered.join(":");
}

function isFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readDesktopSettingsRecord(filePath: string): Record<string, unknown> | null {
  if (!isFile(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function resolveBindHost(paths: Paths): string {
  const settings = readDesktopSettingsRecord(paths.desktopSettingsJsonPath);
  return settings?.serverExposureMode === "network-accessible"
    ? NETWORK_SERVER_HOST
    : DEFAULT_SERVER_HOST;
}

function resolveTailscaleServeEnabled(paths: Paths): boolean {
  const settings = readDesktopSettingsRecord(paths.desktopSettingsJsonPath);
  return settings?.tailscaleServeEnabled === true;
}

function resolveTailscaleServePort(paths: Paths): number | undefined {
  const rawEnv = process.env.T3CODE_TAILSCALE_SERVE_PORT?.trim();
  if (rawEnv && /^\d+$/u.test(rawEnv)) {
    const parsed = Number.parseInt(rawEnv, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  }
  const settings = readDesktopSettingsRecord(paths.desktopSettingsJsonPath);
  const fromSettings = settings?.tailscaleServePort;
  if (
    typeof fromSettings === "number" &&
    Number.isInteger(fromSettings) &&
    fromSettings >= 1 &&
    fromSettings <= 65535
  ) {
    return fromSettings;
  }
  return undefined;
}

function readRuntimeServerPort(paths: Paths): number {
  const runtime = readDesktopSettingsRecord(paths.serverRuntimeJsonPath);
  const port = runtime?.port;
  if (typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535) {
    return port;
  }
  return SERVER_PORT;
}

function readInfoPlistKey(infoPlistPath: string, key: string): string | null {
  if (!isFile(infoPlistPath)) return null;
  const res = NodeChildProcess.spawnSync(
    "/usr/libexec/PlistBuddy",
    ["-c", `Print :${key}`, infoPlistPath],
    { encoding: "utf8" },
  );
  if (res.status !== 0) return null;
  const value = (res.stdout ?? "").trim();
  return value.length > 0 ? value : null;
}

function readBundleExecutableName(
  infoPlistPath: string,
  fallbackExecutable: string = DEFAULT_BUNDLE_EXECUTABLE,
): string {
  const fromPlist = readInfoPlistKey(infoPlistPath, "CFBundleExecutable");
  if (fromPlist !== null && !fromPlist.includes("/") && !fromPlist.includes("\0")) {
    return fromPlist;
  }
  return fallbackExecutable;
}

function appBundlePaths(
  bundlePath: string,
  fallbackExecutable: string = DEFAULT_BUNDLE_EXECUTABLE,
): {
  readonly executableName: string;
  readonly executable: string;
  readonly asar: string;
  readonly serverEntry: string;
  readonly infoPlist: string;
} {
  const infoPlist = NodePath.join(bundlePath, "Contents", "Info.plist");
  const asar = NodePath.join(bundlePath, "Contents", "Resources", "app.asar");
  const executableName = readBundleExecutableName(infoPlist, fallbackExecutable);
  return {
    executableName,
    executable: NodePath.join(bundlePath, "Contents", "MacOS", executableName),
    asar,
    serverEntry: NodePath.join(asar, "apps", "server", "dist", "bin.mjs"),
    infoPlist,
  };
}

interface BundleIdentity {
  readonly version: string | null;
  readonly commitHash: string | null;
  readonly asarPath: string;
  readonly asarSize: number | null;
  readonly label: string;
}

function readAsarPackageMeta(asarPath: string): {
  readonly version: string | null;
  readonly commitHash: string | null;
} | null {
  if (!isFile(asarPath)) return null;
  let fd: number | null = null;
  try {
    fd = NodeFS.openSync(asarPath, "r");
    const pre = Buffer.alloc(16);
    if (NodeFS.readSync(fd, pre, 0, 16, 0) < 16) return null;
    const headerBufSize = pre.readUInt32LE(4);
    const jsonSize = pre.readUInt32LE(12);
    if (jsonSize <= 0 || jsonSize > 32 * 1024 * 1024 || headerBufSize < jsonSize + 8) {
      return null;
    }
    const headerBuf = Buffer.alloc(jsonSize);
    if (NodeFS.readSync(fd, headerBuf, 0, jsonSize, 16) < jsonSize) return null;
    const header: unknown = JSON.parse(headerBuf.toString("utf8"));
    if (typeof header !== "object" || header === null || Array.isArray(header)) return null;
    const files = (header as Record<string, unknown>).files;
    if (typeof files !== "object" || files === null || Array.isArray(files)) return null;
    const pkgEntry = (files as Record<string, unknown>)["package.json"];
    if (typeof pkgEntry !== "object" || pkgEntry === null || Array.isArray(pkgEntry)) return null;
    const entryRec = pkgEntry as Record<string, unknown>;
    let pkgRaw: string;
    if (entryRec.unpacked === true) {
      pkgRaw = NodeFS.readFileSync(NodePath.join(`${asarPath}.unpacked`, "package.json"), "utf8");
    } else {
      const size = typeof entryRec.size === "number" ? entryRec.size : -1;
      const offset =
        typeof entryRec.offset === "string"
          ? Number.parseInt(entryRec.offset, 10)
          : typeof entryRec.offset === "number"
            ? entryRec.offset
            : -1;
      if (size <= 0 || size > 4 * 1024 * 1024 || !Number.isSafeInteger(offset) || offset < 0) {
        return null;
      }
      const dataOffset = 8 + headerBufSize + offset;
      const pkgBuf = Buffer.alloc(size);
      if (NodeFS.readSync(fd, pkgBuf, 0, size, dataOffset) < size) return null;
      pkgRaw = pkgBuf.toString("utf8");
    }
    const pkg: unknown = JSON.parse(pkgRaw);
    if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) return null;
    const pkgRec = pkg as Record<string, unknown>;
    const rawVer = typeof pkgRec.version === "string" ? pkgRec.version.trim() : "";
    const rawHash =
      typeof pkgRec.t3codeCommitHash === "string" ? pkgRec.t3codeCommitHash.trim() : "";
    const commitHash = /^[a-f0-9]{7,40}$/i.test(rawHash)
      ? rawHash.slice(0, 12).toLowerCase()
      : null;
    return {
      version: rawVer.length > 0 ? rawVer : null,
      commitHash,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function sha256File(filePath: string): string | null {
  try {
    const hash = NodeCrypto.createHash("sha256");
    const fd = NodeFS.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(1024 * 1024);
      let bytesRead = 0;
      while ((bytesRead = NodeFS.readSync(fd, buf, 0, buf.length, null)) > 0) {
        hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      }
    } finally {
      NodeFS.closeSync(fd);
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

function readBundleVersion(bundlePath: string): string | null {
  return readInfoPlistKey(NodePath.join(bundlePath, "Contents", "Info.plist"), "CFBundleVersion");
}

function readBundleIdentity(bundlePath: string): BundleIdentity {
  const asarPath = NodePath.join(bundlePath, "Contents", "Resources", "app.asar");
  const plistVersion = readBundleVersion(bundlePath);
  const meta = readAsarPackageMeta(asarPath);
  const version = meta?.version ?? plistVersion;
  const commitHash = meta?.commitHash ?? null;
  let asarSize: number | null = null;
  try {
    const stat = NodeFS.statSync(asarPath);
    if (stat.isFile()) asarSize = stat.size;
  } catch {
    // missing
  }
  const label =
    version === null ? "missing" : commitHash !== null ? `${version}+${commitHash}` : version;
  return { version, commitHash, asarPath, asarSize, label };
}

function bundleIdentitiesMatch(appId: BundleIdentity, snapId: BundleIdentity): boolean {
  if (appId.version === null || appId.version !== snapId.version) {
    return false;
  }
  if (appId.commitHash !== null && snapId.commitHash !== null) {
    if (appId.commitHash !== snapId.commitHash) {
      return false;
    }
    if (appId.asarSize !== null && snapId.asarSize !== null && appId.asarSize === snapId.asarSize) {
      return true;
    }
    // Same version + commitHash but differing ASAR byte size (e.g. local rebuild): verify content hash.
    const appHash = sha256File(appId.asarPath);
    const snapHash = sha256File(snapId.asarPath);
    return appHash !== null && appHash === snapHash;
  }
  // Missing t3codeCommitHash on either bundle: require exact ASAR size + SHA-256 match.
  if (appId.asarSize === null || appId.asarSize !== snapId.asarSize) {
    return false;
  }
  const appHash = sha256File(appId.asarPath);
  const snapHash = sha256File(snapId.asarPath);
  return appHash !== null && appHash === snapHash;
}

function syncAppSnapshot(paths: Paths): { readonly previousPath: string | null } {
  const source = appBundlePaths(APP_BUNDLE_PATH);
  if (!isFile(source.executable) || !isFile(source.asar)) {
    throw new Error(`Installed app bundle not found at ${APP_BUNDLE_PATH}.`);
  }
  NodeFS.mkdirSync(paths.snapshotRoot, { recursive: true });
  const stagePath = NodePath.join(
    paths.snapshotRoot,
    `.stage-${SNAPSHOT_APP_NAME}-${String(process.pid)}`,
  );
  const previousPath = NodePath.join(
    paths.snapshotRoot,
    `.prev-${SNAPSHOT_APP_NAME}-${String(process.pid)}`,
  );
  NodeFS.rmSync(stagePath, { recursive: true, force: true });
  const clone = NodeChildProcess.spawnSync("cp", ["-cR", APP_BUNDLE_PATH, stagePath], {
    encoding: "utf8",
  });
  if (clone.status !== 0) {
    NodeFS.rmSync(stagePath, { recursive: true, force: true });
    throw new Error(
      `APFS snapshot clone failed: ${(clone.stderr || clone.stdout || "unknown").trim()}`,
    );
  }
  let movedPrevious = false;
  if (NodeFS.existsSync(paths.snapshotAppPath)) {
    NodeFS.rmSync(previousPath, { recursive: true, force: true });
    NodeFS.renameSync(paths.snapshotAppPath, previousPath);
    movedPrevious = true;
  }
  try {
    NodeFS.renameSync(stagePath, paths.snapshotAppPath);
  } catch (error) {
    if (movedPrevious) {
      NodeFS.renameSync(previousPath, paths.snapshotAppPath);
    }
    NodeFS.rmSync(stagePath, { recursive: true, force: true });
    throw error;
  }
  return { previousPath: movedPrevious ? previousPath : null };
}

function cleanupSnapshotBackup(previousPath: string | null): void {
  if (previousPath !== null) {
    NodeFS.rmSync(previousPath, { recursive: true, force: true });
  }
}

function rollbackAppSnapshot(paths: Paths, previousPath: string | null): boolean {
  if (previousPath === null || !NodeFS.existsSync(previousPath)) {
    return false;
  }
  const failedPath = NodePath.join(
    paths.snapshotRoot,
    `.failed-${SNAPSHOT_APP_NAME}-${String(process.pid)}`,
  );
  NodeFS.rmSync(failedPath, { recursive: true, force: true });
  if (NodeFS.existsSync(paths.snapshotAppPath)) {
    NodeFS.renameSync(paths.snapshotAppPath, failedPath);
  }
  try {
    NodeFS.renameSync(previousPath, paths.snapshotAppPath);
  } finally {
    NodeFS.rmSync(failedPath, { recursive: true, force: true });
  }
  return true;
}

function countActiveLocalRuns(dbPath: string): number {
  if (!isFile(dbPath)) return 0;
  let conn: InstanceType<typeof NodeSqlite.DatabaseSync> | null = null;
  try {
    conn = new NodeSqlite.DatabaseSync(dbPath, {
      readOnly: true,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    const runRow = conn
      .prepare(
        "SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs WHERE status IN ('queued','preparing','starting','running','waiting','pending')",
      )
      .get() as { readonly n?: number } | undefined;
    if (typeof runRow?.n !== "number" || !Number.isFinite(runRow.n)) {
      throw new Error("invalid active-run count result");
    }
    return runRow.n;
  } finally {
    try {
      conn?.close();
    } catch {
      // ignore close errors
    }
  }
}

function resolveServerRuntime(paths: Paths): ServerRuntimeSpec {
  const bindHost = resolveBindHost(paths);
  const commonArgs = [
    "--host",
    bindHost,
    "--port",
    String(SERVER_PORT),
    "--no-browser",
    "--base-dir",
    paths.t3Home,
  ];
  const tailscaleServePort = resolveTailscaleServePort(paths);
  const baseEnv: Record<string, string> = {
    PATH: buildLaunchdPath(paths.homeDir),
    T3CODE_HOME: paths.t3Home,
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    LC_CTYPE: "UTF-8",
    ...(resolveTailscaleServeEnabled(paths) ? { T3CODE_TAILSCALE_SERVE: "1" } : {}),
    ...(tailscaleServePort !== undefined
      ? { T3CODE_TAILSCALE_SERVE_PORT: String(tailscaleServePort) }
      : {}),
    ...(LAUNCHD_LABEL !== DEFAULT_LAUNCHD_LABEL ? { T3CODE_LAUNCHD_LABEL: LAUNCHD_LABEL } : {}),
  };

  const sourceApp = appBundlePaths(APP_BUNDLE_PATH);
  const snapshotApp = appBundlePaths(paths.snapshotAppPath, sourceApp.executableName);
  const hasAppBundle = isFile(sourceApp.executable) && isFile(sourceApp.asar);
  if (hasAppBundle) {
    return {
      kind: "app-snapshot",
      bindHost,
      programArguments: [snapshotApp.executable, snapshotApp.serverEntry, ...commonArgs],
      environment: {
        ...baseEnv,
        ELECTRON_RUN_AS_NODE: "1",
      },
      available: true,
      description: `APFS snapshot (${paths.snapshotAppPath}, bind=${bindHost})`,
    };
  }

  const hasRuntimeCurrent = isFile(paths.runtimeCurrentLauncher);
  if (hasRuntimeCurrent) {
    return {
      kind: "runtime-current",
      bindHost,
      programArguments: [paths.runtimeCurrentLauncher, ...commonArgs],
      environment: baseEnv,
      available: true,
      description: `runtime launcher (${paths.runtimeCurrentLauncher}, bind=${bindHost})`,
    };
  }

  return {
    kind: "app-snapshot",
    bindHost,
    programArguments: [snapshotApp.executable, snapshotApp.serverEntry, ...commonArgs],
    environment: {
      ...baseEnv,
      ELECTRON_RUN_AS_NODE: "1",
    },
    available: false,
    description: `APFS snapshot (${paths.snapshotAppPath}) [source ${APP_BUNDLE_PATH} not found]`,
  };
}

function renderLaunchAgentPlist(paths: Paths, runtime: ServerRuntimeSpec): string {
  const envEntries = Object.entries(runtime.environment).flatMap(([key, value]) => [
    `    <key>${escapeXmlText(key)}</key>`,
    `    <string>${escapeXmlText(value)}</string>`,
  ]);
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${escapeXmlText(LAUNCHD_LABEL)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...runtime.programArguments.map((arg) => `    <string>${escapeXmlText(arg)}</string>`),
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...envEntries,
    `  </dict>`,
    `  <key>WorkingDirectory</key>`,
    `  <string>${escapeXmlText(paths.homeDir)}</string>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>5</integer>`,
    `  <key>ExitTimeOut</key>`,
    `  <integer>90</integer>`,
    `  <key>ProcessType</key>`,
    `  <string>Interactive</string>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${escapeXmlText(paths.stdoutLogPath)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${escapeXmlText(paths.stderrLogPath)}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

function runLaunchctl(args: ReadonlyArray<string>): CommandOutput {
  const result = NodeChildProcess.spawnSync("launchctl", [...args], {
    encoding: "utf8",
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function resolveGuiDomain(): {
  readonly uid: number;
  readonly domainTarget: string;
  readonly serviceTarget: string;
} {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("Could not determine numeric macOS UID via process.getuid().");
  }
  const domainTarget = `gui/${String(uid)}`;
  return {
    uid,
    domainTarget,
    serviceTarget: `${domainTarget}/${LAUNCHD_LABEL}`,
  };
}

function inspectLaunchctlLoaded(serviceTarget: string): {
  readonly loaded: boolean;
  readonly pid?: number;
  readonly state?: string;
} {
  const res = runLaunchctl(["print", serviceTarget]);
  if (res.status !== 0) {
    return { loaded: false };
  }
  const pidMatch = res.stdout.match(/\bpid\s*=\s*(\d+)/u);
  const stateMatch = res.stdout.match(/\bstate\s*=\s*([^\n]+)/u);
  const pid = pidMatch?.[1] !== undefined ? Number.parseInt(pidMatch[1], 10) : undefined;
  const state = stateMatch?.[1]?.trim();
  return {
    loaded: true,
    ...(pid !== undefined && Number.isInteger(pid) ? { pid } : {}),
    ...(state !== undefined && state.length > 0 ? { state } : {}),
  };
}

async function probeLocalServer(): Promise<{
  readonly ok: boolean;
  readonly httpStatus?: number;
  readonly error?: string;
}> {
  try {
    const response = await fetch(SERVER_PROBE_URL, {
      method: "GET",
      signal: AbortSignal.timeout(2_000),
    });
    return {
      ok: response.status === 200,
      httpStatus: response.status,
    };
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

async function probeServerHealth(port: number): Promise<{
  readonly ok: boolean;
  readonly httpStatus?: number;
  readonly error?: string;
}> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(2_000),
    });
    return {
      ok: response.status === 200,
      httpStatus: response.status,
    };
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

function bootoutAndWait(serviceTarget: string): void {
  // Unload the LaunchAgent BEFORE swapping the ad-hoc signed app snapshot so macOS AMFI
  // does not enforce the previous binary's Launch Constraint CDHash on respawn.
  runLaunchctl(["bootout", serviceTarget]);
  const waitDeadline = Date.now() + BOOTOUT_WAIT_TIMEOUT_MS;
  while (Date.now() < waitDeadline) {
    if (!inspectLaunchctlLoaded(serviceTarget).loaded) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
}

async function waitForServerReadiness(
  serviceTarget: string,
  port: number,
  stderrLogPath: string,
): Promise<boolean> {
  const deadline = Date.now() + HEALTH_PROBE_TIMEOUT_MS;
  let lastProbe: { readonly ok: boolean; readonly httpStatus?: number; readonly error?: string } = {
    ok: false,
    error: "timed out",
  };
  while (Date.now() < deadline) {
    lastProbe = await probeServerHealth(port);
    if (lastProbe.ok) {
      const launchd = inspectLaunchctlLoaded(serviceTarget);
      console.log(
        `  Health:     HTTP ${String(lastProbe.httpStatus ?? 200)} OK on http://127.0.0.1:${String(port)}/health (pid=${launchd.pid !== undefined ? String(launchd.pid) : "unknown"})`,
      );
      return true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(HEALTH_PROBE_INTERVAL_MS, remaining)),
    );
  }
  const launchd = inspectLaunchctlLoaded(serviceTarget);
  console.warn(
    `  Warning:    http://127.0.0.1:${String(port)}/health did not return HTTP 200 within ${String(Math.round(HEALTH_PROBE_TIMEOUT_MS / 1000))}s (pid=${launchd.pid !== undefined ? String(launchd.pid) : "none"}, ${lastProbe.httpStatus !== undefined ? `HTTP ${String(lastProbe.httpStatus)}` : (lastProbe.error ?? "unreachable")}). Check ${stderrLogPath}.`,
  );
  return false;
}

function readLocalEnvironmentEnabled(filePath: string): {
  readonly exists: boolean;
  readonly value?: boolean;
  readonly error?: string;
} {
  if (!isFile(filePath)) {
    return { exists: false };
  }
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { exists: true, error: "not a JSON object" };
    }
    const raw = (parsed as Record<string, unknown>).localEnvironmentEnabled;
    if (typeof raw === "boolean") {
      return { exists: true, value: raw };
    }
    return { exists: true };
  } catch (cause) {
    return {
      exists: true,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

function formatLocalEnvSetting(
  label: string,
  filePath: string,
  result: ReturnType<typeof readLocalEnvironmentEnabled>,
): string {
  if (!result.exists) return `${label} (${filePath}): absent`;
  if (result.error !== undefined) return `${label} (${filePath}): unreadable (${result.error})`;
  if (result.value === undefined)
    return `${label} (${filePath}): localEnvironmentEnabled unset (default true)`;
  return `${label} (${filePath}): localEnvironmentEnabled=${String(result.value)}`;
}

function printDesktopSettingsInstructions(paths: Paths): void {
  console.log("");
  console.log(
    "Next step — disable Desktop's embedded local server so Mac UI updates restart in ~2s with zero local session loss:",
  );
  console.log("  1. Open T3 Desktop -> Settings -> General / Local Environment.");
  console.log('  2. Turn OFF "Local environment" (sets "localEnvironmentEnabled": false in');
  console.log(`     ${paths.desktopSettingsJsonPath}).`);
  console.log(
    `  3. Connect T3 Desktop to your detached local server at http://127.0.0.1:${String(SERVER_PORT)} (run \`node scripts/tjn-mac-server-launchd.ts pair\` for a 1-click pairing URL).`,
  );
  console.log("  4. Verify everything is healthy with:");
  console.log("       node scripts/tjn-mac-server-launchd.ts status");
}

function requireMacOS(): void {
  if (process.platform !== "darwin") {
    throw new Error(
      `This CLI manages macOS launchd agents and requires darwin (got ${process.platform}).`,
    );
  }
}

async function runStatus(): Promise<void> {
  requireMacOS();
  const paths = resolvePaths();
  const { serviceTarget } = resolveGuiDomain();
  const plistExists = isFile(paths.plistPath);
  const launchd = inspectLaunchctlLoaded(serviceTarget);
  const probe = await probeLocalServer();
  const settingsJson = readLocalEnvironmentEnabled(paths.settingsJsonPath);
  const desktopSettingsJson = readLocalEnvironmentEnabled(paths.desktopSettingsJsonPath);
  const runtime = resolveServerRuntime(paths);

  console.log(`LaunchAgent label:  ${LAUNCHD_LABEL}`);
  console.log(`Plist file:         ${plistExists ? "present" : "missing"} (${paths.plistPath})`);
  console.log(
    `launchctl status:   ${
      launchd.loaded
        ? `loaded${launchd.state !== undefined ? ` (state=${launchd.state}` : ""}${
            launchd.pid !== undefined
              ? `${launchd.state !== undefined ? ", " : " ("}pid=${String(launchd.pid)}`
              : ""
          }${launchd.state !== undefined || launchd.pid !== undefined ? ")" : ""}`
        : `not loaded (${serviceTarget})`
    }`,
  );
  console.log(
    `HTTP 127.0.0.1:${String(SERVER_PORT)}: ${
      probe.ok
        ? "HTTP 200 OK"
        : probe.httpStatus !== undefined
          ? `HTTP ${String(probe.httpStatus)}`
          : `unreachable (${probe.error ?? "no response"})`
    }`,
  );
  console.log(`Detected runtime:   ${runtime.description}`);
  const appId = readBundleIdentity(APP_BUNDLE_PATH);
  const snapId = readBundleIdentity(paths.snapshotAppPath);
  const staleTag = !bundleIdentitiesMatch(appId, snapId) ? " [STALE SNAPSHOT]" : "";
  console.log(`App vs snapshot:    app=${appId.label} | snapshot=${snapId.label}${staleTag}`);
  console.log(formatLocalEnvSetting("settings.json", paths.settingsJsonPath, settingsJson));
  console.log(
    formatLocalEnvSetting(
      "desktop-settings.json",
      paths.desktopSettingsJsonPath,
      desktopSettingsJson,
    ),
  );

  const detachedSettingDisabled =
    desktopSettingsJson.value === false || settingsJson.value === false;
  console.log(
    `Detached mode:      ${
      plistExists && launchd.loaded && probe.ok && detachedSettingDisabled
        ? "ACTIVE (detached launchd server running; Desktop localEnvironmentEnabled=false)"
        : "NOT FULLY ACTIVE"
    }`,
  );
}

async function runInstall(dryRun: boolean): Promise<void> {
  requireMacOS();
  const paths = resolvePaths();
  const { domainTarget, serviceTarget } = resolveGuiDomain();
  const runtime = resolveServerRuntime(paths);
  if (!runtime.available && !dryRun) {
    throw new Error(
      `No server runtime found: neither ${APP_BUNDLE_PATH} nor ${paths.runtimeCurrentLauncher} exists.`,
    );
  }
  const plistXml = renderLaunchAgentPlist(paths, runtime);

  if (dryRun) {
    console.log(`[dry-run] Target plist:  ${paths.plistPath}`);
    console.log(`[dry-run] Runtime:       ${runtime.description}`);
    if (runtime.kind === "app-snapshot") {
      console.log(
        `[dry-run] Would clone:   ${APP_BUNDLE_PATH} -> ${paths.snapshotAppPath} (APFS cp -cR)`,
      );
    }
    console.log(`[dry-run] Stdout log:    ${paths.stdoutLogPath}`);
    console.log(`[dry-run] Stderr log:    ${paths.stderrLogPath}`);
    console.log(`[dry-run] Would run:     launchctl bootout ${serviceTarget} (if loaded)`);
    console.log(`[dry-run] Would run:     launchctl enable ${serviceTarget}`);
    console.log(`[dry-run] Would run:     launchctl bootstrap ${domainTarget} ${paths.plistPath}`);
    console.log("");
    console.log("--- Rendered plist ---");
    process.stdout.write(plistXml);
    console.log("--- End plist ---");
    printDesktopSettingsInstructions(paths);
    return;
  }

  const current = inspectLaunchctlLoaded(serviceTarget);
  if (current.loaded) {
    bootoutAndWait(serviceTarget);
  }

  let previousPath: string | null = null;
  if (runtime.kind === "app-snapshot") {
    previousPath = syncAppSnapshot(paths).previousPath;
  }
  const updatedRuntime = resolveServerRuntime(paths);
  const updatedPlistXml = renderLaunchAgentPlist(paths, updatedRuntime);
  NodeFS.mkdirSync(paths.launchAgentsDir, { recursive: true });
  NodeFS.mkdirSync(paths.logsDir, { recursive: true });

  NodeFS.writeFileSync(paths.plistPath, updatedPlistXml, { encoding: "utf8", mode: 0o644 });
  runLaunchctl(["enable", serviceTarget]);
  const bootstrap = runLaunchctl(["bootstrap", domainTarget, paths.plistPath]);
  if (bootstrap.status !== 0) {
    const detail = `${bootstrap.stderr}\n${bootstrap.stdout}`.trim();
    if (previousPath !== null) {
      bootoutAndWait(serviceTarget);
      rollbackAppSnapshot(paths, previousPath);
    }
    throw new Error(
      `launchctl bootstrap ${domainTarget} ${paths.plistPath} failed (exit ${String(bootstrap.status)}): ${detail}`,
    );
  }

  console.log(`Installed and loaded ${LAUNCHD_LABEL} (${updatedRuntime.description}).`);
  console.log(`  Plist:      ${paths.plistPath}`);
  console.log(`  Stdout log: ${paths.stdoutLogPath}`);
  console.log(`  Stderr log: ${paths.stderrLogPath}`);
  const healthy = await waitForServerReadiness(
    serviceTarget,
    readRuntimeServerPort(paths),
    paths.stderrLogPath,
  );
  if (!healthy) {
    if (previousPath !== null) {
      console.warn("Rolling back launchd snapshot after readiness check failure...");
      bootoutAndWait(serviceTarget);
      rollbackAppSnapshot(paths, previousPath);
      const rollbackRuntime = resolveServerRuntime(paths);
      NodeFS.writeFileSync(paths.plistPath, renderLaunchAgentPlist(paths, rollbackRuntime), {
        encoding: "utf8",
        mode: 0o644,
      });
      runLaunchctl(["enable", serviceTarget]);
      runLaunchctl(["bootstrap", domainTarget, paths.plistPath]);
      await waitForServerReadiness(
        serviceTarget,
        readRuntimeServerPort(paths),
        paths.stderrLogPath,
      );
    }
    throw new Error(`LaunchAgent ${serviceTarget} did not pass /health readiness check.`);
  }
  cleanupSnapshotBackup(previousPath);
  printDesktopSettingsInstructions(paths);
}

function runUninstall(dryRun: boolean): void {
  requireMacOS();
  const paths = resolvePaths();
  const { serviceTarget } = resolveGuiDomain();
  const plistExists = isFile(paths.plistPath);
  const current = inspectLaunchctlLoaded(serviceTarget);

  if (dryRun) {
    console.log(
      `[dry-run] Service target: ${serviceTarget} (currently ${current.loaded ? "loaded" : "not loaded"})`,
    );
    console.log(
      `[dry-run] Target plist:   ${paths.plistPath} (currently ${plistExists ? "present" : "missing"})`,
    );
    console.log(`[dry-run] Would run:      launchctl bootout ${serviceTarget}`);
    console.log(`[dry-run] Would remove:   ${paths.plistPath}`);
    return;
  }

  if (current.loaded) {
    const bootout = runLaunchctl(["bootout", serviceTarget]);
    if (bootout.status !== 0) {
      const detail = `${bootout.stderr}\n${bootout.stdout}`.trim();
      throw new Error(
        `launchctl bootout ${serviceTarget} failed (exit ${String(bootout.status)}): ${detail}`,
      );
    }
    console.log(`Unloaded ${serviceTarget}.`);
  } else {
    console.log(`${serviceTarget} was not loaded.`);
  }

  if (plistExists) {
    NodeFS.rmSync(paths.plistPath, { force: true });
    console.log(`Removed ${paths.plistPath}.`);
  } else {
    console.log(`Plist already absent (${paths.plistPath}).`);
  }

  console.log("");
  console.log(
    'If returning to Desktop-managed local server, re-enable "Local environment" (localEnvironmentEnabled: true) in T3 Desktop Settings.',
  );
}

async function runUpgradeIfIdle(force: boolean, expectSha?: string): Promise<void> {
  requireMacOS();
  const paths = resolvePaths();
  const { domainTarget, serviceTarget } = resolveGuiDomain();
  const launchd = inspectLaunchctlLoaded(serviceTarget);
  if (!launchd.loaded) {
    console.log(`LaunchAgent ${serviceTarget} is not loaded; nothing to upgrade.`);
    return;
  }
  const appId = readBundleIdentity(APP_BUNDLE_PATH);
  const snapId = readBundleIdentity(paths.snapshotAppPath);
  const expectedSha12 =
    expectSha && /^[a-f0-9]{7,40}$/i.test(expectSha.trim())
      ? expectSha.trim().slice(0, 12).toLowerCase()
      : null;
  if (expectedSha12 !== null && appId.commitHash !== expectedSha12) {
    console.warn(
      `Warning: ${APP_BUNDLE_PATH} is at ${appId.label}, behind expected ${expectedSha12} (mac-app-behind).`,
    );
  }
  if (!force && bundleIdentitiesMatch(appId, snapId)) {
    console.log(`Detached launchd snapshot already matches ${appId.label}; no restart needed.`);
    return;
  }
  if (!force) {
    const activeRuns = countActiveLocalRuns(paths.dbPath);
    if (activeRuns > 0) {
      console.log(
        `Deferred launchd upgrade (${snapId.label} -> ${appId.label}): ${String(activeRuns)} active run(s) in progress.`,
      );
      return;
    }
  }
  bootoutAndWait(serviceTarget);
  const { previousPath } = syncAppSnapshot(paths);
  const rollbackAndFail = async (reason: string): Promise<never> => {
    console.error(
      `Upgrade failed (${reason}); attempting automatic rollback to ${snapId.label}...`,
    );
    bootoutAndWait(serviceTarget);
    const restored = rollbackAppSnapshot(paths, previousPath);
    if (restored) {
      const rollbackRuntime = resolveServerRuntime(paths);
      NodeFS.writeFileSync(paths.plistPath, renderLaunchAgentPlist(paths, rollbackRuntime), {
        encoding: "utf8",
        mode: 0o644,
      });
      runLaunchctl(["enable", serviceTarget]);
      const rbBoot = runLaunchctl(["bootstrap", domainTarget, paths.plistPath]);
      const rbHealthy =
        rbBoot.status === 0
          ? await waitForServerReadiness(
              serviceTarget,
              readRuntimeServerPort(paths),
              paths.stderrLogPath,
            )
          : false;
      throw new Error(
        `Upgrade to ${appId.label} failed (${reason}); rolled back to ${snapId.label} (restored health=${rbHealthy ? "OK" : "FAILED"}).`,
      );
    }
    throw new Error(
      `Upgrade to ${appId.label} failed (${reason}); no previous snapshot to restore.`,
    );
  };

  const runtime = resolveServerRuntime(paths);
  const plistXml = renderLaunchAgentPlist(paths, runtime);
  NodeFS.mkdirSync(paths.launchAgentsDir, { recursive: true });
  NodeFS.mkdirSync(paths.logsDir, { recursive: true });
  NodeFS.writeFileSync(paths.plistPath, plistXml, { encoding: "utf8", mode: 0o644 });
  runLaunchctl(["enable", serviceTarget]);
  const bootstrap = runLaunchctl(["bootstrap", domainTarget, paths.plistPath]);
  if (bootstrap.status !== 0) {
    const detail = `${bootstrap.stderr}\n${bootstrap.stdout}`.trim();
    await rollbackAndFail(
      `launchctl bootstrap ${domainTarget} ${paths.plistPath} failed (exit ${String(bootstrap.status)}): ${detail}`,
    );
  }
  const healthy = await waitForServerReadiness(
    serviceTarget,
    readRuntimeServerPort(paths),
    paths.stderrLogPath,
  );
  if (!healthy) {
    await rollbackAndFail(
      `HTTP 200 /health readiness check timed out on port ${String(readRuntimeServerPort(paths))}`,
    );
  }
  cleanupSnapshotBackup(previousPath);
  console.log(
    `Upgraded detached launchd snapshot (${snapId.label} -> ${appId.label}) and reloaded ${serviceTarget} (bootout -> swap -> bootstrap -> /health 200).`,
  );
}

function runPair(openInApp: boolean): void {
  requireMacOS();
  const paths = resolvePaths();
  const snapshotApp = appBundlePaths(paths.snapshotAppPath);
  const sourceApp = appBundlePaths(APP_BUNDLE_PATH);
  const bundle = isFile(snapshotApp.executable) ? snapshotApp : sourceApp;
  if (!isFile(bundle.executable) || !isFile(bundle.asar)) {
    throw new Error(`No app bundle found at ${paths.snapshotAppPath} or ${APP_BUNDLE_PATH}.`);
  }
  const res = NodeChildProcess.spawnSync(
    bundle.executable,
    [bundle.serverEntry, "pair", "--base-dir", paths.t3Home],
    {
      encoding: "utf8",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", T3CODE_HOME: paths.t3Home },
    },
  );
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    throw new Error(`pair command exited with code ${String(res.status ?? 1)}`);
  }
  if (openInApp) {
    const match =
      res.stdout.match(/https?:\/\/[^\s]+#token=[^\s]+/i) ??
      res.stdout.match(/pairingUrl:\s*(\S+)/i);
    const rawUrl = match?.[1] ?? match?.[0];
    if (rawUrl) {
      const parsed = new URL(rawUrl);
      parsed.protocol = "http:";
      parsed.hostname = "127.0.0.1";
      parsed.port = String(readRuntimeServerPort(paths));
      const scheme = process.env.T3CODE_PROTOCOL_SCHEME?.trim() || "t3code-tjn";
      const deepLink = `${scheme}://pair?pairingUrl=${encodeURIComponent(parsed.toString())}`;
      NodeChildProcess.spawnSync("open", ["-a", APP_BUNDLE_PATH, deepLink], { encoding: "utf8" });
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(USAGE.trimEnd());
    return;
  }

  const rest = args.slice(1);
  let dryRun = false;
  let force = false;
  let openInApp = false;
  let expectSha: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--dry-run" && (command === "install" || command === "uninstall")) {
      dryRun = true;
    } else if (arg === "--force" && command === "upgrade-if-idle") {
      force = true;
    } else if (arg === "--expect-sha" && command === "upgrade-if-idle") {
      const value = rest[i + 1];
      if (!value || !/^[a-f0-9]{7,40}$/i.test(value)) {
        throw new Error(`--expect-sha requires a commit SHA.\n\n${USAGE.trimEnd()}`);
      }
      expectSha = value;
      i += 1;
    } else if (arg === "--open" && command === "pair") {
      openInApp = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE.trimEnd());
      return;
    } else {
      throw new Error(`Unknown argument '${arg}' for '${command}'.\n\n${USAGE.trimEnd()}`);
    }
  }

  if (command === "status") {
    await runStatus();
  } else if (command === "install") {
    await runInstall(dryRun);
  } else if (command === "upgrade-if-idle") {
    await runUpgradeIfIdle(force, expectSha);
  } else if (command === "pair") {
    runPair(openInApp);
  } else if (command === "uninstall") {
    runUninstall(dryRun);
  } else {
    throw new Error(`Unknown command '${command}'.\n\n${USAGE.trimEnd()}`);
  }
}

await main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Error: ${message}`);
  process.exitCode = 1;
});
