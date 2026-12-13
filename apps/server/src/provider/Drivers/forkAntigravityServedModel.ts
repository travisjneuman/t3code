/**
 * Fork add-on: Antigravity serving variants count as their model.
 * Antigravity names some generations by an undocumented `-s` serving variant, such as
 * `gemini-4-neon-s`, that keeps the chosen model's ID and label. Read as its own model, it splits
 * Usage into two rows, and the clash leaves records named only by ID as `antigravity-model-<id>`.
 */

export const antigravityServedModel = (model: string): string =>
  model.replace(/^(gemini-.+)-s$/, "$1");

/**
 * Model names to learn per Antigravity model ID. Cached databases keep names read before this
 * add-on, and their stored `null` (two names for one ID) may only mark a variant clash, so the
 * names are relearned from the database's concretely named records instead.
 */
export function* antigravityLearnedModels(data: {
  readonly models: ReadonlyMap<number, string | null>;
  readonly candidates: ReadonlyArray<{
    readonly record: { readonly model: string };
    readonly modelId: number;
    readonly modelQuality: number;
  }>;
}): Generator<readonly [number, string]> {
  for (const [id, model] of data.models) {
    if (model !== null) yield [id, antigravityServedModel(model)];
  }
  for (const candidate of data.candidates) {
    if (candidate.modelQuality === 4 && candidate.modelId > 0) {
      yield [candidate.modelId, antigravityServedModel(candidate.record.model)];
    }
  }
}
