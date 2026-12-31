// Fork add-on(host-releases): fast content-aware web client sync with APFS CoW / hardlink fallback.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node fs constants for COPYFILE_FICLONE / COPYFILE_FICLONE_FORCE.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node fs/promises for CoW/hardlink sync and mtime comparison.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class ServerCliClientSyncError extends Schema.TaggedError<ServerCliClientSyncError>()(
  "ServerCliClientSyncError",
  { sourceDir: Schema.String, targetDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to sync web client from ${this.sourceDir} to ${this.targetDir}: ${String(this.cause)}`;
  }
}

const CONTENT_HASHED_ASSET_PATTERN = /^assets\/[^/]+-[A-Za-z0-9_-]{8,}(?:\.[^/]+)+$/u;
const CLIENT_SYNC_CONCURRENCY = 32;
const REFLINK_UNSUPPORTED_ERRNOS: ReadonlySet<string> = new Set([
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EINVAL",
  "EXDEV",
]);
// oxlint-disable-next-line t3code/no-global-process-runtime -- Skip failing FICLONE syscalls on Windows NTFS.
let reflinkSupported = process.platform !== "win32";

export async function copyOrLinkClientFile(
  sourcePath: string,
  targetPath: string,
  sourceStat: NodeFS.Stats,
  allowHardlink: boolean,
): Promise<void> {
  if (!allowHardlink) {
    // Icon override targets are overwritten in place later; never share an inode with webDist.
    await NodeFSP.copyFile(
      sourcePath,
      targetPath,
      reflinkSupported ? NodeFS.constants.COPYFILE_FICLONE : 0,
    );
    await NodeFSP.utimes(targetPath, sourceStat.atime, sourceStat.mtime).catch(() => {});
    return;
  }
  if (reflinkSupported) {
    try {
      await NodeFSP.copyFile(sourcePath, targetPath, NodeFS.constants.COPYFILE_FICLONE_FORCE);
      await NodeFSP.utimes(targetPath, sourceStat.atime, sourceStat.mtime).catch(() => {});
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== undefined && REFLINK_UNSUPPORTED_ERRNOS.has(code)) {
        reflinkSupported = false;
      }
      // Reflink/CoW unavailable (ext4, NTFS, cross-device); fall through to hardlink.
    }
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

export async function syncClientDirectory(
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

export const syncWebClientToServer = Effect.fn("syncWebClientToServer")(function* (input: {
  readonly webDist: string;
  readonly clientTarget: string;
  readonly serverDir: string;
  readonly iconOverrides: ReadonlyArray<{ readonly targetRelativePath: string }>;
}) {
  const path = yield* Path.Path;
  const nonHardlinkTargets = new Set(
    input.iconOverrides.map((override) =>
      path.resolve(input.serverDir, override.targetRelativePath),
    ),
  );
  yield* Effect.tryPromise({
    try: () => syncClientDirectory(input.webDist, input.clientTarget, path, nonHardlinkTargets),
    catch: (cause) =>
      new ServerCliClientSyncError({
        sourceDir: input.webDist,
        targetDir: input.clientTarget,
        cause,
      }),
  });
});
