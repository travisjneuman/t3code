/**
 * Fork add-on(tool-loop-guard): schema for verbatim and semantic no-progress tool cycles
 * in delegated worker turns; spread by `forkServerSettings.ts`.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ToolLoopGuardMode = Schema.Literals(["off", "advisory", "interrupt"]);
export type ToolLoopGuardMode = typeof ToolLoopGuardMode.Type;

/** Advisory by default so zero false-positive interruptions occur unless opted in. */
export const DEFAULT_TOOL_LOOP_GUARD_MODE: ToolLoopGuardMode = "advisory";

export const ToolLoopIncidentKind = Schema.Literals(["verbatim_cycle", "semantic_no_progress"]);
export type ToolLoopIncidentKind = typeof ToolLoopIncidentKind.Type;

/** Consecutive zero-progress cycles with mutated arguments required before forcing a pivot. */
export const SEMANTIC_NO_PROGRESS_THRESHOLD = 3;

export const ToolLoopNoProgressTuple = Schema.Struct({
  diffStatHash: Schema.String,
  normalizedErrorSignature: Schema.String,
  touchedFiles: Schema.Array(Schema.String),
});
export type ToolLoopNoProgressTuple = typeof ToolLoopNoProgressTuple.Type;

export const ForcedStrategyPivotAdvisory = Schema.Struct({
  reasonCode: Schema.Literal("forced_strategy_pivot"),
  kind: ToolLoopIncidentKind,
  noProgressCycles: Schema.Int,
  mutatedArgumentCycles: Schema.Int,
  tuple: ToolLoopNoProgressTuple,
  tools: Schema.Array(Schema.String),
  message: Schema.String,
});
export type ForcedStrategyPivotAdvisory = typeof ForcedStrategyPivotAdvisory.Type;

export const ToolLoopGuardSettingsFields = {
  toolLoopGuardMode: ToolLoopGuardMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TOOL_LOOP_GUARD_MODE)),
  ),
};

export const ToolLoopGuardSettingsPatchFields = {
  toolLoopGuardMode: Schema.optionalKey(ToolLoopGuardMode),
};
