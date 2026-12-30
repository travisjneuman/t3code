// oxlint-disable effecttsgo/global-timers -- The wake debounce runs in an atom subscription, outside an Effect runtime.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./runtime.ts";

export interface VcsStatusRevalidationTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  // Fork add-on(serve-efficiency)
  readonly workspaceMutationId?: string | null;
}

// Fork add-on(serve-efficiency)
const DEFAULT_WAKE_COOLDOWN_MS = 25_000;
const MAX_COOLDOWN_ENTRIES = 512;

/**
 * One atom per checkout, so controls showing it share one cadence. Refreshes on
 * `subscribeWake` (debounced) and whenever `connected`, if given, is true on
 * mount or turns true. Listening ends with the last subscriber.
 */
export function createVcsStatusRevalidationAtomFamily<
  R,
  TInput extends { readonly cwd: string } = { readonly cwd: string },
>(input: {
  readonly refreshStatus: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: TInput },
    R,
    unknown
  >;
  readonly makeInput?: (cwd: string) => TInput;
  readonly connected?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly subscribeWake?: (wake: () => void) => () => void;
  readonly wakeDebounceMs?: number;
  // Fork add-on(serve-efficiency)
  readonly wakeCooldownMs?: number;
  readonly onRefreshed?: (result: AtomCommandResult<R, unknown>) => void;
}) {
  // Fork add-on(serve-efficiency)
  const wakeCooldownMs = input.wakeCooldownMs ?? DEFAULT_WAKE_COOLDOWN_MS;
  const lastRefreshedAtByKey = new Map<string, number>();
  const lastMutationIdByKey = new Map<string, string | null>();
  const recordRefresh = (key: string, workspaceMutationId?: string | null) => {
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime.
    const now = Date.now();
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
  };

  const family = Atom.family((target: VcsStatusRevalidationTarget) => {
    const { environmentId, cwd, workspaceMutationId } = target;
    const key = `${environmentId}:${cwd}`;

    const refresh = async (registry: AtomRegistry.AtomRegistry) => {
      // Fork add-on(serve-efficiency)
      recordRefresh(key, workspaceMutationId);
      const refreshInput = (input.makeInput?.(cwd) ?? { cwd }) as TInput;
      const result = await runAtomCommand(
        registry,
        input.refreshStatus,
        { environmentId, input: refreshInput },
        { reportFailure: false },
      );
      input.onRefreshed?.(result);
    };

    const wakeAtom = Atom.make((get) => {
      const subscribeWake = input.subscribeWake;
      if (subscribeWake === undefined) return;
      const registry = get.registry;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unsubscribe = subscribeWake(() => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          // Fork add-on(serve-efficiency)
          const lastRefreshedAt = lastRefreshedAtByKey.get(key);
          const mutationChanged =
            workspaceMutationId !== undefined &&
            lastMutationIdByKey.get(key) !== workspaceMutationId;
          // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime.
          const now = Date.now();
          if (
            !mutationChanged &&
            lastRefreshedAt !== undefined &&
            now - lastRefreshedAt < wakeCooldownMs
          ) {
            return;
          }
          void refresh(registry);
        }, input.wakeDebounceMs ?? 0);
      });
      get.addFinalizer(() => {
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe();
      });
    }).pipe(Atom.withLabel(`vcs-status-revalidation:wake:${key}`));

    return Atom.make((get) => {
      get(wakeAtom);
      // Fork add-on(serve-efficiency)
      const previousMutationId = lastMutationIdByKey.get(key);
      const mutationChanged =
        workspaceMutationId !== undefined &&
        previousMutationId !== undefined &&
        previousMutationId !== workspaceMutationId;
      if (workspaceMutationId !== undefined && previousMutationId === undefined) {
        lastMutationIdByKey.set(key, workspaceMutationId);
      }
      const connected = input.connected;
      // Rebuilds only when the connection flag flips, so each reconnect refreshes once.
      if ((connected !== undefined && get(connected(environmentId))) || mutationChanged) {
        void refresh(get.registry);
      }
    }).pipe(Atom.withLabel(`vcs-status-revalidation:${key}`));
  });
  const idle = Atom.make<void>(undefined).pipe(Atom.withLabel("vcs-status-revalidation:idle"));
  return (target: VcsStatusRevalidationTarget | null): Atom.Atom<void> =>
    target === null
      ? idle
      : family({
          environmentId: target.environmentId,
          cwd: target.cwd,
          ...(target.workspaceMutationId === undefined
            ? {}
            : { workspaceMutationId: target.workspaceMutationId }),
        });
}
