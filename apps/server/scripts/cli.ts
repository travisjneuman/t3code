#!/usr/bin/env node
// Fork add-on(host-releases): fast content-aware web client sync with APFS CoW / hardlink fallback.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node fs constants for COPYFILE_FICLONE / COPYFILE_FICLONE_FORCE.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node fs/promises for CoW/hardlink sync and mtime comparison.
import * as NodeFSP from "node:fs/promises";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DEVELOPMENT_ICON_OVERRIDES } from "../../../scripts/lib/brand-assets.ts";
import { cliAssets } from "../../../scripts/lib/cli-assets.ts";
import { findEsmImportsOfExternalPackages } from "../../../scripts/lib/cli-executable-imports.ts";
import rootPackageJson from "../../../package.json" with { type: "json" };
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  ServerCliBootstrapTooLargeError,
  ServerCliBuildAssetMissingError,
  ServerCliCommandExitError,
  ServerCliDevelopmentIconSourceMissingError,
  ServerCliDevelopmentIconTargetMissingError,
  ServerCliExecutableImportError,
} from "./cliErrors.ts";

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("../../..", import.meta.url))),
);

const runCommand = Effect.fn("runCommand")(function* (command: ChildProcess.StandardCommand) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);
  const exitCode = yield* child.exitCode;

  if (exitCode !== 0) {
    return yield* new ServerCliCommandExitError({
      command: command.command,
      args: command.args.map(String),
      cwd: command.options.cwd,
      exitCode,
    });
  }
});

// Fork add-on(host-releases): content-aware client sync avoiding 163 MB full rewrites on every build.
class ServerCliClientSyncError extends Schema.TaggedError<ServerCliClientSyncError>()(
  "ServerCliClientSyncError",
  { sourceDir: Schema.String, targetDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to sync web client from ${this.sourceDir} to ${this.targetDir}: ${String(this.cause)}`;
  }
}

const CONTENT_HASHED_ASSET_PATTERN = /^assets\/[^/]+-[A-Za-z0-9_-]{8,}(?:\.[^/]+)+$/u;
const CLIENT_SYNC_CONCURRENCY = 32;

async function copyOrLinkClientFile(
  sourcePath: string,
  targetPath: string,
  sourceStat: NodeFS.Stats,
  allowHardlink: boolean,
): Promise<void> {
  if (!allowHardlink) {
    // Icon override targets are overwritten in place later; never share an inode with webDist.
    await NodeFSP.copyFile(sourcePath, targetPath, NodeFS.constants.COPYFILE_FICLONE);
    await NodeFSP.utimes(targetPath, sourceStat.atime, sourceStat.mtime).catch(() => {});
    return;
  }
  try {
    await NodeFSP.copyFile(sourcePath, targetPath, NodeFS.constants.COPYFILE_FICLONE_FORCE);
    await NodeFSP.utimes(targetPath, sourceStat.atime, sourceStat.mtime).catch(() => {});
    return;
  } catch {
    // Reflink/CoW unavailable (ext4, NTFS, cross-device); fall through to hardlink.
  }
  try {
    await NodeFSP.link(sourcePath, targetPath);
    return;
  } catch {
    // Cross-device or unsupported hardlink; fall through to standard copy.
  }
  await NodeFSP.copyFile(sourcePath, targetPath);
  await NodeFSP.utimes(targetPath, sourceStat.atime, sourceStat.mtime).catch(() => {});
}

async function syncClientDirectory(
  sourceRoot: string,
  targetRoot: string,
  path: Path.Path,
  nonHardlinkTargets: ReadonlySet<string>,
): Promise<void> {
  const fileTasks: Array<() => Promise<void>> = [];

  async function walk(sourceDir: string, targetDir: string, relPrefix: string): Promise<void> {
    try {
      const existingTargetStat = await NodeFSP.lstat(targetDir);
      if (!existingTargetStat.isDirectory()) {
        await NodeFSP.rm(targetDir, { recursive: true, force: true });
      }
    } catch {
      // Target directory does not exist yet.
    }
    await NodeFSP.mkdir(targetDir, { recursive: true });

    const sourceEntries = await NodeFSP.readdir(sourceDir, { withFileTypes: true });
    const sourceNames = new Set(sourceEntries.map((entry) => entry.name));

    const targetEntries = await NodeFSP.readdir(targetDir, { withFileTypes: true });
    for (const targetEntry of targetEntries) {
      if (!sourceNames.has(targetEntry.name)) {
        await NodeFSP.rm(path.join(targetDir, targetEntry.name), {
          recursive: true,
          force: true,
        });
      }
    }

    for (const entry of sourceEntries) {
      const sourcePath = path.join(sourceDir, entry.name);
      const targetPath = path.join(targetDir, entry.name);
      const relPosix = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      const sourceStat = await NodeFSP.lstat(sourcePath);

      if (sourceStat.isDirectory()) {
        await walk(sourcePath, targetPath, relPosix);
      } else if (sourceStat.isSymbolicLink()) {
        fileTasks.push(async () => {
          await NodeFSP.rm(targetPath, { recursive: true, force: true });
          const linkTarget = await NodeFSP.readlink(sourcePath);
          await NodeFSP.symlink(linkTarget, targetPath);
        });
      } else if (sourceStat.isFile()) {
        const isIconOverride = nonHardlinkTargets.has(path.resolve(targetPath));
        fileTasks.push(async () => {
          let targetStat: NodeFS.Stats | undefined;
          try {
            targetStat = await NodeFSP.lstat(targetPath);
          } catch {
            targetStat = undefined;
          }
          if (
            !isIconOverride &&
            targetStat !== undefined &&
            targetStat.isFile() &&
            CONTENT_HASHED_ASSET_PATTERN.test(relPosix) &&
            targetStat.size === sourceStat.size &&
            Math.trunc(targetStat.mtimeMs) === Math.trunc(sourceStat.mtimeMs)
          ) {
            return;
          }
          if (targetStat !== undefined) {
            await NodeFSP.rm(targetPath, { recursive: true, force: true });
          }
          await copyOrLinkClientFile(sourcePath, targetPath, sourceStat, !isIconOverride);
        });
      }
    }
  }

  await walk(sourceRoot, targetRoot, "");

  let index = 0;
  const workerCount = Math.min(CLIENT_SYNC_CONCURRENCY, fileTasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (index < fileTasks.length) {
        const task = fileTasks[index]!;
        index += 1;
        await task();
      }
    }),
  );
}

const applyDevelopmentIconOverrides = Effect.fn("applyDevelopmentIconOverrides")(function* (
  repoRoot: string,
  serverDir: string,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  for (const override of DEVELOPMENT_ICON_OVERRIDES) {
    const sourcePath = path.join(repoRoot, override.sourceRelativePath);
    const targetPath = path.join(serverDir, override.targetRelativePath);

    if (!(yield* fs.exists(sourcePath))) {
      return yield* new ServerCliDevelopmentIconSourceMissingError({ sourcePath });
    }
    if (!(yield* fs.exists(targetPath))) {
      return yield* new ServerCliDevelopmentIconTargetMissingError({ targetPath });
    }

    // Fork add-on(host-releases): unlink before copying so overrides can never mutate a hardlink.
    yield* fs.remove(targetPath, { force: true });
    yield* fs.copyFile(sourcePath, targetPath);
  }

  yield* Effect.log("[cli] Applied development icon overrides to dist/client");
});

const buildCmd = Command.make(
  "build",
  {
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = yield* RepoRoot;
      const serverDir = path.join(repoRoot, "apps/server");

      yield* Effect.log("[cli] Running tsdown...");
      yield* runCommand(
        ChildProcess.make(process.execPath, ["--run", "build:bundle"], {
          cwd: serverDir,
          stdout: config.verbose ? "inherit" : "ignore",
          stderr: "inherit",
          shell: false,
        }),
      );

      const webDist = path.join(repoRoot, "apps/web/dist");
      const clientTarget = path.join(serverDir, "dist/client");

      if (yield* fs.exists(webDist)) {
        // Fork add-on(host-releases): sync webDist -> clientTarget with CoW/hardlink and stale cleanup.
        const nonHardlinkTargets = new Set(
          DEVELOPMENT_ICON_OVERRIDES.map((override) =>
            path.resolve(serverDir, override.targetRelativePath),
          ),
        );
        yield* Effect.tryPromise({
          try: () => syncClientDirectory(webDist, clientTarget, path, nonHardlinkTargets),
          catch: (cause) =>
            new ServerCliClientSyncError({
              sourceDir: webDist,
              targetDir: clientTarget,
              cause,
            }),
        });
        yield* applyDevelopmentIconOverrides(repoRoot, serverDir);
        yield* Effect.log("[cli] Bundled web app into dist/client");
      } else {
        yield* Effect.logWarning("[cli] Web dist not found. Skipping client bundle.");
      }
    }),
).pipe(Command.withDescription("Build the server package (tsdown + bundle web client)."));

const buildExeCmd = Command.make(
  "build-exe",
  {
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
    target: Flag.String("target").pipe(
      Flag.withDescription(
        "Cross-build for <platform>-<arch> in nodejs.org naming (for example darwin-x64); defaults to the host.",
      ),
      Flag.optional,
    ),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = yield* RepoRoot;
      const serverDir = path.join(repoRoot, "apps/server");

      yield* Effect.log("[cli] Building single-executable...");
      const target = Option.getOrUndefined(config.target);
      const spawnCommand = yield* resolveSpawnCommand("vp", ["pack"]);
      const cliAssetDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-asset-" });
      const pack = (packMode: "bundle" | "1") =>
        runCommand(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            cwd: serverDir,
            env: {
              ...process.env,
              T3CODE_PACK_EXE: packMode,
              T3CODE_CLI_ASSET_DIR: cliAssetDir,
              T3CODE_PACK_EXE_TARGET: target ?? "",
            },
            stdout: config.verbose ? "inherit" : "ignore",
            stderr: "inherit",
            shell: spawnCommand.shell,
          }),
        );

      yield* pack("bundle");
      yield* pack("1");

      // Executables reject non-builtin imports even when bundling succeeds; inspect the emitted graph.
      const bootstrapPath = path.join(serverDir, "dist-exe/bin.mjs");
      const cliModulePaths = Object.values(cliAssets(cliAssetDir));
      for (const bundlePath of [bootstrapPath, ...cliModulePaths]) {
        const specifiers = findEsmImportsOfExternalPackages(yield* fs.readFileString(bundlePath));
        if (specifiers.length > 0) {
          return yield* new ServerCliExecutableImportError({ bundlePath, specifiers });
        }
      }
      // The service launcher's memory win depends on the CLI staying out of the bootstrap.
      const bootstrapBytes = (yield* fs.stat(bootstrapPath)).size;
      if (bootstrapBytes > 1024 * 1024) {
        return yield* new ServerCliBootstrapTooLargeError({
          bootstrapPath,
          bytes: Number(bootstrapBytes),
        });
      }
      yield* Effect.log(
        "[cli] Built dist-exe/t3 (expects client/, resource-monitor/, and the runtime-external node_modules beside it; scripts/build-cli-archive.ts assembles that tree)",
      );
    }),
).pipe(
  Command.withDescription(
    `Build the server as a Node single-executable. Native builds require Node ${rootPackageJson.engines.node}; explicit cross-target builds need a Node 25.7+ host for --build-sea. Linux ARM64 builds only on a Linux ARM64 host. The binary still resolves native packages from a node_modules tree beside it.`,
  ),
);

/** Publish after the GitHub release exists; the launcher downloads from it. */
const publishCmd = Command.make(
  "publish",
  {
    packagesDir: Flag.String("packages-dir").pipe(
      Flag.withDescription("Output dir of scripts/build-npm-launcher.ts."),
    ),
    tag: Flag.String("tag").pipe(Flag.withDefault("latest")),
    access: Flag.String("access").pipe(Flag.withDefault("public")),
    provenance: Flag.Boolean("provenance").pipe(Flag.withDefault(false)),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
  },
  (config) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const packagesDir = path.resolve(config.packagesDir);
      const launcherTarball = path.join(packagesDir, "t3.tgz");
      if (!(yield* fs.exists(launcherTarball))) {
        return yield* new ServerCliBuildAssetMissingError({ assetPath: launcherTarball });
      }

      const args = ["publish", "--access", config.access, "--tag", config.tag];
      if (config.provenance) args.push("--provenance");
      if (config.dryRun) args.push("--dry-run");
      const spawnCommand = yield* resolveSpawnCommand("npm", [...args, launcherTarball]);
      yield* Effect.log(`[cli] npm ${args.join(" ")} t3.tgz`);
      yield* runCommand(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: packagesDir,
          stdout: config.verbose ? "inherit" : "ignore",
          stderr: "inherit",
          shell: spawnCommand.shell,
        }),
      );
    }),
).pipe(Command.withDescription("Publish the t3 launcher to npm."));

const cli = Command.make("cli").pipe(
  Command.withDescription("T3 server build & publish CLI."),
  Command.withSubcommands([buildCmd, buildExeCmd, publishCmd]),
);

Command.run(cli, { version: "0.0.0" }).pipe(
  Effect.scoped,
  Effect.provide([Logger.layer([Logger.consolePretty()]), NodeServices.layer]),
  NodeRuntime.runMain,
);
