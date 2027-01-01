/**
 * Zero-conflict desktop main fork i18n catalog overlay loader.
 * Merges fork-owned translation files from `./fork-translations/<locale>.json`
 * onto upstream desktop catalogs at runtime so upstream `translations/*.json`
 * files stay untouched. Fork add-on(core).
 */

const FORK_CATALOGS: Readonly<Record<string, () => Promise<{ readonly default: unknown }>>> = {
  de: () => import("./fork-translations/de.json", { with: { type: "json" } }),
  es: () => import("./fork-translations/es.json", { with: { type: "json" } }),
  fr: () => import("./fork-translations/fr.json", { with: { type: "json" } }),
  ja: () => import("./fork-translations/ja.json", { with: { type: "json" } }),
  ko: () => import("./fork-translations/ko.json", { with: { type: "json" } }),
  pl: () => import("./fork-translations/pl.json", { with: { type: "json" } }),
  "pt-BR": () => import("./fork-translations/pt-BR.json", { with: { type: "json" } }),
  ru: () => import("./fork-translations/ru.json", { with: { type: "json" } }),
  sv: () => import("./fork-translations/sv.json", { with: { type: "json" } }),
  zh: () => import("./fork-translations/zh.json", { with: { type: "json" } }),
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Loads the desktop fork translation overlay for `locale`, returning `{}` when absent. */
export async function loadDesktopForkTranslations(
  locale: string,
): Promise<Record<string, unknown>> {
  const loader = FORK_CATALOGS[locale];
  if (!loader) return {};
  try {
    const loaded = await loader();
    return isPlainRecord(loaded.default) ? loaded.default : {};
  } catch {
    return {};
  }
}

/** Merges the desktop fork overlay catalog for `locale` onto an upstream translation catalog. */
export async function mergeDesktopForkTranslations(
  upstream: unknown,
  locale: string,
): Promise<unknown> {
  const forkCatalog = await loadDesktopForkTranslations(locale);
  const baseCatalog = isPlainRecord(upstream) ? upstream : {};
  if (Object.keys(forkCatalog).length === 0) return baseCatalog;
  return { ...baseCatalog, ...forkCatalog };
}
