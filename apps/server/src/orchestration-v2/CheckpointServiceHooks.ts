/**
 * Fork add-on(serve-efficiency): batched `git cat-file --batch-check` checkpoint ref lookups
 * to halve Git subprocess spawns across baseline and capture paths, extracted from
 * CheckpointService.ts to keep upstream diffs minimal.
 *
 * @module orchestration-v2/CheckpointServiceHooks
 */
import type {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
} from "@t3tools/contracts/baseSchemas";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export interface CheckpointServiceHooksDeps {
  readonly checkpointStore: CheckpointStore.CheckpointStore["Service"];
  readonly checkpointRefFor: (input: {
    readonly scopeId: CheckpointScopeId;
    readonly ordinalWithinScope: number;
  }) => Effect.Effect<CheckpointRef>;
  readonly refusedStartRefFor: (
    scopeId: CheckpointScopeId,
    turnOrdinal: number,
  ) => Effect.Effect<CheckpointRef>;
  readonly sizeLimitHits: Map<CheckpointScopeId, CheckpointId>;
}

export const make = Effect.fnUntraced(function* (deps: CheckpointServiceHooksDeps) {
  const { checkpointStore, checkpointRefFor, refusedStartRefFor, sizeLimitHits } = deps;
  const gitDriver = Option.getOrUndefined(yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver));

  const batchCheckCheckpointRefs = Effect.fnUntraced(function* (
    cwd: string,
    checkpointRefs: ReadonlyArray<CheckpointRef>,
  ) {
    if (
      gitDriver === undefined ||
      checkpointRefs.length < 2 ||
      checkpointRefs.some((ref) => /[\r\n]/.test(ref))
    ) {
      return Option.none<ReadonlyMap<CheckpointRef, boolean>>();
    }
    const result = yield* gitDriver
      .execute({
        operation: "CheckpointService.batchCheckCheckpointRefs",
        cwd,
        args: ["cat-file", "--batch-check=%(objecttype)"],
        stdin: checkpointRefs.map((ref) => `${ref}^{commit}\n`).join(""),
        env: { LC_ALL: "C" },
      })
      .pipe(Effect.option);
    if (Option.isNone(result) || result.value.stdoutTruncated) {
      return Option.none<ReadonlyMap<CheckpointRef, boolean>>();
    }
    const lines = result.value.stdout.split("\n");
    if (lines.length < checkpointRefs.length) {
      return Option.none<ReadonlyMap<CheckpointRef, boolean>>();
    }
    const found = new Map<CheckpointRef, boolean>();
    for (let index = 0; index < checkpointRefs.length; index += 1) {
      const ref = checkpointRefs[index];
      if (ref !== undefined) {
        found.set(ref, lines[index]?.trim() === "commit");
      }
    }
    return Option.some<ReadonlyMap<CheckpointRef, boolean>>(found);
  });

  /**
   * Check target and optional source checkpoint refs in one `git cat-file --batch-check`,
   * copying from source when target is missing and source is not known to be absent.
   * Returns `true` when the baseline ref already exists or was copied.
   */
  const hasOrCopyBaseline = Effect.fnUntraced(function* (
    input: {
      readonly scope: { readonly id: CheckpointScopeId; readonly cwd: string };
      readonly sourceOrdinalWithinScope?: number | undefined;
    },
    checkpointRef: CheckpointRef,
    copyBudget: Duration.Input,
  ) {
    const sourceCheckpointRef =
      input.sourceOrdinalWithinScope === undefined
        ? undefined
        : yield* checkpointRefFor({
            scopeId: input.scope.id,
            ordinalWithinScope: input.sourceOrdinalWithinScope,
          });
    const batched =
      sourceCheckpointRef === undefined
        ? Option.none<ReadonlyMap<CheckpointRef, boolean>>()
        : yield* batchCheckCheckpointRefs(input.scope.cwd, [checkpointRef, sourceCheckpointRef]);
    const exists = Option.isSome(batched)
      ? batched.value.get(checkpointRef) === true
      : yield* checkpointStore.hasCheckpointRef({
          cwd: input.scope.cwd,
          checkpointRef,
        });
    if (exists) return true;
    const sourceKnownMissing =
      Option.isSome(batched) &&
      sourceCheckpointRef !== undefined &&
      batched.value.get(sourceCheckpointRef) === false;
    if (sourceCheckpointRef === undefined || sourceKnownMissing) return false;
    return yield* checkpointStore
      .copyCheckpointRef({
        cwd: input.scope.cwd,
        fromCheckpointRef: sourceCheckpointRef,
        toCheckpointRef: checkpointRef,
      })
      .pipe(
        Effect.timeout(copyBudget),
        Effect.orElseSucceed(() => false),
      );
  });

  /** Batch previous and refused-start ref checks for a non-ready capture. */
  const noteMissingStartIfRefused = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly scopeId: CheckpointScopeId;
    readonly ordinalWithinScope: number;
    readonly checkpointId: CheckpointId;
    readonly previousCheckpointRef: CheckpointRef;
    readonly noteRefusedStart: Effect.Effect<void>;
  }) {
    const refusedRef = yield* refusedStartRefFor(input.scopeId, input.ordinalWithinScope);
    const batched = yield* batchCheckCheckpointRefs(input.cwd, [
      input.previousCheckpointRef,
      refusedRef,
    ]);
    if (Option.isSome(batched)) {
      if (
        batched.value.get(input.previousCheckpointRef) === false &&
        batched.value.get(refusedRef) === true
      ) {
        sizeLimitHits.set(input.scopeId, input.checkpointId);
      }
      return;
    }
    const startSaved = yield* checkpointStore
      .hasCheckpointRef({
        cwd: input.cwd,
        checkpointRef: input.previousCheckpointRef,
      })
      .pipe(Effect.orElseSucceed(() => true));
    if (!startSaved) yield* input.noteRefusedStart;
  });

  /** Batch previous and refused-start ref checks when capture returned no range. */
  const checkPreviousCheckpointExists = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly scopeId: CheckpointScopeId;
    readonly ordinalWithinScope: number;
    readonly checkpointId: CheckpointId;
    readonly previousCheckpointRef: CheckpointRef;
    readonly range: CheckpointStore.CheckpointRange | null | undefined;
    readonly noteRefusedStart: Effect.Effect<void>;
  }) {
    if (input.range !== undefined) {
      const exists = input.range !== null;
      if (!exists) yield* input.noteRefusedStart;
      return exists;
    }
    const refusedRef = yield* refusedStartRefFor(input.scopeId, input.ordinalWithinScope);
    const batched = yield* batchCheckCheckpointRefs(input.cwd, [
      input.previousCheckpointRef,
      refusedRef,
    ]);
    if (Option.isSome(batched)) {
      const exists = batched.value.get(input.previousCheckpointRef) === true;
      if (!exists && batched.value.get(refusedRef) === true) {
        sizeLimitHits.set(input.scopeId, input.checkpointId);
      }
      return exists;
    }
    const exists = yield* checkpointStore
      .hasCheckpointRef({
        cwd: input.cwd,
        checkpointRef: input.previousCheckpointRef,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("orchestration V2 previous checkpoint ref lookup failed", {
            scopeId: input.scopeId,
            checkpointRef: input.previousCheckpointRef,
            cause: String(cause),
          }).pipe(Effect.as(false)),
        ),
      );
    if (!exists) yield* input.noteRefusedStart;
    return exists;
  });

  /** Batch baseline and refused-start ref checks in `captureRepository`. */
  const checkRepositoryBaselineAndRefused = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly scopeId: CheckpointScopeId;
    readonly ordinalWithinScope: number;
    readonly baselineRef: CheckpointRef;
    readonly shouldBatch: boolean;
  }) {
    const refusedRef = yield* refusedStartRefFor(input.scopeId, input.ordinalWithinScope);
    const batched = input.shouldBatch
      ? yield* batchCheckCheckpointRefs(input.cwd, [input.baselineRef, refusedRef])
      : Option.none<ReadonlyMap<CheckpointRef, boolean>>();
    const baselineExists = Option.isSome(batched)
      ? batched.value.get(input.baselineRef) === true
      : yield* checkpointStore
          .hasCheckpointRef({ cwd: input.cwd, checkpointRef: input.baselineRef })
          .pipe(Effect.orElseSucceed(() => false));
    const isRefusedStart: Effect.Effect<boolean> = Option.isSome(batched)
      ? Effect.succeed(batched.value.get(refusedRef) === true)
      : checkpointStore
          .hasCheckpointRef({ cwd: input.cwd, checkpointRef: refusedRef })
          .pipe(Effect.orElseSucceed(() => true));
    return { baselineExists, isRefusedStart };
  });

  /** Resolve previous-checkpoint existence and refused-start notes for both ready and non-ready captures. */
  const resolveCapturePrevious = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly scopeId: CheckpointScopeId;
    readonly ordinalWithinScope: number;
    readonly checkpointId: CheckpointId;
    readonly previousCheckpointRef: CheckpointRef;
    readonly captured: {
      readonly status: "ready" | "missing" | "error";
      readonly range?: CheckpointStore.CheckpointRange | null | undefined;
    };
    readonly noteRefusedStart: Effect.Effect<void>;
  }) {
    if (input.captured.status !== "ready") {
      yield* noteMissingStartIfRefused({
        cwd: input.cwd,
        scopeId: input.scopeId,
        ordinalWithinScope: input.ordinalWithinScope,
        checkpointId: input.checkpointId,
        previousCheckpointRef: input.previousCheckpointRef,
        noteRefusedStart: input.noteRefusedStart,
      });
      return false;
    }
    return yield* checkPreviousCheckpointExists({
      cwd: input.cwd,
      scopeId: input.scopeId,
      ordinalWithinScope: input.ordinalWithinScope,
      checkpointId: input.checkpointId,
      previousCheckpointRef: input.previousCheckpointRef,
      range: input.captured.range,
      noteRefusedStart: input.noteRefusedStart,
    });
  });

  /** Resolve repository start state, batching baseline and refused-start ref checks when needed. */
  const resolveRepositoryStart = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly scopeId: CheckpointScopeId;
    readonly ordinalWithinScope: number;
    readonly baselineRef: CheckpointRef;
    readonly baselineRecorded: boolean;
    readonly wasOversized: boolean;
    readonly cleanHead: string | null;
    readonly cleanAtStart: string | null;
    readonly known: { readonly seenAt: number } | undefined;
    readonly unchanged: {
      readonly changed: false;
      readonly cleanHead: string | null;
      readonly unknownStart: boolean;
    };
  }) {
    const { baselineExists, isRefusedStart } = yield* checkRepositoryBaselineAndRefused({
      cwd: input.cwd,
      scopeId: input.scopeId,
      ordinalWithinScope: input.ordinalWithinScope,
      baselineRef: input.baselineRef,
      shouldBatch:
        input.cleanHead !== null &&
        !input.wasOversized &&
        !(input.baselineRecorded && input.cleanAtStart === null) &&
        !(input.known !== undefined && input.cleanAtStart !== null),
    });
    let unknownStart =
      input.wasOversized ||
      (input.baselineRecorded && !baselineExists && input.cleanAtStart === null);
    if (!baselineExists) {
      if (input.known !== undefined && input.cleanAtStart !== null) {
        yield* checkpointStore
          .captureHeadCheckpoint({
            cwd: input.cwd,
            checkpointRef: input.baselineRef,
            head: input.cleanAtStart,
            seenAt: input.known.seenAt,
          })
          .pipe(Effect.ignore);
      } else if (input.cleanHead !== null && !unknownStart) {
        unknownStart = yield* isRefusedStart;
        if (!unknownStart) return input.unchanged;
      }
    }
    return { changed: true as const, cleanHead: input.cleanHead, unknownStart };
  });

  return {
    hasOrCopyBaseline,
    noteMissingStartIfRefused,
    checkPreviousCheckpointExists,
    checkRepositoryBaselineAndRefused,
    resolveCapturePrevious,
    resolveRepositoryStart,
  };
});
