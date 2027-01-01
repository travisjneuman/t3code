/**
 * Fork add-on(serve-efficiency): 4-column turn KV-cache telemetry contracts
 * (`logical_input`, `cache_read`, `cache_write`, `prefix_bust_count`, `auth_route`)
 * and crash-safe Harness Teleport record schemas.
 *
 * @module contracts/forkCacheStats
 */
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProviderTurnId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const TurnCacheAuthRoute = Schema.Literals([
  "subscription",
  "oauth",
  "api_key",
  "gateway",
  "local",
  "unknown",
]);
export type TurnCacheAuthRoute = typeof TurnCacheAuthRoute.Type;

/** One persisted row in `fork_turn_cache_stats`. */
export const ForkTurnCacheStat = Schema.Struct({
  id: Schema.optionalKey(NonNegativeInt),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  providerTurnId: Schema.NullOr(ProviderTurnId),
  logicalInput: NonNegativeInt,
  cacheRead: NonNegativeInt,
  cacheWrite: NonNegativeInt,
  prefixBustCount: NonNegativeInt,
  authRoute: TurnCacheAuthRoute,
  createdAt: IsoDateTime,
});
export type ForkTurnCacheStat = typeof ForkTurnCacheStat.Type;

/** Aggregated KV-cache telemetry across turns or by auth route. */
export const ForkTurnCacheRouteAggregate = Schema.Struct({
  authRoute: TurnCacheAuthRoute,
  turns: NonNegativeInt,
  logicalInput: NonNegativeInt,
  cacheRead: NonNegativeInt,
  cacheWrite: NonNegativeInt,
  prefixBustCount: NonNegativeInt,
  cacheHitRatio: Schema.Number,
});
export type ForkTurnCacheRouteAggregate = typeof ForkTurnCacheRouteAggregate.Type;

export const ForkTurnCacheStatsSummary = Schema.Struct({
  turns: NonNegativeInt,
  logicalInput: NonNegativeInt,
  cacheRead: NonNegativeInt,
  cacheWrite: NonNegativeInt,
  prefixBustCount: NonNegativeInt,
  cacheHitRatio: Schema.Number,
  byAuthRoute: Schema.Array(ForkTurnCacheRouteAggregate),
});
export type ForkTurnCacheStatsSummary = typeof ForkTurnCacheStatsSummary.Type;

export const HarnessTeleportStatus = Schema.Literals([
  "pending",
  "dispatched",
  "resumed",
  "failed",
  "cancelled",
]);
export type HarnessTeleportStatus = typeof HarnessTeleportStatus.Type;

/** One persisted row in `fork_harness_teleports`. */
export const ForkHarnessTeleportRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  threadId: ThreadId,
  targetHarness: TrimmedNonEmptyString,
  packetJson: Schema.String,
  status: HarnessTeleportStatus,
  createdAt: IsoDateTime,
});
export type ForkHarnessTeleportRecord = typeof ForkHarnessTeleportRecord.Type;

/** Computes bounded `[0, 1]` cache hit ratio (`cache_read / logical_input`). */
export function computeTurnCacheHitRatio(logicalInput: number, cacheRead: number): number {
  if (!Number.isFinite(logicalInput) || logicalInput <= 0) return 0;
  if (!Number.isFinite(cacheRead) || cacheRead <= 0) return 0;
  return Math.min(1, Math.max(0, cacheRead / logicalInput));
}

/** Summarizes turn cache stat rows into overall and per-route totals. */
export function summarizeTurnCacheStats(
  rows: ReadonlyArray<
    Pick<
      ForkTurnCacheStat,
      "logicalInput" | "cacheRead" | "cacheWrite" | "prefixBustCount" | "authRoute"
    >
  >,
): ForkTurnCacheStatsSummary {
  let logicalInput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let prefixBustCount = 0;
  const routeBuckets = new Map<
    TurnCacheAuthRoute,
    {
      turns: number;
      logicalInput: number;
      cacheRead: number;
      cacheWrite: number;
      prefixBustCount: number;
    }
  >();

  for (const row of rows) {
    logicalInput += row.logicalInput;
    cacheRead += row.cacheRead;
    cacheWrite += row.cacheWrite;
    prefixBustCount += row.prefixBustCount;
    const bucket = routeBuckets.get(row.authRoute) ?? {
      turns: 0,
      logicalInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      prefixBustCount: 0,
    };
    bucket.turns += 1;
    bucket.logicalInput += row.logicalInput;
    bucket.cacheRead += row.cacheRead;
    bucket.cacheWrite += row.cacheWrite;
    bucket.prefixBustCount += row.prefixBustCount;
    routeBuckets.set(row.authRoute, bucket);
  }

  const byAuthRoute: Array<ForkTurnCacheRouteAggregate> = [...routeBuckets.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([authRoute, bucket]) => ({
      authRoute,
      turns: bucket.turns,
      logicalInput: bucket.logicalInput,
      cacheRead: bucket.cacheRead,
      cacheWrite: bucket.cacheWrite,
      prefixBustCount: bucket.prefixBustCount,
      cacheHitRatio: computeTurnCacheHitRatio(bucket.logicalInput, bucket.cacheRead),
    }));

  return {
    turns: rows.length,
    logicalInput,
    cacheRead,
    cacheWrite,
    prefixBustCount,
    cacheHitRatio: computeTurnCacheHitRatio(logicalInput, cacheRead),
    byAuthRoute,
  };
}
