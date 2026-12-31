/**
 * Read-only historical archive source for OpenBot conversations (`openbot.db`),
 * browsable in Other Agents and searchable in Session Search with aggressive
 * caching and zero live polling. Fork add-on(openbot-archive).
 *
 * @module external-sessions/openbotSource
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 location hashing and temp-file UUIDs outside Effect.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- background mirror export uses async Node fs/promises with utimes.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous mirror path joins outside Effect.
import * as NodePath from "node:path";

import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { ExternalSessionMessage } from "@t3tools/contracts/forkExports";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { OpenBotDb, OpenBotHost } from "@t3tools/provider-openbot/server";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  asString,
  clipMessage,
  type ExternalSessionInfo,
  type ExternalSessionSource,
  firstLine,
  parseJsonObject,
  sessionDetails,
  toolLine,
} from "./ExternalSessionSource.ts";

const OPENBOT_DRIVER = ProviderDriverKind.make("openbot");
const DIRECTORY_CACHE_TTL_MS = 30 * 60 * 1000;
const FAILURE_BACKOFF_MS = 10 * 60 * 1000;
const EXPORT_BATCH_SIZE = 40;
const ARCHIVE_DIR_NAME = "openbot-archive-transcripts";
const INDEX_FILE_NAME = "index.json";

export interface OpenBotSourceOptions {
  /**
   * Server state directory for persisting read-only JSONL mirrors of OpenBot
   * conversations and their directory index so transcripts stay readable and
   * searchable even when OpenBot is offline. When omitted, conversations still
   * list from `openbot.db` (title search only, no disk writes).
   */
  readonly stateDir?: string;
  /** Explicit OpenBot locations; otherwise resolved read-only from settings, cache, or local DB. */
  readonly locations?: ReadonlyArray<OpenBotHost.OpenBotLocation>;
}

interface IndexedConversation {
  readonly path: string;
  readonly location: OpenBotHost.OpenBotLocation;
  readonly info: ExternalSessionInfo;
  readonly threadId: string;
  readonly updatedAtMs: number;
}

interface SourceDbFingerprint {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly walSize?: number;
  readonly walMtimeMs?: number;
}

interface PersistedIndexFile {
  readonly version: 1;
  readonly sourceFingerprints?: Readonly<Record<string, SourceDbFingerprint>>;
  readonly sessions: ReadonlyArray<{
    readonly path: string;
    readonly location: OpenBotHost.OpenBotLocation;
    readonly threadId: string;
    readonly updatedAtMs: number;
    readonly info: ExternalSessionInfo;
  }>;
}

interface LoadedPersistedIndex {
  readonly sessions: ReadonlyArray<IndexedConversation>;
  readonly sourceFingerprints: ReadonlyMap<string, SourceDbFingerprint>;
  readonly existsOnDisk: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseSourceFingerprint = (value: unknown): SourceDbFingerprint | undefined => {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.path !== "string" ||
    typeof value.size !== "number" ||
    !Number.isFinite(value.size) ||
    typeof value.mtimeMs !== "number" ||
    !Number.isFinite(value.mtimeMs)
  ) {
    return undefined;
  }
  const walSize =
    typeof value.walSize === "number" && Number.isFinite(value.walSize) ? value.walSize : undefined;
  const walMtimeMs =
    typeof value.walMtimeMs === "number" && Number.isFinite(value.walMtimeMs)
      ? value.walMtimeMs
      : undefined;
  return {
    path: value.path,
    size: value.size,
    mtimeMs: value.mtimeMs,
    ...(walSize !== undefined && walMtimeMs !== undefined ? { walSize, walMtimeMs } : {}),
  };
};

const statLocalDbFingerprint = async (
  location: OpenBotHost.OpenBotLocation,
): Promise<SourceDbFingerprint | null> => {
  if (location.sshHost) return null;
  const dbPath = NodePath.join(OpenBotHost.localConfigDir(location.configDir), "openbot.db");
  try {
    const info = await NodeFSP.stat(dbPath);
    const wal = await NodeFSP.stat(`${dbPath}-wal`).catch(() => null);
    return {
      path: dbPath,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ...(wal === null ? {} : { walSize: wal.size, walMtimeMs: wal.mtimeMs }),
    };
  } catch {
    return null;
  }
};

const sameSourceFingerprint = (
  a: SourceDbFingerprint | undefined,
  b: SourceDbFingerprint | null,
): boolean =>
  a !== undefined &&
  b !== null &&
  a.path === b.path &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.walSize === b.walSize &&
  a.walMtimeMs === b.walMtimeMs;

const sameIndexedConversation = (
  a: IndexedConversation | undefined,
  b: IndexedConversation,
): boolean =>
  a !== undefined &&
  a.path === b.path &&
  a.threadId === b.threadId &&
  a.updatedAtMs === b.updatedAtMs &&
  a.location.sshHost === b.location.sshHost &&
  a.location.configDir === b.location.configDir &&
  a.info.title === b.info.title &&
  a.info.model === b.info.model &&
  a.info.origin === b.info.origin &&
  a.info.details?.messageCount === b.info.details?.messageCount;

const locationHash = (location: OpenBotHost.OpenBotLocation): string =>
  NodeCrypto.createHash("sha256")
    .update(OpenBotHost.openBotLocationKey(location))
    .digest("hex")
    .slice(0, 12);

const safeFileId = (threadId: string): string =>
  threadId.replaceAll("/", "_").replaceAll("\\", "_").replaceAll("..", "_");

const conversationPath = (
  stateDir: string | undefined,
  location: OpenBotHost.OpenBotLocation,
  threadId: string,
): string => {
  const hash = locationHash(location);
  const fileId = safeFileId(threadId);
  return stateDir === undefined
    ? `openbot://${hash}/${fileId}`
    : NodePath.join(stateDir, ARCHIVE_DIR_NAME, hash, `${fileId}.jsonl`);
};

const agentModel = (agent: OpenBotDb.OpenBotAgentRecord | undefined): string | null =>
  agent?.provider && agent?.model ? OpenBotDb.modelSlug(agent.provider, agent.model) : null;

const conversationTitle = (
  thread: OpenBotDb.OpenBotThreadRecord,
  agent: OpenBotDb.OpenBotAgentRecord | undefined,
): string => {
  if (agent === undefined) return firstLine(thread.title || "Untitled conversation");
  return firstLine(thread.side ? `${agent.name}: ${thread.title}` : OpenBotDb.agentLabel(agent));
};

const entryToMessage = (entry: OpenBotDb.OpenBotEntry): ExternalSessionMessage | null => {
  const createdAt = DateTime.formatIso(DateTime.makeUnsafe(entry.atMs > 0 ? entry.atMs : 0));
  switch (entry.kind) {
    case "message":
      return {
        id: entry.key,
        role: entry.role,
        text: clipMessage(entry.text),
        createdAt,
      };
    case "tool":
      return {
        id: entry.key,
        role: "tool",
        text: toolLine(entry.title, entry.command),
        createdAt,
      };
    case "notice":
      return {
        id: entry.key,
        role: "assistant",
        text: clipMessage(entry.text),
        createdAt,
      };
    case "reasoning":
      return null;
  }
};

const rowsToJsonl = (
  rows: ReadonlyArray<OpenBotDb.OpenBotMessageRow>,
  names: ReadonlyMap<string, string>,
): string => {
  const lines: Array<string> = [];
  for (const row of rows) {
    if (!row.settled) continue;
    for (const entry of OpenBotDb.rowEntries(row, names)) {
      const message = entryToMessage(entry);
      if (message !== null) lines.push(JSON.stringify(message));
    }
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
};

const loadPersistedIndex = async (stateDir: string): Promise<LoadedPersistedIndex> => {
  const empty: LoadedPersistedIndex = {
    sessions: [],
    sourceFingerprints: new Map(),
    existsOnDisk: false,
  };
  try {
    const raw = await NodeFSP.readFile(
      NodePath.join(stateDir, ARCHIVE_DIR_NAME, INDEX_FILE_NAME),
      "utf8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.sessions)) return empty;
    const results: Array<IndexedConversation> = [];
    for (const item of parsed.sessions) {
      if (!isRecord(item) || !isRecord(item.location) || !isRecord(item.info)) continue;
      if (typeof item.path !== "string" || typeof item.threadId !== "string") continue;
      const updatedAtMs =
        typeof item.updatedAtMs === "number" && Number.isFinite(item.updatedAtMs)
          ? item.updatedAtMs
          : 0;
      results.push({
        path: item.path,
        location: {
          sshHost: typeof item.location.sshHost === "string" ? item.location.sshHost : "",
          configDir: typeof item.location.configDir === "string" ? item.location.configDir : "",
        },
        threadId: item.threadId,
        updatedAtMs,
        info: item.info as unknown as ExternalSessionInfo,
      });
    }
    const sourceFingerprints = new Map<string, SourceDbFingerprint>();
    if (isRecord(parsed.sourceFingerprints)) {
      for (const [key, value] of Object.entries(parsed.sourceFingerprints)) {
        const fingerprint = parseSourceFingerprint(value);
        if (fingerprint !== undefined) sourceFingerprints.set(key, fingerprint);
      }
    }
    return { sessions: results, sourceFingerprints, existsOnDisk: true };
  } catch {
    return empty;
  }
};

const savePersistedIndex = async (
  stateDir: string,
  entries: ReadonlyArray<IndexedConversation>,
  sourceFingerprints: ReadonlyMap<string, SourceDbFingerprint>,
): Promise<boolean> => {
  const dir = NodePath.join(stateDir, ARCHIVE_DIR_NAME);
  const target = NodePath.join(dir, INDEX_FILE_NAME);
  const temp = `${target}.${NodeCrypto.randomUUID()}.tmp`;
  const payload: PersistedIndexFile = {
    version: 1,
    ...(sourceFingerprints.size === 0
      ? {}
      : { sourceFingerprints: Object.fromEntries(sourceFingerprints) }),
    sessions: entries.map(({ path, location, threadId, updatedAtMs, info }) => ({
      path,
      location,
      threadId,
      updatedAtMs,
      info,
    })),
  };
  try {
    await NodeFSP.mkdir(dir, { recursive: true });
    await NodeFSP.writeFile(temp, JSON.stringify(payload), "utf8");
    await NodeFSP.rename(temp, target);
    return true;
  } catch {
    await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
    return false;
  }
};

const needsTranscriptExport = async (filePath: string, updatedAtMs: number): Promise<boolean> => {
  try {
    const info = await NodeFSP.stat(filePath);
    if (updatedAtMs <= 0) return false;
    return info.mtimeMs + 1_000 < updatedAtMs;
  } catch {
    return true;
  }
};

const writeTranscriptAtomically = async (
  filePath: string,
  contents: string,
  updatedAtMs: number,
): Promise<void> => {
  const dir = NodePath.dirname(filePath);
  const temp = `${filePath}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.mkdir(dir, { recursive: true });
    await NodeFSP.writeFile(temp, contents, "utf8");
    if (updatedAtMs > 0) {
      const stampSeconds = updatedAtMs / 1000;
      await NodeFSP.utimes(temp, stampSeconds, stampSeconds).catch(() => undefined);
    }
    await NodeFSP.rename(temp, filePath);
  } catch {
    await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
  }
};

/**
 * Creates a read-only `ExternalSessionSource` backed by historical `openbot.db`
 * conversations. Never writes to OpenBot and never polls on a timer.
 */
export const makeOpenBotSource = (options: OpenBotSourceOptions = {}): ExternalSessionSource => {
  const { stateDir } = options;
  const entriesByPath = new Map<string, IndexedConversation>();
  const sourceFingerprints = new Map<string, SourceDbFingerprint>();
  const verifiedExportLocations = new Set<string>();
  let persistedIndexExists = false;
  let lastLoadedAtMs = 0;
  let lastFailedAtMs = 0;
  let exportRunning = false;

  const scheduleTranscriptExport = (
    batches: ReadonlyArray<{
      readonly locKey: string;
      readonly location: OpenBotHost.OpenBotLocation;
      readonly names: ReadonlyMap<string, string>;
      readonly items: ReadonlyArray<IndexedConversation>;
    }>,
  ): void => {
    if (stateDir === undefined || exportRunning || batches.length === 0) return;
    exportRunning = true;
    void (async () => {
      try {
        for (const { locKey, location, names, items } of batches) {
          const stale: Array<IndexedConversation> = [];
          for (const item of items) {
            if (await needsTranscriptExport(item.path, item.updatedAtMs)) stale.push(item);
          }
          for (let offset = 0; offset < stale.length; offset += EXPORT_BATCH_SIZE) {
            const slice = stale.slice(offset, offset + EXPORT_BATCH_SIZE);
            const rowsByThread = await Effect.runPromise(
              OpenBotDb.readMessagesForThreads(
                location,
                slice.map((item) => item.threadId),
              ).pipe(
                Effect.orElseSucceed(
                  () => new Map<string, ReadonlyArray<OpenBotDb.OpenBotMessageRow>>(),
                ),
              ),
            );
            for (const item of slice) {
              const rows = rowsByThread.get(item.threadId);
              if (rows === undefined) continue;
              const jsonl = rowsToJsonl(rows, names);
              await writeTranscriptAtomically(item.path, jsonl, item.updatedAtMs);
            }
          }
          verifiedExportLocations.add(locKey);
        }
      } finally {
        exportRunning = false;
      }
    })();
  };

  const refreshDirectory = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (lastLoadedAtMs > 0 && now - lastLoadedAtMs < DIRECTORY_CACHE_TTL_MS) return;
    if (lastLoadedAtMs === 0 && lastFailedAtMs > 0 && now - lastFailedAtMs < FAILURE_BACKOFF_MS) {
      return;
    }

    // Warm from persisted index first so an offline SSH host still serves historical sessions.
    if (entriesByPath.size === 0 && stateDir !== undefined) {
      const persisted = yield* Effect.promise(() => loadPersistedIndex(stateDir));
      persistedIndexExists = persisted.existsOnDisk;
      for (const [key, fingerprint] of persisted.sourceFingerprints) {
        sourceFingerprints.set(key, fingerprint);
      }
      for (const item of persisted.sessions) entriesByPath.set(item.path, item);
    }

    // Reuse locations already known from index.json so resolveOpenBotLocations avoids parsing
    // the multi-MB openbot-usage-cache-v1.json on every directory refresh.
    const cachedLocations: Array<OpenBotHost.OpenBotLocation> = [];
    const seenCached = new Set<string>();
    for (const item of entriesByPath.values()) {
      const key = OpenBotHost.openBotLocationKey(item.location);
      if (!seenCached.has(key)) {
        seenCached.add(key);
        cachedLocations.push(item.location);
      }
    }

    const locations =
      options.locations !== undefined
        ? options.locations
        : yield* OpenBotHost.resolveOpenBotLocations(
            cachedLocations.length > 0
              ? { cachedLocations }
              : stateDir === undefined
                ? undefined
                : { stateDir },
          );
    if (locations.length === 0) {
      lastLoadedAtMs = now;
      return;
    }

    const exportBatches: Array<{
      readonly locKey: string;
      readonly location: OpenBotHost.OpenBotLocation;
      readonly names: ReadonlyMap<string, string>;
      readonly items: ReadonlyArray<IndexedConversation>;
    }> = [];
    let anySucceeded = false;
    let indexChanged = false;

    for (const location of locations) {
      const locKey = OpenBotHost.openBotLocationKey(location);
      const localFingerprint = location.sshHost
        ? null
        : yield* Effect.promise(() => statLocalDbFingerprint(location));

      // Skip opening SQLite and rewriting index.json when a local archive is unchanged or retired.
      if (!location.sshHost && seenCached.has(locKey)) {
        if (
          sameSourceFingerprint(sourceFingerprints.get(locKey), localFingerprint) ||
          (localFingerprint === null && persistedIndexExists)
        ) {
          anySucceeded = true;
          continue;
        }
      }

      const directory = yield* OpenBotDb.readDirectory(location).pipe(Effect.option);
      if (directory._tag === "None") continue;
      anySucceeded = true;
      const { agents, threads } = directory.value;
      const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
      const names = new Map(agents.map((agent) => [agent.id, agent.name]));
      const origin = location.sshHost ? `OpenBot · ${location.sshHost}` : "Archive";
      const locationItems: Array<IndexedConversation> = [];
      let locationChanged = false;

      for (const thread of threads) {
        if (thread.messageCount <= 0 && !thread.side) continue;
        const agent = agentsById.get(thread.agentId);
        const parsedMs = Date.parse(thread.updatedAt);
        const updatedAtMs = Number.isFinite(parsedMs) ? parsedMs : 0;
        const path = conversationPath(stateDir, location, thread.id);
        const info: ExternalSessionInfo = {
          id: thread.id,
          title: conversationTitle(thread, agent),
          cwd: null,
          model: agentModel(agent),
          origin,
          updatedAtMs,
          busy: false,
          details: sessionDetails(thread.id, {
            messageCount: thread.messageCount,
          }),
        };
        const indexed: IndexedConversation = {
          path,
          location,
          threadId: thread.id,
          updatedAtMs,
          info,
        };
        if (!sameIndexedConversation(entriesByPath.get(path), indexed)) {
          locationChanged = true;
          indexChanged = true;
        }
        entriesByPath.set(path, indexed);
        locationItems.push(indexed);
      }

      if (
        localFingerprint !== null &&
        !sameSourceFingerprint(sourceFingerprints.get(locKey), localFingerprint)
      ) {
        sourceFingerprints.set(locKey, localFingerprint);
        indexChanged = true;
      }

      if (locationItems.length > 0 && (locationChanged || !verifiedExportLocations.has(locKey))) {
        exportBatches.push({ locKey, location, names, items: locationItems });
      }
    }

    if (anySucceeded) {
      lastLoadedAtMs = now;
      if (stateDir !== undefined) {
        if (indexChanged || !persistedIndexExists) {
          const saved = yield* Effect.promise(() =>
            savePersistedIndex(stateDir, [...entriesByPath.values()], sourceFingerprints),
          );
          if (saved) persistedIndexExists = true;
        }
        scheduleTranscriptExport(exportBatches);
      }
    } else {
      lastFailedAtMs = now;
    }
  });

  return {
    driver: OPENBOT_DRIVER,
    // Read-only historical archive: no filesystem watchers, no live polling, no deletion.
    roots: [],
    listsUntilArchived: true,
    sessionPathsFor: () => Effect.succeed([]),
    discover: () =>
      refreshDirectory.pipe(Effect.map(() => [...entriesByPath.keys()] as ReadonlyArray<string>)),
    summarize: (sessionPath) =>
      Effect.sync(() => {
        const entry = entriesByPath.get(sessionPath);
        return entry === undefined ? [] : [entry.info];
      }),
    transcriptPath: (sessionPath) =>
      stateDir !== undefined && entriesByPath.has(sessionPath) ? sessionPath : null,
    readInsights: (summary) => {
      const model = summary.model?.trim();
      const messageCount = summary.details?.messageCount;
      const count =
        typeof messageCount === "number" && Number.isFinite(messageCount) && messageCount >= 0
          ? NonNegativeInt.make(Math.trunc(messageCount))
          : undefined;
      return Effect.succeed(
        (model !== undefined && model.length > 0) || count !== undefined
          ? {
              session: {
                ...(model !== undefined && model.length > 0
                  ? { model: TrimmedNonEmptyString.make(model) }
                  : {}),
                ...(count === undefined ? {} : { messageCount: count }),
              },
            }
          : {},
      );
    },
    createParser: () => ({
      push: (line) => {
        const record = parseJsonObject(line);
        if (record === null) return [];
        const id = asString(record.id);
        const role = asString(record.role);
        const text = asString(record.text);
        const createdAt = asString(record.createdAt);
        if (
          id === null ||
          text === null ||
          createdAt === null ||
          (role !== "user" && role !== "assistant" && role !== "tool")
        ) {
          return [];
        }
        return [{ id, role, text, createdAt }];
      },
    }),
  };
};
