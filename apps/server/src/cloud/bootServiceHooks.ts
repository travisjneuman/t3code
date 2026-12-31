/**
 * Fork add-on(host-releases): release repository validation, HTTPS mirror checks,
 * fixed `runtime/current` syncing, and bounded boot-service log rotation, extracted
 * from bootService.ts to keep upstream diffs minimal.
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
import { currentRuntimePaths, syncCurrentRuntime } from "./currentRuntime.ts";

export interface BootServiceHooksDeps<ECommand, EInstall> {
  readonly baseDir: string;
  readonly cliVersion: string;
  readonly platform: NodeJS.Platform;
  readonly fs: FileSystem.FileSystem;
  readonly logPath: string;
  readonly releaseBaseUrl: string | undefined;
  readonly makeCommandError: (step: string) => ECommand;
  readonly makeInstallError: (cause: unknown) => EInstall;
}

export const make = Effect.fnUntraced(function* <ECommand, EInstall>(
  deps: BootServiceHooksDeps<ECommand, EInstall>,
) {
  const {
    baseDir,
    cliVersion,
    platform,
    fs,
    logPath,
    releaseBaseUrl,
    makeCommandError,
    makeInstallError,
  } = deps;
  const releaseRepositoryOverride = Option.getOrUndefined(
    yield* Config.String(CLI_RELEASE_REPOSITORY_ENV).pipe(Config.option),
  );
  const currentRuntime = currentRuntimePaths(baseDir, platform);
  const rotateLog = rotateBootServiceLog(fs, logPath);

  const prepareInstallRelease = Effect.fnUntraced(function* () {
    yield* rotateLog;
    const mirrorStep = releaseMirrorCheckStep(releaseBaseUrl);
    if (mirrorStep !== undefined) return yield* Effect.fail(makeCommandError(mirrorStep));
    const repositoryProblem = cliReleaseRepositoryProblem(
      releaseRepositoryOverride,
      releaseBaseUrl,
    );
    if (repositoryProblem !== undefined) {
      return yield* Effect.fail(
        makeCommandError(`checking the release repository: ${repositoryProblem}`),
      );
    }
    return cliReleaseRepositoryOf(releaseRepositoryOverride, releaseBaseUrl);
  });

  // The unit runs `runtime/current`, so it must exist before the unit names it; a running service
  // keeps its copy and its launcher moves it to the new version on next start.
  const syncCurrentRuntimeIfNeeded = Effect.fnUntraced(function* (input: {
    readonly start: boolean;
    readonly installed: boolean;
  }) {
    const replaceCurrent = input.start || !input.installed;
    if (replaceCurrent || !(yield* fs.exists(currentRuntime.sentinelPath))) {
      yield* Effect.tryPromise({
        try: () => syncCurrentRuntime(baseDir, cliVersion, platform),
        catch: makeInstallError,
      });
    }
  });

  const currentEntryExists = fs.exists(currentRuntime.entryPath);

  return {
    currentEntryPath: currentRuntime.entryPath,
    rotateLog,
    prepareInstallRelease,
    syncCurrentRuntimeIfNeeded,
    currentEntryExists,
  };
});
