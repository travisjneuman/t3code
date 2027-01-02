// oxlint-disable effecttsgo/node-builtin-import -- OS copy-on-write worktree bootstrapping (`cp -c` APFS / `cp --reflink=auto` Btrfs) and deterministic port offsets.
/**
 * Fork add-on(serve-efficiency): Sub-200ms CoW `.worktreeinclude` cloning (`cp -c` on macOS APFS,
 * `cp --reflink=auto` on Linux Btrfs/XFS) and deterministic `T3_WORKTREE_SLOT` / `T3_PORT_OFFSET`
 * isolation for parallel git worktrees.
 *
 * @module vcs/forkWorktreeBootstrap
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const WORKTREE_INCLUDE_FILENAME = ".worktreeinclude";
const MAX_WORKTREE_INCLUDE_ENTRIES = 64;
const COW_COPY_TIMEOUT_MS = 5_000;
const WORKTREE_SLOT_COUNT = 64;
const PORT_OFFSET_STRIDE = 100;

const knownWorktreePaths = new Set<string>();
const MAX_KNOWN_WORKTREE_PATHS = 512;

export function registerWorktreePath(worktreePath: string): void {
  const normalized = NodePath.resolve(worktreePath);
  if (knownWorktreePaths.size >= MAX_KNOWN_WORKTREE_PATHS) {
    const oldest = knownWorktreePaths.values().next().value;
    if (oldest !== undefined) knownWorktreePaths.delete(oldest);
  }
  knownWorktreePaths.add(normalized);
}

/** Deterministic `1..64` slot and `slot * 100` port offset derived from canonical worktree path. */
export function computeWorktreePortAssignment(worktreePath: string): {
  readonly slot: number;
  readonly portOffset: number;
} {
  const canonical = NodePath.resolve(worktreePath);
  const digest = NodeCrypto.createHash("sha256").update(canonical).digest();
  const slot = (digest.readUInt16BE(0) % WORKTREE_SLOT_COUNT) + 1;
  return { slot, portOffset: slot * PORT_OFFSET_STRIDE };
}

function isLinkedWorktreeDirectory(cwd: string): boolean {
  const normalized = NodePath.resolve(cwd);
  if (knownWorktreePaths.has(normalized)) return true;
  try {
    // A linked git worktree has a `.git` file pointing to `gitdir: ...`, whereas a main clone has a `.git` directory.
    const stat = NodeFS.statSync(NodePath.join(normalized, ".git"));
    if (stat.isFile()) {
      registerWorktreePath(normalized);
      return true;
    }
  } catch {
    // Not a git root or inaccessible.
  }
  return false;
}

/**
 * Returns `{ T3_WORKTREE_SLOT, T3_PORT_OFFSET }` for linked git worktrees so parallel agents
 * automatically avoid dev-server port collisions, or `{}` for main checkouts.
 */
export function worktreeBootstrapEnv(cwd: string | undefined): Record<string, string> {
  if (cwd === undefined || cwd.trim().length === 0) return {};
  if (!isLinkedWorktreeDirectory(cwd)) return {};
  const { slot, portOffset } = computeWorktreePortAssignment(cwd);
  return {
    T3_WORKTREE_SLOT: String(slot),
    T3_PORT_OFFSET: String(portOffset),
  };
}

function parseWorktreeIncludeLines(content: string): ReadonlyArray<string> {
  const entries: Array<string> = [];
  const seen = new Set<string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const normalized = trimmed.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (
      normalized.length === 0 ||
      normalized === ".git" ||
      normalized.startsWith(".git/") ||
      normalized.includes("..") ||
      NodePath.isAbsolute(normalized)
    ) {
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    entries.push(normalized);
    if (entries.length >= MAX_WORKTREE_INCLUDE_ENTRIES) break;
  }
  return entries;
}

function runCopyCommand(command: string, args: ReadonlyArray<string>): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = NodeChildProcess.execFile(
        command,
        [...args],
        { timeout: COW_COPY_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true },
        (error) => finish(error === null),
      );
      child.on("error", () => finish(false));
    } catch {
      finish(false);
    }
  });
}

async function copyEntryCow(
  sourcePath: string,
  destinationPath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  await NodeFS.promises.mkdir(NodePath.dirname(destinationPath), { recursive: true });
  // Never overwrite an already tracked or existing file in the fresh worktree.
  try {
    await NodeFS.promises.lstat(destinationPath);
    return false;
  } catch {
    // Destination does not exist yet — safe to clone.
  }
  if (platform === "darwin") {
    if (await runCopyCommand("/bin/cp", ["-cR", sourcePath, destinationPath])) {
      return true;
    }
  } else if (platform === "linux") {
    if (await runCopyCommand("cp", ["-a", "--reflink=auto", sourcePath, destinationPath])) {
      return true;
    }
  }
  try {
    await NodeFS.promises.cp(sourcePath, destinationPath, {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies gitignored entries listed in `<sourceCwd>/.worktreeinclude` into `worktreePath` using
 * OS copy-on-write (`cp -c` APFS / `cp --reflink=auto` Btrfs) and registers `worktreePath` for
 * deterministic `T3_PORT_OFFSET` / `T3_WORKTREE_SLOT` env injection. Never fails worktree creation.
 */
export const bootstrapCreatedWorktree = Effect.fn("forkWorktreeBootstrap.bootstrapCreatedWorktree")(
  function* (sourceCwd: string, worktreePath: string) {
    registerWorktreePath(worktreePath);
    const platform = yield* HostProcess.Platform;
    const copied = yield* Effect.promise(async () => {
      const resolvedSource = NodePath.resolve(sourceCwd);
      const resolvedDest = NodePath.resolve(worktreePath);
      if (resolvedSource === resolvedDest) return 0;
      const includePath = NodePath.join(resolvedSource, WORKTREE_INCLUDE_FILENAME);
      let raw: string;
      try {
        raw = await NodeFS.promises.readFile(includePath, "utf8");
      } catch {
        return 0;
      }
      const entries = parseWorktreeIncludeLines(raw);
      if (entries.length === 0) return 0;
      let count = 0;
      for (const relPath of entries) {
        const src = NodePath.resolve(resolvedSource, relPath);
        const dst = NodePath.resolve(resolvedDest, relPath);
        if (
          !src.startsWith(`${resolvedSource}${NodePath.sep}`) ||
          !dst.startsWith(`${resolvedDest}${NodePath.sep}`)
        ) {
          continue;
        }
        try {
          await NodeFS.promises.lstat(src);
        } catch {
          continue;
        }
        if (await copyEntryCow(src, dst, platform)) {
          count += 1;
        }
      }
      return count;
    }).pipe(
      Effect.timeoutOption(Duration.millis(COW_COPY_TIMEOUT_MS)),
      Effect.map((opt) => (Option.isSome(opt) ? opt.value : 0)),
      Effect.catchCause(() => Effect.succeed(0)),
    );
    if (copied > 0) {
      yield* Effect.logDebug("forkWorktreeBootstrap.copied-ignored", {
        worktreePath,
        copied,
      });
    }
    return copied;
  },
);
