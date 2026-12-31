/**
 * Fork add-on(codex-hidden-models): propagates `codexSettings.showHiddenModels` via an
 * Effect `Context.Reference` so `model/list` requests include hidden Codex models.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const CodexIncludeHiddenModels = Context.Reference<boolean>(
  "t3/provider/CodexProvider/CodexIncludeHiddenModels",
  { defaultValue: () => false },
);

export const provideCodexHiddenModels =
  (showHiddenModels: boolean | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    showHiddenModels === true
      ? Effect.provideService(effect, CodexIncludeHiddenModels, true)
      : effect;

export const modelListParams = Effect.fnUntraced(function* (cursor: string | null | undefined) {
  const includeHidden = yield* CodexIncludeHiddenModels;
  return { ...(cursor ? { cursor } : {}), ...(includeHidden ? { includeHidden } : {}) };
});
