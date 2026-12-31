/**
 * Fork add-on(serve-efficiency): paused Git operation guards and stray half-imported
 * handoff worktree tracking/cleanup, extracted from HandoffGit.ts to keep upstream diffs minimal.
 *
 * @module peer/handoff/HandoffGitHooks
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { linkedAdminDir } from "../../vcs/worktreeRemoval.ts";

/** Marker written in a half-imported worktree's Git admin dir until the thread is saved. */
export const HANDOFF_ID_MARK = "t3-handoff-id";

/** Git admin dir entries indicating an unfinished in-progress operation. */
const PAUSED_GIT_OPERATIONS: ReadonlyArray<readonly [string, string]> = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_LOG", "bisect"],
  ["sequencer", "cherry-pick or revert"],
  ["MERGE_HEAD", "merge"],
  ["MERGE_AUTOSTASH", "merge"],
];

export type CleanupStrayWorktrees = (input: {
  readonly repoRoot: string;
  readonly handoffId: string;
  readonly isWorktreeInUse: (worktreePath: string) => Effect.Effect<boolean>;
}) => Effect.Effect<void>;

export type WithHandoffGitHooks<Base> = Base extends {
  readonly apply: (
    input: infer ApplyInput,
  ) => Effect.Effect<infer ApplyResult, infer ApplyError, infer ApplyEnv>;
}
  ? Omit<Base, "apply"> & {
      readonly apply: (
        input: ApplyInput,
      ) => Effect.Effect<
        ApplyResult & { readonly commit?: Effect.Effect<void> },
        ApplyError,
        ApplyEnv
      >;
      readonly cleanupStrayWorktrees: CleanupStrayWorktrees;
    }
  : never;

export interface HandoffGitHooksDeps<E> {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly repoLocks: {
    readonly withLock: <A, Err, R>(
      key: string,
      effect: Effect.Effect<A, Err, R>,
    ) => Effect.Effect<A, Err, R>;
  };
  readonly hostPlatform: NodeJS.Platform;
  readonly git: (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: { readonly env?: NodeJS.ProcessEnv },
  ) => Effect.Effect<unknown, E>;
  readonly outPath: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, E>;
  readonly readConfiguredHookDisables: (
    cwd: string,
  ) => Effect.Effect<ReadonlyArray<readonly [string, string]>, E>;
  readonly withGitConfigs: (
    baseEnv: NodeJS.ProcessEnv,
    entries: ReadonlyArray<readonly [string, string]>,
    platform: NodeJS.Platform,
  ) => NodeJS.ProcessEnv;
  readonly noHooksArgs: ReadonlyArray<string>;
  readonly hookEventDisables: ReadonlyArray<readonly [string, string]>;
  readonly makeStepError: (input: {
    readonly step: string;
    readonly detail?: string | undefined;
    readonly cause?: unknown;
  }) => E;
}

export const make = <E>(deps: HandoffGitHooksDeps<E>) => {
  const {
    fileSystem,
    path,
    repoLocks,
    hostPlatform,
    git,
    outPath,
    readConfiguredHookDisables,
    withGitConfigs,
    noHooksArgs,
    hookEventDisables,
    makeStepError,
  } = deps;

  /** Inspect a checkout's Git admin directory for paused operations. */
  const detectPausedGitOperation = Effect.fn("HandoffGit.detectPausedGitOperation")(function* (
    gitDir: string,
  ) {
    const entries = yield* fileSystem
      .readDirectory(gitDir)
      .pipe(Effect.mapError((cause) => makeStepError({ step: "status", cause })));
    const names = new Set(entries);
    for (const [marker, operation] of PAUSED_GIT_OPERATIONS) {
      if (!names.has(marker)) continue;
      if (marker === "rebase-apply") {
        const isAm =
          (yield* fileSystem
            .exists(path.join(gitDir, "rebase-apply", "applying"))
            .pipe(Effect.orElseSucceed(() => false))) &&
          !(yield* fileSystem
            .exists(path.join(gitDir, "rebase-apply", "rebasing"))
            .pipe(Effect.orElseSucceed(() => false)));
        return isAm ? "git am" : operation;
      }
      return operation;
    }
    return null;
  });

  /** Refuse clean/resolved paused merges or other paused operations during handoff. */
  const pausedOperationError = (pausedOperation: string): Effect.Effect<never, E> =>
    Effect.fail(
      makeStepError({
        step: "status",
        detail: `Finish or abort the in-progress ${pausedOperation}, then move again.`,
      }),
    );

  /** Leave subagent checkouts with a paused Git operation behind rather than failing the move. */
  const detectPausedExtraLeft = (gitDir: string) =>
    detectPausedGitOperation(gitDir).pipe(
      Effect.map((pausedOperation) =>
        pausedOperation === null ? null : `It has an in-progress ${pausedOperation}.`,
      ),
    );

  /** Refuse packing the thread checkout while a non-merge Git operation is paused. */
  const checkMainPausedOperation = Effect.fnUntraced(function* (gitDir: string) {
    const pausedOperation = yield* detectPausedGitOperation(gitDir);
    if (pausedOperation !== null && pausedOperation !== "merge") {
      return yield* pausedOperationError(pausedOperation);
    }
    return pausedOperation;
  });

  const pendingAdminDirs = new Map<string, string>();

  /**
   * Enforce paused Git operation rules during snapshot creation while preserving exact
   * precedence: extra checkouts always fail with their left-behind reason; main checkouts
   * fail immediately on non-merge paused operations, allow merge-conflict errors to win for
   * conflicted merges, and fail on clean/resolved paused merges.
   */
  const checkPausedOperation = Effect.fnUntraced(function* (
    indexPath: string,
    extra: boolean | undefined,
    hasUnmerged: boolean,
  ) {
    const gitDir = path.dirname(indexPath);
    const pausedOperation = yield* detectPausedGitOperation(gitDir);
    if (pausedOperation === null) return;
    if (extra === true) {
      return yield* Effect.fail(
        makeStepError({
          step: "status",
          detail: `It has an in-progress ${pausedOperation}.`,
        }),
      );
    }
    if (pausedOperation === "merge" && hasUnmerged) return;
    return yield* pausedOperationError(pausedOperation);
  });

  /** Mark a newly added worktree's Git admin dir with handoffId until the imported thread is saved. */
  const markHandoffWorktree = Effect.fnUntraced(function* (
    worktreePath: string,
    handoffId: string,
  ) {
    if (handoffId === "") return null;
    pendingAdminDirs.delete(handoffId);
    const adminDir = Option.getOrNull(
      yield* linkedAdminDir(worktreePath).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    if (adminDir === null) return null;
    yield* fileSystem
      .writeFileString(path.join(adminDir, HANDOFF_ID_MARK), handoffId)
      .pipe(Effect.mapError((cause) => makeStepError({ step: "worktree", cause })));
    pendingAdminDirs.set(handoffId, adminDir);
    return adminDir;
  });

  /** Clear the temporary handoffId marker once the imported thread is saved. */
  const clearHandoffMark = (createdAdminDir: string | null): Effect.Effect<void> =>
    createdAdminDir === null
      ? Effect.void
      : fileSystem
          .remove(path.join(createdAdminDir, HANDOFF_ID_MARK), { force: true })
          .pipe(Effect.ignore);

  const takeHandoffCommit = (handoffId: string): Effect.Effect<void> => {
    const adminDir = pendingAdminDirs.get(handoffId) ?? null;
    pendingAdminDirs.delete(handoffId);
    return clearHandoffMark(adminDir);
  };

  /** Attach fork `commit` lifecycle on `apply` and expose `cleanupStrayWorktrees`. */
  const wrapService = <
    CanPack,
    Pack,
    ApplyInput extends { readonly handoffId: string },
    ApplyResult extends object,
    ApplyError,
    ApplyEnv,
  >(service: {
    readonly canPack: CanPack;
    readonly pack: Pack;
    readonly apply: (input: ApplyInput) => Effect.Effect<ApplyResult, ApplyError, ApplyEnv>;
  }) => ({
    canPack: service.canPack,
    pack: service.pack,
    apply: (input: ApplyInput) =>
      service.apply(input).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            pendingAdminDirs.delete(input.handoffId);
          }),
        ),
        Effect.map((result) => ({
          ...result,
          commit: takeHandoffCommit(input.handoffId),
        })),
      ),
    cleanupStrayWorktrees,
  });

  /** Remove any half-imported worktree tagged with this exact handoffId when no saved thread uses it. */
  const cleanupStrayWorktrees: CleanupStrayWorktrees = Effect.fn(
    "HandoffGit.cleanupStrayWorktrees",
  )(function* (input) {
    if (input.handoffId === "") return;
    yield* Effect.gen(function* () {
      const repoRoot = yield* outPath(input.repoRoot, ["rev-parse", "--show-toplevel"]);
      const resolvedCommonDir = yield* outPath(repoRoot, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      const repoReal = yield* fileSystem
        .realPath(repoRoot)
        .pipe(Effect.orElseSucceed(() => path.resolve(repoRoot)));
      yield* repoLocks.withLock(
        resolvedCommonDir,
        Effect.gen(function* () {
          const worktreesAdminRoot = path.join(resolvedCommonDir, "worktrees");
          const entries = yield* fileSystem
            .readDirectory(worktreesAdminRoot)
            .pipe(Effect.orElseSucceed(() => [] as Array<string>));
          if (entries.length === 0) return;
          let cachedNoHooksEnv: NodeJS.ProcessEnv | null = null;
          const getNoHooksEnv = Effect.gen(function* () {
            if (cachedNoHooksEnv !== null) return cachedNoHooksEnv;
            const hookDisables = yield* readConfiguredHookDisables(repoRoot);
            cachedNoHooksEnv = withGitConfigs(
              {},
              [
                ["core.hooksPath", "/dev/null"],
                ...hookEventDisables,
                ...hookDisables,
                ["submodule.recurse", "false"],
              ],
              hostPlatform,
            );
            return cachedNoHooksEnv;
          });
          for (const entry of entries) {
            const adminDir = path.join(worktreesAdminRoot, entry);
            const mark = yield* fileSystem
              .readFileString(path.join(adminDir, HANDOFF_ID_MARK))
              .pipe(Effect.orElseSucceed(() => null));
            if (mark === null || mark.trim() !== input.handoffId) continue;
            const gitdirText = yield* fileSystem
              .readFileString(path.join(adminDir, "gitdir"))
              .pipe(Effect.orElseSucceed(() => null));
            if (gitdirText === null) continue;
            const gitFile = path.resolve(adminDir, gitdirText.trim());
            if (path.basename(gitFile) !== ".git") continue;
            const wtPath = path.dirname(gitFile);
            const wtReal = yield* fileSystem
              .realPath(wtPath)
              .pipe(Effect.orElseSucceed(() => path.resolve(wtPath)));
            if (wtReal === repoReal) continue;
            if (yield* input.isWorktreeInUse(wtPath)) continue;
            const existsOnDisk = yield* fileSystem
              .exists(wtPath)
              .pipe(Effect.orElseSucceed(() => true));
            if (!existsOnDisk) {
              yield* fileSystem
                .remove(adminDir, { recursive: true, force: true })
                .pipe(Effect.ignore);
              continue;
            }
            const backlink = Option.getOrNull(
              yield* linkedAdminDir(wtPath).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              ),
            );
            if (backlink === null) continue;
            const [backlinkReal, adminReal] = yield* Effect.all([
              fileSystem
                .realPath(backlink)
                .pipe(Effect.orElseSucceed(() => path.resolve(backlink))),
              fileSystem
                .realPath(adminDir)
                .pipe(Effect.orElseSucceed(() => path.resolve(adminDir))),
            ]);
            if (backlinkReal !== adminReal) continue;
            const env = yield* getNoHooksEnv;
            yield* git(repoRoot, [...noHooksArgs, "worktree", "remove", "--force", wtPath], {
              env,
            }).pipe(Effect.ignore);
          }
        }),
      );
    }).pipe(Effect.ignore);
  });

  return {
    detectPausedGitOperation,
    pausedOperationError,
    detectPausedExtraLeft,
    checkMainPausedOperation,
    checkPausedOperation,
    markHandoffWorktree,
    clearHandoffMark,
    cleanupStrayWorktrees,
    wrapService,
  };
};
