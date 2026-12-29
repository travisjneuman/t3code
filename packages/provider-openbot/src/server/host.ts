// oxlint-disable effecttsgo/node-builtin-import -- Read-only SQLite, SSH execFile, and R=never location helpers use Node builtins directly.
/**
 * Read-only access to openbot.db, locally or over SSH, plus location discovery
 * for historical OpenBot usage and archive browsing. Never writes to OpenBot.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OpenBotSettings } from "../settings.ts";

export class OpenBotError extends Schema.TaggedError<OpenBotError>()("OpenBotError", {
  /** HTTP status; absent when no response came back. */
  status: Schema.optional(Schema.Number),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export type OpenBotLocation = Pick<OpenBotSettings, "configDir" | "sshHost">;
export type OpenBotRow = Record<string, unknown>;

export interface OpenBotQuery {
  readonly sql: string;
  readonly params?: ReadonlyArray<string | number>;
}

export const OPENBOT_USAGE_CACHE_FILE_NAME = "openbot-usage-cache-v1.json";

const QUERY_TIMEOUT_MS = 30_000;
const SSH_TIMEOUT_MS = QUERY_TIMEOUT_MS + 15_000;
const SSH_HOST = /^[A-Za-z0-9_][A-Za-z0-9._@-]*$/;
const decodeOpenBotSettings = Schema.decodeUnknownOption(OpenBotSettings);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export const openBotLocationKey = ({ sshHost, configDir }: OpenBotLocation): string =>
  `${sshHost}\u0000${configDir}`;

export const defaultConfigDir = (): string => {
  const platform = HostProcess.Platform.defaultValue();
  const env = HostProcess.Environment.defaultValue();
  const home = NodeOS.homedir();
  if (platform === "darwin")
    return NodePath.join(home, "Library", "Application Support", "OpenBot");
  if (platform === "win32")
    return NodePath.join(env.APPDATA || NodePath.join(home, "AppData", "Roaming"), "OpenBot");
  return NodePath.join(env.XDG_CONFIG_HOME || NodePath.join(home, ".config"), "OpenBot");
};

export const localConfigDir = (configDir: string): string => {
  if (!configDir) return defaultConfigDir();
  return configDir === "~" || configDir.startsWith("~/")
    ? NodePath.join(NodeOS.homedir(), configDir.slice(1))
    : configDir;
};

/** Where OpenBot's folder is, for messages and usage source fingerprints. */
export const describeLocation = ({ configDir, sshHost }: OpenBotLocation): string =>
  sshHost ? `${configDir || "OpenBot's default folder"} on ${sshHost}` : localConfigDir(configDir);

const remoteQueryScript = (input: {
  readonly configDir: string;
  readonly queries: ReadonlyArray<OpenBotQuery>;
}) => `import * as os from "node:os";
import * as path from "node:path";
const input = ${JSON.stringify(input)};
const home = os.homedir();
const fallback =
  process.platform === "darwin"
    ? path.join(home, "Library", "Application Support", "OpenBot")
    : process.platform === "win32"
      ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "OpenBot")
      : path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "OpenBot");
const set = input.configDir;
const dir = !set ? fallback : set === "~" || set.startsWith("~/") ? path.join(home, set.slice(1)) : set;
const messageOf = (error) => (error instanceof Error ? error.message : String(error));
const reply = async () => {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(dir, "openbot.db"), { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 100");
      return { rows: input.queries.map((query) => db.prepare(query.sql).all(...(query.params ?? []))) };
    } finally {
      db.close();
    }
  } catch (error) {
    return { failed: messageOf(error) };
  }
};
process.stdout.write(JSON.stringify(await reply()));
`;

const sshOptions = (platform: NodeJS.Platform) => [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=10",
  ...(platform === "win32"
    ? []
    : [
        "-o",
        "ControlMaster=auto",
        "-o",
        // macOS caps socket paths at 104 bytes; its $TMPDIR and a tailnet host name overrun that.
        "ControlPath=/tmp/t3-openbot-%C",
        "-o",
        "ControlPersist=60",
      ]),
];

/** Runs read-only SQLite queries on `sshHost` with its own node, and returns what the script printed. */
const runOver = Effect.fnUntraced(function* (
  sshHost: string,
  input: Parameters<typeof remoteQueryScript>[0],
) {
  const platform = yield* HostProcess.Platform;
  return yield* Effect.tryPromise({
    try: (signal) =>
      new Promise<unknown>((resolve, reject) => {
        if (!SSH_HOST.test(sshHost)) {
          reject(new Error(`"${sshHost}" is not an SSH host name.`));
          return;
        }
        const child = NodeChildProcess.execFile(
          platform === "win32" ? "ssh.exe" : "ssh",
          [...sshOptions(platform), sshHost, "node", "--input-type=module", "-"],
          { signal, timeout: SSH_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
          (error, stdout, stderr) => {
            if (error) {
              reject(new Error(stderr.trim().split("\n").at(-1) || error.message));
              return;
            }
            try {
              resolve(JSON.parse(stdout) as unknown);
            } catch {
              reject(new Error("its reply was not JSON. Is node 22.13 or newer installed there?"));
            }
          },
        );
        child.stdin?.end(remoteQueryScript(input));
      }),
    catch: (cause) =>
      new OpenBotError({
        detail: `Could not reach OpenBot on ${sshHost} over SSH: ${messageOf(cause)}`,
      }),
  });
});

const readFailure = (location: OpenBotLocation, reason: string) =>
  new OpenBotError({
    detail: `Could not read OpenBot's conversations in ${describeLocation(location)}: ${reason}`,
  });

/** Read-only queries against openbot.db, all in one connection; one row list per query. */
export const query = (
  location: OpenBotLocation,
  queries: ReadonlyArray<OpenBotQuery>,
): Effect.Effect<ReadonlyArray<ReadonlyArray<OpenBotRow>>, OpenBotError> => {
  if (location.sshHost)
    return runOver(location.sshHost, { configDir: location.configDir, queries }).pipe(
      Effect.flatMap((reply) =>
        isRecord(reply) && Array.isArray(reply.rows)
          ? Effect.succeed(
              reply.rows.map((rows: unknown) => (Array.isArray(rows) ? rows.filter(isRecord) : [])),
            )
          : Effect.fail(
              readFailure(
                location,
                isRecord(reply) && typeof reply.failed === "string"
                  ? reply.failed
                  : "no rows came back",
              ),
            ),
      ),
    );
  return Effect.try({
    try: () => {
      const db = new NodeSqlite.DatabaseSync(
        NodePath.join(localConfigDir(location.configDir), "openbot.db"),
        { readOnly: true },
      );
      try {
        // OpenBot owns the writer; never wait on it.
        db.exec("PRAGMA busy_timeout = 100");
        return queries.map((each) => db.prepare(each.sql).all(...(each.params ?? [])));
      } finally {
        db.close();
      }
    },
    catch: (cause) => readFailure(location, messageOf(cause)),
  });
};

interface ProviderInstanceEntryLike {
  readonly driver?: unknown;
  readonly config?: unknown;
  readonly usageAccess?: unknown;
}

const decodeLocation = (config: unknown): OpenBotLocation | undefined => {
  const decoded = decodeOpenBotSettings(isRecord(config) ? config : {});
  return Option.isSome(decoded)
    ? { sshHost: decoded.value.sshHost, configDir: decoded.value.configDir }
    : undefined;
};

const extractFromInstances = (
  providerInstances: Readonly<Record<string, ProviderInstanceEntryLike>>,
): {
  readonly locations: Array<OpenBotLocation>;
  readonly allDenied: boolean;
  readonly foundAny: boolean;
} => {
  const entries = Object.values(providerInstances).filter(
    (instance) => instance?.driver === "openbot",
  );
  if (entries.length === 0) return { locations: [], allDenied: false, foundAny: false };
  const allowed = entries.filter((instance) => instance.usageAccess !== "denied");
  if (allowed.length === 0) return { locations: [], allDenied: true, foundAny: true };
  const locations: Array<OpenBotLocation> = [];
  for (const instance of allowed) {
    const location = decodeLocation(instance.config);
    if (location !== undefined) locations.push(location);
  }
  return { locations, allDenied: false, foundAny: true };
};

const readLocationsFromSettingsFile = async (
  settingsPath: string,
): Promise<Array<OpenBotLocation>> => {
  try {
    const raw = await NodeFSP.readFile(settingsPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.providerInstances)) return [];
    const { locations, allDenied } = extractFromInstances(
      parsed.providerInstances as Record<string, ProviderInstanceEntryLike>,
    );
    return allDenied ? [] : locations;
  } catch {
    return [];
  }
};

const readLocationsFromUsageCacheFile = async (
  stateDir: string,
): Promise<Array<OpenBotLocation>> => {
  try {
    const raw = await NodeFSP.readFile(
      NodePath.join(stateDir, OPENBOT_USAGE_CACHE_FILE_NAME),
      "utf8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.sources)) return [];
    const locations: Array<OpenBotLocation> = [];
    for (const source of Object.values(parsed.sources)) {
      if (!isRecord(source) || !isRecord(source.location)) continue;
      const location = decodeLocation(source.location);
      if (location !== undefined) locations.push(location);
    }
    return locations;
  } catch {
    return [];
  }
};

export const hasLocalOpenBotDatabase = async (configDir = ""): Promise<boolean> => {
  try {
    await NodeFSP.access(NodePath.join(localConfigDir(configDir), "openbot.db"));
    return true;
  } catch {
    return false;
  }
};

/**
 * Resolves read-only OpenBot archive locations from active/disabled provider settings,
 * persisted usage cache, `~/.t3/userdata/settings.json` fallback, environment overrides,
 * or an existing local `openbot.db`. Respects explicit `usageAccess === "denied"`.
 */
export const resolveOpenBotLocations = Effect.fn("OpenBotHost.resolveOpenBotLocations")(
  function* (options?: {
    readonly settings?: {
      readonly providerInstances: Readonly<Record<string, ProviderInstanceEntryLike>>;
    };
    readonly stateDir?: string;
    readonly cachedLocations?: ReadonlyArray<OpenBotLocation>;
  }) {
    const env = yield* HostProcess.Environment;
    return yield* Effect.promise(async (): Promise<ReadonlyArray<OpenBotLocation>> => {
      const found = new Map<string, OpenBotLocation>();
      const add = (location: OpenBotLocation) => {
        const key = openBotLocationKey(location);
        if (!found.has(key)) found.set(key, location);
      };

      let configuredInSettings = false;
      if (options?.settings !== undefined) {
        const extracted = extractFromInstances(options.settings.providerInstances);
        if (extracted.allDenied) return [];
        configuredInSettings = extracted.foundAny;
        for (const location of extracted.locations) add(location);
      }

      for (const location of options?.cachedLocations ?? []) add(location);

      if (options?.stateDir) {
        for (const location of await readLocationsFromUsageCacheFile(options.stateDir))
          add(location);
      }

      // When OpenBot was removed from settings (or settings wasn't passed), check settings files
      // read-only for host config, then env vars, then an existing local openbot.db.
      if (found.size === 0 && !configuredInSettings) {
        const candidateSettings = new Set<string>();
        if (options?.stateDir && options?.settings === undefined) {
          candidateSettings.add(NodePath.join(NodePath.dirname(options.stateDir), "settings.json"));
        }
        candidateSettings.add(NodePath.join(NodeOS.homedir(), ".t3", "userdata", "settings.json"));
        for (const settingsPath of candidateSettings) {
          for (const location of await readLocationsFromSettingsFile(settingsPath)) add(location);
        }
        const envHost = env.T3_OPENBOT_SSH_HOST?.trim() ?? "";
        const envDir = env.T3_OPENBOT_CONFIG_DIR?.trim() ?? "";
        if (envHost || envDir) {
          add({ sshHost: envHost, configDir: envDir });
        }
        if (found.size === 0 && (await hasLocalOpenBotDatabase(""))) {
          add({ sshHost: "", configDir: "" });
        }
      }

      return [...found.values()];
    });
  },
);
