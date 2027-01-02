#!/usr/bin/env node
// Fork add-on: build native host archives without changing the checkout's release identity.
// oxlint-disable effecttsgo/node-builtin-import -- runs before `vp i`, so only Node built-ins exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

// Mirror apps/desktop/src/updates/LocalSourceUpdates.ts: stamp only these working-tree
// manifests, then restore their original contents. A clean preflight makes the saved
// bytes equivalent to its index restore, without a checkout command or index mutation.
const RELEASE_PACKAGE_FILES = [
  "apps/server/package.json",
  "apps/desktop/package.json",
  "apps/web/package.json",
  "packages/contracts/package.json",
] as const;
const PACKAGE_VERSION_PATTERN = /("version":\s*")[^"]*(")/u;
const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-nightly\.\d{8}\.(0|[1-9]\d*))?$/u;
const USAGE =
  "Usage: node scripts/tjn-build-host-archive.ts --version V --expect-sha SHA --out <dir> [--reuse-dist <dir>] [--staged-dir-out <dir>]";
const REUSE_DIST_CONCURRENCY = 32;
const REUSE_HASHED_ASSET_PATTERN = /^(?:client\/)?assets\/[^/]+-[A-Za-z0-9_-]{8,}(?:\.[^/]+)+$/u;
const DELTA_HASHED_ASSET_NAME_PATTERN = /^[^/\\]+-[A-Za-z0-9_-]{8,}(?:\.[^/\\]+)+$/u;
const repoRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));

function requireState(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function contains(parent: string, child: string): boolean {
  const relative = NodePath.relative(parent, child);
  return (
    relative === "" ||
    (!NodePath.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`))
  );
}

async function physicalPath(target: string): Promise<string> {
  try {
    return await NodeFSP.realpath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    const parent = NodePath.dirname(target);
    requireState(parent !== target, "Cannot resolve the output directory.");
    return NodePath.join(await physicalPath(parent), NodePath.basename(target));
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await NodeFSP.lstat(target)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

const REFLINK_UNSUPPORTED_ERRNOS: ReadonlySet<string> = new Set([
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EINVAL",
  "EXDEV",
]);
// oxlint-disable-next-line t3code/no-global-process-runtime -- Skip failing FICLONE syscalls on Windows NTFS.
let reflinkSupported = process.platform !== "win32";

async function copyOrLinkDistFile(
  sourcePath: string,
  targetPath: string,
  sourceStat: NodeFS.Stats,
): Promise<void> {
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

type DeltaAssetsCheck =
  | { readonly kind: "none" }
  | { readonly kind: "verified"; readonly assets: ReadonlySet<string> }
  | { readonly kind: "invalid"; readonly reason: string };

async function verifyDeltaAssets(
  reuseDistDir: string,
  precompiledWebDist: string,
  repoWebDist: string,
): Promise<DeltaAssetsCheck> {
  const deltaFile = NodePath.join(reuseDistDir, ".t3-delta-assets.json");
  let rawText: string;
  try {
    const deltaStat = await NodeFSP.lstat(deltaFile);
    if (!deltaStat.isFile() || deltaStat.isSymbolicLink()) {
      return { kind: "invalid", reason: ".t3-delta-assets.json is not a regular file" };
    }
    rawText = await NodeFSP.readFile(deltaFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "none" };
    }
    return {
      kind: "invalid",
      reason: `unreadable .t3-delta-assets.json (${error instanceof Error ? error.message : String(error)})`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { kind: "invalid", reason: "malformed JSON in .t3-delta-assets.json" };
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !("version" in parsed) ||
    parsed.version !== 1 ||
    !("assets" in parsed) ||
    typeof parsed.assets !== "object" ||
    parsed.assets === null ||
    Array.isArray(parsed.assets)
  ) {
    return { kind: "invalid", reason: "unsupported .t3-delta-assets.json schema" };
  }

  const entries = Object.entries(parsed.assets as Record<string, unknown>);
  if (entries.length === 0) {
    return { kind: "none" };
  }

  if (!(await isDirectory(NodePath.join(precompiledWebDist, "assets")))) {
    return { kind: "invalid", reason: "delta bundle is missing web-dist/assets directory" };
  }

  const repoAssetsDir = NodePath.join(repoWebDist, "assets");
  try {
    const webDistStat = await NodeFSP.lstat(repoWebDist);
    if (!webDistStat.isDirectory() || webDistStat.isSymbolicLink()) {
      return { kind: "invalid", reason: "apps/web/dist is missing or not a directory" };
    }
    const assetsDirStat = await NodeFSP.lstat(repoAssetsDir);
    if (!assetsDirStat.isDirectory() || assetsDirStat.isSymbolicLink()) {
      return { kind: "invalid", reason: "apps/web/dist/assets is missing or not a directory" };
    }
  } catch {
    return { kind: "invalid", reason: "apps/web/dist/assets does not exist" };
  }

  const verified = new Set<string>();
  const checks = entries.map(async ([name, expectedSize]): Promise<string | undefined> => {
    if (
      !DELTA_HASHED_ASSET_NAME_PATTERN.test(name) ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("..") ||
      /[\r\n\0]/u.test(name)
    ) {
      return `invalid asset name "${name}"`;
    }
    if (
      typeof expectedSize !== "number" ||
      !Number.isSafeInteger(expectedSize) ||
      expectedSize < 0
    ) {
      return `invalid expected size for "${name}"`;
    }
    const localFile = NodePath.join(repoAssetsDir, name);
    try {
      const stat = await NodeFSP.lstat(localFile);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return `asset "${name}" is not a regular file`;
      }
      if (stat.size !== expectedSize) {
        return `asset "${name}" size mismatch (expected ${expectedSize}, got ${stat.size})`;
      }
    } catch {
      return `missing asset "${name}"`;
    }
    verified.add(name);
    return undefined;
  });

  const errors = (await Promise.all(checks)).filter(
    (issue): issue is string => issue !== undefined,
  );
  if (errors.length > 0) {
    return {
      kind: "invalid",
      reason: `${errors[0]!}${errors.length > 1 ? ` (+${errors.length - 1} more)` : ""}`,
    };
  }
  return { kind: "verified", assets: verified };
}

async function syncDistDirectory(
  sourceRoot: string,
  targetRoot: string,
  options?: {
    readonly preserveTopLevelEntries?: ReadonlySet<string>;
    readonly preserveNestedEntries?: ReadonlyMap<string, ReadonlySet<string>>;
  },
): Promise<void> {
  const fileTasks: Array<() => Promise<void>> = [];

  async function walk(sourceDir: string, targetDir: string, relPrefix: string): Promise<void> {
    try {
      const existingStat = await NodeFSP.lstat(targetDir);
      if (!existingStat.isDirectory()) {
        await NodeFSP.rm(targetDir, { recursive: true, force: true });
      }
    } catch {
      // Target directory does not exist yet.
    }
    await NodeFSP.mkdir(targetDir, { recursive: true });

    const sourceEntries = await NodeFSP.readdir(sourceDir, { withFileTypes: true });
    const sourceNames = new Set(sourceEntries.map((entry) => entry.name));
    const preservedAtPrefix = options?.preserveNestedEntries?.get(relPrefix);

    const targetEntries = await NodeFSP.readdir(targetDir, { withFileTypes: true });
    for (const targetEntry of targetEntries) {
      if (
        !sourceNames.has(targetEntry.name) &&
        !(relPrefix === "" && options?.preserveTopLevelEntries?.has(targetEntry.name)) &&
        !preservedAtPrefix?.has(targetEntry.name)
      ) {
        await NodeFSP.rm(NodePath.join(targetDir, targetEntry.name), {
          recursive: true,
          force: true,
        });
      }
    }

    for (const entry of sourceEntries) {
      const sourcePath = NodePath.join(sourceDir, entry.name);
      const targetPath = NodePath.join(targetDir, entry.name);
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
        fileTasks.push(async () => {
          let targetStat: NodeFS.Stats | undefined;
          try {
            targetStat = await NodeFSP.lstat(targetPath);
          } catch {
            targetStat = undefined;
          }
          if (targetStat !== undefined && targetStat.isFile()) {
            const sameInode =
              sourceStat.ino !== 0 &&
              targetStat.ino === sourceStat.ino &&
              targetStat.dev === sourceStat.dev;
            const sameHashedAsset =
              REUSE_HASHED_ASSET_PATTERN.test(relPosix) &&
              targetStat.size === sourceStat.size &&
              Math.trunc(targetStat.mtimeMs) === Math.trunc(sourceStat.mtimeMs);
            if (sameInode || sameHashedAsset) {
              return;
            }
          }
          if (targetStat !== undefined) {
            await NodeFSP.rm(targetPath, { recursive: true, force: true });
          }
          await copyOrLinkDistFile(sourcePath, targetPath, sourceStat);
        });
      }
    }
  }

  await walk(sourceRoot, targetRoot, "");

  let index = 0;
  const workerCount = Math.min(REUSE_DIST_CONCURRENCY, fileTasks.length);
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

// A host may take another host's archive only if nothing here asks a compiler for more than
// x86-64-v2 plus AVX (and the XSAVE that AVX needs). Everything newer is a finding, including
// AES and PCLMUL, which some AVX CPUs lack. Prebuilt native addons are audited separately by the
// receiving host's approved manifest.
const ALLOWED_CPUS = new Set(["x86-64", "x86-64-v2"]);
const ALLOWED_RUST_FEATURES = new Set([
  "crt-static",
  "fxsr",
  "sse",
  "sse2",
  "sse3",
  "ssse3",
  "sse4.1",
  "sse4.2",
  "popcnt",
  "cmpxchg16b",
  "sahf",
  "avx",
  "xsave",
]);
const ALLOWED_MSVC_ARCH = new Set(["ia32", "sse", "sse2", "sse4.2", "avx"]);
// GCC/Clang ISA switches past that baseline; `-mno-*` only removes features and never matches.
const NEWER_ISA_SWITCH = new RegExp(
  String.raw`(?<![\w-])-m(?:avx(?:2|512\w*|10[\w.-]*|vnni\w*|ifma|neconvert)|amx[\w-]*|apxf?|evex512` +
    String.raw`|fma4?|f16c|bmi2?|lzcnt|abm|movbe|sha(?:512)?|adx|rdseed|rdrnd|rdpid|vaes|vpclmulqdq` +
    String.raw`|gfni|aes|pclmul|xop|tbm|sse4a|fsgsbase|clflushopt|clwb|clzero|mwaitx|prfchw|prefetchwt1|xsaveopt|xsavec|xsaves|pku` +
    String.raw`|sgx|waitpkg|movdiri|movdir64b|enqcmd|serialize|tsxldtrk|uintr|hreset|widekl|kl` +
    String.raw`|cmpccxadd|raoint|prefetchi|sm3|sm4|usermsr|wbnoinvd|rtm|hle|3dnow\w*)(?![\w.-])`,
  "giu",
);
function cpuFlagFindings(source: string, text: string): string[] {
  const findings: string[] = [];
  for (const [, cpu] of text.matchAll(/target[-_]cpu\s*=\s*"?([\w.-]+)/giu)) {
    if (!ALLOWED_CPUS.has(cpu!.toLowerCase())) {
      findings.push(`${source}: target-cpu=${cpu}`);
    }
  }
  for (const [, features] of text.matchAll(/target[-_]feature\s*=\s*"?([^"'\s\]\x1f]+)/giu)) {
    for (const feature of features!.split(",")) {
      // Rust treats an unsigned feature as enabled; only `-name` removes one.
      const name = feature.replace(/^\+/u, "").toLowerCase();
      if (!feature.startsWith("-") && name !== "" && !ALLOWED_RUST_FEATURES.has(name)) {
        findings.push(`${source}: target-feature=${feature}`);
      }
    }
  }
  for (const [, cpu] of text.matchAll(/(?<![\w-])-march=([\w.-]+)/gu)) {
    if (!ALLOWED_CPUS.has(cpu!.toLowerCase())) {
      findings.push(`${source}: -march=${cpu}`);
    }
  }
  // MSVC and clang-cl take `/arch:` and `-arch:` alike (AVX2, AVX512, AVX10.x, ...).
  for (const [flag, arch] of text.matchAll(/(?<![\w./-])[-/]arch:([\w.]+)/giu)) {
    if (!ALLOWED_MSVC_ARCH.has(arch!.toLowerCase())) {
      findings.push(`${source}: ${flag}`);
    }
  }
  for (const [flag] of text.matchAll(NEWER_ISA_SWITCH)) {
    findings.push(`${source}: ${flag}`);
  }
  return findings;
}

// The coordinator reads only the last 16 KiB of the build log, and shell stderr can follow this
// script's final JSON line; a few KiB of findings keeps that line whole. The count is exact, so
// truncation never turns a refusal into a portable build.
const FINDINGS_JSON_BUDGET = 4 * 1024;
const FINDING_MAX_CHARS = 300;
function boundFindings(findings: string[]) {
  const unique = [...new Set(findings)];
  const kept: string[] = [];
  let bytes = 2;
  for (const finding of unique) {
    const entry =
      finding.length > FINDING_MAX_CHARS ? `${finding.slice(0, FINDING_MAX_CHARS)}...` : finding;
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    // Leaves room for the omission note below.
    if (bytes + size > FINDINGS_JSON_BUDGET - 64) {
      break;
    }
    kept.push(entry);
    bytes += size;
  }
  if (kept.length < unique.length) {
    kept.push(`${unique.length - kept.length} more CPU flag findings not shown`);
  }
  return { count: unique.length, findings: kept };
}

// Reads what Cargo and the C/C++ toolchains would apply to this build: the RUSTFLAGS family,
// compiler flag variables and every Cargo config file Cargo loads from the repository root.
async function scanCpuFlags(env: NodeJS.ProcessEnv, rustTarget: string): Promise<string[]> {
  const variables = [
    "RUSTFLAGS",
    "CARGO_ENCODED_RUSTFLAGS",
    "CARGO_BUILD_RUSTFLAGS",
    `CARGO_TARGET_${rustTarget.toUpperCase().replaceAll("-", "_")}_RUSTFLAGS`,
    "CL",
    "_CL_",
    "CFLAGS",
    "CXXFLAGS",
    "CPPFLAGS",
  ];
  const findings = variables.flatMap((name) => cpuFlagFindings(name, env[name] ?? ""));
  const configDirs = [env.CARGO_HOME ?? NodePath.join(NodeOS.homedir(), ".cargo")];
  for (let dir = NodePath.resolve(repoRoot); ; dir = NodePath.dirname(dir)) {
    configDirs.push(NodePath.join(dir, ".cargo"));
    if (NodePath.dirname(dir) === dir) {
      break;
    }
  }
  for (const dir of configDirs) {
    for (const name of ["config.toml", "config"]) {
      const file = NodePath.join(dir, name);
      let text: string;
      try {
        text = await NodeFSP.readFile(file, "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // An unreadable config may hold flags: refuse portability, but never fail this build.
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          findings.push(`${file}: unreadable (${code ?? "error"})`);
        }
        continue;
      }
      findings.push(...cpuFlagFindings(file, text));
    }
  }
  return findings;
}

async function main() {
  const { values } = NodeUtil.parseArgs({
    options: {
      version: { type: "string" },
      "expect-sha": { type: "string" },
      out: { type: "string" },
      "reuse-dist": { type: "string" },
      "staged-dir-out": { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  const version = values.version;
  const expectedSha = values["expect-sha"];
  const reuseDistInput = values["reuse-dist"];
  const stagedDirOutInput = values["staged-dir-out"];
  requireState(
    version && VERSION_PATTERN.test(version),
    `${USAGE}\nExpected an exact stable or nightly version.`,
  );
  requireState(
    expectedSha && /^[a-f0-9]{40}$/u.test(expectedSha),
    `${USAGE}\nExpected a full lowercase commit SHA.`,
  );
  requireState(
    values.out && NodePath.isAbsolute(values.out),
    `${USAGE}\n--out must be an absolute cache directory.`,
  );
  if (reuseDistInput !== undefined) {
    requireState(
      reuseDistInput.length > 0 && NodePath.isAbsolute(reuseDistInput),
      `${USAGE}\n--reuse-dist must be an absolute directory.`,
    );
  }
  if (stagedDirOutInput !== undefined) {
    requireState(
      stagedDirOutInput.length > 0 && NodePath.isAbsolute(stagedDirOutInput),
      `${USAGE}\n--staged-dir-out must be an absolute directory.`,
    );
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- runs before `vp i`, so HostProcess is not installed yet.
  const { platform: hostPlatform, arch: hostArch } = process;
  requireState(
    (hostPlatform === "win32" || hostPlatform === "linux") && hostArch === "x64",
    "Build host must be native Windows x64 or Linux x64.",
  );

  const platform = hostPlatform === "win32" ? "win" : "linux";
  const platformKey = `${hostPlatform}-x64`;
  const extension = platform === "win" ? ".exe" : "";
  const rustTarget = platform === "win" ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-gnu";
  const outputDir = NodePath.resolve(values.out);
  const realRepoRoot = await NodeFSP.realpath(repoRoot);
  const realOutputDir = await physicalPath(outputDir);
  requireState(
    !contains(realRepoRoot, realOutputDir) && !contains(realOutputDir, realRepoRoot),
    "Output must be outside the checkout, not an ancestor of it or a link into it.",
  );
  const reuseDistDir = reuseDistInput !== undefined ? NodePath.resolve(reuseDistInput) : undefined;
  if (reuseDistDir !== undefined) {
    const realReuseDistDir = await physicalPath(reuseDistDir);
    requireState(
      !contains(realRepoRoot, realReuseDistDir) && !contains(realReuseDistDir, realRepoRoot),
      "--reuse-dist must be outside the checkout, not an ancestor of it or a link into it.",
    );
  }
  const stagedDirOut =
    stagedDirOutInput !== undefined ? NodePath.resolve(stagedDirOutInput) : undefined;
  if (stagedDirOut !== undefined) {
    const realStagedDirOut = await physicalPath(stagedDirOut);
    requireState(
      !contains(realRepoRoot, realStagedDirOut) && !contains(realStagedDirOut, realRepoRoot),
      "--staged-dir-out must be outside the checkout, not an ancestor of it or a link into it.",
    );
    requireState(
      contains(realOutputDir, realStagedDirOut) && realStagedDirOut !== realOutputDir,
      "--staged-dir-out must be a subdirectory inside --out.",
    );
    requireState(
      !(await exists(stagedDirOut)),
      "The requested --staged-dir-out already exists; refusing to overwrite it.",
    );
  }
  // Match cliArchiveFileName in scripts/build-cli-archive.ts without loading its
  // workspace dependencies before vp i has installed them.
  const archive = NodePath.join(
    outputDir,
    `t3-${version}-${platformKey}.${platform === "win" ? "zip" : "tar.gz"}`,
  );
  requireState(
    !(await exists(archive)),
    "The requested archive already exists; refusing to overwrite it.",
  );

  let interrupted: NodeJS.Signals | undefined;
  const onInterrupt = (signal: NodeJS.Signals) => {
    interrupted ??= signal;
    // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
    console.error("Build interrupted; waiting for the current command before restoring manifests.");
  };
  const onSigint = () => onInterrupt("SIGINT");
  const onSigterm = () => onInterrupt("SIGTERM");

  async function run(
    command: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv; capture?: boolean; cleanup?: boolean } = {},
  ): Promise<string> {
    if (interrupted && !options.cleanup) {
      throw new Error(`Build interrupted by ${interrupted}.`);
    }
    return new Promise((resolve, reject) => {
      const child = NodeChildProcess.spawn(command, args, {
        cwd: repoRoot,
        env: options.env ?? process.env,
        stdio: ["ignore", options.capture ? "pipe" : "inherit", "inherit"],
        shell: false,
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let oversized = false;
      child.stdout?.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) {
          oversized = true;
        } else {
          chunks.push(chunk);
        }
      });
      child.on("error", reject);
      child.on("close", (code, signal) => {
        if (code !== 0) {
          reject(
            new Error(
              `${NodePath.basename(command)} exited ${code ?? signal ?? "without a status"}.`,
            ),
          );
        } else if (interrupted && !options.cleanup) {
          reject(new Error(`Build interrupted by ${interrupted}.`));
        } else if (oversized) {
          reject(
            new Error("Command output exceeded the capture limit; refusing incomplete output."),
          );
        } else {
          resolve(Buffer.concat(chunks).toString("utf8").trim());
        }
      });
    });
  }

  const git = (args: string[], cleanup = false) => run("git", args, { capture: true, cleanup });
  async function requireCleanCheckout(cleanup = false) {
    const dirty = (await git(["status", "--porcelain", "--untracked-files=all"], cleanup))
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const more = dirty.length > 5 ? ` and ${dirty.length - 5} more` : "";
    requireState(
      dirty.length === 0,
      `Checkout is dirty; pending changes were preserved: ${dirty.slice(0, 5).join(", ")}${more}.`,
    );
    requireState(
      (await git(["rev-parse", "HEAD"], cleanup)) === expectedSha,
      "Checkout HEAD does not match --expect-sha.",
    );
  }

  // The build stamps versions into tracked files and expects HEAD to stay put.
  // While this file exists, the session-end checkpoint hook and repo-sync pulls
  // skip the checkout instead of committing the stamp or fast-forwarding it.
  const holdFile = NodePath.join(await git(["rev-parse", "--absolute-git-dir"]), "checkout-hold");
  const originals = new Map<string, Buffer>();
  const failures: unknown[] = [];
  let started = false;
  let sha256: string | undefined;
  let cpuFindings: string[] | undefined;
  const buildStartMs = NodePerfHooks.performance.now();
  let installMs = 0;
  let distMs = 0;
  let monitorMs = 0;
  let buildExeMs = 0;
  let archiveMs = 0;
  let hashMs = 0;
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  try {
    await requireCleanCheckout();
    started = true;
    // oxlint-disable-next-line effecttsgo/global-date -- standalone bootstrap before `vp i`; Effect's Clock is not installed yet.
    await NodeFSP.writeFile(holdFile, `${process.pid} ${new Date().toISOString()}\n`);
    // Upstream builds native executables only on the exact engines.node version
    // (apps/server/vite.config.ts throws otherwise), and only exact versions have a
    // nodejs.org dist directory for vp to download.
    const rootPackage: unknown = JSON.parse(
      await NodeFSP.readFile(NodePath.join(repoRoot, "package.json"), "utf8"),
    );
    const seaNodeVersion =
      typeof rootPackage === "object" &&
      rootPackage !== null &&
      "engines" in rootPackage &&
      typeof rootPackage.engines === "object" &&
      rootPackage.engines !== null &&
      "node" in rootPackage.engines &&
      typeof rootPackage.engines.node === "string" &&
      /^\d+\.\d+\.\d+$/u.test(rootPackage.engines.node)
        ? rootPackage.engines.node
        : undefined;
    requireState(seaNodeVersion, "Cannot read an exact engines.node version from package.json.");

    await NodeFSP.mkdir(outputDir, { recursive: true, mode: 0o700 });
    requireState(
      (await NodeFSP.realpath(outputDir)) === realOutputDir,
      "Output directory changed while preparing the build.",
    );
    const scratch = await NodeFSP.mkdtemp(NodePath.join(outputDir, "build-"));
    const cargoTargetDir = NodePath.join(repoRoot, "native/resource-monitor/target");
    // Keep command scratch under the coordinator-owned cache, never the system temporary directory.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      APP_VERSION: version,
      // The server's runtime id becomes `<version>+<build>`, so a rebuild at the same upstream
      // nightly is still an update for the hosts (apps/server/src/cloud/runtimeVersion.ts).
      T3CODE_FORK_BUILD: expectedSha.slice(0, 12),
      // Empty values override ignored env files too, keeping the client single-origin.
      VITE_HTTP_URL: "",
      VITE_WS_URL: "",
      T3CODE_WEB_SOURCEMAP: "0",
      T3CODE_FAST_ARCHIVE: process.env.T3CODE_FAST_ARCHIVE?.trim() || "1",
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
      TMPDIR: scratch,
      TMP: scratch,
      TEMP: scratch,
      CARGO_TARGET_DIR: cargoTargetDir,
      CARGO_BUILD_TARGET: rustTarget,
      CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "2",
    };
    delete env.T3CODE_PACK_EXE;
    delete env.T3CODE_PACK_EXE_TARGET;
    cpuFindings = await scanCpuFlags(env, rustTarget);

    async function vp(args: string[]) {
      if (platform === "win") {
        // PowerShell resolves vp.cmd as well as vp.exe without cmd.exe argument
        // interpolation. Only fixed build arguments enter this command string.
        const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
        const script = `$ErrorActionPreference = 'Stop'; & vp ${args.map(quote).join(" ")}; exit $LASTEXITCODE`;
        await run(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(script, "utf16le").toString("base64"),
          ],
          { env },
        );
      } else {
        await run("vp", args, { env });
      }
    }

    async function computeInstallHash(): Promise<string> {
      const output = await git([
        "ls-files",
        "--",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "package.json",
        "*/package.json",
        ":(exclude).repos",
      ]);
      const files = output
        .split(/\r?\n/u)
        .filter((entry) => entry.length > 0)
        .sort();
      const hash = NodeCrypto.createHash("sha256");
      for (const relativePath of files) {
        hash.update(relativePath);
        hash.update("\0");
        try {
          hash.update(await NodeFSP.readFile(NodePath.join(repoRoot, relativePath)));
        } catch {
          hash.update("<missing>");
        }
        hash.update("\0");
      }
      return hash.digest("hex");
    }

    const installStartMs = NodePerfHooks.performance.now();
    const modulesYamlFile = NodePath.join(repoRoot, "node_modules", ".modules.yaml");
    const installHashFile = NodePath.join(repoRoot, "node_modules", ".t3-install-hash");
    const installHash = await computeInstallHash();
    let cachedInstallHash: string | undefined;
    if (await exists(modulesYamlFile)) {
      try {
        cachedInstallHash = (await NodeFSP.readFile(installHashFile, "utf8")).trim();
      } catch {
        cachedInstallHash = undefined;
      }
    }
    if (cachedInstallHash === installHash) {
      // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
      console.error(
        `Skipping vp i (node_modules/.t3-install-hash matches ${installHash.slice(0, 12)}).`,
      );
    } else {
      await vp(["i"]);
      // Install may legitimately update a lockfile. Preserve it, but do not label
      // the resulting archive as a build of the requested clean commit.
      await requireCleanCheckout();
      await NodeFSP.writeFile(installHashFile, `${installHash}\n`, "utf8");
    }
    installMs = NodePerfHooks.performance.now() - installStartMs;
    for (const file of RELEASE_PACKAGE_FILES) {
      const target = NodePath.join(repoRoot, file);
      const bytes = await NodeFSP.readFile(target);
      const text = bytes.toString("utf8");
      requireState(PACKAGE_VERSION_PATTERN.test(text), `Missing version in ${file}.`);
      originals.set(target, bytes);
      await NodeFSP.writeFile(target, text.replace(PACKAGE_VERSION_PATTERN, `$1${version}$2`));
    }
    // The web build regenerates the route tree, and a merged copy can differ in route order;
    // the Mac's build-fix commit records the regenerated one. Restore it like the stamps.
    const routeTree = NodePath.join(repoRoot, "apps/web/src/routeTree.gen.ts");
    originals.set(routeTree, await NodeFSP.readFile(routeTree));
    // The install above already matched the commit. A host-global pnpm that vp reaches during
    // the build can still record its own version switch here (packageManagerDependencies).
    const lockfile = NodePath.join(repoRoot, "pnpm-lock.yaml");
    originals.set(lockfile, await NodeFSP.readFile(lockfile));

    const distStartMs = NodePerfHooks.performance.now();
    let reusedPrecompiledDist = false;
    if (reuseDistDir !== undefined) {
      const precompiledWebDist = NodePath.join(reuseDistDir, "web-dist");
      const precompiledServerDist = NodePath.join(reuseDistDir, "server-dist");
      const distShaFile = NodePath.join(reuseDistDir, ".t3-dist-sha");
      let distSha: string | undefined;
      try {
        distSha = (await NodeFSP.readFile(distShaFile, "utf8")).trim();
      } catch {
        distSha = undefined;
      }
      if (
        distSha === expectedSha &&
        (await isDirectory(precompiledWebDist)) &&
        (await isDirectory(precompiledServerDist))
      ) {
        const repoWebDist = NodePath.join(repoRoot, "apps/web/dist");
        const repoServerDist = NodePath.join(repoRoot, "apps/server/dist");
        const deltaCheck = await verifyDeltaAssets(reuseDistDir, precompiledWebDist, repoWebDist);
        if (deltaCheck.kind === "invalid") {
          // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
          console.error(
            `Delta dist verification failed (${deltaCheck.reason}); falling back to vp run --filter t3 build.`,
          );
        } else {
          // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
          console.error(
            deltaCheck.kind === "verified"
              ? `Skipping vp run --filter t3 build (reusing delta dist from ${reuseDistDir} matching ${expectedSha.slice(0, 12)}, preserved ${deltaCheck.assets.size} unchanged hashed assets).`
              : `Skipping vp run --filter t3 build (reusing precompiled dist from ${reuseDistDir} matching ${expectedSha.slice(0, 12)}).`,
          );
          await syncDistDirectory(
            precompiledWebDist,
            repoWebDist,
            deltaCheck.kind === "verified"
              ? { preserveNestedEntries: new Map([["assets", deltaCheck.assets]]) }
              : undefined,
          );
          const serverDistHasClient = await exists(
            NodePath.join(precompiledServerDist, "client/index.html"),
          );
          await syncDistDirectory(
            precompiledServerDist,
            repoServerDist,
            serverDistHasClient ? undefined : { preserveTopLevelEntries: new Set(["client"]) },
          );
          if (!serverDistHasClient) {
            await syncDistDirectory(repoWebDist, NodePath.join(repoServerDist, "client"));
          }
          reusedPrecompiledDist = true;
        }
      } else {
        // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
        console.error(
          `Precompiled dist at ${reuseDistDir} missing or .t3-dist-sha mismatch; falling back to vp run --filter t3 build.`,
        );
      }
    }
    if (!reusedPrecompiledDist) {
      await vp(["run", "--filter", "t3", "build"]);
    }
    distMs = NodePerfHooks.performance.now() - distStartMs;
    const monitorStartMs = NodePerfHooks.performance.now();
    const monitorName = `t3-resource-monitor${extension}`;
    const monitorBinary = NodePath.join(cargoTargetDir, rustTarget, "release", monitorName);
    const monitorHashFile = NodePath.join(cargoTargetDir, ".t3-monitor-hash");
    const monitorTreeHash = await git(["rev-parse", "HEAD:native/resource-monitor"]);
    let cachedMonitorValid = false;
    try {
      const binStat = await NodeFSP.lstat(monitorBinary);
      if (binStat.isFile() && binStat.size > 0) {
        const cachedMonitorHash = (await NodeFSP.readFile(monitorHashFile, "utf8")).trim();
        cachedMonitorValid = cachedMonitorHash === monitorTreeHash;
      }
    } catch {
      cachedMonitorValid = false;
    }
    if (cachedMonitorValid) {
      // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
      console.error(
        `Skipping build:resource-monitor (tree hash matches ${monitorTreeHash.slice(0, 12)}).`,
      );
    } else {
      await vp(["run", "build:resource-monitor"]);
      await NodeFSP.mkdir(cargoTargetDir, { recursive: true });
      await NodeFSP.writeFile(monitorHashFile, `${monitorTreeHash}\n`, "utf8");
    }
    monitorMs = NodePerfHooks.performance.now() - monitorStartMs;
    // cli.ts invokes vp pack, which selects the managed Node version from this
    // environment variable. Never pass --target: Windows cross-downloads use tar.
    const buildExeStartMs = NodePerfHooks.performance.now();
    const exeDir = NodePath.join(repoRoot, "apps/server/dist-exe");
    const exeBinary = NodePath.join(exeDir, `t3${extension}`);
    const exeHashFile = NodePath.join(exeDir, ".t3-exe-hash");
    const exeCacheEnabled = env.T3CODE_BUILD_EXE_CACHE !== "0";
    const confirmedVersion = version;
    const confirmedSeaNodeVersion = seaNodeVersion;

    const CLIENT_ONLY_PACKAGE_DIRS: ReadonlySet<string> = new Set([
      "packages/client-runtime",
      "packages/terminal-ghostty",
      "packages/web",
      "packages/mobile",
    ]);

    async function computeBuildExeHash(): Promise<string> {
      const hash = NodeCrypto.createHash("sha256");
      const updateField = (key: string, value: string) => {
        hash.update(key);
        hash.update("=");
        hash.update(value);
        hash.update("\0");
      };
      // Decouple SEA binary cache from commit SHA, nightly version string, and T3CODE_FORK_BUILD
      // (all carried by fork-build.json); hash only cliBuildChannel so identical server sources hit cache across nightlies.
      updateField("cacheSchema", "sidecar-v2");
      const treeLines = (
        await git([
          "ls-tree",
          "HEAD",
          "--",
          "apps/server/src",
          "apps/server/scripts",
          "apps/server/package.json",
          "apps/server/vite.config.ts",
          "vite.config.ts",
          "scripts/lib/brand-assets.ts",
          "scripts/lib/cli-assets.ts",
          "scripts/lib/cli-executable-imports.ts",
          "scripts/lib/cli-external-packages.ts",
          "scripts/lib/public-config.ts",
          "scripts/lib/tagged-source-version.ts",
          "packages/",
        ])
      )
        .split(/\r?\n/u)
        .filter((line) => line.length > 0)
        .filter((line) => {
          const tabIdx = line.indexOf("\t");
          const entryPath = tabIdx === -1 ? "" : line.slice(tabIdx + 1);
          return !CLIENT_ONLY_PACKAGE_DIRS.has(entryPath);
        })
        .sort();
      for (const line of treeLines) {
        updateField("gitTree", line);
      }
      const cliBuildChannel = /^[^-+]+-(?:nightly|preview)\./u.test(confirmedVersion)
        ? "nightly"
        : "latest";
      updateField("cliBuildChannel", cliBuildChannel);
      updateField("seaNodeVersion", confirmedSeaNodeVersion);
      updateField("platformKey", platformKey);
      updateField("installHash", installHash);
      updateField("telemetryChannel", env.T3CODE_TELEMETRY_CHANNEL?.trim() || "dev");
      for (const envFile of [".env", ".env.local"]) {
        try {
          const bytes = await NodeFSP.readFile(NodePath.join(repoRoot, envFile));
          hash.update(`file:${envFile}\0`);
          hash.update(bytes);
          hash.update("\0");
        } catch {
          updateField(`file:${envFile}`, "<missing>");
        }
      }
      for (const envKey of [
        "T3CODE_RELAY_URL",
        "VITE_T3CODE_RELAY_URL",
        "T3CODE_CLERK_PUBLISHABLE_KEY",
        "VITE_CLERK_PUBLISHABLE_KEY",
        "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
        "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
        "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
        "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL",
        "VITE_RELAY_OTLP_TRACES_URL",
        "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET",
        "VITE_RELAY_OTLP_TRACES_DATASET",
        "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
        "VITE_RELAY_OTLP_TRACES_TOKEN",
      ]) {
        updateField(`env:${envKey}`, env[envKey]?.trim() ?? "");
      }
      return hash.digest("hex");
    }

    const exeHash = await computeBuildExeHash();
    let cachedExeValid = false;
    if (exeCacheEnabled) {
      try {
        const exeStat = await NodeFSP.lstat(exeBinary);
        if (exeStat.isFile() && !exeStat.isSymbolicLink() && exeStat.size > 0) {
          const cachedExeHash = (await NodeFSP.readFile(exeHashFile, "utf8")).trim();
          cachedExeValid = cachedExeHash === exeHash;
        }
      } catch {
        cachedExeValid = false;
      }
    }
    if (cachedExeValid) {
      // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
      console.error(
        `Skipping build-exe (apps/server/dist-exe/.t3-exe-hash matches ${exeHash.slice(0, 12)}).`,
      );
    } else {
      await run(process.execPath, ["apps/server/scripts/cli.ts", "build-exe"], {
        env: { ...env, T3CODE_FORK_BUILD: "", VP_NODE_VERSION: seaNodeVersion },
      });
      await NodeFSP.writeFile(exeHashFile, `${exeHash}\n`, "utf8");
    }
    buildExeMs = NodePerfHooks.performance.now() - buildExeStartMs;
    const archiveStartMs = NodePerfHooks.performance.now();
    const monitorDir = NodePath.join(scratch, "resource-monitor");
    const monitorStage = NodePath.join(monitorDir, platformKey);
    await NodeFSP.mkdir(monitorStage, { recursive: true });
    await NodeFSP.copyFile(monitorBinary, NodePath.join(monitorStage, monitorName));
    const archiveArgs = [
      "scripts/build-cli-archive.ts",
      "--platform",
      platform,
      "--arch",
      "x64",
      "--version",
      version,
      "--resource-monitor-dir",
      monitorDir,
      "--output-dir",
      outputDir,
    ];
    if (stagedDirOut !== undefined) {
      archiveArgs.push("--staged-dir-out", stagedDirOut);
    }
    await run(process.execPath, archiveArgs, { env });
    const stat = await NodeFSP.lstat(archive);
    requireState(
      stat.isFile() && stat.size > 0,
      "Build did not produce a regular, nonempty archive.",
    );
    if (stagedDirOut !== undefined) {
      const stagedStat = await NodeFSP.lstat(stagedDirOut);
      requireState(
        stagedStat.isDirectory() && !stagedStat.isSymbolicLink(),
        "Build did not produce a staged runtime directory.",
      );
    }
    archiveMs = NodePerfHooks.performance.now() - archiveStartMs;
    const hashStartMs = NodePerfHooks.performance.now();
    const hash = NodeCrypto.createHash("sha256");
    for await (const chunk of NodeFS.createReadStream(archive)) {
      hash.update(chunk);
    }
    sha256 = hash.digest("hex");
    hashMs = NodePerfHooks.performance.now() - hashStartMs;
  } catch (error) {
    failures.push(error);
  } finally {
    // Restore every saved file even if stamping or an earlier restore failed.
    for (const [target, bytes] of originals) {
      try {
        await NodeFSP.writeFile(target, bytes);
      } catch (error) {
        failures.push(
          new Error(`Could not restore ${NodePath.relative(repoRoot, target)}.`, { cause: error }),
        );
      }
    }
    if (started) {
      try {
        await requireCleanCheckout(true);
      } catch (error) {
        failures.push(error);
      }
      try {
        await NodeFSP.rm(holdFile, { force: true });
      } catch (error) {
        failures.push(new Error("Could not remove the checkout hold.", { cause: error }));
      }
    }
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
  if (interrupted) {
    failures.push(new Error(`Build interrupted by ${interrupted}.`));
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      "Host archive build failed; no success receipt was emitted.",
    );
  }
  requireState(sha256, "Build did not produce an archive checksum.");
  requireState(cpuFindings, "Build did not scan its CPU flags.");
  const totalMs = NodePerfHooks.performance.now() - buildStartMs;
  const timings = {
    installMs: Math.round(installMs),
    distMs: Math.round(distMs),
    monitorMs: Math.round(monitorMs),
    buildExeMs: Math.round(buildExeMs),
    archiveMs: Math.round(archiveMs),
    hashMs: Math.round(hashMs),
    totalMs: Math.round(totalMs),
  };
  const formatSec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
  console.error(
    `[build-timing] install=${formatSec(timings.installMs)} dist=${formatSec(timings.distMs)} monitor=${formatSec(timings.monitorMs)} build-exe=${formatSec(timings.buildExeMs)} archive=${formatSec(timings.archiveMs)} hash=${formatSec(timings.hashMs)} total=${formatSec(timings.totalMs)}`,
  );
  // This must remain the final stdout line: the coordinator reads it from its
  // build log, checks the local archive checksum, installs it, and removes the build cache.
  // portableCpu gates whether another host may take this archive; it never fails this build.
  const bounded = boundFindings(cpuFindings);
  const receipt: Record<string, unknown> = {
    archive,
    sha256,
    portableCpu: bounded.count === 0,
    cpuFindingCount: bounded.count,
    cpuFindings: bounded.findings,
    timings,
  };
  if (stagedDirOut !== undefined) {
    receipt.stagedDir = stagedDirOut;
  }
  // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
  console.log(JSON.stringify(receipt));
}

main().catch((error: unknown) => {
  const errors = error instanceof AggregateError ? error.errors : [error];
  for (const failure of errors) {
    // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
    console.error(failure instanceof Error ? failure.message : String(failure));
  }
  process.exitCode = 1;
});
