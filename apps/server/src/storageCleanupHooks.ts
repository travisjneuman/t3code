/**
 * Fork add-on(serve-efficiency): checkpoint ref cleanup filter including per-request
 * `ordinal/pre-rewind-*` safety refs, extracted from storageCleanup.ts.
 */
export const isCleanableCheckpointRef = (
  ref: string,
  prefixes: ReadonlySet<string>,
  scopeIdByPrefix: ReadonlyMap<string, unknown>,
): boolean => {
  const ordinalStart = ref.lastIndexOf("/") + 1;
  const prefix = ref.slice(0, ordinalStart);
  const leaf = ref.slice(ordinalStart);
  return (
    prefixes.has(prefix) &&
    (/^(0|[1-9]\d*)$/.test(leaf) ||
      (scopeIdByPrefix.has(prefix) &&
        (/^[1-9]\d*-(?:refused-)?start$/.test(leaf) || /^pre-rewind-[0-9A-Za-z_-]+$/.test(leaf))))
  );
};
