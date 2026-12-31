// Fork-owned: centralized fork identity, repository, and push-safe owner configuration.

export const DEFAULT_FORK_REPOSITORY = "travisjneuman/t3code";
export const DEFAULT_FORK_OWNER = "travisjneuman";
export const FORK_REPOSITORY_ENV = "T3CODE_FORK_REPOSITORY";
export const PUSH_SAFE_OWNERS_ENV = "T3CODE_PUSH_SAFE_OWNERS";

const RELEASE_REPOSITORY_ENV = "T3CODE_RELEASE_REPOSITORY";

/**
 * Resolves the active fork GitHub `owner/name` repository from environment overrides
 * (`T3CODE_FORK_REPOSITORY`, then `T3CODE_RELEASE_REPOSITORY`), falling back to
 * `DEFAULT_FORK_REPOSITORY`.
 */
export function resolveForkRepository(env?: Readonly<Record<string, string | undefined>>): string {
  const forkRepository = env?.[FORK_REPOSITORY_ENV]?.trim();
  if (forkRepository) return forkRepository;
  const releaseRepository = env?.[RELEASE_REPOSITORY_ENV]?.trim();
  if (releaseRepository) return releaseRepository;
  return DEFAULT_FORK_REPOSITORY;
}

/**
 * Resolves the comma-separated GitHub owner handles allowed for `push-safe` operations
 * from `T3CODE_PUSH_SAFE_OWNERS`, falling back to `[DEFAULT_FORK_OWNER]`.
 */
export function resolveAllowedPushOwners(
  env?: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> {
  const raw = env?.[PUSH_SAFE_OWNERS_ENV];
  if (raw !== undefined) {
    const seen = new Set<string>();
    const owners: string[] = [];
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      owners.push(trimmed);
    }
    if (owners.length > 0) {
      return owners;
    }
  }
  return [DEFAULT_FORK_OWNER];
}
