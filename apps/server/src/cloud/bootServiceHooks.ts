/**
 * Fork add-on(host-releases): release repository validation, HTTPS mirror checks,
 * fixed `runtime/current` syncing, bounded boot-service log rotation, and
 * repository-aware pinned runtime installation extracted from `bootService.ts`.
 *
 * @module cloud/bootServiceHooks
 */
import {
  CLI_RELEASE_REPOSITORY_ENV,
  cliReleaseRepositoryOf,
  cliReleaseRepositoryProblem,
} from "@t3tools/shared/cliRelease";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { releaseMirrorCheckStep, rotateBootServiceLog } from "./bootServiceGuards.ts";
import type { BootService, BootServiceError } from "./bootService.ts";
import { currentRuntimePaths, syncCurrentRuntime } from "./currentRuntime.ts";
import { ensurePinnedRuntimeInstalled as baseEnsurePinnedRuntimeInstalled } from "./pinnedRuntime.ts";

const readReleaseRepositoryOverride = Config.String(CLI_RELEASE_REPOSITORY_ENV).pipe(
  Config.option,
  Effect.orElseSucceed(() => Option.none<string>()),
  Effect.map(Option.getOrUndefined),
);

export const ensurePinnedRuntimeInstalled = Effect.fn(
  "cloud.boot_service.ensure_pinned_runtime_installed",
)(function* (input: Parameters<typeof baseEnsurePinnedRuntimeInstalled>[0]) {
  const repositoryOverride = yield* readReleaseRepositoryOverride;
  const releaseRepository =
    input.releaseRepository ?? cliReleaseRepositoryOf(repositoryOverride, input.releaseBaseUrl);
  return yield* baseEnsurePinnedRuntimeInstalled({
    ...input,
    releaseRepository,
  });
});

export const currentEntryPath = (baseDir: string, platform: NodeJS.Platform): string =>
  currentRuntimePaths(baseDir, platform).entryPath;

export const rotateLog = (fs: FileSystem.FileSystem, logPath: string) =>
  rotateBootServiceLog(fs, logPath);

// The unit runs `runtime/current`, so it must exist before the unit names it; a running service
// keeps its copy and its launcher moves it to the new version on next start.
export const syncCurrentRuntimeIfNeeded = Effect.fnUntraced(function* <EInstall>(input: {
  readonly baseDir: string;
  readonly cliVersion: string;
  readonly platform: NodeJS.Platform;
  readonly fs: FileSystem.FileSystem;
  readonly start: boolean;
  readonly installed: boolean;
  readonly makeInstallError: (cause: unknown) => EInstall;
}) {
  const currentRuntime = currentRuntimePaths(input.baseDir, input.platform);
  const replaceCurrent = input.start || !input.installed;
  if (replaceCurrent || !(yield* input.fs.exists(currentRuntime.sentinelPath))) {
    yield* Effect.tryPromise({
      try: () => syncCurrentRuntime(input.baseDir, input.cliVersion, input.platform),
      catch: input.makeInstallError,
    });
  }
});

export function wrapService(
  service: BootService["Service"],
  deps: {
    readonly baseDir: string;
    readonly platform: NodeJS.Platform;
    readonly fs: FileSystem.FileSystem;
    readonly logPath: string;
    readonly releaseBaseUrl: string | undefined;
    readonly makeCommandError: (step: string) => BootServiceError;
    readonly makeInstallError: (cause: unknown) => BootServiceError;
  },
): BootService["Service"] {
  const currentRuntime = currentRuntimePaths(deps.baseDir, deps.platform);
  const prepareInstallRelease = Effect.fnUntraced(function* () {
    yield* rotateBootServiceLog(deps.fs, deps.logPath);
    const mirrorStep = releaseMirrorCheckStep(deps.releaseBaseUrl);
    if (mirrorStep !== undefined) return yield* deps.makeCommandError(mirrorStep);
    const repositoryOverride = yield* readReleaseRepositoryOverride;
    const repositoryProblem = cliReleaseRepositoryProblem(repositoryOverride, deps.releaseBaseUrl);
    if (repositoryProblem !== undefined) {
      return yield* deps.makeCommandError(`checking the release repository: ${repositoryProblem}`);
    }
  });

  return {
    ...service,
    install: (options) => prepareInstallRelease().pipe(Effect.andThen(service.install(options))),
    status: Effect.zipWith(
      service.status,
      deps.fs.exists(currentRuntime.entryPath).pipe(Effect.mapError(deps.makeInstallError)),
      (currentStatus, currentEntryExists) =>
        currentStatus.installed
          ? { ...currentStatus, current: currentStatus.current && currentEntryExists }
          : currentStatus,
    ),
  };
}

export const BootServiceHooks = {
  currentEntryPath,
  rotateLog,
  syncCurrentRuntimeIfNeeded,
  wrapService,
} as const;
