/**
 * Fork add-on(core): provider status cache write throttling (serve-efficiency) and
 * Hermes Codex account model enrichment (hermes), extracted from ProviderRegistry.ts.
 */
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";

import { withHermesAccountCodexModels } from "./hermesAccountCodexModels.ts";

const MAX_TRACKED_PROVIDER_INSTANCES = 128;

export { withHermesAccountCodexModels as withHermesCodexModels };

// Excludes volatile or non-hydrated fields so identical periodic polls skip atomic disk writes.
export const providerStatusCacheFingerprint = (provider: ServerProvider): string => {
  const {
    updateState: _updateState,
    checkedAt: _checkedAt,
    usageLimits: _usageLimits,
    versionAdvisory: _versionAdvisory,
    compatibilityAdvisory: _compatibilityAdvisory,
    workspaceSnapshots: _workspaceSnapshots,
    workspaceRescannedAt: _workspaceRescannedAt,
    ...durable
  } = provider;
  return JSON.stringify(durable);
};

interface StatusCacheThrottle {
  readonly beginWrite: (
    key: ProviderInstanceId,
    provider: ServerProvider,
  ) => { readonly record: () => Effect.Effect<void> } | undefined;
}

const throttlesByScope = new WeakMap<object, StatusCacheThrottle>();

function makeStatusCacheThrottle(): StatusCacheThrottle {
  const lastPersistedCache = new Map<ProviderInstanceId, string>();

  const beginWrite = (key: ProviderInstanceId, provider: ServerProvider) => {
    const fingerprint = providerStatusCacheFingerprint(provider);
    if (lastPersistedCache.get(key) === fingerprint) {
      return undefined;
    }
    return {
      record: () =>
        Effect.sync(() => {
          lastPersistedCache.delete(key);
          lastPersistedCache.set(key, fingerprint);
          if (lastPersistedCache.size > MAX_TRACKED_PROVIDER_INSTANCES) {
            const oldestKey = lastPersistedCache.keys().next().value;
            if (oldestKey !== undefined) lastPersistedCache.delete(oldestKey);
          }
        }),
    };
  };

  return { beginWrite };
}

/** Throttles repeated identical provider status cache writes per registry scope (`latestToPersist`). */
export const throttleStatusCacheWrite =
  (scopeKey: object, key: ProviderInstanceId, provider: ServerProvider) =>
  <A, E, R>(write: Effect.Effect<A, E, R>): Effect.Effect<void, E, R> =>
    Effect.gen(function* () {
      let throttle = throttlesByScope.get(scopeKey);
      if (throttle === undefined) {
        throttle = makeStatusCacheThrottle();
        throttlesByScope.set(scopeKey, throttle);
      }
      const pendingWrite = throttle.beginWrite(key, provider);
      if (!pendingWrite) return;
      yield* write.pipe(Effect.tap(pendingWrite.record));
    });
