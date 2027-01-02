#!/usr/bin/env node
// Fork add-on: explicit Mac-owned orchestration for host-local builds and maintenance.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the runs.ts journal takes Promise steps, and the result-file guard needs lstat and a flushed exclusive write.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- host paths follow each host's OS through path.win32/path.posix, which Effect's local Path cannot express.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  compareVersions,
  deliveryDir,
  githubRepository,
  isUpdateTarget,
  record,
  Refusal,
  releaseVersion,
  requireState,
  resolveHostsConfigPath,
  run,
  sftp,
  sftpPath,
  sshNodeModule,
  validateRepository,
  version,
  type Host,
  type HostConfig,
  type Request,
  type Snapshot,
} from "./lib/tjn-hosts/remote.ts";
import {
  COMPACT_SQL,
  compactHost,
  compactPreflight,
  formatBytes,
  formatCompactReport,
  formatDbBreakdownTable,
  formatResourcesTable,
  probeHostDbBreakdown,
  probeHostResources,
  probeLocalDbBreakdown,
  evaluateFlags,
  probeLocalResources,
  type CompactPreflight,
  type DbBreakdownRow,
  type HostResourceReport,
  type ResourceRow,
} from "./lib/tjn-hosts/resources.ts";
import { beginRun, heldLocks, runSummary, type Journal, type Step } from "./lib/tjn-hosts/runs.ts";
import { runActivateIdleFleet } from "./lib/tjn-hosts/activateIdle.ts";
import { runFleetAuthSync } from "./lib/tjn-hosts/authSync.ts";
import { nvidiaStatus } from "./lib/tjn-hosts/nvidia.ts";
import {
  runFullMontyCli,
  runPostMontyCheck,
  type PostMontyReport,
} from "./lib/tjn-hosts/postMonty.ts";
import { cliUpdate, services, servicesUpdate } from "./lib/tjn-hosts/services.ts";

const ROOT = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const FLEET_RESULT_FILE = NodePath.join(
  NodeOS.homedir(),
  "Library",
  "Application Support",
  "t3code-fork",
  "host-fleet-build-result.json",
);
const DIST_CACHE_DIR = NodePath.join(NodePath.dirname(FLEET_RESULT_FILE), "dist-cache");
const SERVICES_RESULT_FILE = NodePath.join(
  NodePath.dirname(FLEET_RESULT_FILE),
  "host-services-result.json",
);
const USAGE = `Usage: node scripts/tjn-hosts.ts build-local --expect-sha <full-sha> [--result-file <path>]
       node scripts/tjn-hosts.ts stage-host <host> --expect-sha <full-sha>
       node scripts/tjn-hosts.ts status
       node scripts/tjn-hosts.ts doctor [<host>|--all] [--sessions] [--resources] [--db-breakdown] [--post-monty [--soak-seconds <n>] [--json]]
       node scripts/tjn-hosts.ts auth-sync [<host>|--all] [--dry-run] [--skip-validate] [--sync-reusable-oauth] [--json]
       node scripts/tjn-hosts.ts activate-idle [<host>|--all] [--expect-sha <full-sha>] [--dry-run]
       node scripts/tjn-hosts.ts full-monty [--dry-run] [--resume] [--skip-services] [--skip-auth-sync] [--activate-idle] [--swap-mac-app] [--soak-seconds <n>] [--write-receipt] [--summary "<text>"]
       node scripts/tjn-hosts.ts compact <host>|--all --confirm-idle [--if-bloated] [--skip-busy] [--dry-run]
       node scripts/tjn-hosts.ts prune <host>|--all --confirm-idle [--dry-run]
       node scripts/tjn-hosts.ts rollback <host> [--to version] --confirm-idle [--dry-run]
       node scripts/tjn-hosts.ts service-install <host>|--all --confirm-idle [--dry-run]
       node scripts/tjn-hosts.ts services-update [--with-clis|--no-clis] [--full-aiup]
       node scripts/tjn-hosts.ts cli-update [<host>|--all] [--dry-run] [--full-aiup]
       node scripts/tjn-hosts.ts receipt [--summary "<text>"] [--write]
       node scripts/tjn-hosts.ts nvidia-status [--local]
Exit codes: 0 success; 1 command/IO failure; 2 usage; 3 preflight refusal or locked host;
            4 fleet build may be partial (inspect host output before continuing).
For compact/prune/rollback/service-install, --dry-run prints the read-only preflight and steps; it changes
nothing and does not need --confirm-idle. Changing runs lock each host they cover and keep a phase
journal under ~/Library/Application Support/t3code-fork/host-runs.
doctor --resources queries each selected host (plus the local Mac when --all or no host is given)
for CPU cores, load/CPU%, T3 server RSS, host RAM, statev2.sqlite + WAL size, btrfs extent count
(Linux), cold-archive size, and active agent processes, highlighting DB > 4 GB, extents > 200k, or
free RAM < 2 GB. compact <host> --confirm-idle checks free disk >= 2x DB size, stops the T3 service
cleanly, runs offline SQLite VACUUM + WAL truncate + optimize (preserving btrfs checksums and zstd),
restarts the service, and prints exact Before -> After DB size and extent counts.
Every configured host builds its own server from the exact pushed SHA and stages it locally,
except a Windows or Linux host whose hosts.json entry opts in with archiveFrom (off unless configured): it
waits for that sibling's build of the same SHA, verifies the delivered archive and installs it, and
builds locally whenever the archive cannot be used. That fallback starts only after the sibling's
build ends, so it adds one full build in series; on a non-strict host, a Retry after the sibling
already staged the SHA always falls back, since a staged host keeps no archive. Setting
requireArchive: true on that archiveFrom host disables local fallback: on a later user Retry after
the sibling already staged or activated the exact SHA, if this host already staged or activated it
the run succeeds; if this host is missing it with no leftover delivery cache and a valid launcher
protocol, the sibling runs a locked archive-only redelivery from its clean pinned checkout into
ephemeral scratch without modifying existing installs or discarding leftovers, then this host
verifies and stages that archive. A first failed transfer never retries automatically, and any
leftover delivery cache, missing, unapproved, refused, or failed archive, or invalid protocol fails
closed instead of building locally. No GitHub release, tag or service restart
is part of this command. The existing idle-aware Update flow activates the staged version later.
Offline or failed hosts are listed and must succeed on a later user-triggered Update.
stage-host stages one Windows or Linux archiveFrom receiver configured with requireArchive: true for the
exact pushed SHA: it locks only its source and target hosts, runs check-staged on the target first
(skipping if already staged/active and refusing any leftover deliver-<target> cache), asks the
source to build-for-delivery from its clean pinned checkout into ephemeral scratch without modifying
the source's installed runtimes, and validates and stages that archive on the target with no local
fallback, no activation, no other hosts, and without touching desktop result receipts. Rollback requiring a database restore is refused
before stopping the service. After pruning a migrated release, fix forward; this tool never writes
live userdata. service-install moves each host's service onto the launcher of the build staged
for the pushed origin/main, the one-time local step a launcher protocol change needs; it refuses
hosts whose existing database has pending upstream, fork, or V2 preview migrations (it takes no
backup; use the normal Update queue or manual paired recovery in docs/operations/fork-host-releases.md).
services-update runs the updaters listed in hosts.json \`services\` (each waits for its own service
to be idle and prints a JSON result) and runs an automatic idle-gated CLI update across all
configured hosts and the local Mac (pass --with-clis to skip the idle gate, --no-clis to run
only hosts.json services, or --full-aiup to include agent-browser/agent-desktop/opencode/aiup);
exit 3 means one held, 1 that one failed.
cli-update updates PATH-installed coding-agent CLIs across selected hosts (plus the local Mac when
--all or no host is given, or \`local\`/\`mac\` for Mac only): runs \`agy update\` when \`agy\` is on
PATH, and runs \`aiup only --no-install --no-sudo --plain\` for \`codex\`/\`pi\` when managed by \`aiup\`
(pass --full-aiup to also converge \`agent-browser\`, \`agent-desktop\`, \`opencode\`, and \`aiup\`),
reporting per-host before -> after, current, or skipped summaries; --dry-run changes nothing.
nvidia-status fetches the free public NVIDIA NIM model catalog, compares live coding/reasoning
models against local ~/.pi/agent/models-store.json (and configured fleet hosts unless --local),
flags newly added or retired models, and prints a dynamic Tier 1 / Tier 2 strength ranking.`;

interface Release {
  tag_name: string;
  draft: boolean;
  body: string;
}

interface ReleaseReceipt {
  schemaVersion: 1;
  forkSha: string;
  upstreamTag: string;
  builders: Array<{ platform: Platform; role: string }>;
  migrations: Record<string, boolean>;
}

// The desktop app reads this Promise-based CLI's stdout and stderr lines; no Effect runtime runs here.
// oxlint-disable-next-line effecttsgo/global-console -- the one stdout writer for this CLI's output contract.
const writeOut = (line: string) => console.log(line);
// oxlint-disable-next-line effecttsgo/global-console -- the one stderr writer for this CLI's output contract.
const writeErr = (line: string) => console.error(line);

type Platform = "win32-x64" | "linux-x64";
const hostPath = (host: Host) => (host.os === "win32" ? NodePath.win32 : NodePath.posix);
const archiveName = (v: string, platform: Platform) =>
  `t3-${releaseVersion(v)}-${platform}.${platform === "win32-x64" ? "zip" : "tar.gz"}`;
const remoteShown = (host: Host, request: Record<string, unknown>) =>
  `ssh ${host.ssh} <host payload> ${JSON.stringify(request)}`;

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value);
}

type ResolvedHostConfig = HostConfig & { repository: string };

async function config(): Promise<ResolvedHostConfig> {
  const value: unknown = JSON.parse(await NodeFSP.readFile(resolveHostsConfigPath(), "utf8"));
  requireState(
    record(value) && value.version === 1 && record(value.hosts),
    "Unsupported hosts.json shape; expected version 1 and hosts.",
  );
  const repository =
    value.repository === undefined
      ? githubRepository(await git("remote", "get-url", "origin"))
      : validateRepository(value.repository);
  requireState(repository !== undefined, "Mac checkout origin must name a GitHub repository.");
  const hosts = value.hosts;
  requireState(Object.keys(hosts).length > 0, "No hosts configured.");
  for (const [name, raw] of Object.entries(hosts)) {
    requireState(
      text(name) && !name.startsWith("-") && record(raw),
      "Invalid configured host entry.",
    );
    requireState(raw.os === "win32" || raw.os === "linux", "Unsupported configured host OS.");
    requireState(
      text(raw.ssh) && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(raw.ssh),
      "ssh must be a host alias, not shell syntax or options.",
    );
    requireState(
      Array.isArray(raw.node) && raw.node.length > 0 && raw.node.every(text),
      "node must be a nonempty argv prefix.",
    );
    requireState(
      record(raw.env) &&
        Object.entries(raw.env).every(
          ([key, val]) =>
            /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
            typeof val === "string" &&
            !/[\r\n\0]/.test(val),
        ),
      "Invalid host environment.",
    );
    requireState(typeof raw.loginShell === "boolean", "loginShell must be boolean.");
    requireState(record(raw.service) && text(raw.service.file), "Missing service file.");
    requireState(
      raw.os === "win32"
        ? raw.service.kind === "task" && text(raw.service.name) && !/[?*[\]]/.test(raw.service.name)
        : raw.service.kind === "systemd" &&
            text(raw.service.unit) &&
            !raw.service.unit.startsWith("-"),
      "Service kind/name does not match host OS or contains selectors/options.",
    );
    const p = raw.os === "win32" ? NodePath.win32 : NodePath.posix;
    for (const entry of [raw.checkout, raw.t3Home, raw.cacheDir, raw.service.file]) {
      requireState(
        text(entry) && p.isAbsolute(entry),
        "Host paths must be absolute; no tilde or shell expansion.",
      );
    }
    const checkout = p.resolve(String(raw.checkout));
    const home = p.resolve(String(raw.t3Home));
    const cache = p.resolve(String(raw.cacheDir));
    const contains = (a: string, b: string) => {
      const left = raw.os === "win32" ? a.toLowerCase() : a;
      const right = raw.os === "win32" ? b.toLowerCase() : b;
      const relative = p.relative(left, right);
      return (
        relative === "" ||
        (!relative.startsWith(`..${p.sep}`) && relative !== ".." && !p.isAbsolute(relative))
      );
    };
    requireState(
      !contains(checkout, cache) &&
        !contains(cache, checkout) &&
        !contains(home, cache) &&
        !contains(cache, home),
      "Host cache must be disjoint from checkout and T3 home.",
    );
    requireState(
      !contains(p.join(home, "userdata"), raw.service.file),
      "Service file cannot be inside live userdata.",
    );
  }
  for (const [name, raw] of Object.entries(hosts)) {
    const requireArchive = record(raw) ? raw.requireArchive : undefined;
    const from = record(raw) ? raw.archiveFrom : undefined;
    requireState(
      requireArchive === undefined || typeof requireArchive === "boolean",
      "requireArchive must be boolean.",
    );
    if (from === undefined) {
      requireState(
        requireArchive !== true,
        "requireArchive requires archiveFrom to name another configured host.",
      );
      continue;
    }
    requireState(
      record(from) &&
        Object.keys(from).every((key) =>
          ["host", "sshFromSource", "nativeManifests"].includes(key),
        ),
      "archiveFrom supports only host, sshFromSource and nativeManifests; set requireArchive on the host entry.",
    );
    requireState(
      text(from.host) && from.host !== name && Object.hasOwn(hosts, from.host),
      "archiveFrom.host must name another configured host.",
    );
    const source = hosts[from.host];
    requireState(
      record(raw) &&
        record(source) &&
        raw.os === source.os &&
        (raw.os === "win32" || raw.os === "linux"),
      "archiveFrom is supported only between hosts of the same OS (win32 or linux).",
    );
    requireState(
      source.archiveFrom === undefined && source.requireArchive !== true,
      "An archiveFrom source must build its own archive.",
    );
    requireState(
      text(from.sshFromSource) && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(from.sshFromSource),
      "archiveFrom.sshFromSource must be the source host's SSH alias for this host.",
    );
    requireState(
      Array.isArray(from.nativeManifests) &&
        from.nativeManifests.every(
          (digest) => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest),
        ),
      "archiveFrom.nativeManifests must list audited SHA-256 manifest digests.",
    );
  }
  return { ...value, repository } as unknown as ResolvedHostConfig;
}

const git = (...args: string[]) => run("git", args, { cwd: ROOT });

// remoteSource() sends these to every host, so they must match the requested commit.
const SHIPPED_PATHS = [
  "scripts",
  "packages/shared/src/semver.ts",
  "apps/server/src/cloud/currentRuntime.ts",
];
const shippedFilesAt = async (sha: string) =>
  (await git("status", "--porcelain", "--", ...SHIPPED_PATHS)) === "" &&
  (await git("diff", "--name-only", sha, "--", ...SHIPPED_PATHS)) === "";
const gh = (...args: string[]) => run("gh", args, { cwd: ROOT });

async function releases(repository: string): Promise<Release[]> {
  const pages: unknown = JSON.parse(
    await gh("api", `repos/${repository}/releases?per_page=100`, "--paginate", "--slurp"),
  );
  requireState(Array.isArray(pages) && pages.every(Array.isArray), "Invalid release listing.");
  const list: unknown[] = pages.flat();
  return list.map((item) => {
    requireState(
      record(item) &&
        text(item.tag_name) &&
        !item.tag_name.startsWith("-") &&
        typeof item.draft === "boolean" &&
        (item.body === null || typeof item.body === "string"),
      "Unexpected release metadata.",
    );
    return { tag_name: item.tag_name, draft: item.draft, body: item.body ?? "" };
  });
}

function currentRelease(list: Release[]) {
  const published = list.filter((release) => !release.draft);
  requireState(
    published.length === 1 && published[0]!.tag_name.startsWith("v"),
    "Expected exactly one published fork release.",
  );
  version(published[0]!.tag_name.slice(1));
  return published[0]!;
}

async function remoteSource() {
  const source = await NodeFSP.readFile(
    new URL("./lib/tjn-hosts/remote.ts", import.meta.url),
    "utf8",
  );
  const semver = await NodeFSP.readFile(
    new URL("../packages/shared/src/semver.ts", import.meta.url),
    "utf8",
  );
  const currentRuntime = await NodeFSP.readFile(
    new URL("../apps/server/src/cloud/currentRuntime.ts", import.meta.url),
    "utf8",
  );
  const sharedImport = 'import { compareSemverVersions } from "@t3tools/shared/semver";';
  const currentRuntimeImport = `import {
  currentRuntimePaths,
  syncCurrentRuntime,
} from "../../../apps/server/src/cloud/currentRuntime.ts";`;
  requireState(
    source.includes(sharedImport) && source.includes(currentRuntimeImport),
    "Remote payload shared imports changed; refusing an incomplete payload.",
  );
  // Ship the exact shared implementations: remote preflight must also work before dependencies are
  // installed, and runtime/current must be laid out exactly as the service launcher lays it out.
  return `${semver}\n${currentRuntime}\n${source.replace(sharedImport, "").replace(currentRuntimeImport, "")}\ntry {
  const request = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
  const result = await runHost(request);
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Refusal ? error.exitCode : 1;
}\n`;
}

async function remote(
  host: Host,
  repository: string,
  request: Omit<Request, "host" | "repository">,
): Promise<unknown> {
  const output = await sshNodeModule(host, await remoteSource(), { ...request, host, repository });
  return JSON.parse(output);
}

async function snapshot(host: Host, repository: string): Promise<Snapshot> {
  const value = await remote(host, repository, { action: "inspect" });
  requireState(
    record(value) &&
      record(value.state) &&
      (value.runtime === null || record(value.runtime)) &&
      Array.isArray(value.versions) &&
      Array.isArray(value.backups) &&
      record(value.backupVersions) &&
      record(value.backupErrors) &&
      Array.isArray(value.stagingBackups) &&
      typeof value.environmentId === "string",
    "Invalid host snapshot.",
  );
  version(value.state.activeVersion);
  return value as unknown as Snapshot;
}

interface LocalBuildPlan {
  sha: string;
  nightly: string;
  targetVersion: string;
}

async function launcherProtocolAt(sha: string) {
  const match = /^export const SERVICE_LAUNCHER_PROTOCOL = (\d+) as const;$/m.exec(
    await git("show", `${sha}:apps/server/src/cloud/serviceProtocol.ts`),
  );
  requireState(match !== null, "Could not read SERVICE_LAUNCHER_PROTOCOL at the pushed commit.");
  const protocol = Number(match[1]);
  requireState(
    Number.isSafeInteger(protocol) && protocol >= 3,
    "Invalid SERVICE_LAUNCHER_PROTOCOL at the pushed commit.",
  );
  return protocol;
}

async function localBuildPreflight(sha: string, repository: string): Promise<LocalBuildPlan> {
  requireState(/^[a-f0-9]{40}$/.test(sha), "Expected a full lowercase commit SHA.");
  requireState((await git("branch", "--show-current")) === "main", "Mac checkout is not on main.");
  requireState(await shippedFilesAt(sha), "The host build tools differ from the requested commit.");
  for (const args of [
    ["remote", "get-url", "origin"],
    ["remote", "get-url", "--push", "origin"],
  ]) {
    requireState(
      githubRepository(await git(...args)) === repository,
      "Origin must fetch and push only the fork.",
    );
  }
  requireState(
    /^(?:https:\/\/github\.com\/|git@github\.com:)pingdotgg\/t3code(?:\.git)?$/.test(
      await git("remote", "get-url", "upstream"),
    ),
    "Upstream remote is not the expected repository.",
  );
  requireState(
    (await git("cat-file", "-t", sha)) === "commit",
    "Requested SHA is not a local commit.",
  );
  requireState(
    (await git("ls-remote", "origin", "refs/heads/main")).split(/\s/)[0] === sha,
    "The requested SHA is not the current pushed origin/main commit.",
  );

  const tags = (await git("tag", "--merged", sha, "--list", "v*-nightly.*"))
    .split("\n")
    .filter(Boolean);
  const nightly = tags
    .map((tag) => version(tag.slice(1)))
    .sort(compareVersions)
    .at(-1);
  requireState(
    nightly !== undefined,
    "No merged upstream nightly tag found for the requested commit.",
  );
  const tag = `v${nightly}`;
  requireState(
    (await git("cat-file", "-t", `refs/tags/${tag}`)) === "commit",
    "Upstream nightly tag is not lightweight; refusing to build from it.",
  );
  const tagSha = await git("rev-parse", `refs/tags/${tag}`);
  requireState(
    (await git("ls-remote", "upstream", `refs/tags/${tag}`)).split(/\s/)[0] === tagSha,
    "Local nightly tag differs from upstream.",
  );
  return { sha, nightly, targetVersion: version(`${nightly}+${sha.slice(0, 12)}`) };
}

function resultFile(value: string | undefined) {
  const selected = NodePath.resolve(value ?? FLEET_RESULT_FILE);
  requireState(
    NodePath.isAbsolute(selected) && selected === FLEET_RESULT_FILE,
    `--result-file must be ${FLEET_RESULT_FILE}.`,
  );
  return selected;
}

async function clearResultFile(file: string) {
  const directory = NodePath.dirname(file);
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  requireState(
    (await NodeFSP.realpath(directory)) === directory,
    "Fleet result directory resolves through a link; refusing to write it.",
  );
  try {
    const stat = await NodeFSP.lstat(file);
    requireState(
      stat.isFile() && !stat.isSymbolicLink(),
      "Fleet result path is not a regular file.",
    );
    await NodeFSP.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function writeResultFile(file: string, commit: string, targetVersion: string) {
  const temporary = `${file}.${process.pid}.tmp`;
  await NodeFSP.writeFile(temporary, `${JSON.stringify({ commit, targetVersion })}\n`, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  try {
    await NodeFSP.rename(temporary, file);
  } catch (error) {
    await NodeFSP.rm(temporary, { force: true });
    throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function markDesktopHostReleaseRunning(sha: string): Promise<void> {
  const configuredHome = process.env.T3CODE_HOME?.trim();
  const t3Home =
    configuredHome && configuredHome.length > 0
      ? NodePath.resolve(configuredHome)
      : NodePath.join(NodeOS.homedir(), ".t3");
  const userdataDir = NodePath.join(t3Home, "userdata");
  const recordPath = NodePath.join(userdataDir, "host-release.json");
  const exitPath = NodePath.join(userdataDir, "host-release.exit");
  try {
    const recordStat = await NodeFSP.lstat(recordPath);
    if (!recordStat.isFile() || recordStat.isSymbolicLink()) return;
    const existing: unknown = JSON.parse(await NodeFSP.readFile(recordPath, "utf8"));
    if (!record(existing)) return;
    if (
      typeof existing.pid === "number" &&
      Number.isSafeInteger(existing.pid) &&
      existing.pid > 0 &&
      existing.pid !== process.pid &&
      isProcessAlive(existing.pid)
    ) {
      return;
    }
    const shortSha = sha.slice(0, 12);
    // oxlint-disable-next-line effecttsgo/global-date -- standalone Promise CLI timestamp for desktop host-release sync.
    const startedAt = Date.now();
    const updated = {
      build: typeof existing.build === "string" ? existing.build : shortSha,
      commit: sha,
      pid: process.pid,
      startedAt,
      operation: "build-local",
      refusal: null,
    };
    const tmp = `${recordPath}.${process.pid}.tmp`;
    await NodeFSP.writeFile(tmp, JSON.stringify(updated), { flag: "wx", mode: 0o600, flush: true });
    try {
      await NodeFSP.rename(tmp, recordPath);
    } catch (error) {
      await NodeFSP.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
    await NodeFSP.rm(exitPath, { force: true }).catch(() => undefined);
  } catch {
    // Best-effort sync; never fail build-local if optional desktop state is absent.
  }
}

async function syncDesktopHostReleaseRecord(sha: string, nightly: string): Promise<void> {
  const configuredHome = process.env.T3CODE_HOME?.trim();
  const t3Home =
    configuredHome && configuredHome.length > 0
      ? NodePath.resolve(configuredHome)
      : NodePath.join(NodeOS.homedir(), ".t3");
  const userdataDir = NodePath.join(t3Home, "userdata");
  const recordPath = NodePath.join(userdataDir, "host-release.json");
  const legacyResultPath = NodePath.join(userdataDir, "host-fleet-build-result.json");
  const resultPath = FLEET_RESULT_FILE;
  const exitPath = NodePath.join(userdataDir, "host-release.exit");
  try {
    const recordStat = await NodeFSP.lstat(recordPath);
    if (!recordStat.isFile() || recordStat.isSymbolicLink()) {
      return;
    }
    const existing: unknown = JSON.parse(await NodeFSP.readFile(recordPath, "utf8"));
    if (!record(existing)) {
      return;
    }
    if (
      typeof existing.pid === "number" &&
      Number.isSafeInteger(existing.pid) &&
      existing.pid > 0 &&
      existing.pid !== process.pid &&
      isProcessAlive(existing.pid)
    ) {
      return;
    }
    const exitStat = await NodeFSP.lstat(exitPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (exitStat !== null && (!exitStat.isFile() || exitStat.isSymbolicLink())) {
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-date -- standalone Promise CLI timestamp for desktop host-release sync.
    const startedAt = Date.now();
    const shortSha = sha.slice(0, 12);
    const updated = {
      build: `${nightly}@${shortSha}`,
      commit: sha,
      pid: null,
      startedAt,
      operation: "build-local",
      refusal: null,
    };
    const buildResult = {
      commit: sha,
      targetVersion: `${nightly}+${shortSha}`,
    };
    const writeAtomic = async (targetPath: string, content: string) => {
      const tmp = `${targetPath}.${process.pid}.tmp`;
      await NodeFSP.writeFile(tmp, content, {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      try {
        await NodeFSP.rename(tmp, targetPath);
      } catch (error) {
        await NodeFSP.rm(tmp, { force: true }).catch(() => undefined);
        throw error;
      }
    };
    await NodeFSP.mkdir(NodePath.dirname(resultPath), { recursive: true, mode: 0o700 });
    await writeAtomic(resultPath, `${JSON.stringify(buildResult)}\n`);
    await writeAtomic(recordPath, JSON.stringify(updated));
    await writeAtomic(exitPath, "0\n");
    if (legacyResultPath !== resultPath) {
      await NodeFSP.rm(legacyResultPath, { force: true }).catch(() => undefined);
    }
  } catch {
    // Best-effort sync; never fail build-local if optional desktop state is absent or unwritable.
  }
}

const DIST_HASHED_ASSET_NAME_PATTERN = /^[^/\\]+-[A-Za-z0-9_-]{8,}(?:\.[^/\\]+)+$/u;

function isHashedAssetFileName(name: string): boolean {
  return (
    DIST_HASHED_ASSET_NAME_PATTERN.test(name) &&
    !name.includes("..") &&
    !name.endsWith(".map") &&
    !/[\r\n\0]/u.test(name)
  );
}

function parseDistManifest(raw: unknown): Record<string, number> {
  if (!record(raw) || !record(raw.assets)) {
    return {};
  }
  const assets: Record<string, number> = {};
  for (const [name, size] of Object.entries(raw.assets)) {
    if (
      isHashedAssetFileName(name) &&
      typeof size === "number" &&
      Number.isSafeInteger(size) &&
      size >= 0
    ) {
      assets[name] = size;
    }
  }
  return assets;
}

const RUNTIME_VERSION_CHUNK_PATTERN = /^runtimeVersion(?:-[A-Za-z0-9_-]+)?\.mjs$/u;

function hasCompiledForkBuildMarker(source: string, sha12: string): boolean {
  return (
    source.includes("T3_SERVICE_LAUNCHER_VERSION") &&
    (source.includes(`\`${sha12}\``) ||
      source.includes(`"${sha12}"`) ||
      source.includes(`'${sha12}'`))
  );
}

async function verifyLocalDistFallbackForSha(
  sha: string,
  serverDistDir: string,
  webDistDir: string,
): Promise<boolean> {
  if (!/^[a-f0-9]{40}$/u.test(sha)) {
    return false;
  }
  const sha12 = sha.slice(0, 12);
  try {
    const [headSha, dirtyTracked] = await Promise.all([
      git("rev-parse", "HEAD"),
      git("status", "--porcelain", "--untracked-files=no", "--", "apps", "packages"),
    ]);
    if (headSha.trim() !== sha || dirtyTracked.trim().length > 0) {
      return false;
    }

    const webShaRaw = await NodeFSP.readFile(
      NodePath.join(webDistDir, ".t3-dist-sha"),
      "utf8",
    ).catch(() => "");
    if (webShaRaw.trim() === sha) {
      await NodeFSP.writeFile(NodePath.join(serverDistDir, ".t3-dist-sha"), `${sha}\n`);
      return true;
    }

    const distEntries = await NodeFSP.readdir(serverDistDir);
    const runtimeVersionChunks = distEntries.filter((entry) =>
      RUNTIME_VERSION_CHUNK_PATTERN.test(entry),
    );
    const markerTargets =
      runtimeVersionChunks.length > 0
        ? runtimeVersionChunks.map((entry) => NodePath.join(serverDistDir, entry))
        : [NodePath.join(serverDistDir, "bin.mjs")];

    const contents = await Promise.all(
      markerTargets.map((filePath) => NodeFSP.readFile(filePath, "utf8")),
    );
    if (!contents.every((source) => hasCompiledForkBuildMarker(source, sha12))) {
      return false;
    }

    await Promise.all([
      NodeFSP.writeFile(NodePath.join(serverDistDir, ".t3-dist-sha"), `${sha}\n`),
      NodeFSP.writeFile(NodePath.join(webDistDir, ".t3-dist-sha"), `${sha}\n`),
    ]);
    return true;
  } catch {
    return false;
  }
}

async function ensureLocalDistForSha(sha: string): Promise<boolean> {
  if (process.env.T3CODE_SHIP_DIST === "0") {
    writeOut("dist-bundle: disabled via T3CODE_SHIP_DIST=0; hosts will compile locally.");
    return false;
  }
  if (await hasLocalDistForSha(sha)) {
    return true;
  }
  const sha12 = sha.slice(0, 12);
  try {
    const [headSha, dirtyTracked] = await Promise.all([
      git("rev-parse", "HEAD"),
      git("status", "--porcelain", "--untracked-files=no", "--", "apps", "packages"),
    ]);
    if (headSha.trim() !== sha || dirtyTracked.trim().length > 0) {
      return false;
    }
    writeOut(
      `dist-bundle: prebuilding shared web+server dist once on Mac for ${sha12} (skips remote Vite/TS compiles)...`,
    );
    const startMs = performance.now();
    await run("vp", ["run", "--filter", "@t3tools/web", "--filter", "t3", "build"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
        T3CODE_FORK_BUILD: sha12,
      },
    });
    const webDistDir = NodePath.join(ROOT, "apps", "web", "dist");
    const serverDistDir = NodePath.join(ROOT, "apps", "server", "dist");
    await Promise.all([
      NodeFSP.writeFile(NodePath.join(serverDistDir, ".t3-dist-sha"), `${sha}\n`),
      NodeFSP.writeFile(NodePath.join(webDistDir, ".t3-dist-sha"), `${sha}\n`),
    ]);
    const secs = ((performance.now() - startMs) / 1000).toFixed(1);
    writeOut(`dist-bundle: Mac prebuild ready for ${sha12} in ${secs}s; shipping to build hosts.`);
    return true;
  } catch (error) {
    writeOut(
      `dist-bundle: Mac prebuild failed (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); hosts will compile locally.`,
    );
    return false;
  }
}

async function hasLocalDistForSha(sha: string): Promise<boolean> {
  if (process.env.T3CODE_SHIP_DIST === "0") {
    writeOut("dist-bundle: disabled via T3CODE_SHIP_DIST=0; hosts will compile locally.");
    return false;
  }
  const webDistDir = NodePath.join(ROOT, "apps", "web", "dist");
  const serverDistDir = NodePath.join(ROOT, "apps", "server", "dist");
  const webIndex = NodePath.join(webDistDir, "index.html");
  const serverEntry = NodePath.join(serverDistDir, "bin.mjs");
  const distShaFile = NodePath.join(serverDistDir, ".t3-dist-sha");
  const sha12 = sha.slice(0, 12);
  try {
    const [webStat, serverStat] = await Promise.all([
      NodeFSP.stat(webIndex),
      NodeFSP.stat(serverEntry),
    ]);
    if (!webStat.isFile() || !serverStat.isFile()) {
      writeOut(
        `dist-bundle: local Mac dist missing or .t3-dist-sha mismatch for ${sha12}; hosts will compile locally.`,
      );
      return false;
    }
  } catch {
    writeOut(`dist-bundle: local Mac dist not available for ${sha12}; hosts will compile locally.`);
    return false;
  }

  try {
    const shaRaw = await NodeFSP.readFile(distShaFile, "utf8");
    if (shaRaw.trim() !== sha) {
      writeOut(
        `dist-bundle: local Mac dist missing or .t3-dist-sha mismatch for ${sha12}; hosts will compile locally.`,
      );
      return false;
    }
    return true;
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      (await verifyLocalDistFallbackForSha(sha, serverDistDir, webDistDir))
    ) {
      writeOut(
        `dist-bundle: verified local Mac dist for ${sha12} from compiled fork build marker and stamped .t3-dist-sha.`,
      );
      return true;
    }
    writeOut(`dist-bundle: local Mac dist not available for ${sha12}; hosts will compile locally.`);
    return false;
  }
}

async function computeOmittedDistAssets(
  webDistDir: string,
  hostManifests: readonly Readonly<Record<string, number>>[],
): Promise<Record<string, number>> {
  const firstManifest = hostManifests[0];
  if (
    firstManifest === undefined ||
    hostManifests.some((manifest) => Object.keys(manifest).length === 0)
  ) {
    return {};
  }
  const localAssetsDir = NodePath.join(webDistDir, "assets");
  try {
    const dirStat = await NodeFSP.lstat(localAssetsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return {};
    }
    const entries = await NodeFSP.readdir(localAssetsDir, { withFileTypes: true });
    const omitted: Record<string, number> = {};
    await Promise.all(
      entries.map(async (entry) => {
        if (
          entry.isDirectory() ||
          entry.isSymbolicLink() ||
          !isHashedAssetFileName(entry.name) ||
          !Object.hasOwn(firstManifest, entry.name)
        ) {
          return;
        }
        const expectedSize = firstManifest[entry.name];
        if (expectedSize === undefined) {
          return;
        }
        if (
          !hostManifests.every(
            (manifest) =>
              Object.hasOwn(manifest, entry.name) && manifest[entry.name] === expectedSize,
          )
        ) {
          return;
        }
        try {
          const stat = await NodeFSP.lstat(NodePath.join(localAssetsDir, entry.name));
          if (stat.isFile() && !stat.isSymbolicLink() && stat.size === expectedSize) {
            omitted[entry.name] = stat.size;
          }
        } catch {
          // Ignore files that disappeared concurrently; they will not be omitted.
        }
      }),
    );
    return omitted;
  } catch {
    return {};
  }
}

interface PackedDistBundle {
  readonly tarballPath: string;
  readonly tarballBytes: number;
  readonly omittedCount: number;
  readonly savedBytes: number;
}

async function packLocalDistBundle(
  sha: string,
  omittedAssets: Readonly<Record<string, number>>,
): Promise<PackedDistBundle | undefined> {
  const webDistDir = NodePath.join(ROOT, "apps", "web", "dist");
  const serverDistDir = NodePath.join(ROOT, "apps", "server", "dist");
  const sha12 = sha.slice(0, 12);
  await NodeFSP.mkdir(DIST_CACHE_DIR, { recursive: true, mode: 0o700 });
  const stageDir = NodePath.join(DIST_CACHE_DIR, `stage-${sha12}-${process.pid}`);
  const tarballPath = NodePath.join(DIST_CACHE_DIR, `dist-${sha12}.tar.gz`);
  await NodeFSP.rm(stageDir, { recursive: true, force: true });
  await NodeFSP.rm(tarballPath, { force: true });
  try {
    await NodeFSP.mkdir(stageDir, { mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(stageDir, ".t3-dist-sha"), `${sha}\n`, {
      mode: 0o600,
    });
    await NodeFSP.symlink(serverDistDir, NodePath.join(stageDir, "server-dist"));

    const actuallyOmitted: Record<string, number> = {};
    let savedBytes = 0;
    if (Object.keys(omittedAssets).length === 0) {
      await NodeFSP.symlink(webDistDir, NodePath.join(stageDir, "web-dist"));
    } else {
      const stagedWebDist = NodePath.join(stageDir, "web-dist");
      await NodeFSP.mkdir(stagedWebDist, { mode: 0o700 });
      const webEntries = await NodeFSP.readdir(webDistDir, { withFileTypes: true });
      for (const entry of webEntries) {
        const sourcePath = NodePath.join(webDistDir, entry.name);
        const stagedPath = NodePath.join(stagedWebDist, entry.name);
        if (entry.name === "assets" && entry.isDirectory() && !entry.isSymbolicLink()) {
          await NodeFSP.mkdir(stagedPath, { mode: 0o700 });
          const assetEntries = await NodeFSP.readdir(sourcePath, { withFileTypes: true });
          for (const assetEntry of assetEntries) {
            const assetSourcePath = NodePath.join(sourcePath, assetEntry.name);
            const expectedSize = Object.hasOwn(omittedAssets, assetEntry.name)
              ? omittedAssets[assetEntry.name]
              : undefined;
            if (expectedSize !== undefined) {
              const assetStat = await NodeFSP.lstat(assetSourcePath);
              if (
                assetStat.isFile() &&
                !assetStat.isSymbolicLink() &&
                assetStat.size === expectedSize
              ) {
                actuallyOmitted[assetEntry.name] = assetStat.size;
                savedBytes += assetStat.size;
                continue;
              }
            }
            await NodeFSP.symlink(assetSourcePath, NodePath.join(stagedPath, assetEntry.name));
          }
        } else {
          await NodeFSP.symlink(sourcePath, stagedPath);
        }
      }
    }

    const omittedCount = Object.keys(actuallyOmitted).length;
    const tarEntries = [".t3-dist-sha", "web-dist", "server-dist"];
    if (omittedCount > 0) {
      await NodeFSP.writeFile(
        NodePath.join(stageDir, ".t3-delta-assets.json"),
        `${JSON.stringify({ version: 1, assets: actuallyOmitted })}\n`,
        { mode: 0o600 },
      );
      tarEntries.splice(1, 0, ".t3-delta-assets.json");
    }

    await run(
      "tar",
      [
        "-czLf",
        tarballPath,
        "--exclude=*.map",
        "--exclude=web-dist/.t3-dist-sha",
        "--exclude=server-dist/.t3-dist-sha",
        "--exclude=server-dist/client",
        "--exclude=server-dist/client/*",
        "-C",
        stageDir,
        ...tarEntries,
      ],
      { env: { ...process.env, COPYFILE_DISABLE: "1", GZIP: "-1" } },
    );
    const tarballBytes = (await NodeFSP.stat(tarballPath)).size;
    return { tarballPath, tarballBytes, omittedCount, savedBytes };
  } catch (error) {
    await NodeFSP.rm(tarballPath, { force: true }).catch(() => undefined);
    writeOut(
      `dist-bundle: failed to pack local Mac dist (${hostFailureReason(error instanceof Error ? error.message : String(error))}); hosts will compile locally.`,
    );
    return undefined;
  } finally {
    await NodeFSP.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function shipDistBundleToBuildHosts(
  cfg: ResolvedHostConfig,
  primaryBuildHosts: readonly string[],
  sha: string,
): Promise<Map<string, string>> {
  const reuseDistByHost = new Map<string, string>();
  if (primaryBuildHosts.length === 0) {
    return reuseDistByHost;
  }
  if (!(await ensureLocalDistForSha(sha))) {
    return reuseDistByHost;
  }
  const hostManifests = await Promise.all(
    primaryBuildHosts.map(async (name): Promise<Record<string, number>> => {
      const host = cfg.hosts[name]!;
      try {
        const raw = await remote(host, cfg.repository, { action: "dist-manifest" });
        return parseDistManifest(raw);
      } catch {
        return {};
      }
    }),
  );
  const webDistDir = NodePath.join(ROOT, "apps", "web", "dist");
  const omittedAssets = await computeOmittedDistAssets(webDistDir, hostManifests);
  const packed = await packLocalDistBundle(sha, omittedAssets);
  if (packed === undefined) {
    return reuseDistByHost;
  }
  const sha12 = sha.slice(0, 12);
  const formatMb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
  const sizeMb = formatMb(packed.tarballBytes);
  if (packed.omittedCount > 0) {
    const savedMb = formatMb(packed.savedBytes);
    writeOut(
      `dist-bundle: shipping ${sizeMb} MB delta (${sha12}, reused ${packed.omittedCount} unchanged hashed assets, saved ${savedMb} MB) to ${primaryBuildHosts.join(", ")}.`,
    );
  } else {
    writeOut(
      `dist-bundle: shipping ${sizeMb} MB full bundle (${sha12}) to ${primaryBuildHosts.join(", ")}.`,
    );
  }
  try {
    await Promise.all(
      primaryBuildHosts.map(async (name) => {
        const host = cfg.hosts[name]!;
        const hp = hostPath(host);
        const remoteTarball = hp.join(host.cacheDir, `dist-${sha12}.tar.gz`);
        try {
          await sftp(
            host.ssh,
            [
              ["-mkdir", sftpPath(host.os, host.cacheDir)],
              ["put", packed.tarballPath, sftpPath(host.os, remoteTarball)],
            ],
            DIST_CACHE_DIR,
          );
          const extracted = await remote(host, cfg.repository, {
            action: "extract-dist",
            sha,
          });
          requireState(
            record(extracted) &&
              typeof extracted.reuseDistDir === "string" &&
              extracted.reuseDistDir.length > 0,
            `${name} returned an unexpected extract-dist result.`,
          );
          reuseDistByHost.set(name, extracted.reuseDistDir);
        } catch (error) {
          writeOut(
            `${name}: dist-bundle upload/extract skipped (${hostFailureReason(error instanceof Error ? error.message : String(error))}); falling back to local compilation.`,
          );
        }
      }),
    );
  } finally {
    await NodeFSP.rm(packed.tarballPath, { force: true }).catch(() => undefined);
  }
  return reuseDistByHost;
}

async function buildLocal(cfg: ResolvedHostConfig, sha: string, resultPath: string) {
  const hosts = Object.keys(cfg.hosts);
  const failures: string[] = [];
  const completed: string[] = [];
  // Receivers of a sibling's archive (opt-in archiveFrom); everyone else builds as before.
  const receiversOf = (source: string) =>
    hosts.filter((name) => cfg.hosts[name]!.archiveFrom?.host === source);
  const strictReceiversOf = (source: string) =>
    receiversOf(source).filter((name) => cfg.hosts[name]!.requireArchive === true);
  const receiving = hosts.some((name) => cfg.hosts[name]!.archiveFrom !== undefined);
  const buildStep = (name: string): Step => {
    const from = cfg.hosts[name]!.archiveFrom;
    return {
      host: name,
      phase: "build-and-stage",
      mutates: true,
      does: [
        remoteShown(cfg.hosts[name]!, {
          repository: cfg.repository,
          action: "build-and-stage",
          version: "<nightly>+<requested-sha-12>",
          sha,
          ...(receiversOf(name).length > 0
            ? { deliverTo: receiversOf(name), launcherProtocol: "<at requested sha>" }
            : {}),
        }),
        "build from the exact requested commit on this host, install it as a local pending runtime, and remove the intermediate archive",
        ...receiversOf(name).map(
          (receiver) =>
            `before removing it: if the build used no CPU flags past x86-64-v2 plus AVX and the requested launcher protocol, sftp the archive to ${receiver} (${cfg.hosts[receiver]!.archiveFrom!.sshFromSource})`,
        ),
        ...(from === undefined
          ? []
          : [
              `only if the archive from ${from.host} was not used, after ${from.host}'s build ended (one more full build in series); first removes this commit's own deliver-<target> folder if one was left, and no other cache`,
            ]),
      ],
      ifStopped: `${name} may have a partial build cache or a fully staged runtime; inspect that host before retrying.`,
    };
  };
  const redeliverStep = (name: string): Step => {
    const strictReceivers = strictReceiversOf(name);
    return {
      host: name,
      phase: "redeliver-archive",
      mutates: true,
      does: [
        remoteShown(cfg.hosts[name]!, {
          repository: cfg.repository,
          action: "redeliver-archive",
          version: "<nightly>+<requested-sha-12>",
          sha,
          deliverTo: strictReceivers,
          launcherProtocol: "<at requested sha>",
        }),
        `only on a later Retry after ${name} already staged or activated this exact commit, coalesced for requireArchive receivers (${strictReceivers.join(", ")}) missing the target with no leftover deliver-<target> cache and a valid launcher protocol: lock ${name}, verify stagePreflight, build from the clean pinned checkout into ephemeral scratch without modifying existing installs or discarding leftovers, sftp to eligible receivers if portable and protocol-matched, and remove only its own scratch`,
      ],
      ifStopped: `${name} may hold an ephemeral redeliver-<target>-* scratch directory under ${cfg.hosts[name]!.cacheDir} and an eligible receiver may hold deliver-<target>; existing installs on ${name} were not modified. Inspect before retrying.`,
    };
  };
  await changing("build-local", hosts, "whole", async (journal) => {
    journal.plan([
      {
        host: null,
        phase: "clear-result",
        mutates: true,
        does: [`remove stale result ${resultPath}`],
        ifStopped: "The stale result was removed; no host build may have started.",
      },
      ...hosts.flatMap((name): Step[] => {
        const host = cfg.hosts[name]!;
        const from = host.archiveFrom;
        if (from === undefined) {
          return strictReceiversOf(name).length > 0
            ? [buildStep(name), redeliverStep(name)]
            : [buildStep(name)];
        }
        const strict = host.requireArchive === true;
        const tryArchive: Step = {
          host: name,
          phase: "try-archive",
          mutates: true,
          does: [
            remoteShown(host, {
              repository: cfg.repository,
              action: "stage-archive",
              version: "<nightly>+<requested-sha-12>",
              sha,
              sha256: `<${from.host} build receipt>`,
              launcherProtocol: "<at requested sha>",
            }),
            strict
              ? `requireArchive is enabled: if ${from.host} built and delivered this exact commit, verify the archive checksum and approved native binary manifest, install it as a local pending runtime, and remove this commit's delivered archive. On a later Retry after ${from.host} already staged or activated this commit, run check-staged: succeed if already staged/active at the exact SHA, or if missing with no leftover deliver-<target> cache and a valid launcher protocol wait for ${from.host}'s coalesced redeliver-archive step and then verify and stage that archive. Any leftover delivery cache, missing, refused, unapproved, or failed archive, or invalid protocol fails closed without building locally (a first failed transfer never retries automatically)`
              : `only if ${from.host} built and delivered this exact commit: verify the archive checksum and approved native binary manifest, install it as a local pending runtime, and remove this commit's delivered archive. A refusal changes nothing here and is recorded as done; build-and-stage below then runs`,
          ],
          ifStopped: strict
            ? `${name} may hold ${hostPath(host).join(host.cacheDir, "deliver-<target>")} or a fully staged runtime; inspect both ${from.host} and ${name} before retrying (requireArchive disables local fallback builds).`
            : `${name} may hold this commit's delivered archive or a fully staged runtime; a local build or Retry of this commit removes the former.`,
        };
        return strict ? [tryArchive] : [tryArchive, buildStep(name)];
      }),
      {
        host: null,
        phase: "write-result",
        mutates: true,
        does: [`write ${resultPath} only after every configured host staged this target`],
        ifStopped:
          "All hosts may be staged, but the desktop will not queue activation without the result file.",
      },
    ]);
    await journal.step(null, "clear-result", async () => {
      await clearResultFile(resultPath);
      await markDesktopHostReleaseRunning(sha);
    });
    const plan = await journal.step(null, "preflight", async () => ({
      ...(await localBuildPreflight(sha, cfg.repository)),
      // Delivery is opt-in: an unreadable protocol disables delivery (non-strict receivers fall
      // back locally; requireArchive receivers fail closed).
      launcherProtocol: receiving
        ? await launcherProtocolAt(sha).catch(() => undefined)
        : undefined,
    }));

    // Pre-check staged state across all configured hosts in parallel before packing/shipping
    // dist.tar.gz or entering receive(), so already-staged primary builders skip dist uploads
    // and already-staged archiveFrom receivers skip waiting and serial fallback builds.
    const preStagedByHost = new Map<string, Record<string, unknown>>();
    await Promise.all(
      hosts.map(async (name) => {
        const host = cfg.hosts[name]!;
        try {
          const checked = await remote(host, cfg.repository, {
            action: "check-staged",
            version: plan.targetVersion,
            sha: plan.sha,
          });
          if (
            record(checked) &&
            checked.targetVersion === plan.targetVersion &&
            (checked.status === "already-staged" || checked.status === "already-active")
          ) {
            preStagedByHost.set(name, checked);
          }
        } catch {
          // Best-effort fast-path check; authoritative build/receive handles any host error.
        }
      }),
    );

    const primaryBuildHosts = hosts.filter((name) => cfg.hosts[name]!.archiveFrom === undefined);
    const unStagedPrimaryBuildHosts = primaryBuildHosts.filter(
      (name) => !preStagedByHost.has(name),
    );
    const reuseDistByHost = await shipDistBundleToBuildHosts(
      cfg,
      unStagedPrimaryBuildHosts,
      plan.sha,
    );

    const build = async (name: string) => {
      const host = cfg.hosts[name]!;
      requireState(
        host.requireArchive !== true,
        `${name}: refusing local build because requireArchive is enabled.`,
      );
      const deliverTo = receiversOf(name)
        .filter((receiver) => !preStagedByHost.has(receiver))
        .map((receiver) => ({
          name: receiver,
          ssh: cfg.hosts[receiver]!.archiveFrom!.sshFromSource,
          os: cfg.hosts[receiver]!.os,
          cacheDir: cfg.hosts[receiver]!.cacheDir,
        }));
      const reuseDistDir = reuseDistByHost.get(name);
      writeOut(`${name}: building and staging ${plan.targetVersion} from ${sha}.`);
      return journal.step(name, "build-and-stage", () =>
        remote(host, cfg.repository, {
          action: "build-and-stage",
          version: plan.targetVersion,
          sha: plan.sha,
          ...(reuseDistDir !== undefined ? { reuseDistDir } : {}),
          ...(deliverTo.length > 0 && plan.launcherProtocol !== undefined
            ? { deliverTo, launcherProtocol: plan.launcherProtocol }
            : {}),
        }),
      );
    };
    // Each host builds in its own checkout, so one slow host should not hold the others back.
    const builds = new Map(
      primaryBuildHosts.map((name) => {
        const preStaged = preStagedByHost.get(name);
        return [name, preStaged !== undefined ? Promise.resolve(preStaged) : build(name)] as const;
      }),
    );
    const strictNeedsRecovery = new Set<string>();
    // Coalesce at most one locked redeliver-archive run per source across all of its
    // requireArchive receivers once each has reported its check-staged eligibility.
    interface RedeliveryBatch {
      readonly expected: readonly string[];
      readonly reported: Set<string>;
      readonly eligible: Set<string>;
      readonly done: Promise<Record<string, unknown> | undefined>;
      readonly settle: (work: Promise<Record<string, unknown> | undefined>) => void;
    }
    const redeliveryBatches = new Map<string, RedeliveryBatch>();
    for (const source of hosts) {
      const expected = strictReceiversOf(source);
      if (expected.length === 0) {
        continue;
      }
      let settle!: (work: Promise<Record<string, unknown> | undefined>) => void;
      const done = new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
        settle = (work) => {
          work.then(resolve, reject);
        };
      });
      done.catch(() => undefined);
      redeliveryBatches.set(source, {
        expected,
        reported: new Set(),
        eligible: new Set(),
        done,
        settle,
      });
    }
    const reportRedelivery = (source: string, receiver: string, eligible: boolean) => {
      const batch = redeliveryBatches.get(source);
      requireState(batch !== undefined, `Archive source ${source} has no redelivery batch.`);
      if (batch.reported.has(receiver)) {
        return batch.done;
      }
      batch.reported.add(receiver);
      if (eligible) {
        batch.eligible.add(receiver);
      }
      if (batch.reported.size === batch.expected.length) {
        const targets = batch.expected.filter((name) => batch.eligible.has(name));
        if (targets.length === 0) {
          batch.settle(Promise.resolve(undefined));
        } else {
          batch.settle(
            (async () => {
              const launcherProtocol = plan.launcherProtocol;
              requireState(
                launcherProtocol !== undefined,
                `Could not read SERVICE_LAUNCHER_PROTOCOL at ${plan.sha}, so ${source} cannot redeliver an archive.`,
              );
              const deliverTo = targets.map((name) => ({
                name,
                ssh: cfg.hosts[name]!.archiveFrom!.sshFromSource,
                os: cfg.hosts[name]!.os,
                cacheDir: cfg.hosts[name]!.cacheDir,
              }));
              writeOut(
                `${source}: redelivering ${plan.targetVersion} from ${plan.sha} to ${targets.join(", ")}.`,
              );
              return journal.step(source, "redeliver-archive", async () => {
                const result = await remote(cfg.hosts[source]!, cfg.repository, {
                  action: "redeliver-archive",
                  version: plan.targetVersion,
                  sha: plan.sha,
                  deliverTo,
                  launcherProtocol,
                });
                requireState(
                  record(result) &&
                    result.targetVersion === plan.targetVersion &&
                    (result.status === "already-staged" || result.status === "already-active") &&
                    Array.isArray(result.deliveries),
                  `${source} returned an unexpected archive redelivery result.`,
                );
                const cleanupWarning = result.cleanupWarning;
                requireState(
                  cleanupWarning === undefined ||
                    (text(cleanupWarning) && cleanupWarning.trim().length > 0),
                  `${source} returned an unexpected archive redelivery result.`,
                );
                if (cleanupWarning !== undefined) {
                  writeErr(`${source}: ${cleanupWarning}`);
                }
                return result;
              });
            })(),
          );
        }
      }
      return batch.done;
    };
    // Use the source's archive only when it reports a delivery of this exact build; non-strict
    // receivers fall back to a local build, while requireArchive receivers fail closed.
    const delivered = async (name: string, source: string) => {
      requireState(
        plan.launcherProtocol !== undefined,
        `Could not read SERVICE_LAUNCHER_PROTOCOL at ${plan.sha}, so ${source} did not deliver an archive.`,
      );
      const sourceBuild = builds.get(source);
      requireState(sourceBuild !== undefined, `Archive source ${source} has no scheduled build.`);
      const result = await sourceBuild;
      requireState(
        record(result) && result.targetVersion === plan.targetVersion,
        `${source} returned an unexpected build result.`,
      );
      const deliveries: unknown[] = Array.isArray(result.deliveries) ? result.deliveries : [];
      const delivery = deliveries.find((entry) => record(entry) && entry.name === name);
      if (record(delivery) && delivery.status === "delivered") {
        if (
          typeof delivery.sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(delivery.sha256) ||
          delivery.launcherProtocol !== plan.launcherProtocol
        ) {
          return {
            kind: "invalid-delivery" as const,
            reason: `${source} delivered an archive with an unexpected checksum or launcher protocol.`,
          };
        }
        return {
          kind: "delivered" as const,
          sha256: delivery.sha256,
          launcherProtocol: plan.launcherProtocol,
        };
      }
      const reason =
        record(delivery) && typeof delivery.reason === "string"
          ? `${source} sent nothing: ${delivery.reason}`
          : `${source} reported no delivery.`;
      if (result.status === "already-staged" || result.status === "already-active") {
        return {
          kind: "source-already-done" as const,
          status: result.status,
          reason,
        };
      }
      if (result.status === "staged") {
        const deliveryStatus =
          record(delivery) && (delivery.status === "refused" || delivery.status === "failed")
            ? delivery.status
            : ("missing" as const);
        const rawCacheState = record(delivery) ? delivery.deliveryCacheState : undefined;
        const deliveryCacheState =
          rawCacheState === "cleaned" ||
          rawCacheState === "may-remain" ||
          rawCacheState === "preexisting-or-unreachable"
            ? rawCacheState
            : undefined;
        return {
          kind: "source-staged-no-delivery" as const,
          deliveryStatus,
          deliveryCacheState,
          reason,
        };
      }
      throw new Refusal(reason);
    };
    const validateStagedResult = (value: unknown, message: string) => {
      requireState(record(value), message);
      const status = value.status;
      requireState(
        value.targetVersion === plan.targetVersion &&
          typeof status === "string" &&
          (status === "staged" || status === "already-staged" || status === "already-active"),
        message,
      );
      return value;
    };
    const receive = async (name: string) => {
      const host = cfg.hosts[name]!;
      const from = host.archiveFrom!;
      const receiverDeliveryPath = hostPath(host).join(
        host.cacheDir,
        deliveryDir(plan.targetVersion),
      );
      const strict = host.requireArchive === true;
      const preStaged = preStagedByHost.get(name);
      if (preStaged !== undefined) {
        if (strict) {
          reportRedelivery(from.host, name, false);
        }
        return preStaged;
      }
      const strictPrefix = `archive required from ${from.host} (local fallback disabled): `;
      const strictError = (detail: string, guidance?: string) => {
        const summary = hostFailureReason(detail);
        const more = extraFailureLines(detail, summary);
        const parts = [
          `${strictPrefix}${summary}`,
          ...(more === "" ? [] : [more]),
          ...(guidance === undefined ? [] : [guidance]),
        ];
        return new Refusal(parts.join("\n"));
      };
      const stageReceivedArchive = async (sha256: string, launcherProtocol: number) =>
        validateStagedResult(
          await remote(host, cfg.repository, {
            action: "stage-archive",
            version: plan.targetVersion,
            sha: plan.sha,
            sha256,
            launcherProtocol,
          }),
          `${name}: host returned an unexpected stage-archive result.`,
        );

      let reason: string;
      try {
        const check = await delivered(name, from.host);
        if (check.kind === "source-already-done") {
          if (strict) {
            const sourceState =
              check.status === "already-active" ? "is already running" : "already staged";
            // On Retry after the source already staged or activated this exact commit, confirm
            // staged state first; only if missing with no leftover delivery cache and a valid
            // protocol, wait for the source's coalesced redeliver-archive and stage it.
            try {
              return await journal.step(name, "try-archive", async () => {
                let checked: unknown;
                try {
                  checked = await remote(host, cfg.repository, {
                    action: "check-staged",
                    version: plan.targetVersion,
                    sha: plan.sha,
                  });
                } catch (error) {
                  reportRedelivery(from.host, name, false);
                  throw strictError(
                    error instanceof Error ? error.message : String(error),
                    `Could not confirm whether ${name} already staged ${plan.targetVersion} while ${from.host} ${sourceState} it. Once ${name} is reachable and ready, use Retry to confirm or redeliver this commit (if ${receiverDeliveryPath} exists on ${name}, verify no transfer is still running and nothing needed is inside, then remove only that folder before retrying).`,
                  );
                }
                if (!record(checked) || checked.targetVersion !== plan.targetVersion) {
                  reportRedelivery(from.host, name, false);
                  strictNeedsRecovery.add(name);
                  throw strictError(
                    `${name}: host returned an unexpected staged-state check result.`,
                  );
                }
                if (checked.status === "already-staged" || checked.status === "already-active") {
                  reportRedelivery(from.host, name, false);
                  return checked;
                }
                const deliveryCacheExists = checked.deliveryCacheExists;
                if (checked.status !== "not-staged" || typeof deliveryCacheExists !== "boolean") {
                  reportRedelivery(from.host, name, false);
                  strictNeedsRecovery.add(name);
                  throw strictError(
                    `${name}: host returned an unexpected staged-state check result.`,
                  );
                }
                if (deliveryCacheExists) {
                  reportRedelivery(from.host, name, false);
                  strictNeedsRecovery.add(name);
                  throw strictError(
                    `leftover delivery folder ${receiverDeliveryPath} already exists and blocks archive redelivery.`,
                    `This host has not staged ${plan.targetVersion}; verify no transfer is still running and nothing needed is inside ${receiverDeliveryPath}, then remove only that folder before retrying. No change to ${from.host}'s installed runtime is needed.`,
                  );
                }
                const launcherProtocol = plan.launcherProtocol;
                if (launcherProtocol === undefined) {
                  reportRedelivery(from.host, name, false);
                  strictNeedsRecovery.add(name);
                  throw strictError(
                    `Could not read SERVICE_LAUNCHER_PROTOCOL at ${plan.sha}, so ${from.host} cannot redeliver an archive.`,
                  );
                }
                let redelivered: Record<string, unknown> | undefined;
                try {
                  redelivered = await reportRedelivery(from.host, name, true);
                } catch (error) {
                  strictNeedsRecovery.add(name);
                  throw strictError(
                    error instanceof Error ? error.message : String(error),
                    `Archive redelivery from ${from.host} failed while ${from.host} ${sourceState} ${plan.targetVersion}. Resolve the error on ${from.host} (and if ${receiverDeliveryPath} exists after an interrupted transfer, verify no transfer is still running and nothing needed is inside before removing only that folder), then use Retry. No change to ${from.host}'s installed runtime is needed.`,
                  );
                }
                const deliveries: unknown[] =
                  record(redelivered) && Array.isArray(redelivered.deliveries)
                    ? redelivered.deliveries
                    : [];
                const delivery = deliveries.find((entry) => record(entry) && entry.name === name);
                if (record(delivery) && delivery.status === "delivered") {
                  const sha256 = delivery.sha256;
                  if (
                    typeof sha256 !== "string" ||
                    !/^[a-f0-9]{64}$/.test(sha256) ||
                    delivery.launcherProtocol !== launcherProtocol
                  ) {
                    strictNeedsRecovery.add(name);
                    throw strictError(
                      `${from.host} redelivered an archive with an unexpected checksum or launcher protocol.`,
                      `Inspect ${receiverDeliveryPath} on ${name} before retrying; no change to ${from.host}'s installed runtime is needed.`,
                    );
                  }
                  writeOut(
                    `${name}: installing ${plan.targetVersion} redelivered by ${from.host}.`,
                  );
                  try {
                    return await stageReceivedArchive(sha256, launcherProtocol);
                  } catch (error) {
                    strictNeedsRecovery.add(name);
                    throw strictError(
                      error instanceof Error ? error.message : String(error),
                      `${from.host} ${sourceState} ${plan.targetVersion} and redelivered an archive, but staging failed on ${name}. Resolve the error above (if ${receiverDeliveryPath} still exists after an interruption or unexpected contents, verify no transfer is still running and nothing needed is inside, then remove only that folder), then use Retry, or push a newer commit. No change to ${from.host}'s installed runtime is needed.`,
                    );
                  }
                }
                const redeliverReason =
                  record(delivery) && typeof delivery.reason === "string"
                    ? `${from.host} sent nothing on redelivery: ${delivery.reason}`
                    : `${from.host} reported no redelivery.`;
                const deliveryStatus =
                  record(delivery) &&
                  (delivery.status === "refused" || delivery.status === "failed")
                    ? delivery.status
                    : ("missing" as const);
                const rawCacheState = record(delivery) ? delivery.deliveryCacheState : undefined;
                const deliveryCacheState =
                  rawCacheState === "cleaned" ||
                  rawCacheState === "may-remain" ||
                  rawCacheState === "preexisting-or-unreachable"
                    ? rawCacheState
                    : undefined;
                if (
                  deliveryStatus === "refused" ||
                  deliveryStatus === "missing" ||
                  deliveryCacheState === "may-remain"
                ) {
                  strictNeedsRecovery.add(name);
                }
                const guidance =
                  deliveryStatus === "refused"
                    ? `${from.host} ${sourceState} ${plan.targetVersion} and refused archive redelivery (nothing was written to ${receiverDeliveryPath}). Resolve the refusal on ${from.host} before retrying, or push a newer commit. No change to ${from.host}'s installed runtime is needed.`
                    : deliveryCacheState === "cleaned"
                      ? `${from.host} ${sourceState} ${plan.targetVersion}; archive redelivery failed and the partial delivery folder at ${receiverDeliveryPath} was cleaned up automatically. Use Retry once the transfer issue is resolved. No change to ${from.host}'s installed runtime is needed.`
                      : `${from.host} ${sourceState} ${plan.targetVersion}; archive redelivery failed. Once ${name} is reachable, use Retry to attempt redelivery again without modifying ${from.host}'s installed runtime. If ${receiverDeliveryPath} exists (preexisting or left by a failed transfer), verify no transfer is still running and nothing needed is inside, then remove only that folder before retrying.`;
                throw strictError(redeliverReason, guidance);
              });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if (message.startsWith(strictPrefix)) {
                throw error;
              }
              throw strictError(message);
            }
          }
          reason = check.reason;
        } else if (check.kind === "source-staged-no-delivery") {
          if (strict) {
            if (
              check.deliveryStatus === "refused" ||
              check.deliveryStatus === "missing" ||
              check.deliveryCacheState === "may-remain"
            ) {
              strictNeedsRecovery.add(name);
            }
            const guidance =
              check.deliveryStatus === "refused"
                ? `${from.host} already staged ${plan.targetVersion} and removed its build archive (nothing was written to ${receiverDeliveryPath}). Resolve the refusal on ${from.host} and use Retry to redeliver this commit, or push a newer commit. No change to ${from.host}'s installed runtime is needed.`
                : check.deliveryCacheState === "cleaned"
                  ? `${from.host} already staged ${plan.targetVersion} and removed its build archive; the partial delivery folder at ${receiverDeliveryPath} was cleaned up automatically. Use Retry to have ${from.host} redeliver this commit without modifying ${from.host}'s installed runtime.`
                  : `${from.host} already staged ${plan.targetVersion} and removed its build archive. Once ${name} is reachable, use Retry to have ${from.host} redeliver this commit without modifying ${from.host}'s installed runtime. If ${receiverDeliveryPath} exists (preexisting or left by a failed transfer), verify no transfer is still running and nothing needed is inside, then remove only that folder before retrying.`;
            throw strictError(check.reason, guidance);
          }
          reason = check.reason;
        } else if (check.kind === "invalid-delivery") {
          if (strict) {
            strictNeedsRecovery.add(name);
            throw strictError(
              check.reason,
              `Inspect ${receiverDeliveryPath} on ${name} before retrying; no change to ${from.host}'s installed runtime is needed.`,
            );
          }
          reason = check.reason;
        } else {
          writeOut(`${name}: installing ${plan.targetVersion} delivered by ${from.host}.`);
          if (strict) {
            try {
              return await journal.step(name, "try-archive", () =>
                stageReceivedArchive(check.sha256, check.launcherProtocol),
              );
            } catch (error) {
              strictNeedsRecovery.add(name);
              throw strictError(
                error instanceof Error ? error.message : String(error),
                `${from.host} already staged ${plan.targetVersion} and removed its build archive. Resolve the error above (if ${receiverDeliveryPath} still exists after an interruption or unexpected contents, verify no transfer is still running and nothing needed is inside, then remove only that folder), then use Retry to redeliver this commit, or push a newer commit. No change to ${from.host}'s installed runtime is needed.`,
              );
            }
          }
          // A refused or failed install leaves no runtime behind, so the step is done either way
          // and the journal does not report a failure that the fallback build below then fixes.
          const outcome = await journal.step(name, "try-archive", async () => {
            try {
              return {
                used: true as const,
                value: await stageReceivedArchive(check.sha256, check.launcherProtocol),
              };
            } catch (error) {
              return {
                used: false as const,
                refused: error instanceof Error ? error.message : String(error),
              };
            }
          });
          if (outcome.used) {
            return outcome.value;
          }
          reason = outcome.refused;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (strict) {
          if (message.startsWith(strictPrefix)) {
            throw error;
          }
          if (plan.launcherProtocol === undefined) {
            strictNeedsRecovery.add(name);
          }
          throw strictError(message);
        }
        reason = message;
      } finally {
        if (strict) {
          reportRedelivery(from.host, name, false);
        }
      }
      const summary = hostFailureReason(reason);
      writeOut(
        `${name}: archive from ${from.host} not used (${summary}). Building locally now; this fallback started only after ${from.host}'s build ended, so it adds one full build in series.`,
      );
      // Lines past the summary (such as a native manifest to approve) follow, bounded like the
      // remote's own stderr capture.
      const more = extraFailureLines(reason, summary);
      if (more !== "") {
        writeOut(more);
      }
      return build(name);
    };

    await Promise.all(
      hosts.map(async (name) => {
        try {
          const value = validateStagedResult(
            await (builds.get(name) ?? receive(name)),
            `${name}: host returned an unexpected build result.`,
          );
          writeOut(`${name}: ${String(value.status)} ${plan.targetVersion}.`);
          completed.push(name);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failures.push(`${name}: ${hostFailureReason(message)}`);
          writeErr(`${name}: build/stage failed or host is offline: ${message}`);
        }
      }),
    );
    if (failures.length > 0) {
      const nextAction =
        strictNeedsRecovery.size > 0
          ? "No success result was written; resolve the strict archive blocker above before using the desktop Retry action for this commit (or push a newer commit)."
          : "No success result was written; use the desktop Retry action to repeat this same commit.";
      throw new Refusal(
        `Fleet build incomplete for ${plan.targetVersion}. Completed: ${completed.join(", ") || "none"}. Failed: ${failures.join(" | ")}. ${nextAction}`,
        4,
      );
    }
    await journal.step(null, "write-result", () =>
      writeResultFile(resultPath, plan.sha, plan.targetVersion),
    );
    await syncDesktopHostReleaseRecord(plan.sha, plan.nightly);
    writeOut(JSON.stringify({ commit: plan.sha, targetVersion: plan.targetVersion }));
  });
}

async function stageHost(cfg: ResolvedHostConfig, targetName: string, sha: string) {
  requireState(Object.hasOwn(cfg.hosts, targetName), "Unknown configured host.");
  const targetHost = cfg.hosts[targetName]!;
  const from = targetHost.archiveFrom;
  requireState(
    (targetHost.os === "win32" || targetHost.os === "linux") &&
      from !== undefined &&
      targetHost.requireArchive === true,
    `${targetName}: stage-host is supported only for Windows or Linux archiveFrom receivers with requireArchive: true.`,
  );
  const sourceName = from.host;
  requireState(
    Object.hasOwn(cfg.hosts, sourceName),
    `${targetName}: archiveFrom source ${sourceName} is not a configured host.`,
  );
  const sourceHost = cfg.hosts[sourceName]!;
  requireState(
    sourceHost.os === targetHost.os &&
      sourceHost.archiveFrom === undefined &&
      sourceHost.requireArchive !== true,
    `${targetName}: archiveFrom source ${sourceName} is not a valid same-OS archive builder.`,
  );

  const strictPrefix = `${targetName}: archive required from ${sourceName} (local fallback disabled): `;
  const stageError = (detail: string, guidance?: string, exitCode = 3) => {
    const summary = hostFailureReason(detail);
    const more = extraFailureLines(detail, summary);
    const parts = [
      `${strictPrefix}${summary}`,
      ...(more === "" ? [] : [more]),
      ...(guidance === undefined ? [] : [guidance]),
    ];
    return new Refusal(parts.join("\n"), exitCode);
  };
  const errorExitCode = (error: unknown) =>
    error instanceof Refusal && error.exitCode !== 255 ? error.exitCode : 1;

  await changing("stage-host", [sourceName, targetName], "whole", async (journal) => {
    const plan = await journal.step(null, "preflight", async () => {
      const built = await localBuildPreflight(sha, cfg.repository);
      const launcherProtocol = await launcherProtocolAt(sha);
      return { ...built, launcherProtocol };
    });

    const receiverDeliveryPath = hostPath(targetHost).join(
      targetHost.cacheDir,
      deliveryDir(plan.targetVersion),
    );
    const expectedArchive = archiveName(plan.targetVersion, `${targetHost.os}-x64`);

    journal.plan([
      {
        host: targetName,
        phase: "check-staged",
        mutates: false,
        does: [
          remoteShown(targetHost, {
            repository: cfg.repository,
            action: "check-staged",
            version: plan.targetVersion,
            sha: plan.sha,
          }),
          `confirm whether ${targetName} already staged or activated ${plan.targetVersion} and refuse any leftover ${receiverDeliveryPath}`,
        ],
        ifStopped: "Read-only; nothing was changed.",
      },
    ]);

    const checked = await journal.step(targetName, "check-staged", async () => {
      let value: unknown;
      try {
        value = await remote(targetHost, cfg.repository, {
          action: "check-staged",
          version: plan.targetVersion,
          sha: plan.sha,
        });
      } catch (error) {
        throw stageError(
          error instanceof Error ? error.message : String(error),
          `Could not confirm whether ${targetName} already staged ${plan.targetVersion}. Nothing was changed and no local fallback build was run; once ${targetName} is reachable and ready, retry stage-host (if ${receiverDeliveryPath} exists, verify no transfer is still running and nothing needed is inside, then remove only that folder before retrying).`,
          errorExitCode(error),
        );
      }
      requireState(
        record(value) && value.targetVersion === plan.targetVersion,
        `${targetName}: host returned an unexpected staged-state check result.`,
      );
      if (value.status === "already-staged" || value.status === "already-active") {
        return { kind: "already-done" as const, status: value.status };
      }
      const deliveryCacheExists = value.deliveryCacheExists;
      requireState(
        value.status === "not-staged" && typeof deliveryCacheExists === "boolean",
        `${targetName}: host returned an unexpected staged-state check result.`,
      );
      if (deliveryCacheExists) {
        throw stageError(
          `leftover delivery folder ${receiverDeliveryPath} already exists and blocks staging.`,
          `This host has not staged ${plan.targetVersion}; verify no transfer is still running and nothing needed is inside ${receiverDeliveryPath}, then remove only that folder before retrying stage-host. No change to ${sourceName}'s installed runtime is needed.`,
        );
      }
      return { kind: "not-staged" as const };
    });

    if (checked.kind === "already-done") {
      writeOut(`${targetName}: ${checked.status} ${plan.targetVersion}; skipped.`);
      writeOut(
        JSON.stringify({
          host: targetName,
          source: sourceName,
          commit: plan.sha,
          targetVersion: plan.targetVersion,
          status: checked.status,
        }),
      );
      return;
    }

    journal.plan([
      {
        host: sourceName,
        phase: "build-for-delivery",
        mutates: true,
        does: [
          remoteShown(sourceHost, {
            repository: cfg.repository,
            action: "build-for-delivery",
            version: plan.targetVersion,
            sha: plan.sha,
            launcherProtocol: plan.launcherProtocol,
            deliverTo: [targetName],
          }),
          `build ${plan.targetVersion} from the clean pinned checkout at ${plan.sha} into ephemeral scratch without modifying ${sourceName}'s installed runtimes, verify CPU portability and launcher protocol ${plan.launcherProtocol}, sftp ${expectedArchive} to ${targetName} (${from.sshFromSource}), and remove only its own scratch`,
        ],
        ifStopped: `${sourceName} may hold an ephemeral build-for-delivery-${plan.targetVersion}-* scratch directory under ${sourceHost.cacheDir} and ${targetName} may hold ${receiverDeliveryPath}; ${sourceName}'s installed runtimes were not modified. Inspect before retrying.`,
      },
      {
        host: targetName,
        phase: "stage-archive",
        mutates: true,
        does: [
          remoteShown(targetHost, {
            repository: cfg.repository,
            action: "stage-archive",
            version: plan.targetVersion,
            sha: plan.sha,
            sha256: `<${sourceName} build-for-delivery receipt>`,
            launcherProtocol: plan.launcherProtocol,
          }),
          `verify the delivered archive checksum and approved native binary manifest, install ${plan.targetVersion} as a local pending runtime without activation or local fallback, and remove ${receiverDeliveryPath}`,
        ],
        ifStopped: `${targetName} may hold ${receiverDeliveryPath} or a fully staged runtime; inspect both ${sourceName} and ${targetName} before retrying (local fallback is disabled).`,
      },
    ]);

    writeOut(
      `${sourceName}: building ${plan.targetVersion} from ${plan.sha} for delivery to ${targetName}.`,
    );
    const delivered = await journal.step(sourceName, "build-for-delivery", async () => {
      let result: unknown;
      try {
        result = await remote(sourceHost, cfg.repository, {
          action: "build-for-delivery",
          version: plan.targetVersion,
          sha: plan.sha,
          launcherProtocol: plan.launcherProtocol,
          deliverTo: [
            {
              name: targetName,
              ssh: from.sshFromSource,
              os: targetHost.os,
              cacheDir: targetHost.cacheDir,
            },
          ],
        });
      } catch (error) {
        throw stageError(
          error instanceof Error ? error.message : String(error),
          `Archive build-for-delivery on ${sourceName} failed. Resolve the error on ${sourceName} (and if ${receiverDeliveryPath} exists on ${targetName} after an interrupted transfer, verify no transfer is still running and nothing needed is inside before removing only that folder), then retry stage-host. No local fallback build was run and ${sourceName}'s installed runtime was not modified.`,
          errorExitCode(error),
        );
      }
      requireState(
        record(result) &&
          result.targetVersion === plan.targetVersion &&
          result.status === "built-for-delivery" &&
          Array.isArray(result.deliveries),
        `${sourceName} returned an unexpected build-for-delivery result.`,
      );
      const cleanupWarning = result.cleanupWarning;
      requireState(
        cleanupWarning === undefined || (text(cleanupWarning) && cleanupWarning.trim().length > 0),
        `${sourceName} returned an unexpected build-for-delivery result.`,
      );
      if (cleanupWarning !== undefined) {
        writeErr(`${sourceName}: ${cleanupWarning}`);
      }
      const deliveries: unknown[] = result.deliveries;
      const delivery = deliveries[0];
      if (deliveries.length !== 1 || !record(delivery) || delivery.name !== targetName) {
        throw stageError(
          `${sourceName} returned an unexpected delivery receipt for ${targetName}.`,
          `Inspect ${receiverDeliveryPath} on ${targetName} before retrying stage-host; no local fallback build was run and ${sourceName}'s installed runtime was not modified.`,
        );
      }
      if (delivery.status === "delivered") {
        const sha256 = delivery.sha256;
        if (
          delivery.archive !== expectedArchive ||
          typeof sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(sha256) ||
          delivery.launcherProtocol !== plan.launcherProtocol
        ) {
          throw stageError(
            `${sourceName} delivered an archive with an unexpected receipt, checksum, or launcher protocol.`,
            `Inspect ${receiverDeliveryPath} on ${targetName} before retrying stage-host; no local fallback build was run and ${sourceName}'s installed runtime was not modified.`,
          );
        }
        return {
          sha256,
          launcherProtocol: plan.launcherProtocol,
          ...(cleanupWarning === undefined ? {} : { cleanupWarning }),
        };
      }
      const deliveryReason =
        typeof delivery.reason === "string" && delivery.reason.trim() !== ""
          ? `${sourceName} sent nothing: ${delivery.reason}`
          : `${sourceName} reported no delivery for ${targetName}.`;
      const deliveryStatus =
        delivery.status === "refused" || delivery.status === "failed"
          ? delivery.status
          : ("missing" as const);
      const rawCacheState = delivery.deliveryCacheState;
      const deliveryCacheState =
        rawCacheState === "cleaned" ||
        rawCacheState === "may-remain" ||
        rawCacheState === "preexisting-or-unreachable"
          ? rawCacheState
          : undefined;
      const guidance =
        deliveryStatus === "refused"
          ? `${sourceName} refused archive delivery (nothing was written to ${receiverDeliveryPath}). Resolve the refusal on ${sourceName} before retrying stage-host, or push a newer commit. No local fallback build was run and ${sourceName}'s installed runtime was not modified.`
          : deliveryStatus === "failed" && deliveryCacheState === "cleaned"
            ? `Archive delivery from ${sourceName} failed and the partial delivery folder at ${receiverDeliveryPath} was cleaned up automatically. Retry stage-host once the transfer issue is resolved. No local fallback build was run and ${sourceName}'s installed runtime was not modified.`
            : `Archive delivery from ${sourceName} did not complete. Once ${targetName} is reachable, inspect ${receiverDeliveryPath} (if it exists, verify no transfer is still running and nothing needed is inside, then remove only that folder) before retrying stage-host. No local fallback build was run and ${sourceName}'s installed runtime was not modified.`;
      throw stageError(deliveryReason, guidance, deliveryStatus === "failed" ? 1 : 3);
    });

    writeOut(`${targetName}: installing ${plan.targetVersion} delivered by ${sourceName}.`);
    const staged = await journal.step(targetName, "stage-archive", async () => {
      let value: unknown;
      try {
        value = await remote(targetHost, cfg.repository, {
          action: "stage-archive",
          version: plan.targetVersion,
          sha: plan.sha,
          sha256: delivered.sha256,
          launcherProtocol: delivered.launcherProtocol,
        });
      } catch (error) {
        throw stageError(
          error instanceof Error ? error.message : String(error),
          `Staging the delivered archive failed on ${targetName}. Resolve the error above (if ${receiverDeliveryPath} still exists after an interruption or unexpected contents, verify no transfer is still running and nothing needed is inside, then remove only that folder), then retry stage-host, or push a newer commit. No local fallback build was run and ${sourceName}'s installed runtime was not modified.`,
          errorExitCode(error),
        );
      }
      requireState(
        record(value) &&
          value.targetVersion === plan.targetVersion &&
          (value.status === "staged" ||
            value.status === "already-staged" ||
            value.status === "already-active") &&
          (value.status !== "staged" || value.from === sourceName),
        `${targetName}: host returned an unexpected stage-archive result.`,
      );
      return value;
    });

    writeOut(`${targetName}: ${String(staged.status)} ${plan.targetVersion}.`);
    writeOut(
      JSON.stringify({
        host: targetName,
        source: sourceName,
        commit: plan.sha,
        targetVersion: plan.targetVersion,
        status: staged.status,
        ...(delivered.cleanupWarning === undefined
          ? {}
          : { cleanupWarning: delivered.cleanupWarning }),
      }),
    );
  });
}

// A remote failure reads `ssh exited N.` then the host's own error; the summary keeps the latter
// on one line, since the desktop shows only the last line of this run's output.
// OpenSSH prints notices such as the post-quantum key exchange warning as `** ` lines.
function hostFailureReason(message: string): string {
  const lines = message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return (
    lines.find((line) => !/^ssh exited \S+\.$/u.test(line) && !line.startsWith("** ")) ??
    lines[0] ??
    message
  );
}

function extraFailureLines(reason: string, summary: string): string {
  const more = reason
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => {
      const trimmed = line.trim();
      return (
        trimmed !== "" &&
        trimmed !== summary &&
        !trimmed.startsWith("** ") &&
        !/^ssh exited \S+\.$/u.test(trimmed)
      );
    })
    .join("\n");
  return more.length > 16_384 ? `${more.slice(0, 16_384)}\n...` : more;
}

function releaseReceipt(release: Release): ReleaseReceipt {
  const markers = [...release.body.matchAll(/<!-- t3-host-release (.+) -->/g)];
  requireState(markers.length === 1, `Release ${release.tag_name} has no unique receipt.`);
  let receipt: unknown;
  try {
    receipt = JSON.parse(markers[0]![1]!);
  } catch {
    throw new Refusal(`Release ${release.tag_name} has a malformed receipt.`);
  }
  requireState(
    record(receipt) &&
      receipt.schemaVersion === 1 &&
      receipt.upstreamTag === release.tag_name &&
      typeof receipt.forkSha === "string" &&
      /^[a-f0-9]{40}$/.test(receipt.forkSha) &&
      record(receipt.migrations) &&
      Object.values(receipt.migrations).every((changed) => typeof changed === "boolean"),
    `Release ${release.tag_name} has an invalid receipt.`,
  );
  return receipt as unknown as ReleaseReceipt;
}

/** The runtime id hosts install from this release: its nightly plus its fork build. */
const releaseId = (release: Release) =>
  version(`${release.tag_name.slice(1)}+${releaseReceipt(release).forkSha.slice(0, 12)}`);

function refuseRestore(host: Host, before: Snapshot, target: string): never {
  const p = host.os === "win32" ? NodePath.win32 : NodePath.posix;
  const compatible = before.backups.filter((name) => before.backupVersions[name] === target);
  const available = compatible.length > 0 ? compatible : before.backups;
  const backupMessage =
    available.length > 0
      ? `Exact retained backup paths: ${available.map((name) => p.join(host.t3Home, "backups", name)).join(", ")}. ${compatible.length === 0 ? "None is recorded for the rollback target. " : ""}`
      : "No cold backup exists; a compatible recovery point must be identified manually. ";
  throw new Refusal(
    `Rollback requires a DB restore or has unknown migration compatibility. Service was not stopped. Manual restore needs owner's go; this tool never writes userdata. ${backupMessage}After prune, fix forward rather than restoring a post-migration backup into older code.`,
  );
}

type MaintenanceCommand = "prune" | "rollback";
interface Maintenance {
  name: string;
  host: Host;
  before: Snapshot;
  target: string;
}

const ROLLBACK_MIGRATION_PATHS = [
  "apps/server/src/persistence/Migrations.ts",
  "apps/server/src/persistence/Migrations",
  "apps/server/src/persistence/ForkMigrations.ts",
  "apps/server/src/persistence/ForkMigrations",
  "apps/server/src/persistence/reconcileV2PreviewMigration.ts",
  "apps/server/src/persistence/initializeV2Database.ts",
] as const;

async function resolveVersionCommit(v: string): Promise<string | null> {
  const plusIdx = v.indexOf("+");
  const ref = plusIdx !== -1 ? v.slice(plusIdx + 1) : `v${v}`;
  try {
    const resolved = (await git("rev-parse", "--verify", `${ref}^{commit}`)).trim();
    return /^[a-f0-9]{40}$/i.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Verifies migration compatibility between `active` and rollback target `to` using local git history.
 * Returns `true` if provably unchanged, `false` if migrations changed, or `null` if git cannot
 * resolve one of the commits (in which case callers may fall back to legacy release receipts).
 */
async function checkLocalGitMigrationsUnchanged(
  active: string,
  to: string,
): Promise<boolean | null> {
  const [activeCommit, targetCommit] = await Promise.all([
    resolveVersionCommit(active),
    resolveVersionCommit(to),
  ]);
  if (activeCommit === null || targetCommit === null) {
    return null;
  }
  if (activeCommit === targetCommit) {
    return true;
  }
  const diff = (
    await git("diff", "--name-only", targetCommit, activeCommit, "--", ...ROLLBACK_MIGRATION_PATHS)
  ).trim();
  return diff.length === 0;
}

// Read-only host inspection. Rollback verifies migration compatibility via local git history for
// `build-local` hosts (and falls back to legacy GitHub release receipts only when commits are absent).
async function maintenancePreflight(
  command: MaintenanceCommand,
  cfg: ResolvedHostConfig,
  selected: string[],
  target: string | undefined,
): Promise<Maintenance[]> {
  const snapshots = await Promise.all(
    selected.map((name) => snapshot(cfg.hosts[name]!, cfg.repository)),
  );
  let legacyReleaseInfo: Release | undefined;
  let legacyReleaseChecked = false;
  const loadLegacyRelease = async (): Promise<Release | undefined> => {
    if (!legacyReleaseChecked) {
      legacyReleaseChecked = true;
      legacyReleaseInfo = await releases(cfg.repository)
        .then(currentRelease)
        .catch(() => undefined);
    }
    return legacyReleaseInfo;
  };

  const work: Maintenance[] = [];
  for (let index = 0; index < selected.length; index += 1) {
    const name = selected[index]!;
    const host = cfg.hosts[name]!;
    const before = snapshots[index]!;
    if (command === "prune") {
      work.push({ name, host, before, target: before.state.activeVersion });
      continue;
    }
    const active = before.state.activeVersion;
    const previous =
      target ??
      (before.state.update?.status === "committed" ? before.state.update.fromVersion : undefined);
    requireState(
      previous !== undefined,
      "No previous committed version is recorded; specify --to explicitly or fix forward.",
    );
    const to = version(previous);
    requireState(
      isUpdateTarget(active, to),
      "Rollback target must be older than or a different build of the active version.",
    );
    // Only upstream's plain nightlies can be downloaded again.
    requireState(
      releaseVersion(to) === to || before.versions.includes(to),
      "That fork build is no longer installed; fix forward.",
    );
    if (!target) {
      requireState(
        before.versions.includes(to),
        "Previous version is no longer installed; specify --to explicitly or fix forward.",
      );
    }

    const gitMigrationsUnchanged = await checkLocalGitMigrationsUnchanged(active, to);
    if (gitMigrationsUnchanged === false) {
      refuseRestore(host, before, to);
    } else if (gitMigrationsUnchanged === null) {
      const releaseInfo = await loadLegacyRelease();
      const current = releaseInfo === undefined ? undefined : releaseId(releaseInfo);
      if (releaseInfo === undefined || active !== current) {
        refuseRestore(host, before, to);
      }
      let receipt: ReleaseReceipt;
      try {
        receipt = releaseReceipt(releaseInfo);
      } catch (error) {
        writeErr(error instanceof Error ? error.message : String(error));
        refuseRestore(host, before, to);
      }
      if (receipt.migrations[to] !== false) {
        refuseRestore(host, before, to);
      }
    }
    work.push({ name, host, before, target: to });
  }
  return work;
}

// Mirrors remote.ts maintain(); the host still rechecks everything before it stops anything.
function maintenanceSteps(
  command: MaintenanceCommand,
  work: Maintenance[],
  explicitTarget: boolean,
  repository: string,
): Step[] {
  return work.map(({ name, host, before, target }): Step => {
    const hp = hostPath(host);
    const runtime = hp.join(host.t3Home, "runtime");
    const service = host.service;
    const download = command === "rollback" && !before.versions.includes(target);
    const listed = (items: string[]) => (items.length > 0 ? items.join(", ") : "(none)");
    return {
      host: name,
      phase: command,
      mutates: true,
      does: [
        remoteShown(host, {
          repository,
          action: command,
          version: target,
          expected: "<preflight snapshot>",
          migrationsUnchanged: command === "rollback",
          confirmIdle: true,
        }),
        "on host: recheck the snapshot, backups and free space while the service still runs",
        ...(download
          ? [
              `on host: download and verify https://github.com/pingdotgg/t3code/releases/download/v${target}/${archiveName(target, `${host.os}-x64`)} into ${hp.join(host.cacheDir, target)}, then install ${hp.join(runtime, "versions", target)}`,
            ]
          : []),
        service.kind === "systemd"
          ? `on host: systemctl --user stop ${service.unit}`
          : `on host: taskkill /PID <task conhost above server pid ${before.runtime?.pid ?? "?"}> /T /F; schtasks /end /tn ${JSON.stringify(service.name)}`,
        `on host: cold backup of ${before.state.activeVersion} into ${hp.join(host.t3Home, "backups", `cold-${before.state.activeVersion}-<timestamp>`)}`,
        `on host: fill ${hp.join(runtime, "current")} with ${target} and point ${service.file} at its launcher${
          command === "rollback"
            ? `${before.releaseBaseUrlSet ? ", dropping the fork T3CODE_RELEASE_BASE_URL line" : ""}; set activeVersion ${target} in ${hp.join(runtime, "service-state.json")}`
            : ""
        }`,
        service.kind === "systemd"
          ? `on host: systemctl --user daemon-reload; systemctl --user start ${service.unit}`
          : `on host: schtasks /run /tn ${JSON.stringify(service.name)}`,
        `on host: confirm ${target} is running within 60 seconds`,
        ...(command === "prune"
          ? [
              `on host: delete from ${hp.join(runtime, "versions")}: ${listed(before.versions.filter((v) => v !== target))}`,
              `on host: delete from ${hp.join(host.t3Home, "backups")}: ${listed(before.backups)}`,
            ]
          : []),
        ...(download ? [`on host: rm -r ${hp.join(host.cacheDir, target)}`] : []),
      ],
      ifStopped: `If the error says the service was not stopped, ${name} kept running unchanged; otherwise maintenance may be partial and the service may still be stopped. Read \`status\` before choosing recovery.`,
      rerun: `node scripts/tjn-hosts.ts ${command} ${name}${explicitTarget ? ` --to ${target}` : ""} --confirm-idle`,
    };
  });
}

async function maintain(
  command: MaintenanceCommand,
  work: Maintenance[],
  journal: Journal,
  repository: string,
) {
  let completed = 0;
  for (const item of work) {
    try {
      const result = await journal.step(item.name, command, () =>
        remote(item.host, repository, {
          action: command,
          version: item.target,
          expected: item.before,
          migrationsUnchanged: command === "rollback",
          confirmIdle: true,
        }),
      );
      writeOut(JSON.stringify({ host: item.name, result }));
      completed += 1;
    } catch (error) {
      if (completed > 0 || (error instanceof Refusal && error.exitCode === 255)) {
        throw new Refusal(
          `Maintenance may be partial; ${completed} selected hosts completed before this failure. Inspect status before continuing. ${error instanceof Error ? error.message : String(error)}`,
          4,
        );
      }
      throw error;
    }
  }
}

interface ServiceInstall {
  name: string;
  host: Host;
  before: Snapshot;
  target: string;
  sha: string;
  launcherProtocol: number;
}

// Read-only. The target is the build `build-local` staged for the pushed origin/main.
async function serviceInstallPreflight(
  cfg: ResolvedHostConfig,
  selected: string[],
): Promise<ServiceInstall[]> {
  const sha = (await git("ls-remote", "origin", "refs/heads/main")).split(/\s/)[0] ?? "";
  const [plan, launcherProtocol] = await Promise.all([
    localBuildPreflight(sha, cfg.repository),
    launcherProtocolAt(sha),
  ]);
  return Promise.all(
    selected.map(async (name): Promise<ServiceInstall> => {
      const host = cfg.hosts[name]!;
      const before = await snapshot(host, cfg.repository);
      requireState(
        before.versions.includes(plan.targetVersion),
        `${name} has not staged ${plan.targetVersion}; run build-local for ${sha} first.`,
      );
      let preflight: unknown;
      try {
        preflight = await remote(host, cfg.repository, {
          action: "service-install-preflight",
          version: plan.targetVersion,
          sha,
          launcherProtocol,
          expected: before,
        });
      } catch (error) {
        throw new Refusal(
          `${name}: ${error instanceof Error ? error.message : String(error)}`,
          error instanceof Refusal ? error.exitCode : 1,
        );
      }
      requireState(
        record(preflight) &&
          preflight.action === "service-install-preflight" &&
          preflight.targetVersion === plan.targetVersion &&
          preflight.protocol === launcherProtocol &&
          preflight.status === "ready" &&
          before.environmentId.length > 0 &&
          preflight.environmentId === before.environmentId,
        `${name}: host returned an unexpected service-install-preflight result.`,
      );
      return { name, host, before, target: plan.targetVersion, sha, launcherProtocol };
    }),
  );
}

// Mirrors remote.ts serviceInstall(); the host rechecks everything before it stops anything.
function serviceInstallSteps(work: ServiceInstall[], repository: string): Step[] {
  return work.map(({ name, host, before, target, sha, launcherProtocol }): Step => {
    const runtime = hostPath(host).join(host.t3Home, "runtime");
    const service = host.service;
    const current =
      before.state.activeVersion === target &&
      before.launcherVersion === target &&
      before.state.protocol === launcherProtocol;
    return {
      host: name,
      phase: "service-install",
      mutates: !current,
      does: current
        ? [
            `on host: already runs ${target} on launcher protocol ${launcherProtocol}; nothing to do`,
          ]
        : [
            remoteShown(host, {
              repository,
              action: "service-install",
              version: target,
              sha,
              launcherProtocol,
              expected: "<preflight snapshot>",
              confirmIdle: true,
            }),
            `on host: run the staged ${target} __service-preflight --launcher-protocol ${launcherProtocol} --reject-pending-migrations against the live database (read-only) while the service still runs`,
            service.kind === "systemd"
              ? `on host: systemctl --user stop ${service.unit}`
              : `on host: taskkill /PID <task conhost above server pid ${before.runtime?.pid ?? "?"}> /T /F; schtasks /end /tn ${JSON.stringify(service.name)}`,
            `on host: fill ${hostPath(host).join(runtime, "current")} with ${target}; write {protocol: ${launcherProtocol}, activeVersion: ${target}} to ${hostPath(host).join(runtime, "service-state.json")} (was protocol ${before.state.protocol}, ${before.state.activeVersion})`,
            service.kind === "systemd"
              ? `on host: systemctl --user daemon-reload; systemctl --user start ${service.unit}`
              : `on host: schtasks /run /tn ${JSON.stringify(service.name)}`,
            `on host: confirm ${target} is running within 60 seconds`,
          ],
      ifStopped: `If the error says the service was not stopped, ${name} kept running unchanged; otherwise the service may still be stopped. Read \`status\` before choosing recovery.`,
      rerun: `node scripts/tjn-hosts.ts service-install ${name} --confirm-idle`,
    };
  });
}

async function serviceInstall(work: ServiceInstall[], journal: Journal, repository: string) {
  const completed: string[] = [];
  const failures: Array<{ name: string; message: string }> = [];
  const results = await Promise.all(
    work.map(async (item) => {
      try {
        const result = await journal.step(item.name, "service-install", () =>
          remote(item.host, repository, {
            action: "service-install",
            version: item.target,
            sha: item.sha,
            launcherProtocol: item.launcherProtocol,
            expected: item.before,
            confirmIdle: true,
          }),
        );
        return { name: item.name, ok: true as const, result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { name: item.name, ok: false as const, message };
      }
    }),
  );
  for (const entry of results) {
    if (entry.ok) {
      writeOut(JSON.stringify({ host: entry.name, result: entry.result }));
      completed.push(entry.name);
    } else {
      writeErr(`${entry.name}: service-install failed: ${entry.message}`);
      failures.push({ name: entry.name, message: entry.message });
    }
  }
  if (failures.length > 0) {
    const summary = failures
      .map((item) => `${item.name}: ${hostFailureReason(item.message)}`)
      .join(" | ");
    throw new Refusal(
      `service-install incomplete: ${completed.length} of ${work.length} selected hosts completed (${completed.join(", ") || "none"}); failed: ${summary}. Inspect status before continuing.`,
      4,
    );
  }
}

const PREFLIGHT: Step = {
  host: null,
  phase: "preflight",
  mutates: false,
  does: ["read-only checks of the checkout, fork releases and host snapshots"],
  ifStopped: "Read-only; nothing was changed.",
};

async function changing(
  command: string,
  hosts: string[],
  rerun: "per-host" | "whole",
  body: (journal: Journal) => Promise<void>,
) {
  const run = await beginRun(command, hosts, rerun);
  try {
    run.journal.plan([PREFLIGHT]);
    await body(run.journal);
    run.journal.succeed();
  } catch (error) {
    run.journal.fail(error);
    if (!run.journal.touched()) {
      throw error;
    }
    // The error goes last: the desktop shows a failed build's last output line.
    throw new Refusal(
      `${run.journal.report()}\n${error instanceof Error ? error.message : String(error)}`,
      error instanceof Refusal ? error.exitCode : 1,
    );
  } finally {
    run.release();
  }
}

async function printDryRun(heading: string[], hosts: string[], steps: Step[]) {
  writeOut(
    [
      ...heading,
      "Dry run: preflight passed; nothing was changed and no lock or journal was written.",
      `A real run locks: ${hosts.join(", ")}.`,
    ].join("\n"),
  );
  for (const lock of await heldLocks(hosts)) {
    writeOut(
      `Currently locked: ${lock.host} by \`${lock.command}\` (pid ${lock.pid} on ${lock.machine}, started ${lock.startedAt}${lock.holderRunning === false ? "; holder has exited" : ""}).`,
    );
  }
  for (const step of steps) {
    writeOut(`[${step.host ?? "Mac"}] ${step.phase}`);
    for (const line of step.does) {
      writeOut(`  ${line}`);
    }
  }
}

interface DoctorMigrationHead {
  id: number;
  name: string;
}

interface DoctorCompanionStatus {
  name: string;
  status: string;
  detail: string | null;
}

interface DoctorSessionStore {
  label: string;
  exists: boolean;
  files: number;
  error: string | null;
}

interface DoctorProbeResult {
  forkCommit: string | null;
  checkoutCommit: string | null;
  database: {
    exists: boolean;
    upstream: DoctorMigrationHead | null;
    fork: DoctorMigrationHead | null;
    error: string | null;
  };
  companions: DoctorCompanionStatus[];
  sessions: DoctorSessionStore[] | null;
}

// Read-only probe run on each fleet host by `doctor` over SSH using the host's configured Node.
const DOCTOR_PROBE_SOURCE = `
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const SESSION_STORES = [
  { label: "~/.claude/projects", segments: [".claude", "projects"] },
  { label: "~/.codex/sessions", segments: [".codex", "sessions"] },
  { label: "~/.codex/archived_sessions", segments: [".codex", "archived_sessions"] },
  { label: "~/.grok/sessions", segments: [".grok", "sessions"] },
  { label: "~/.pi", segments: [".pi"] },
  { label: "~/.local/share/opencode", segments: [".local", "share", "opencode"] },
  { label: "~/.copilot", segments: [".copilot"] },
];

function readActiveVersion(t3Home) {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed?.activeVersion === "string" ? parsed.activeVersion : null;
  } catch {
    return null;
  }
}

function readForkCommit(t3Home, activeVersion) {
  if (!activeVersion) return null;
  try {
    const shaFile = NodePath.join(t3Home, "runtime", "versions", activeVersion, ".fork-source-sha");
    const sha = NodeFS.readFileSync(shaFile, "utf8").trim();
    if (/^[a-f0-9]{40}$/.test(sha)) return sha;
  } catch {
    // Fall back to the +<commit12> build suffix if present.
  }
  const plus = activeVersion.indexOf("+");
  return plus === -1 ? null : activeVersion.slice(plus + 1);
}

function readCheckoutCommit(checkout) {
  try {
    const result = NodeChildProcess.spawnSync("git", ["-C", checkout, "rev-parse", "--short=12", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (result.status === 0) {
      const sha = result.stdout.trim();
      return sha || null;
    }
  } catch {
    // Checkout may not exist or git may not be on PATH.
  }
  return null;
}

async function readDatabaseMigrations(t3Home) {
  const dbPath = NodePath.join(t3Home, "userdata", "statev2.sqlite");
  if (!NodeFS.existsSync(dbPath)) {
    return { exists: false, upstream: null, fork: null, error: null };
  }
  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    try {
      const readHead = (table) => {
        const exists = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table);
        if (exists === undefined) return null;
        const row = db
          .prepare(\`SELECT migration_id AS id, name FROM \${table} ORDER BY migration_id DESC LIMIT 1\`)
          .get();
        return row === undefined ? null : { id: Number(row.id), name: String(row.name) };
      };
      return {
        exists: true,
        upstream: readHead("effect_sql_migrations"),
        fork: readHead("fork_sql_migrations"),
        error: null,
      };
    } finally {
      db.close();
    }
  } catch (error) {
    return {
      exists: true,
      upstream: null,
      fork: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function probeCompanions(configuredServices) {
  const found = [];
  const matchedConfigured = new Set();
  const namesLower = configuredServices.map((name) => name.toLowerCase());
  const matchesTarget = (candidate) => {
    const lower = candidate.toLowerCase();
    if (lower.includes("hermes")) return true;
    return namesLower.some((name) => lower.includes(name));
  };
  const markConfigured = (candidate) => {
    const lower = candidate.toLowerCase();
    for (const name of configuredServices) {
      if (lower.includes(name.toLowerCase())) matchedConfigured.add(name);
    }
  };

  if (process.platform === "linux") {
    const res = NodeChildProcess.spawnSync(
      "systemctl",
      ["--user", "list-units", "--type=service", "--all", "--no-legend", "--plain"],
      { encoding: "utf8", timeout: 5000 },
    );
    if (res.status === 0) {
      for (const line of res.stdout.split(/\\r?\\n/)) {
        const parts = line.trim().split(/\\s+/);
        if (parts.length < 4) continue;
        const [unit, loadState, activeState, subState] = parts;
        if (!unit || loadState === "not-found" || !matchesTarget(unit)) continue;
        markConfigured(unit);
        found.push({
          name: unit.replace(/\\.service$/, ""),
          status: \`\${activeState} (\${subState})\`,
          detail: unit,
        });
      }
    }
  } else if (process.platform === "win32") {
    const psScript = [
      "$ErrorActionPreference='Stop'",
      "$ProgressPreference='SilentlyContinue'",
      "Get-ScheduledTask -ErrorAction SilentlyContinue | ForEach-Object { $_.TaskName + [char]9 + $_.State }",
    ].join("\\n");
    const ps = [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(psScript, "utf16le").toString("base64"),
    ];
    const res = NodeChildProcess.spawnSync("powershell.exe", ps, {
      encoding: "utf8",
      timeout: 8000,
    });
    if (res.status === 0) {
      for (const line of res.stdout.split(/\\r?\\n/)) {
        const [taskName, state] = line.split("\\t");
        if (!taskName || !state || !matchesTarget(taskName)) continue;
        markConfigured(taskName);
        found.push({
          name: taskName.trim(),
          status: state.trim(),
          detail: "scheduled task",
        });
      }
    }
  }

  for (const name of configuredServices) {
    if (!matchedConfigured.has(name)) {
      found.push({ name, status: "configured (no matching OS unit/task)", detail: null });
    }
  }
  return found;
}

function countStoreFiles(rootDir) {
  let stat;
  try {
    stat = NodeFS.lstatSync(rootDir);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { exists: false, files: 0, error: null };
    }
    return {
      exists: false,
      files: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (!stat.isDirectory()) {
    return { exists: true, files: stat.isFile() ? 1 : 0, error: null };
  }
  let files = 0;
  let firstError = null;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      if (firstError === null) firstError = error instanceof Error ? error.message : String(error);
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        files += 1;
      } else if (entry.isDirectory()) {
        stack.push(NodePath.join(current, entry.name));
      }
    }
  }
  return { exists: true, files, error: firstError };
}

function probeSessions() {
  const home = NodeOS.homedir();
  return SESSION_STORES.map(({ label, segments }) => ({
    label,
    ...countStoreFiles(NodePath.join(home, ...segments)),
  }));
}

try {
  const payload = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
  const activeVersion = readActiveVersion(payload.t3Home);
  const result = {
    forkCommit: readForkCommit(payload.t3Home, activeVersion),
    checkoutCommit: readCheckoutCommit(payload.checkout),
    database: await readDatabaseMigrations(payload.t3Home),
    companions: probeCompanions(payload.configuredServices ?? []),
    sessions: payload.includeSessions ? probeSessions() : null,
  };
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`;

async function doctorProbe(
  host: Host,
  configuredServices: string[],
  includeSessions: boolean,
): Promise<DoctorProbeResult> {
  const output = await sshNodeModule(host, DOCTOR_PROBE_SOURCE, {
    t3Home: host.t3Home,
    checkout: host.checkout,
    configuredServices,
    includeSessions,
  });
  const parsed: unknown = JSON.parse(output);
  requireState(
    record(parsed) && record(parsed.database) && Array.isArray(parsed.companions),
    "Invalid host doctor probe response.",
  );
  return parsed as unknown as DoctorProbeResult;
}

const formatMigration = (head: DoctorMigrationHead | null) =>
  head === null ? "none" : `${head.id}_${head.name}`;

async function doctor(
  cfg: ResolvedHostConfig,
  selectedHosts: string[],
  includeSessions: boolean,
  includeResources: boolean,
  includeDbBreakdown: boolean,
  includeLocal: boolean,
) {
  const configuredServices = services(
    (cfg as unknown as Record<string, unknown>).services,
    cfg.hosts,
  );
  const results = await Promise.all(
    selectedHosts.map(async (name) => {
      const host = cfg.hosts[name]!;
      const hostServices = configuredServices
        .filter((service) => service.host === name)
        .map((service) => service.name);
      const [snapResult, probeResult, resourceResult, breakdownResult] = await Promise.allSettled([
        snapshot(host, cfg.repository),
        doctorProbe(host, hostServices, includeSessions),
        includeResources ? probeHostResources(host) : Promise.resolve(null),
        includeDbBreakdown ? probeHostDbBreakdown(host) : Promise.resolve(null),
      ]);
      return { name, host, snapResult, probeResult, resourceResult, breakdownResult };
    }),
  );

  let failed = false;
  const resourceRows: ResourceRow[] = [];
  const dbBreakdownRows: DbBreakdownRow[] = [];

  for (const { name, host, snapResult, probeResult, resourceResult, breakdownResult } of results) {
    if (includeResources) {
      if (resourceResult.status === "fulfilled" && resourceResult.value !== null) {
        resourceRows.push({
          name,
          osLabel: host.os,
          report: resourceResult.value,
          error: null,
        });
      } else if (resourceResult.status === "rejected") {
        failed = true;
        const reason = hostFailureReason(
          resourceResult.reason instanceof Error
            ? resourceResult.reason.message
            : String(resourceResult.reason),
        );
        resourceRows.push({ name, osLabel: host.os, report: null, error: reason });
      }
    }
    if (includeDbBreakdown) {
      if (breakdownResult.status === "fulfilled" && breakdownResult.value !== null) {
        dbBreakdownRows.push({
          name,
          osLabel: host.os,
          report: breakdownResult.value,
          error: null,
        });
      } else if (breakdownResult.status === "rejected") {
        failed = true;
        const reason = hostFailureReason(
          breakdownResult.reason instanceof Error
            ? breakdownResult.reason.message
            : String(breakdownResult.reason),
        );
        dbBreakdownRows.push({ name, osLabel: host.os, report: null, error: reason });
      }
    }
    writeOut(`[${name}] (${host.os}, ssh ${host.ssh})`);
    if (snapResult.status === "rejected" && probeResult.status === "rejected") {
      failed = true;
      const reason = hostFailureReason(
        snapResult.reason instanceof Error ? snapResult.reason.message : String(snapResult.reason),
      );
      writeOut(`  status:    unreachable / error (${reason})`);
      continue;
    }

    const snap = snapResult.status === "fulfilled" ? snapResult.value : null;
    const probe = probeResult.status === "fulfilled" ? probeResult.value : null;
    if (snapResult.status === "rejected") {
      failed = true;
      const reason = hostFailureReason(
        snapResult.reason instanceof Error ? snapResult.reason.message : String(snapResult.reason),
      );
      writeOut(`  runtime:   snapshot error (${reason})`);
    } else if (snap !== null) {
      const commit = probe?.forkCommit ? probe.forkCommit.slice(0, 12) : null;
      const checkoutDiff =
        probe?.checkoutCommit && commit && probe.checkoutCommit !== commit
          ? `, checkout ${probe.checkoutCommit}`
          : "";
      const runtimeInfo =
        snap.runtime !== null
          ? `pid ${snap.runtime.pid}, server ${snap.runtime.serverVersion}`
          : "no active server-runtime.json";
      writeOut(
        `  runtime:   ${snap.state.activeVersion}${commit ? ` (commit ${commit}${checkoutDiff})` : ""} | ${runtimeInfo}`,
      );
      const updateNote =
        snap.state.update !== undefined
          ? ` | update ${snap.state.update.status} (${snap.state.update.fromVersion} -> ${snap.state.update.targetVersion})`
          : "";
      const launcherMismatch =
        snap.launcherVersion !== snap.state.activeVersion ? ` [launcher differs from active]` : "";
      writeOut(
        `  launcher:  ${snap.serviceStatus} | launcher ${snap.launcherVersion}${launcherMismatch} | protocol ${snap.state.protocol} | ${snap.versions.length} version${snap.versions.length === 1 ? "" : "s"} installed${updateNote}`,
      );
    }

    if (probeResult.status === "rejected") {
      failed = true;
      const reason = hostFailureReason(
        probeResult.reason instanceof Error
          ? probeResult.reason.message
          : String(probeResult.reason),
      );
      writeOut(`  probe:     error (${reason})`);
      continue;
    }

    if (probe !== null) {
      if (!probe.database.exists) {
        writeOut("  database:  absent (no statev2.sqlite)");
      } else if (probe.database.error !== null) {
        failed = true;
        writeOut(`  database:  error (${probe.database.error})`);
      } else {
        writeOut(
          `  database:  upstream ${formatMigration(probe.database.upstream)} | fork ${formatMigration(probe.database.fork)}`,
        );
      }

      if (probe.companions.length === 0) {
        writeOut("  services:  none configured");
      } else {
        const summary = probe.companions
          .map((item) =>
            item.detail
              ? `${item.name}: ${item.status} [${item.detail}]`
              : `${item.name}: ${item.status}`,
          )
          .join("; ");
        writeOut(`  services:  ${summary}`);
      }

      if (includeSessions && probe.sessions !== null) {
        writeOut("  sessions:");
        for (const store of probe.sessions) {
          const presence = store.exists ? "present" : "missing";
          const count = `${String(store.files).padStart(6)} file${store.files === 1 ? "" : "s"}`;
          const note = store.error ? ` (error: ${store.error})` : "";
          writeOut(`    ${store.label.padEnd(28)} ${presence.padEnd(8)} ${count}${note}`);
        }
      }
    }
  }

  if (includeResources) {
    if (includeLocal) {
      const localReport = probeLocalResources();
      resourceRows.push({
        name: `${localReport.hostname} (local)`,
        osLabel: "darwin",
        report: localReport,
        error: null,
      });
    }
    if (resourceRows.length > 0) {
      writeOut(formatResourcesTable(resourceRows));
    }
  }

  if (includeDbBreakdown) {
    if (includeLocal) {
      try {
        const localBreakdown = await probeLocalDbBreakdown();
        dbBreakdownRows.push({
          name: `${NodeOS.hostname().replace(/\.local$/i, "")} (local)`,
          osLabel: "darwin",
          report: localBreakdown,
          error: null,
        });
      } catch (error) {
        failed = true;
        dbBreakdownRows.push({
          name: `${NodeOS.hostname().replace(/\.local$/i, "")} (local)`,
          osLabel: "darwin",
          report: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (dbBreakdownRows.length > 0) {
      writeOut(formatDbBreakdownTable(dbBreakdownRows));
    }
  }

  if (failed) {
    throw new Refusal("One or more fleet hosts reported errors during doctor.", 1);
  }
}

function healthStatusLabel(report: HostResourceReport): string {
  const flags = evaluateFlags(report);
  return flags.length === 0 ? "OK" : `WARN: ${flags.join(", ")}`;
}

async function readJsonOptional(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(filePath, "utf8"));
    return record(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function replaceAutoBlock(
  markdown: string,
  blockName: string,
  replacement: string,
): { text: string; replaced: boolean } {
  const startTag = `<!-- t3-auto:${blockName}:start -->`;
  const endTag = `<!-- t3-auto:${blockName}:end -->`;
  const startIdx = markdown.indexOf(startTag);
  if (startIdx === -1) return { text: markdown, replaced: false };
  const endIdx = markdown.indexOf(endTag, startIdx + startTag.length);
  if (endIdx === -1) return { text: markdown, replaced: false };
  const updated =
    markdown.slice(0, startIdx + startTag.length) +
    "\n" +
    replacement +
    "\n" +
    markdown.slice(endIdx);
  return { text: updated, replaced: true };
}

async function resolveReceiptDir(): Promise<{
  readonly dir: string | null;
  readonly wikiPrefix: string | null;
}> {
  const configured = process.env.T3CODE_RECEIPT_DIR?.trim();
  if (configured && configured.length > 0) {
    return { dir: NodePath.resolve(configured), wikiPrefix: null };
  }
  const siblingVault = NodePath.resolve(ROOT, "..", "_meta.notes", "Projects", "T3Code");
  try {
    const stat = await NodeFSP.lstat(siblingVault);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      return { dir: siblingVault, wikiPrefix: "_meta.notes/Projects/T3Code" };
    }
  } catch {
    // Sibling vault absent in standalone/public checkouts.
  }
  return { dir: null, wikiPrefix: null };
}

async function generateReceipt(
  cfg: ResolvedHostConfig,
  options: { summary?: string; write: boolean; postMontyReport?: PostMontyReport },
) {
  const { dir: vaultDir, wikiPrefix } = await resolveReceiptDir();
  // oxlint-disable-next-line effecttsgo/global-date -- deterministic CLI timestamp for receipt generation.
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const probedIso = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const configuredServices = services(
    (cfg as unknown as Record<string, unknown>).services,
    cfg.hosts,
  );
  const hostNames = Object.keys(cfg.hosts);
  const precomputedHosts = options.postMontyReport?.hosts ?? [];
  const precomputedResources = options.postMontyReport?.hostResources;

  const [
    headSha,
    headSubject,
    upstreamSha,
    nightlyTagsRaw,
    fleetResult,
    addonsManifest,
    servicesResult,
    vaultEntries,
    hostProbes,
  ] = await Promise.all([
    git("rev-parse", "HEAD"),
    git("log", "-1", "--format=%s", "HEAD").catch(() => ""),
    git("rev-parse", "upstream/main").catch(() => null),
    git("tag", "--merged", "HEAD", "--list", "v*-nightly.*").catch(() => ""),
    readJsonOptional(FLEET_RESULT_FILE),
    readJsonOptional(NodePath.join(ROOT, "fork", "addons.json")),
    readJsonOptional(SERVICES_RESULT_FILE),
    vaultDir !== null
      ? NodeFSP.readdir(vaultDir).catch(() => [] as string[])
      : Promise.resolve([] as string[]),
    Promise.all(
      hostNames.map(async (name) => {
        const host = cfg.hosts[name]!;
        const liveProbe = precomputedHosts.find((h) => !h.local && h.name === name);
        const cachedResource =
          precomputedResources !== undefined && Object.hasOwn(precomputedResources, name)
            ? precomputedResources[name]
            : undefined;
        // Reuse post-monty soak + resource probes when available (eliminates 12 duplicate SSH calls).
        if (liveProbe !== undefined && cachedResource !== undefined) {
          return {
            name,
            host,
            activeVersion: liveProbe.reachable ? liveProbe.activeVersion : null,
            pid: liveProbe.reachable ? (liveProbe.postSoakPid ?? liveProbe.pid) : null,
            database: liveProbe.reachable ? liveProbe.database : null,
            resource: cachedResource,
            error: liveProbe.reachable ? null : (liveProbe.error ?? "unreachable"),
          };
        }
        const hostServices = configuredServices
          .filter((service) => service.host === name)
          .map((service) => service.name);
        const [snapResult, probeResult, resourceResult] = await Promise.allSettled([
          liveProbe !== undefined ? Promise.resolve(null) : snapshot(host, cfg.repository),
          liveProbe !== undefined ? Promise.resolve(null) : doctorProbe(host, hostServices, false),
          cachedResource !== undefined ? Promise.resolve(cachedResource) : probeHostResources(host),
        ]);
        const snap = snapResult.status === "fulfilled" ? snapResult.value : null;
        const probe = probeResult.status === "fulfilled" ? probeResult.value : null;
        const res = resourceResult.status === "fulfilled" ? resourceResult.value : null;
        const activeVersion =
          liveProbe !== undefined
            ? liveProbe.reachable
              ? liveProbe.activeVersion
              : null
            : (snap?.state.activeVersion ?? null);
        const pid =
          liveProbe !== undefined
            ? liveProbe.reachable
              ? (liveProbe.postSoakPid ?? liveProbe.pid)
              : null
            : (snap?.runtime?.pid ?? null);
        const database =
          liveProbe !== undefined
            ? liveProbe.reachable
              ? liveProbe.database
              : null
            : (probe?.database ?? null);
        const error =
          liveProbe !== undefined && !liveProbe.reachable
            ? (liveProbe.error ?? "unreachable")
            : snap === null && liveProbe === undefined && snapResult.status === "rejected"
              ? hostFailureReason(
                  snapResult.reason instanceof Error
                    ? snapResult.reason.message
                    : String(snapResult.reason),
                )
              : null;
        return { name, host, activeVersion, pid, database, resource: res, error };
      }),
    ),
  ]);

  const headShort = headSha.slice(0, 12);
  const [behindRaw, launcherProto] = await Promise.all([
    upstreamSha ? git("rev-list", "--count", "HEAD..upstream/main").catch(() => null) : null,
    launcherProtocolAt(headSha).catch(() => null),
  ]);
  const behindCount =
    behindRaw !== null && /^\d+$/.test(behindRaw.trim()) ? Number(behindRaw.trim()) : null;

  const nightlyTag = nightlyTagsRaw
    .split("\n")
    .filter(Boolean)
    .map((tag) => version(tag.slice(1)))
    .sort(compareVersions)
    .at(-1);
  const fleetTargetVersion =
    fleetResult && typeof fleetResult.targetVersion === "string" ? fleetResult.targetVersion : null;
  const fleetCommit =
    fleetResult && typeof fleetResult.commit === "string" ? fleetResult.commit : null;
  const versionForTitle = fleetTargetVersion ?? nightlyTag ?? headShort;
  const nightlyNumMatch = /nightly\.\d{8}\.(\d+)/.exec(versionForTitle);
  const nightlyNum = nightlyNumMatch ? nightlyNumMatch[1]! : null;

  const addonsCount =
    addonsManifest && Array.isArray(addonsManifest.addons) ? addonsManifest.addons.length : null;
  const extensionPointsCount =
    addonsManifest && Array.isArray(addonsManifest.extensionPoints)
      ? addonsManifest.extensionPoints.length
      : null;

  let maxReceiptNum = 0;
  let prevReceiptFile: string | null = null;
  for (const entry of vaultEntries) {
    const match = /^(\d+)_.*\.md$/.exec(entry);
    if (!match) continue;
    const num = Number.parseInt(match[1]!, 10);
    if (Number.isSafeInteger(num) && num >= maxReceiptNum) {
      maxReceiptNum = num;
      prevReceiptFile = entry;
    }
  }
  const nextNumber = maxReceiptNum + 1;
  const numStr = String(nextNumber).padStart(3, "0");
  const fileName =
    nightlyNum !== null
      ? `${numStr}_FULL_MONTY_NIGHTLY_${nightlyNum}_RECEIPT_${dateStr}.md`
      : `${numStr}_FULL_MONTY_${headShort.toUpperCase()}_RECEIPT_${dateStr}.md`;
  const stem = fileName.replace(/\.md$/, "");

  const localReport = probeLocalResources();
  const localHealth = healthStatusLabel(localReport);

  let dbMigrationLine: string | null = null;
  let greenHosts = localHealth === "OK" ? 1 : 0;
  const totalHosts = 1 + hostProbes.length;
  const hostLines: string[] = [];

  const localTotalDb = localReport.dbBytes + localReport.walBytes;
  const localArchive = localReport.coldArchiveExists
    ? `, Cold Archive \`${formatBytes(localReport.coldArchiveBytes)}\``
    : "";
  const localRss =
    localReport.t3ServerRssMb !== null
      ? `, T3 RSS \`${Math.round(localReport.t3ServerRssMb)} MB\``
      : "";
  hostLines.push(
    `  - \`${localReport.hostname}\` (darwin, ${localReport.cpuCores}c): local Mac${localRss}, RAM \`${(localReport.freeRamBytes / 1024 ** 3).toFixed(1)} / ${(localReport.totalRamBytes / 1024 ** 3).toFixed(1)} GB\`, DB \`${localReport.dbExists ? formatBytes(localTotalDb) : "absent"}\` (\`${localHealth}\`)${localArchive}.`,
  );

  for (const { name, host, activeVersion, pid, database, resource: res, error } of hostProbes) {
    if (
      dbMigrationLine === null &&
      database !== null &&
      database.exists &&
      database.error === null
    ) {
      dbMigrationLine = `upstream \`${formatMigration(database.upstream)}\`, fork \`${formatMigration(database.fork)}\``;
    }
    if (activeVersion === null && res === null) {
      hostLines.push(
        `  - \`${name}\` (${host.os}): unreachable / error (\`${error ?? "probe failed"}\`).`,
      );
      continue;
    }
    const parts: string[] = [];
    if (activeVersion !== null) {
      const pidPart = pid !== null ? ` (pid \`${pid}\`)` : "";
      parts.push(`\`${activeVersion}\`${pidPart}`);
    } else {
      parts.push("snapshot error");
    }
    if (res !== null) {
      const health = healthStatusLabel(res);
      if (health === "OK") greenHosts += 1;
      if (res.t3ServerRssMb !== null) {
        parts.push(`T3 RSS \`${Math.round(res.t3ServerRssMb)} MB\``);
      }
      parts.push(
        `DB \`${res.dbExists ? formatBytes(res.dbBytes + res.walBytes) : "absent"}\` (\`${health}\`)`,
      );
      if (res.extents !== null) {
        parts.push(`extents \`${res.extents.toLocaleString("en-US")}\``);
      }
      if (res.coldArchiveExists) {
        parts.push(`Cold Archive \`${formatBytes(res.coldArchiveBytes)}\``);
      }
    } else {
      parts.push("resource probe error");
    }
    const coresText = res !== null ? `, ${res.cpuCores}c` : "";
    hostLines.push(`  - \`${name}\` (${host.os}${coresText}): ${parts.join(", ")}.`);
  }

  // Services + CLI parity summary from host-services-result.json (dated evidence).
  const servicesFinishedAt =
    servicesResult && typeof servicesResult.finishedAt === "string"
      ? servicesResult.finishedAt
      : null;
  const serviceItems =
    servicesResult && Array.isArray(servicesResult.services) ? servicesResult.services : [];
  const parityItems =
    servicesResult && Array.isArray(servicesResult.parity) ? servicesResult.parity : [];
  const cliHostItems =
    servicesResult && Array.isArray(servicesResult.clis) ? servicesResult.clis : [];

  const serviceSummaries: string[] = [];
  let hermesBadge: string | null = null;
  for (const item of serviceItems) {
    if (!record(item) || typeof item.name !== "string" || typeof item.state !== "string") continue;
    const ver =
      typeof item.to === "string" && item.to
        ? typeof item.from === "string" && item.from && item.from !== item.to
          ? ` (\`${item.from}\` -> \`${item.to}\`)`
          : ` (\`${item.to}\`)`
        : "";
    const detail = typeof item.detail === "string" && item.detail ? ` — ${item.detail}` : "";
    serviceSummaries.push(`\`${item.name}\`: ${item.state}${ver}${detail}`);
    if (/hermes/i.test(item.name)) {
      const hVer =
        typeof item.to === "string" ? item.to : typeof item.from === "string" ? item.from : null;
      hermesBadge = hVer ? `Hermes \`${hVer}\` (${item.state})` : `Hermes (${item.state})`;
    }
  }

  const parityBadges: string[] = [];
  let allParityOk = parityItems.length > 0;
  for (const item of parityItems) {
    if (!record(item) || typeof item.tool !== "string" || typeof item.status !== "string") continue;
    if (item.status === "ok" && typeof item.version === "string") {
      parityBadges.push(`\`${item.tool} ${item.version}\``);
    } else if (item.status === "DRIFT") {
      allParityOk = false;
      const versions = record(item.versions)
        ? Object.entries(item.versions)
            .map(([h, v]) => `${h}=${String(v)}`)
            .join(", ")
        : "";
      parityBadges.push(`\`${item.tool}\` DRIFT (${versions})`);
    } else {
      allParityOk = false;
      parityBadges.push(`\`${item.tool}\` (${item.status})`);
    }
  }

  const shadowedLines: string[] = [];
  for (const hostItem of cliHostItems) {
    if (!record(hostItem) || typeof hostItem.host !== "string" || !Array.isArray(hostItem.tools)) {
      continue;
    }
    for (const toolItem of hostItem.tools) {
      if (
        record(toolItem) &&
        typeof toolItem.tool === "string" &&
        Array.isArray(toolItem.shadowedPaths) &&
        toolItem.shadowedPaths.length > 0
      ) {
        shadowedLines.push(
          `\`${hostItem.host}\` \`${toolItem.tool}\`: ${toolItem.shadowedPaths.map((p) => `\`${String(p)}\``).join(", ")}`,
        );
      }
    }
  }

  const summaryText = options.summary?.trim() || null;
  const headingSuffix =
    nightlyNum !== null
      ? `Full Monty Nightly ${nightlyNum}${summaryText ? ` — ${summaryText}` : ""}`
      : `Full Monty ${headShort}${summaryText ? ` — ${summaryText}` : ""}`;

  const lines: string[] = [
    "---",
    "type: receipt",
    "status: complete",
    `created: ${dateStr}`,
    `updated: ${dateStr}`,
    "project: T3Code",
    "sensitivity: private",
    "canonical_location: true",
    "related:",
    ...(prevReceiptFile !== null ? [`  - ${prevReceiptFile}`] : []),
    "  - T3Code Fork Add-on Roadmap.md",
    "---",
    "",
    `# Receipt ${numStr} — ${headingSuffix} (${dateStr})`,
    "",
  ];
  if (summaryText !== null) {
    lines.push("## Summary", "", summaryText, "");
  }
  lines.push(
    "## Source & Manifest Evidence",
    "",
    `- **Fork HEAD:** \`${headSha}\`${headSubject ? ` (${headSubject})` : ""}`,
    `- **Upstream \`pingdotgg/t3code\`:** ${
      upstreamSha !== null
        ? `\`${upstreamSha.slice(0, 12)}\` (${behindCount !== null ? `**${behindCount} behind upstream**` : "behind count unavailable"}${nightlyTag ? `, latest merged nightly \`${nightlyTag}\`` : ""})`
        : "unavailable"
    }`,
    `- **Fork Add-ons:** ${
      addonsCount !== null && extensionPointsCount !== null
        ? `${addonsCount} add-ons across ${extensionPointsCount} extension points (\`fork/addons.json\` manifest count; no verification script executed)`
        : "manifest unreadable"
    }`,
    `- **Launcher protocol:** ${launcherProto !== null ? `\`${launcherProto}\`` : "unavailable"}`,
    `- **Fleet build receipt (\`host-fleet-build-result.json\`):** ${
      fleetTargetVersion !== null
        ? `\`${fleetTargetVersion}\` (commit \`${fleetCommit ?? "unknown"}\`)`
        : "absent"
    }`,
    "",
    `## Live Fleet State (Probed ${probedIso})`,
    "",
    ...(dbMigrationLine !== null ? [`- **Database migrations:** ${dbMigrationLine}`] : []),
    `- **Live Fleet Resources (${greenHosts} of ${totalHosts} hosts green \`OK\`):**`,
    ...hostLines,
    "",
    "## Services & CLI Parity Receipt",
    "",
  );
  if (servicesResult === null) {
    lines.push("- `host-services-result.json` absent (no recorded services/CLI run).");
  } else {
    lines.push(
      `- **Recorded at:** \`${servicesFinishedAt ?? "unknown"}\` (\`host-services-result.json\`, dated evidence)`,
    );
    if (serviceSummaries.length > 0) {
      lines.push(`- **Services:** ${serviceSummaries.join("; ")}`);
    } else {
      lines.push("- **Services:** none recorded");
    }
    if (parityBadges.length > 0) {
      lines.push(
        `- **CLI Parity:** ${parityBadges.join(", ")} — ${allParityOk ? "**ok across reachable hosts**" : "**drift or partial coverage**"}`,
      );
    }
    if (shadowedLines.length > 0) {
      lines.push(`- **Shadowed PATH warnings:** ${shadowedLines.join("; ")}`);
    }
  }
  lines.push("");

  const markdown = lines.join("\n");

  if (!options.write) {
    writeOut(markdown);
    if (vaultDir !== null) {
      writeErr(
        `[receipt preview] Target: ${NodePath.join(vaultDir, fileName)} (pass --write to save).`,
      );
    } else {
      writeErr(
        "[receipt preview] No receipt directory configured (set T3CODE_RECEIPT_DIR=<dir> and pass --write to save).",
      );
    }
    return;
  }

  requireState(
    vaultDir !== null,
    "No receipt directory configured. Set T3CODE_RECEIPT_DIR=<path> to an existing directory before running with --write.",
  );
  const receiptPath = NodePath.join(vaultDir, fileName);
  const vaultStat = await NodeFSP.lstat(vaultDir);
  requireState(
    vaultStat.isDirectory() && !vaultStat.isSymbolicLink(),
    `Receipt directory is missing or not a real directory: ${vaultDir}`,
  );
  try {
    await NodeFSP.lstat(receiptPath);
    throw new Refusal(`Receipt file already exists: ${receiptPath}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const tmpReceipt = `${receiptPath}.${process.pid}.tmp`;
  await NodeFSP.writeFile(tmpReceipt, markdown, { flag: "wx", mode: 0o644, flush: true });
  try {
    await NodeFSP.rename(tmpReceipt, receiptPath);
  } catch (error) {
    await NodeFSP.rm(tmpReceipt, { force: true });
    throw error;
  }

  // Update delimited <!-- t3-auto:<name>:start --> ... <!-- t3-auto:<name>:end --> blocks in README.md if present.
  const readmePath = NodePath.join(vaultDir, "README.md");
  const updatedBlocks: string[] = [];
  try {
    let readme = await NodeFSP.readFile(readmePath, "utf8");
    const stateSummaryParts: string[] = [
      nightlyNum !== null ? `nightly ${nightlyNum}` : `HEAD ${headShort}`,
      `\`${headShort}\``,
      ...(behindCount !== null && upstreamSha !== null
        ? [`${behindCount} behind upstream \`${upstreamSha.slice(0, 12)}\``]
        : []),
      ...(addonsCount !== null && extensionPointsCount !== null
        ? [`${addonsCount} add-ons / ${extensionPointsCount} extension points`]
        : []),
      ...(parityBadges.length > 0 ? [`CLI: ${parityBadges.join(", ")}`] : []),
      ...(hermesBadge !== null ? [hermesBadge] : []),
      `${greenHosts} of ${totalHosts} hosts green \`OK\``,
      ...(summaryText !== null ? [summaryText] : []),
    ];
    const receiptLink =
      wikiPrefix !== null
        ? `[[${wikiPrefix}/${stem}|receipt ${numStr}]]`
        : `[receipt ${numStr}](./${fileName})`;
    const latestReceiptLink =
      wikiPrefix !== null
        ? `[[${wikiPrefix}/${stem}|Latest receipt ${numStr} · ${dateStr} ${headingSuffix}]]`
        : `[Latest receipt ${numStr} · ${dateStr} ${headingSuffix}](./${fileName})`;
    const currentStateBlock = `**Current state (${dateStr}):** ${stateSummaryParts.join("; ")}, ${receiptLink}.`;
    const latestReceiptBlock = `- ${latestReceiptLink}`;

    const stateRes = replaceAutoBlock(readme, "current-state", currentStateBlock);
    if (stateRes.replaced) {
      readme = stateRes.text;
      updatedBlocks.push("current-state");
    }
    const latestRes = replaceAutoBlock(readme, "latest-receipt", latestReceiptBlock);
    if (latestRes.replaced) {
      readme = latestRes.text;
      updatedBlocks.push("latest-receipt");
    }
    if (updatedBlocks.length > 0) {
      readme = readme.replace(/^updated:\s*\d{4}-\d{2}-\d{2}$/m, `updated: ${dateStr}`);
      const tmpReadme = `${readmePath}.${process.pid}.tmp`;
      await NodeFSP.writeFile(tmpReadme, readme, { flag: "wx", mode: 0o644, flush: true });
      try {
        await NodeFSP.rename(tmpReadme, readmePath);
      } catch (error) {
        await NodeFSP.rm(tmpReadme, { force: true });
        throw error;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  writeOut(
    JSON.stringify({
      receipt: receiptPath,
      readmeUpdated: updatedBlocks.length > 0,
      updatedBlocks,
    }),
  );
}

function compactSteps(
  name: string,
  host: Host,
  before: Snapshot,
  preflight: CompactPreflight,
): Step[] {
  const service = host.service;
  return [
    {
      host: name,
      phase: "compact",
      mutates: true,
      does: [
        `on host: verify free disk (${formatBytes(preflight.freeDiskBytes)}) >= 2x DB + WAL (${formatBytes(preflight.requiredDiskBytes)}), 0 active runs (currently ${preflight.activeRuns}), and sqlite3 ${preflight.sqliteVersion} is present`,
        `on host: take verified online SQLite .backup -> zstd -3 pre-snapshot under backups/compact-snapshots/ (keeping newest 3)`,
        service.kind === "systemd"
          ? `on host: systemctl --user stop ${service.unit}`
          : `on host: taskkill /PID <task conhost above server pid ${before.runtime?.pid ?? "?"}> /T /F; schtasks /end /tn ${JSON.stringify(service.name)}`,
        `on host: sqlite3 ${preflight.dbPath} ${JSON.stringify(COMPACT_SQL)} (preserves btrfs checksums + zstd; never touches No_COW)`,
        service.kind === "systemd"
          ? `on host: systemctl --user daemon-reload; systemctl --user start ${service.unit}`
          : `on host: schtasks /run /tn ${JSON.stringify(service.name)}`,
        `on host: confirm server restarts with a new PID within 60 seconds and report Before -> After DB size & extents`,
      ],
      ifStopped: `If the error occurred before stopping the service, ${name} kept running unchanged; if sqlite3 failed, the tool attempted to restart the service. Read \`status\` before retrying.`,
      rerun: `node scripts/tjn-hosts.ts compact ${name} --confirm-idle`,
    },
  ];
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    writeOut(USAGE);
    return;
  }
  const command = args.shift();
  if (command === "release") {
    throw new Refusal(
      "The legacy release command is retired and will not build or publish hosts. Update the desktop app, then Retry the failed host build.",
      2,
    );
  }
  let hostName: string | undefined;
  let expectSha: string | undefined;
  let requestedResultFile: string | undefined;
  let target: string | undefined;
  let all = false;
  let idle = false;
  let dryRun = false;
  let includeSessions = false;
  let includeResources = false;
  let includeDbBreakdown = false;
  let postMonty = false;
  let soakSeconds: number | undefined;
  let jsonOutput = false;
  let resume = false;
  let skipServices = false;
  let skipAuthSync = false;
  let activateIdle = false;
  let swapMacApp = false;
  let ifBloated = false;
  let skipBusy = false;
  let skipValidate = false;
  let syncReusableOAuth = false;
  let writeReceipt = false;
  let withClis = false;
  let noClis = false;
  let fullAiup = false;
  let localOnly = false;
  let receiptSummary: string | undefined;
  let receiptWrite = false;
  while (args.length > 0) {
    const arg = args.shift()!;
    const changingCommand =
      command === "compact" ||
      command === "prune" ||
      command === "rollback" ||
      command === "service-install";
    const expectsHost = changingCommand || command === "stage-host";
    const expectsSha =
      command === "build-local" || command === "stage-host" || command === "activate-idle";
    if (
      arg === "--all" &&
      (command === "compact" ||
        command === "prune" ||
        command === "service-install" ||
        command === "doctor" ||
        command === "cli-update" ||
        command === "auth-sync" ||
        command === "activate-idle") &&
      !all
    ) {
      all = true;
    } else if (arg === "--confirm-idle" && changingCommand && !idle) {
      idle = true;
    } else if (arg === "--if-bloated" && command === "compact" && !ifBloated) {
      ifBloated = true;
    } else if (arg === "--skip-busy" && command === "compact" && !skipBusy) {
      skipBusy = true;
    } else if (
      arg === "--dry-run" &&
      (changingCommand ||
        command === "cli-update" ||
        command === "full-monty" ||
        command === "auth-sync" ||
        command === "activate-idle") &&
      !dryRun
    ) {
      dryRun = true;
    } else if (arg === "--with-clis" && command === "services-update" && !withClis && !noClis) {
      withClis = true;
    } else if (arg === "--no-clis" && command === "services-update" && !noClis && !withClis) {
      noClis = true;
    } else if (
      arg === "--full-aiup" &&
      (command === "cli-update" || command === "services-update") &&
      !fullAiup
    ) {
      fullAiup = true;
    } else if (arg === "--sessions" && command === "doctor" && !includeSessions) {
      includeSessions = true;
    } else if (arg === "--resources" && command === "doctor" && !includeResources) {
      includeResources = true;
    } else if (arg === "--db-breakdown" && command === "doctor" && !includeDbBreakdown) {
      includeDbBreakdown = true;
    } else if (arg === "--post-monty" && command === "doctor" && !postMonty) {
      postMonty = true;
    } else if (
      arg === "--json" &&
      (command === "doctor" || command === "auth-sync") &&
      !jsonOutput
    ) {
      jsonOutput = true;
    } else if (arg === "--skip-validate" && command === "auth-sync" && !skipValidate) {
      skipValidate = true;
    } else if (arg === "--sync-reusable-oauth" && command === "auth-sync" && !syncReusableOAuth) {
      syncReusableOAuth = true;
    } else if (
      arg === "--soak-seconds" &&
      (command === "doctor" || command === "full-monty") &&
      soakSeconds === undefined
    ) {
      const rawSoak = args.shift();
      if (!rawSoak || !/^\d+$/.test(rawSoak)) {
        throw new Refusal("--soak-seconds needs a non-negative integer.\n" + USAGE, 2);
      }
      const parsedSoak = Number.parseInt(rawSoak, 10);
      if (!Number.isSafeInteger(parsedSoak) || parsedSoak > 600) {
        throw new Refusal("--soak-seconds must be between 0 and 600.\n" + USAGE, 2);
      }
      soakSeconds = parsedSoak;
    } else if (arg === "--resume" && command === "full-monty" && !resume) {
      resume = true;
    } else if (arg === "--skip-services" && command === "full-monty" && !skipServices) {
      skipServices = true;
    } else if (arg === "--skip-auth-sync" && command === "full-monty" && !skipAuthSync) {
      skipAuthSync = true;
    } else if (arg === "--activate-idle" && command === "full-monty" && !activateIdle) {
      activateIdle = true;
    } else if (arg === "--swap-mac-app" && command === "full-monty" && !swapMacApp) {
      swapMacApp = true;
    } else if (arg === "--write-receipt" && command === "full-monty" && !writeReceipt) {
      writeReceipt = true;
    } else if (arg === "--local" && command === "nvidia-status" && !localOnly) {
      localOnly = true;
    } else if (arg === "--write" && command === "receipt" && !receiptWrite) {
      receiptWrite = true;
    } else if (
      arg === "--summary" &&
      (command === "receipt" || command === "full-monty") &&
      receiptSummary === undefined
    ) {
      receiptSummary = args.shift();
      if (!receiptSummary || receiptSummary.trim().length === 0) {
        throw new Refusal("--summary needs a non-empty description.\n" + USAGE, 2);
      }
    } else if (arg === "--expect-sha" && expectsSha && !expectSha) {
      expectSha = args.shift();
      if (!expectSha || !/^[a-f0-9]{40}$/.test(expectSha)) {
        throw new Refusal("--expect-sha needs a full commit SHA.\n" + USAGE, 2);
      }
    } else if (arg === "--result-file" && command === "build-local" && !requestedResultFile) {
      requestedResultFile = args.shift();
      if (!requestedResultFile || requestedResultFile.startsWith("-")) {
        throw new Refusal("--result-file needs an absolute path.\n" + USAGE, 2);
      }
    } else if (arg === "--to" && command === "rollback" && !target) {
      target = args.shift();
      if (!target || target.startsWith("-")) {
        throw new Refusal("--to needs an exact version.\n" + USAGE, 2);
      }
    } else if (
      !arg.startsWith("-") &&
      (expectsHost ||
        command === "doctor" ||
        command === "cli-update" ||
        command === "auth-sync" ||
        command === "activate-idle") &&
      !hostName
    ) {
      hostName = arg;
    } else {
      throw new Refusal(USAGE, 2);
    }
  }
  const hostCommand =
    command === "compact" ||
    command === "prune" ||
    command === "rollback" ||
    command === "service-install";
  if (
    !command ||
    ![
      "build-local",
      "stage-host",
      "status",
      "doctor",
      "auth-sync",
      "activate-idle",
      "full-monty",
      "compact",
      "prune",
      "rollback",
      "service-install",
      "services-update",
      "cli-update",
      "receipt",
      "nvidia-status",
    ].includes(command) ||
    (hostCommand && all === Boolean(hostName)) ||
    ((command === "doctor" ||
      command === "cli-update" ||
      command === "auth-sync" ||
      command === "activate-idle") &&
      all &&
      Boolean(hostName)) ||
    (command === "doctor" && !postMonty && (jsonOutput || soakSeconds !== undefined)) ||
    (command === "services-update" && noClis && fullAiup) ||
    (command === "build-local" && !expectSha) ||
    (command === "stage-host" && (!hostName || !expectSha))
  ) {
    throw new Refusal(USAGE, 2);
  }
  requireState(
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Promise CLI with no Effect runtime to provide HostProcess.Platform.
    process.platform === "darwin",
    "This CLI runs on the Mac; build hosts are reached over SSH.",
  );
  if (hostCommand && !dryRun) {
    requireState(
      idle,
      "Restart interrupts agent turns and terminals. Confirm all selected hosts are idle with --confirm-idle. No host was changed.",
    );
  }
  if (command === "nvidia-status") {
    const cfg = localOnly ? null : await config().catch(() => null);
    process.exitCode = await nvidiaStatus(cfg?.hosts, { localOnly });
    return;
  }
  const cfg = await config();
  if (command === "services-update") {
    const list = services((cfg as unknown as Record<string, unknown>).services, cfg.hosts);
    process.exitCode = await servicesUpdate(list, cfg.hosts, SERVICES_RESULT_FILE, {
      withClis: !noClis,
      idleGate: !withClis,
      ...(fullAiup ? { fullAiup: true } : {}),
    });
    return;
  }
  if (command === "cli-update") {
    const isLocalOnly =
      hostName !== undefined &&
      !Object.hasOwn(cfg.hosts, hostName) &&
      (hostName.toLowerCase() === "local" || hostName.toLowerCase() === "mac");
    const selectedHosts = isLocalOnly ? [] : hostName ? [hostName] : Object.keys(cfg.hosts);
    requireState(
      selectedHosts.every((name) => Object.hasOwn(cfg.hosts, name)),
      "Unknown configured host.",
    );
    const includeLocal = isLocalOnly || all || hostName === undefined;
    process.exitCode = await cliUpdate(cfg.hosts, selectedHosts, {
      dryRun,
      idleGate: false,
      includeLocal,
      ...(fullAiup ? { fullAiup: true } : {}),
    });
    return;
  }
  if (command === "build-local") {
    const selectedResultFile = resultFile(requestedResultFile);
    await buildLocal(cfg, expectSha!, selectedResultFile);
    return;
  }
  if (command === "stage-host") {
    await stageHost(cfg, hostName!, expectSha!);
    return;
  }
  if (command === "receipt") {
    await generateReceipt(cfg, {
      ...(receiptSummary === undefined ? {} : { summary: receiptSummary }),
      write: receiptWrite,
    });
    return;
  }
  if (command === "auth-sync") {
    const selectedHosts = hostName ? [hostName] : Object.keys(cfg.hosts);
    requireState(
      selectedHosts.every((name) => Object.hasOwn(cfg.hosts, name)),
      "Unknown configured host.",
    );
    const report = await runFleetAuthSync(cfg, {
      dryRun,
      skipValidate,
      syncReusableOAuth,
      selectedHosts,
      includeLocal: true,
      json: jsonOutput,
      writeOut,
    });
    if (report.status === "FAIL") {
      process.exitCode = 1;
    }
    return;
  }
  if (command === "activate-idle") {
    const selectedHosts = hostName ? [hostName] : Object.keys(cfg.hosts);
    requireState(
      selectedHosts.every((name) => Object.hasOwn(cfg.hosts, name)),
      "Unknown configured host.",
    );
    const targetSha = expectSha ?? (await git("rev-parse", "HEAD")).trim();
    const results = await runActivateIdleFleet(cfg, {
      expectSha: targetSha,
      dryRun,
      selectedHosts,
      writeOut,
    });
    if (results.some((r) => r.status === "error")) {
      process.exitCode = 1;
    }
    return;
  }
  if (command === "full-monty") {
    const list = services((cfg as unknown as Record<string, unknown>).services, cfg.hosts);
    await runFullMontyCli(cfg, {
      repoRoot: ROOT,
      servicesResultFile: SERVICES_RESULT_FILE,
      dryRun,
      resume,
      skipServices,
      skipAuthSync,
      activateIdle,
      swapMacApp,
      soakSeconds: soakSeconds ?? 15,
      writeReceipt,
      ...(receiptSummary === undefined ? {} : { summary: receiptSummary }),
      writeOut,
      runBuildLocal: (headSha) => buildLocal(cfg, headSha, FLEET_RESULT_FILE),
      runServicesUpdate: () =>
        servicesUpdate(list, cfg.hosts, SERVICES_RESULT_FILE, {
          withClis: true,
          idleGate: true,
        }),
      runReceipt: (opts) =>
        generateReceipt(cfg, {
          ...(opts.summary === undefined ? {} : { summary: opts.summary }),
          write: opts.write,
          ...(opts.postMontyReport === undefined ? {} : { postMontyReport: opts.postMontyReport }),
        }),
    });
    return;
  }
  if (command === "doctor") {
    const isLocalOnly =
      (includeResources || includeDbBreakdown || postMonty) &&
      hostName !== undefined &&
      !Object.hasOwn(cfg.hosts, hostName) &&
      (hostName.toLowerCase() === "local" || hostName.toLowerCase() === "mac");
    const selectedHosts = isLocalOnly ? [] : hostName ? [hostName] : Object.keys(cfg.hosts);
    requireState(
      selectedHosts.every((name) => Object.hasOwn(cfg.hosts, name)),
      "Unknown configured host.",
    );
    if (postMonty) {
      const includeLocal = isLocalOnly || all || hostName === undefined;
      const report = await runPostMontyCheck(cfg, {
        repoRoot: ROOT,
        servicesResultFile: SERVICES_RESULT_FILE,
        soakSeconds: soakSeconds ?? 15,
        json: jsonOutput,
        selectedHosts,
        includeLocal,
        writeOut,
      });
      if (report.overallStatus === "FAIL") {
        process.exitCode = 1;
      }
      return;
    }
    const includeLocal =
      isLocalOnly || ((includeResources || includeDbBreakdown) && (all || hostName === undefined));
    await doctor(
      cfg,
      selectedHosts,
      includeSessions,
      includeResources,
      includeDbBreakdown,
      includeLocal,
    );
    return;
  }
  if (command === "status") {
    // Host state stays readable when the GitHub listing is down; query releases, runs, and all hosts concurrently.
    let failed = false;
    const hostEntries = Object.entries(cfg.hosts);
    const [releasesResult, runsResult, hostResults] = await Promise.all([
      releases(cfg.repository).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      ),
      runSummary().then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      ),
      Promise.all(
        hostEntries.map(([name, host]) =>
          snapshot(host, cfg.repository).then(
            (value) => ({ name, ok: true as const, value }),
            (error) => ({ name, ok: false as const, error }),
          ),
        ),
      ),
    ]);
    if (releasesResult.ok) {
      writeOut(
        JSON.stringify({
          forkReleases: releasesResult.value.map((item) => ({
            tag: item.tag_name,
            draft: item.draft,
          })),
        }),
      );
    } else {
      failed = true;
      writeErr(
        `fork releases: ${releasesResult.error instanceof Error ? releasesResult.error.message : String(releasesResult.error)}`,
      );
    }
    if (runsResult.ok) {
      writeOut(JSON.stringify({ hostRuns: runsResult.value }));
    } else {
      failed = true;
      writeErr(
        `host runs: ${runsResult.error instanceof Error ? runsResult.error.message : String(runsResult.error)}`,
      );
    }
    for (const item of hostResults) {
      if (item.ok) {
        writeOut(JSON.stringify({ host: item.name, ...item.value }));
      } else {
        failed = true;
        writeErr(
          `${item.name}: ${item.error instanceof Error ? item.error.message : String(item.error)}`,
        );
      }
    }
    if (failed) {
      throw new Refusal(
        "The fork releases, host-run state or one or more host statuses could not be read.",
        1,
      );
    }
    return;
  }
  const selected = all ? Object.keys(cfg.hosts) : [hostName!];
  requireState(
    selected.every((name) => Object.hasOwn(cfg.hosts, name)),
    "Unknown configured host.",
  );
  if (command === "compact") {
    const BLOAT_DB_BYTES = 2 * 1024 * 1024 * 1024;
    const BLOAT_EXTENTS = 200_000;
    const isBloated = (preflight: { totalDbBytes: number; extents: number | null }) =>
      preflight.totalDbBytes >= BLOAT_DB_BYTES ||
      (preflight.extents !== null && preflight.extents >= BLOAT_EXTENTS);
    const failedHosts: Array<{ name: string; reason: string }> = [];
    for (const name of selected) {
      const host = cfg.hosts[name]!;
      try {
        if (dryRun) {
          const before = await snapshot(host, cfg.repository);
          const preflight = await compactPreflight(host, before);
          if (ifBloated && !isBloated(preflight)) {
            writeOut(
              `${name}: healthy (${formatBytes(preflight.totalDbBytes)}${preflight.extents !== null ? `, ${preflight.extents.toLocaleString("en-US")} extents` : ""}) — skipped (--if-bloated).`,
            );
            continue;
          }
          if (skipBusy && preflight.activeRuns > 0) {
            writeOut(
              `${name}: busy (${preflight.activeRuns} active run(s)) — skipped (--skip-busy).`,
            );
            continue;
          }
          await printDryRun(
            [
              `compact ${name}${idle ? "" : " (a real run also needs --confirm-idle)"}`,
              `${name}: DB ${formatBytes(preflight.totalDbBytes)} (${formatBytes(preflight.dbBytes)} + ${formatBytes(preflight.walBytes)} WAL), free disk ${formatBytes(preflight.freeDiskBytes)} (need >= ${formatBytes(preflight.requiredDiskBytes)})${preflight.extents !== null ? `, extents ${preflight.extents.toLocaleString("en-US")}` : ""}, active runs ${preflight.activeRuns}`,
            ],
            [name],
            compactSteps(name, host, before, preflight),
          );
          continue;
        }
        await changing("compact", [name], "per-host", async (journal) => {
          const { before, preflight } = await journal.step(null, "preflight", async () => {
            const snap = await snapshot(host, cfg.repository);
            const pf = await compactPreflight(host, snap);
            return { before: snap, preflight: pf };
          });
          if (ifBloated && !isBloated(preflight)) {
            writeOut(
              `${name}: healthy (${formatBytes(preflight.totalDbBytes)}${preflight.extents !== null ? `, ${preflight.extents.toLocaleString("en-US")} extents` : ""}) — skipped (--if-bloated).`,
            );
            return;
          }
          if (preflight.activeRuns > 0) {
            if (skipBusy) {
              writeOut(
                `${name}: busy (${preflight.activeRuns} active run(s)) — skipped (--skip-busy).`,
              );
              return;
            }
            throw new Refusal(
              `${name}: ${preflight.activeRuns} active run(s) in progress; refusing to stop service for compact (pass --skip-busy to skip busy hosts).`,
              3,
            );
          }
          journal.plan(compactSteps(name, host, before, preflight));
          const result = await journal.step(name, "compact", () =>
            compactHost(host, before, { skipBusy }),
          );
          writeOut(formatCompactReport(name, result));
        });
      } catch (error) {
        if (selected.length === 1) {
          throw error;
        }
        const reason = error instanceof Error ? error.message : String(error);
        failedHosts.push({ name, reason });
        writeErr(`[${name}] compact failed (continuing remaining hosts): ${reason}`);
      }
    }
    if (failedHosts.length > 0) {
      throw new Refusal(
        `compact failed on ${failedHosts.length}/${selected.length} host(s): ${failedHosts.map((f) => `${f.name} (${hostFailureReason(f.reason)})`).join("; ")}`,
        1,
      );
    }
    return;
  }
  if (command === "service-install") {
    if (dryRun) {
      const work = await serviceInstallPreflight(cfg, selected);
      await printDryRun(
        [
          `service-install ${selected.join(", ")}${idle ? "" : " (a real run also needs --confirm-idle)"}`,
          ...work.map(
            (item) =>
              `${item.name}: ${item.before.state.activeVersion} (protocol ${item.before.state.protocol}) -> ${item.target} (protocol ${item.launcherProtocol})`,
          ),
        ],
        selected,
        serviceInstallSteps(work, cfg.repository),
      );
      return;
    }
    await changing("service-install", selected, "per-host", async (journal) => {
      const work = await journal.step(null, "preflight", () =>
        serviceInstallPreflight(cfg, selected),
      );
      journal.plan(serviceInstallSteps(work, cfg.repository));
      await serviceInstall(work, journal, cfg.repository);
    });
    return;
  }
  const maintenance: MaintenanceCommand = command === "prune" ? "prune" : "rollback";
  if (dryRun) {
    const work = await maintenancePreflight(maintenance, cfg, selected, target);
    await printDryRun(
      [
        `${maintenance} ${selected.join(", ")}${idle ? "" : " (a real run also needs --confirm-idle)"}`,
        ...work.map((item) => `${item.name}: ${item.before.state.activeVersion} -> ${item.target}`),
      ],
      selected,
      maintenanceSteps(maintenance, work, target !== undefined, cfg.repository),
    );
    return;
  }
  await changing(maintenance, selected, "per-host", async (journal) => {
    const work = await journal.step(null, "preflight", () =>
      maintenancePreflight(maintenance, cfg, selected, target),
    );
    journal.plan(maintenanceSteps(maintenance, work, target !== undefined, cfg.repository));
    await maintain(maintenance, work, journal, cfg.repository);
  });
}

main().catch((error: unknown) => {
  writeErr(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Refusal && error.exitCode !== 255 ? error.exitCode : 1;
});
