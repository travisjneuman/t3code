// Fork add-on: Post-Monty fleet health gate (`doctor --post-monty`) and unified resumable
// Full Monty orchestration (`full-monty`).
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers -- tjn-hosts runs as plain Node without an Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  compareVersions,
  record,
  Refusal,
  run,
  sshNodeModule,
  version,
  type Host,
  type HostConfig,
} from "./remote.ts";
import { runActivateIdleFleet } from "./activateIdle.ts";
import { checkFleetAuthParity, runFleetAuthSync, type FleetAuthSyncReport } from "./authSync.ts";
import { probeHostResources, type HostResourceReport } from "./resources.ts";
import { withFullAiupDefault } from "./services.ts";

export type GateStatus = "PASS" | "WARN" | "FAIL";

export interface MigrationHead {
  readonly id: number;
  readonly name: string;
}

export interface HostLiveProbe {
  readonly name: string;
  readonly os: string;
  readonly local: boolean;
  readonly reachable: boolean;
  readonly error: string | null;
  readonly activeVersion: string | null;
  readonly forkCommit: string | null;
  readonly pid: number | null;
  readonly pidAlive: boolean;
  readonly postSoakPid: number | null;
  readonly postSoakPidAlive: boolean | null;
  readonly soakStatus: "pass" | "fail" | "skipped" | "unavailable";
  readonly httpHealth: {
    readonly ok: boolean;
    readonly port: number;
    readonly statusCode: number | null;
    readonly error: string | null;
  };
  readonly database: {
    readonly exists: boolean;
    readonly upstream: MigrationHead | null;
    readonly fork: MigrationHead | null;
    readonly error: string | null;
  };
  readonly crashBundleCount: number;
  readonly maintenanceLockPath: string | null;
  readonly launchd?: {
    readonly label: string;
    readonly plistPresent: boolean;
    readonly loaded: boolean;
    readonly pid: number | null;
    readonly state: string | null;
  } | null;
}

export interface ServicesParityReport {
  readonly status: GateStatus;
  readonly resultFilePresent: boolean;
  readonly finishedAt: string | null;
  readonly ageHours: number | null;
  readonly hermesState: string | null;
  readonly hermesVersion: string | null;
  readonly failedServices: readonly string[];
  readonly heldServices: readonly string[];
  readonly cliParity: ReadonlyArray<{
    readonly tool: string;
    readonly status: string;
    readonly version: string | null;
    readonly versions: Record<string, string>;
  }>;
  readonly shadowedPaths: ReadonlyArray<{
    readonly host: string;
    readonly tool: string;
    readonly paths: readonly string[];
  }>;
  readonly summary: string;
}

export interface OwnerCoreEntry {
  readonly label: string;
  readonly path: string;
  readonly exists: boolean;
  readonly hasMarkers: boolean;
  readonly sha256Short: string | null;
  readonly matchesCanonical: boolean | null;
  readonly splitVerified?: boolean;
  readonly driftedRules?: readonly string[];
}

export interface OwnerCoreParityReport {
  readonly status: GateStatus;
  readonly canonicalPath: string;
  readonly canonicalExists: boolean;
  readonly canonicalSha256Short: string | null;
  readonly targets: readonly OwnerCoreEntry[];
  readonly summary: string;
}

export interface ServeMaintenanceReport {
  readonly status: GateStatus;
  readonly active: boolean;
  readonly code: "SERVE_MAINTENANCE_ACTIVE" | "CLEAR";
  readonly inWeeklyWindow: boolean;
  readonly easternTimeLabel: string;
  readonly lockHost: string | null;
  readonly lockPath: string | null;
  readonly summary: string;
}

export interface ProviderAuthExpiryItem {
  readonly provider: string;
  readonly instanceId: string;
  readonly authStatus: string;
  readonly loginExpiresAt: string | null;
  readonly remainingDays: number | null;
  readonly state: "ok" | "near-expiry" | "expired" | "unauthenticated";
}

export interface AddonsAndAuthReport {
  readonly status: GateStatus;
  readonly addonsStatus: GateStatus;
  readonly addonsCount: number;
  readonly extensionPointsCount: number;
  readonly checkedPaths: number;
  readonly missingPaths: readonly string[];
  readonly addonsError: string | null;
  readonly authStatus: GateStatus;
  readonly providersChecked: number;
  readonly authWarnings: readonly ProviderAuthExpiryItem[];
  readonly summary: string;
}

export interface PeerLinkMeshItem {
  readonly environmentId: string;
  readonly label: string;
  readonly expiresAt: string | null;
  readonly remainingDays: number | null;
  readonly expiryState: "ok" | "near-expiry" | "expired" | "unknown";
  readonly lastReachedAt: string | null;
  readonly lastError: string | null;
}

export interface PeerLinkMeshReport {
  readonly status: GateStatus;
  readonly dbExists: boolean;
  readonly tableName: string | null;
  readonly linkCount: number;
  readonly healthyCount: number;
  readonly expiringSoonCount: number;
  readonly expiredCount: number;
  readonly erroredCount: number;
  readonly links: readonly PeerLinkMeshItem[];
  readonly error: string | null;
  readonly summary: string;
}

export interface PostMontyGateRow {
  readonly gate: string;
  readonly status: GateStatus;
  readonly detail: string;
}

export interface PostMontyReport {
  readonly timestamp: string;
  readonly soakSeconds: number;
  readonly overallStatus: GateStatus;
  readonly hosts: readonly HostLiveProbe[];
  readonly servicesParity: ServicesParityReport;
  readonly ownerCoreParity: OwnerCoreParityReport;
  readonly serveMaintenance: ServeMaintenanceReport;
  readonly addonsAndAuth: AddonsAndAuthReport;
  readonly peerLinkMesh: PeerLinkMeshReport;
  readonly fleetAuthParity: FleetAuthSyncReport;
  readonly hostResources?: Readonly<Record<string, HostResourceReport | null>>;
  readonly matrix: readonly PostMontyGateRow[];
}

export interface PostMontyOptions {
  readonly repoRoot: string;
  readonly servicesResultFile: string;
  readonly soakSeconds?: number | undefined;
  readonly json?: boolean | undefined;
  readonly selectedHosts?: readonly string[] | undefined;
  readonly includeLocal?: boolean | undefined;
  readonly expectedSha?: string | undefined;
  readonly strictShaMatch?: boolean | undefined;
  readonly deferredHosts?: readonly string[] | undefined;
  readonly collectResources?: boolean | undefined;
  readonly writeOut?: ((line: string) => void) | undefined;
  readonly precomputedAuthReport?: FleetAuthSyncReport | undefined;
}

export type FullMontyStageName =
  | "preflight"
  | "build-fleet"
  | "activate-idle"
  | "auth-sync"
  | "verify-post-monty"
  | "receipt";
export type FullMontyStageStatus = "pending" | "running" | "done" | "warn" | "skipped" | "failed";

export interface FullMontyStageState {
  status: FullMontyStageStatus;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  detail: string | null;
}

export interface FullMontyState {
  schemaVersion: 1;
  headSha: string;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  status: "running" | "succeeded" | "failed";
  options: {
    skipServices: boolean;
    skipAuthSync?: boolean;
    activateIdle?: boolean;
    swapMacApp?: boolean;
    soakSeconds: number;
    writeReceipt: boolean;
    summary: string | null;
  };
  stages: Record<FullMontyStageName, FullMontyStageState>;
}

export interface FullMontyCliOptions {
  readonly repoRoot: string;
  readonly servicesResultFile: string;
  readonly stateFile?: string | undefined;
  readonly dryRun: boolean;
  readonly resume: boolean;
  readonly skipServices: boolean;
  readonly skipAuthSync?: boolean | undefined;
  readonly activateIdle?: boolean | undefined;
  readonly swapMacApp?: boolean | undefined;
  readonly soakSeconds: number;
  readonly writeReceipt: boolean;
  readonly summary?: string | undefined;
  readonly writeOut?: ((line: string) => void) | undefined;
  readonly runBuildLocal: (headSha: string) => Promise<void>;
  readonly runServicesUpdate: (options?: { readonly fullAiup?: boolean }) => Promise<number>;
  readonly runReceipt: (options: {
    summary?: string | undefined;
    write: boolean;
    postMontyReport?: PostMontyReport | undefined;
  }) => Promise<void>;
}

export const FULL_MONTY_STATE_FILE = NodePath.join(
  NodeOS.homedir(),
  "Library",
  "Application Support",
  "t3code-fork",
  "full-monty-state.json",
);

const FULL_MONTY_STAGES: readonly FullMontyStageName[] = [
  "preflight",
  "build-fleet",
  "activate-idle",
  "auth-sync",
  "verify-post-monty",
  "receipt",
];
const OWNER_CORE_START = "<!-- owner-core:start -->";
const OWNER_CORE_END = "<!-- owner-core:end -->";
const SERVICES_FRESHNESS_WARN_HOURS = 24;
const PROVIDER_EXPIRY_WARN_DAYS = 7;
const PEER_LINK_EXPIRY_WARN_DAYS = 7;
const DEFAULT_T3_PORT = 3773;
const HTTP_HEALTH_TIMEOUT_MS = 2500;
const INITIAL_PROBE_RETRY_MAX = 2;
const INITIAL_PROBE_RETRY_DELAY_MS = 2500;
const DAY_MS = 86_400_000;
const DARWIN_APP_BUNDLE_PATH =
  process.env.T3CODE_APP_BUNDLE_PATH?.trim() || "/Applications/ndev.t3code.app";
const MAC_LAUNCHD_LABEL = process.env.T3CODE_LAUNCHD_LABEL?.trim() || "dev.neuman.t3code.server";
const MAC_LAUNCHD_PLIST_PATH = NodePath.join(
  NodeOS.homedir(),
  "Library",
  "LaunchAgents",
  `${MAC_LAUNCHD_LABEL}.plist`,
);

// Read-only probe executed over SSH on each remote host. Never reads tokens or secret files.
const REMOTE_POST_MONTY_PROBE_SOURCE = `
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

function readRuntimeInfo(t3Home) {
  let activeVersion = null;
  try {
    const raw = NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.activeVersion === "string") activeVersion = parsed.activeVersion;
  } catch {}

  let forkCommit = null;
  if (activeVersion) {
    try {
      const sha = NodeFS.readFileSync(
        NodePath.join(t3Home, "runtime", "versions", activeVersion, ".fork-source-sha"),
        "utf8",
      ).trim();
      if (/^[a-f0-9]{40}$/.test(sha)) forkCommit = sha.slice(0, 12);
    } catch {}
    if (!forkCommit) {
      const plus = activeVersion.indexOf("+");
      if (plus !== -1) forkCommit = activeVersion.slice(plus + 1, plus + 13);
    }
  }

  let pid = null;
  let port = 3773;
  try {
    const raw = NodeFS.readFileSync(NodePath.join(t3Home, "userdata", "server-runtime.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      pid = parsed.pid;
    }
    if (typeof parsed?.port === "number" && Number.isSafeInteger(parsed.port) && parsed.port > 0) {
      port = parsed.port;
    }
    if (!activeVersion && typeof parsed?.serverVersion === "string") {
      activeVersion =
        typeof parsed?.forkBuild === "string" && parsed.forkBuild
          ? \`\${parsed.serverVersion}+\${parsed.forkBuild}\`
          : parsed.serverVersion;
    }
  } catch {}

  return { activeVersion, forkCommit, pid, pidAlive: isPidAlive(pid), port };
}

function checkHttpHealth(port) {
  return new Promise((resolve) => {
    const req = NodeHttp.request(
      { host: "127.0.0.1", port, path: "/health", method: "GET", timeout: 2500 },
      (res) => {
        res.resume();
        const statusCode = res.statusCode ?? null;
        resolve({
          ok: statusCode !== null && statusCode >= 200 && statusCode < 500,
          port,
          statusCode,
          error: null,
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (error) => {
      resolve({
        ok: false,
        port,
        statusCode: null,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    req.end();
  });
}

async function readDatabaseMigrations(t3Home) {
  const dbPath = NodePath.join(t3Home, "userdata", "statev2.sqlite");
  if (!NodeFS.existsSync(dbPath)) {
    return { exists: false, upstream: null, fork: null, error: null };
  }
  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    try {
      const readHead = (table) => {
        const exists = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table);
        if (exists === undefined) return null;
        const row = db
          .prepare(\`SELECT migration_id AS id, name FROM \${table} ORDER BY migration_id DESC LIMIT 1\`)
          .get();
        return row === undefined ? null : { id: Number(row.id), name: String(row.name) };
      };
      return {
        exists: true,
        upstream: readHead("effect_sql_migrations"),
        fork: readHead("fork_sql_migrations"),
        error: null,
      };
    } finally {
      db.close();
    }
  } catch (error) {
    return {
      exists: true,
      upstream: null,
      fork: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function countCrashBundles(t3Home) {
  try {
    const dir = NodePath.join(t3Home, "userdata", "crash-bundles");
    return NodeFS.readdirSync(dir).filter((name) => name.endsWith(".json") && !name.startsWith(".")).length;
  } catch {
    return 0;
  }
}

function findMaintenanceLock(t3Home, checkMaintenanceLock) {
  if (!checkMaintenanceLock) return null;
  const home = NodeOS.homedir();
  const candidates = [
    NodePath.join(t3Home, "maintenance.lock"),
    NodePath.join(home, ".t3", "maintenance.lock"),
    NodePath.join(home, "maintenance.lock"),
    "/var/lock/maintenance.lock",
    "/tmp/maintenance.lock",
  ];
  for (const candidate of candidates) {
    try {
      if (NodeFS.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

try {
  const payload = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
  if (payload.pidOnly) {
    const info = readRuntimeInfo(payload.t3Home);
    console.log(JSON.stringify({ pid: info.pid, pidAlive: info.pidAlive }));
  } else {
    const info = readRuntimeInfo(payload.t3Home);
    const [httpHealth, database] = await Promise.all([
      checkHttpHealth(info.port),
      readDatabaseMigrations(payload.t3Home),
    ]);
    console.log(
      JSON.stringify({
        activeVersion: info.activeVersion,
        forkCommit: info.forkCommit,
        pid: info.pid,
        pidAlive: info.pidAlive,
        httpHealth,
        database,
        crashBundleCount: countCrashBundles(payload.t3Home),
        maintenanceLockPath: findMaintenanceLock(payload.t3Home, Boolean(payload.checkMaintenanceLock)),
      }),
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`;

function isServeHost(name: string, host: Host): boolean {
  return /serve/i.test(name) || /serve/i.test(host.ssh);
}

function shortError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  const first = msg
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return first ?? "unknown error";
}

function isLocalPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function checkLocalHttpHealth(
  port: number,
): Promise<{ ok: boolean; port: number; statusCode: number | null; error: string | null }> {
  return new Promise((resolve) => {
    const req = NodeHttp.request(
      { host: "127.0.0.1", port, path: "/health", method: "GET", timeout: HTTP_HEALTH_TIMEOUT_MS },
      (res) => {
        res.resume();
        const statusCode = res.statusCode ?? null;
        resolve({
          ok: statusCode !== null && statusCode >= 200 && statusCode < 500,
          port,
          statusCode,
          error: null,
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (error) => {
      resolve({
        ok: false,
        port,
        statusCode: null,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    req.end();
  });
}

async function readLocalDatabaseMigrations(t3Home: string): Promise<HostLiveProbe["database"]> {
  const dbPath = NodePath.join(t3Home, "userdata", "statev2.sqlite");
  if (!NodeFS.existsSync(dbPath)) {
    return { exists: false, upstream: null, fork: null, error: null };
  }
  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    try {
      const readHead = (table: string): MigrationHead | null => {
        const exists = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table);
        if (exists === undefined) return null;
        const row = db
          .prepare(
            `SELECT migration_id AS id, name FROM ${table} ORDER BY migration_id DESC LIMIT 1`,
          )
          .get() as { id?: unknown; name?: unknown } | undefined;
        return row === undefined ? null : { id: Number(row.id), name: String(row.name) };
      };
      return {
        exists: true,
        upstream: readHead("effect_sql_migrations"),
        fork: readHead("fork_sql_migrations"),
        error: null,
      };
    } finally {
      db.close();
    }
  } catch (error) {
    return {
      exists: true,
      upstream: null,
      fork: null,
      error: shortError(error),
    };
  }
}

function extractSha12(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[a-f0-9]{7,40}$/i.test(trimmed) ? trimmed.slice(0, 12).toLowerCase() : null;
}

function readAsarPackageMeta(asarPath: string): {
  readonly version: string | null;
  readonly commitHash: string | null;
} | null {
  let fd: number | null = null;
  try {
    if (!NodeFS.statSync(asarPath).isFile()) return null;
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
    if (!record(header) || !record(header.files)) return null;
    const pkgEntry = header.files["package.json"];
    if (!record(pkgEntry)) return null;
    let pkgRaw: string;
    if (pkgEntry.unpacked === true) {
      pkgRaw = NodeFS.readFileSync(NodePath.join(`${asarPath}.unpacked`, "package.json"), "utf8");
    } else {
      const size = typeof pkgEntry.size === "number" ? pkgEntry.size : -1;
      const offset =
        typeof pkgEntry.offset === "string"
          ? Number.parseInt(pkgEntry.offset, 10)
          : typeof pkgEntry.offset === "number"
            ? pkgEntry.offset
            : -1;
      if (size <= 0 || size > 4 * 1024 * 1024 || !Number.isSafeInteger(offset) || offset < 0) {
        return null;
      }
      const pkgBuf = Buffer.alloc(size);
      if (NodeFS.readSync(fd, pkgBuf, 0, size, 8 + headerBufSize + offset) < size) return null;
      pkgRaw = pkgBuf.toString("utf8");
    }
    const pkg: unknown = JSON.parse(pkgRaw);
    if (!record(pkg)) return null;
    const rawVer = typeof pkg.version === "string" ? pkg.version.trim() : "";
    const commitHash = extractSha12(pkg.t3codeCommitHash);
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
        // ignore close error
      }
    }
  }
}

function readLocalDarwinAppBuildInfo(
  t3Home: string,
  fallbackCommit: string | null,
  useLaunchdSnapshot = false,
): { readonly activeVersion: string; readonly forkCommit: string | null } | null {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- plain Node local host probe has no Effect runtime.
  if (process.platform !== "darwin") return null;
  const snapshotBundlePath = NodePath.join(
    t3Home,
    "runtime",
    "mac-server-snapshot",
    NodePath.basename(DARWIN_APP_BUNDLE_PATH),
  );
  const snapshotAsarPath = NodePath.join(snapshotBundlePath, "Contents", "Resources", "app.asar");
  const bundlePath =
    useLaunchdSnapshot && NodeFS.existsSync(snapshotAsarPath)
      ? snapshotBundlePath
      : DARWIN_APP_BUNDLE_PATH;
  const asarPath = NodePath.join(bundlePath, "Contents", "Resources", "app.asar");
  const infoPlistPath = NodePath.join(bundlePath, "Contents", "Info.plist");

  // Read authoritative version + t3codeCommitHash directly from the running app.asar package.json
  // instead of trusting host-release.json / host-fleet-build-result.json.
  const asarMeta = readAsarPackageMeta(asarPath);
  let appVersion: string | null = asarMeta?.version ?? null;
  if (appVersion === null) {
    try {
      const plistXml = NodeFS.readFileSync(infoPlistPath, "utf8");
      const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/i.exec(
        plistXml,
      );
      const extracted = match?.[1]?.trim() ?? "";
      if (extracted.length > 0) appVersion = extracted;
    } catch {
      return null;
    }
  }
  if (appVersion === null) return null;

  const plusIdx = appVersion.indexOf("+");
  if (plusIdx !== -1) {
    const embeddedCommit = extractSha12(appVersion.slice(plusIdx + 1));
    return {
      activeVersion: appVersion,
      forkCommit: asarMeta?.commitHash ?? embeddedCommit ?? fallbackCommit,
    };
  }

  const commit = asarMeta?.commitHash ?? fallbackCommit;
  return {
    activeVersion: commit !== null ? `${appVersion}+${commit}` : appVersion,
    forkCommit: commit,
  };
}

function readLocalRuntimeSnapshot(
  t3Home: string,
  useLaunchdSnapshot = false,
): {
  activeVersion: string | null;
  forkCommit: string | null;
  pid: number | null;
  pidAlive: boolean;
  port: number;
  crashBundleCount: number;
} {
  let activeVersion: string | null = null;
  try {
    const raw = NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (record(parsed) && typeof parsed.activeVersion === "string") {
      activeVersion = parsed.activeVersion;
    }
  } catch {
    // Mac desktop app may run without a boot-service state file.
  }

  let pid: number | null = null;
  let port = DEFAULT_T3_PORT;
  let forkCommit: string | null = null;
  try {
    const raw = NodeFS.readFileSync(
      NodePath.join(t3Home, "userdata", "server-runtime.json"),
      "utf8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (record(parsed)) {
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        pid = parsed.pid;
      }
      if (typeof parsed.port === "number" && Number.isSafeInteger(parsed.port) && parsed.port > 0) {
        port = parsed.port;
      }
      if (typeof parsed.forkBuild === "string" && parsed.forkBuild.trim() !== "") {
        forkCommit = parsed.forkBuild.trim().slice(0, 12);
      }
      if (activeVersion === null && typeof parsed.serverVersion === "string") {
        activeVersion =
          forkCommit !== null ? `${parsed.serverVersion}+${forkCommit}` : parsed.serverVersion;
      }
    }
  } catch {
    // No active server-runtime.json.
  }

  if (forkCommit === null && activeVersion !== null) {
    const plus = activeVersion.indexOf("+");
    if (plus !== -1) forkCommit = activeVersion.slice(plus + 1, plus + 13);
  }

  const darwinApp = readLocalDarwinAppBuildInfo(t3Home, forkCommit, useLaunchdSnapshot);
  if (darwinApp !== null) {
    activeVersion = darwinApp.activeVersion;
    forkCommit = darwinApp.forkCommit;
  }

  let crashBundleCount = 0;
  try {
    const dir = NodePath.join(t3Home, "userdata", "crash-bundles");
    crashBundleCount = NodeFS.readdirSync(dir).filter(
      (name) => name.endsWith(".json") && !name.startsWith("."),
    ).length;
  } catch {
    // No crash-bundles directory yet.
  }

  return {
    activeVersion,
    forkCommit,
    pid,
    pidAlive: isLocalPidAlive(pid),
    port,
    crashBundleCount,
  };
}

async function inspectLocalMacLaunchd(): Promise<NonNullable<HostLiveProbe["launchd"]> | null> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- plain Node local host probe has no Effect runtime.
  if (process.platform !== "darwin") return null;
  const plistPresent = NodeFS.existsSync(MAC_LAUNCHD_PLIST_PATH);
  const uid = process.getuid?.();
  if (uid === undefined) {
    return { label: MAC_LAUNCHD_LABEL, plistPresent, loaded: false, pid: null, state: null };
  }
  const serviceTarget = `gui/${String(uid)}/${MAC_LAUNCHD_LABEL}`;
  try {
    const output = await run("launchctl", ["print", serviceTarget]);
    const pidMatch = /\bpid\s*=\s*(\d+)/u.exec(output);
    const stateMatch = /\bstate\s*=\s*([^\n]+)/u.exec(output);
    const parsedPid = pidMatch?.[1] !== undefined ? Number.parseInt(pidMatch[1], 10) : Number.NaN;
    const pid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
    const state = stateMatch?.[1]?.trim() || null;
    return { label: MAC_LAUNCHD_LABEL, plistPresent, loaded: true, pid, state };
  } catch {
    return { label: MAC_LAUNCHD_LABEL, plistPresent, loaded: false, pid: null, state: null };
  }
}

async function probeLocalHost(t3Home: string): Promise<HostLiveProbe> {
  const localName = `${NodeOS.hostname().replace(/\.local$/i, "")} (local)`;
  const launchd = await inspectLocalMacLaunchd();
  const info = readLocalRuntimeSnapshot(t3Home, launchd?.loaded === true);
  const [httpHealth, database] = await Promise.all([
    checkLocalHttpHealth(info.port),
    readLocalDatabaseMigrations(t3Home),
  ]);
  return {
    name: localName,
    os: "darwin",
    local: true,
    reachable: true,
    error: null,
    activeVersion: info.activeVersion,
    forkCommit: info.forkCommit,
    pid: info.pid,
    pidAlive: info.pidAlive,
    postSoakPid: null,
    postSoakPidAlive: null,
    soakStatus: "skipped",
    httpHealth,
    database,
    crashBundleCount: info.crashBundleCount,
    maintenanceLockPath: null,
    launchd,
  };
}

async function probeRemoteHost(name: string, host: Host): Promise<HostLiveProbe> {
  try {
    const output = await sshNodeModule(host, REMOTE_POST_MONTY_PROBE_SOURCE, {
      t3Home: host.t3Home,
      pidOnly: false,
      checkMaintenanceLock: isServeHost(name, host),
    });
    const parsed: unknown = JSON.parse(output);
    if (!record(parsed) || !record(parsed.httpHealth) || !record(parsed.database)) {
      throw new Error("Invalid post-monty probe payload.");
    }
    const db = parsed.database;
    const http = parsed.httpHealth;
    const parseHead = (val: unknown): MigrationHead | null =>
      record(val) && typeof val.id === "number" && typeof val.name === "string"
        ? { id: val.id, name: val.name }
        : null;
    return {
      name,
      os: host.os,
      local: false,
      reachable: true,
      error: null,
      activeVersion: typeof parsed.activeVersion === "string" ? parsed.activeVersion : null,
      forkCommit: typeof parsed.forkCommit === "string" ? parsed.forkCommit : null,
      pid: typeof parsed.pid === "number" ? parsed.pid : null,
      pidAlive: parsed.pidAlive === true,
      postSoakPid: null,
      postSoakPidAlive: null,
      soakStatus: "skipped",
      httpHealth: {
        ok: http.ok === true,
        port: typeof http.port === "number" ? http.port : DEFAULT_T3_PORT,
        statusCode: typeof http.statusCode === "number" ? http.statusCode : null,
        error: typeof http.error === "string" ? http.error : null,
      },
      database: {
        exists: db.exists === true,
        upstream: parseHead(db.upstream),
        fork: parseHead(db.fork),
        error: typeof db.error === "string" ? db.error : null,
      },
      crashBundleCount: typeof parsed.crashBundleCount === "number" ? parsed.crashBundleCount : 0,
      maintenanceLockPath:
        typeof parsed.maintenanceLockPath === "string" ? parsed.maintenanceLockPath : null,
    };
  } catch (error) {
    return {
      name,
      os: host.os,
      local: false,
      reachable: false,
      error: shortError(error),
      activeVersion: null,
      forkCommit: null,
      pid: null,
      pidAlive: false,
      postSoakPid: null,
      postSoakPidAlive: null,
      soakStatus: "unavailable",
      httpHealth: { ok: false, port: DEFAULT_T3_PORT, statusCode: null, error: "unreachable" },
      database: { exists: false, upstream: null, fork: null, error: null },
      crashBundleCount: 0,
      maintenanceLockPath: null,
    };
  }
}

async function probeRemotePidOnly(
  host: Host,
): Promise<{ pid: number | null; pidAlive: boolean } | null> {
  try {
    const output = await sshNodeModule(host, REMOTE_POST_MONTY_PROBE_SOURCE, {
      t3Home: host.t3Home,
      pidOnly: true,
    });
    const parsed: unknown = JSON.parse(output);
    if (!record(parsed)) return null;
    return {
      pid: typeof parsed.pid === "number" ? parsed.pid : null,
      pidAlive: parsed.pidAlive === true,
    };
  } catch {
    return null;
  }
}

export function isInServeWeeklyMaintenanceWindow(now: Date = new Date()): {
  inWindow: boolean;
  easternTimeLabel: string;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  const rawHour = Number.parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number.parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  const mins = hour * 60 + minute;
  const inWindow =
    (weekday === "Thu" && mins >= 22 * 60 + 45) || (weekday === "Fri" && mins <= 1 * 60 + 30);
  const easternTimeLabel = `${weekday} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} ET`;
  return { inWindow, easternTimeLabel };
}

export async function checkServeMaintenance(
  cfg: HostConfig,
  preProbedHosts?: readonly HostLiveProbe[],
  now: Date = new Date(),
): Promise<ServeMaintenanceReport> {
  const { inWindow, easternTimeLabel } = isInServeWeeklyMaintenanceWindow(now);
  let lockHost: string | null = null;
  let lockPath: string | null = null;

  if (preProbedHosts !== undefined) {
    for (const host of preProbedHosts) {
      if (host.maintenanceLockPath !== null) {
        lockHost = host.name;
        lockPath = host.maintenanceLockPath;
        break;
      }
    }
  } else {
    for (const [name, host] of Object.entries(cfg.hosts)) {
      if (!isServeHost(name, host)) continue;
      const probe = await probeRemoteHost(name, host);
      if (probe.maintenanceLockPath !== null) {
        lockHost = name;
        lockPath = probe.maintenanceLockPath;
        break;
      }
    }
  }

  const active = inWindow || lockPath !== null;
  const reasons: string[] = [];
  if (inWindow) reasons.push(`inside weekly Thu 22:45-01:30 ET window (${easternTimeLabel})`);
  if (lockPath !== null) reasons.push(`maintenance.lock present on ${lockHost} (${lockPath})`);

  return {
    status: active ? "WARN" : "PASS",
    active,
    code: active ? "SERVE_MAINTENANCE_ACTIVE" : "CLEAR",
    inWeeklyWindow: inWindow,
    easternTimeLabel,
    lockHost,
    lockPath,
    summary: active
      ? `SERVE_MAINTENANCE_ACTIVE: ${reasons.join("; ")}`
      : `clear (${easternTimeLabel}; no maintenance.lock)`,
  };
}

async function checkServicesAndCliParity(
  servicesResultFile: string,
  now: Date,
): Promise<ServicesParityReport> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await NodeFSP.readFile(servicesResultFile, "utf8"));
  } catch {
    return {
      status: "WARN",
      resultFilePresent: false,
      finishedAt: null,
      ageHours: null,
      hermesState: null,
      hermesVersion: null,
      failedServices: [],
      heldServices: [],
      cliParity: [],
      shadowedPaths: [],
      summary: "host-services-result.json absent (run `services-update` to record parity)",
    };
  }
  if (!record(parsed)) {
    return {
      status: "FAIL",
      resultFilePresent: true,
      finishedAt: null,
      ageHours: null,
      hermesState: null,
      hermesVersion: null,
      failedServices: [],
      heldServices: [],
      cliParity: [],
      shadowedPaths: [],
      summary: "host-services-result.json is malformed",
    };
  }

  const finishedAt = typeof parsed.finishedAt === "string" ? parsed.finishedAt : null;
  const finishedMs = finishedAt !== null ? Date.parse(finishedAt) : Number.NaN;
  const ageHours = Number.isFinite(finishedMs)
    ? Math.max(0, (now.getTime() - finishedMs) / 3_600_000)
    : null;

  const failedServices: string[] = [];
  const heldServices: string[] = [];
  let hermesState: string | null = null;
  let hermesVersion: string | null = null;

  const serviceItems = Array.isArray(parsed.services) ? parsed.services : [];
  for (const item of serviceItems) {
    if (!record(item) || typeof item.name !== "string" || typeof item.state !== "string") continue;
    if (item.state === "failed") failedServices.push(item.name);
    if (item.state === "held") heldServices.push(item.name);
    if (/hermes/i.test(item.name)) {
      hermesState = item.state;
      hermesVersion =
        typeof item.to === "string" && item.to
          ? item.to
          : typeof item.from === "string" && item.from
            ? item.from
            : null;
    }
  }

  const cliParity: Array<{
    tool: string;
    status: string;
    version: string | null;
    versions: Record<string, string>;
  }> = [];
  const driftedTools: string[] = [];
  const parityItems = Array.isArray(parsed.parity) ? parsed.parity : [];
  for (const item of parityItems) {
    if (!record(item) || typeof item.tool !== "string" || typeof item.status !== "string") continue;
    const versions: Record<string, string> = {};
    if (record(item.versions)) {
      for (const [h, v] of Object.entries(item.versions)) {
        if (typeof v === "string") versions[h] = v;
      }
    }
    const ver = typeof item.version === "string" ? item.version : null;
    cliParity.push({ tool: item.tool, status: item.status, version: ver, versions });
    if (item.status !== "ok") driftedTools.push(item.tool);
  }

  const shadowedPaths: Array<{ host: string; tool: string; paths: string[] }> = [];
  const cliHostItems = Array.isArray(parsed.clis) ? parsed.clis : [];
  for (const hostItem of cliHostItems) {
    if (!record(hostItem) || typeof hostItem.host !== "string" || !Array.isArray(hostItem.tools)) {
      continue;
    }
    for (const toolItem of hostItem.tools) {
      if (
        record(toolItem) &&
        typeof toolItem.tool === "string" &&
        Array.isArray(toolItem.shadowedPaths)
      ) {
        const paths = toolItem.shadowedPaths.filter(
          (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
        );
        if (paths.length > 0) {
          shadowedPaths.push({
            host: hostItem.host,
            tool: toolItem.tool,
            paths,
          });
        }
      }
    }
  }

  let status: GateStatus = "PASS";
  if (failedServices.length > 0) {
    status = "FAIL";
  } else if (
    heldServices.length > 0 ||
    driftedTools.length > 0 ||
    shadowedPaths.length > 0 ||
    ageHours === null ||
    ageHours > SERVICES_FRESHNESS_WARN_HOURS
  ) {
    status = "WARN";
  }

  const parts: string[] = [];
  parts.push(ageHours !== null ? `age ${ageHours.toFixed(1)}h` : "age unknown");
  parts.push(
    hermesState !== null
      ? `Hermes ${hermesState}${hermesVersion ? ` (${hermesVersion})` : ""}`
      : "Hermes absent",
  );
  if (failedServices.length > 0) parts.push(`failed=[${failedServices.join(",")}]`);
  if (heldServices.length > 0) parts.push(`held=[${heldServices.join(",")}]`);
  if (cliParity.length > 0) {
    parts.push(
      driftedTools.length === 0
        ? `CLI parity ok (${cliParity.map((c) => `${c.tool}=${c.version ?? "?"}`).join(", ")})`
        : `CLI DRIFT (${driftedTools.join(",")})`,
    );
  }
  if (shadowedPaths.length > 0) {
    const targets = shadowedPaths.slice(0, 4).map((item) => `${item.host}:${item.tool}`);
    const extra =
      shadowedPaths.length > targets.length
        ? `, +${shadowedPaths.length - targets.length} more`
        : "";
    parts.push(
      `${shadowedPaths.length} shadowed PATH conflict${shadowedPaths.length === 1 ? "" : "s"} (${targets.join(", ")}${extra})`,
    );
  }

  return {
    status,
    resultFilePresent: true,
    finishedAt,
    ageHours: ageHours !== null ? Number(ageHours.toFixed(2)) : null,
    hermesState,
    hermesVersion,
    failedServices,
    heldServices,
    cliParity,
    shadowedPaths,
    summary: parts.join("; "),
  };
}

function extractOwnerCoreBlock(markdown: string): string | null {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const startIdx = normalized.indexOf(OWNER_CORE_START);
  if (startIdx === -1) return null;
  const endIdx = normalized.indexOf(OWNER_CORE_END, startIdx + OWNER_CORE_START.length);
  if (endIdx === -1) return null;
  return normalized.slice(startIdx, endIdx + OWNER_CORE_END.length).trim();
}

function hashOwnerCoreBlock(markdown: string): { hasMarkers: boolean; sha256Short: string | null } {
  const block = extractOwnerCoreBlock(markdown);
  if (block === null) return { hasMarkers: false, sha256Short: null };
  const sha = NodeCrypto.createHash("sha256").update(block, "utf8").digest("hex").slice(0, 12);
  return { hasMarkers: true, sha256Short: sha };
}

function normalizeOwnerCoreText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

interface CanonicalOwnerCoreRules {
  readonly rules: ReadonlyArray<{ readonly num: number; readonly text: string }>;
  readonly reviewedChoice: string | null;
}

function parseCanonicalOwnerCoreRules(canonicalBlock: string): CanonicalOwnerCoreRules {
  const rules: Array<{ num: number; text: string }> = [];
  let reviewedChoice: string | null = null;
  let currentRule: { num: number; lines: string[] } | null = null;
  let collectingReviewedChoice: string[] | null = null;

  const flush = () => {
    if (currentRule !== null) {
      rules.push({
        num: currentRule.num,
        text: normalizeOwnerCoreText(currentRule.lines.join(" ")),
      });
      currentRule = null;
    }
    if (collectingReviewedChoice !== null) {
      reviewedChoice = normalizeOwnerCoreText(collectingReviewedChoice.join(" "));
      collectingReviewedChoice = null;
    }
  };

  for (const rawLine of canonicalBlock.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed === OWNER_CORE_START || trimmed === OWNER_CORE_END) {
      flush();
      continue;
    }
    const ruleMatch = /^(\d+)\.\s+/.exec(trimmed);
    if (ruleMatch !== null) {
      flush();
      currentRule = { num: Number.parseInt(ruleMatch[1]!, 10), lines: [trimmed] };
      continue;
    }
    if (/^\*\*Reviewed-choice exception\b/i.test(trimmed)) {
      flush();
      collectingReviewedChoice = [trimmed];
      continue;
    }
    if (currentRule !== null) {
      currentRule.lines.push(trimmed);
    } else if (collectingReviewedChoice !== null) {
      collectingReviewedChoice.push(trimmed);
    }
  }
  flush();
  return { rules, reviewedChoice };
}

function claudeMdCoversOmittedRule(num: number, label: string, claudeMdNorm: string): boolean {
  if (num === 1) return /Full Access\+\+\+/i.test(claudeMdNorm);
  if (num === 6) return /reset\b.*force-push|nothing destructive/i.test(claudeMdNorm);
  if (num === 7) {
    return /Testing:\s*none|don't write,\s*add,\s*or run tests|no tests/i.test(claudeMdNorm);
  }
  if (num === 9) return /Never commit secrets|never print or copy them/i.test(claudeMdNorm);
  if (num === 13) {
    return /instructions don't pick models|do not prescribe named models/i.test(claudeMdNorm);
  }
  return label.length > 0 && claudeMdNorm.toLowerCase().includes(label.toLowerCase());
}

async function verifyClaudeOwnerCoreSplit(
  canonicalBlock: string,
  claudeBlock: string,
  home: string,
): Promise<{
  readonly isSplitDeclared: boolean;
  readonly verified: boolean;
  readonly driftedRules: readonly string[];
}> {
  const isSplitDeclared =
    /omitted here/i.test(claudeBlock) && /~\/\.claude\/CLAUDE\.md/i.test(claudeBlock);
  if (!isSplitDeclared) {
    return { isSplitDeclared: false, verified: false, driftedRules: [] };
  }

  const declaredOmitted = new Map<number, string>();
  const omitHeader = /Rules\s+([^\n]+?)\s+are omitted here/i.exec(claudeBlock);
  if (omitHeader !== null) {
    for (const match of omitHeader[1]!.matchAll(/(\d+)\s*\(([^)]+)\)/g)) {
      declaredOmitted.set(Number.parseInt(match[1]!, 10), match[2]!.trim());
    }
  }
  const delegatesReviewedChoice =
    /reviewed-choice exception/i.test(claudeBlock) && /10-owner-layer\.md/i.test(claudeBlock);

  const [claudeMdRaw, ownerLayerRaw] = await Promise.all([
    NodeFSP.readFile(NodePath.join(home, ".claude", "CLAUDE.md"), "utf8").catch(() => ""),
    NodeFSP.readFile(
      NodePath.join(home, ".claude", "rules", "local", "10-owner-layer.md"),
      "utf8",
    ).catch(() => ""),
  ]);

  const claudeBlockNorm = normalizeOwnerCoreText(claudeBlock);
  const claudeMdNorm = normalizeOwnerCoreText(claudeMdRaw);
  const ownerLayerNorm = normalizeOwnerCoreText(ownerLayerRaw);
  const unionNorm = [claudeBlockNorm, claudeMdNorm, ownerLayerNorm].filter(Boolean).join("\n");

  const canonical = parseCanonicalOwnerCoreRules(canonicalBlock);
  if (canonical.rules.length === 0) {
    return { isSplitDeclared: true, verified: false, driftedRules: ["canonical"] };
  }

  const driftedRules: string[] = [];
  for (const rule of canonical.rules) {
    if (unionNorm.includes(rule.text)) continue;
    const omittedLabel = declaredOmitted.get(rule.num);
    if (
      omittedLabel !== undefined &&
      claudeMdNorm.length > 0 &&
      claudeMdCoversOmittedRule(rule.num, omittedLabel, claudeMdNorm)
    ) {
      continue;
    }
    driftedRules.push(String(rule.num));
  }

  if (canonical.reviewedChoice !== null && !unionNorm.includes(canonical.reviewedChoice)) {
    const ownerLayerCoversReviewedChoice =
      delegatesReviewedChoice &&
      ownerLayerNorm.length > 0 &&
      (/reviewed-choice exception/i.test(ownerLayerNorm) ||
        (/recommended option/i.test(ownerLayerNorm) &&
          /explicitly requested a fix/i.test(ownerLayerNorm)));
    if (!ownerLayerCoversReviewedChoice) {
      driftedRules.push("reviewed-choice");
    }
  }

  return { isSplitDeclared: true, verified: driftedRules.length === 0, driftedRules };
}

async function resolveClaudeOwnerCorePath(home: string): Promise<string> {
  const localRulesDir = NodePath.join(home, ".claude", "rules", "local");
  const primaryLocalRule = NodePath.join(localRulesDir, "owner-core.md");
  let primaryLocalExists = false;
  try {
    const raw = await NodeFSP.readFile(primaryLocalRule, "utf8");
    primaryLocalExists = true;
    if (raw.includes(OWNER_CORE_START)) {
      return primaryLocalRule;
    }
  } catch {
    // Primary rules/local/owner-core.md absent or unreadable; scan sibling rules next.
  }

  try {
    const entries = (await NodeFSP.readdir(localRulesDir))
      .filter((name) => name.endsWith(".md") && name !== "owner-core.md")
      .sort();
    for (const name of entries) {
      const candidate = NodePath.join(localRulesDir, name);
      try {
        const raw = await NodeFSP.readFile(candidate, "utf8");
        if (raw.includes(OWNER_CORE_START)) {
          return candidate;
        }
      } catch {
        // Ignore unreadable sibling files.
      }
    }
  } catch {
    // ~/.claude/rules/local directory absent; fall back to ~/.claude/CLAUDE.md.
  }

  const fallbackClaudeMd = NodePath.join(home, ".claude", "CLAUDE.md");
  try {
    const raw = await NodeFSP.readFile(fallbackClaudeMd, "utf8");
    if (raw.includes(OWNER_CORE_START)) {
      return fallbackClaudeMd;
    }
  } catch {
    // Fallback CLAUDE.md absent.
  }

  return primaryLocalExists ? primaryLocalRule : fallbackClaudeMd;
}

async function checkOwnerCoreParity(repoRoot: string): Promise<OwnerCoreParityReport> {
  const home = NodeOS.homedir();
  const configuredCanonical = process.env.T3CODE_OWNER_CORE_FILE?.trim();
  const siblingCanonical = NodePath.resolve(
    repoRoot,
    "..",
    "_meta.notes",
    "Projects",
    "Agent Operating Layer",
    "Owner Core Rules.md",
  );
  let canonicalPath = "";
  if (configuredCanonical && configuredCanonical.length > 0) {
    canonicalPath = NodePath.resolve(configuredCanonical);
  } else if (NodeFS.existsSync(siblingCanonical)) {
    canonicalPath = siblingCanonical;
  }
  let canonicalExists = false;
  let canonicalBlock: string | null = null;
  let canonicalSha: string | null = null;
  if (canonicalPath.length > 0) {
    try {
      const raw = await NodeFSP.readFile(canonicalPath, "utf8");
      canonicalExists = true;
      canonicalBlock = extractOwnerCoreBlock(raw);
      canonicalSha = hashOwnerCoreBlock(raw).sha256Short;
    } catch {
      // Optional owner-core rules file may be absent in standalone/public checkouts.
    }
  }

  const claudeTargetPath = await resolveClaudeOwnerCorePath(home);
  const targetDefs = [
    { label: "gemini", path: NodePath.join(home, ".gemini", "GEMINI.md") },
    { label: "claude", path: claudeTargetPath },
    { label: "codex", path: NodePath.join(home, ".codex", "AGENTS.md") },
  ];

  const targets: OwnerCoreEntry[] = [];
  for (const def of targetDefs) {
    try {
      const raw = await NodeFSP.readFile(def.path, "utf8");
      const hashed = hashOwnerCoreBlock(raw);
      let matchesCanonical =
        canonicalSha !== null && hashed.sha256Short !== null
          ? hashed.sha256Short === canonicalSha
          : null;
      let splitVerified = false;
      let driftedRules: readonly string[] = [];
      if (def.label === "claude" && matchesCanonical === false && canonicalBlock !== null) {
        const claudeBlock = extractOwnerCoreBlock(raw);
        if (claudeBlock !== null) {
          const split = await verifyClaudeOwnerCoreSplit(canonicalBlock, claudeBlock, home);
          if (split.isSplitDeclared) {
            splitVerified = split.verified;
            matchesCanonical = split.verified;
            driftedRules = split.driftedRules;
          }
        }
      }
      targets.push({
        label: def.label,
        path: def.path,
        exists: true,
        hasMarkers: hashed.hasMarkers,
        sha256Short: hashed.sha256Short,
        matchesCanonical,
        ...(splitVerified ? { splitVerified: true } : {}),
        ...(driftedRules.length > 0 ? { driftedRules } : {}),
      });
    } catch {
      targets.push({
        label: def.label,
        path: def.path,
        exists: false,
        hasMarkers: false,
        sha256Short: null,
        matchesCanonical: null,
      });
    }
  }

  const present = targets.filter((t) => t.exists);
  const drifted: string[] = [];
  const missingMarkers: string[] = [];
  const baselineSha =
    canonicalSha ?? present.find((t) => t.sha256Short !== null)?.sha256Short ?? null;

  for (const entry of present) {
    if (!entry.hasMarkers) {
      missingMarkers.push(entry.label);
    } else if (entry.splitVerified === true) {
      continue;
    } else if (baselineSha !== null && entry.sha256Short !== baselineSha) {
      drifted.push(
        entry.driftedRules && entry.driftedRules.length > 0
          ? `${entry.label}(rules ${entry.driftedRules.join(",")})`
          : `${entry.label}=${entry.sha256Short}`,
      );
    }
  }

  if (!canonicalExists && present.length === 0) {
    return {
      status: "PASS",
      canonicalPath,
      canonicalExists,
      canonicalSha256Short: null,
      targets,
      summary: "n/a",
    };
  }

  let status: GateStatus = "PASS";
  if (drifted.length > 0 || missingMarkers.length > 0 || present.length === 0) {
    status = "WARN";
  }

  const parts: string[] = [];
  parts.push(canonicalSha !== null ? `canonical=${canonicalSha}` : "canonical=absent");
  parts.push(
    ...targets.map((t) =>
      !t.exists
        ? `${t.label}=absent`
        : !t.hasMarkers
          ? `${t.label}=NO_MARKERS`
          : t.splitVerified === true
            ? `${t.label}=OK (split-verified)`
            : t.driftedRules && t.driftedRules.length > 0
              ? `${t.label}=${t.sha256Short}(DRIFT: rules ${t.driftedRules.join(",")})`
              : `${t.label}=${t.sha256Short}${baselineSha && t.sha256Short !== baselineSha ? "(DRIFT)" : ""}`,
    ),
  );

  return {
    status,
    canonicalPath,
    canonicalExists,
    canonicalSha256Short: canonicalSha,
    targets,
    summary: parts.join(", "),
  };
}

async function checkAddonsAndProviderAuth(
  repoRoot: string,
  t3Home: string,
  now: Date,
): Promise<AddonsAndAuthReport> {
  // 1. Read-only structural verification of fork/addons.json
  const addonsPath = NodePath.join(repoRoot, "fork", "addons.json");
  let addonsStatus: GateStatus = "PASS";
  let addonsCount = 0;
  let extensionPointsCount = 0;
  let checkedPaths = 0;
  const missingPaths: string[] = [];
  let addonsError: string | null = null;

  try {
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(addonsPath, "utf8"));
    if (
      !record(parsed) ||
      !Array.isArray(parsed.addons) ||
      !Array.isArray(parsed.extensionPoints)
    ) {
      throw new Error("fork/addons.json missing addons or extensionPoints arrays.");
    }
    addonsCount = parsed.addons.length;
    extensionPointsCount = parsed.extensionPoints.length;

    const toVerify = new Set<string>();
    for (const ep of parsed.extensionPoints) {
      if (!record(ep)) continue;
      if (typeof ep.registry === "string") toVerify.add(ep.registry);
      if (Array.isArray(ep.hookedFrom)) {
        for (const hooked of ep.hookedFrom) {
          if (typeof hooked === "string") toVerify.add(hooked);
        }
      }
    }
    for (const addon of parsed.addons) {
      if (!record(addon)) continue;
      if (Array.isArray(addon.files)) {
        for (const file of addon.files) {
          if (typeof file === "string") toVerify.add(file);
        }
      }
      if (Array.isArray(addon.hooks)) {
        for (const hook of addon.hooks) {
          if (typeof hook === "string") toVerify.add(hook);
        }
      }
    }

    const sortedPaths = [...toVerify].sort();
    checkedPaths = sortedPaths.length;
    await Promise.all(
      sortedPaths.map(async (relPath) => {
        try {
          await NodeFSP.access(NodePath.join(repoRoot, relPath));
        } catch {
          missingPaths.push(relPath);
        }
      }),
    );
    missingPaths.sort();
    if (missingPaths.length > 0) addonsStatus = "FAIL";
  } catch (error) {
    addonsStatus = "FAIL";
    addonsError = shortError(error);
  }

  // 2. Non-secret provider session expiry scan from cached ServerProvider metadata only.
  // Never reads credential/token files; extracts only auth.status and auth.loginExpiresAt.
  const cacheDirs = [NodePath.join(t3Home, "userdata", "caches"), NodePath.join(t3Home, "caches")];
  let providersChecked = 0;
  const authWarnings: ProviderAuthExpiryItem[] = [];
  const seenInstances = new Set<string>();

  for (const cacheDir of cacheDirs) {
    let entries: string[];
    try {
      entries = await NodeFSP.readdir(cacheDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const fullPath = NodePath.join(cacheDir, entry);
      let parsed: unknown;
      try {
        parsed = JSON.parse(await NodeFSP.readFile(fullPath, "utf8"));
      } catch {
        continue;
      }
      if (
        !record(parsed) ||
        typeof parsed.driver !== "string" ||
        typeof parsed.instanceId !== "string" ||
        !record(parsed.auth) ||
        typeof parsed.auth.status !== "string"
      ) {
        continue;
      }
      if (seenInstances.has(parsed.instanceId)) continue;
      seenInstances.add(parsed.instanceId);
      if (parsed.enabled === false) continue;

      providersChecked += 1;
      const providerLabel =
        typeof parsed.displayName === "string" && parsed.displayName.trim() !== ""
          ? `${parsed.driver}:${parsed.displayName}`
          : parsed.driver;
      const authStatus = parsed.auth.status;
      const loginExpiresAt =
        typeof parsed.auth.loginExpiresAt === "string" ? parsed.auth.loginExpiresAt : null;

      if (authStatus === "unauthenticated") {
        authWarnings.push({
          provider: providerLabel,
          instanceId: parsed.instanceId,
          authStatus,
          loginExpiresAt,
          remainingDays: null,
          state: "unauthenticated",
        });
        continue;
      }

      if (loginExpiresAt !== null) {
        const expMs = Date.parse(loginExpiresAt);
        if (Number.isFinite(expMs)) {
          const remainingDays = (expMs - now.getTime()) / DAY_MS;
          if (remainingDays <= 0) {
            authWarnings.push({
              provider: providerLabel,
              instanceId: parsed.instanceId,
              authStatus,
              loginExpiresAt,
              remainingDays: Number(remainingDays.toFixed(1)),
              state: "expired",
            });
          } else if (remainingDays < PROVIDER_EXPIRY_WARN_DAYS) {
            authWarnings.push({
              provider: providerLabel,
              instanceId: parsed.instanceId,
              authStatus,
              loginExpiresAt,
              remainingDays: Number(remainingDays.toFixed(1)),
              state: "near-expiry",
            });
          }
        }
      }
    }
  }

  const authStatus: GateStatus = authWarnings.length > 0 ? "WARN" : "PASS";
  const overallStatus: GateStatus =
    addonsStatus === "FAIL" ? "FAIL" : authStatus === "WARN" ? "WARN" : "PASS";

  const addonPart =
    addonsError !== null
      ? `addons.json error (${addonsError})`
      : `addons=${addonsCount}, extPts=${extensionPointsCount}, files=${checkedPaths}, missing=${missingPaths.length}`;
  const authPart =
    authWarnings.length === 0
      ? `providers=${providersChecked} ok (0 expired/<7d)`
      : `providers=${providersChecked}, warnings=${authWarnings
          .map((w) =>
            w.state === "near-expiry"
              ? `${w.provider}(${w.remainingDays}d left)`
              : `${w.provider}(${w.state})`,
          )
          .join(",")}`;

  return {
    status: overallStatus,
    addonsStatus,
    addonsCount,
    extensionPointsCount,
    checkedPaths,
    missingPaths,
    addonsError,
    authStatus,
    providersChecked,
    authWarnings,
    summary: `${addonPart}; ${authPart}`,
  };
}

function redactErrorText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/(token|api[_-]?key|secret|password|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

async function checkPeerLinkMesh(t3Home: string, now: Date): Promise<PeerLinkMeshReport> {
  const dbPath = NodePath.join(t3Home, "userdata", "statev2.sqlite");
  if (!NodeFS.existsSync(dbPath)) {
    return {
      status: "WARN",
      dbExists: false,
      tableName: null,
      linkCount: 0,
      healthyCount: 0,
      expiringSoonCount: 0,
      expiredCount: 0,
      erroredCount: 0,
      links: [],
      error: null,
      summary: "statev2.sqlite absent",
    };
  }

  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    try {
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name?: unknown }>;
      const tables = tableRows
        .map((row) => (typeof row.name === "string" ? row.name : ""))
        .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));

      const preferredTables = [
        "peer_environment_links",
        "environment_links",
        "peer_links",
        "linked_environments",
      ];
      const tableName =
        preferredTables.find((candidate) => tables.includes(candidate)) ??
        tables.find(
          (candidate) =>
            candidate !== "auth_pairing_links" &&
            candidate !== "fork_project_links" &&
            /(?:peer|environment).*link|link.*(?:peer|environment)/i.test(candidate),
        ) ??
        null;

      if (tableName === null) {
        return {
          status: "WARN",
          dbExists: true,
          tableName: null,
          linkCount: 0,
          healthyCount: 0,
          expiringSoonCount: 0,
          expiredCount: 0,
          erroredCount: 0,
          links: [],
          error: null,
          summary: "no peer link table in statev2.sqlite",
        };
      }

      const colRows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
        name?: unknown;
      }>;
      const colSet = new Set(
        colRows
          .map((row) => (typeof row.name === "string" ? row.name : ""))
          .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)),
      );
      const pickCol = (candidates: readonly string[]) =>
        candidates.find((candidate) => colSet.has(candidate)) ?? null;

      // Explicitly allowlist only non-secret metadata columns; never select secret_name or tokens.
      const idCol = pickCol(["environment_id", "peer_id", "id"]);
      const labelCol = pickCol(["label", "name", "display_name"]);
      const expiresCol = pickCol(["expires_at", "expiry_at", "token_expires_at"]);
      const reachedCol = pickCol(["last_reached_at", "last_seen_at", "last_connected_at"]);
      const errorCol = pickCol(["last_error", "error", "last_error_message"]);

      const selectParts = [
        idCol !== null ? `${idCol} AS environment_id` : "'' AS environment_id",
        labelCol !== null ? `${labelCol} AS label` : "'' AS label",
        expiresCol !== null ? `${expiresCol} AS expires_at` : "NULL AS expires_at",
        reachedCol !== null ? `${reachedCol} AS last_reached_at` : "NULL AS last_reached_at",
        errorCol !== null ? `${errorCol} AS last_error` : "NULL AS last_error",
      ];
      const orderBy =
        labelCol !== null && idCol !== null
          ? ` ORDER BY ${labelCol}, ${idCol}`
          : idCol !== null
            ? ` ORDER BY ${idCol}`
            : "";

      const rows = db
        .prepare(`SELECT ${selectParts.join(", ")} FROM ${tableName}${orderBy}`)
        .all() as Array<Record<string, unknown>>;

      const links: PeerLinkMeshItem[] = [];
      let healthyCount = 0;
      let expiringSoonCount = 0;
      let expiredCount = 0;
      let erroredCount = 0;
      let minRemainingDays: number | null = null;

      for (const row of rows) {
        const environmentId =
          typeof row.environment_id === "string" && row.environment_id.trim().length > 0
            ? row.environment_id.trim()
            : "unknown";
        const label =
          typeof row.label === "string" && row.label.trim().length > 0
            ? row.label.trim()
            : environmentId;
        const expiresAt =
          typeof row.expires_at === "string" && row.expires_at.trim().length > 0
            ? row.expires_at.trim()
            : null;
        const lastReachedAt =
          typeof row.last_reached_at === "string" && row.last_reached_at.trim().length > 0
            ? row.last_reached_at.trim()
            : null;
        const rawError =
          typeof row.last_error === "string" && row.last_error.trim().length > 0
            ? redactErrorText(row.last_error)
            : null;
        const lastError = rawError !== null && rawError.length > 0 ? rawError : null;

        let remainingDays: number | null = null;
        let expiryState: PeerLinkMeshItem["expiryState"] = "unknown";
        if (expiresAt !== null) {
          const expMs = Date.parse(expiresAt);
          if (Number.isFinite(expMs)) {
            const rawDays = (expMs - now.getTime()) / DAY_MS;
            remainingDays = Number(rawDays.toFixed(1));
            if (minRemainingDays === null || rawDays < minRemainingDays) {
              minRemainingDays = rawDays;
            }
            if (rawDays <= 0) {
              expiryState = "expired";
              expiredCount += 1;
            } else if (rawDays <= PEER_LINK_EXPIRY_WARN_DAYS) {
              expiryState = "near-expiry";
              expiringSoonCount += 1;
            } else {
              expiryState = "ok";
            }
          }
        }
        if (lastError !== null) {
          erroredCount += 1;
        }
        if (expiryState === "ok" && lastError === null) {
          healthyCount += 1;
        }
        links.push({
          environmentId,
          label,
          expiresAt,
          remainingDays,
          expiryState,
          lastReachedAt,
          lastError,
        });
      }

      const linkCount = links.length;
      const status: GateStatus =
        linkCount === 0 || expiredCount > 0 || expiringSoonCount > 0 || erroredCount > 0
          ? "WARN"
          : "PASS";

      const parts: string[] = [
        `${healthyCount}/${linkCount} links ok`,
        ...(minRemainingDays !== null
          ? [`min expiry ${Math.max(0, minRemainingDays).toFixed(1)}d`]
          : []),
      ];
      const expiredLabels = links
        .filter((item) => item.expiryState === "expired")
        .map((item) => item.label);
      const nearLabels = links
        .filter((item) => item.expiryState === "near-expiry")
        .map((item) => `${item.label}(${item.remainingDays ?? "?"}d)`);
      const errorLabels = links
        .filter((item) => item.lastError !== null)
        .map((item) => `${item.label}(${item.lastError})`);
      if (expiredLabels.length > 0) parts.push(`expired=[${expiredLabels.join(",")}]`);
      if (nearLabels.length > 0) parts.push(`near-expiry=[${nearLabels.join(",")}]`);
      if (errorLabels.length > 0) parts.push(`errors=[${errorLabels.join("; ")}]`);
      parts.push(`table ${tableName}`);

      return {
        status,
        dbExists: true,
        tableName,
        linkCount,
        healthyCount,
        expiringSoonCount,
        expiredCount,
        erroredCount,
        links,
        error: null,
        summary: parts.join("; "),
      };
    } finally {
      db.close();
    }
  } catch (error) {
    const errText = redactErrorText(shortError(error));
    return {
      status: "FAIL",
      dbExists: true,
      tableName: null,
      linkCount: 0,
      healthyCount: 0,
      expiringSoonCount: 0,
      expiredCount: 0,
      erroredCount: 0,
      links: [],
      error: errText,
      summary: `failed reading statev2.sqlite (${errText})`,
    };
  }
}

function formatMigrationHead(head: MigrationHead | null): string {
  return head === null ? "none" : `${head.id}_${head.name}`;
}

function worstStatus(statuses: readonly GateStatus[]): GateStatus {
  if (statuses.includes("FAIL")) return "FAIL";
  if (statuses.includes("WARN")) return "WARN";
  return "PASS";
}

function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = (totalSec % 60).toFixed(1);
  return `${mins}m${remSec}s`;
}

function needsInitialProbeRetry(probe: HostLiveProbe): boolean {
  if (!probe.reachable) return false;
  return (
    !probe.httpHealth.ok ||
    probe.httpHealth.statusCode !== 200 ||
    probe.pid === null ||
    !probe.pidAlive
  );
}

async function probeHostWithGrace(probeOnce: () => Promise<HostLiveProbe>): Promise<HostLiveProbe> {
  let current = await probeOnce();
  for (let attempt = 0; attempt < INITIAL_PROBE_RETRY_MAX; attempt += 1) {
    if (!needsInitialProbeRetry(current)) break;
    await new Promise((resolve) => setTimeout(resolve, INITIAL_PROBE_RETRY_DELAY_MS));
    current = await probeOnce();
  }
  return current;
}

export async function runPostMontyCheck(
  cfg: HostConfig,
  options: PostMontyOptions,
): Promise<PostMontyReport> {
  const out = options.writeOut ?? ((line: string) => console.log(line));
  const soakSeconds = options.soakSeconds ?? 15;
  const includeLocal = options.includeLocal ?? true;
  const selectedHosts = options.selectedHosts ?? Object.keys(cfg.hosts);
  const t3Home = process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  const now = new Date();

  // Serialize remote host probes before checkFleetAuthParity so Windows OpenSSH ControlMaster
  // never runs two concurrent stdin-piped channels against the same host simultaneously.
  const remoteProbesAndAuthPromise = Promise.all(
    selectedHosts.map((name) => probeHostWithGrace(() => probeRemoteHost(name, cfg.hosts[name]!))),
  ).then(async (probes) => {
    const auth =
      options.precomputedAuthReport !== undefined
        ? {
            status: options.precomputedAuthReport.status,
            summary: options.precomputedAuthReport.summary,
            report: options.precomputedAuthReport,
          }
        : await checkFleetAuthParity(cfg, selectedHosts, includeLocal);
    return { probes, auth };
  });

  const [
    localProbe,
    { probes: remoteProbes, auth: fleetAuthCheck },
    servicesParity,
    ownerCoreParity,
    addonsAndAuth,
    peerLinkMesh,
  ] = await Promise.all([
    includeLocal ? probeHostWithGrace(() => probeLocalHost(t3Home)) : Promise.resolve(null),
    remoteProbesAndAuthPromise,
    checkServicesAndCliParity(options.servicesResultFile, now),
    checkOwnerCoreParity(options.repoRoot),
    checkAddonsAndProviderAuth(options.repoRoot, t3Home, now),
    checkPeerLinkMesh(t3Home, now),
  ]);

  const initialHosts: HostLiveProbe[] = [
    ...(localProbe !== null ? [localProbe] : []),
    ...remoteProbes,
  ];

  // Boot soak: sleep once across all reachable hosts concurrently, overlapping probeHostResources
  // during the soak window when requested so `receipt` reuses all probe data with 0 extra SSH calls.
  const collectHostResources = async (): Promise<Record<string, HostResourceReport | null>> => {
    const entries = await Promise.all(
      selectedHosts.map(async (name): Promise<readonly [string, HostResourceReport | null]> => {
        const host = cfg.hosts[name]!;
        try {
          return [name, await probeHostResources(host)];
        } catch {
          return [name, null];
        }
      }),
    );
    return Object.fromEntries(entries);
  };

  let hostResources: Record<string, HostResourceReport | null> | undefined;
  let finalHosts: HostLiveProbe[] = initialHosts;
  if (soakSeconds > 0) {
    if (!options.json) {
      out(`[post-monty] Boot soak: waiting ${soakSeconds}s to verify zero crash-loop restarts...`);
    }
    const [, collectedResources] = await Promise.all([
      new Promise((resolve) => setTimeout(resolve, soakSeconds * 1000)),
      options.collectResources ? collectHostResources() : Promise.resolve(undefined),
    ]);
    hostResources = collectedResources;
    finalHosts = await Promise.all(
      initialHosts.map(async (host): Promise<HostLiveProbe> => {
        if (!host.reachable) return host;
        if (host.local) {
          const after = readLocalRuntimeSnapshot(t3Home, host.launchd?.loaded === true);
          const stable =
            host.pid !== null && after.pid !== null && host.pid === after.pid && after.pidAlive;
          return {
            ...host,
            postSoakPid: after.pid,
            postSoakPidAlive: after.pidAlive,
            soakStatus: host.pid === null ? "unavailable" : stable ? "pass" : "fail",
          };
        }
        const cfgHost = cfg.hosts[host.name]!;
        const after = await probeRemotePidOnly(cfgHost);
        if (after === null) {
          return {
            ...host,
            postSoakPid: null,
            postSoakPidAlive: false,
            soakStatus: "fail",
          };
        }
        const stable =
          host.pid !== null && after.pid !== null && host.pid === after.pid && after.pidAlive;
        return {
          ...host,
          postSoakPid: after.pid,
          postSoakPidAlive: after.pidAlive,
          soakStatus: host.pid === null ? "unavailable" : stable ? "pass" : "fail",
        };
      }),
    );
  } else if (options.collectResources) {
    hostResources = await collectHostResources();
  }

  const serveMaintenance = await checkServeMaintenance(cfg, finalHosts, now);

  // Evaluate Fleet Live & Boot Soak gate status (including expected forkCommit SHA parity across hosts).
  const expectedSha12 = extractSha12(options.expectedSha);
  const deferredHostSet = new Set(options.deferredHosts ?? []);
  const unreachableHosts = finalHosts.filter((h) => !h.reachable).map((h) => h.name);
  const crashedHosts = finalHosts
    .filter((h) => h.reachable && (h.soakStatus === "fail" || (h.pid !== null && !h.pidAlive)))
    .map((h) => `${h.name}(pid ${h.pid ?? "?"}->${h.postSoakPid ?? "?"})`);
  const unhealthyHttpHosts = finalHosts
    .filter((h) => h.reachable && !h.httpHealth.ok)
    .map((h) => `${h.name}(:${h.httpHealth.port})`);
  const dbErrorHosts = finalHosts
    .filter((h) => h.reachable && h.database.error !== null)
    .map((h) => h.name);
  const bundleHosts = finalHosts
    .filter((h) => h.crashBundleCount > 0)
    .map((h) => `${h.name}=${h.crashBundleCount}`);
  const driftedShaHosts =
    expectedSha12 !== null
      ? finalHosts
          .filter(
            (h) =>
              h.reachable &&
              !deferredHostSet.has(h.name) &&
              h.forkCommit?.toLowerCase() !== expectedSha12,
          )
          .map((h) => `${h.name}=${h.forkCommit ?? "unknown"}`)
      : [];
  const matchedShaCount =
    expectedSha12 !== null
      ? finalHosts.filter((h) => h.reachable && h.forkCommit?.toLowerCase() === expectedSha12)
          .length
      : 0;

  let fleetStatus: GateStatus = "PASS";
  if (
    crashedHosts.length > 0 ||
    dbErrorHosts.length > 0 ||
    (options.strictShaMatch === true && driftedShaHosts.length > 0)
  ) {
    fleetStatus = "FAIL";
  } else if (
    unreachableHosts.length > 0 ||
    unhealthyHttpHosts.length > 0 ||
    bundleHosts.length > 0 ||
    driftedShaHosts.length > 0
  ) {
    // If all remote hosts are unreachable or local is unhealthy, fail; partial offline warns unless soak failed.
    const reachableCount = finalHosts.filter((h) => h.reachable).length;
    fleetStatus = reachableCount === 0 ? "FAIL" : "WARN";
  }

  const fleetDetailParts: string[] = [
    `${finalHosts.filter((h) => h.reachable).length}/${finalHosts.length} reachable`,
    soakSeconds > 0 ? `soak ${soakSeconds}s` : "soak skipped",
  ];
  if (expectedSha12 !== null) {
    fleetDetailParts.push(`sha=${matchedShaCount}/${finalHosts.length}(${expectedSha12})`);
  }
  const localHost = finalHosts.find((h) => h.local);
  if (localHost?.launchd?.loaded) {
    const launchdState = localHost.launchd.state ?? "loaded";
    const launchdPid = localHost.launchd.pid !== null ? `,pid=${localHost.launchd.pid}` : "";
    fleetDetailParts.push(`mac=launchd(${launchdState}${launchdPid})`);
  }
  if (driftedShaHosts.length > 0) {
    fleetDetailParts.push(`sha_drift=[${driftedShaHosts.join(",")}]`);
  }
  if (crashedHosts.length > 0) fleetDetailParts.push(`RESTARTED=[${crashedHosts.join(",")}]`);
  if (unreachableHosts.length > 0) fleetDetailParts.push(`offline=[${unreachableHosts.join(",")}]`);
  if (unhealthyHttpHosts.length > 0)
    fleetDetailParts.push(`http_err=[${unhealthyHttpHosts.join(",")}]`);
  if (dbErrorHosts.length > 0) fleetDetailParts.push(`db_err=[${dbErrorHosts.join(",")}]`);
  if (bundleHosts.length > 0) fleetDetailParts.push(`crash_bundles=[${bundleHosts.join(",")}]`);

  const matrix: PostMontyGateRow[] = [
    { gate: "fleet-live-soak", status: fleetStatus, detail: fleetDetailParts.join("; ") },
    { gate: "hermes-cli-parity", status: servicesParity.status, detail: servicesParity.summary },
    { gate: "owner-core-parity", status: ownerCoreParity.status, detail: ownerCoreParity.summary },
    {
      gate: "serve-maintenance",
      status: serveMaintenance.status,
      detail: serveMaintenance.summary,
    },
    { gate: "addons-provider-auth", status: addonsAndAuth.status, detail: addonsAndAuth.summary },
    { gate: "fleet-auth-parity", status: fleetAuthCheck.status, detail: fleetAuthCheck.summary },
    { gate: "peer-link-mesh", status: peerLinkMesh.status, detail: peerLinkMesh.summary },
  ];

  const overallStatus = worstStatus(matrix.map((row) => row.status));
  const report: PostMontyReport = {
    timestamp: now.toISOString(),
    soakSeconds,
    overallStatus,
    hosts: finalHosts,
    servicesParity,
    ownerCoreParity,
    serveMaintenance,
    addonsAndAuth,
    peerLinkMesh,
    fleetAuthParity: fleetAuthCheck.report,
    ...(hostResources !== undefined ? { hostResources } : {}),
    matrix,
  };

  if (options.json) {
    out(JSON.stringify(report, null, 2));
    return report;
  }

  out("");
  out(`POST-MONTY HEALTH GATE (${report.timestamp}) | OVERALL: ${overallStatus}`);
  out("--------------------------------------------------------------------------------");
  out(
    "HOST                   OS       VERSION / COMMIT           PID         HTTP    SOAK    DB (UPSTREAM / FORK)",
  );
  for (const h of finalHosts) {
    if (!h.reachable) {
      out(`${h.name.padEnd(22)} ${h.os.padEnd(8)} OFFLINE / UNREACHABLE (${h.error ?? "error"})`);
      continue;
    }
    const ver = h.activeVersion
      ? h.activeVersion.length > 26
        ? `${h.activeVersion.slice(0, 12)}..${h.activeVersion.slice(-12)}`
        : h.activeVersion
      : "unknown";
    const pidText =
      h.pid === null
        ? "none"
        : h.postSoakPid !== null && h.postSoakPid !== h.pid
          ? `${h.pid}->${h.postSoakPid}`
          : String(h.pid);
    const httpText = h.httpHealth.ok ? `${h.httpHealth.statusCode ?? "ok"}` : `ERR`;
    const soakText = h.soakStatus.toUpperCase();
    const dbText = !h.database.exists
      ? "absent"
      : h.database.error !== null
        ? `ERR(${h.database.error})`
        : `${formatMigrationHead(h.database.upstream)} / ${formatMigrationHead(h.database.fork)}`;
    const hostDisplayName =
      h.local && h.launchd?.loaded ? `${h.name.replace(/ \(local\)$/, "")} (launchd)` : h.name;
    out(
      `${hostDisplayName.padEnd(22)} ${h.os.padEnd(8)} ${ver.padEnd(26)} ${pidText.padEnd(11)} ${httpText.padEnd(7)} ${soakText.padEnd(7)} ${dbText}`,
    );
  }
  out("--------------------------------------------------------------------------------");
  out("GATE                   STATUS  DETAIL");
  for (const row of matrix) {
    out(`${row.gate.padEnd(22)} ${row.status.padEnd(7)} ${row.detail}`);
  }
  if (addonsAndAuth.missingPaths.length > 0) {
    out(`MISSING ADDON PATHS:   ${addonsAndAuth.missingPaths.join(", ")}`);
  }
  for (const s of servicesParity.shadowedPaths) {
    out(`SHADOWED PATH WARN:    ${s.host} ${s.tool}: ${s.paths.join(", ")}`);
  }
  out("--------------------------------------------------------------------------------");
  return report;
}

function emptyStage(): FullMontyStageState {
  return {
    status: "pending",
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    detail: null,
  };
}

function freshFullMontyState(
  headSha: string,
  options: FullMontyCliOptions,
  startedAt: string,
): FullMontyState {
  return {
    schemaVersion: 1,
    headSha,
    startedAt,
    updatedAt: startedAt,
    finishedAt: null,
    status: "running",
    options: {
      skipServices: options.skipServices,
      skipAuthSync: options.skipAuthSync ?? false,
      activateIdle: options.activateIdle ?? false,
      swapMacApp: options.swapMacApp ?? false,
      soakSeconds: options.soakSeconds,
      writeReceipt: options.writeReceipt,
      summary: options.summary?.trim() || null,
    },
    stages: {
      preflight: emptyStage(),
      "build-fleet": emptyStage(),
      "activate-idle": emptyStage(),
      "auth-sync": emptyStage(),
      "verify-post-monty": emptyStage(),
      receipt: emptyStage(),
    },
  };
}

async function readFullMontyState(stateFile: string): Promise<FullMontyState | null> {
  try {
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(stateFile, "utf8"));
    if (
      !record(parsed) ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.headSha !== "string" ||
      !record(parsed.stages) ||
      !FULL_MONTY_STAGES.every((name) => record((parsed.stages as Record<string, unknown>)[name]))
    ) {
      return null;
    }
    return parsed as unknown as FullMontyState;
  } catch {
    return null;
  }
}

async function writeFullMontyStateAtomically(
  stateFile: string,
  state: FullMontyState,
): Promise<void> {
  const dir = NodePath.dirname(stateFile);
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${stateFile}.${process.pid}.${NodeCrypto.randomBytes(2).toString("hex")}.tmp`;
  await NodeFSP.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  try {
    await NodeFSP.rename(tmp, stateFile);
  } catch (error) {
    await NodeFSP.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function printFullMontyTimingTable(
  state: FullMontyState,
  totalDurationMs: number,
  out: (line: string) => void,
): void {
  out("");
  out(
    `FULL MONTY SUMMARY | HEAD ${state.headSha.slice(0, 12)} | STATUS: ${state.status.toUpperCase()}`,
  );
  out("--------------------------------------------------------------------------------");
  out("STAGE                  STATUS    DURATION  DETAIL");
  for (const stage of FULL_MONTY_STAGES) {
    const s = state.stages[stage];
    out(
      `${stage.padEnd(22)} ${s.status.toUpperCase().padEnd(9)} ${formatDurationMs(s.durationMs).padEnd(9)} ${s.detail ?? ""}`,
    );
  }
  out("--------------------------------------------------------------------------------");
  out(
    `TOTAL                  ${state.status.toUpperCase().padEnd(9)} ${formatDurationMs(totalDurationMs)}`,
  );
}

async function resolveMacBuildVersion(repoRoot: string): Promise<string> {
  const tagsRaw = await run("git", ["tag", "--merged", "HEAD", "--list", "v*-nightly.*"], {
    cwd: repoRoot,
  }).catch(() => "");
  const latestNightly = tagsRaw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("v"))
    .map((tag) => version(tag.slice(1)))
    .sort(compareVersions)
    .at(-1);
  if (latestNightly !== undefined) return latestNightly;
  const pkgRaw = await NodeFSP.readFile(
    NodePath.join(repoRoot, "apps", "desktop", "package.json"),
    "utf8",
  );
  const parsed: unknown = JSON.parse(pkgRaw);
  if (record(parsed) && typeof parsed.version === "string" && parsed.version.trim().length > 0) {
    return parsed.version.trim();
  }
  throw new Refusal("Could not determine macOS desktop build version.", 1);
}

/**
 * Packages and atomically swaps `/Applications/ndev.t3code.app` for `headSha` using the APFS
 * overlay fast-path, preserving the custom `ndev` Dock icon with zero `Assets.car` / `CFBundleIconName`.
 */
async function swapMacAppIfNeeded(
  repoRoot: string,
  headSha: string,
  out: (line: string) => void,
): Promise<string> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- plain Node Full Monty CLI has no Effect runtime.
  if (process.platform !== "darwin") {
    return "mac-app skipped (non-darwin)";
  }
  const sha12 = headSha.slice(0, 12).toLowerCase();
  const currentAsarPath = NodePath.join(
    DARWIN_APP_BUNDLE_PATH,
    "Contents",
    "Resources",
    "app.asar",
  );
  const currentMeta = readAsarPackageMeta(currentAsarPath);
  if (currentMeta?.commitHash === sha12) {
    out(`[full-monty] mac app already at ${sha12}; skipping rebuild/swap.`);
    return "mac-app current";
  }

  // Guard embedded-server mode: refuse swapping an open Desktop bundle if localEnvironmentEnabled !== false.
  const t3Home = process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  let localEnvironmentEnabled = true;
  try {
    const settings: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(t3Home, "userdata", "desktop-settings.json"), "utf8"),
    );
    if (record(settings) && settings.localEnvironmentEnabled === false) {
      localEnvironmentEnabled = false;
    }
  } catch {
    // default true
  }
  if (localEnvironmentEnabled) {
    const appRunning = await run("pgrep", ["-f", `${DARWIN_APP_BUNDLE_PATH}/Contents/MacOS/`]).then(
      (stdout) => stdout.trim().length > 0,
      () => false,
    );
    if (appRunning) {
      throw new Refusal(
        "Refusing --swap-mac-app while Desktop is running with localEnvironmentEnabled !== false; quit Desktop or enable detached launchd mode first.",
        3,
      );
    }
  }

  const buildVersion = await resolveMacBuildVersion(repoRoot);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- plain Node Full Monty CLI has no Effect runtime.
  const arch = NodeOS.arch() === "x64" ? "x64" : "arm64";
  const supportDir = NodePath.join(
    NodeOS.homedir(),
    "Library",
    "Application Support",
    "t3code-fork",
  );
  await NodeFSP.mkdir(supportDir, { recursive: true, mode: 0o700 });
  const stageOutDir = NodePath.join(supportDir, `mac-swap-stage-${sha12}-${String(process.pid)}`);
  await NodeFSP.rm(stageOutDir, { recursive: true, force: true });

  try {
    out(
      `[full-monty] --swap-mac-app: building @t3tools/desktop and packaging ${buildVersion}+${sha12}...`,
    );
    await run("vp", ["run", "build"], {
      cwd: NodePath.join(repoRoot, "apps", "desktop"),
      env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
    });
    await run(
      process.execPath,
      [
        "scripts/build-desktop-artifact.ts",
        "--platform",
        "mac",
        "--target",
        "dir",
        "--arch",
        arch,
        "--build-version",
        buildVersion,
        "--output-dir",
        stageOutDir,
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          T3CODE_FAST_LOCAL_PACKAGE: "1",
          T3CODE_DESKTOP_SKIP_BUILD: "true",
          T3CODE_STAMP_MIGRATIONS: "1",
          T3CODE_FORK_BUILD: sha12,
          T3CODE_WEB_SOURCEMAP: "0",
          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
        },
      },
    );

    const builtAppPath = NodePath.join(
      stageOutDir,
      `mac-${arch}`,
      NodePath.basename(DARWIN_APP_BUNDLE_PATH),
    );
    const builtAsarPath = NodePath.join(builtAppPath, "Contents", "Resources", "app.asar");
    const builtMeta = readAsarPackageMeta(builtAsarPath);
    if (!NodeFS.existsSync(builtAppPath) || builtMeta?.commitHash !== sha12) {
      throw new Refusal(
        `Built macOS app at ${builtAppPath} did not stamp commit ${sha12} (found ${builtMeta?.commitHash ?? "missing"}).`,
        1,
      );
    }

    // Preserve custom ndev Dock icon with ZERO Assets.car and ZERO CFBundleIconName.
    const resourcesDir = NodePath.join(builtAppPath, "Contents", "Resources");
    const assetsCarPath = NodePath.join(resourcesDir, "Assets.car");
    const infoPlistPath = NodePath.join(builtAppPath, "Contents", "Info.plist");
    const iconIcnsPath = NodePath.join(resourcesDir, "icon.icns");
    let modifiedBundle = false;
    if (NodeFS.existsSync(assetsCarPath)) {
      await NodeFSP.rm(assetsCarPath, { force: true });
      modifiedBundle = true;
    }
    const iconNameCheck = await run("/usr/libexec/PlistBuddy", [
      "-c",
      "Print :CFBundleIconName",
      infoPlistPath,
    ]).then(
      () => true,
      () => false,
    );
    if (iconNameCheck) {
      await run("/usr/libexec/PlistBuddy", ["-c", "Delete :CFBundleIconName", infoPlistPath]);
      modifiedBundle = true;
    }
    const repoNdevIcns = NodePath.join(repoRoot, "assets", "ndev", "app-icon.icns");
    if (!NodeFS.existsSync(iconIcnsPath) && NodeFS.existsSync(repoNdevIcns)) {
      await NodeFSP.copyFile(repoNdevIcns, iconIcnsPath);
      modifiedBundle = true;
    }
    if (modifiedBundle) {
      await run("codesign", [
        "--force",
        "--sign",
        "-",
        "--requirements",
        '=designated => identifier "dev.neuman.t3code"',
        builtAppPath,
      ]);
    }

    // Atomic swap into /Applications/ndev.t3code.app with rollback backup.
    const previousAppBackup = NodePath.join(supportDir, "previous-app.bundle");
    const previousSwapTmp = NodePath.join(
      supportDir,
      `.previous-app-${String(process.pid)}.bundle`,
    );
    await NodeFSP.rm(previousSwapTmp, { recursive: true, force: true });
    const hadExisting = NodeFS.existsSync(DARWIN_APP_BUNDLE_PATH);
    if (hadExisting) {
      await NodeFSP.rename(DARWIN_APP_BUNDLE_PATH, previousSwapTmp);
    }
    try {
      await NodeFSP.rename(builtAppPath, DARWIN_APP_BUNDLE_PATH);
    } catch (error) {
      if (hadExisting && NodeFS.existsSync(previousSwapTmp)) {
        await NodeFSP.rename(previousSwapTmp, DARWIN_APP_BUNDLE_PATH).catch(() => undefined);
      }
      throw error;
    }
    if (hadExisting && NodeFS.existsSync(previousSwapTmp)) {
      await NodeFSP.rm(previousAppBackup, { recursive: true, force: true }).catch(() => undefined);
      await NodeFSP.rename(previousSwapTmp, previousAppBackup).catch(() => undefined);
    }
    out(
      `[full-monty] mac app swapped -> ${DARWIN_APP_BUNDLE_PATH} (${buildVersion}+${sha12}, ndev icon verified).`,
    );
    return `mac-app swapped (${sha12})`;
  } finally {
    await NodeFSP.rm(stageOutDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function tryUpgradeMacLaunchdIfPresent(
  repoRoot: string,
  out: (line: string) => void,
  expectSha?: string,
): Promise<string | null> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- plain Node Full Monty CLI has no Effect runtime.
  if (process.platform !== "darwin" || !NodeFS.existsSync(MAC_LAUNCHD_PLIST_PATH)) {
    return null;
  }
  const scriptPath = NodePath.join(repoRoot, "scripts", "tjn-mac-server-launchd.ts");
  const args = [scriptPath, "upgrade-if-idle", ...(expectSha ? ["--expect-sha", expectSha] : [])];
  try {
    const output = await run(process.execPath, args, { cwd: repoRoot });
    const lines = output
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const line of lines) {
      out(`[full-monty] mac launchd: ${line}`);
    }
    if (/mac-app-behind/i.test(output)) return "launchd warn (mac-app-behind)";
    if (/^Upgraded\b/im.test(output)) return "launchd upgraded";
    if (/^Deferred\b/im.test(output)) return "launchd deferred (active runs)";
    if (/already matches/i.test(output)) return "launchd current";
    if (/not loaded/i.test(output)) return "launchd not loaded";
    return "launchd ok";
  } catch (error) {
    out(`[full-monty] mac launchd upgrade-if-idle warning: ${shortError(error)}`);
    return "launchd upgrade warn";
  }
}

export async function runFullMontyCli(
  cfg: HostConfig,
  options: FullMontyCliOptions,
): Promise<void> {
  const out = options.writeOut ?? ((line: string) => console.log(line));
  const stateFile = options.stateFile ?? FULL_MONTY_STATE_FILE;
  const git = (...args: string[]) => run("git", args, { cwd: options.repoRoot });
  const headSha = (await git("rev-parse", "HEAD")).trim();
  const existing = options.resume ? await readFullMontyState(stateFile) : null;
  const canResume = existing !== null && existing.headSha === headSha;
  const effectiveSkipAuthSync =
    options.skipAuthSync === true || (canResume && existing.options.skipAuthSync === true);
  const effectiveActivateIdle =
    options.activateIdle === true || (canResume && existing.options.activateIdle === true);
  const effectiveSwapMacApp =
    options.swapMacApp === true || (canResume && existing.options.swapMacApp === true);

  if (options.dryRun) {
    const serveWindow = isInServeWeeklyMaintenanceWindow();
    out(`FULL MONTY DRY-RUN | HEAD ${headSha} (${headSha.slice(0, 12)})`);
    out(`State file: ${stateFile}`);
    if (options.resume) {
      out(
        canResume
          ? `Resume: matching state found for ${headSha.slice(0, 12)}; completed stages will be skipped.`
          : `Resume: no matching state for ${headSha.slice(0, 12)}; all stages would run fresh.`,
      );
    }
    if (serveWindow.inWindow) {
      out(`Notice: SERVE_MAINTENANCE_ACTIVE (${serveWindow.easternTimeLabel})`);
    }
    out("--------------------------------------------------------------------------------");
    out("STAGE                  ACTION    PLAN");
    const hasMacLaunchdPlist =
      // oxlint-disable-next-line t3code/no-global-process-runtime -- plain Node Full Monty CLI has no Effect runtime.
      process.platform === "darwin" && NodeFS.existsSync(MAC_LAUNCHD_PLIST_PATH);
    const macAppPlanSuffix = effectiveSwapMacApp ? " + swap /Applications/ndev.t3code.app" : "";
    const launchdPlanSuffix = hasMacLaunchdPlist
      ? `${macAppPlanSuffix} + mac launchd upgrade-if-idle`
      : macAppPlanSuffix;
    const planDetails: Record<FullMontyStageName, string> = {
      preflight:
        "verify clean git tree on main, upstream/main behind count, SERVE maintenance check",
      "build-fleet": options.skipServices
        ? `prebuild Mac dist + build-local --expect-sha ${headSha} (services-update skipped via --skip-services)${launchdPlanSuffix}`
        : `prebuild Mac dist + build-local --expect-sha ${headSha} overlapped with services-update --full-aiup${launchdPlanSuffix}`,
      "activate-idle": effectiveActivateIdle
        ? `activate staged ${headSha.slice(0, 12)} on idle remote hosts (defers any busy host)`
        : "skip (--activate-idle not set)",
      "auth-sync": effectiveSkipAuthSync
        ? "skip (--skip-auth-sync set)"
        : "ToS-safe Tier 1 API key + non-secret config HMAC sync & Tier 2/3 OAuth/CF health radar",
      "verify-post-monty": `doctor --post-monty --soak-seconds ${options.soakSeconds}`,
      receipt: options.writeReceipt
        ? `receipt --write${options.summary ? ` --summary ${JSON.stringify(options.summary)}` : ""}`
        : "skip (--write-receipt not set)",
    };
    for (const stage of FULL_MONTY_STAGES) {
      const alreadyDone = canResume && existing.stages[stage].status === "done";
      const action = alreadyDone
        ? "SKIP"
        : (stage === "receipt" && !options.writeReceipt) ||
            (stage === "auth-sync" && effectiveSkipAuthSync) ||
            (stage === "activate-idle" && !effectiveActivateIdle)
          ? "SKIP"
          : "RUN";
      out(
        `${stage.padEnd(22)} ${action.padEnd(9)} ${alreadyDone ? `already done (${existing.stages[stage].detail ?? ""})` : planDetails[stage]}`,
      );
    }
    out("--------------------------------------------------------------------------------");
    return;
  }

  const runStartMs = Date.now();
  const nowIso = new Date(runStartMs).toISOString();
  const state: FullMontyState = canResume
    ? {
        ...existing,
        updatedAt: nowIso,
        finishedAt: null,
        status: "running",
        options: {
          skipServices: options.skipServices,
          skipAuthSync: effectiveSkipAuthSync,
          activateIdle: effectiveActivateIdle,
          swapMacApp: effectiveSwapMacApp,
          soakSeconds: options.soakSeconds,
          writeReceipt: options.writeReceipt,
          summary: options.summary?.trim() || null,
        },
      }
    : freshFullMontyState(headSha, options, nowIso);

  if (options.resume && !canResume) {
    out(`[full-monty] --resume: no prior state for HEAD ${headSha.slice(0, 12)}; starting fresh.`);
  }
  let stateWriteChain: Promise<void> = Promise.resolve();
  const persistState = (): Promise<void> => {
    stateWriteChain = stateWriteChain.then(() => writeFullMontyStateAtomically(stateFile, state));
    return stateWriteChain;
  };
  await persistState();

  const runStage = async (
    name: FullMontyStageName,
    fn: () => Promise<{ status?: "done" | "warn" | "skipped" | "failed"; detail: string }>,
  ): Promise<void> => {
    if (canResume && state.stages[name].status === "done") {
      out(`[full-monty] ${name}: skipped (already done for ${headSha.slice(0, 12)})`);
      return;
    }
    const stageStartMs = Date.now();
    state.stages[name] = {
      status: "running",
      startedAt: new Date(stageStartMs).toISOString(),
      finishedAt: null,
      durationMs: null,
      detail: null,
    };
    state.updatedAt = new Date().toISOString();
    await persistState();

    try {
      const result = await fn();
      const stageEndMs = Date.now();
      state.stages[name] = {
        status: result.status ?? "done",
        startedAt: state.stages[name].startedAt,
        finishedAt: new Date(stageEndMs).toISOString(),
        durationMs: stageEndMs - stageStartMs,
        detail: result.detail,
      };
      state.updatedAt = new Date(stageEndMs).toISOString();
      await persistState();
    } catch (error) {
      const stageEndMs = Date.now();
      const detail = shortError(error);
      state.stages[name] = {
        status: "failed",
        startedAt: state.stages[name].startedAt,
        finishedAt: new Date(stageEndMs).toISOString(),
        durationMs: stageEndMs - stageStartMs,
        detail,
      };
      state.status = "failed";
      state.updatedAt = new Date(stageEndMs).toISOString();
      state.finishedAt = state.updatedAt;
      await persistState();
      throw error;
    }
  };

  try {
    await runStage("preflight", async () => {
      const [branch, porcelain, behindRaw, maintenance] = await Promise.all([
        git("branch", "--show-current"),
        git("status", "--porcelain"),
        git("rev-list", "--count", "HEAD..upstream/main").catch(() => null),
        checkServeMaintenance(cfg),
      ]);
      if (branch.trim() !== "main") {
        throw new Refusal(`Expected branch main, found ${branch.trim() || "detached HEAD"}.`, 3);
      }
      if (porcelain.trim() !== "") {
        throw new Refusal(
          "Git working tree is dirty; commit or clean changes before full-monty.",
          3,
        );
      }
      const behind =
        behindRaw !== null && /^\d+$/.test(behindRaw.trim())
          ? `${behindRaw.trim()} behind upstream/main`
          : "upstream/main unavailable";
      return {
        detail: `HEAD ${headSha.slice(0, 12)}, clean main, ${behind}, ${maintenance.code}`,
      };
    });

    await runStage("build-fleet", async () => {
      // Trigger optional Mac app swap + launchd upgrade-if-idle as soon as build-local completes
      // instead of waiting for services-update to finish.
      const buildAndMacPromise = options.runBuildLocal(headSha).then(async () => {
        const macAppNote = effectiveSwapMacApp
          ? await swapMacAppIfNeeded(options.repoRoot, headSha, out)
          : null;
        const launchdNote = await tryUpgradeMacLaunchdIfPresent(options.repoRoot, out, headSha);
        return { macAppNote, launchdNote };
      });
      const servicesPromise = options.skipServices
        ? Promise.resolve<number | null>(null)
        : withFullAiupDefault(true, () => options.runServicesUpdate({ fullAiup: true }));
      const [buildResult, servicesResult] = await Promise.allSettled([
        buildAndMacPromise,
        servicesPromise,
      ]);

      const servicesNote = options.skipServices
        ? "services skipped"
        : servicesResult.status === "fulfilled"
          ? servicesResult.value === 0
            ? "services ok"
            : servicesResult.value === 3
              ? "services held (exit 3)"
              : `services exit ${String(servicesResult.value)}`
          : `services error (${shortError(servicesResult.reason)})`;

      if (buildResult.status === "rejected") {
        throw new Refusal(
          `build-local failed (${shortError(buildResult.reason)}); ${servicesNote}`,
          buildResult.reason instanceof Refusal ? buildResult.reason.exitCode : 4,
        );
      }
      const { macAppNote, launchdNote } = buildResult.value;
      if (
        !options.skipServices &&
        (servicesResult.status === "rejected" ||
          (servicesResult.status === "fulfilled" &&
            servicesResult.value !== 0 &&
            servicesResult.value !== 3))
      ) {
        throw new Refusal(`build-local succeeded, but ${servicesNote}`, 1);
      }
      return {
        detail: [
          "build-local ok",
          servicesNote,
          ...(macAppNote !== null ? [macAppNote] : []),
          ...(launchdNote !== null ? [launchdNote] : []),
        ].join("; "),
      };
    });

    // activate-idle touches only T3 service-state/service restart while auth-sync touches Pi/OpenCode
    // configs and read-only OAuth/CLI probes, so both stages can overlap safely.
    let freshAuthReport: FleetAuthSyncReport | undefined;
    let deferredHosts: string[] = [];
    const activateIdleWork = runStage("activate-idle", async () => {
      if (!effectiveActivateIdle) {
        return { status: "skipped", detail: "--activate-idle not set" };
      }
      const results = await runActivateIdleFleet(cfg, {
        expectSha: headSha,
        dryRun: false,
        writeOut: out,
      });
      deferredHosts = results.filter((r) => r.status === "deferred-busy").map((r) => r.host);
      const activated = results.filter((r) => r.status === "activated").length;
      const already = results.filter((r) => r.status === "already-active").length;
      const deferred = deferredHosts.length;
      const notStaged = results.filter((r) => r.status === "not-staged").length;
      const errored = results.filter((r) => r.status === "error");
      const errors = errored.length;
      const parts = [
        `${activated} activated`,
        ...(already > 0 ? [`${already} current`] : []),
        ...(deferred > 0 ? [`${deferred} deferred (busy)`] : []),
        ...(notStaged > 0 ? [`${notStaged} not-staged`] : []),
        ...(errors > 0 ? [`${errors} error(s) [${errored.map((r) => r.host).join(",")}]`] : []),
      ];
      if (errors > 0) {
        return { status: "warn", detail: parts.join(", ") };
      }
      return { detail: parts.join(", ") };
    });

    const authSyncWork = runStage("auth-sync", async () => {
      if (effectiveSkipAuthSync) {
        return { status: "skipped", detail: "--skip-auth-sync set" };
      }
      const authReport = await runFleetAuthSync(cfg, {
        dryRun: false,
        skipValidate: false,
        syncReusableOAuth: false, // Never clone OAuth tokens during Full Monty (ToS-safe)
        writeOut: out,
      });
      freshAuthReport = authReport;
      return {
        detail: `${authReport.status} (${authReport.summary})`,
      };
    });

    const [activateSettled, authSettled] = await Promise.allSettled([
      activateIdleWork,
      authSyncWork,
    ]);
    if (activateSettled.status === "rejected") {
      throw activateSettled.reason;
    }
    if (authSettled.status === "rejected") {
      throw authSettled.reason;
    }

    let postMontyReport: PostMontyReport | undefined;
    await runStage("verify-post-monty", async () => {
      const report = await runPostMontyCheck(cfg, {
        repoRoot: options.repoRoot,
        servicesResultFile: options.servicesResultFile,
        soakSeconds: options.soakSeconds,
        expectedSha: headSha,
        strictShaMatch: effectiveActivateIdle && effectiveSwapMacApp,
        deferredHosts,
        collectResources: options.writeReceipt,
        json: false,
        writeOut: out,
        ...(freshAuthReport !== undefined ? { precomputedAuthReport: freshAuthReport } : {}),
      });
      postMontyReport = report;
      const failedGates = report.matrix
        .filter((row) => row.status === "FAIL")
        .map((row) => row.gate);
      const warnGates = report.matrix.filter((row) => row.status === "WARN").map((row) => row.gate);
      if (report.overallStatus === "FAIL") {
        throw new Refusal(`Post-Monty health gate FAILED: ${failedGates.join(", ")}`, 1);
      }
      return {
        detail:
          warnGates.length === 0
            ? `PASS (soak ${options.soakSeconds}s)`
            : `WARN (${warnGates.join(", ")}; soak ${options.soakSeconds}s)`,
      };
    });

    await runStage("receipt", async () => {
      if (!options.writeReceipt) {
        return {
          status: "skipped",
          detail: "--write-receipt not set",
        };
      }
      await options.runReceipt({
        ...(options.summary === undefined ? {} : { summary: options.summary }),
        write: true,
        ...(postMontyReport !== undefined ? { postMontyReport } : {}),
      });
      return { detail: "vault receipt written" };
    });

    const endMs = Date.now();
    state.status = "succeeded";
    state.updatedAt = new Date(endMs).toISOString();
    state.finishedAt = state.updatedAt;
    await persistState();
    printFullMontyTimingTable(state, endMs - runStartMs, out);
  } catch (error) {
    printFullMontyTimingTable(state, Date.now() - runStartMs, out);
    throw error;
  }
}
