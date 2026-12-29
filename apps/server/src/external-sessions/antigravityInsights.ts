/**
 * Antigravity details-card insights and list models, decoded from conversation
 * databases via the Usage page's cached reader. Fork add-on: session details.
 * @module external-sessions/antigravityInsights
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous basename extraction on decoded file paths.
import * as NodePath from "node:path";

import * as PlatformPath from "@effect/platform-node/NodePath";
import { EMPTY_TOTALS, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import {
  makeAntigravityUsageCache,
  readAntigravityUsage,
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
// Cooldown to avoid re-walking conversations/ dirs during rapid summarize bursts.
const REFRESH_COOLDOWN_MS = 10_000;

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
  const caches = new Map<string, ReturnType<typeof makeAntigravityUsageCache>>();
  const lastSignatures = new Map<string, string>();
  const byDir = new Map<string, Map<string, Array<UsageRecord>>>();
  let byId = new Map<string, Array<UsageRecord>>();
  const attempted = new Set<string>();
  let lastRefreshedAtMs = 0;

  const runRefresh = Effect.gen(function* () {
    let changed = false;
    yield* Effect.forEach(conversationsDirs, (conversationsDir) => {
      let cache = caches.get(conversationsDir);
      if (cache === undefined) {
        cache = makeAntigravityUsageCache();
        caches.set(conversationsDir, cache);
      }
      const dirCache = cache;
      return readAntigravityUsage(conversationsDir, 0, dirCache).pipe(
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
    });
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

  const refresh = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (lastRefreshedAtMs > 0 && now - lastRefreshedAtMs < REFRESH_COOLDOWN_MS) return;
    yield* runRefresh;
    lastRefreshedAtMs = yield* Clock.currentTimeMillis;
  });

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
