/**
 * Fork add-on(serve-efficiency): Windows nonpersistent Antigravity launcher probe
 * cache and untraced hot-loop helpers extracted from AntigravityInstallation.ts.
 */
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import * as ModelManifest from "./ModelManifest.ts";
import { makeLocalBinaryProbeCache, type LocalBinaryProbeCache } from "./localBinaryProbe.ts";

const WINDOWS_LAUNCHER_TTL_MS = 330_000;

export interface AntigravityLauncherProbeValue {
  readonly version: string | null;
  readonly supportsAcp: boolean;
  readonly retryable?: boolean;
}

export function makeAntigravityProbeCache<T extends AntigravityLauncherProbeValue>(
  platform: NodeJS.Platform,
  input: {
    readonly probePath: string;
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly toPersisted?: (value: T) => string | null;
    readonly fromPersisted?: (version: string) => T;
    readonly shouldRetry?: (value: T | null) => boolean;
    readonly retryAfterMs?: number;
    readonly launcherTtlMs?: number;
  },
): LocalBinaryProbeCache<T> {
  const inner = makeLocalBinaryProbeCache<T>(input);
  if (platform !== "win32" || input.launcherTtlMs !== undefined) {
    return inner;
  }

  const windowsCache = new Map<
    string,
    { readonly fingerprint: string; readonly value: T; readonly expiresAt: number }
  >();
  let generation = 0;

  return {
    probe: Effect.fnUntraced(function* (probeInput) {
      const cacheKey = probeInput.cacheKey ?? probeInput.executablePath;
      const startGeneration = generation;
      if (!probeInput.persists) {
        const now = yield* Clock.currentTimeMillis;
        const cached = windowsCache.get(cacheKey);
        if (cached?.fingerprint === probeInput.fingerprint && now < cached.expiresAt) {
          return cached.value;
        }
      }
      const value = yield* inner.probe(probeInput);
      if (generation !== startGeneration) {
        return value;
      }
      if (
        !probeInput.persists &&
        value !== null &&
        !value.retryable &&
        value.supportsAcp &&
        value.version !== null
      ) {
        const expiresAt = (yield* Clock.currentTimeMillis) + WINDOWS_LAUNCHER_TTL_MS;
        windowsCache.set(cacheKey, {
          fingerprint: probeInput.fingerprint,
          value,
          expiresAt,
        });
      } else {
        windowsCache.delete(cacheKey);
      }
      return value;
    }),
    clear: () => {
      generation += 1;
      windowsCache.clear();
      inner.clear();
    },
  };
}

export function makeAntigravityInstallationHooks<T extends AntigravityLauncherProbeValue>(input: {
  readonly platform: NodeJS.Platform;
  readonly probePath: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly manifestService: ModelManifest.ModelManifest["Service"];
  readonly driver: ProviderDriverKind;
  readonly toPersisted?: (value: T) => string | null;
  readonly fromPersisted?: (version: string) => T;
  readonly shouldRetry?: (value: T | null) => boolean;
  readonly retryAfterMs?: number;
  readonly launcherTtlMs?: number;
}) {
  const localProbeCache = makeAntigravityProbeCache<T>(input.platform, input);
  const compatibility = Effect.fnUntraced(function* (version: string) {
    return ModelManifest.providerCompatibility(
      yield* input.manifestService.current,
      input.driver,
      version,
    );
  });
  const isWithdrawn = Effect.fnUntraced(function* (version: string) {
    const status = (yield* compatibility(version))?.status;
    return status === "broken" || status === "unsupported";
  });
  const isSymlink = Effect.fnUntraced(function* (filePath: string) {
    return yield* input.fs.readLink(filePath).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });
  return { localProbeCache, compatibility, isWithdrawn, isSymlink };
}
