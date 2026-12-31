#!/usr/bin/env node
// Fork add-on: opt-in detached macOS launchd LaunchAgent manager for the local T3 Code server.
// Running the local server under launchd with `localEnvironmentEnabled: false` in T3 Desktop
// lets Mac UI updates restart in ~2s with zero local session loss.
// oxlint-disable effecttsgo/node-builtin-import -- standalone Node CLI using only built-ins.
// oxlint-disable effecttsgo/global-console -- standalone CLI writes directly to stdout/stderr.
// oxlint-disable effecttsgo/global-fetch -- standalone CLI probes local HTTP health without Effect runtime.
// oxlint-disable t3code/no-global-process-runtime -- standalone CLI runs outside Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const LAUNCHD_LABEL = "dev.neuman.t3code.server";
const PLIST_FILENAME = `${LAUNCHD_LABEL}.plist`;
const SERVER_HOST = "127.0.0.1";
const SERVER_PORT = 3773;
const SERVER_PROBE_URL = `http://${SERVER_HOST}:${String(SERVER_PORT)}/`;
const APP_BUNDLE_PATH = "/Applications/ndev.t3code.app";
const APP_EXECUTABLE_PATH = NodePath.join(APP_BUNDLE_PATH, "Contents", "MacOS", "ndev.t3code");
const APP_SERVER_ENTRY_PATH = NodePath.join(
  APP_BUNDLE_PATH,
  "Contents",
  "Resources",
  "app.asar",
  "apps",
  "server",
  "dist",
  "bin.mjs",
);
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
  status                  Inspect LaunchAgent plist, launchctl state, HTTP 200 on ${SERVER_HOST}:${String(SERVER_PORT)}, and localEnvironmentEnabled setting (read-only)
  install [--dry-run]     Generate ${PLIST_FILENAME} and bootstrap it with launchctl (opt-in)
  uninstall [--dry-run]   Bootout the LaunchAgent and remove ${PLIST_FILENAME}
`;

interface Paths {
  readonly homeDir: string;
  readonly t3Home: string;
  readonly launchAgentsDir: string;
  readonly plistPath: string;
  readonly logsDir: string;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
  readonly runtimeCurrentLauncher: string;
  readonly userdataDir: string;
  readonly settingsJsonPath: string;
  readonly desktopSettingsJsonPath: string;
}

interface ServerRuntimeSpec {
  readonly kind: "app-bundle" | "runtime-current";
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
  return {
    homeDir,
    t3Home,
    launchAgentsDir,
    plistPath: NodePath.join(launchAgentsDir, PLIST_FILENAME),
    logsDir,
    stdoutLogPath: NodePath.join(logsDir, "ndev.t3code-server.out.log"),
    stderrLogPath: NodePath.join(logsDir, "ndev.t3code-server.err.log"),
    runtimeCurrentLauncher: NodePath.join(t3Home, "runtime", "current", "t3"),
    userdataDir,
    settingsJsonPath: NodePath.join(userdataDir, "settings.json"),
    desktopSettingsJsonPath: NodePath.join(userdataDir, "desktop-settings.json"),
  };
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildLaunchdPath(homeDir: string): string {
  const candidates = [
    NodePath.join(homeDir, ".local", "bin"),
    ...(process.env.PATH ? process.env.PATH.split(":").filter((entry) => entry.length > 0) : []),
    ...DEFAULT_LAUNCHD_PATH_ENTRIES,
  ];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const entry of candidates) {
    if (!NodePath.isAbsolute(entry) || seen.has(entry)) continue;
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

function resolveServerRuntime(paths: Paths): ServerRuntimeSpec {
  const commonArgs = [
    "--host",
    SERVER_HOST,
    "--port",
    String(SERVER_PORT),
    "--no-browser",
    "--base-dir",
    paths.t3Home,
  ];
  const baseEnv: Record<string, string> = {
    PATH: buildLaunchdPath(paths.homeDir),
    T3CODE_HOME: paths.t3Home,
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    LC_CTYPE: "UTF-8",
  };

  const appAsarPath = NodePath.join(APP_BUNDLE_PATH, "Contents", "Resources", "app.asar");
  const hasAppBundle = isFile(APP_EXECUTABLE_PATH) && isFile(appAsarPath);
  if (hasAppBundle) {
    return {
      kind: "app-bundle",
      programArguments: [APP_EXECUTABLE_PATH, APP_SERVER_ENTRY_PATH, ...commonArgs],
      environment: {
        ...baseEnv,
        ELECTRON_RUN_AS_NODE: "1",
      },
      available: true,
      description: `installed app bundle (${APP_BUNDLE_PATH})`,
    };
  }

  const hasRuntimeCurrent = isFile(paths.runtimeCurrentLauncher);
  if (hasRuntimeCurrent) {
    return {
      kind: "runtime-current",
      programArguments: [paths.runtimeCurrentLauncher, ...commonArgs],
      environment: baseEnv,
      available: true,
      description: `runtime launcher (${paths.runtimeCurrentLauncher})`,
    };
  }

  return {
    kind: "app-bundle",
    programArguments: [APP_EXECUTABLE_PATH, APP_SERVER_ENTRY_PATH, ...commonArgs],
    environment: {
      ...baseEnv,
      ELECTRON_RUN_AS_NODE: "1",
    },
    available: false,
    description: `installed app bundle (${APP_BUNDLE_PATH}) [not found]`,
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
    `  3. Connect T3 Desktop to your detached local server at http://${SERVER_HOST}:${String(SERVER_PORT)}.`,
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
    `HTTP ${SERVER_HOST}:${String(SERVER_PORT)}: ${
      probe.ok
        ? "HTTP 200 OK"
        : probe.httpStatus !== undefined
          ? `HTTP ${String(probe.httpStatus)}`
          : `unreachable (${probe.error ?? "no response"})`
    }`,
  );
  console.log(`Detected runtime:   ${runtime.description}`);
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

function runInstall(dryRun: boolean): void {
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

  NodeFS.mkdirSync(paths.launchAgentsDir, { recursive: true });
  NodeFS.mkdirSync(paths.logsDir, { recursive: true });

  const current = inspectLaunchctlLoaded(serviceTarget);
  if (current.loaded) {
    runLaunchctl(["bootout", serviceTarget]);
  }

  NodeFS.writeFileSync(paths.plistPath, plistXml, { encoding: "utf8", mode: 0o644 });
  runLaunchctl(["enable", serviceTarget]);
  const bootstrap = runLaunchctl(["bootstrap", domainTarget, paths.plistPath]);
  if (bootstrap.status !== 0) {
    const detail = `${bootstrap.stderr}\n${bootstrap.stdout}`.trim();
    throw new Error(
      `launchctl bootstrap ${domainTarget} ${paths.plistPath} failed (exit ${String(bootstrap.status)}): ${detail}`,
    );
  }

  console.log(`Installed and loaded ${LAUNCHD_LABEL} (${runtime.description}).`);
  console.log(`  Plist:      ${paths.plistPath}`);
  console.log(`  Stdout log: ${paths.stdoutLogPath}`);
  console.log(`  Stderr log: ${paths.stderrLogPath}`);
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(USAGE.trimEnd());
    return;
  }

  const rest = args.slice(1);
  let dryRun = false;
  for (const arg of rest) {
    if (arg === "--dry-run" && (command === "install" || command === "uninstall")) {
      dryRun = true;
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
    runInstall(dryRun);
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
