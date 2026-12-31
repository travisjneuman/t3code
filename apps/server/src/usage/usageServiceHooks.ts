/**
 * Fork add-on(serve-efficiency, usage-all-time, openbot): fileCache idle eviction,
 * all-time historical usage discovery/recovery, and read-only OpenBot usage scans,
 * extracted from UsageService.ts to keep upstream diffs minimal.
 *
 * @module usage/usageServiceHooks
 */
import {
  defaultInstanceIdForDriver,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import type { UsageProviderKind, UsageSource } from "@t3tools/contracts/usage";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type {
  ProviderUsageInstance,
  TranscriptUsageFormat,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { openBotUsageReader } from "@t3tools/provider-openbot/server";
import { OpenBotSettings } from "@t3tools/provider-openbot/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";
import type { CachedFile, ScanCache } from "./usageScanCache.ts";
import { readDirectoryVolumeId } from "./usageTranscriptReader.ts";

const FILE_CACHE_IDLE_EVICT_MS = 10 * 60 * 1000;

const driverKindByProvider = new Map<UsageProviderKind, string>(
  BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
    driver.usage?.kind === "transcripts"
      ? [[driver.usage.provider, driver.driverKind] as const]
      : [],
  ),
);
driverKindByProvider.set("grok", "grok");

const decodeOpenBotSettings = Schema.decodeUnknownOption(OpenBotSettings);

export const openBotAwaitPersisted = openBotUsageReader.awaitPersisted;

export interface TranscriptSourceDirectoryEntry {
  readonly dir: string;
  readonly transcriptDirs?: readonly string[];
  readonly fileName?: string;
  readonly refreshing?: true;
}

export interface TranscriptSourceGroup {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly directories: ReadonlyArray<TranscriptSourceDirectoryEntry>;
}

export interface CachedSourceEntry {
  readonly dir: string;
  readonly volumeId: string;
  readonly transcriptDirs?: Readonly<Record<string, string>> | undefined;
}

export interface OpenBotScannedFile {
  readonly path: string;
  readonly records: readonly UsageRecord[];
  readonly malformedRecords: readonly number[];
  readonly cached?: CachedFile;
}

export interface OpenBotScannedDir {
  readonly provider: UsageProviderKind;
  readonly dir: string;
  readonly volumeId: string;
  readonly transcriptDirs?: readonly string[];
  readonly physicalSourceId?: string;
  readonly hostId?: string;
  readonly status?: UsageSource["status"];
  readonly message?: string;
  readonly files: readonly OpenBotScannedFile[] | null;
  readonly walked?: readonly string[];
  readonly refreshing?: true;
}

// Count ALL local sessions from every built-in driver (enabled, disabled, or removed from
// providerInstances) unless usageAccess is explicitly "denied".
export const resolveAllTimeUsageInstances = Effect.fn("UsageService.usageInstances")(function* <
  Config,
>(
  driver: ProviderDriver<Config, unknown, unknown>,
  settings: ServerSettingsValue,
  hostEnvironment: NodeJS.ProcessEnv,
  access: "allowed" | "unasked" = "allowed",
) {
  const entries = Object.entries(settings.providerInstances).filter(
    ([, instance]) => instance.driver === driver.driverKind,
  );
  const defaultId = defaultInstanceIdForDriver(driver.driverKind);
  if (
    driver.metadata.hasDefaultInstance !== false &&
    !Object.hasOwn(settings.providerInstances, defaultId)
  ) {
    entries.push([defaultId, { driver: driver.driverKind }]);
  }
  const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
  return yield* Effect.forEach(
    entries.filter(([, instance]) =>
      access === "allowed" ? instance.usageAccess !== "denied" : false,
    ),
    Effect.fnUntraced(function* ([id, instance]) {
      const instanceConfig: ProviderUsageInstance<Config> = {
        instanceId: ProviderInstanceId.make(id),
        config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
        environment: yield* mergeProviderInstanceEnvironment(instance.environment, hostEnvironment),
        configured: Object.hasOwn(settings.providerInstances, id),
      };
      return instanceConfig;
    }),
  );
});

export function cachedUsageProviders(fileCache: ScanCache): ReadonlySet<UsageProviderKind> {
  const cachedProviders = new Set<UsageProviderKind>();
  for (const entry of fileCache.values()) cachedProviders.add(entry.provider);
  return cachedProviders;
}

// Disabled allowed instances and retained cached history also need pricing.
export function hasAllTimeAllowedUsage(
  settings: ServerSettingsValue,
  fileCache: ScanCache,
): boolean {
  return (
    Object.values(settings.providerInstances).some(
      (instance) => instance.usageAccess === "allowed",
    ) || fileCache.size > 0
  );
}

// Scan all non-denied Grok homes (plus default ~/.grok/sessions) and recover cached transcript
// directories for providers removed from settings.providerInstances unless explicitly denied.
export const withAllTimeTranscriptSources = Effect.fn("UsageService.withAllTimeTranscriptSources")(
  function* (input: {
    readonly sources: ReadonlyArray<TranscriptSourceGroup>;
    readonly settings: ServerSettingsValue;
    readonly hostEnvironment: NodeJS.ProcessEnv;
    readonly fileCache: ScanCache;
    readonly sourceCache: ReadonlyMap<string, CachedSourceEntry>;
    readonly transcriptFormats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>;
    readonly grokFormat: TranscriptUsageFormat<unknown>;
    readonly path: Path.Path;
    readonly isWithinDirectory: (filePath: string, dir: string) => boolean;
  }) {
    const {
      settings,
      hostEnvironment,
      fileCache,
      sourceCache,
      transcriptFormats,
      grokFormat,
      path,
      isWithinDirectory,
    } = input;
    const sources: Array<TranscriptSourceGroup> = [...input.sources];

    const grokInstances = Object.values(settings.providerInstances).filter(
      (instance) => instance.driver === "grok",
    );
    const grokAllDenied =
      grokInstances.length > 0 &&
      grokInstances.every((instance) => instance.usageAccess === "denied");
    const grokHomeEntries = grokAllDenied
      ? []
      : grokInstances.filter((instance) => instance.usageAccess !== "denied");
    const grokDirectories = yield* Effect.forEach(
      grokHomeEntries.length > 0 ? grokHomeEntries : [{ environment: undefined }],
      Effect.fnUntraced(function* (instance) {
        const environment = yield* mergeProviderInstanceEnvironment(
          instance.environment?.filter(({ name }) => name.toUpperCase() === "GROK_HOME"),
          hostEnvironment,
        );
        const home = yield* HostProcess.HomeDirectory;
        return {
          dir: path.resolve(
            expandHomePath(environment.GROK_HOME?.trim() || path.join(home, ".grok"), home),
            "sessions",
          ),
          fileName: "updates.jsonl",
        };
      }),
    );
    sources.push({ provider: "grok", format: grokFormat, directories: grokDirectories });

    const providerDenied = (provider: UsageProviderKind): boolean => {
      const driverKind = driverKindByProvider.get(provider);
      if (driverKind === undefined) return false;
      const instances = Object.values(settings.providerInstances).filter(
        (instance) => instance.driver === driverKind,
      );
      return (
        instances.length > 0 && instances.every((instance) => instance.usageAccess === "denied")
      );
    };
    const cachedPathsByProvider = new Map<UsageProviderKind, Array<string>>();
    for (const [filePath, entry] of fileCache) {
      if (!transcriptFormats.has(entry.provider)) continue;
      const list = cachedPathsByProvider.get(entry.provider);
      if (list === undefined) cachedPathsByProvider.set(entry.provider, [filePath]);
      else list.push(filePath);
    }
    for (const [provider, cachedPaths] of cachedPathsByProvider) {
      if (cachedPaths.length === 0 || providerDenied(provider)) continue;
      const format = transcriptFormats.get(provider);
      if (format === undefined) continue;
      const sourceIndex = sources.findIndex((candidate) => candidate.provider === provider);
      const existingEntry = sourceIndex === -1 ? undefined : sources[sourceIndex];
      const existingRoots = new Set<string>();
      for (const dirEntry of existingEntry?.directories ?? []) {
        existingRoots.add(dirEntry.dir);
        for (const root of dirEntry.transcriptDirs ?? []) existingRoots.add(root);
      }
      const recovered: Array<TranscriptSourceDirectoryEntry> = [];
      const addRecovered = (dir: string, transcriptDirs?: readonly string[]) => {
        if (existingRoots.has(dir)) return;
        existingRoots.add(dir);
        for (const root of transcriptDirs ?? []) existingRoots.add(root);
        recovered.push({
          dir,
          ...(transcriptDirs === undefined ? {} : { transcriptDirs }),
          ...(provider === "grok" ? { fileName: "updates.jsonl" } : {}),
        });
      };
      const prefix = `${provider}\0`;
      for (const [sourceKey, cachedSource] of sourceCache) {
        if (!sourceKey.startsWith(prefix)) continue;
        const originalDir = sourceKey.slice(prefix.length);
        const roots = cachedSource.transcriptDirs
          ? Object.values(cachedSource.transcriptDirs)
          : undefined;
        const checkRoots = roots && roots.length > 0 ? roots : [cachedSource.dir, originalDir];
        if (cachedPaths.some((fp) => checkRoots.some((root) => isWithinDirectory(fp, root)))) {
          addRecovered(originalDir, roots);
        }
      }
      const isCovered = (filePath: string) =>
        [...existingRoots].some((root) => isWithinDirectory(filePath, root));
      if (cachedPaths.some((fp) => !isCovered(fp))) {
        const home = yield* HostProcess.HomeDirectory;
        if (provider === "claude") {
          const claudeHome =
            hostEnvironment.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
          const defaultDir = path.resolve(expandHomePath(claudeHome, home), "projects");
          if (cachedPaths.some((fp) => isWithinDirectory(fp, defaultDir))) {
            addRecovered(defaultDir);
          }
        } else if (provider === "grok") {
          const grokHome = hostEnvironment.GROK_HOME?.trim() || path.join(home, ".grok");
          const defaultDir = path.resolve(expandHomePath(grokHome, home), "sessions");
          if (cachedPaths.some((fp) => isWithinDirectory(fp, defaultDir))) {
            addRecovered(defaultDir);
          }
        }
      }
      for (const filePath of cachedPaths) {
        if (!isCovered(filePath)) addRecovered(path.dirname(filePath));
      }
      if (recovered.length > 0) {
        if (existingEntry === undefined) {
          sources.push({ provider, format, directories: recovered });
        } else {
          sources[sourceIndex] = {
            ...existingEntry,
            directories: [...existingEntry.directories, ...recovered],
          };
        }
      }
    }
    return sources;
  },
);

// Keep reading historical OpenBot usage even when OpenBot is removed as a live driver
// and/or removed from settings.providerInstances (zero polling).
export const scanOpenBotUsage = Effect.fn("UsageService.scanOpenBotUsage")(function* (input: {
  readonly settings: ServerSettingsValue;
  readonly hostEnvironment: NodeJS.ProcessEnv;
  readonly windowStartMs: number;
  readonly retentionCutoffMs: number;
  readonly awaitRefresh: boolean;
  readonly fromMemory: boolean;
  readonly scanReadersCouldReuse: boolean;
  readonly maxStaleMs: number | undefined;
  readonly stateDir: string;
  readonly physicalSourceId: (dir: string) => Effect.Effect<string | undefined>;
}) {
  const instances = yield* Effect.forEach(
    Object.entries(input.settings.providerInstances).filter(
      ([, instance]) => instance.driver === "openbot" && instance.usageAccess !== "denied",
    ),
    Effect.fnUntraced(function* ([id, instance]) {
      const instanceConfig: ProviderUsageInstance<OpenBotSettings> = {
        instanceId: ProviderInstanceId.make(id),
        config: Option.getOrUndefined(decodeOpenBotSettings(instance.config ?? {})),
        environment: yield* mergeProviderInstanceEnvironment(
          instance.environment,
          input.hostEnvironment,
        ),
        configured: true,
      };
      return instanceConfig;
    }),
  );
  const sources = yield* openBotUsageReader.scan({
    instances,
    settings: input.settings,
    windowStartMs: input.windowStartMs,
    retentionCutoffMs: input.retentionCutoffMs,
    awaitRefresh: input.awaitRefresh,
    fromMemory: input.fromMemory,
    ...(input.scanReadersCouldReuse && input.maxStaleMs !== undefined
      ? { maxStaleMs: input.maxStaleMs }
      : {}),
    stateDir: input.stateDir,
  });
  return yield* Effect.forEach(sources, ({ volumeId, ...source }) =>
    Effect.map(
      volumeId === undefined
        ? Effect.all([
            Effect.promise(() => readDirectoryVolumeId(source.dir)),
            input.physicalSourceId(source.dir),
          ])
        : Effect.succeed<[string, string | undefined]>([volumeId, undefined]),
      ([resolved, sourceId]): OpenBotScannedDir => ({
        ...source,
        files: source.files?.map((file) => ({ ...file, malformedRecords: [] })) ?? null,
        provider: "openbot",
        volumeId: resolved,
        ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
      }),
    ),
  );
});

export interface FileCacheIdleEvictDeps {
  readonly serviceScope: Scope.Scope;
  readonly getState: () => {
    readonly scanCacheLoaded: boolean;
    readonly fileCacheSize: number;
    readonly fileCacheVersion: number;
    readonly inflightScansSize: number;
    readonly cacheDirty: boolean;
    readonly summaryCacheDirty: boolean;
    readonly hasPendingPersist: boolean;
  };
  readonly setFileCacheVersion: (version: number) => void;
  readonly flushPendingPersists: Effect.Effect<void>;
  readonly readSummaryFingerprint: Effect.Effect<string | undefined>;
  readonly clearInMemoryFileCache: () => void;
}

// Evict in-memory fileCache after 10 minutes without usage queries/scans, preserving
// fileCacheVersion when reloading an unchanged scan cache from disk.
export const makeFileCacheIdleEvict = Effect.fnUntraced(function* (deps: FileCacheIdleEvictDeps) {
  let fileCacheDiskFingerprint: string | undefined;
  let evictedFileCacheVersion: number | undefined;
  let lastUsageActivityMs = 0;
  let idleEvictFiber: Fiber.Fiber<void> | undefined;
  const scanCacheLoadLock = yield* Semaphore.make(1);

  const guardScanCacheLoad = <E, R>(load: Effect.Effect<void, E, R>) =>
    scanCacheLoadLock.withPermit(
      Effect.suspend(() => (deps.getState().scanCacheLoaded ? Effect.void : load)),
    );

  const finishScanCacheLoad = Effect.fnUntraced(function* (current: boolean) {
    if (
      evictedFileCacheVersion !== undefined &&
      current &&
      !deps.getState().cacheDirty &&
      fileCacheDiskFingerprint !== undefined &&
      fileCacheDiskFingerprint === (yield* deps.readSummaryFingerprint)
    ) {
      deps.setFileCacheVersion(evictedFileCacheVersion);
    }
    evictedFileCacheVersion = undefined;
    fileCacheDiskFingerprint = undefined;
    lastUsageActivityMs = yield* Clock.currentTimeMillis;
  });

  const evictFileCacheIfIdle = Effect.gen(function* () {
    const initial = deps.getState();
    if (!initial.scanCacheLoaded || initial.fileCacheSize === 0 || initial.inflightScansSize > 0) {
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    if (now - lastUsageActivityMs < FILE_CACHE_IDLE_EVICT_MS) return;
    if (initial.cacheDirty || initial.summaryCacheDirty || initial.hasPendingPersist) {
      yield* deps.flushPendingPersists;
    }
    yield* scanCacheLoadLock.withPermit(
      Effect.gen(function* () {
        const current = deps.getState();
        if (
          !current.scanCacheLoaded ||
          current.fileCacheSize === 0 ||
          current.inflightScansSize > 0 ||
          current.cacheDirty
        ) {
          return;
        }
        const checkNow = yield* Clock.currentTimeMillis;
        if (checkNow - lastUsageActivityMs < FILE_CACHE_IDLE_EVICT_MS) return;
        const diskFingerprint = yield* deps.readSummaryFingerprint;
        if (diskFingerprint === undefined) return;
        fileCacheDiskFingerprint = diskFingerprint;
        evictedFileCacheVersion = current.fileCacheVersion;
        deps.clearInMemoryFileCache();
      }),
    );
  }).pipe(Effect.ignoreCause);

  const schedule = Effect.gen(function* () {
    lastUsageActivityMs = yield* Clock.currentTimeMillis;
    const previous = idleEvictFiber;
    idleEvictFiber = undefined;
    if (previous !== undefined) yield* Fiber.interrupt(previous);
    const fiber = yield* Effect.sleep(Duration.millis(FILE_CACHE_IDLE_EVICT_MS)).pipe(
      Effect.andThen(evictFileCacheIfIdle),
      Effect.ensuring(
        Effect.sync(() => {
          if (idleEvictFiber === fiber) idleEvictFiber = undefined;
        }),
      ),
      Effect.forkIn(deps.serviceScope),
    );
    idleEvictFiber = fiber;
  });

  const interrupt = Effect.suspend(() => {
    const idleEvict = idleEvictFiber;
    idleEvictFiber = undefined;
    return idleEvict !== undefined ? Fiber.interrupt(idleEvict) : Effect.void;
  });

  return {
    guardScanCacheLoad,
    finishScanCacheLoad,
    schedule,
    interrupt,
  };
});
