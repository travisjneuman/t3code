/**
 * Fork add-on(serve-efficiency): SQLite writer worker cache/mmap tuning (64 MiB page
 * cache and 256 MiB mmap on 64-bit non-NFS hosts), extracted from
 * `packages/shared/src/nodeSqliteClient.ts`.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem has no statfs, and its layer is not a dependency of this client.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";

import * as HostProcess from "./HostProcess.ts";

const WRITER_CACHE_KIB = 64 * 1024;
const WRITER_MMAP_BYTES = 256 * 1024 * 1024;
const SIXTY_FOUR_BIT_ARCHS = new Set(["x64", "arm64", "ppc64", "s390x", "loong64", "riscv64"]);
const NFS_SUPER_MAGIC = 0x6969;

/** Inline worker JS snippet applied when opening a writable SQLite worker connection. */
export const WRITER_WORKER_PRAGMA_JS = `next.exec("PRAGMA cache_size = -${WRITER_CACHE_KIB};");
    if (workerData.mmapSize > 0) next.exec("PRAGMA mmap_size = " + workerData.mmapSize + ";");`;

/** Enables 256 MiB SQLite mmap on 64-bit non-NFS hosts for writable worker connections. */
export const resolveWriterMmapSize = Effect.fnUntraced(function* (
  filename: string,
  enabled: boolean,
) {
  if (!enabled) return 0;
  if (!SIXTY_FOUR_BIT_ARCHS.has(yield* HostProcess.Architecture)) return 0;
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
    if (type === NFS_SUPER_MAGIC) return 0;
  }
  return WRITER_MMAP_BYTES;
});
