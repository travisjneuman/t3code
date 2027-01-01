/**
 * Fork helpers for providerIconUtils.ts (retired-models supersedes & brand-name qualifier regex).
 * Fork add-on: core (bridges retired-models and model-brand-names).
 */

export type ForkModelEsqueFields = {
  supersedes?: ReadonlyArray<string> | undefined;
};

/** Keeps bare-space brand names (such as "Grok 4.6") intact while stripping punctuation qualifiers. */
export function buildForkLeadingQualifierPattern(escapedQualifier: string): RegExp {
  return new RegExp(`^${escapedQualifier}\\s*[.:/-]\\s*`, "iu");
}
