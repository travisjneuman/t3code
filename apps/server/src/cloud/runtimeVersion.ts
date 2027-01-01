// Fork add-on: host builds of the fork carry the fork commit they were built from.
// oxlint-disable effecttsgo/node-builtin-import -- module-load sidecar read runs before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import packageJson from "../../package.json" with { type: "json" };

declare const __T3CODE_FORK_BUILD__: string | undefined;

const FORK_BUILD_HEX_PATTERN = /^[0-9a-f]{12}$/i;

interface SidecarMetadata {
  readonly forkBuild?: string;
  readonly version?: string;
}

function readSidecarFile(sidecarPath: string): SidecarMetadata | undefined {
  try {
    const raw = NodeFS.readFileSync(sidecarPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    const rawBuild = typeof obj.forkBuild === "string" ? obj.forkBuild.trim() : undefined;
    const rawCommit =
      typeof obj.t3codeCommitHash === "string"
        ? obj.t3codeCommitHash.trim().slice(0, 12)
        : undefined;
    const buildCandidate = rawBuild ?? rawCommit;
    const forkBuild =
      buildCandidate !== undefined && FORK_BUILD_HEX_PATTERN.test(buildCandidate)
        ? buildCandidate.toLowerCase()
        : undefined;
    const rawVersion = typeof obj.version === "string" ? obj.version.trim() : undefined;
    const version = rawVersion && rawVersion.length > 0 ? rawVersion : undefined;
    return forkBuild !== undefined || version !== undefined
      ? {
          ...(forkBuild !== undefined ? { forkBuild } : {}),
          ...(version !== undefined ? { version } : {}),
        }
      : undefined;
  } catch {
    return undefined;
  }
}

function readSidecarMetadata(): SidecarMetadata | undefined {
  const execPath = process.execPath;
  if (!execPath) return undefined;
  const execDirs = new Set<string>([NodePath.dirname(execPath)]);
  try {
    execDirs.add(NodePath.dirname(NodeFS.realpathSync(execPath)));
  } catch {
    // Ignore realpath failures.
  }
  for (const dir of execDirs) {
    const sidecar = readSidecarFile(NodePath.join(dir, "fork-build.json"));
    if (sidecar !== undefined) return sidecar;
  }
  // macOS Desktop / detached launchd runs inside `<app>/Contents/MacOS/<bin>` with `Resources/app.asar/package.json`.
  for (const dir of execDirs) {
    const asarPkg = readSidecarFile(
      NodePath.join(dir, "..", "Resources", "app.asar", "package.json"),
    );
    if (asarPkg !== undefined) return asarPkg;
  }
  return undefined;
}

const SIDECAR_META = readSidecarMetadata();

function resolveForkBuild(): string | undefined {
  if (SIDECAR_META?.forkBuild !== undefined) return SIDECAR_META.forkBuild;
  const fromEnv = process.env.T3CODE_FORK_BUILD?.trim();
  if (fromEnv) return fromEnv;
  if (typeof __T3CODE_FORK_BUILD__ === "undefined" || __T3CODE_FORK_BUILD__ === "") {
    return undefined;
  }
  return __T3CODE_FORK_BUILD__;
}

function resolveServerVersion(): string {
  const fromEnv = process.env.T3CODE_SERVER_VERSION?.trim();
  if (fromEnv) return fromEnv;
  if (SIDECAR_META?.version !== undefined) return SIDECAR_META.version;
  return packageJson.version;
}

/** First 12 hex digits of the fork commit; read from sidecar `fork-build.json`, app.asar, env, or build define. */
export const FORK_BUILD: string | undefined = resolveForkBuild();

/** Effective server version, preferring sidecar / app bundle nightly metadata over static source package.json. */
export const FORK_SERVER_VERSION: string = resolveServerVersion();

/**
 * The version the service launcher selects, installs and compares: the upstream nightly, plus
 * `+<fork build>` for fork host builds.
 */
export const SERVICE_RUNTIME_VERSION =
  FORK_BUILD === undefined ? FORK_SERVER_VERSION : `${FORK_SERVER_VERSION}+${FORK_BUILD}`;

/** Set by the service launcher for its server, so a server can tell it runs under older code. */
export const LAUNCHER_VERSION_ENV = "T3_SERVICE_LAUNCHER_VERSION";
