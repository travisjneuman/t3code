/**
 * Fork add-on(hermes): route new Hermes thread launches to the Scratch project,
 * extracted from ThreadLaunchService.ts.
 */
import * as Effect from "effect/Effect";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type { ThreadLaunchError, ThreadLaunchInput } from "./ThreadLaunchService.ts";

/** Hermes works in its own folder, so a new thread on it lives in the Scratch project. */
export const makeHermesInScratch = Effect.fnUntraced(function* (
  mapError: (
    input: ThreadLaunchInput,
    operation: ThreadLaunchError["operation"],
  ) => (cause: unknown) => ThreadLaunchError,
) {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;

  return Effect.fn("ThreadLaunchService.hermesInScratch")(function* (input: ThreadLaunchInput) {
    if (input.reuseExistingThread === true) return input;
    const providers = yield* providerRegistry.getProviders;
    const instance = providers.find(
      (provider) => provider.instanceId === input.modelSelection.instanceId,
    );
    if (instance?.driver !== "hermes") return input;
    const { projectId } = yield* managedFolders.ensureScratchProject.pipe(
      Effect.mapError(mapError(input, "resolve-project")),
    );
    return { ...input, projectId, workspaceStrategy: { type: "root" as const } };
  });
});
