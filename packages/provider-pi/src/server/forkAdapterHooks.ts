/**
 * Fork add-on(session-details): live session context breakdown insights for PiAdapter,
 * extracted from adapter.ts to keep upstream diffs minimal.
 *
 * @module provider-pi/forkAdapterHooks
 */
import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  sessionTotalsBreakdown,
  sessionUsageBreakdown,
} from "@t3tools/provider-core/server/sessionInsights";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

/** Reads session usage between turns, falling back to stored context usage when unavailable. */
export function makePiSessionInsights<E>(deps: {
  readonly readSessionStats: () => Effect.Effect<unknown, E>;
  readonly tokenUsageFromStats: (
    stats: unknown,
    fallbackUsedTokens: number | null,
    messageUsage: undefined,
    updatedAt: DateTime.Utc,
  ) => OrchestrationV2ProviderTurnTokenUsage | undefined;
}): ProviderAdapter.ProviderAdapterSessionInsights {
  return {
    contextBreakdown: ({ providerThread }) =>
      DateTime.now.pipe(
        Effect.flatMap((now) =>
          deps.readSessionStats().pipe(
            Effect.map((stats) => deps.tokenUsageFromStats(stats, null, undefined, now)),
            Effect.orElseSucceed(() => undefined),
          ),
        ),
        Effect.map((usage) =>
          usage === undefined
            ? sessionUsageBreakdown(providerThread.contextUsage)
            : sessionTotalsBreakdown(usage),
        ),
      ),
  };
}
