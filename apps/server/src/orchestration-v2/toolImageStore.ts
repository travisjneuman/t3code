// oxlint-disable effecttsgo/node-builtin-import -- content-addressed disk store for offloaded tool output images.
/**
 * Content-addressed disk store for served tool output images.
 * Stored under `<stateDir>/tool-images/<first-2-hex-of-sha256>/<sha256>.<ext>`.
 * Fork add-on: thread-retention.
 *
 * @module orchestration-v2/toolImageStore
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { MAX_TOOL_OUTPUT_IMAGES, readToolOutputImage } from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";

const TOOL_IMAGES_DIR_NAME = "tool-images";
const TOOL_IMAGE_OFFLOAD_MIN_BASE64_LENGTH = 4 * 1024;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const BASE64_BODY_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

let registeredStateDir: string | undefined;

export function setToolImageStateDir(stateDir: string | undefined): void {
  registeredStateDir = stateDir;
}

export function getToolImageStateDir(): string | undefined {
  return registeredStateDir;
}

export type ToolImageExtension = "png" | "jpeg" | "webp" | "gif" | "bin";

export function imageExtensionForMimeType(mimeType: string): ToolImageExtension {
  const normalized = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  switch (normalized) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpeg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return "bin";
  }
}

function toolImageFilePath(stateDir: string, sha256: string, mimeType: string): string {
  const normalizedSha = sha256.toLowerCase();
  const ext = imageExtensionForMimeType(mimeType);
  return NodePath.join(
    stateDir,
    TOOL_IMAGES_DIR_NAME,
    normalizedSha.slice(0, 2),
    `${normalizedSha}.${ext}`,
  );
}

export interface StoredToolOutputImage {
  readonly toolImageSha256: string;
  readonly bytes: number;
}

function decodeAndHashBase64(base64Data: string): {
  readonly buffer: Buffer;
  readonly toolImageSha256: string;
} {
  const buffer = Buffer.from(base64Data, "base64");
  const toolImageSha256 = NodeCrypto.createHash("sha256").update(buffer).digest("hex");
  return { buffer, toolImageSha256 };
}

/**
 * Synchronously writes a base64-encoded tool output image into the content-addressed disk store
 * using an atomic temp-file + rename. Skips disk writes if the content hash already exists.
 */
export function writeToolOutputImageSync(
  stateDir: string,
  mimeType: string,
  base64Data: string,
): StoredToolOutputImage {
  const { buffer, toolImageSha256 } = decodeAndHashBase64(base64Data);
  const targetPath = toolImageFilePath(stateDir, toolImageSha256, mimeType);

  if (!NodeFS.existsSync(targetPath)) {
    NodeFS.mkdirSync(NodePath.dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
    try {
      NodeFS.writeFileSync(tempPath, buffer, { mode: 0o600 });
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

  return { toolImageSha256, bytes: buffer.byteLength };
}

/**
 * Asynchronously writes a base64-encoded tool output image into the content-addressed disk store
 * using an atomic temp-file + rename. Skips disk writes if the content hash already exists.
 */
export async function writeToolOutputImage(
  stateDir: string,
  mimeType: string,
  base64Data: string,
): Promise<StoredToolOutputImage> {
  const { buffer, toolImageSha256 } = decodeAndHashBase64(base64Data);
  const targetPath = toolImageFilePath(stateDir, toolImageSha256, mimeType);

  let exists = false;
  try {
    await NodeFS.promises.access(targetPath);
    exists = true;
  } catch {
    exists = false;
  }

  if (!exists) {
    await NodeFS.promises.mkdir(NodePath.dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
    try {
      await NodeFS.promises.writeFile(tempPath, buffer, { mode: 0o600 });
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

  return { toolImageSha256, bytes: buffer.byteLength };
}

/**
 * Reads an offloaded tool output image from disk, returning null if missing, unreadable,
 * or if `sha256` is not a valid 64-character hex digest.
 */
export async function readToolOutputImageBuffer(
  stateDir: string,
  sha256: string,
  mimeType: string,
): Promise<Buffer | null> {
  if (!SHA256_HEX_PATTERN.test(sha256)) return null;
  try {
    return await NodeFS.promises.readFile(toolImageFilePath(stateDir, sha256, mimeType));
  } catch {
    return null;
  }
}

export function readToolImageSha256(block: unknown): string | null {
  if (!Predicate.isObject(block)) return null;
  const candidate = block.toolImageSha256;
  if (typeof candidate !== "string" || !SHA256_HEX_PATTERN.test(candidate)) return null;
  return candidate.toLowerCase();
}

function isOffloadableBase64(data: string): boolean {
  if (data.length <= TOOL_IMAGE_OFFLOAD_MIN_BASE64_LENGTH) return false;
  const compact = data.includes("\n") || data.includes("\r") ? data.replace(/[\r\n]+/g, "") : data;
  return compact.length > TOOL_IMAGE_OFFLOAD_MIN_BASE64_LENGTH && BASE64_BODY_PATTERN.test(compact);
}

function buildOffloadedImageBlock(
  block: Record<string, unknown>,
  mimeType: string,
  stored: StoredToolOutputImage,
): Record<string, unknown> {
  const { data: _data, source: _source, mimeType: _mimeType, ...rest } = block;
  return {
    ...rest,
    type: "image",
    mimeType,
    toolImageSha256: stored.toolImageSha256,
    bytes: stored.bytes,
  };
}

function offloadBlockSync(block: unknown, stateDir: string): unknown {
  const image = readToolOutputImage(block);
  if (image?.data === undefined || !isOffloadableBase64(image.data) || !Predicate.isObject(block)) {
    return block;
  }
  try {
    const stored = writeToolOutputImageSync(stateDir, image.mimeType, image.data);
    if (stored.bytes <= 0) return block;
    return buildOffloadedImageBlock(block, image.mimeType, stored);
  } catch {
    return block;
  }
}

async function offloadBlockAsync(block: unknown, stateDir: string): Promise<unknown> {
  const image = readToolOutputImage(block);
  if (image?.data === undefined || !isOffloadableBase64(image.data) || !Predicate.isObject(block)) {
    return block;
  }
  try {
    const stored = await writeToolOutputImage(stateDir, image.mimeType, image.data);
    if (stored.bytes <= 0) return block;
    return buildOffloadedImageBlock(block, image.mimeType, stored);
  } catch {
    return block;
  }
}

function offloadArraySync(
  blocks: ReadonlyArray<unknown>,
  stateDir: string,
): ReadonlyArray<unknown> {
  let imageCount = 0;
  let next: Array<unknown> | undefined;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (readToolOutputImage(block) === null) continue;
    imageCount += 1;
    if (imageCount > MAX_TOOL_OUTPUT_IMAGES) break;
    const offloaded = offloadBlockSync(block, stateDir);
    if (offloaded !== block) {
      next ??= blocks.slice();
      next[index] = offloaded;
    }
  }
  return next ?? blocks;
}

async function offloadArrayAsync(
  blocks: ReadonlyArray<unknown>,
  stateDir: string,
): Promise<ReadonlyArray<unknown>> {
  let imageCount = 0;
  let next: Array<unknown> | undefined;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (readToolOutputImage(block) === null) continue;
    imageCount += 1;
    if (imageCount > MAX_TOOL_OUTPUT_IMAGES) break;
    const offloaded = await offloadBlockAsync(block, stateDir);
    if (offloaded !== block) {
      next ??= blocks.slice();
      next[index] = offloaded;
    }
  }
  return next ?? blocks;
}

/**
 * Offloads served inline base64 tool-output images (> 4 KiB) to disk synchronously,
 * replacing them with compact `{ type: "image", mimeType, toolImageSha256, bytes }` markers.
 * Returns `output` by reference when no image was offloaded or no `stateDir` is configured.
 */
export function offloadToolOutputImagesSync(output: unknown, stateDir?: string): unknown {
  const effectiveStateDir = stateDir ?? registeredStateDir;
  if (effectiveStateDir === undefined || output === null || output === undefined) return output;
  if (Array.isArray(output)) {
    return offloadArraySync(output, effectiveStateDir);
  }
  if (Predicate.isObject(output) && Array.isArray(output.content)) {
    const content = offloadArraySync(output.content, effectiveStateDir);
    return content === output.content ? output : { ...output, content };
  }
  return offloadBlockSync(output, effectiveStateDir);
}

/**
 * Async variant of `offloadToolOutputImagesSync` for background migration sweeps.
 */
export async function offloadToolOutputImagesAsync(
  output: unknown,
  stateDir: string,
): Promise<unknown> {
  if (output === null || output === undefined) return output;
  if (Array.isArray(output)) {
    return offloadArrayAsync(output, stateDir);
  }
  if (Predicate.isObject(output) && Array.isArray(output.content)) {
    const content = await offloadArrayAsync(output.content, stateDir);
    return content === output.content ? output : { ...output, content };
  }
  return offloadBlockAsync(output, stateDir);
}

const TOOL_IMAGE_FILENAME_RE = /^([0-9a-f]{64})\.(?:png|jpeg|webp|gif|bin)$/;
const TOOL_IMAGE_GC_DEFAULT_MIN_AGE_MS = 60 * 60 * 1000;

export interface ToolImageGcResult {
  readonly removedFiles: number;
  readonly removedBytes: number;
}

/**
 * Removes unreferenced offloaded tool images older than `minAgeMs` (default 1h grace).
 */
export async function gcToolImages(
  stateDir: string,
  referencedSha256s: ReadonlySet<string>,
  options: { readonly nowMs: number; readonly minAgeMs?: number },
): Promise<ToolImageGcResult> {
  const root = NodePath.join(stateDir, TOOL_IMAGES_DIR_NAME);
  const cutoffMs =
    options.nowMs - Math.max(0, options.minAgeMs ?? TOOL_IMAGE_GC_DEFAULT_MIN_AGE_MS);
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
      const match = TOOL_IMAGE_FILENAME_RE.exec(entry.name);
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
  return { removedFiles, removedBytes };
}
