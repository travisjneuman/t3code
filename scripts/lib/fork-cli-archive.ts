/**
 * Fork add-on(host-releases, tjn-fleet): facade consolidating fast CLI archive staging,
 * externals caching, compression, libatomic bypass, and local staged-dir export hooks.
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CliArchiveStageError,
  type CliExternalsCacheHandle,
  exportStagedRuntimeDir,
  populateCliExternalsCache,
  resolveFastCompression,
  stageWebClientFast,
  tryRestoreCliExternalsCache,
  writeFastWindowsZipArchive,
  writeForkBuildSidecar,
} from "./fork-cli-archive-hooks.ts";

export { CliArchiveStageError, tryRestoreCliExternalsCache as tryRestoreExternalsCache };

export const stagedDirOutFlag = Flag.String("staged-dir-out").pipe(
  Flag.withDescription(
    "Move the assembled runtime directory here after packing the archive for direct local staging.",
  ),
  Flag.optional,
);

const MaxCompressionConfig = Config.String("T3CODE_MAX_COMPRESSION").pipe(Config.option);

const isFastCompression = () => resolveFastCompression(MaxCompressionConfig);

const hasPigz = Effect.fn("hasPigz")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .exitCode(ChildProcess.make("pigz", ["--version"], { stdout: "ignore", stderr: "ignore" }))
    .pipe(
      Effect.map((code) => Number(code) === 0),
      Effect.orElseSucceed(() => false),
    );
});

const tryCommand = Effect.fn("tryCommand")(function* (command: ChildProcess.Command) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.isStandardCommand(command)
      ? ChildProcess.make(command.command, command.args, {
          ...command.options,
          stdout: "inherit",
          stderr: "inherit",
        })
      : command,
  );
  return Number(yield* child.exitCode) === 0;
});

export const populateExternalsCache = (
  handle: CliExternalsCacheHandle | undefined,
  stageNodeModules: string,
  platform: string,
) => populateCliExternalsCache({ handle, stageNodeModules, platform });

export const compressLinuxTar = Effect.fn("compressLinuxTar")(function* <E, R>(
  stageRoot: string,
  runCommand: (command: ChildProcess.Command, label: string) => Effect.Effect<void, E, R>,
) {
  const fastCompression = yield* isFastCompression();
  if (fastCompression && (yield* hasPigz())) {
    yield* runCommand(
      ChildProcess.make("pigz", ["-1", "-n", "archive.tar"], { cwd: stageRoot }),
      "pigz",
    );
  } else {
    yield* runCommand(
      ChildProcess.make(
        "gzip",
        fastCompression ? ["-1", "-n", "archive.tar"] : ["-n", "archive.tar"],
        { cwd: stageRoot },
      ),
      "gzip",
    );
  }
});

/** Writes fork-build.json and stages the web client skipping sourcemaps. */
export const stageForkAssets = Effect.fn("stageForkAssets")(function* (input: {
  readonly contentDir: string;
  readonly webClient: string;
  readonly version: string;
  readonly stagedDirOut: Option.Option<string>;
}) {
  const path = yield* Path.Path;
  yield* writeForkBuildSidecar(input.contentDir, undefined, input.version);
  yield* stageWebClientFast(
    input.webClient,
    path.join(input.contentDir, "client"),
    Option.isNone(input.stagedDirOut),
  );
});

/** Fork add-on(tjn-fleet): fleet hosts run against their own libatomic; Arch lacks dpkg/patchelf. */
export const shouldBundleLinuxLibatomic = Effect.fn("shouldBundleLinuxLibatomic")(function* (
  platform: string,
) {
  const isForkBuild = Option.isSome(yield* Config.String("T3CODE_FORK_BUILD").pipe(Config.option));
  return platform === "linux" && !isForkBuild;
});

/** Packs the staged runtime archive with fast compression and exports stagedDirOut when requested. */
export const packArchive = Effect.fn("packArchive")(function* <E1, R1, E2, R2>(input: {
  readonly platform: "mac" | "linux" | "win";
  readonly hostPlatform: string;
  readonly stageRoot: string;
  readonly contentDir: string;
  readonly stem: string;
  readonly archivePath: string;
  readonly stagedDirOut: Option.Option<string>;
  readonly windowsTarPath: () => string;
  readonly writeLinuxCliArchive: (args: {
    readonly stageRoot: string;
    readonly stem: string;
    readonly archivePath: string;
  }) => Effect.Effect<void, E1, R1>;
  readonly runCommand: (
    command: ChildProcess.Command,
    label: string,
  ) => Effect.Effect<void, E2, R2>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fastCompression = yield* isFastCompression();
  if (input.platform === "win" && input.hostPlatform !== "win32") {
    yield* input.runCommand(
      ChildProcess.make(
        "zip",
        [
          ...(fastCompression ? ["-1"] : []),
          "-q",
          "-r",
          "-X",
          path.resolve(input.archivePath),
          input.stem,
        ],
        { cwd: input.stageRoot },
      ),
      "zip",
    );
  } else if (input.platform === "win") {
    yield* writeFastWindowsZipArchive({
      tarPath: input.windowsTarPath(),
      archivePath: input.archivePath,
      stageRoot: input.stageRoot,
      stem: input.stem,
      fastCompression,
      tryCommand,
      runCommand: input.runCommand,
    });
  } else if (input.platform === "linux") {
    yield* input.writeLinuxCliArchive({
      stageRoot: input.stageRoot,
      stem: input.stem,
      archivePath: input.archivePath,
    });
  } else if (fastCompression) {
    const fastOk = yield* tryCommand(
      ChildProcess.make(
        "tar",
        [
          "--options",
          "gzip:compression-level=1",
          "-czf",
          input.archivePath,
          "-C",
          input.stageRoot,
          input.stem,
        ],
        { env: { GZIP: "-1" }, extendEnv: true },
      ),
    );
    if (!fastOk) {
      yield* fs.remove(input.archivePath, { force: true });
      yield* input.runCommand(
        ChildProcess.make("tar", ["-czf", input.archivePath, "-C", input.stageRoot, input.stem], {
          env: { GZIP: "-1" },
          extendEnv: true,
        }),
        "tar (gzip)",
      );
    }
  } else {
    yield* input.runCommand(
      ChildProcess.make("tar", ["-czf", input.archivePath, "-C", input.stageRoot, input.stem]),
      "tar (gzip)",
    );
  }
  const stat = yield* fs.stat(input.archivePath);
  yield* Effect.log(`[cli-archive] Wrote ${input.archivePath} (${String(stat.size)} bytes).`);
  yield* exportStagedRuntimeDir({
    stagedDirOut: input.stagedDirOut,
    stageRoot: input.stageRoot,
    contentDir: input.contentDir,
  });
});
