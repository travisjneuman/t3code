/**
 * Fork add-on(session-details): live session context breakdown insights for MuseAdapter,
 * extracted from adapter.ts to keep upstream diffs minimal.
 *
 * @module provider-muse/forkAdapterHooks
 */
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { sessionUsageBreakdown } from "@t3tools/provider-core/server/sessionInsights";
import * as Effect from "effect/Effect";

export function makeMuseSessionInsights(
  getThread: () => OrchestrationV2ProviderThread | undefined,
): ProviderAdapter.ProviderAdapterSessionInsights {
  return {
    contextBreakdown: ({ providerThread }) =>
      Effect.sync(() => {
        const current = getThread();
        return sessionUsageBreakdown(
          current?.id === providerThread.id ? current.contextUsage : providerThread.contextUsage,
        );
      }),
  };
}
