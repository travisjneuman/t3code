/**
 * Fork add-on(serve-efficiency): RAM-scaled SQLite reader/writer cache & mmap pragmas
 * and 128 MiB WAL backstop + checkpoint worker truncation hooks for `nodeSqliteClient.ts`.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem has no statfs, and its layer is not a dependency of this client.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";

import * as HostProcess from "./HostProcess.ts";

const GIB = 1024 * 1024 * 1024;
const WRITER_CACHE_BASE_KIB = 64 * 1024;
const WRITER_CACHE_LARGE_RAM_KIB = 128 * 1024;
const MMAP_STANDARD_BYTES = 128 * 1024 * 1024;
const MMAP_LARGE_RAM_BYTES = 256 * 1024 * 1024;
const MMAP_WINDOWS_BYTES = 64 * 1024 * 1024;
const WINDOWS_MMAP_MAX_DB_BYTES = GIB;
const MMAP_MIN_RAM_BYTES = 8 * GIB;
const LARGE_RAM_BYTES = 24 * GIB;
const SIXTY_FOUR_BIT_ARCHS = new Set(["x64", "arm64", "ppc64", "s390x", "loong64", "riscv64"]);
const NFS_SUPER_MAGIC = 0x6969;

/** Aligned with `Sqlite.ts` `WAL_SIZE_LIMIT_BYTES` (128 MiB). */
export const WAL_JOURNAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;
/** Writer autocheckpoint backstop (~125 MiB at 4 KiB pages), staying under the 128 MiB cap. */
export const WRITER_BACKSTOP_FRAMES = 32_000;

/** Inline worker JS snippet applied when opening a read-only SQLite reader worker. */
export const READER_WORKER_PRAGMA_JS = `if (workerData.mmapSize > 0) next.exec("PRAGMA mmap_size = " + workerData.mmapSize + ";");`;

/** Inline worker JS snippet applied when opening a writable SQLite worker connection. */
export const WRITER_WORKER_PRAGMA_JS = `if (workerData.writerCacheKiB > 0) next.exec("PRAGMA cache_size = -" + workerData.writerCacheKiB + ";");
    if (workerData.mmapSize > 0) next.exec("PRAGMA mmap_size = " + workerData.mmapSize + ";");`;

/** Inline checkpoint-worker init snippet setting journal_size_limit and preparing TRUNCATE. */
export const CHECKPOINT_WORKER_INIT_PRAGMA_JS = `if (workerData.journalSizeLimit > 0) db.exec("PRAGMA journal_size_limit = " + workerData.journalSizeLimit + ";");
    truncate = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)");`;

/** Non-blocking TRUNCATE after a full PASSIVE checkpoint once WAL reaches backstop frames. */
export const CHECKPOINT_WORKER_TRUNCATE_JS = `if (
    attempted &&
    !state.busy &&
    state.log > 0 &&
    state.log === state.checkpointed &&
    workerData.truncateFrames > 0 &&
    state.log >= workerData.truncateFrames
  ) {
    db.exec("PRAGMA busy_timeout = 0;");
    try {
      truncate.get();
      state = frames.get();
    } catch {} finally {
      db.exec("PRAGMA busy_timeout = 5000;");
    }
  }`;

const isLocalMmapSafe = Effect.fnUntraced(function* (filename: string) {
  if (filename === "" || filename === ":memory:") return false;
  if (!SIXTY_FOUR_BIT_ARCHS.has(yield* HostProcess.Architecture)) return false;
  if ((yield* HostProcess.Platform) === "linux") {
    const type = yield* Effect.promise(() =>
      NodeFSP.statfs(filename)
        .catch(() => {
          const slash = Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\"));
          return NodeFSP.statfs(slash > 0 ? filename.slice(0, slash) : ".");
        })
        .then(
          (stats) => stats.type,
          () => undefined,
        ),
    );
    if (type === NFS_SUPER_MAGIC) return false;
  }
  return true;
});

/** Resolves RAM-scaled mmap_size (readers + writers) and writer cache_size on local disks. */
export const resolveWorkerPragmas = Effect.fnUntraced(function* (
  filename: string,
  role: "reader" | "writer",
  readOnly: boolean,
) {
  const totalMemory = yield* HostProcess.TotalMemoryBytes;
  const totalMemBytes = totalMemory();
  const writerCacheKiB =
    role === "writer" && !readOnly
      ? totalMemBytes >= LARGE_RAM_BYTES
        ? WRITER_CACHE_LARGE_RAM_KIB
        : WRITER_CACHE_BASE_KIB
      : 0;

  let mmapSize = 0;
  if (totalMemBytes >= MMAP_MIN_RAM_BYTES && (yield* isLocalMmapSafe(filename))) {
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") {
      const dbBytes = yield* Effect.promise(() =>
        NodeFSP.stat(filename).then(
          (stats) => stats.size,
          () => 0,
        ),
      );
      mmapSize = dbBytes > WINDOWS_MMAP_MAX_DB_BYTES ? 0 : MMAP_WINDOWS_BYTES;
    } else {
      mmapSize = totalMemBytes >= LARGE_RAM_BYTES ? MMAP_LARGE_RAM_BYTES : MMAP_STANDARD_BYTES;
    }
  }
  return { mmapSize, writerCacheKiB };
});
