/**
 * Fork add-on(serve-efficiency): wake cooldown and workspace-mutation change
 * tracking for VCS status revalidation, extracted from
 * `packages/client-runtime/src/state/vcsStatusRevalidation.ts`.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const DEFAULT_WAKE_COOLDOWN_MS = 25_000;
const MAX_COOLDOWN_ENTRIES = 512;

export interface VcsRevalidationForkTarget {
  readonly workspaceMutationId?: string | null;
}

export interface VcsRevalidationForkOptions {
  readonly wakeCooldownMs?: number;
}

export function normalizeRevalidationTarget<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
  } & VcsRevalidationForkTarget,
>(
  target: T,
): { readonly environmentId: EnvironmentId; readonly cwd: string } & VcsRevalidationForkTarget {
  return {
    environmentId: target.environmentId,
    cwd: target.cwd,
    ...(target.workspaceMutationId === undefined
      ? {}
      : { workspaceMutationId: target.workspaceMutationId }),
  };
}

export function createVcsRevalidationCooldown(options: VcsRevalidationForkOptions) {
  const wakeCooldownMs = options.wakeCooldownMs ?? DEFAULT_WAKE_COOLDOWN_MS;
  const lastRefreshedAtByKey = new Map<string, number>();
  const lastMutationIdByKey = new Map<string, string | null>();

  return {
    recordRefresh(key: string, workspaceMutationId?: string | null) {
      const now = performance.now();
      lastRefreshedAtByKey.delete(key);
      lastRefreshedAtByKey.set(key, now);
      if (lastRefreshedAtByKey.size > MAX_COOLDOWN_ENTRIES) {
        const oldestKey = lastRefreshedAtByKey.keys().next().value;
        if (oldestKey !== undefined) {
          lastRefreshedAtByKey.delete(oldestKey);
          lastMutationIdByKey.delete(oldestKey);
        }
      }
      if (workspaceMutationId !== undefined) {
        lastMutationIdByKey.set(key, workspaceMutationId);
      }
    },

    shouldSkipWakeRefresh(key: string, workspaceMutationId?: string | null): boolean {
      const lastRefreshedAt = lastRefreshedAtByKey.get(key);
      const mutationChanged =
        workspaceMutationId !== undefined && lastMutationIdByKey.get(key) !== workspaceMutationId;
      const now = performance.now();
      return (
        !mutationChanged && lastRefreshedAt !== undefined && now - lastRefreshedAt < wakeCooldownMs
      );
    },

    observeMutationChange(key: string, workspaceMutationId?: string | null): boolean {
      const previousMutationId = lastMutationIdByKey.get(key);
      const mutationChanged =
        workspaceMutationId !== undefined &&
        previousMutationId !== undefined &&
        previousMutationId !== workspaceMutationId;
      if (workspaceMutationId !== undefined && previousMutationId === undefined) {
        lastMutationIdByKey.set(key, workspaceMutationId);
      }
      return mutationChanged;
    },
  };
}
