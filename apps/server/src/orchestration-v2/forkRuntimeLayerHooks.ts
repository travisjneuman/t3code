/**
 * Fork add-on(core,session-details): runtime layer composition hooks extracted from runtimeLayer.ts
 * so upstream keeps one-line core and production layer hooks.
 *
 * @module orchestration-v2/forkRuntimeLayerHooks
 */
import * as Layer from "effect/Layer";

import * as SessionInsights from "../sessionInsights/SessionInsights.ts";
import * as ForkRuntimeLayers from "./forkRuntimeLayers.ts";

/** Session details layer wired with upstream's thread management and provider session manager. */
export const core = <A1, E1, R1, A2, E2, R2>(
  threadManagement: Layer.Layer<A1, E1, R1>,
  providerSessionManager: Layer.Layer<A2, E2, R2>,
) =>
  SessionInsights.layer.pipe(
    Layer.provide(Layer.mergeAll(threadManagement, providerSessionManager)),
  );

/** Fork production layers wired with upstream's shared orchestration dependencies. */
export const production = <A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5>(
  projectService: Layer.Layer<A1, E1, R1>,
  orchestrator: Layer.Layer<A2, E2, R2>,
  eventSink: Layer.Layer<A3, E3, R3>,
  eventStore: Layer.Layer<A4, E4, R4>,
  managedProjectFolders: Layer.Layer<A5, E5, R5>,
) =>
  ForkRuntimeLayers.make(
    Layer.mergeAll(projectService, orchestrator, eventSink, eventStore, managedProjectFolders),
  );
