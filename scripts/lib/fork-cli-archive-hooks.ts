// Fork add-on(host-releases): fast filesystem staging, externals cache, and archive compression hooks.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node crypto for cache key hashing and temp directory suffixes.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node fs constants for COPYFILE_FICLONE_FORCE.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node fs/promises for hardlink/CoW tree copies and atomic cache rename.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

export class CliArchiveStageError extends Schema.TaggedError<CliArchiveStageError>()(
  "CliArchiveStageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `CLI archive staging failed during ${this.operation}: ${String(this.cause)}`;
  }
}

export interface CliExternalsCacheHandle {
  readonly cacheBaseDir: string;
  readonly cachePrefix: string;
  readonly cacheHash16: string;
  readonly cacheEntryDir: string;
}

export type CliExternalsCacheResult =
  | { readonly hit: true }
  | { readonly hit: false; readonly handle: CliExternalsCacheHandle | undefined };

const STAGE_COPY_CONCURRENCY = 32;
const CLI_EXTERNALS_CACHE_KEEP_COUNT = 2;
const REFLINK_UNSUPPORTED_ERRNOS: ReadonlySet<string> = new Set([
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EINVAL",
  "EXDEV",
]);
// oxlint-disable-next-line t3code/no-global-process-runtime -- Skip failing FICLONE syscalls on Windows NTFS.
let reflinkSupported = process.platform !== "win32";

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

async function copyFileFast(
  sourcePath: string,
  targetPath: string,
  allowHardlink: boolean,
): Promise<void> {
  if (reflinkSupported) {
    try {
      await NodeFSP.copyFile(sourcePath, targetPath, NodeFS.constants.COPYFILE_FICLONE_FORCE);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== undefined && REFLINK_UNSUPPORTED_ERRNOS.has(code)) {
        reflinkSupported = false;
      }
      // Reflink/CoW is unsupported on ext4, NTFS, or across filesystems; fall through.
    }
  }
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

const FastArchiveConfig = Config.String("T3CODE_FAST_ARCHIVE").pipe(Config.option);
const FastArchiveStoreConfig = Config.String("T3CODE_FAST_ARCHIVE_STORE").pipe(Config.option);
const ForkBuildConfig = Config.String("T3CODE_FORK_BUILD").pipe(Config.option);
const FORK_BUILD_HEX_PATTERN = /^[0-9a-f]{12}$/i;
const encodeForkBuildSidecar = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      forkBuild: Schema.String,
      version: Schema.optional(Schema.String),
    }),
  ),
);

export const writeForkBuildSidecar = Effect.fn("writeForkBuildSidecar")(function* (
  contentDir: string,
  forkBuild?: string,
  version?: string,
) {
  const resolved = (
    forkBuild ??
    Option.getOrUndefined(
      yield* ForkBuildConfig.pipe(Effect.orElseSucceed(() => Option.none<string>())),
    )
  )
    ?.trim()
    .toLowerCase();
  if (resolved === undefined || !FORK_BUILD_HEX_PATTERN.test(resolved)) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const trimmedVersion = version?.trim();
  const payload =
    trimmedVersion !== undefined && trimmedVersion.length > 0
      ? { forkBuild: resolved, version: trimmedVersion }
      : { forkBuild: resolved };
  const encoded = yield* encodeForkBuildSidecar(payload).pipe(
    Effect.mapError(
      (cause) => new CliArchiveStageError({ operation: "encode fork-build.json", cause }),
    ),
  );
  yield* fs.writeFileString(path.join(contentDir, "fork-build.json"), `${encoded}\n`);
  yield* Effect.log(`[cli-archive] Wrote fork-build.json (${resolved}).`);
});

export const isFastArchiveExplicit = Effect.fn("isFastArchiveExplicit")(function* () {
  const raw = yield* FastArchiveConfig.pipe(Effect.orElseSucceed(() => Option.none<string>()));
  return Option.getOrUndefined(raw)?.trim();
});

export const resolveFastCompression = Effect.fn("resolveFastCompression")(function* (
  maxCompressionConfig: Config.Config<Option.Option<string>>,
) {
  const fastArchive = yield* isFastArchiveExplicit();
  if (fastArchive === "1") return true;
  if (fastArchive === "0") return false;
  const raw = yield* maxCompressionConfig.pipe(Effect.orElseSucceed(() => Option.none<string>()));
  return Option.getOrUndefined(raw)?.trim() !== "1";
});

export const tryRestoreCliExternalsCache = Effect.fn("tryRestoreCliExternalsCache")(
  function* (input: {
    readonly repoRoot: string;
    readonly stageNodeModules: string;
    readonly platform: string;
    readonly arch: string;
    readonly packageManager: string | undefined;
    readonly dependencies: Readonly<Record<string, string>>;
    readonly allowBuilds: Readonly<Record<string, boolean>>;
    readonly patchedDependencies: Readonly<Record<string, string>>;
    readonly overrides: Readonly<Record<string, string>>;
  }) {
    const externalsCacheEnabled =
      (yield* Config.String("T3CODE_CLI_EXTERNALS_CACHE").pipe(Config.withDefault(""))) !== "0";
    if (!externalsCacheEnabled) {
      return { hit: false, handle: undefined } as const satisfies CliExternalsCacheResult;
    }

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const patchFileHashes: Record<string, string> = {};
    for (const [pkg, patchRelPath] of Object.entries(input.patchedDependencies).sort(
      ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0),
    )) {
      const patchBytes = yield* fs.readFile(path.resolve(input.repoRoot, patchRelPath));
      patchFileHashes[pkg] = NodeCrypto.createHash("sha256").update(patchBytes).digest("hex");
    }
    const cacheHash16 = NodeCrypto.createHash("sha256")
      .update(
        canonicalJson({
          platform: input.platform,
          arch: input.arch,
          packageManager: input.packageManager,
          dependencies: input.dependencies,
          allowBuilds: input.allowBuilds,
          patchedDependencies: input.patchedDependencies,
          overrides: input.overrides,
          patchFileHashes,
        }),
      )
      .digest("hex")
      .slice(0, 16);
    const cacheBaseDir = path.join(NodeOS.homedir(), ".cache", "t3code-build", "cli-externals");
    const cachePrefix = `${input.platform}-${input.arch}-`;
    const cacheEntryDir = path.join(cacheBaseDir, `${cachePrefix}${cacheHash16}`);
    const cachedNodeModules = path.join(cacheEntryDir, "node_modules");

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
    if (!cacheHit) {
      return {
        hit: false,
        handle: { cacheBaseDir, cachePrefix, cacheHash16, cacheEntryDir },
      } as const satisfies CliExternalsCacheResult;
    }

    yield* Effect.log(
      `[cli-archive] Reusing cached runtime externals (${cachePrefix}${cacheHash16}).`,
    );
    yield* Effect.tryPromise({
      try: () =>
        copyTreeFast(cachedNodeModules, input.stageNodeModules, path, {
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
      catch: (cause) => new CliArchiveStageError({ operation: "touch cli-externals cache", cause }),
    }).pipe(Effect.ignore);
    return { hit: true } as const satisfies CliExternalsCacheResult;
  },
);

export const populateCliExternalsCache = Effect.fn("populateCliExternalsCache")(function* (input: {
  readonly handle: CliExternalsCacheHandle | undefined;
  readonly stageNodeModules: string;
  readonly platform: string;
}) {
  if (input.handle === undefined) return;
  const path = yield* Path.Path;
  const { cacheBaseDir, cachePrefix, cacheHash16, cacheEntryDir } = input.handle;

  yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(cacheBaseDir, { recursive: true });
      const tmpDir = path.join(
        cacheBaseDir,
        `.tmp-${cachePrefix}${cacheHash16}-${String(process.pid)}-${NodeCrypto.randomBytes(6).toString("hex")}`,
      );
      let moved = false;
      try {
        await copyTreeFast(input.stageNodeModules, path.join(tmpDir, "node_modules"), path, {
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
});

export const stageWebClientFast = Effect.fn("stageWebClientFast")(function* (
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

export const writeFastWindowsZipArchive = Effect.fn("writeFastWindowsZipArchive")(function* <
  E1,
  R1,
  E2,
  R2,
>(input: {
  readonly tarPath: string;
  readonly archivePath: string;
  readonly stageRoot: string;
  readonly stem: string;
  readonly fastCompression: boolean;
  readonly tryCommand: (command: ChildProcess.Command) => Effect.Effect<boolean, E1, R1>;
  readonly runCommand: (
    command: ChildProcess.Command,
    label: string,
  ) => Effect.Effect<void, E2, R2>;
}) {
  const fs = yield* FileSystem.FileSystem;
  let fastOk = false;
  if (input.fastCompression) {
    // Fast level-1 deflate shrinks Windows archives from ~479 MB (store) to ~145 MB (~3.2x smaller)
    // in ~8s while cutting DESK -> SERVE SFTP transfer time dramatically. Allow explicit store opt-in
    // only via T3CODE_FAST_ARCHIVE_STORE=1.
    const preferStore =
      Option.getOrUndefined(
        yield* FastArchiveStoreConfig.pipe(Effect.orElseSucceed(() => Option.none<string>())),
      )?.trim() === "1";
    const strategies: ReadonlyArray<string> = preferStore
      ? ["zip:compression=store", "zip:compression-level=1"]
      : ["zip:compression-level=1"];
    for (const option of strategies) {
      fastOk = yield* input.tryCommand(
        ChildProcess.make(input.tarPath, [
          "-a",
          "-c",
          "--options",
          option,
          "-f",
          input.archivePath,
          "-C",
          input.stageRoot,
          input.stem,
        ]),
      );
      if (fastOk) break;
      yield* fs.remove(input.archivePath, { force: true });
    }
  }
  if (!fastOk) {
    yield* fs.remove(input.archivePath, { force: true });
    yield* input.runCommand(
      ChildProcess.make(input.tarPath, [
        "-a",
        "-c",
        "-f",
        input.archivePath,
        "-C",
        input.stageRoot,
        input.stem,
      ]),
      "tar (zip)",
    );
  }
});

export const exportStagedRuntimeDir = Effect.fn("exportStagedRuntimeDir")(function* (input: {
  readonly stagedDirOut: Option.Option<string>;
  readonly stageRoot: string;
  readonly contentDir: string;
}) {
  const rawStagedDirOut = Option.getOrUndefined(input.stagedDirOut);
  if (rawStagedDirOut === undefined) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const trimmedStagedDirOut = rawStagedDirOut.trim();
  if (trimmedStagedDirOut.length === 0) {
    return yield* new CliArchiveStageError({
      operation: "export staged runtime directory",
      cause: "--staged-dir-out must not be empty.",
    });
  }
  const resolvedStagedDirOut = path.resolve(trimmedStagedDirOut);
  const relToStage = path.relative(input.stageRoot, resolvedStagedDirOut);
  if (
    relToStage === "" ||
    (!path.isAbsolute(relToStage) && relToStage !== ".." && !relToStage.startsWith(`..${path.sep}`))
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
    try: () => moveOrCopyStagedDir(input.contentDir, resolvedStagedDirOut, path),
    catch: (cause) =>
      new CliArchiveStageError({ operation: "export staged runtime directory", cause }),
  });
  yield* Effect.log(`[cli-archive] Exported staged runtime to ${resolvedStagedDirOut}.`);
});
