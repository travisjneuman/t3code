/**
 * Fork add-on(retired-models): matches retired model slugs against their
 * configured successor models, extracted from `packages/shared/src/model.ts`.
 */
export interface ForkSelectableModelOptionFields {
  supersedes?: ReadonlyArray<string> | undefined;
}

export function findSuccessorModelSlug<
  TOption extends { readonly slug: string } & ForkSelectableModelOptionFields,
>(options: ReadonlyArray<TOption>, trimmed: string): string | undefined {
  return options.find((option) => option.supersedes?.includes(trimmed))?.slug;
}
