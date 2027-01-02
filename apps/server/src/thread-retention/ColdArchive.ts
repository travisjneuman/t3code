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
const COLD_ARCHIVE_STATS_CACHE_TTL_MS = 60_000;
const COLD_ARCHIVE_SHARD_CONCURRENCY = 4;
const COLD_ARCHIVE_STAT_CONCURRENCY = 16;
const COLD_ARCHIVE_GC_DEFAULT_MIN_AGE_MS = 60 * 60 * 1000;
const SHA256_FILENAME_RE = /^([0-9a-f]{64})\.(?:zst|gz)$/;

let registeredColdArchiveStateDir: string | undefined;

export function setColdArchiveStateDir(stateDir: string | undefined): void {
  registeredColdArchiveStateDir = stateDir;
}

export function getColdArchiveStateDir(): string | undefined {
  return registeredColdArchiveStateDir;
}

interface CachedColdArchiveStats {
  readonly value: ColdArchiveStats;
  readonly expiresAtMs: number;
}

const coldArchiveStatsCache = new Map<string, CachedColdArchiveStats>();
const coldArchiveStatsInFlight = new Map<string, Promise<ColdArchiveStats>>();

function invalidateColdArchiveStatsCache(baseDir: string): void {
  coldArchiveStatsCache.delete(baseDir);
}

const zstdCompressAsync =
  typeof (NodeZlib as { readonly zstdCompress?: unknown }).zstdCompress === "function"
    ? NodeUtil.promisify(NodeZlib.zstdCompress)
    : undefined;
const zstdDecompressAsync =
  typeof (NodeZlib as { readonly zstdDecompress?: unknown }).zstdDecompress === "function"
    ? NodeUtil.promisify(NodeZlib.zstdDecompress)
    : undefined;
const gzipAsync = NodeUtil.promisify(NodeZlib.gzip);
const gunzipAsync = NodeUtil.promisify(NodeZlib.gunzip);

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
      invalidateColdArchiveStatsCache(baseDir);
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
      invalidateColdArchiveStatsCache(baseDir);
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
 * Asynchronously resolves a cold-archive marker back to its exact original UTF-8 text
 * using libuv worker-pool decompression so callers avoid blocking the Node event loop.
 */
export async function resolveOutputAsync(baseDir: string, value: string): Promise<string> {
  const marker = parseColdArchiveMarker(value);
  if (marker === null) return value;
  try {
    const filePath = archiveFilePath(baseDir, marker.codec, marker.sha256);
    const compressed = await NodeFS.promises.readFile(filePath);
    let raw: Buffer;
    if (marker.codec === "zstd") {
      if (zstdDecompressAsync === undefined) return value;
      raw = await zstdDecompressAsync(compressed);
    } else {
      raw = await gunzipAsync(compressed);
    }
    if (raw.byteLength !== marker.bytes) return value;
    return raw.toString("utf8");
  } catch {
    return value;
  }
}

/**
 * Resolves a cold-archived `output` or `file_change` diff field on a single fetched turn item on demand.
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
  if (item.type === "file_change") {
    const diffStr =
      typeof item.diffStr === "string" ? resolveOutput(baseDir, item.diffStr) : item.diffStr;
    const oldStr =
      typeof item.oldStr === "string" ? resolveOutput(baseDir, item.oldStr) : item.oldStr;
    const newStr =
      typeof item.newStr === "string" ? resolveOutput(baseDir, item.newStr) : item.newStr;
    if (diffStr === item.diffStr && oldStr === item.oldStr && newStr === item.newStr) {
      return item;
    }
    return {
      ...item,
      ...(diffStr !== undefined ? { diffStr } : {}),
      ...(oldStr !== undefined ? { oldStr } : {}),
      ...(newStr !== undefined ? { newStr } : {}),
    };
  }
  return item;
}

export interface ColdArchiveStats {
  readonly files: number;
  readonly compressedBytes: number;
}

async function computeColdArchiveStats(baseDir: string): Promise<ColdArchiveStats> {
  const root = NodePath.join(baseDir, COLD_ARCHIVE_DIR_NAME);
  let shards: ReadonlyArray<NodeFS.Dirent>;
  try {
    shards = await NodeFS.promises.readdir(root, { withFileTypes: true });
  } catch {
    return { files: 0, compressedBytes: 0 };
  }
  const shardDirs = shards.filter((shard) => shard.isDirectory()).map((shard) => shard.name);
  let files = 0;
  let compressedBytes = 0;

  for (let i = 0; i < shardDirs.length; i += COLD_ARCHIVE_SHARD_CONCURRENCY) {
    const batch = shardDirs.slice(i, i + COLD_ARCHIVE_SHARD_CONCURRENCY);
    const shardTotals = await Promise.all(
      batch.map(async (shardName) => {
        const shardPath = NodePath.join(root, shardName);
        let entries: ReadonlyArray<NodeFS.Dirent>;
        try {
          entries = await NodeFS.promises.readdir(shardPath, { withFileTypes: true });
        } catch {
          return { files: 0, compressedBytes: 0 };
        }
        const archiveFiles = entries
          .filter(
            (entry) =>
              entry.isFile() && (entry.name.endsWith(".zst") || entry.name.endsWith(".gz")),
          )
          .map((entry) => NodePath.join(shardPath, entry.name));
        let shardFiles = 0;
        let shardBytes = 0;
        for (let j = 0; j < archiveFiles.length; j += COLD_ARCHIVE_STAT_CONCURRENCY) {
          const statBatch = archiveFiles.slice(j, j + COLD_ARCHIVE_STAT_CONCURRENCY);
          const sizes = await Promise.all(
            statBatch.map(async (filePath) => {
              try {
                const stat = await NodeFS.promises.stat(filePath);
                return stat.size;
              } catch {
                // Ignore entries removed concurrently.
                return null;
              }
            }),
          );
          for (const size of sizes) {
            if (size !== null) {
              shardFiles += 1;
              shardBytes += size;
            }
          }
        }
        return { files: shardFiles, compressedBytes: shardBytes };
      }),
    );
    for (const total of shardTotals) {
      files += total.files;
      compressedBytes += total.compressedBytes;
    }
  }
  return { files, compressedBytes };
}

/** Reads cold archive size asynchronously with a 60s cache to avoid blocking the event loop. */
export async function coldArchiveStats(baseDir: string, nowMs?: number): Promise<ColdArchiveStats> {
  if (nowMs !== undefined) {
    const cached = coldArchiveStatsCache.get(baseDir);
    if (cached !== undefined && nowMs < cached.expiresAtMs) {
      return cached.value;
    }
  }
  const pending = coldArchiveStatsInFlight.get(baseDir);
  if (pending !== undefined) return pending;

  const probe = computeColdArchiveStats(baseDir)
    .then((value) => {
      if (nowMs !== undefined) {
        coldArchiveStatsCache.set(baseDir, {
          value,
          expiresAtMs: nowMs + COLD_ARCHIVE_STATS_CACHE_TTL_MS,
        });
      }
      return value;
    })
    .finally(() => {
      coldArchiveStatsInFlight.delete(baseDir);
    });
  coldArchiveStatsInFlight.set(baseDir, probe);
  return probe;
}

export interface ColdArchiveGcResult {
  readonly removedFiles: number;
  readonly removedBytes: number;
}

/**
 * Removes unreferenced cold-archive files older than `minAgeMs` (default 1h grace period
 * so in-flight writes are never swept). Never throws on missing directories or races.
 */
export async function gcColdArchive(
  baseDir: string,
  referencedSha256s: ReadonlySet<string>,
  options: { readonly nowMs: number; readonly minAgeMs?: number },
): Promise<ColdArchiveGcResult> {
  const root = NodePath.join(baseDir, COLD_ARCHIVE_DIR_NAME);
  const cutoffMs =
    options.nowMs - Math.max(0, options.minAgeMs ?? COLD_ARCHIVE_GC_DEFAULT_MIN_AGE_MS);
  let shards: ReadonlyArray<NodeFS.Dirent>;
  try {
    shards = await NodeFS.promises.readdir(root, { withFileTypes: true });
  } catch {
    return { removedFiles: 0, removedBytes: 0 };
  }
  let removedFiles = 0;
  let removedBytes = 0;
  for (const shard of shards) {
    if (!shard.isDirectory()) continue;
    const shardPath = NodePath.join(root, shard.name);
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = await NodeFS.promises.readdir(shardPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = SHA256_FILENAME_RE.exec(entry.name);
      if (match === null) continue;
      if (referencedSha256s.has(match[1]!)) continue;
      const filePath = NodePath.join(shardPath, entry.name);
      try {
        const stat = await NodeFS.promises.stat(filePath);
        if (stat.mtimeMs > cutoffMs) continue;
        await NodeFS.promises.rm(filePath, { force: true });
        removedFiles += 1;
        removedBytes += stat.size;
      } catch {
        // Ignore concurrent removals.
      }
    }
  }
  if (removedFiles > 0) {
    invalidateColdArchiveStatsCache(baseDir);
  }
  return { removedFiles, removedBytes };
}
