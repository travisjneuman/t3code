// oxlint-disable effecttsgo/node-builtin-import -- ProviderUsageReader<OpenBotSettings, never> persists its disk cache without FileSystem/Path requirements.
/**
 * Read-only historical OpenBot usage from openbot.db, persisted to a disk cache under
 * `stateDir` so historical usage survives disable/removal; zero live polling.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type ProviderUsageScanInput,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import type { OpenBotSettings } from "../settings.ts";
import {
  describeLocation,
  localConfigDir,
  OPENBOT_USAGE_CACHE_FILE_NAME,
  openBotLocationKey,
  query,
  resolveOpenBotLocations,
  type OpenBotLocation,
} from "./host.ts";

const PAGE_ROWS = 20_000;
const MAX_PAGES = 10;
const FAILURE_RETRY_MS = 10 * 60 * 1000;
const UNREADABLE = "OpenBot's usage could not be read.";
const NO_USAGE_TABLE = "This OpenBot version does not record token usage.";

interface SourceFileFingerprint {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly walSize?: number;
  readonly walMtimeMs?: number;
}

interface SourceCache {
  readonly location: OpenBotLocation;
  readonly records: Map<string, UsageRecord>;
  /** Highest rowid read; Infinity depth means no read has succeeded yet. */
  afterRowId: number;
  depthMs: number;
  checkedAtMs: number;
  error: string | null;
  sourceFingerprint: SourceFileFingerprint | undefined;
  recordsVersion: number;
  allRecordsCache: ReadonlyArray<UsageRecord> | undefined;
  windowMemo:
    | {
        readonly version: number;
        readonly windowStartMs: number;
        readonly records: ReadonlyArray<UsageRecord>;
      }
    | undefined;
}

interface PersistedSourceEntry {
  readonly location: OpenBotLocation;
  readonly afterRowId: number;
  readonly depthMs: number;
  readonly sourceFingerprint?: SourceFileFingerprint;
  readonly records: ReadonlyArray<UsageRecord>;
}

interface PersistedCacheFile {
  readonly version: 1;
  readonly sources: Readonly<Record<string, PersistedSourceEntry>>;
}

const caches = new Map<string, SourceCache>();
const refreshes = new Map<string, Deferred.Deferred<void>>();
const loadedStateDirs = new Map<string, Promise<void>>();
const persistedStateDirs = new Set<string>();
const pendingPersists = new Map<string, Promise<void>>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === "string" ? value : "");

const parseSourceFingerprint = (value: unknown): SourceFileFingerprint | undefined => {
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

const statLocalSourceFingerprint = async (
  location: OpenBotLocation,
): Promise<SourceFileFingerprint | null> => {
  if (location.sshHost) return null;
  const dbPath = NodePath.join(localConfigDir(location.configDir), "openbot.db");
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
  a: SourceFileFingerprint | undefined,
  b: SourceFileFingerprint | null,
): boolean =>
  a !== undefined &&
  b !== null &&
  a.path === b.path &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.walSize === b.walSize &&
  a.walMtimeMs === b.walMtimeMs;

const sameUsageRecord = (a: UsageRecord | undefined, b: UsageRecord): boolean =>
  a !== undefined &&
  a.timestampMs === b.timestampMs &&
  a.model === b.model &&
  a.sessionId === b.sessionId &&
  a.reportedCostUsd === b.reportedCostUsd &&
  a.speed === b.speed &&
  a.dedupeKey === b.dedupeKey &&
  a.totals.uncachedInputTokens === b.totals.uncachedInputTokens &&
  a.totals.cachedInputTokens === b.totals.cachedInputTokens &&
  a.totals.cacheCreationTokens === b.totals.cacheCreationTokens &&
  a.totals.outputTokens === b.totals.outputTokens &&
  a.totals.reasoningTokens === b.totals.reasoningTokens;

const memoizedRecords = (held: SourceCache, windowStartMs: number): ReadonlyArray<UsageRecord> => {
  if (
    held.windowMemo !== undefined &&
    held.windowMemo.version === held.recordsVersion &&
    held.windowMemo.windowStartMs === windowStartMs
  ) {
    return held.windowMemo.records;
  }
  held.allRecordsCache ??= [...held.records.values()];
  const records =
    windowStartMs <= 0
      ? held.allRecordsCache
      : held.allRecordsCache.filter((record) => record.timestampMs >= windowStartMs);
  held.windowMemo = { version: held.recordsVersion, windowStartMs, records };
  return records;
};

const recordOf = (row: Record<string, unknown>): UsageRecord | null => {
  const agentId = str(row.agent_id);
  const recordId = str(row.record_id);
  const timestampMs = Date.parse(str(row.occurred_at));
  if (!agentId || !recordId || !Number.isFinite(timestampMs)) return null;
  const totals = {
    uncachedInputTokens: tokenCount(row.uncached),
    cachedInputTokens: tokenCount(row.cached),
    cacheCreationTokens: tokenCount(row.cache_creation),
    outputTokens: tokenCount(row.output),
    reasoningTokens: 0,
  };
  const cost = row.cost;
  // Zero or missing means OpenBot had no rate for the model; let shared pricing estimate.
  const reportedCostUsd =
    typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null;
  if (totalTokens(totals) === 0 && reportedCostUsd === null) return null;
  return {
    provider: "openbot",
    timestampMs,
    model: str(row.model).trim() || "unknown",
    sessionId: str(row.session_id),
    totals,
    reportedCostUsd,
    speed: "standard",
    dedupeKey: `openbot:${agentId}:${recordId}`,
  };
};

const isValidUsageRecord = (value: unknown): value is UsageRecord => {
  if (!isRecord(value)) return false;
  if (value.provider !== "openbot") return false;
  if (typeof value.timestampMs !== "number" || !Number.isFinite(value.timestampMs)) return false;
  if (typeof value.model !== "string" || typeof value.sessionId !== "string") return false;
  if (!isRecord(value.totals)) return false;
  return typeof value.dedupeKey === "string" && value.dedupeKey.length > 0;
};

const loadDiskCache = (stateDir: string): Promise<void> => {
  const existing = loadedStateDirs.get(stateDir);
  if (existing !== undefined) return existing;
  const loading = (async () => {
    try {
      const raw = await NodeFSP.readFile(
        NodePath.join(stateDir, OPENBOT_USAGE_CACHE_FILE_NAME),
        "utf8",
      );
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.sources)) return;
      let loadedAny = false;
      for (const [key, entry] of Object.entries(parsed.sources)) {
        if (caches.has(key)) {
          loadedAny = true;
          continue;
        }
        if (!isRecord(entry) || !isRecord(entry.location)) continue;
        const sshHost = typeof entry.location.sshHost === "string" ? entry.location.sshHost : "";
        const configDir =
          typeof entry.location.configDir === "string" ? entry.location.configDir : "";
        const afterRowId =
          typeof entry.afterRowId === "number" && Number.isFinite(entry.afterRowId)
            ? entry.afterRowId
            : 0;
        const depthMs =
          typeof entry.depthMs === "number" && Number.isFinite(entry.depthMs)
            ? entry.depthMs
            : Infinity;
        if (!Array.isArray(entry.records)) continue;
        const records = new Map<string, UsageRecord>();
        for (const record of entry.records) {
          if (isValidUsageRecord(record) && record.dedupeKey !== null) {
            records.set(record.dedupeKey, record);
          }
        }
        caches.set(key, {
          location: { sshHost, configDir },
          records,
          afterRowId,
          depthMs,
          checkedAtMs: 0,
          error: null,
          sourceFingerprint: parseSourceFingerprint(entry.sourceFingerprint),
          recordsVersion: 0,
          allRecordsCache: undefined,
          windowMemo: undefined,
        });
        loadedAny = true;
      }
      if (loadedAny) persistedStateDirs.add(stateDir);
    } catch {
      // Missing or unreadable cache is harmless; next scan will read openbot.db.
    }
  })();
  loadedStateDirs.set(stateDir, loading);
  return loading;
};

const persistDiskCache = (stateDir: string): Promise<void> => {
  const previous = pendingPersists.get(stateDir) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const sources: Record<string, PersistedSourceEntry> = {};
      for (const [key, entry] of caches) {
        if (entry.depthMs === Infinity) continue;
        sources[key] = {
          location: entry.location,
          afterRowId: entry.afterRowId,
          depthMs: entry.depthMs,
          ...(entry.sourceFingerprint === undefined
            ? {}
            : { sourceFingerprint: entry.sourceFingerprint }),
          records: [...entry.records.values()],
        };
      }
      if (Object.keys(sources).length === 0) return;
      const payload: PersistedCacheFile = { version: 1, sources };
      const targetPath = NodePath.join(stateDir, OPENBOT_USAGE_CACHE_FILE_NAME);
      const tempPath = `${targetPath}.${NodeCrypto.randomUUID()}.tmp`;
      try {
        await NodeFSP.mkdir(stateDir, { recursive: true });
        await NodeFSP.writeFile(tempPath, JSON.stringify(payload), "utf8");
        await NodeFSP.rename(tempPath, targetPath);
        persistedStateDirs.add(stateDir);
      } catch {
        await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
      }
    });
  pendingPersists.set(stateDir, next);
  return next;
};

const readRecords = Effect.fn("openBotUsageReader.readRecords")(function* (
  location: OpenBotLocation,
  cache: SourceCache,
  retentionCutoffMs: number,
  stateDir: string | undefined,
) {
  const hasValidDiskCache = stateDir === undefined || persistedStateDirs.has(stateDir);
  const localFingerprint = location.sshHost
    ? null
    : yield* Effect.promise(() => statLocalSourceFingerprint(location));

  // Short-circuit unchanged or retired local archives without opening SQLite or rewriting JSON.
  if (!location.sshHost && cache.depthMs <= retentionCutoffMs && hasValidDiskCache) {
    if (
      sameSourceFingerprint(cache.sourceFingerprint, localFingerprint) ||
      (localFingerprint === null && cache.records.size > 0)
    ) {
      cache.error = null;
      return;
    }
  }

  // A wider window than the cache covers re-reads from the start using a local cursor.
  let cursorRowId = cache.depthMs > retentionCutoffMs ? 0 : cache.afterRowId;
  let mutated = false;
  let recordsMutated = false;
  const since = DateTime.formatIso(DateTime.makeUnsafe(retentionCutoffMs));
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const [head = [], rows = []] = yield* query(location, [
      { sql: "SELECT MAX(rowid) AS last_row_id FROM agent_usage_records" },
      {
        sql: `SELECT rowid AS row_id, agent_id, record_id, session_id, model, occurred_at,
                json_extract(tokens_json, '$.uncachedInput') AS uncached,
                json_extract(tokens_json, '$.cachedInput') AS cached,
                json_extract(tokens_json, '$.cacheCreation') AS cache_creation,
                json_extract(tokens_json, '$.output') AS output,
                estimated_cost_usd AS cost
           FROM agent_usage_records
          WHERE rowid > ? AND occurred_at >= ?
          ORDER BY rowid
          LIMIT ?`,
        params: [cursorRowId, since, PAGE_ROWS],
      },
    ]);
    const lastRowId = Number(head[0]?.last_row_id ?? 0);
    if (cursorRowId > 0 && lastRowId < cursorRowId) {
      // A replaced database restarts rowids; keep existing historical records losslessly.
      cursorRowId = 0;
      cache.afterRowId = 0;
      mutated = true;
      continue;
    }
    for (const row of rows) {
      cursorRowId = Math.max(cursorRowId, Number(row.row_id ?? 0));
      const record = recordOf(row);
      if (record !== null && record.dedupeKey !== null) {
        const existing = cache.records.get(record.dedupeKey);
        if (!sameUsageRecord(existing, record)) {
          cache.records.set(record.dedupeKey, record);
          recordsMutated = true;
          mutated = true;
        }
      }
    }
    if (rows.length < PAGE_ROWS) break;
  }
  if (cursorRowId > cache.afterRowId) {
    cache.afterRowId = cursorRowId;
    mutated = true;
  }
  const nextDepthMs = Math.min(cache.depthMs, retentionCutoffMs);
  if (nextDepthMs !== cache.depthMs) {
    cache.depthMs = nextDepthMs;
    mutated = true;
  }
  if (localFingerprint !== null) {
    cache.sourceFingerprint = localFingerprint;
  }
  if (recordsMutated) {
    cache.recordsVersion += 1;
    cache.allRecordsCache = undefined;
    cache.windowMemo = undefined;
  }
  cache.error = null;
  if (stateDir !== undefined && (mutated || !persistedStateDirs.has(stateDir))) {
    yield* Effect.promise(() => persistDiskCache(stateDir));
  }
});

const startRefresh = (key: string, refresh: Effect.Effect<void>) =>
  // Enroll and fork atomically so interruption cannot strand a registered refresh.
  Effect.uninterruptible(
    Effect.gen(function* () {
      const current = refreshes.get(key);
      if (current !== undefined) return current;
      const done = Deferred.makeUnsafe<void>();
      refreshes.set(key, done);
      // Detached: a departing client must not cancel a read later scans reuse.
      yield* refresh.pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            refreshes.delete(key);
            return Deferred.succeed(done, undefined);
          }),
        ),
        Effect.forkDetach,
      );
      return done;
    }),
  );

const scanSource = Effect.fn("openBotUsageReader.scanSource")(function* (
  key: string,
  location: OpenBotLocation,
  windowStartMs: number,
  retentionCutoffMs: number,
  awaitRefresh: boolean,
  fromMemory: boolean,
  stateDir: string | undefined,
) {
  let cache = caches.get(key);
  if (cache === undefined) {
    cache = {
      location,
      records: new Map(),
      afterRowId: 0,
      depthMs: Infinity,
      checkedAtMs: 0,
      error: null,
      sourceFingerprint: undefined,
      recordsVersion: 0,
      allRecordsCache: undefined,
      windowMemo: undefined,
    };
    caches.set(key, cache);
  }
  const held = cache;
  const nowMs = yield* Clock.currentTimeMillis;
  let refreshing = false;

  // Historical archive reader: zero live polling. Query openbot.db only on explicit refresh,
  // first uncached load, or widened retention window (with backoff on failures).
  const needsLoad =
    held.depthMs === Infinity || (held.error === null && held.depthMs > retentionCutoffMs);
  const retryAllowed = held.checkedAtMs === 0 || nowMs - held.checkedAtMs >= FAILURE_RETRY_MS;
  const shouldQuery = awaitRefresh || (!fromMemory && needsLoad && retryAllowed);

  if (shouldQuery) {
    const refresh = readRecords(location, held, retentionCutoffMs, stateDir).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          held.error = error.message.includes("no such table")
            ? NO_USAGE_TABLE
            : error.message || UNREADABLE;
        }),
      ),
      Effect.ensuring(
        Clock.currentTimeMillis.pipe(
          Effect.map((atMs) => {
            held.checkedAtMs = atMs;
          }),
        ),
      ),
    );
    const done = yield* startRefresh(key, refresh);
    if (awaitRefresh) yield* Deferred.await(done);
    else refreshing = true;
  }

  const dir = describeLocation(location);
  // Over SSH the database is on another machine; it has no local volume to identify it.
  const source = location.sshHost ? { dir, hostId: location.sshHost, volumeId: "" } : { dir };
  if (held.depthMs === Infinity) {
    return (
      refreshing
        ? { ...source, files: [], refreshing: true }
        : { ...source, files: null, message: held.error ?? UNREADABLE }
    ) satisfies ProviderUsageScan;
  }
  return {
    ...source,
    files: [
      {
        path: dir,
        records: memoizedRecords(held, windowStartMs),
      },
    ],
    ...(held.error === null || refreshing
      ? { status: "ok" }
      : { status: "partial", message: held.error }),
    ...(refreshing ? { refreshing: true } : {}),
  } satisfies ProviderUsageScan;
});

export const openBotUsageReader = {
  kind: "scan" as const,
  provider: "openbot" as const,
  // A disabled or removed instance still counts its past usage: read-only archive reads, zero polling.
  readsDisabledInstances: true as const,
  awaitPersisted: (stateDir: string) =>
    Effect.promise(() => pendingPersists.get(stateDir) ?? Promise.resolve()),
  scan: Effect.fn("openBotUsageReader.scan")(function* ({
    instances,
    settings,
    windowStartMs,
    retentionCutoffMs,
    awaitRefresh,
    fromMemory = false,
    stateDir,
  }: ProviderUsageScanInput<OpenBotSettings>) {
    if (stateDir !== undefined) {
      yield* Effect.promise(() => loadDiskCache(stateDir));
    }

    // Collect any configured non-denied instances, persisted cache locations, or fallback host config.
    const cachedLocations: Array<OpenBotLocation> = [];
    for (const entry of caches.values()) cachedLocations.push(entry.location);
    for (const { config, configured } of instances) {
      if (configured && config !== undefined) {
        cachedLocations.push({ sshHost: config.sshHost, configDir: config.configDir });
      }
    }
    // Omit stateDir here: loadDiskCache already loaded cachedLocations from openbot-usage-cache-v1.json,
    // avoiding re-reading and parsing the multi-MB JSON cache on every scan.
    const resolved = yield* resolveOpenBotLocations({
      settings,
      cachedLocations,
    });

    const locations = new Map<string, OpenBotLocation>();
    for (const location of resolved) {
      const key = openBotLocationKey(location);
      if (!locations.has(key)) locations.set(key, location);
    }

    return yield* Effect.forEach(
      locations,
      ([key, location]) =>
        scanSource(
          key,
          location,
          windowStartMs,
          retentionCutoffMs,
          awaitRefresh,
          fromMemory,
          stateDir,
        ),
      { concurrency: "unbounded" },
    );
  }),
} satisfies Extract<ProviderUsageReader<OpenBotSettings, never>, { readonly kind: "scan" }>;
