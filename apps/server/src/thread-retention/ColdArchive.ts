// oxlint-disable effecttsgo/node-builtin-import -- synchronous content-addressed zstd cold archive I/O for low-latency on-demand item reads.
/**
 * Content-addressed lossless cold archive for old worker tool outputs.
 * Stored under `<baseDir>/cold-archive/<first-2-hex-of-sha256>/<sha256>.zst`
 * (or `.gz` if zstd is unavailable). Fork add-on: thread retention.
 *
 * @module thread-retention/ColdArchive
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import {
  formatColdArchiveMarker,
  parseColdArchiveMarker,
  type ColdArchiveCodec,
} from "@t3tools/contracts/forkExports";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

const COLD_ARCHIVE_DIR_NAME = "cold-archive";

const zstdCompressAsync =
  typeof (NodeZlib as { readonly zstdCompress?: unknown }).zstdCompress === "function"
    ? NodeUtil.promisify(NodeZlib.zstdCompress)
    : undefined;
const gzipAsync = NodeUtil.promisify(NodeZlib.gzip);

function hasZstd(): boolean {
  return (
    typeof (NodeZlib as { readonly zstdCompressSync?: unknown }).zstdCompressSync === "function" &&
    typeof (NodeZlib as { readonly zstdDecompressSync?: unknown }).zstdDecompressSync === "function"
  );
}

function hasAsyncZstd(): boolean {
  return (
    zstdCompressAsync !== undefined &&
    typeof (NodeZlib as { readonly zstdDecompressSync?: unknown }).zstdDecompressSync === "function"
  );
}

function extensionForCodec(codec: ColdArchiveCodec): "zst" | "gz" {
  return codec === "zstd" ? "zst" : "gz";
}

function archiveFilePath(baseDir: string, codec: ColdArchiveCodec, sha256: string): string {
  return NodePath.join(
    baseDir,
    COLD_ARCHIVE_DIR_NAME,
    sha256.slice(0, 2),
    `${sha256}.${extensionForCodec(codec)}`,
  );
}

export interface ArchiveOutputOptions {
  readonly json?: boolean;
}

/**
 * Compresses and writes UTF-8 text into the content-addressed cold archive atomically.
 * Skips compression and disk writes when the content hash is already stored.
 */
export function archiveOutput(
  baseDir: string,
  text: string,
  options?: ArchiveOutputOptions,
): string {
  const utf8 = Buffer.from(text, "utf8");
  const sha256 = NodeCrypto.createHash("sha256").update(utf8).digest("hex");
  const codec: ColdArchiveCodec = hasZstd() ? "zstd" : "gzip";
  const targetPath = archiveFilePath(baseDir, codec, sha256);

  if (!NodeFS.existsSync(targetPath)) {
    const shardDir = NodePath.dirname(targetPath);
    NodeFS.mkdirSync(shardDir, { recursive: true });
    const compressed = codec === "zstd" ? NodeZlib.zstdCompressSync(utf8) : NodeZlib.gzipSync(utf8);
    const tempPath = `${targetPath}.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
    try {
      NodeFS.writeFileSync(tempPath, compressed, { mode: 0o600 });
      NodeFS.renameSync(tempPath, targetPath);
    } catch (error) {
      try {
        NodeFS.rmSync(tempPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
      if (!NodeFS.existsSync(targetPath)) throw error;
    }
  }

  return formatColdArchiveMarker({
    codec,
    sha256,
    bytes: utf8.byteLength,
    ...(options?.json === true ? { json: true } : {}),
  });
}

/**
 * Asynchronously compresses and writes UTF-8 text into the content-addressed cold archive.
 * Uses libuv worker-pool compression and async file I/O to avoid stalling the main event loop.
 */
export async function writeColdArchiveEntryAsync(
  baseDir: string,
  text: string,
  options?: ArchiveOutputOptions,
): Promise<string> {
  const utf8 = Buffer.from(text, "utf8");
  const sha256 = NodeCrypto.createHash("sha256").update(utf8).digest("hex");
  const codec: ColdArchiveCodec = hasAsyncZstd() ? "zstd" : "gzip";
  const targetPath = archiveFilePath(baseDir, codec, sha256);

  let exists = false;
  try {
    await NodeFS.promises.access(targetPath);
    exists = true;
  } catch {
    exists = false;
  }

  if (!exists) {
    const shardDir = NodePath.dirname(targetPath);
    await NodeFS.promises.mkdir(shardDir, { recursive: true });
    const compressed = codec === "zstd" ? await zstdCompressAsync!(utf8) : await gzipAsync(utf8);
    const tempPath = `${targetPath}.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
    try {
      await NodeFS.promises.writeFile(tempPath, compressed, { mode: 0o600 });
      await NodeFS.promises.rename(tempPath, targetPath);
    } catch (error) {
      await NodeFS.promises.rm(tempPath, { force: true }).catch(() => undefined);
      try {
        await NodeFS.promises.access(targetPath);
      } catch {
        throw error;
      }
    }
  }

  return formatColdArchiveMarker({
    codec,
    sha256,
    bytes: utf8.byteLength,
    ...(options?.json === true ? { json: true } : {}),
  });
}

/**
 * Transparently resolves a cold-archive marker back to its exact original UTF-8 text.
 * Returns `value` unchanged if it is not a marker or if the archive file is missing/corrupt.
 */
export function resolveOutput(baseDir: string, value: string): string {
  const marker = parseColdArchiveMarker(value);
  if (marker === null) return value;
  try {
    const filePath = archiveFilePath(baseDir, marker.codec, marker.sha256);
    const compressed = NodeFS.readFileSync(filePath);
    let raw: Buffer;
    if (marker.codec === "zstd") {
      if (!hasZstd()) return value;
      raw = NodeZlib.zstdDecompressSync(compressed);
    } else {
      raw = NodeZlib.gunzipSync(compressed);
    }
    if (raw.byteLength !== marker.bytes) return value;
    return raw.toString("utf8");
  } catch {
    return value;
  }
}

/**
 * Resolves a cold-archived `output` field on a single fetched turn item on demand.
 * Never throws; leaves non-marker or unreadable items untouched.
 */
export function resolveColdArchivedOutput(
  baseDir: string,
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem {
  if (item.type === "command_execution" && typeof item.output === "string") {
    const resolved = resolveOutput(baseDir, item.output);
    return resolved === item.output ? item : { ...item, output: resolved };
  }
  if (item.type === "dynamic_tool" && typeof item.output === "string") {
    const marker = parseColdArchiveMarker(item.output);
    if (marker === null) return item;
    const resolved = resolveOutput(baseDir, item.output);
    if (resolved === item.output) return item;
    if (marker.json === true) {
      try {
        return { ...item, output: JSON.parse(resolved) as unknown };
      } catch {
        return { ...item, output: resolved };
      }
    }
    return { ...item, output: resolved };
  }
  return item;
}

export interface ColdArchiveStats {
  readonly files: number;
  readonly compressedBytes: number;
}

export function coldArchiveStats(baseDir: string): ColdArchiveStats {
  const root = NodePath.join(baseDir, COLD_ARCHIVE_DIR_NAME);
  let files = 0;
  let compressedBytes = 0;
  let shards: ReadonlyArray<NodeFS.Dirent>;
  try {
    shards = NodeFS.readdirSync(root, { withFileTypes: true });
  } catch {
    return { files: 0, compressedBytes: 0 };
  }
  for (const shard of shards) {
    if (!shard.isDirectory()) continue;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(NodePath.join(root, shard.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || (!entry.name.endsWith(".zst") && !entry.name.endsWith(".gz"))) {
        continue;
      }
      try {
        const stat = NodeFS.statSync(NodePath.join(root, shard.name, entry.name));
        files += 1;
        compressedBytes += stat.size;
      } catch {
        // Ignore entries removed concurrently.
      }
    }
  }
  return { files, compressedBytes };
}
