/**
 * Zero-conflict fork i18n catalog overlay loader.
 * Merges fork-owned translation files from `./fork-translations/<locale>.json`
 * onto upstream translation catalogs at runtime so upstream `translations/*.json`
 * files stay untouched. Fork add-on(core).
 */

type ForkCatalogModule = {
  readonly default?: unknown;
};

const forkTranslationLoaders = import.meta.glob<ForkCatalogModule>("./fork-translations/*.json");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Dynamically loads the fork translation overlay for `locale`, returning `{}` when absent. */
export async function loadForkTranslations(locale: string): Promise<Record<string, unknown>> {
  const loader = forkTranslationLoaders[`./fork-translations/${locale}.json`];
  if (!loader) return {};
  try {
    const loaded = await loader();
    return isPlainRecord(loaded.default) ? loaded.default : {};
  } catch {
    return {};
  }
}

/** Merges the fork overlay catalog for `locale` onto an upstream translation catalog. */
export async function mergeForkTranslations(upstream: unknown, locale: string): Promise<unknown> {
  const forkCatalog = await loadForkTranslations(locale);
  const baseCatalog = isPlainRecord(upstream) ? upstream : {};
  if (Object.keys(forkCatalog).length === 0) return baseCatalog;
  return { ...baseCatalog, ...forkCatalog };
}
