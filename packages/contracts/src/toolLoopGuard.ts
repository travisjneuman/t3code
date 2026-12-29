/**
 * Tool-loop guard: watches T3-managed delegated worker turns for verbatim
 * repeating tool cycles and either logs an advisory warning or interrupts
 * only that delegated turn. forkServerSettings.ts spreads the field groups
 * below. Fork add-on: tool-loop-guard.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ToolLoopGuardMode = Schema.Literals(["off", "advisory", "interrupt"]);
export type ToolLoopGuardMode = typeof ToolLoopGuardMode.Type;

/** Advisory by default so zero false-positive interruptions occur unless opted in. */
export const DEFAULT_TOOL_LOOP_GUARD_MODE: ToolLoopGuardMode = "advisory";

export const ToolLoopGuardSettingsFields = {
  toolLoopGuardMode: ToolLoopGuardMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TOOL_LOOP_GUARD_MODE)),
  ),
};

export const ToolLoopGuardSettingsPatchFields = {
  toolLoopGuardMode: Schema.optionalKey(ToolLoopGuardMode),
};
