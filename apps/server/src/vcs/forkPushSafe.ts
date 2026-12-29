/**
 * Enforces owner push-safe policy on T3 git push actions when TJN_REPO_SYNC_RUNNER
 * points to an existing repo-sync script on disk:
 * - Refuses pushing any repository whose remote is not github.com/travisjneuman/*
 *   or whose push URL is `no_push`.
 * - Pushes owned repositories via `python3 <TJN_REPO_SYNC_RUNNER> push-safe` so
 *   every fleet host pulls the pushed commit.
 * - Falls back to upstream `git push` unchanged when TJN_REPO_SYNC_RUNNER is unset.
 *
 * Fork add-on: push-safe-git-actions.
 */
// oxlint-disable effecttsgo/node-builtin-import -- runs the host repo-sync runner and checks its path without adding new Effect layer requirements to GitManager
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";

import type * as GitVcsDriver from "./GitVcsDriver.ts";

const SYNC_RUNNER_ENV = "TJN_REPO_SYNC_RUNNER";
const NON_OWNED_PUSH_REFUSED_DETAIL =
  "Refused: non-owned repository push blocked by owner policy";
const MAX_RUNNER_OUTPUT_BYTES = 4 * 1024 * 1024;
const OWNED_TRAVIS_GITHUB_URL =
  /^(?:(?:https?|ssh|git|git\+ssh):\/\/(?:[^@/\s]+@)?(?:www\.)?github\.com(?::\d+)?\/|(?:[^@/\s]+@)?github\.com:)travisjneuman\/[^/\s?#]+(?:\.git)?\/?$/i;

export function isOwnedTravisRemoteUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "no_push") {
    return false;
  }
  return OWNED_TRAVIS_GITHUB_URL.test(trimmed);
}

function resolveConfiguredRunnerPath(): string | null {
  const raw = process.env[SYNC_RUNNER_ENV]?.trim();
  if (!raw) return null;
  try {
    return NodeFS.statSync(raw).isFile() ? raw : null;
  } catch {
    return null;
  }
}

interface RunnerOutput {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runPushSafeRunner(
  runnerPath: string,
  cwd: string,
): Effect.Effect<RunnerOutput, GitCommandError> {
  return Effect.callback<RunnerOutput, GitCommandError>((resume) => {
    const child = NodeChildProcess.execFile(
      "python3",
      [runnerPath, "push-safe"],
      {
        cwd,
        env: process.env,
        maxBuffer: MAX_RUNNER_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resume(Effect.succeed({ exitCode: 0, stdout, stderr }));
          return;
        }
        const exitCode =
          typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
            ? Number((error as { code: number }).code)
            : null;
        if (exitCode !== null) {
          resume(Effect.succeed({ exitCode, stdout, stderr }));
          return;
        }
        resume(
          Effect.fail(
            new GitCommandError({
              operation: "GitManager.pushCurrentBranch",
              command: `python3 ${runnerPath} push-safe`,
              cwd,
              detail: error.message || "Failed to execute repo-sync push-safe runner.",
              cause: error,
            }),
          ),
        );
      },
    );
    return Effect.sync(() => {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    });
  });
}

const readGitStdoutOrEmpty = (
  gitCore: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  operation: string,
  args: ReadonlyArray<string>,
) =>
  gitCore
    .execute({
      operation,
      cwd,
      args,
      allowNonZeroExit: true,
    })
    .pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout : "")),
      Effect.orElseSucceed(() => ""),
    );

function nonEmptyLines(text: string): ReadonlyArray<string> {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export interface PushCurrentBranchWithPushSafeInput {
  readonly gitCore: GitVcsDriver.GitVcsDriver["Service"];
  readonly cwd: string;
  readonly branch: string | null;
  readonly expectedBranch?: string | undefined;
  readonly fallback: () => Effect.Effect<GitVcsDriver.GitPushResult, GitCommandError>;
}

export const pushCurrentBranchWithPushSafe = Effect.fn("forkPushSafe.pushCurrentBranch")(
  function* (input: PushCurrentBranchWithPushSafeInput) {
    const runnerPath = resolveConfiguredRunnerPath();
    if (runnerPath === null) {
      return yield* input.fallback();
    }

    const headBranchRaw = (yield* readGitStdoutOrEmpty(
      input.gitCore,
      input.cwd,
      "forkPushSafe.currentBranch",
      ["rev-parse", "--abbrev-ref", "HEAD"],
    )).trim();
    const checkedOutBranch =
      headBranchRaw === "" || headBranchRaw === "HEAD" ? null : headBranchRaw;

    if (input.expectedBranch !== undefined && checkedOutBranch !== input.expectedBranch) {
      return yield* new GitCommandError({
        operation: "GitManager.pushCurrentBranch",
        command: "git push",
        cwd: input.cwd,
        detail: `${input.expectedBranch} is no longer checked out at ${input.cwd}. Nothing was pushed.`,
      });
    }

    const currentBranch = checkedOutBranch ?? input.branch;
    if (!currentBranch) {
      return yield* new GitCommandError({
        operation: "GitManager.pushCurrentBranch",
        command: "git push",
        cwd: input.cwd,
        detail: "Cannot push from detached HEAD.",
      });
    }

    const [branchPushRemote, defaultPushRemote, branchRemote] = yield* Effect.all([
      input.gitCore
        .readConfigValue(input.cwd, `branch.${currentBranch}.pushRemote`)
        .pipe(Effect.orElseSucceed(() => null)),
      input.gitCore
        .readConfigValue(input.cwd, "remote.pushDefault")
        .pipe(Effect.orElseSucceed(() => null)),
      input.gitCore
        .readConfigValue(input.cwd, `branch.${currentBranch}.remote`)
        .pipe(Effect.orElseSucceed(() => null)),
    ]);

    const configuredRemote =
      branchPushRemote?.trim() ||
      defaultPushRemote?.trim() ||
      (branchRemote?.trim() && branchRemote.trim() !== "." ? branchRemote.trim() : "") ||
      "origin";

    const [fetchUrlRaw, pushUrlsRaw] = yield* Effect.all([
      readGitStdoutOrEmpty(input.gitCore, input.cwd, "forkPushSafe.fetchUrl", [
        "remote",
        "get-url",
        "--",
        configuredRemote,
      ]),
      readGitStdoutOrEmpty(input.gitCore, input.cwd, "forkPushSafe.pushUrls", [
        "remote",
        "get-url",
        "--push",
        "--all",
        "--",
        configuredRemote,
      ]),
    ]);

    const fetchUrls = nonEmptyLines(fetchUrlRaw);
    const pushUrls = nonEmptyLines(pushUrlsRaw);
    const urlsToVerify = pushUrls.length > 0 ? pushUrls : fetchUrls;

    const ownsPushTargets =
      urlsToVerify.length > 0 &&
      urlsToVerify.every(isOwnedTravisRemoteUrl) &&
      (fetchUrls.length === 0 || fetchUrls.every(isOwnedTravisRemoteUrl));

    if (!ownsPushTargets) {
      return yield* new GitCommandError({
        operation: "GitManager.pushCurrentBranch",
        command: `git push ${configuredRemote}`,
        cwd: input.cwd,
        detail: NON_OWNED_PUSH_REFUSED_DETAIL,
      });
    }

    const result = yield* runPushSafeRunner(runnerPath, input.cwd);
    const stdoutLines = nonEmptyLines(result.stdout);
    const stderrLines = nonEmptyLines(result.stderr);
    const lastOutcome = stdoutLines.at(-1) ?? "";

    if (result.exitCode !== 0) {
      const detail =
        stderrLines.at(-1) ??
        lastOutcome ??
        `repo-sync push-safe exited with code ${result.exitCode ?? "unknown"}.`;
      return yield* new GitCommandError({
        operation: "GitManager.pushCurrentBranch",
        command: `python3 ${runnerPath} push-safe`,
        cwd: input.cwd,
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
        detail,
      });
    }

    if (/^(?:refused|blocked|error|failed)\b/i.test(lastOutcome)) {
      return yield* new GitCommandError({
        operation: "GitManager.pushCurrentBranch",
        command: `python3 ${runnerPath} push-safe`,
        cwd: input.cwd,
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
        detail: lastOutcome,
      });
    }

    if (/^(?:up[- ]to[- ]date|nothing to push|skipped)\b/i.test(lastOutcome)) {
      return {
        status: "skipped_up_to_date" as const,
        branch: currentBranch,
        upstreamBranch: `${configuredRemote}/${currentBranch}`,
        setUpstream: false,
      } satisfies GitVcsDriver.GitPushResult;
    }

    if (lastOutcome !== "" && !lastOutcome.toLowerCase().startsWith("pushed")) {
      return yield* new GitCommandError({
        operation: "GitManager.pushCurrentBranch",
        command: `python3 ${runnerPath} push-safe`,
        cwd: input.cwd,
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
        detail: `repo-sync push-safe did not confirm push: ${lastOutcome}`,
      });
    }

    if (lastOutcome !== "" && lastOutcome !== "pushed") {
      yield* Effect.logWarning("forkPushSafe.partial-fanout", {
        cwd: input.cwd,
        branch: currentBranch,
        remote: configuredRemote,
        outcome: lastOutcome,
      });
    }

    return {
      status: "pushed" as const,
      branch: currentBranch,
      upstreamBranch: `${configuredRemote}/${currentBranch}`,
      setUpstream: false,
    } satisfies GitVcsDriver.GitPushResult;
  },
);
