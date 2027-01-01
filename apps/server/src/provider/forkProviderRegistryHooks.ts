/**
 * Fork add-on(core): provider status cache encoding/throttling (serve-efficiency)
 * and Hermes Codex account model enrichment (hermes) for ProviderRegistry/providerStatusCache.
 */
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { withHermesAccountCodexModels } from "./hermesAccountCodexModels.ts";

const MAX_TRACKED_PROVIDER_INSTANCES = 128;

const encodeProviderStatusCache = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export { withHermesAccountCodexModels as withHermesCodexModels };

/** Require matching instanceId and driver before hydration; filenames alone cannot authorize routing. */
export const resolveForkProviderStatusCachePath = Effect.fnUntraced(function* (input: {
  readonly cacheDir: string;
  readonly instanceId: ProviderInstanceId;
}): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  return path.join(input.cacheDir, `${input.instanceId}.json`);
});

export const writeForkProviderStatusCache = (input: {
  readonly filePath: string;
  readonly provider: ServerProvider;
}) =>
  Effect.suspend(() => {
    const { updateState: _updateState, ...cacheableProvider } = input.provider;
    return writeFileStringAtomically({
      filePath: input.filePath,
      contents: `${encodeProviderStatusCache(cacheableProvider)}\n`,
    });
  });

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
export const throttleStatusCacheWrite = (
  scopeKey: object,
  key: ProviderInstanceId,
  provider: ServerProvider,
) =>
  Effect.fnUntraced(function* <A, E, R>(
    write: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<void, E, R> {
    let throttle = throttlesByScope.get(scopeKey);
    if (throttle === undefined) {
      throttle = makeStatusCacheThrottle();
      throttlesByScope.set(scopeKey, throttle);
    }
    const pendingWrite = throttle.beginWrite(key, provider);
    if (!pendingWrite) return;
    yield* write.pipe(Effect.tap(pendingWrite.record));
  });

export function make(deps: {
  readonly cacheDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly latestToPersist: Map<ProviderInstanceId, ServerProvider>;
}) {
  const persistProvider = Effect.fnUntraced(function* (
    provider: ServerProvider,
  ): Effect.fn.Return<void> {
    const key = provider.instanceId;
    const filePath = yield* resolveForkProviderStatusCachePath({
      cacheDir: deps.cacheDir,
      instanceId: key,
    }).pipe(Effect.provideService(Path.Path, deps.path));
    const {
      workspaceSnapshots: _workspaceSnapshots,
      workspaceRescannedAt: _workspaceRescannedAt,
      ...machineProvider
    } = provider;
    yield* writeForkProviderStatusCache({ filePath, provider: machineProvider }).pipe(
      Effect.provideService(FileSystem.FileSystem, deps.fileSystem),
      Effect.provideService(Path.Path, deps.path),
      throttleStatusCacheWrite(deps.latestToPersist, key, machineProvider),
      Effect.tapError(Effect.logError),
      Effect.ignore,
    );
    // Writes can overlap, so this older one may have just replaced a newer commit's file.
    const latest = deps.latestToPersist.get(key);
    if (latest !== undefined && latest !== provider) yield* persistProvider(latest);
  });

  const makeSyncProvider = <Source, E, R, RE, RR>(
    upsert: (
      providers: ReadonlyArray<ServerProvider>,
      options: { readonly source: Source },
    ) => Effect.Effect<ReadonlyArray<ServerProvider>, E, R>,
    refreshCompatibility: Effect.Effect<void, RE, RR>,
  ) =>
    Effect.fnUntraced(function* (provider: ServerProvider, source: Source) {
      const providers = yield* upsert([provider], { source });
      yield* refreshCompatibility;
      return providers;
    });

  return {
    persistProvider,
    withHermesCodexModels: withHermesAccountCodexModels,
    makeSyncProvider,
  };
}
