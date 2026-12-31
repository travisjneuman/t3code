/**
 * Fork add-on(core): provider status cache write throttling (serve-efficiency) and
 * Hermes Codex account model enrichment (hermes), extracted from ProviderRegistry.ts.
 */
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { withHermesAccountCodexModels } from "./hermesAccountCodexModels.ts";

const PROVIDER_STATUS_CACHE_REWRITE_INTERVAL_MS = 30 * 60_000;

export { withHermesAccountCodexModels as withHermesCodexModels };

export const providerStatusCacheFingerprint = (provider: ServerProvider): string => {
  const {
    updateState: _updateState,
    checkedAt: _checkedAt,
    usageLimits,
    versionAdvisory,
    ...rest
  } = provider;
  return JSON.stringify({
    ...rest,
    ...(usageLimits === undefined ? {} : { usageLimits: { ...usageLimits, checkedAt: undefined } }),
    ...(versionAdvisory === undefined
      ? {}
      : { versionAdvisory: { ...versionAdvisory, checkedAt: undefined } }),
  });
};

interface StatusCacheThrottle {
  readonly beginWrite: (
    key: ProviderInstanceId,
    provider: ServerProvider,
  ) => Effect.Effect<{ readonly record: () => Effect.Effect<void> } | undefined>;
}

const throttlesByScope = new WeakMap<object, StatusCacheThrottle>();

function makeStatusCacheThrottle(): StatusCacheThrottle {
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
      const pendingWrite = yield* throttle.beginWrite(key, provider);
      if (!pendingWrite) return;
      yield* write.pipe(Effect.tap(pendingWrite.record));
    });
