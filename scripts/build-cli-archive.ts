#!/usr/bin/env node
/** Runtime archives must run without host Node, npm, or compilers. */
// Fork add-on(host-releases): fast filesystem copy/hardlink and persistent externals cache.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node crypto/fs/os APIs for hardlink/CoW staging and cache hashing.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node fs constants for COPYFILE_FICLONE_FORCE.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node fs/promises for hardlink/CoW tree copies and atomic cache rename.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import rootPackageJson from "../package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };

import {
  assertStagedPathWithinStageDir,
  createStagePatchedDependencies,
  createStageWorkspaceConfig,
  pruneCursorSdkBuilds,
  pruneOnnxBindings,
  resolveFffNativeDependencies,
  STAGE_INSTALL_ARGS,
  wslRuntimeArchiveStem,
} from "./build-desktop-artifact.ts";
import { assertLinuxArm64PageCompatibility } from "./lib/linux-arm64-sea.ts";
import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { signWithJsign } from "./lib/windows-jsign.ts";
import { windowsSystemTar } from "./lib/windows-tar.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";

const BuildPlatform = Schema.Literals(["mac", "linux", "win"]);
const BuildArch = Schema.Literals(["arm64", "x64"]);
type BuildPlatform = typeof BuildPlatform.Type;
type BuildArch = typeof BuildArch.Type;

const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
const decodeWorkspaceConfig = Schema.decodeEffect(fromYaml(WorkspaceConfig));
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const StageWorkspaceConfig = Schema.Struct({
  enableGlobalVirtualStore: Schema.optional(Schema.Boolean),
  supportedArchitectures: Schema.Struct({
    os: Schema.Array(Schema.String),
    cpu: Schema.Array(Schema.String),
    libc: Schema.optional(Schema.Array(Schema.String)),
  }),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  nodeLinker: Schema.optional(Schema.Literals(["hoisted"])),
});
const encodeStageWorkspaceConfig = Schema.encodeEffect(fromYaml(StageWorkspaceConfig));

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

export class CliArchiveLinuxArm64PageError extends Schema.TaggedError<CliArchiveLinuxArm64PageError>()(
  "CliArchiveLinuxArm64PageError",
  { executablePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.executablePath} is not page-compatible with Linux arm64.`;
  }
}

export class CliArchiveCommandFailedError extends Schema.TaggedError<CliArchiveCommandFailedError>()(
  "CliArchiveCommandFailedError",
  { command: Schema.String, exitCode: Schema.Int },
) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}.`;
  }
}

export class CliArchiveInputMissingError extends Schema.TaggedError<CliArchiveInputMissingError>()(
  "CliArchiveInputMissingError",
  { inputPath: Schema.String, hint: Schema.String },
) {
  override get message(): string {
    return `Missing ${this.inputPath}. ${this.hint}`;
  }
}

// Fork add-on(host-releases): fast staging & externals cache errors and filesystem helpers.
export class CliArchiveStageError extends Schema.TaggedError<CliArchiveStageError>()(
  "CliArchiveStageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `CLI archive staging failed during ${this.operation}: ${String(this.cause)}`;
  }
}

const STAGE_COPY_CONCURRENCY = 32;
const CLI_EXTERNALS_CACHE_KEEP_COUNT = 2;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (index < items.length) {
        const current = items[index]!;
        index += 1;
        await worker(current);
      }
    }),
  );
}

const REFLINK_UNSUPPORTED_ERRNOS: ReadonlySet<string> = new Set([
  // Fork add-on(host-releases)
  "ENOSYS", // Fork add-on(host-releases)
  "ENOTSUP", // Fork add-on(host-releases)
  "EOPNOTSUPP", // Fork add-on(host-releases)
  "EINVAL", // Fork add-on(host-releases)
  "EXDEV", // Fork add-on(host-releases)
]); // Fork add-on(host-releases)
// oxlint-disable-next-line t3code/no-global-process-runtime -- Skip failing FICLONE syscalls on Windows NTFS. // Fork add-on(host-releases)
let reflinkSupported = process.platform !== "win32"; // Fork add-on(host-releases)

async function copyFileFast(
  sourcePath: string,
  targetPath: string,
  allowHardlink: boolean,
): Promise<void> {
  if (reflinkSupported) {
    // Fork add-on(host-releases)
    try {
      await NodeFSP.copyFile(sourcePath, targetPath, NodeFS.constants.COPYFILE_FICLONE_FORCE);
      return;
    } catch (error) {
      // Fork add-on(host-releases)
      const code = (error as NodeJS.ErrnoException).code; // Fork add-on(host-releases)
      if (code !== undefined && REFLINK_UNSUPPORTED_ERRNOS.has(code)) {
        // Fork add-on(host-releases)
        reflinkSupported = false; // Fork add-on(host-releases)
      } // Fork add-on(host-releases)
      // Reflink/CoW is unsupported on ext4, NTFS, or across filesystems; fall through.
    }
  } // Fork add-on(host-releases)
  if (allowHardlink) {
    try {
      await NodeFSP.link(sourcePath, targetPath);
      return;
    } catch {
      // Cross-device or unsupported hardlink; fall through to standard copy.
    }
  }
  await NodeFSP.copyFile(sourcePath, targetPath);
}

function isMacSignableFileName(name: string): boolean {
  return (
    name.endsWith(".node") ||
    name.endsWith(".dylib") ||
    name === "spawn-helper" ||
    name === "t3-resource-monitor"
  );
}

async function copyTreeFast(
  sourceRoot: string,
  targetRoot: string,
  path: Path.Path,
  options?: {
    readonly skipEntry?: (name: string) => boolean;
    readonly allowHardlinkForFile?: (name: string) => boolean;
  },
): Promise<void> {
  const dirsToCreate: string[] = [targetRoot];
  const filesToCopy: Array<{
    readonly sourcePath: string;
    readonly targetPath: string;
    readonly allowHardlink: boolean;
  }> = [];
  const symlinksToCreate: Array<{ readonly sourcePath: string; readonly targetPath: string }> = [];

  const pending: Array<{ readonly src: string; readonly dst: string }> = [
    { src: sourceRoot, dst: targetRoot },
  ];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = await NodeFSP.readdir(current.src, { withFileTypes: true });
    for (const entry of entries) {
      if (options?.skipEntry?.(entry.name)) continue;
      const sourcePath = path.join(current.src, entry.name);
      const targetPath = path.join(current.dst, entry.name);
      if (entry.isDirectory()) {
        dirsToCreate.push(targetPath);
        pending.push({ src: sourcePath, dst: targetPath });
      } else if (entry.isSymbolicLink()) {
        symlinksToCreate.push({ sourcePath, targetPath });
      } else if (entry.isFile()) {
        filesToCopy.push({
          sourcePath,
          targetPath,
          allowHardlink: options?.allowHardlinkForFile?.(entry.name) ?? true,
        });
      } else {
        const stat = await NodeFSP.lstat(sourcePath);
        if (stat.isDirectory()) {
          dirsToCreate.push(targetPath);
          pending.push({ src: sourcePath, dst: targetPath });
        } else if (stat.isSymbolicLink()) {
          symlinksToCreate.push({ sourcePath, targetPath });
        } else if (stat.isFile()) {
          filesToCopy.push({
            sourcePath,
            targetPath,
            allowHardlink: options?.allowHardlinkForFile?.(entry.name) ?? true,
          });
        }
      }
    }
  }

  for (const dirPath of dirsToCreate) {
    await NodeFSP.mkdir(dirPath, { recursive: true });
  }
  await runWithConcurrency(
    filesToCopy,
    STAGE_COPY_CONCURRENCY,
    ({ sourcePath, targetPath, allowHardlink }) =>
      copyFileFast(sourcePath, targetPath, allowHardlink),
  );
  for (const { sourcePath, targetPath } of symlinksToCreate) {
    const linkTarget = await NodeFSP.readlink(sourcePath);
    try {
      await NodeFSP.symlink(linkTarget, targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") {
        await NodeFSP.symlink(
          path.resolve(path.dirname(targetPath), linkTarget),
          targetPath,
          "junction",
        );
      } else {
        throw error;
      }
    }
  }
}

async function moveOrCopyStagedDir(
  contentDir: string,
  stagedDirOut: string,
  path: Path.Path,
): Promise<void> {
  await NodeFSP.mkdir(path.dirname(stagedDirOut), { recursive: true });
  try {
    await NodeFSP.rename(contentDir, stagedDirOut);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
      throw error;
    }
  }
  try {
    await copyTreeFast(contentDir, stagedDirOut, path, {
      allowHardlinkForFile: () => false,
    });
  } catch (error) {
    await NodeFSP.rm(stagedDirOut, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function evictOldCliExternalsCaches(
  cacheBaseDir: string,
  prefix: string,
  path: Path.Path,
  keepCount = CLI_EXTERNALS_CACHE_KEEP_COUNT,
): Promise<void> {
  let entries: string[];
  try {
    entries = await NodeFSP.readdir(cacheBaseDir);
  } catch {
    return;
  }
  const matching: Array<{ readonly dirPath: string; readonly mtimeMs: number }> = [];
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const dirPath = path.join(cacheBaseDir, name);
    try {
      const stat = await NodeFSP.lstat(dirPath);
      if (stat.isDirectory()) {
        matching.push({ dirPath, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // Ignore races with concurrent cleanups.
    }
  }
  matching.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const stale of matching.slice(keepCount)) {
    await NodeFSP.rm(stale.dirPath, { recursive: true, force: true }).catch(() => {});
  }
}

export function cliArchivePlatformKey(platform: BuildPlatform, arch: BuildArch): string {
  const nodePlatform = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  return `${nodePlatform}-${arch}`;
}

export function cliArchiveStem(version: string, platform: BuildPlatform, arch: BuildArch): string {
  return `t3-${version}-${cliArchivePlatformKey(platform, arch)}`;
}

export function cliArchiveFileName(version: string, platform: BuildPlatform, arch: BuildArch) {
  // Minimal hosts may lack xz, but tar and Node zlib handle gzip without it.
  return `${cliArchiveStem(version, platform, arch)}.${platform === "win" ? "zip" : "tar.gz"}`;
}

const runCommand = Effect.fn("runCommand")(function* (
  command: ChildProcess.Command,
  label: string,
) {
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
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new CliArchiveCommandFailedError({ command: label, exitCode });
  }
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

const requireInput = Effect.fn("requireInput")(function* (inputPath: string, hint: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(inputPath))) {
    return yield* new CliArchiveInputMissingError({ inputPath, hint });
  }
});

/** Installed runtimes cannot rely on pnpm's store layout surviving archival. */
const stageRuntimeExternals = Effect.fn("stageRuntimeExternals")(function* (input: {
  readonly repoRoot: string;
  readonly stageDir: string;
  readonly platform: BuildPlatform;
  readonly arch: BuildArch;
  readonly version: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspace = yield* decodeWorkspaceConfig(
    yield* fs.readFileString(path.join(input.repoRoot, "pnpm-workspace.yaml")),
  );
  const catalog = workspace.catalog ?? {};
  const serverDependencies = resolveCatalogDependencies(
    serverPackageJson.dependencies,
    catalog,
    "apps/server",
  );
  const fffNodeVersion = serverDependencies["@ff-labs/fff-node"];
  if (fffNodeVersion === undefined) {
    return yield* new CliArchiveInputMissingError({
      inputPath: "apps/server/package.json#dependencies['@ff-labs/fff-node']",
      hint: "The archive stages fff's platform binary from this version.",
    });
  }
  const dependencies = {
    ...selectCliRuntimeExternalDependencies(serverDependencies),
    ...resolveFffNativeDependencies(input.platform, input.arch, fffNodeVersion),
  };
  const patchedDependencies = createStagePatchedDependencies(
    workspace.patchedDependencies ?? {},
    dependencies,
  );
  const resolvedOverrides = resolveCatalogDependencies(
    workspace.overrides ?? {},
    catalog,
    "apps/server",
  );

  // Fork add-on(host-releases): cache the installed and pruned runtime externals tree under
  // ~/.cache/t3code-build/cli-externals/<platform>-<arch>-<hash16>/node_modules (never under /tmp).
  const externalsCacheEnabled =
    (yield* Config.String("T3CODE_CLI_EXTERNALS_CACHE").pipe(Config.withDefault(""))) !== "0";
  const patchFileHashes: Record<string, string> = {};
  for (const [pkg, patchRelPath] of Object.entries(patchedDependencies).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    const patchBytes = yield* fs.readFile(path.resolve(input.repoRoot, patchRelPath));
    patchFileHashes[pkg] = NodeCrypto.createHash("sha256").update(patchBytes).digest("hex");
  }
  const cacheHash16 = NodeCrypto.createHash("sha256")
    .update(
      canonicalJson({
        platform: input.platform,
        arch: input.arch,
        packageManager: rootPackageJson.packageManager,
        dependencies,
        allowBuilds: workspace.allowBuilds ?? {},
        patchedDependencies,
        overrides: resolvedOverrides,
        patchFileHashes,
      }),
    )
    .digest("hex")
    .slice(0, 16);
  const cacheBaseDir = path.join(NodeOS.homedir(), ".cache", "t3code-build", "cli-externals");
  const cachePrefix = `${input.platform}-${input.arch}-`;
  const cacheEntryDir = path.join(cacheBaseDir, `${cachePrefix}${cacheHash16}`);
  const cachedNodeModules = path.join(cacheEntryDir, "node_modules");
  const stageNodeModules = path.join(input.stageDir, "node_modules");

  if (externalsCacheEnabled) {
    const cacheHit = yield* Effect.tryPromise({
      try: async () => {
        try {
          return (await NodeFSP.lstat(cachedNodeModules)).isDirectory();
        } catch {
          return false;
        }
      },
      catch: (cause) => new CliArchiveStageError({ operation: "check cli-externals cache", cause }),
    });
    if (cacheHit) {
      yield* Effect.log(
        `[cli-archive] Reusing cached runtime externals (${cachePrefix}${cacheHash16}).`,
      );
      yield* Effect.tryPromise({
        try: () =>
          copyTreeFast(cachedNodeModules, stageNodeModules, path, {
            // macOS codesign --force modifies Mach-O binaries in place; avoid hardlinking signable files.
            allowHardlinkForFile: (name) =>
              !(input.platform === "mac" && isMacSignableFileName(name)),
          }),
        catch: (cause) =>
          new CliArchiveStageError({ operation: "copy cached runtime externals", cause }),
      });
      const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      yield* Effect.tryPromise({
        try: async () => {
          await NodeFSP.utimes(cacheEntryDir, nowSec, nowSec).catch(() => {});
          await evictOldCliExternalsCaches(cacheBaseDir, cachePrefix, path);
        },
        catch: (cause) =>
          new CliArchiveStageError({ operation: "touch cli-externals cache", cause }),
      }).pipe(Effect.ignore);
      return;
    }
  }

  yield* fs.writeFileString(
    path.join(input.stageDir, "package.json"),
    `${yield* encodeJsonString({
      name: "t3-runtime",
      version: input.version,
      private: true,
      packageManager: rootPackageJson.packageManager,
      dependencies,
    })}\n`,
  );
  yield* fs.writeFileString(
    path.join(input.stageDir, "pnpm-workspace.yaml"),
    yield* encodeStageWorkspaceConfig({
      ...createStageWorkspaceConfig({
        platform: input.platform,
        arch: input.arch,
        ...(workspace.allowBuilds ? { allowBuilds: workspace.allowBuilds } : {}),
        patchedDependencies,
        overrides: resolvedOverrides,
      }),
      nodeLinker: "hoisted",
    }),
  );
  if (Object.keys(patchedDependencies).length > 0) {
    yield* fs.copy(path.join(input.repoRoot, "patches"), path.join(input.stageDir, "patches"));
  }

  const install = yield* resolveSpawnCommand("vp", [...STAGE_INSTALL_ARGS]);
  yield* runCommand(
    ChildProcess.make(install.command, install.args, {
      cwd: input.stageDir,
      shell: install.shell,
      stdout: "inherit",
      stderr: "inherit",
    }),
    "vp install --prod (cli archive runtime externals)",
  );

  yield* pruneOnnxBindings(input.stageDir, input.platform, input.arch);
  yield* pruneCursorSdkBuilds(input.stageDir);
  const platformKey = cliArchivePlatformKey(input.platform, input.arch);
  const prebuildsDir = path.join(input.stageDir, "node_modules/node-pty/prebuilds");
  const foreignPrebuilds = (yield* fs
    .readDirectory(prebuildsDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(
    (entry) => entry !== platformKey,
  );
  if (foreignPrebuilds.length > 0) {
    yield* assertStagedPathWithinStageDir(input.stageDir, prebuildsDir, "prune node-pty prebuilds");
  }
  for (const entry of [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "patches",
    "node_modules/.pnpm",
    "node_modules/.modules.yaml",
    "node_modules/.pnpm-workspace-state-v1.json",
    "node_modules/.bin",
    ...foreignPrebuilds.map((entry) => `node_modules/node-pty/prebuilds/${entry}`),
  ]) {
    yield* fs.remove(path.join(input.stageDir, entry), { recursive: true, force: true });
  }
  // Nested .bin shims are unused symlinks, which the npm registry rejects in tarballs.
  yield* removeNestedBinDirectories(fs, path, stageNodeModules);

  // Fork add-on(host-releases): atomically populate the pruned externals cache for future builds.
  if (externalsCacheEnabled) {
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(cacheBaseDir, { recursive: true });
        const tmpDir = path.join(
          cacheBaseDir,
          `.tmp-${cachePrefix}${cacheHash16}-${String(process.pid)}-${NodeCrypto.randomBytes(6).toString("hex")}`,
        );
        let moved = false;
        try {
          await copyTreeFast(stageNodeModules, path.join(tmpDir, "node_modules"), path, {
            allowHardlinkForFile: (name) =>
              !(input.platform === "mac" && isMacSignableFileName(name)),
          });
          try {
            await NodeFSP.rename(tmpDir, cacheEntryDir);
            moved = true;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") {
              throw error;
            }
          }
        } finally {
          if (!moved) {
            await NodeFSP.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
          }
        }
        await evictOldCliExternalsCaches(cacheBaseDir, cachePrefix, path);
      },
      catch: (cause) =>
        new CliArchiveStageError({ operation: "populate cli-externals cache", cause }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `[cli-archive] Could not populate runtime externals cache (${cachePrefix}${cacheHash16}): ${error.message}`,
        ),
      ),
    );
  }
});

const removeNestedBinDirectories = Effect.fn("build-cli-archive.removeNestedBinDirectories")(
  function* (
    fs: FileSystem.FileSystem,
    path: Path.Path,
    root: string,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const entries = yield* fs.readDirectoryEntries(root).pipe(Effect.orElseSucceed(() => []));
    for (const { name: entry, type } of entries) {
      const child = path.join(root, entry);
      if (entry === ".bin") {
        yield* fs.remove(child, { recursive: true, force: true });
        continue;
      }
      const kind =
        type === "Unknown"
          ? yield* fs.lstat(child).pipe(
              Effect.map((info) => info.type),
              Effect.orElseSucceed(() => undefined),
            )
          : type;
      if (kind === "Directory") {
        yield* removeNestedBinDirectories(fs, path, child);
      }
    }
  },
);

// Fork add-on(host-releases): skip .map files during traversal and use CoW/hardlink fallback.
const stageWebClient = Effect.fn("stageWebClient")(function* (
  source: string,
  target: string,
  allowHardlink = true,
) {
  const path = yield* Path.Path;
  yield* Effect.tryPromise({
    try: () =>
      copyTreeFast(source, target, path, {
        skipEntry: (name) => name.endsWith(".map"),
        allowHardlinkForFile: () => allowHardlink,
      }),
    catch: (cause) => new CliArchiveStageError({ operation: "stage web client", cause }),
  });
});

/** Node links libatomic.so.1, which Ubuntu server and container images lack, so t3 carries its own. */
const bundleLinuxLibatomic = Effect.fn("bundleLinuxLibatomic")(function* (input: {
  readonly repoRoot: string;
  readonly contentDir: string;
  readonly executablePath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ldd = yield* spawner.string(ChildProcess.make("ldd", [input.executablePath]));
  const source = /libatomic\.so\.1 => (\/\S+)/.exec(ldd)?.[1];
  if (source === undefined) {
    return yield* new CliArchiveInputMissingError({
      inputPath: "libatomic.so.1",
      hint: `ldd did not resolve it for ${input.executablePath}. Install libatomic1 on the build host.`,
    });
  }
  yield* fs.makeDirectory(path.join(input.contentDir, "lib"));
  yield* fs.copyFile(source, path.join(input.contentDir, "lib/libatomic.so.1"));

  // libatomic is GPL-3.0-or-later WITH GCC-exception-3.1, so its terms and source travel with it.
  const owner = yield* spawner.string(
    ChildProcess.make("dpkg-query", ["-S", yield* fs.realPath(source)]),
  );
  // Keep the arch qualifier so a second installed arch cannot add its own line.
  const [, qualifiedPkg, pkg] = /^(([^:\s]+)(?::[^:\s]+)?): /.exec(owner) ?? [];
  const versions = qualifiedPkg
    ? yield* spawner.string(
        ChildProcess.make("dpkg-query", [
          "-W",
          "-f=${Version} ${source:Package} ${source:Version}",
          qualifiedPkg,
        ]),
      )
    : "";
  const [version, sourcePackage, sourceVersion] = versions.trim().split(" ");
  if (!pkg || !version || !sourcePackage || !sourceVersion) {
    return yield* new CliArchiveInputMissingError({
      inputPath: `dpkg package for ${source}`,
      hint: "The archive copies libatomic's license and source reference from its Ubuntu package.",
    });
  }
  const header = [
    `libatomic.so.1 is copied from the Ubuntu package ${pkg} ${version}.`,
    `Source: https://launchpad.net/ubuntu/+source/${sourcePackage}/${sourceVersion}`,
  ].join("\n");
  // Vendored because CI runner images strip /usr/share/doc.
  const license = yield* fs.readFileString(
    path.join(input.repoRoot, "scripts/licenses/libatomic.LICENSE"),
  );
  yield* fs.writeFileString(
    path.join(input.contentDir, "lib/libatomic.so.1.LICENSE"),
    `${header}\n\n${license}`,
  );

  // RUNPATH resolves through symlinks and is not inherited by child processes, unlike LD_LIBRARY_PATH.
  yield* runCommand(
    ChildProcess.make("patchelf", ["--set-rpath", "$ORIGIN/lib", input.executablePath]),
    "patchelf --set-rpath",
  );
  yield* Effect.log(`[cli-archive] Bundled ${source} as lib/libatomic.so.1.`);
});

const MacSigningConfig = Config.all({
  identity: Config.String("T3CODE_CLI_MAC_SIGN_IDENTITY").pipe(Config.option),
  // oxlint-disable-next-line t3code/prefer-redacted-config -- not the key: notarytool's --key takes the path of the .p8 file
  appleApiKey: Config.String("APPLE_API_KEY").pipe(Config.option),
  appleApiKeyId: Config.String("APPLE_API_KEY_ID").pipe(Config.option),
  appleApiIssuer: Config.String("APPLE_API_ISSUER").pipe(Config.option),
});

export class CliArchiveNotarizationRejectedError extends Schema.TaggedError<CliArchiveNotarizationRejectedError>()(
  "CliArchiveNotarizationRejectedError",
  { submissionId: Schema.String, status: Schema.String },
) {
  override get message(): string {
    return `Apple notarization ${this.submissionId} is ${this.status}, not Accepted.`;
  }
}

const NotarySubmission = Schema.Struct({
  id: Schema.NonEmptyString,
  status: Schema.optional(Schema.String),
});
// Final failures from Apple's Notary API. "In Progress" is pending and has no log yet.
const rejectedNotaryStatuses: ReadonlySet<string> = new Set(["Invalid", "Rejected"]);
const decodeNotarySubmission = Schema.decodeEffect(Schema.fromJsonString(NotarySubmission));

/** Notarization runs only for a Developer ID identity with all three App Store Connect key values. */
const resolveNotaryCredentials = Effect.fn("resolveNotaryCredentials")(function* () {
  const signing = yield* MacSigningConfig;
  const identity = Option.getOrUndefined(signing.identity)?.trim() || "-";
  const key = Option.getOrUndefined(signing.appleApiKey);
  const keyId = Option.getOrUndefined(signing.appleApiKeyId);
  const issuer = Option.getOrUndefined(signing.appleApiIssuer);
  const credentials =
    identity !== "-" && key && keyId && issuer
      ? Option.some(["--key", key, "--key-id", keyId, "--issuer", issuer])
      : Option.none<ReadonlyArray<string>>();
  return { identity, credentials };
});

const notarytool = Effect.fn("notarytool")(function* (
  args: ReadonlyArray<string>,
  credentials: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("xcrun", ["notarytool", ...args, ...credentials, "--output-format", "json"], {
      stdout: "pipe",
      stderr: "inherit",
    }),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: "unbounded" },
  );
  const submission = yield* decodeNotarySubmission(stdout).pipe(Effect.option);
  const status = Option.getOrUndefined(submission)?.status;
  // A finished submission reports its status even when notarytool exits non-zero for it.
  if (Option.isSome(submission) && status !== undefined && rejectedNotaryStatuses.has(status)) {
    yield* runCommand(
      ChildProcess.make("xcrun", ["notarytool", "log", submission.value.id, ...credentials]),
      "notarytool log",
    ).pipe(Effect.ignore);
    return yield* new CliArchiveNotarizationRejectedError({
      submissionId: submission.value.id,
      status,
    });
  }
  if (Number(exitCode) !== 0 || Option.isNone(submission)) {
    return yield* new CliArchiveCommandFailedError({
      command: `notarytool ${args[0]}`,
      exitCode: Number(exitCode),
    });
  }
  return submission.value;
}, Effect.scoped);

const requireAccepted = Effect.fn("requireAccepted")(function* (
  submission: typeof NotarySubmission.Type,
) {
  if (submission.status !== "Accepted") {
    return yield* new CliArchiveNotarizationRejectedError({
      submissionId: submission.id,
      status: submission.status ?? "without a status",
    });
  }
  yield* Effect.log(`[cli-archive] Notarized t3 (${submission.id}).`);
});

/** Apple Silicon requires signed binaries; notarization's hardened runtime also requires every native addon signed. */
export const signMacArchiveContents = Effect.fn("signMacArchiveContents")(function* (input: {
  readonly repoRoot: string;
  readonly contentDir: string;
  readonly executablePath: string;
  readonly notarySubmissionFile: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { identity, credentials } = yield* resolveNotaryCredentials();
  const deferred = Option.getOrUndefined(input.notarySubmissionFile);
  // A stale id would let await-notarization approve bytes from an earlier build.
  if (deferred !== undefined) yield* fs.remove(deferred, { force: true });

  const entitlements = path.join(input.repoRoot, "apps/server/resources/cli-entitlements.plist");
  const libraries = (yield* fs.readDirectory(input.contentDir, { recursive: true }))
    .filter(
      (entry) =>
        entry.endsWith(".node") ||
        entry.endsWith(".dylib") ||
        entry.endsWith("spawn-helper") ||
        entry.endsWith("t3-resource-monitor"),
    )
    .map((entry) => path.join(input.contentDir, entry));

  for (const target of [...libraries, input.executablePath]) {
    yield* runCommand(
      ChildProcess.make("codesign", [
        "--force",
        "--sign",
        identity,
        ...(identity === "-" ? [] : ["--options", "runtime", "--timestamp"]),
        ...(target === input.executablePath ? ["--entitlements", entitlements] : []),
        target,
      ]),
      `codesign ${path.relative(input.contentDir, target)}`,
    );
  }
  if (identity === "-") {
    yield* Effect.log("[cli-archive] Signed ad hoc (no T3CODE_CLI_MAC_SIGN_IDENTITY).");
    return;
  }
  if (Option.isNone(credentials)) {
    yield* Effect.logWarning(
      "[cli-archive] Developer ID signed but not notarized (missing APPLE_API_KEY*).",
    );
    return;
  }
  // notarytool requires an archive; bare executables rely on online tickets because they cannot be stapled.
  const notarizeZip = path.join(path.dirname(input.executablePath), ".notarize-t3.zip");
  yield* runCommand(
    ChildProcess.make("ditto", ["-c", "-k", "--keepParent", input.executablePath, notarizeZip]),
    "ditto (notarization zip)",
  );
  const submission = yield* notarytool(
    ["submit", notarizeZip, ...(deferred === undefined ? ["--wait"] : [])],
    credentials.value,
  ).pipe(Effect.ensuring(fs.remove(notarizeZip, { force: true }).pipe(Effect.ignore)));
  if (deferred === undefined) {
    yield* requireAccepted(submission);
    return;
  }
  // The ticket lives with Apple, not in the archive, so the archive bytes are final before approval.
  yield* fs.writeFileString(deferred, submission.id);
  yield* Effect.log(
    `[cli-archive] Submitted t3 for notarization (${submission.id}). Run await-notarization before publishing.`,
  );
});

/** Publication gate for a deferred submission: fails unless Apple accepted it. */
export const awaitCliNotarization = Effect.fn("awaitCliNotarization")(function* (
  submissionFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { credentials } = yield* resolveNotaryCredentials();
  const submitted = yield* fs.exists(submissionFile);
  if (Option.isNone(credentials)) {
    if (submitted) {
      return yield* new CliArchiveInputMissingError({
        inputPath: "T3CODE_CLI_MAC_SIGN_IDENTITY and APPLE_API_KEY*",
        hint: `${submissionFile} names a submission, but its credentials are not set.`,
      });
    }
    yield* Effect.log("[cli-archive] No notarization to await (signing or APPLE_API_KEY* unset).");
    return;
  }
  if (!submitted) {
    return yield* new CliArchiveInputMissingError({
      inputPath: submissionFile,
      hint: "Notarization is configured, but build-cli-archive recorded no submission.",
    });
  }
  const id = (yield* fs.readFileString(submissionFile)).trim();
  yield* requireAccepted(yield* notarytool(["wait", id], credentials.value));
});

const WindowsSigningConfig = Config.all({
  endpoint: Config.String("AZURE_TRUSTED_SIGNING_ENDPOINT").pipe(Config.option),
  accountName: Config.String("AZURE_TRUSTED_SIGNING_ACCOUNT_NAME").pipe(Config.option),
  certificateProfileName: Config.String("AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME").pipe(
    Config.option,
  ),
});

/** Node's Windows --build-sea leaves a stale Authenticode offset pointing into rebuilt resources instead of certificates. */
const stripStaleAuthenticodeEntry = Effect.fn("stripStaleAuthenticodeEntry")(function* (
  executablePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(executablePath);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const peOffset = view.getUint32(0x3c, true);
  if (view.getUint32(peOffset, true) !== 0x00004550) {
    return yield* new CliArchiveInputMissingError({
      inputPath: executablePath,
      hint: "Expected a PE executable to strip the stale signature entry from.",
    });
  }
  const optionalHeader = peOffset + 24;
  const magic = view.getUint16(optionalHeader, true);
  // PE data directories start at +112 (PE32+) or +96 (PE32); index 4 holds the certificate offset and size.
  const securityEntry = optionalHeader + (magic === 0x20b ? 112 : 96) + 4 * 8;
  const offset = view.getUint32(securityEntry, true);
  const size = view.getUint32(securityEntry + 4, true);
  if (offset === 0 && size === 0) return;
  if (offset + size === bytes.byteLength) {
    // Let signtool replace intact certificate tables ending at EOF.
    return;
  }
  view.setUint32(securityEntry, 0, true);
  view.setUint32(securityEntry + 4, 0, true);
  yield* fs.writeFile(executablePath, bytes);
  yield* Effect.log(
    `[cli-archive] Cleared the stale Authenticode entry (offset ${String(offset)}, size ${String(size)}) left by --build-sea.`,
  );
});

const signWindowsExecutable = Effect.fn("signWindowsExecutable")(function* (
  executablePath: string,
) {
  const signing = yield* WindowsSigningConfig;
  const endpoint = Option.getOrUndefined(signing.endpoint);
  const accountName = Option.getOrUndefined(signing.accountName);
  const profile = Option.getOrUndefined(signing.certificateProfileName);
  if (!endpoint || !accountName || !profile) {
    yield* Effect.log("[cli-archive] Windows signing disabled (missing Azure Trusted Signing).");
    return;
  }
  yield* stripStaleAuthenticodeEntry(executablePath);
  if ((yield* HostProcess.Platform) !== "win32") {
    yield* signWithJsign([executablePath]);
    yield* Effect.log("[cli-archive] Signed t3.exe (Azure Trusted Signing via jsign).");
    return;
  }
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = [
    "$ErrorActionPreference = 'Stop';",
    "Invoke-TrustedSigning",
    `-Endpoint ${quote(endpoint)}`,
    `-CodeSigningAccountName ${quote(accountName)}`,
    `-CertificateProfileName ${quote(profile)}`,
    "-FileDigest 'SHA256'",
    "-TimestampRfc3161 'http://timestamp.acs.microsoft.com'",
    "-TimestampDigest 'SHA256'",
    `-Files ${quote(executablePath)}`,
  ].join(" ");
  yield* runCommand(
    ChildProcess.make("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script]),
    "Invoke-TrustedSigning t3.exe",
  );
  yield* Effect.log("[cli-archive] Signed t3.exe (Azure Trusted Signing).");
});

// The server's ETags compare only size and mtime, so only web files with a content hash in their name
// may get a fixed time.
const HASHED_WEB_ASSET = /^client\/assets\/[^/]+-[\w-]{8}(\.[^/]+)?$/;
const changesEveryRelease = (name: string) =>
  name === "t3" ||
  (/^client\/(?!assets$)/.test(name) &&
    (!HASHED_WEB_ASSET.test(name) || /\.(js|css|json)$/.test(name)));
const changesOften = (name: string) => /^node_modules\/@cursor(\/|$)/.test(name);

const MaxCompressionConfig = Config.String("T3CODE_MAX_COMPRESSION").pipe(Config.option);
const FastArchiveConfig = Config.String("T3CODE_FAST_ARCHIVE").pipe(Config.option); // Fork add-on(host-releases)

const isFastArchiveExplicit = Effect.fn("isFastArchiveExplicit")(function* () {
  // Fork add-on(host-releases)
  const raw = yield* FastArchiveConfig.pipe(Effect.orElseSucceed(() => Option.none<string>())); // Fork add-on(host-releases)
  return Option.getOrUndefined(raw)?.trim(); // Fork add-on(host-releases)
}); // Fork add-on(host-releases)

const isFastCompression = Effect.fn("isFastCompression")(function* () {
  const fastArchive = yield* isFastArchiveExplicit(); // Fork add-on(host-releases)
  if (fastArchive === "1") return true; // Fork add-on(host-releases)
  if (fastArchive === "0") return false; // Fork add-on(host-releases)
  const raw = yield* MaxCompressionConfig.pipe(Effect.orElseSucceed(() => Option.none<string>()));
  return Option.getOrUndefined(raw)?.trim() !== "1";
});

const hasPigz = Effect.fn("hasPigz")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .exitCode(ChildProcess.make("pigz", ["--version"], { stdout: "ignore", stderr: "ignore" }))
    .pipe(
      Effect.map((code) => Number(code) === 0),
      Effect.orElseSucceed(() => false),
    );
});

/**
 * gzip repeats the previous release's bytes only up to the first difference, so files that change
 * often go last and Windows updates reuse everything before them.
 */
export const writeLinuxCliArchive = Effect.fn("writeLinuxCliArchive")(function* (input: {
  readonly stageRoot: string;
  readonly stem: string;
  readonly archivePath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const list = path.join(input.stageRoot, "members");
  // Unlike a recursive readDirectory, find does not descend into symlinked directories.
  yield* runCommand(
    ChildProcess.make("find", [".", "-mindepth", "1", "-fprintf", list, "%P\\0"], {
      cwd: path.join(input.stageRoot, input.stem),
    }),
    "find",
  );
  const members = (yield* fs.readFileString(list)).split("\0").filter(Boolean).sort();
  const append = Effect.fn("append")(function* (
    names: ReadonlyArray<string>,
    ...args: ReadonlyArray<string>
  ) {
    yield* fs.writeFileString(list, names.map((name) => `${input.stem}/${name}\0`).join(""));
    yield* runCommand(
      ChildProcess.make(
        "tar",
        [
          // npm rejects Linux hardlink entries.
          "--hard-dereference",
          "--no-recursion",
          "--owner=0",
          "--group=0",
          "--numeric-owner",
          ...args,
          "-rf",
          "archive.tar",
          "--null",
          "-T",
          list,
        ],
        { cwd: input.stageRoot },
      ),
      "tar",
    );
  });
  const reused = members.filter((name) => !changesEveryRelease(name));
  yield* append(
    [...reused.filter((name) => !changesOften(name)), ...reused.filter(changesOften)],
    "--mtime=@946684800",
  );
  yield* append(members.filter(changesEveryRelease));
  const fastCompression = yield* isFastCompression();
  if (fastCompression && (yield* hasPigz())) {
    yield* runCommand(
      ChildProcess.make("pigz", ["-1", "-n", "archive.tar"], { cwd: input.stageRoot }),
      "pigz",
    );
  } else {
    yield* runCommand(
      ChildProcess.make(
        "gzip",
        fastCompression ? ["-1", "-n", "archive.tar"] : ["-n", "archive.tar"],
        { cwd: input.stageRoot },
      ),
      "gzip",
    );
  }
  yield* fs.copyFile(path.join(input.stageRoot, "archive.tar.gz"), input.archivePath);
});

const buildCliArchive = Effect.fn("buildCliArchive")(function* (input: {
  readonly platform: BuildPlatform;
  readonly arch: BuildArch;
  readonly version: string;
  readonly outputDir: string;
  readonly resourceMonitorDir: Option.Option<string>;
  readonly notarySubmissionFile: Option.Option<string>;
  readonly stagedDirOut: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const serverDir = path.join(repoRoot, "apps/server");
  const executableName = input.platform === "win" ? "t3.exe" : "t3";
  // tsdown suffixes cross-built executables; prefer the exact target over the plain host build.
  const targetKey = `${input.platform === "mac" ? "darwin" : input.platform}-${input.arch}`;
  const targetExecutable = path.join(
    serverDir,
    "dist-exe",
    `t3-${targetKey}${input.platform === "win" ? ".exe" : ""}`,
  );
  // The unsuffixed executable is valid only for the host platform and architecture.
  const hostPlatform = yield* HostProcess.Platform;
  const hostKey = `${hostPlatform === "win32" ? "win" : hostPlatform}-${yield* HostProcess.Architecture}`;
  const builtExecutable = (yield* fs.exists(targetExecutable))
    ? targetExecutable
    : targetKey === hostKey
      ? path.join(serverDir, "dist-exe", executableName)
      : targetExecutable;
  const webClient = path.join(serverDir, "dist/client");
  const resourceMonitorDir = Option.getOrElse(input.resourceMonitorDir, () =>
    path.join(serverDir, "dist/resource-monitor"),
  );

  yield* requireInput(
    builtExecutable,
    `Run \`node apps/server/scripts/cli.ts build-exe${targetKey === hostKey ? "" : ` --target ${targetKey}`}\` first.`,
  );
  yield* requireInput(path.join(webClient, "index.html"), "Run `vp run --filter t3 build` first.");
  yield* requireInput(
    resourceMonitorDir,
    "Build the resource monitor or pass --resource-monitor-dir.",
  );

  const stem =
    input.platform === "linux"
      ? wslRuntimeArchiveStem(input.arch)
      : cliArchiveStem(input.version, input.platform, input.arch);
  const stageRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-archive-" });
  const contentDir = path.join(stageRoot, stem);
  yield* fs.makeDirectory(contentDir, { recursive: true });

  yield* Effect.log(`[cli-archive] Staging ${stem}...`);
  yield* fs.copyFile(builtExecutable, path.join(contentDir, executableName));
  // Direct local staging moves contentDir into versions/<v>, so avoid hardlinking mutable web dist files.
  yield* stageWebClient(
    webClient,
    path.join(contentDir, "client"),
    Option.isNone(input.stagedDirOut),
  );
  yield* fs.copy(resourceMonitorDir, path.join(contentDir, "resource-monitor"));
  yield* stageRuntimeExternals({
    repoRoot,
    stageDir: contentDir,
    platform: input.platform,
    arch: input.arch,
    version: input.version,
  });

  const executablePath = path.join(contentDir, executableName);
  // Fork add-on(tjn-fleet): fleet hosts run the archive they build against their own libatomic; Arch lacks dpkg and patchelf.
  const isForkBuild = Option.isSome(yield* Config.String("T3CODE_FORK_BUILD").pipe(Config.option));
  if (input.platform === "linux" && !isForkBuild) {
    yield* bundleLinuxLibatomic({ repoRoot, contentDir, executablePath });
  }
  if (input.platform === "linux" && input.arch === "arm64") {
    const bytes = yield* fs.readFile(executablePath);
    yield* Effect.try({
      try: () => assertLinuxArm64PageCompatibility(bytes),
      catch: (cause) => new CliArchiveLinuxArm64PageError({ executablePath, cause }),
    });
  }
  if (input.platform === "mac") {
    yield* signMacArchiveContents({
      repoRoot,
      contentDir,
      executablePath,
      notarySubmissionFile: input.notarySubmissionFile,
    });
  } else if (input.platform === "win") {
    yield* signWindowsExecutable(executablePath);
  }
  if (input.platform !== "win") {
    yield* fs.chmod(executablePath, 0o755);
  }

  yield* fs.makeDirectory(input.outputDir, { recursive: true });
  const archivePath = path.join(
    input.outputDir,
    cliArchiveFileName(input.version, input.platform, input.arch),
  );
  yield* fs.remove(archivePath, { force: true });
  const fastCompression = yield* isFastCompression();
  if (input.platform === "win" && hostPlatform !== "win32") {
    yield* runCommand(
      ChildProcess.make(
        "zip",
        [...(fastCompression ? ["-1"] : []), "-q", "-r", "-X", path.resolve(archivePath), stem],
        { cwd: stageRoot },
      ),
      "zip",
    );
  } else if (input.platform === "win") {
    // Windows ships bsdtar, which writes zip natively. Name it by path: under
    // the Git Bash shell CI uses, a bare `tar` is GNU tar, which neither
    // writes zip nor accepts a drive-letter path.
    const tarPath = windowsSystemTar();
    let fastOk = fastCompression // Fork add-on(host-releases)
      ? yield* tryCommand(
          ChildProcess.make(tarPath, [
            "-a",
            "-c",
            "--options",
            "zip:compression-level=1",
            "-f",
            archivePath,
            "-C",
            stageRoot,
            stem,
          ]),
        )
      : false;
    if (!fastOk && fastCompression && (yield* isFastArchiveExplicit()) === "1") {
      // Fork add-on(host-releases)
      yield* fs.remove(archivePath, { force: true }); // Fork add-on(host-releases)
      fastOk = yield* tryCommand(
        // Fork add-on(host-releases)
        ChildProcess.make(tarPath, [
          // Fork add-on(host-releases)
          "-a", // Fork add-on(host-releases)
          "-c", // Fork add-on(host-releases)
          "--options", // Fork add-on(host-releases)
          "zip:compression=store", // Fork add-on(host-releases)
          "-f", // Fork add-on(host-releases)
          archivePath, // Fork add-on(host-releases)
          "-C", // Fork add-on(host-releases)
          stageRoot, // Fork add-on(host-releases)
          stem, // Fork add-on(host-releases)
        ]), // Fork add-on(host-releases)
      ); // Fork add-on(host-releases)
    } // Fork add-on(host-releases)
    if (!fastOk) {
      yield* fs.remove(archivePath, { force: true });
      yield* runCommand(
        ChildProcess.make(tarPath, ["-a", "-c", "-f", archivePath, "-C", stageRoot, stem]),
        "tar (zip)",
      );
    }
  } else if (input.platform === "linux") {
    yield* writeLinuxCliArchive({ stageRoot, stem, archivePath });
  } else if (fastCompression) {
    // macOS bsdtar uses libz directly; try --options first, with GZIP=-1 for GNU tar.
    const fastOk = yield* tryCommand(
      ChildProcess.make(
        "tar",
        ["--options", "gzip:compression-level=1", "-czf", archivePath, "-C", stageRoot, stem],
        { env: { GZIP: "-1" }, extendEnv: true },
      ),
    );
    if (!fastOk) {
      yield* fs.remove(archivePath, { force: true });
      yield* runCommand(
        ChildProcess.make("tar", ["-czf", archivePath, "-C", stageRoot, stem], {
          env: { GZIP: "-1" },
          extendEnv: true,
        }),
        "tar (gzip)",
      );
    }
  } else {
    yield* runCommand(
      ChildProcess.make("tar", ["-czf", archivePath, "-C", stageRoot, stem]),
      "tar (gzip)",
    );
  }
  const stat = yield* fs.stat(archivePath);
  yield* Effect.log(`[cli-archive] Wrote ${archivePath} (${String(stat.size)} bytes).`);
  const rawStagedDirOut = Option.getOrUndefined(input.stagedDirOut);
  if (rawStagedDirOut !== undefined) {
    const trimmedStagedDirOut = rawStagedDirOut.trim();
    if (trimmedStagedDirOut.length === 0) {
      return yield* new CliArchiveStageError({
        operation: "export staged runtime directory",
        cause: "--staged-dir-out must not be empty.",
      });
    }
    const resolvedStagedDirOut = path.resolve(trimmedStagedDirOut);
    const relToStage = path.relative(stageRoot, resolvedStagedDirOut);
    if (
      relToStage === "" ||
      (!path.isAbsolute(relToStage) &&
        relToStage !== ".." &&
        !relToStage.startsWith(`..${path.sep}`))
    ) {
      return yield* new CliArchiveStageError({
        operation: "export staged runtime directory",
        cause: `--staged-dir-out (${resolvedStagedDirOut}) must be outside temporary stageRoot.`,
      });
    }
    if (yield* fs.exists(resolvedStagedDirOut)) {
      return yield* new CliArchiveStageError({
        operation: "export staged runtime directory",
        cause: `Staged output directory already exists: ${resolvedStagedDirOut}`,
      });
    }
    yield* Effect.tryPromise({
      try: () => moveOrCopyStagedDir(contentDir, resolvedStagedDirOut, path),
      catch: (cause) =>
        new CliArchiveStageError({ operation: "export staged runtime directory", cause }),
    });
    yield* Effect.log(`[cli-archive] Exported staged runtime to ${resolvedStagedDirOut}.`);
  }
  return archivePath;
});

const command = Command.make(
  "build-cli-archive",
  {
    platform: Flag.Literals("platform", BuildPlatform.literals),
    arch: Flag.Literals("arch", BuildArch.literals),
    version: Flag.String("version").pipe(
      Flag.withDescription("Release version for the archive name."),
    ),
    outputDir: Flag.String("output-dir").pipe(Flag.withDefault("release-cli")),
    resourceMonitorDir: Flag.String("resource-monitor-dir").pipe(
      Flag.withDescription(
        "Directory laid out like dist/resource-monitor (defaults to apps/server/dist/resource-monitor).",
      ),
      Flag.optional,
    ),
    notarySubmissionFile: Flag.String("notary-submission-file").pipe(
      Flag.withDescription(
        "macOS: submit for notarization without waiting and write the submission id here. Publish only after await-notarization succeeds.",
      ),
      Flag.optional,
    ),
    stagedDirOut: Flag.String("staged-dir-out").pipe(
      Flag.withDescription(
        "Move the assembled runtime directory here after packing the archive for direct local staging.",
      ),
      Flag.optional,
    ),
  },
  (input) => buildCliArchive(input).pipe(Effect.scoped),
).pipe(
  Command.withDescription("Package the t3 single-executable into a per-platform archive."),
  Command.withSubcommands([
    Command.make(
      "await-notarization",
      { submissionFile: Flag.String("submission-file") },
      (input) => awaitCliNotarization(input.submissionFile),
    ).pipe(
      Command.withDescription(
        "Wait for a --notary-submission-file submission; fail unless Accepted.",
      ),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
