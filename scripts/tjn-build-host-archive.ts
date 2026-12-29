#!/usr/bin/env node
// Fork add-on: build native host archives without changing the checkout's release identity.
// oxlint-disable effecttsgo/node-builtin-import -- runs before `vp i`, so only Node built-ins exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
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
  "Usage: node scripts/tjn-build-host-archive.ts --version V --expect-sha SHA --out <dir>";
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
    },
    strict: true,
    allowPositionals: false,
  });
  const version = values.version;
  const expectedSha = values["expect-sha"];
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

    await vp(["i"]);
    // Install may legitimately update a lockfile. Preserve it, but do not label
    // the resulting archive as a build of the requested clean commit.
    await requireCleanCheckout();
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

    await vp(["run", "--filter", "t3", "build"]);
    await vp(["run", "build:resource-monitor"]);
    // cli.ts invokes vp pack, which selects the managed Node version from this
    // environment variable. Never pass --target: Windows cross-downloads use tar.
    await run(process.execPath, ["apps/server/scripts/cli.ts", "build-exe"], {
      env: { ...env, VP_NODE_VERSION: seaNodeVersion },
    });
    const monitorDir = NodePath.join(scratch, "resource-monitor");
    const monitorStage = NodePath.join(monitorDir, platformKey);
    const monitorName = `t3-resource-monitor${extension}`;
    await NodeFSP.mkdir(monitorStage, { recursive: true });
    await NodeFSP.copyFile(
      NodePath.join(cargoTargetDir, rustTarget, "release", monitorName),
      NodePath.join(monitorStage, monitorName),
    );
    await run(
      process.execPath,
      [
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
      ],
      { env },
    );
    const stat = await NodeFSP.lstat(archive);
    requireState(
      stat.isFile() && stat.size > 0,
      "Build did not produce a regular, nonempty archive.",
    );
    const hash = NodeCrypto.createHash("sha256");
    for await (const chunk of NodeFS.createReadStream(archive)) {
      hash.update(chunk);
    }
    sha256 = hash.digest("hex");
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
  // This must remain the final stdout line: the coordinator reads it from its
  // build log, checks the local archive checksum, installs it, and removes the build cache.
  // portableCpu gates whether another host may take this archive; it never fails this build.
  const bounded = boundFindings(cpuFindings);
  // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
  console.log(
    JSON.stringify({
      archive,
      sha256,
      portableCpu: bounded.count === 0,
      cpuFindingCount: bounded.count,
      cpuFindings: bounded.findings,
    }),
  );
}

main().catch((error: unknown) => {
  const errors = error instanceof AggregateError ? error.errors : [error];
  for (const failure of errors) {
    // oxlint-disable-next-line effecttsgo/global-console -- standalone bootstrap before `vp i`; Effect's Console is not installed yet.
    console.error(failure instanceof Error ? failure.message : String(failure));
  }
  process.exitCode = 1;
});
