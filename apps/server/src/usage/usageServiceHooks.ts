/**
 * Fork add-on(serve-efficiency, usage-all-time, openbot): fileCache idle eviction,
 * all-time historical usage discovery/recovery, and read-only OpenBot usage scans,
 * extracted from UsageService.ts to keep upstream diffs minimal.
 *
 * @module usage/usageServiceHooks
 */
import {
  defaultInstanceIdForDriver,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  providerInstanceConfigEnabledFlag,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import type {
  UsageAccessRequest,
  UsageProviderKind,
  UsageReadError,
  UsageSource,
  UsageSummary,
  UsageSummaryInput,
} from "@t3tools/contracts/usage";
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
import type * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import { grokHistoryAccess } from "./forkGrokHistoryUsage.ts";
import { scanCacheBase, type CachedFile, type ScanCache } from "./usageScanCache.ts";
import { SCAN_CACHE_MAX_CHANGES_BYTES } from "./usageScanCacheHooks.ts";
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

// A retired Grok instance with an explicit usage grant stays counted even if disabled.
export function isGrokInstanceEnabled(
  instance: Pick<ProviderInstanceConfig, "enabled" | "config" | "usageAccess">,
): boolean {
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  return (
    instance.enabled !== false &&
    configEnabled !== false &&
    (instance.enabled === true || configEnabled === true || instance.usageAccess === "allowed")
  );
}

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
export const resolveAllTimeUsageInstances = Effect.fnUntraced(function* <Config>(
  driver: ProviderDriver<Config, unknown, unknown>,
  settings: ServerSettingsValue,
  hostEnvironment: NodeJS.ProcessEnv,
  access: "allowed" | "unasked" = "allowed",
) {
  if (access === "unasked") return [];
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
    entries.filter(([, instance]) => instance.usageAccess !== "denied"),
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

// Settled scans whose only "partial" signal comes from parsed malformed transcript lines can
// safely populate summaryCache and persistedSummaries; transient read failures still bypass cache.
export function isSettledUsageSource(
  source: UsageSource,
  rawStatus: UsageSource["status"] | undefined,
): boolean {
  if (source.refreshing === true || source.status === "failed") return false;
  if (source.status === "partial") return rawStatus === undefined || rawStatus === "ok";
  return true;
}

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

// Unified all-time usage instance resolver and pending access-request collector.
export function makeAllTimeUsageResolvers(deps: {
  readonly hostEnvironment: NodeJS.ProcessEnv;
  readonly fileCache: ScanCache;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const usageInstances = <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
    access: "allowed" | "unasked" = "allowed",
  ) => resolveAllTimeUsageInstances(driver, settings, deps.hostEnvironment, access);

  const accessRequests = Effect.fnUntraced(function* (settings: ServerSettingsValue) {
    const requests: Array<UsageAccessRequest> = [];
    const cachedProviders = cachedUsageProviders(deps.fileCache);
    for (const driver of BUILT_IN_USAGE_DRIVERS) {
      const reader = driver.usage;
      if (reader === undefined) continue;
      for (const instance of yield* usageInstances(driver, settings, "unasked")) {
        // A removed default provider with retained cached history stays counted without re-prompting.
        if (!instance.configured && cachedProviders.has(reader.provider)) continue;
        const paths =
          reader.kind === "transcripts"
            ? (yield* reader.directories(instance, { awaitRefresh: false })).flatMap((entry) =>
                entry.refreshing ? [] : (entry.transcriptDirs ?? [entry.dir]),
              )
            : [];
        requests.push({
          instanceId: instance.instanceId,
          driver: driver.driverKind,
          provider: reader.provider,
          paths,
        });
      }
    }
    if (!cachedProviders.has("grok")) {
      requests.push(
        ...(yield* grokHistoryAccess(settings, deps.hostEnvironment, deps.fileSystem, deps.path)),
      );
    }
    return requests;
  });

  return { usageInstances, accessRequests } as const;
}

// Scan all non-denied Grok homes (plus default ~/.grok/sessions) and recover cached transcript
// directories for providers removed from settings.providerInstances unless explicitly denied.
export const withAllTimeTranscriptSources = Effect.fnUntraced(function* (input: {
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
    return instances.length > 0 && instances.every((instance) => instance.usageAccess === "denied");
  };
  // Deduplicate cached transcript paths by parent directory so root coverage checks scale with
  // folder count rather than total cached transcript file count.
  const cachedDirsByProvider = new Map<UsageProviderKind, Set<string>>();
  for (const [filePath, entry] of fileCache) {
    if (!transcriptFormats.has(entry.provider)) continue;
    const dir = path.dirname(filePath);
    const dirs = cachedDirsByProvider.get(entry.provider);
    if (dirs === undefined) cachedDirsByProvider.set(entry.provider, new Set([dir]));
    else dirs.add(dir);
  }
  for (const [provider, cachedDirSet] of cachedDirsByProvider) {
    if (cachedDirSet.size === 0 || providerDenied(provider)) continue;
    const format = transcriptFormats.get(provider);
    if (format === undefined) continue;
    const cachedDirs = [...cachedDirSet];
    const sourceIndex = sources.findIndex((candidate) => candidate.provider === provider);
    const existingEntry = sourceIndex === -1 ? undefined : sources[sourceIndex];
    const existingRoots = new Set<string>();
    const existingRootsList: Array<string> = [];
    const rememberRoot = (root: string) => {
      if (existingRoots.has(root)) return;
      existingRoots.add(root);
      existingRootsList.push(root);
    };
    for (const dirEntry of existingEntry?.directories ?? []) {
      rememberRoot(dirEntry.dir);
      for (const root of dirEntry.transcriptDirs ?? []) rememberRoot(root);
    }
    const recovered: Array<TranscriptSourceDirectoryEntry> = [];
    const addRecovered = (dir: string, transcriptDirs?: readonly string[]) => {
      if (existingRoots.has(dir)) return;
      rememberRoot(dir);
      for (const root of transcriptDirs ?? []) rememberRoot(root);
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
      if (cachedDirs.some((dir) => checkRoots.some((root) => isWithinDirectory(dir, root)))) {
        addRecovered(originalDir, roots);
      }
    }
    const isCovered = (dir: string) =>
      existingRootsList.some((root) => isWithinDirectory(dir, root));
    const uncoveredDirs = cachedDirs.filter((dir) => !isCovered(dir));
    if (uncoveredDirs.length > 0) {
      const home = yield* HostProcess.HomeDirectory;
      if (provider === "claude") {
        const claudeHome = hostEnvironment.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
        const defaultDir = path.resolve(expandHomePath(claudeHome, home), "projects");
        if (uncoveredDirs.some((dir) => isWithinDirectory(dir, defaultDir))) {
          addRecovered(defaultDir);
        }
      } else if (provider === "grok") {
        const grokHome = hostEnvironment.GROK_HOME?.trim() || path.join(home, ".grok");
        const defaultDir = path.resolve(expandHomePath(grokHome, home), "sessions");
        if (uncoveredDirs.some((dir) => isWithinDirectory(dir, defaultDir))) {
          addRecovered(defaultDir);
        }
      }
      for (const dir of uncoveredDirs) {
        if (!isCovered(dir)) addRecovered(dir);
      }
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
});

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

export type FileCacheIdleEvict = Effect.Success<ReturnType<typeof makeFileCacheIdleEvict>>;

export interface ScanCacheLoadHooks {
  readonly loadSnapshotChanges: <E1, R1, E2, R2>(input: {
    readonly snapshotId: string;
    readonly decoded: ScanCache;
    readonly paths: readonly string[];
    readonly changesPath: string;
    readonly statFingerprint: (
      filePath: string,
    ) => Effect.Effect<{ readonly size: number; readonly mtimeMs: number }, E1, R1>;
    readonly readDocument: (filePath: string) => Effect.Effect<unknown, E2, R2>;
  }) => Effect.Effect<
    {
      readonly loaded: ReturnType<typeof scanCacheBase>;
      readonly changes: unknown;
    },
    E1 | E2,
    R1 | R2
  >;
  readonly finishScanCacheLoad: (current: boolean) => Effect.Effect<void>;
}

// Combines idle-eviction cache loading, changes-journal byte tracking, and proactive compaction.
export const makeScanCacheLoader = Effect.fnUntraced(function* <E, R>(
  deps: FileCacheIdleEvictDeps & {
    readonly markDirty: () => void;
    readonly schedulePersist: Effect.Effect<void>;
  },
  load: (hooks: ScanCacheLoadHooks) => Effect.Effect<void, E, R>,
) {
  const fileCacheIdleEvict = yield* makeFileCacheIdleEvict(deps);
  let loadedChangesBytes = 0;
  let loadedChangesReadable = false;

  const hooks: ScanCacheLoadHooks = {
    loadSnapshotChanges: Effect.fnUntraced(function* (input) {
      const changesStat = yield* input.statFingerprint(input.changesPath);
      loadedChangesBytes = changesStat.size;
      // scanCacheBase.changes() already measures all overlaid delta entries from the base snapshot,
      // so pass 0 under the cap to avoid double-counting .changes; keep size only when pre-oversized.
      const initialChangesBytes =
        changesStat.size >= SCAN_CACHE_MAX_CHANGES_BYTES ? changesStat.size : 0;
      const loaded = scanCacheBase(
        input.snapshotId,
        input.decoded,
        [...input.paths],
        undefined,
        initialChangesBytes,
      );
      const changes = yield* input.readDocument(input.changesPath);
      loadedChangesReadable = changes !== null && changes !== "unreadable";
      return { loaded, changes };
    }),
    finishScanCacheLoad: fileCacheIdleEvict.finishScanCacheLoad,
  };

  const ensureScanCacheLoaded = fileCacheIdleEvict.guardScanCacheLoad(
    Effect.gen(function* () {
      loadedChangesBytes = 0;
      loadedChangesReadable = false;
      yield* load(hooks);
      yield* scheduleOversizedChangesCompaction({
        changesBytes: loadedChangesBytes,
        changesReadable: loadedChangesReadable,
        markDirty: deps.markDirty,
        schedulePersist: deps.schedulePersist,
      });
    }),
  );

  return { fileCacheIdleEvict, ensureScanCacheLoaded } as const;
});

// Runs read-only OpenBot historical scan alongside upstream scan readers and appends its group.
export const withOpenBotScan = <ScannedDir, E, R>(
  scans: Effect.Effect<ReadonlyArray<ReadonlyArray<ScannedDir>>, E, R>,
  openBotInput: Parameters<typeof scanOpenBotUsage>[0],
): Effect.Effect<Array<ReadonlyArray<ScannedDir | OpenBotScannedDir>>, E, R> =>
  Effect.all([scans, scanOpenBotUsage(openBotInput)], { concurrency: 2 }).pipe(
    Effect.map(([scanDirs, openBotDirs]) => [...scanDirs, openBotDirs]),
  );

// Untraced readWindow wrapper that refreshes the idle-eviction timer upon completion.
export function makeReadWindow(
  fileCacheIdleEvict: FileCacheIdleEvict,
  scanSummary: (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) => Effect.Effect<
    { readonly summary: UsageSummary; readonly fromMemory: boolean },
    UsageReadError
  >,
) {
  return Effect.fnUntraced(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    return yield* Effect.gen(function* () {
      const { summary, fromMemory } = yield* scanSummary(input, settings, provisional);
      // With nothing marked refreshing the client would keep a saved answer as final.
      return fromMemory && !summary.sources.some((source) => source.refreshing === true)
        ? (yield* scanSummary(input, settings, false)).summary
        : summary;
    }).pipe(Effect.ensuring(fileCacheIdleEvict.schedule));
  });
}

// Wraps UsageService's returned API and scope finalizer for idle eviction and OpenBot persistence.
export const wrapService = Effect.fnUntraced(function* <
  Service extends {
    readonly readSummary: (
      requested: UsageSummaryInput,
    ) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly awaitPersisted: Effect.Effect<void>;
  },
>(
  service: Service,
  deps: {
    readonly fileCacheIdleEvict: FileCacheIdleEvict;
    readonly stateDir: string;
    readonly readerContext: Context.Context<BuiltInUsageReadersEnv>;
  },
) {
  const flushOpenBot =
    openBotAwaitPersisted === undefined
      ? Effect.void
      : openBotAwaitPersisted(deps.stateDir).pipe(Effect.provideContext(deps.readerContext));

  yield* Effect.addFinalizer(() =>
    deps.fileCacheIdleEvict.interrupt.pipe(Effect.andThen(flushOpenBot)),
  );

  return {
    ...service,
    readSummary: (requested: UsageSummaryInput) =>
      deps.fileCacheIdleEvict.schedule.pipe(Effect.andThen(service.readSummary(requested))),
    awaitPersisted: deps.fileCacheIdleEvict.interrupt.pipe(
      Effect.andThen(service.awaitPersisted),
      Effect.andThen(flushOpenBot),
    ),
  } as const;
});

// Proactively compact pre-existing oversized `.changes` journals (>4 MiB) on load so they do not
// linger on disk until a future dirty transcript scan occurs.
export const scheduleOversizedChangesCompaction = Effect.fnUntraced(function* (input: {
  readonly changesBytes: number;
  readonly changesReadable: boolean;
  readonly markDirty: () => void;
  readonly schedulePersist: Effect.Effect<void>;
}) {
  if (!input.changesReadable || input.changesBytes < SCAN_CACHE_MAX_CHANGES_BYTES) return;
  input.markDirty();
  yield* input.schedulePersist;
});
