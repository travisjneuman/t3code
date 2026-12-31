/**
 * Fork add-on(core): provider status cache write throttling (serve-efficiency) and
 * Hermes Codex account model enrichment (hermes), extracted from ProviderRegistry.ts.
 */
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { withHermesAccountCodexModels } from "./hermesAccountCodexModels.ts";
import { providerStatusCacheFingerprint } from "./providerStatusCache.ts";

const PROVIDER_STATUS_CACHE_REWRITE_INTERVAL_MS = 30 * 60_000;

export { withHermesAccountCodexModels as withHermesCodexModels };

export function makeStatusCacheThrottle() {
  const lastPersistedCache = new Map<
    ProviderInstanceId,
    { readonly fingerprint: string; readonly writtenAtMs: number }
  >();

  const beginWrite = Effect.fnUntraced(function* (
    key: ProviderInstanceId,
    provider: ServerProvider,
  ) {
    const fingerprint = providerStatusCacheFingerprint(provider);
    const previousWrite = lastPersistedCache.get(key);
    const nowMs = yield* Clock.currentTimeMillis;
    if (
      previousWrite !== undefined &&
      previousWrite.fingerprint === fingerprint &&
      nowMs - previousWrite.writtenAtMs < PROVIDER_STATUS_CACHE_REWRITE_INTERVAL_MS
    ) {
      return undefined;
    }
    return {
      record: () =>
        Effect.sync(() => {
          lastPersistedCache.set(key, { fingerprint, writtenAtMs: nowMs });
        }),
    };
  });

  return { beginWrite };
}
