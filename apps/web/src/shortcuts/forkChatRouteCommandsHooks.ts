/**
 * Fork helpers for chatRouteCommands.ts (default-project and no-project-start new-thread routing).
 * Fork add-on: core (bridges default-project and no-project-start).
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { startInDefaultProject } from "../default-project/defaultProject";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";

interface ForkNewThreadProjectGroup {
  readonly projectKey: string;
  readonly archived: boolean;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
}

interface ForkScratchActions {
  readonly scratchEnvironmentId: (fallback: EnvironmentId | null) => EnvironmentId | null;
  readonly startScratchThread: (environmentId: EnvironmentId) => unknown;
}

/**
 * Builds the `chat.new` fork handler that prefers the chosen default project, then falls back to
 * No-project scratch creation before upstream scoped-project resolution.
 */
export function createForkChatNewThreadHandler(
  claim: (event: KeyboardEvent) => void,
  handleNewThread: (projectRef: ScopedProjectRef) => unknown,
  scratch: ForkScratchActions,
) {
  return (
    event: KeyboardEvent,
    groups: ReadonlyArray<ForkNewThreadProjectGroup>,
    activeThread?: { readonly environmentId: EnvironmentId } | null | undefined,
    activeDraftThread?: { readonly environmentId: EnvironmentId } | null | undefined,
  ): boolean => {
    const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
    if (
      startInDefaultProject(
        groups,
        { activeThread, activeDraftThread, handleNewThread },
        primaryEnvironmentId,
      )
    ) {
      claim(event);
      return true;
    }
    const scratchTarget = scratch.scratchEnvironmentId(
      activeThread?.environmentId ?? activeDraftThread?.environmentId ?? primaryEnvironmentId,
    );
    if (scratchTarget !== null) {
      claim(event);
      void scratch.startScratchThread(scratchTarget);
      return true;
    }
    return false;
  };
}
