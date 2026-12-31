/**
 * Fork add-on(serve-efficiency): idle thread page prefetch scope filtering,
 * extracted from `packages/client-runtime/src/state/idleThreadPages.ts`.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentThreadShell } from "./models.ts";

export type IdleThreadPrefetchFields = Pick<EnvironmentThreadShell, "lastVisitedAt" | "opens">;

export interface IdleThreadPrefetchScope {
  readonly primaryEnvironmentId?: EnvironmentId | null;
  readonly isVisited?: (ref: ScopedThreadRef) => boolean;
}

export interface IdleThreadPageSaverScopeOptions {
  readonly primaryEnvironmentIdAtom?: Atom.Atom<EnvironmentId | null>;
  readonly isVisited?: (ref: ScopedThreadRef) => boolean;
}

export function shouldPrefetchIdleThread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id"> & IdleThreadPrefetchFields,
  scope?: IdleThreadPrefetchScope,
): boolean {
  if (
    scope?.primaryEnvironmentId !== undefined &&
    scope.primaryEnvironmentId !== null &&
    thread.environmentId === scope.primaryEnvironmentId
  ) {
    return true;
  }
  if (scope?.isVisited?.({ environmentId: thread.environmentId, threadId: thread.id }) === true) {
    return true;
  }
  const hasVisitedWatermark =
    typeof thread.lastVisitedAt === "string" && thread.lastVisitedAt.length > 0;
  const hasOpenHistory =
    thread.opens !== undefined && thread.opens !== null && thread.opens.openedAt > 0;
  if (hasVisitedWatermark || hasOpenHistory) {
    return true;
  }
  if (
    scope?.primaryEnvironmentId == null &&
    thread.lastVisitedAt === undefined &&
    thread.opens === undefined
  ) {
    return true;
  }
  return false;
}

export function resolveIdleThreadPrefetchScope(
  registry: AtomRegistry.AtomRegistry,
  input: IdleThreadPageSaverScopeOptions,
): IdleThreadPrefetchScope | undefined {
  if (input.primaryEnvironmentIdAtom === undefined && input.isVisited === undefined) {
    return undefined;
  }
  return {
    ...(input.primaryEnvironmentIdAtom === undefined
      ? {}
      : { primaryEnvironmentId: registry.get(input.primaryEnvironmentIdAtom) }),
    ...(input.isVisited === undefined ? {} : { isVisited: input.isVisited }),
  };
}
