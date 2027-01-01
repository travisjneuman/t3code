// Fork add-on: host builds of the fork carry the fork commit they were built from.
// oxlint-disable effecttsgo/node-builtin-import -- module-load sidecar read runs before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import packageJson from "../../package.json" with { type: "json" };

declare const __T3CODE_FORK_BUILD__: string | undefined;

const FORK_BUILD_HEX_PATTERN = /^[0-9a-f]{12}$/i;

function readSidecarFile(sidecarPath: string): string | undefined {
  try {
    const raw = NodeFS.readFileSync(sidecarPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const candidate = (parsed as Record<string, unknown>).forkBuild;
    if (typeof candidate !== "string") return undefined;
    const trimmed = candidate.trim();
    return FORK_BUILD_HEX_PATTERN.test(trimmed) ? trimmed.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function readSidecarForkBuild(): string | undefined {
  const execPath = process.execPath;
  if (!execPath) return undefined;
  const directPath = NodePath.join(NodePath.dirname(execPath), "fork-build.json");
  const direct = readSidecarFile(directPath);
  if (direct !== undefined) return direct;
  try {
    const resolvedExecPath = NodeFS.realpathSync(execPath);
    const resolvedPath = NodePath.join(NodePath.dirname(resolvedExecPath), "fork-build.json");
    if (resolvedPath !== directPath) {
      return readSidecarFile(resolvedPath);
    }
  } catch {
    // Ignore realpath failures when sidecar is absent.
  }
  return undefined;
}

function resolveForkBuild(): string | undefined {
  const fromSidecar = readSidecarForkBuild();
  if (fromSidecar !== undefined) return fromSidecar;
  const fromEnv = process.env.T3CODE_FORK_BUILD?.trim();
  if (fromEnv) return fromEnv;
  if (typeof __T3CODE_FORK_BUILD__ === "undefined" || __T3CODE_FORK_BUILD__ === "") {
    return undefined;
  }
  return __T3CODE_FORK_BUILD__;
}

/** First 12 hex digits of the fork commit; read from sidecar `fork-build.json`, env, or build define. */
export const FORK_BUILD: string | undefined = resolveForkBuild();

/**
 * The version the service launcher selects, installs and compares: the upstream nightly, plus
 * `+<fork build>` for fork host builds. The displayed `serverVersion` stays the plain nightly;
 * the build suffix is what lets a rebuild at the same nightly count as an update.
 */
export const SERVICE_RUNTIME_VERSION =
  FORK_BUILD === undefined ? packageJson.version : `${packageJson.version}+${FORK_BUILD}`;

/** Set by the service launcher for its server, so a server can tell it runs under older code. */
export const LAUNCHER_VERSION_ENV = "T3_SERVICE_LAUNCHER_VERSION";
