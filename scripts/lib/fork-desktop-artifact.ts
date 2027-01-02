// oxlint-disable effecttsgo/node-builtin-import -- APFS copy-on-write clones, selective ASAR reads, and SHA-256 hashing use Node APIs.
// The fork's pieces of the desktop artifact build, imported once by
// scripts/build-desktop-artifact.ts as `Fork`.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import {
  createPackageWithOptions,
  extractFile,
  getRawHeader,
  uncache,
  type DirectoryRecord,
} from "@electron/asar";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import desktopPackageJson from "../../apps/desktop/package.json" with { type: "json" };
import serverPackageJson from "../../apps/server/package.json" with { type: "json" };
import type { databaseMigrationManifest } from "../../apps/server/src/persistence/ForkMigrations.ts";
import { findEsmImportsOfExternalPackages } from "./cli-executable-imports.ts";

// fork-addons:begin export only
import {
  forkAppScheme, // Fork add-on(identity)
  REMOTE_APP_DISTRIBUTION, // Fork add-on(identity)
} from "../../apps/desktop/src/remote-apps/RemoteAppDistribution.ts";
import { resolveForkDesktopBuildIconAssets } from "./fork-brand-assets.ts"; // Fork add-on(ndev-icons)
import { withCheckoutBuildLock } from "./fork-checkout-build-lock.ts"; // Fork add-on(upstream-sync)
export {
  forkAppScheme, // Fork add-on(identity)
  REMOTE_APP_DISTRIBUTION, // Fork add-on(identity)
} from "../../apps/desktop/src/remote-apps/RemoteAppDistribution.ts";
export { resolveForkDesktopBuildIconAssets as resolveDesktopBuildIconAssets } from "./fork-brand-assets.ts"; // Fork add-on(ndev-icons)
export { withCheckoutBuildLock } from "./fork-checkout-build-lock.ts"; // Fork add-on(upstream-sync)
// fork-addons:end

export const DESKTOP_APP_ID = REMOTE_APP_DISTRIBUTION.appId;

export function resolveDesktopProductName(_version: string): string {
  return REMOTE_APP_DISTRIBUTION.baseName;
}

export type DatabaseMigrationManifest = typeof databaseMigrationManifest;
export type ForkBuildPlatform = "mac" | "linux" | "win";
export type ForkBuildArch = "arm64" | "x64" | "universal";

export interface ForkDatabaseMigrationsModule {
  readonly databaseMigrationManifest: DatabaseMigrationManifest;
}

export interface ForkMacStageMetadata {
  readonly t3codeDatabaseMigrations?: DatabaseMigrationManifest;
  readonly t3codeOverlayBaseHash?: string;
}

export class ForkCliExecutableImportError extends Schema.TaggedError<ForkCliExecutableImportError>()(
  "ForkCliExecutableImportError",
  {
    serverDistDir: Schema.String,
    violations: Schema.Array(
      Schema.Struct({
        file: Schema.String,
        specifiers: Schema.Array(Schema.String),
      }),
    ),
  },
) {
  override get message(): string {
    if (this.violations.length === 0) {
      return `No server bundle (.mjs) files found in ${this.serverDistDir}; cannot verify CLI single-executable imports.`;
    }
    const details = this.violations
      .map(({ file, specifiers }) => `  - ${file}: ${specifiers.join(", ")}`)
      .join("\n");
    return [
      `Server CLI bundle in ${this.serverDistDir} imports non-builtin packages via ESM, which breaks Node single-executable (SEA) fleet builds:`,
      details,
      "Load file-backed runtime externals through node:module createRequire instead of static/dynamic ESM import, or ensure pure-JS dependencies stay bundled in apps/server/vite.config.ts.",
    ].join("\n");
  }
}

/**
 * Verifies every emitted server/CLI chunk resolves only Node built-ins or relative chunks via ESM,
 * catching SEA-breaking imports (such as `undici` or unbundled packages) during the Mac build
 * before pushing to fleet hosts.
 */
export const verifyCliExecutableImports = Effect.fn(
  "fork.desktopArtifact.verifyCliExecutableImports",
)(function* (serverDistDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bundleFiles = (yield* fs.readDirectory(serverDistDir))
    .filter((entry) => entry.endsWith(".mjs"))
    .sort();
  if (bundleFiles.length === 0) {
    return yield* new ForkCliExecutableImportError({ serverDistDir, violations: [] });
  }
  const violations: Array<{ readonly file: string; readonly specifiers: ReadonlyArray<string> }> =
    [];
  for (const file of bundleFiles) {
    const source = yield* fs.readFileString(path.join(serverDistDir, file));
    const specifiers = findEsmImportsOfExternalPackages(source);
    if (specifiers.length > 0) {
      violations.push({ file, specifiers });
    }
  }
  if (violations.length > 0) {
    return yield* new ForkCliExecutableImportError({ serverDistDir, violations });
  }
  yield* Effect.log(
    `[desktop-artifact] Verified SEA CLI imports across ${String(bundleFiles.length)} server bundle module(s).`,
  );
});

// Fast local Mac builds skip unpacking static web client assets and desktop resources during
// the bundle self-check while still verifying the asar header and booting bin.mjs in isolation.
const FAST_SELF_CHECK_SKIPPED_DIRS = new Set(["apps/server/dist/client", "apps/desktop/resources"]);

function isAsarDirectoryEntry(entry: unknown): entry is DirectoryRecord {
  return typeof entry === "object" && entry !== null && "files" in entry;
}

function isAsarLinkEntry(
  entry: unknown,
): entry is { readonly link: string; readonly unpacked?: boolean } {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "link" in entry &&
    typeof (entry as { link: unknown }).link === "string"
  );
}

function isAsarFileEntry(entry: unknown): entry is {
  readonly offset?: string;
  readonly size: number;
  readonly unpacked?: boolean;
  readonly executable?: boolean;
} {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "size" in entry &&
    typeof (entry as { size: unknown }).size === "number" &&
    !("files" in entry) &&
    !("link" in entry)
  );
}

function lookupAsarEntry(root: DirectoryRecord, segments: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (!isAsarDirectoryEntry(current)) return undefined;
    current = current.files[segment];
  }
  return current;
}

export async function extractAsarForSelfCheck(
  asarPath: string,
  destDir: string,
  path: Path.Path,
  hostPlatform: string,
): Promise<void> {
  const { header, headerSize } = getRawHeader(asarPath);
  const dataStart = 8 + headerSize;
  const unpackedRoot = `${asarPath}.unpacked`;

  // Verify the packaged web client entry exists in the asar header without unpacking its 150+ MB assets.
  const clientDir = lookupAsarEntry(header, ["apps", "server", "dist", "client"]);
  if (clientDir !== undefined) {
    const clientIndex = lookupAsarEntry(header, ["apps", "server", "dist", "client", "index.html"]);
    if (!isAsarFileEntry(clientIndex) || clientIndex.size <= 0) {
      throw new Error("Expected a non-empty apps/server/dist/client/index.html in app.asar.");
    }
  }

  const dirsToCreate: string[] = [destDir];
  const filesToExtract: Array<{
    readonly relPath: string;
    readonly targetPath: string;
    readonly offset: number;
    readonly size: number;
    readonly unpacked: boolean;
    readonly executable: boolean;
  }> = [];
  const symlinksToCreate: Array<{
    readonly relPath: string;
    readonly targetPath: string;
    readonly link: string;
  }> = [];

  const ensureWithinDest = (targetPath: string, label: string): void => {
    const rel = path.relative(destDir, targetPath);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`Refusing to extract ${label}: target ${targetPath} escapes ${destDir}.`);
    }
  };

  const walk = (directory: DirectoryRecord, parentRel: string): void => {
    for (const [name, entry] of Object.entries(directory.files)) {
      const relPath = parentRel.length === 0 ? name : `${parentRel}/${name}`;
      if (FAST_SELF_CHECK_SKIPPED_DIRS.has(relPath)) continue;
      const targetPath = path.resolve(destDir, relPath);
      ensureWithinDest(targetPath, relPath);

      if (isAsarDirectoryEntry(entry)) {
        dirsToCreate.push(targetPath);
        walk(entry, relPath);
      } else if (isAsarLinkEntry(entry)) {
        symlinksToCreate.push({ relPath, targetPath, link: entry.link });
      } else if (isAsarFileEntry(entry)) {
        filesToExtract.push({
          relPath,
          targetPath,
          offset: Number.parseInt(entry.offset ?? "0", 10),
          size: entry.size,
          unpacked: entry.unpacked === true,
          executable: entry.executable === true,
        });
      }
    }
  };

  walk(header, "");

  for (const dirPath of dirsToCreate) {
    await NodeFSP.mkdir(dirPath, { recursive: true });
  }

  const fh = await NodeFSP.open(asarPath, "r");
  try {
    for (const file of filesToExtract) {
      if (file.unpacked) {
        const unpackedSrc = path.join(unpackedRoot, file.relPath);
        await NodeFSP.copyFile(unpackedSrc, file.targetPath, NodeFS.constants.COPYFILE_FICLONE);
      } else if (file.size <= 0) {
        await NodeFSP.writeFile(file.targetPath, Buffer.alloc(0));
      } else {
        const buffer = Buffer.allocUnsafe(file.size);
        let bytesRead = 0;
        while (bytesRead < file.size) {
          const chunk = await fh.read(
            buffer,
            bytesRead,
            file.size - bytesRead,
            dataStart + file.offset + bytesRead,
          );
          if (chunk.bytesRead === 0) {
            throw new Error(`Unexpected EOF while reading ${file.relPath} from ${asarPath}.`);
          }
          bytesRead += chunk.bytesRead;
        }
        await NodeFSP.writeFile(file.targetPath, buffer);
      }
      if (file.executable) {
        await NodeFSP.chmod(file.targetPath, 0o755);
      }
    }
  } finally {
    await fh.close();
  }

  for (const link of symlinksToCreate) {
    const normalizedLink = link.link.replace(/^[/\\]+/u, "");
    const resolvedLinkTarget = path.resolve(destDir, normalizedLink);
    ensureWithinDest(resolvedLinkTarget, `${link.relPath} -> ${link.link}`);
    await NodeFSP.mkdir(path.dirname(link.targetPath), { recursive: true });
    await NodeFSP.rm(link.targetPath, { recursive: true, force: true });
    if (hostPlatform === "win32") {
      await NodeFSP.symlink(resolvedLinkTarget, link.targetPath, "junction");
    } else {
      const relativeTarget = path.relative(path.dirname(link.targetPath), resolvedLinkTarget);
      await NodeFSP.symlink(relativeTarget, link.targetPath);
    }
  }
}

export class ForkSelfCheckExtractError extends Schema.TaggedError<ForkSelfCheckExtractError>()(
  "ForkSelfCheckExtractError",
  {
    asarPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not selectively extract ${this.asarPath} for the bundle self-containment check: ${String(this.cause)}`;
  }
}

export const tryExtractAsarForFastSelfCheck = Effect.fn(
  "fork.desktopArtifact.tryExtractAsarForFastSelfCheck",
)(function* (asarPath: string, probeApp: string) {
  const fastLocalPackageEnv = yield* Config.String("T3CODE_FAST_LOCAL_PACKAGE").pipe(
    Config.withDefault(""),
  );
  const stampMigrationsEnv = yield* Config.String("T3CODE_STAMP_MIGRATIONS").pipe(
    Config.withDefault(""),
  );
  const fastLocalPackage =
    fastLocalPackageEnv === "1" || (fastLocalPackageEnv !== "0" && stampMigrationsEnv === "1");
  if (!fastLocalPackage) return false;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  yield* Effect.tryPromise({
    try: () => extractAsarForSelfCheck(asarPath, probeApp, path, hostPlatform),
    catch: (cause) => new ForkSelfCheckExtractError({ asarPath, cause }),
  });
  return true;
});

// A reused server bundle may have different migrations; stamp only fresh or caller-verified Mac builds.
export const loadMacMigrations = Effect.fn("fork.desktopArtifact.loadMacMigrations")(
  function* (options: { readonly platform: ForkBuildPlatform; readonly skipBuild: boolean }) {
    const stampMigrations =
      (yield* Config.String("T3CODE_STAMP_MIGRATIONS").pipe(Config.withDefault(""))) === "1";
    if (options.platform !== "mac" || (options.skipBuild && !stampMigrations)) {
      return undefined;
    }
    return yield* Effect.promise(
      () => import("../../apps/server/src/persistence/ForkMigrations.ts"),
    );
  },
);

export function macStagePackageMetadata(
  databaseMigrations: ForkDatabaseMigrationsModule | undefined,
  overlayBaseHash: string | undefined,
): ForkMacStageMetadata {
  return {
    ...(databaseMigrations
      ? { t3codeDatabaseMigrations: databaseMigrations.databaseMigrationManifest }
      : {}),
    ...(overlayBaseHash !== undefined ? { t3codeOverlayBaseHash: overlayBaseHash } : {}),
  };
}

const MAC_OVERLAY_FORMAT_VERSION = "t3code-mac-overlay-v3";
const MAC_OVERLAY_VERSION_PATTERN = /^[0-9A-Za-z._+-]+$/u;
const ASAR_UNPACK_GLOB_METACHARS = /[\\*?[\]{}(),]/;
const PREBUILT_ICNS_MTIME_TOLERANCE_MS = 2_000;

function buildServerCompileCacheRunnerSource(
  helperPath: string,
  clonedResourcesDir: string,
): string {
  return `require(${JSON.stringify(helperPath)}).generatePreparedServerCache(${JSON.stringify(clonedResourcesDir)}).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})\n`;
}

async function hashFileOrMissing(filePath: string): Promise<string> {
  try {
    const bytes = await NodeFSP.readFile(filePath);
    return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  } catch {
    return "missing";
  }
}

async function hashDirectoryTree(rootDir: string, path: Path.Path): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  const walk = async (currentDir: string): Promise<boolean> => {
    let entries: NodeFS.Dirent[];
    try {
      entries = await NodeFSP.readdir(currentDir, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replaceAll("\\", "/");
      if (entry.isDirectory()) {
        hash.update(`dir:${relPath}\0`);
        await walk(fullPath);
      } else if (entry.isFile()) {
        const bytes = await NodeFSP.readFile(fullPath);
        hash.update(`file:${relPath}:${String(bytes.byteLength)}\0`);
        hash.update(bytes);
        hash.update("\0");
      } else if (entry.isSymbolicLink()) {
        const target = await NodeFSP.readlink(fullPath);
        hash.update(`link:${relPath}->${target}\0`);
      }
    }
    return true;
  };
  const exists = await walk(rootDir);
  return exists ? hash.digest("hex") : "missing";
}

/** Reuses a prebuilt sibling `app-icon.icns` + PNG to skip serial `sips` calls when up-to-date. */
export const tryStagePrebuiltMacIcons = Effect.fn("fork.desktopArtifact.tryStagePrebuiltMacIcons")(
  function* (stageResourcesDir: string, sourcePng: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const prebuiltIcnsPath = path.join(path.dirname(sourcePng), "app-icon.icns");
    const [pngStatOpt, icnsStatOpt] = yield* Effect.all([
      fs.stat(sourcePng).pipe(Effect.option),
      fs.stat(prebuiltIcnsPath).pipe(Effect.option),
    ]);
    if (Option.isNone(pngStatOpt) || Option.isNone(icnsStatOpt)) return false;
    const pngStat = pngStatOpt.value;
    const icnsStat = icnsStatOpt.value;
    if (icnsStat.type !== "File" || Number(icnsStat.size) <= 0) return false;
    const pngMtimeMs = Option.map(pngStat.mtime, (date) => date.getTime()).pipe(
      Option.getOrElse(() => Number.NaN),
    );
    const icnsMtimeMs = Option.map(icnsStat.mtime, (date) => date.getTime()).pipe(
      Option.getOrElse(() => Number.NaN),
    );
    if (
      Number.isFinite(pngMtimeMs) &&
      Number.isFinite(icnsMtimeMs) &&
      icnsMtimeMs + PREBUILT_ICNS_MTIME_TOLERANCE_MS < pngMtimeMs
    ) {
      return false;
    }

    const iconPngPath = path.join(stageResourcesDir, "icon.png");
    const iconIcnsPath = path.join(stageResourcesDir, "icon.icns");
    yield* fs.remove(iconPngPath, { force: true }).pipe(Effect.ignore);
    yield* fs.remove(iconIcnsPath, { force: true }).pipe(Effect.ignore);
    yield* fs.copyFile(sourcePng, iconPngPath);
    yield* fs.copyFile(prebuiltIcnsPath, iconIcnsPath);
    yield* Effect.log(
      `[desktop-artifact] Reused prebuilt macOS icon (${prebuiltIcnsPath}); skipped sips/iconutil.`,
    );
    return true;
  },
);

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeOverlayBasePackageJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function canonicalJsonString(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonString(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJsonString(entryValue)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const spawnAndCollectOutput = Effect.fn("fork.desktopArtifact.spawnAndCollectOutput")(function* (
  command: ChildProcess.Command,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode } as const;
});

const resolveGitTreeHash = Effect.fn("fork.desktopArtifact.resolveGitTreeHash")(function* (
  repoRoot: string,
  treeSpec: string,
) {
  const result = yield* spawnAndCollectOutput(
    ChildProcess.make("git", ["rev-parse", treeSpec], { cwd: repoRoot }),
  ).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "", exitCode: 1 })));
  if (result.exitCode !== 0) return undefined;
  const hash = result.stdout.trim();
  return /^[0-9a-f]{40,64}$/iu.test(hash) ? hash.toLowerCase() : undefined;
});

function resolveMacResourceMonitorRustTargets(arch: ForkBuildArch): ReadonlyArray<string> {
  if (arch === "universal") {
    return ["aarch64-apple-darwin", "x86_64-apple-darwin"];
  }
  return [arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"];
}

export const computeMacOverlayBaseHash = Effect.fn(
  "fork.desktopArtifact.computeMacOverlayBaseHash",
)(function* (input: {
  readonly repoRoot: string;
  readonly electronVersion: string;
  readonly arch: ForkBuildArch;
  readonly signed: boolean;
  readonly appId: string;
  readonly productName: string;
  readonly packageName: string;
  readonly workspaceCatalog: Readonly<Record<string, string>>;
  readonly workspaceOverrides: Readonly<Record<string, string>>;
  readonly workspacePatchedDependencies: Readonly<Record<string, string>>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let resourceMonitorFingerprint = yield* resolveGitTreeHash(
    input.repoRoot,
    "HEAD:native/resource-monitor",
  );
  if (resourceMonitorFingerprint === undefined) {
    const executableName = "t3-resource-monitor";
    const rustTargets = resolveMacResourceMonitorRustTargets(input.arch);
    const binaryParts: string[] = [];
    for (const rustTarget of rustTargets) {
      const binaryPath = path.join(
        input.repoRoot,
        "native/resource-monitor/target",
        rustTarget,
        "release",
        executableName,
      );
      const bytes = yield* fs.readFile(binaryPath).pipe(Effect.orElseSucceed(() => undefined));
      if (bytes !== undefined) {
        const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        binaryParts.push(`${rustTarget}:${String(bytes.byteLength)}:${digest}`);
      } else {
        binaryParts.push(`${rustTarget}:missing`);
      }
    }
    resourceMonitorFingerprint = binaryParts.join("|");
  }
  const appleSpeechTreeHash =
    (yield* resolveGitTreeHash(input.repoRoot, "HEAD:native/apple-speech")) ?? "missing";
  const macModifierPairTreeHash =
    (yield* resolveGitTreeHash(input.repoRoot, "HEAD:native/mac-modifier-pair")) ?? "missing";
  const pnpmLockBytes = yield* fs
    .readFile(path.join(input.repoRoot, "pnpm-lock.yaml"))
    .pipe(Effect.orElseSucceed(() => new Uint8Array(0)));
  const pnpmLockSha256 = NodeCrypto.createHash("sha256").update(pnpmLockBytes).digest("hex");
  const [ndevAssetsSha256, ndevAssetCatalogSha256] = yield* Effect.all([
    Effect.promise(() => hashDirectoryTree(path.join(input.repoRoot, "assets/ndev"), path)),
    Effect.promise(() => hashFileOrMissing(path.join(input.repoRoot, "assets/ndev/Assets.car"))),
  ]);
  const devDeps: Record<string, unknown> = desktopPackageJson.devDependencies;
  const devDepsElectron = typeof devDeps.electron === "string" ? devDeps.electron : "";
  const payload = canonicalJsonString({
    format: MAC_OVERLAY_FORMAT_VERSION,
    electronVersion: input.electronVersion || devDepsElectron,
    arch: input.arch,
    signed: input.signed,
    appId: input.appId,
    productName: input.productName,
    packageName: input.packageName,
    resourceMonitor: resourceMonitorFingerprint,
    appleSpeech: appleSpeechTreeHash,
    macModifierPair: macModifierPairTreeHash,
    ndevAssetsSha256,
    ndevAssetCatalogSha256,
    pnpmLockSha256,
    desktopDependencies: desktopPackageJson.dependencies,
    serverDependencies: serverPackageJson.dependencies,
    workspaceCatalog: input.workspaceCatalog,
    workspaceOverrides: input.workspaceOverrides,
    workspacePatchedDependencies: input.workspacePatchedDependencies,
  });
  return NodeCrypto.createHash("sha256").update(payload).digest("hex");
});

export async function extractBaseNodeModulesFromAsar(
  baseAsarPath: string,
  overlayStageDir: string,
  path: Path.Path,
): Promise<readonly string[]> {
  const { header, headerSize } = getRawHeader(baseAsarPath);
  const dataStart = 8 + headerSize;
  const unpackedRoot = `${baseAsarPath}.unpacked`;
  const nodeModulesEntry = lookupAsarEntry(header, ["node_modules"]);
  if (!isAsarDirectoryEntry(nodeModulesEntry)) {
    throw new Error(`Base archive ${baseAsarPath} is missing node_modules.`);
  }

  const dirsToCreate: string[] = [path.join(overlayStageDir, "node_modules")];
  const unpackedRelPaths: string[] = [];
  const filesToExtract: Array<{
    readonly relPath: string;
    readonly targetPath: string;
    readonly offset: number;
    readonly size: number;
    readonly unpacked: boolean;
    readonly executable: boolean;
  }> = [];
  const symlinksToCreate: Array<{
    readonly relPath: string;
    readonly targetPath: string;
    readonly link: string;
  }> = [];

  const ensureWithinStage = (targetPath: string, label: string): void => {
    const rel = path.relative(overlayStageDir, targetPath);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(
        `Refusing to extract ${label}: target ${targetPath} escapes ${overlayStageDir}.`,
      );
    }
  };

  const walk = (directory: DirectoryRecord, parentRel: string): void => {
    for (const [name, entry] of Object.entries(directory.files)) {
      const relPath = `${parentRel}/${name}`;
      const targetPath = path.resolve(overlayStageDir, relPath);
      ensureWithinStage(targetPath, relPath);
      if (isAsarDirectoryEntry(entry)) {
        dirsToCreate.push(targetPath);
        walk(entry, relPath);
      } else if (isAsarLinkEntry(entry)) {
        symlinksToCreate.push({ relPath, targetPath, link: entry.link });
        if (entry.unpacked === true) unpackedRelPaths.push(relPath);
      } else if (isAsarFileEntry(entry)) {
        filesToExtract.push({
          relPath,
          targetPath,
          offset: Number.parseInt(entry.offset ?? "0", 10),
          size: entry.size,
          unpacked: entry.unpacked === true,
          executable: entry.executable === true,
        });
        if (entry.unpacked === true) unpackedRelPaths.push(relPath);
      }
    }
  };

  walk(nodeModulesEntry, "node_modules");

  for (const dirPath of dirsToCreate) {
    await NodeFSP.mkdir(dirPath, { recursive: true });
  }

  const fh = await NodeFSP.open(baseAsarPath, "r");
  try {
    for (const file of filesToExtract) {
      if (file.unpacked) {
        const unpackedSrc = path.join(unpackedRoot, file.relPath);
        await NodeFSP.copyFile(unpackedSrc, file.targetPath, NodeFS.constants.COPYFILE_FICLONE);
      } else if (file.size <= 0) {
        await NodeFSP.writeFile(file.targetPath, Buffer.alloc(0));
      } else {
        const buffer = Buffer.allocUnsafe(file.size);
        let bytesRead = 0;
        while (bytesRead < file.size) {
          const chunk = await fh.read(
            buffer,
            bytesRead,
            file.size - bytesRead,
            dataStart + file.offset + bytesRead,
          );
          if (chunk.bytesRead === 0) {
            throw new Error(`Unexpected EOF while reading ${file.relPath} from ${baseAsarPath}.`);
          }
          bytesRead += chunk.bytesRead;
        }
        await NodeFSP.writeFile(file.targetPath, buffer);
      }
      if (file.executable) {
        await NodeFSP.chmod(file.targetPath, 0o755);
      }
    }
  } finally {
    await fh.close();
  }

  for (const link of symlinksToCreate) {
    const normalizedLink = link.link.replace(/^[/\\]+/u, "");
    const resolvedLinkTarget = path.resolve(overlayStageDir, normalizedLink);
    ensureWithinStage(resolvedLinkTarget, `${link.relPath} -> ${link.link}`);
    await NodeFSP.mkdir(path.dirname(link.targetPath), { recursive: true });
    await NodeFSP.rm(link.targetPath, { recursive: true, force: true });
    const relativeTarget = path.relative(path.dirname(link.targetPath), resolvedLinkTarget);
    await NodeFSP.symlink(relativeTarget, link.targetPath);
  }

  return unpackedRelPaths;
}

export class MacOverlayFastPathError extends Schema.TaggedError<MacOverlayFastPathError>()(
  "MacOverlayFastPathError",
  {
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const tryMacApfsOverlayFastPath = Effect.fn(
  "fork.desktopArtifact.tryMacApfsOverlayFastPath",
)(function* <ERun, RRun, EVerify, RVerify>(input: {
  readonly repoRoot: string;
  readonly stageRoot: string;
  readonly outputDir: string;
  readonly arch: "arm64" | "x64";
  readonly appVersion: string;
  readonly appId: string;
  readonly productName: string;
  readonly packageName: string;
  readonly commitHash: string;
  readonly overlayBaseHash: string;
  readonly databaseMigrations: ForkDatabaseMigrationsModule | undefined;
  readonly distDirs: {
    readonly desktopDist: string;
    readonly desktopResources: string;
    readonly serverDist: string;
  };
  readonly verbose: boolean;
  readonly runCommand: (
    command: ChildProcess.Command,
    options: { readonly label: string; readonly verbose: boolean },
  ) => Effect.Effect<void, ERun, RRun>;
  readonly verifyPackagedBundleIsSelfContained: (input: {
    readonly asarPath: string;
    readonly verbose: boolean;
  }) => Effect.Effect<void, EVerify, RVerify>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const installedBaseApp = path.join("/Applications", `${input.productName}.app`);
  const baseAsarPath = path.join(installedBaseApp, "Contents/Resources/app.asar");
  if (!(yield* fs.exists(baseAsarPath).pipe(Effect.orElseSucceed(() => false)))) {
    yield* Effect.log(
      `[desktop-artifact] APFS overlay skipped: ${installedBaseApp} not found; using full electron-builder.`,
    );
    return null;
  }

  const macOutDir = path.join(input.outputDir, `mac-${input.arch}`);
  const clonedAppPath = path.join(macOutDir, `${input.productName}.app`);
  const overlayStageDir = path.join(input.stageRoot, "overlay-stage");

  return yield* Effect.gen(function* () {
    const basePkgRaw = yield* Effect.try({
      try: () => extractFile(baseAsarPath, "package.json").toString("utf8"),
      catch: (cause) =>
        new MacOverlayFastPathError({
          detail: `Could not read package.json from ${baseAsarPath}: ${String(cause)}`,
          cause,
        }),
    });
    const basePkg = yield* decodeOverlayBasePackageJson(basePkgRaw).pipe(
      Effect.mapError(
        (cause) =>
          new MacOverlayFastPathError({
            detail: `Invalid package.json in ${baseAsarPath}: ${String(cause)}`,
            cause,
          }),
      ),
    );
    if (basePkg.name !== input.packageName) {
      yield* Effect.log(
        `[desktop-artifact] APFS overlay skipped: ${installedBaseApp} package name mismatch; using full electron-builder.`,
      );
      return null;
    }
    if (basePkg.t3codeOverlayBaseHash !== input.overlayBaseHash) {
      yield* Effect.log(
        `[desktop-artifact] APFS overlay cache miss (base hash changed or absent); running full electron-builder to stamp ${input.overlayBaseHash.slice(0, 12)}.`,
      );
      return null;
    }
    if (!MAC_OVERLAY_VERSION_PATTERN.test(input.appVersion)) {
      return yield* new MacOverlayFastPathError({
        detail: `Unsafe appVersion for Info.plist update: ${input.appVersion}`,
      });
    }

    yield* Effect.log(
      `[desktop-artifact] APFS overlay cache HIT (${input.overlayBaseHash.slice(0, 12)}); cloning ${installedBaseApp} with cp -cR...`,
    );

    yield* fs.remove(macOutDir, { recursive: true, force: true }).pipe(Effect.ignore);
    yield* fs.makeDirectory(macOutDir, { recursive: true });
    yield* input.runCommand(ChildProcess.make("cp", ["-cR", installedBaseApp, clonedAppPath]), {
      label: "cp -cR APFS clone installed .app",
      verbose: input.verbose,
    });

    yield* fs.remove(overlayStageDir, { recursive: true, force: true }).pipe(Effect.ignore);
    yield* fs.makeDirectory(path.join(overlayStageDir, "apps/desktop"), { recursive: true });
    yield* fs.makeDirectory(path.join(overlayStageDir, "apps/server"), { recursive: true });

    const unpackedRelPaths = yield* Effect.tryPromise({
      try: () => extractBaseNodeModulesFromAsar(baseAsarPath, overlayStageDir, path),
      catch: (cause) =>
        new MacOverlayFastPathError({
          detail: `Could not extract base node_modules: ${String(cause)}`,
          cause,
        }),
    });
    for (const relPath of unpackedRelPaths) {
      if (ASAR_UNPACK_GLOB_METACHARS.test(relPath)) {
        return yield* new MacOverlayFastPathError({
          detail: `Unpacked node_modules path contains glob metacharacters: ${relPath}`,
        });
      }
    }
    const unpackGlob =
      unpackedRelPaths.length === 0
        ? undefined
        : unpackedRelPaths.length === 1
          ? `**/${unpackedRelPaths[0]!}`
          : `{${unpackedRelPaths.map((relPath) => `**/${relPath}`).join(",")}}`;

    yield* fs.copy(
      input.distDirs.desktopDist,
      path.join(overlayStageDir, "apps/desktop/dist-electron"),
    );
    yield* fs.copy(
      input.distDirs.desktopResources,
      path.join(overlayStageDir, "apps/desktop/resources"),
    );
    yield* fs
      .remove(path.join(overlayStageDir, "apps/desktop/resources/browser-secret"), {
        recursive: true,
        force: true,
      })
      .pipe(Effect.ignore);
    yield* fs.copy(input.distDirs.serverDist, path.join(overlayStageDir, "apps/server/dist"));

    const overlayPackageJson: Record<string, unknown> = {
      ...basePkg,
      version: input.appVersion,
      buildVersion: input.appVersion,
      t3codeCommitHash: input.commitHash,
      t3codeSourceRepositoryPath: input.repoRoot,
      t3codeOverlayBaseHash: input.overlayBaseHash,
    };
    if (input.databaseMigrations !== undefined) {
      overlayPackageJson.t3codeDatabaseMigrations =
        input.databaseMigrations.databaseMigrationManifest;
    } else {
      delete overlayPackageJson.t3codeDatabaseMigrations;
    }
    const overlayPackageJsonString = yield* encodeJsonString(overlayPackageJson);
    yield* fs.writeFileString(
      path.join(overlayStageDir, "package.json"),
      `${overlayPackageJsonString}\n`,
    );

    const clonedResourcesDir = path.join(clonedAppPath, "Contents/Resources");
    const clonedAsarPath = path.join(clonedResourcesDir, "app.asar");
    yield* fs.remove(clonedAsarPath, { force: true }).pipe(Effect.ignore);
    yield* fs
      .remove(`${clonedAsarPath}.unpacked`, { recursive: true, force: true })
      .pipe(Effect.ignore);
    yield* fs
      .remove(path.join(clonedResourcesDir, "server-compile-cache"), {
        recursive: true,
        force: true,
      })
      .pipe(Effect.ignore);

    yield* Effect.tryPromise({
      try: async () => {
        await createPackageWithOptions(overlayStageDir, clonedAsarPath, {
          dot: true,
          ...(unpackGlob !== undefined ? { unpack: unpackGlob } : {}),
          globOptions: {
            cwd: overlayStageDir,
            ignore: ["**/*.map", "**/*.d.cts"],
          },
        });
        uncache(clonedAsarPath);
      },
      catch: (cause) =>
        new MacOverlayFastPathError({
          detail: `Failed to pack overlay app.asar: ${String(cause)}`,
          cause,
        }),
    });

    const untrustedBundle =
      (yield* Config.String("T3CODE_DESKTOP_UNTRUSTED_BUNDLE").pipe(Config.withDefault(""))) ===
      "true";
    const hostArch = yield* HostProcess.Architecture;
    const canExecuteOverlayTarget =
      input.arch === hostArch || (hostArch === "arm64" && input.arch === "x64");
    const overlayExecutablePath = path.join(clonedAppPath, "Contents/MacOS", input.productName);
    const hasCompileCacheHelper = yield* fs
      .exists(path.join(input.distDirs.desktopDist, "serverCompileCache.cjs"))
      .pipe(Effect.orElseSucceed(() => false));
    const hasOverlayExecutable = yield* fs
      .exists(overlayExecutablePath)
      .pipe(Effect.orElseSucceed(() => false));
    if (
      !untrustedBundle &&
      canExecuteOverlayTarget &&
      hasCompileCacheHelper &&
      hasOverlayExecutable
    ) {
      const cacheRunnerDir = path.join(input.stageRoot, "compile-cache-runner");
      const runnerPath = path.join(cacheRunnerDir, "prepare-server-compile-cache-runner.cjs");
      const helperPath = path.join(
        clonedResourcesDir,
        "app.asar",
        "apps/desktop/dist-electron/serverCompileCache.cjs",
      );
      const hostEnv = yield* HostProcess.Environment;
      const cleanEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(hostEnv)) {
        if (value === undefined || key.startsWith("NODE_") || key.startsWith("T3CODE_")) continue;
        cleanEnv[key] = value;
      }
      cleanEnv.ELECTRON_RUN_AS_NODE = "1";
      cleanEnv.T3CODE_HOME = cacheRunnerDir;
      yield* fs.makeDirectory(cacheRunnerDir, { recursive: true });
      yield* fs.writeFileString(
        runnerPath,
        buildServerCompileCacheRunnerSource(helperPath, clonedResourcesDir),
      );
      yield* input
        .runCommand(
          ChildProcess.make(overlayExecutablePath, [runnerPath], {
            env: cleanEnv,
            extendEnv: false,
          }),
          { label: "prepare macOS overlay server compile cache", verbose: input.verbose },
        )
        .pipe(
          Effect.ensuring(
            fs.remove(cacheRunnerDir, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
        );
      yield* Effect.log(
        "[desktop-artifact] Regenerated server-compile-cache in macOS overlay bundle.",
      );
    }

    const infoPlistPath = path.join(clonedAppPath, "Contents/Info.plist");
    yield* input.runCommand(
      ChildProcess.make("/usr/libexec/PlistBuddy", [
        "-c",
        `Set :CFBundleShortVersionString ${input.appVersion}`,
        "-c",
        `Set :CFBundleVersion ${input.appVersion}`,
        infoPlistPath,
      ]),
      { label: "PlistBuddy update Info.plist version", verbose: input.verbose },
    );

    yield* input.runCommand(
      ChildProcess.make("codesign", [
        "--force",
        "--sign",
        "-",
        "--requirements",
        `=designated => identifier "${input.appId}"`,
        clonedAppPath,
      ]),
      { label: "codesign ad-hoc macOS overlay bundle", verbose: input.verbose },
    );

    yield* input.verifyPackagedBundleIsSelfContained({
      asarPath: clonedAsarPath,
      verbose: input.verbose,
    });

    yield* fs.remove(overlayStageDir, { recursive: true, force: true }).pipe(Effect.ignore);
    return macOutDir;
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* fs.remove(macOutDir, { recursive: true, force: true }).pipe(Effect.ignore);
        yield* fs.remove(overlayStageDir, { recursive: true, force: true }).pipe(Effect.ignore);
        yield* Effect.logWarning(
          `[desktop-artifact] APFS overlay fast-path failed (${String(error)}); falling back to electron-builder.`,
        );
        return null;
      }),
    ),
  );
});

// Stamp `.t3-dist-sha` after direct Mac desktop builds so `tjn-hosts build-local` hits the delta fast-path.
const stampMacCompiledDistSha = Effect.fn("fork.desktopArtifact.stampMacCompiledDistSha")(
  function* (repoRoot: string, serverDistDir: string) {
    const forkBuild = (yield* Config.String("T3CODE_FORK_BUILD").pipe(Config.withDefault("")))
      .trim()
      .toLowerCase();
    if (!/^[0-9a-f]{12}$/u.test(forkBuild)) return;

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const webDistDir = path.join(repoRoot, "apps/web/dist");
    const [hasServerEntry, hasWebIndex] = yield* Effect.all([
      fs.exists(path.join(serverDistDir, "bin.mjs")).pipe(Effect.orElseSucceed(() => false)),
      fs.exists(path.join(webDistDir, "index.html")).pipe(Effect.orElseSucceed(() => false)),
    ]);
    if (!hasServerEntry || !hasWebIndex) return;

    const fullSha = yield* resolveGitTreeHash(repoRoot, "HEAD");
    if (fullSha === undefined || fullSha.slice(0, 12) !== forkBuild) return;

    for (const distDir of [serverDistDir, webDistDir]) {
      yield* fs
        .writeFileString(path.join(distDir, ".t3-dist-sha"), `${fullSha}\n`)
        .pipe(Effect.ignore);
    }
  },
);

export const prepareOrRunMacOverlayFastPath = Effect.fn(
  "fork.desktopArtifact.prepareOrRunMacOverlayFastPath",
)(function* <ERun, RRun, EVerify, RVerify>(input: {
  readonly repoRoot: string;
  readonly stageRoot: string;
  readonly options: {
    readonly platform: ForkBuildPlatform;
    readonly target: string;
    readonly arch: ForkBuildArch;
    readonly signed: boolean;
    readonly outputDir: string;
    readonly verbose: boolean;
  };
  readonly workspaceConfig: {
    readonly catalog?: Readonly<Record<string, string>> | undefined;
    readonly overrides?: Readonly<Record<string, string>> | undefined;
    readonly patchedDependencies?: Readonly<Record<string, string>> | undefined;
  };
  readonly distDirs: {
    readonly desktopDist: string;
    readonly desktopResources: string;
    readonly serverDist: string;
  };
  readonly appVersion: string;
  readonly productName: string;
  readonly commitHash: string;
  readonly distribution: {
    readonly appId: string;
    readonly packageName: string;
  };
  readonly databaseMigrations: ForkDatabaseMigrationsModule | undefined;
  readonly runCommand: (
    command: ChildProcess.Command,
    options: { readonly label: string; readonly verbose: boolean },
  ) => Effect.Effect<void, ERun, RRun>;
  readonly verifyPackagedBundleIsSelfContained: (input: {
    readonly asarPath: string;
    readonly verbose: boolean;
  }) => Effect.Effect<void, EVerify, RVerify>;
}) {
  if (input.options.platform !== "mac") {
    return { overlayBaseHash: undefined, completed: false } as const;
  }

  yield* stampMacCompiledDistSha(input.repoRoot, input.distDirs.serverDist).pipe(Effect.ignore);

  const fastLocalPackageFlag =
    (yield* Config.String("T3CODE_FAST_LOCAL_PACKAGE").pipe(Config.withDefault(""))) === "1";
  const hostPlatform = yield* HostProcess.Platform;
  const overlayBaseHash = yield* computeMacOverlayBaseHash({
    repoRoot: input.repoRoot,
    electronVersion: desktopPackageJson.dependencies.electron,
    arch: input.options.arch,
    signed: input.options.signed,
    appId: input.distribution.appId,
    productName: input.productName,
    packageName: input.distribution.packageName,
    workspaceCatalog: input.workspaceConfig.catalog ?? {},
    workspaceOverrides: input.workspaceConfig.overrides ?? {},
    workspacePatchedDependencies: input.workspaceConfig.patchedDependencies ?? {},
  });

  if (
    input.options.target === "dir" &&
    !input.options.signed &&
    hostPlatform === "darwin" &&
    (input.options.arch === "arm64" || input.options.arch === "x64") &&
    fastLocalPackageFlag
  ) {
    const overlayArtifactDir = yield* tryMacApfsOverlayFastPath({
      repoRoot: input.repoRoot,
      stageRoot: input.stageRoot,
      outputDir: input.options.outputDir,
      arch: input.options.arch,
      appVersion: input.appVersion,
      appId: input.distribution.appId,
      productName: input.productName,
      packageName: input.distribution.packageName,
      commitHash: input.commitHash,
      overlayBaseHash,
      databaseMigrations: input.databaseMigrations,
      distDirs: input.distDirs,
      verbose: input.options.verbose,
      runCommand: input.runCommand,
      verifyPackagedBundleIsSelfContained: input.verifyPackagedBundleIsSelfContained,
    });
    if (overlayArtifactDir !== null) {
      yield* Effect.log("[desktop-artifact] Done (APFS overlay fast-path). Artifacts:").pipe(
        Effect.annotateLogs({ artifacts: [overlayArtifactDir] }),
      );
      return { overlayBaseHash, completed: true } as const;
    }
  }

  return { overlayBaseHash, completed: false } as const;
});

export const extractForFastSelfCheck = <E>(
  asarPath: string,
  probeApp: string,
  ErrorCtor: new (args: { readonly exitCode: number; readonly output: string }) => E,
) =>
  tryExtractAsarForFastSelfCheck(asarPath, probeApp).pipe(
    Effect.catchTags({
      ForkSelfCheckExtractError: (error) =>
        Effect.fail(new ErrorCtor({ exitCode: -1, output: error.message })),
    }),
  );

export const makeStageRoot = Effect.fn("fork.desktopArtifact.makeStageRoot")(function* (options: {
  readonly keepStage: boolean;
  readonly outputDir: string;
  readonly platform: ForkBuildPlatform;
}) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(options.outputDir, { recursive: true });
  const mkdir = options.keepStage ? fs.makeTempDirectory : fs.makeTempDirectoryScoped;
  return yield* mkdir({
    directory: options.outputDir,
    prefix: `t3code-desktop-${options.platform}-stage-`,
  });
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const rewriteT3ProtocolSchemes = (protocols: unknown): unknown => {
  if (!Array.isArray(protocols)) return protocols;
  const forkSchemes = [forkAppScheme(false), forkAppScheme(true)];
  return protocols.map((entry) =>
    isRecord(entry) && entry.name === "T3 Code" ? { ...entry, schemes: forkSchemes } : entry,
  );
};

export const applyBuildConfigOverrides = Effect.fn(
  "fork.desktopArtifact.applyBuildConfigOverrides",
)(function* (buildConfig: Record<string, unknown>, platform: ForkBuildPlatform, signed: boolean) {
  if (platform === "mac") {
    const path = yield* Path.Path;
    const repoRoot = yield* path.fromFileUrl(new URL("../..", import.meta.url));
    // Seal unsigned builds after upstream's afterPack, and record the checkout for local source updates.
    if (!signed) {
      buildConfig.afterPack = path.join(repoRoot, "scripts/sign-macos-ad-hoc.cjs");
    }
    buildConfig.extraMetadata = { t3codeSourceRepositoryPath: repoRoot };
    if (isRecord(buildConfig.mac)) {
      const forkAssetCatalogPath = path.join(repoRoot, "assets/ndev/Assets.car");
      const hasForkAssetCatalog = NodeFS.existsSync(forkAssetCatalogPath);
      const rawExtraResources = buildConfig.mac.extraResources;
      const forkExtraResources = Array.isArray(rawExtraResources)
        ? rawExtraResources.flatMap((entry) => {
            if (isRecord(entry) && entry.to === "Assets.car") {
              return hasForkAssetCatalog ? [{ ...entry, from: forkAssetCatalogPath }] : [];
            }
            return [entry];
          })
        : rawExtraResources;
      const rawExtendInfo = buildConfig.mac.extendInfo;
      const forkExtendInfo =
        !hasForkAssetCatalog && isRecord(rawExtendInfo)
          ? Object.fromEntries(
              Object.entries(rawExtendInfo).filter(([key]) => key !== "CFBundleIconName"),
            )
          : rawExtendInfo;
      const {
        extraResources: _ignoredExtraResources,
        extendInfo: _ignoredExtendInfo,
        ...macRest
      } = buildConfig.mac;
      buildConfig.mac = {
        ...macRest,
        ...(forkExtraResources !== undefined &&
        (!Array.isArray(forkExtraResources) || forkExtraResources.length > 0)
          ? { extraResources: forkExtraResources }
          : {}),
        ...(forkExtendInfo !== undefined ? { extendInfo: forkExtendInfo } : {}),
        protocols: rewriteT3ProtocolSchemes(buildConfig.mac.protocols),
      };
    }
  }

  if (platform === "linux" && isRecord(buildConfig.linux)) {
    const desktop = isRecord(buildConfig.linux.desktop) ? buildConfig.linux.desktop : undefined;
    const entry = desktop && isRecord(desktop.entry) ? desktop.entry : undefined;
    buildConfig.linux = {
      ...buildConfig.linux,
      executableName: forkAppScheme(false),
      protocols: rewriteT3ProtocolSchemes(buildConfig.linux.protocols),
      ...(desktop
        ? {
            desktop: {
              ...desktop,
              ...(entry ? { entry: { ...entry, StartupWMClass: forkAppScheme(false) } } : {}),
            },
          }
        : {}),
    };
  }

  return buildConfig;
});

export interface ForkMacPackagingResult {
  readonly completed: boolean;
  readonly stagePackageMetadata: ForkMacStageMetadata;
}

export const prepareMacPackaging = Effect.fn("fork.desktopArtifact.prepareMacPackaging")(function* <
  ERun,
  RRun,
  EVerify,
  RVerify,
>(input: {
  readonly repoRoot: string;
  readonly stageRoot: string;
  readonly options: {
    readonly platform: ForkBuildPlatform;
    readonly target: string;
    readonly arch: ForkBuildArch;
    readonly signed: boolean;
    readonly skipBuild: boolean;
    readonly outputDir: string;
    readonly verbose: boolean;
  };
  readonly workspaceConfig: {
    readonly catalog?: Readonly<Record<string, string>> | undefined;
    readonly overrides?: Readonly<Record<string, string>> | undefined;
    readonly patchedDependencies?: Readonly<Record<string, string>> | undefined;
  };
  readonly distDirs: {
    readonly desktopDist: string;
    readonly desktopResources: string;
    readonly serverDist: string;
  };
  readonly appVersion: string;
  readonly commitHash: string;
  readonly runCommand: (
    command: ChildProcess.Command,
    options: { readonly label: string; readonly verbose: boolean },
  ) => Effect.Effect<void, ERun, RRun>;
  readonly verifyPackagedBundleIsSelfContained: (input: {
    readonly asarPath: string;
    readonly verbose: boolean;
  }) => Effect.Effect<void, EVerify, RVerify>;
}) {
  if (input.options.platform !== "mac") {
    return { completed: false, stagePackageMetadata: {} } satisfies ForkMacPackagingResult;
  }

  yield* verifyCliExecutableImports(input.distDirs.serverDist);
  const databaseMigrations = yield* loadMacMigrations(input.options);
  const macOverlay = yield* prepareOrRunMacOverlayFastPath({
    repoRoot: input.repoRoot,
    stageRoot: input.stageRoot,
    options: input.options,
    workspaceConfig: input.workspaceConfig,
    distDirs: input.distDirs,
    appVersion: input.appVersion,
    productName: resolveDesktopProductName(input.appVersion),
    commitHash: input.commitHash,
    distribution: REMOTE_APP_DISTRIBUTION,
    databaseMigrations,
    runCommand: input.runCommand,
    verifyPackagedBundleIsSelfContained: input.verifyPackagedBundleIsSelfContained,
  });
  return {
    completed: macOverlay.completed,
    stagePackageMetadata: macStagePackageMetadata(databaseMigrations, macOverlay.overlayBaseHash),
  } satisfies ForkMacPackagingResult;
});

export function withStagePackageOverrides<T extends { readonly name: string }>(
  stagePackageJson: T,
  macPackaging: ForkMacPackagingResult,
): T & ForkMacStageMetadata {
  return {
    ...stagePackageJson,
    // Keep the fork's ShipIt cache separate from upstream's `t3code` package name.
    name: REMOTE_APP_DISTRIBUTION.packageName,
    ...macPackaging.stagePackageMetadata,
  };
}

const ForkDesktopArtifact = {
  DESKTOP_APP_ID,
  REMOTE_APP_DISTRIBUTION,
  forkAppScheme,
  withCheckoutBuildLock,
  resolveDesktopBuildIconAssets: resolveForkDesktopBuildIconAssets,
  tryStagePrebuiltMacIcons,
  resolveDesktopProductName,
  extractForFastSelfCheck,
  makeStageRoot,
  applyBuildConfigOverrides,
  prepareMacPackaging,
  withStagePackageOverrides,
  verifyCliExecutableImports,
  tryExtractAsarForFastSelfCheck,
  loadMacMigrations,
  macStagePackageMetadata,
  computeMacOverlayBaseHash,
  tryMacApfsOverlayFastPath,
  prepareOrRunMacOverlayFastPath,
};

export default ForkDesktopArtifact;
