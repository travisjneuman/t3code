/**
 * Antigravity details-card insights and list models, decoded from conversation
 * databases via the Usage page's cached reader. Fork add-on: session details.
 * @module external-sessions/antigravityInsights
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous basename/relative extraction on decoded file paths.
import * as NodePath from "node:path";

import * as PlatformPath from "@effect/platform-node/NodePath";
import { EMPTY_TOTALS, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../config.ts";
import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  decodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  type AntigravityUsageCache,
} from "../provider/Drivers/antigravityUsageReader.ts";
import {
  addModelUsage,
  addTotals,
  label,
  modelUsageList,
  sessionRecord,
  wholeCount,
} from "./codexInsights.ts";
import type { ExternalSessionModelUsage, ReadSessionInsights } from "./ExternalSessionSource.ts";

// The reader's name for usage whose model it could not decode.
const UNKNOWN_MODEL = "antigravity-unknown";
// Fork add-on(serve-efficiency): 60s cooldown + shared process-level cache to avoid repeated full DB scans.
const REFRESH_COOLDOWN_MS = 60_000;

const decodeCacheJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);

// Fork add-on(serve-efficiency): share decoded DB caches across callers instead of recreating ephemeral maps.
const sharedDirCaches = new Map<string, AntigravityUsageCache>();
const hydratedDirs = new Set<string>();

function isPathWithin(root: string, target: string): boolean {
  const rel = NodePath.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

export interface AntigravityUsage {
  /** Decodes the conversation databases that changed since the last read. */
  readonly refresh: Effect.Effect<void, never, FileSystem.FileSystem>;
  /** Whether a read has looked at this conversation's database. */
  readonly attempted: (id: string) => boolean;
  /** The model the conversation last used, from the last read. */
  readonly model: (id: string) => string | null;
  readonly readInsights: ReadSessionInsights;
}

/** The latest decoded model; usage of an unknown model names none. */
const latestModel = (records: ReadonlyArray<UsageRecord>): string | null => {
  let latest: UsageRecord | null = null;
  for (const record of records) {
    if (record.model === UNKNOWN_MODEL) continue;
    if (latest === null || record.timestampMs >= latest.timestampMs) latest = record;
  }
  return latest === null ? null : label(latest.model);
};

const antigravityRecord = (records: ReadonlyArray<UsageRecord>, stepCount: number | null) => {
  const totals = records.reduce((sum, record) => addTotals(sum, record.totals), EMPTY_TOTALS);
  const used = records.length > 0;
  return sessionRecord({
    model: latestModel(records),
    stepCount,
    apiCallCount: used ? records.length : null,
    inputTokens: used ? totals.uncachedInputTokens : null,
    cacheReadTokens: used ? totals.cachedInputTokens : null,
    cacheWriteTokens: used ? totals.cacheCreationTokens : null,
    outputTokens: used ? totals.outputTokens : null,
    reasoningTokens: used ? totals.reasoningTokens : null,
  });
};

/**
 * Antigravity records no cost, so the card's cost is ExternalSessions'
 * list-price estimate from the per-model totals. Unknown-model usage counts
 * in the tokens but is left out of pricing.
 */
const pricedUsage = (records: ReadonlyArray<UsageRecord>) => {
  const buckets = new Map<string, ExternalSessionModelUsage>();
  for (const record of records) {
    if (record.model !== UNKNOWN_MODEL) {
      addModelUsage(buckets, record.model, record.speed, record.totals);
    }
  }
  return modelUsageList(buckets);
};

/** Shared decode of all Antigravity `conversations/` dirs for the list and details card. */
export const makeAntigravityUsage = (
  conversationsDirs: ReadonlyArray<string>,
): AntigravityUsage => {
  const lastSignatures = new Map<string, string>();
  const byDir = new Map<string, Map<string, Array<UsageRecord>>>();
  let byId = new Map<string, Array<UsageRecord>>();
  const attempted = new Set<string>();
  const refreshLock = Semaphore.makeUnsafe(1);
  let lastRefreshedAtMs = 0;

  // Fork add-on(serve-efficiency): seed cold shared dir caches from the persisted Usage cache on disk once.
  const hydrateDirCache = Effect.fnUntraced(function* (
    conversationsDir: string,
    dirCache: AntigravityUsageCache,
  ) {
    if (hydratedDirs.has(conversationsDir)) return;
    hydratedDirs.add(conversationsDir);
    if (dirCache.databases.size > 0) return;
    const configOption = yield* Effect.serviceOption(ServerConfig);
    if (Option.isNone(configOption)) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const cachePath = NodePath.join(configOption.value.stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
    const document = yield* fileSystem.readFileString(cachePath).pipe(
      Effect.flatMap((raw) => decodeCacheJson(raw)),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (document === null) return;
    const canonicalDir = yield* fileSystem
      .realPath(conversationsDir)
      .pipe(Effect.orElseSucceed(() => conversationsDir));
    for (const [canonical, entry] of decodeAntigravityUsageCache(document)) {
      if (isPathWithin(canonicalDir, canonical) || isPathWithin(conversationsDir, canonical)) {
        dirCache.databases.set(canonical, entry);
      }
    }
  });

  const runRefresh = Effect.gen(function* () {
    let changed = false;
    yield* Effect.forEach(conversationsDirs, (conversationsDir) =>
      Effect.gen(function* () {
        let dirCache = sharedDirCaches.get(conversationsDir);
        if (dirCache === undefined) {
          dirCache = makeAntigravityUsageCache();
          sharedDirCaches.set(conversationsDir, dirCache);
        }
        yield* hydrateDirCache(conversationsDir, dirCache);
        yield* readAntigravityUsage(conversationsDir, 0, dirCache).pipe(
          Effect.withTracerEnabled(false),
          Effect.provide(PlatformPath.layer),
          Effect.map(({ files, errors }) => {
            const signature = dirCache.resolved?.signature;
            if (signature !== undefined && lastSignatures.get(conversationsDir) === signature) {
              return;
            }
            changed = true;
            if (signature !== undefined) lastSignatures.set(conversationsDir, signature);
            const nextDir = new Map<string, Array<UsageRecord>>();
            for (const file of files) {
              attempted.add(NodePath.basename(file.path, ".db"));
              for (const record of file.records) {
                const list = nextDir.get(record.sessionId);
                if (list === undefined) nextDir.set(record.sessionId, [record]);
                else list.push(record);
              }
            }
            // An undecodable database is read again only when it changes, by the card.
            for (const path of errors) attempted.add(NodePath.basename(path, ".db"));
            byDir.set(conversationsDir, nextDir);
          }),
          Effect.ignoreCause,
        );
      }),
    );
    if (!changed) return;
    const merged = new Map<string, Array<UsageRecord>>();
    for (const dirMap of byDir.values()) {
      for (const [id, records] of dirMap) {
        const list = merged.get(id);
        if (list === undefined) merged.set(id, [...records]);
        else list.push(...records);
      }
    }
    byId = merged;
  });

  // Serialize concurrent summarize bursts and re-check the 60s cooldown inside the lock.
  const refresh = refreshLock.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (lastRefreshedAtMs > 0 && now - lastRefreshedAtMs < REFRESH_COOLDOWN_MS) return;
      yield* runRefresh;
      lastRefreshedAtMs = yield* Clock.currentTimeMillis;
    }),
  );

  return {
    refresh,
    attempted: (id) => attempted.has(id),
    model: (id) => latestModel(byId.get(id) ?? []),
    readInsights: Effect.fn("AntigravityInsights.readInsights")(
      function* (summary) {
        const id = summary.details?.sessionId ?? summary.key.replace(/^antigravity:/, "");
        yield* refresh;
        const records = byId.get(id) ?? [];
        const session = antigravityRecord(records, wholeCount(summary.details?.stepCount));
        return {
          ...(Object.keys(session).length === 0 ? {} : { session }),
          ...(records.length === 0 ? {} : { modelUsage: pricedUsage(records) }),
          context: null,
          mcpServers: null,
        };
      },
      Effect.catchCause(() => Effect.succeed({})),
    ),
  };
};
