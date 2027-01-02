/**
 * Fork add-on(agent-instructions, codex-child-archive, tool-loop-guard): NVIDIA NIM health
 * tracking, delegated child archive gating, tool-loop guard observation, and thread-scoped
 * openSession project resolution extracted from ProviderSessionManager.ts.
 *
 * @module orchestration-v2/forkProviderSessionManagerHooks
 */
import type { ProjectId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { rememberForkAgentThread } from "@t3tools/provider-core/server/forkAgentInstructions";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import {
  isNvidiaModelSlug,
  recordNvidiaModelFailure,
  recordNvidiaModelSuccess,
} from "../agent-instructions/NvidiaNimHealth.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeToolLoopGuardWatch } from "../tool-loop-guard/ToolLoopGuard.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

export { archivesDeliveredChildren } from "./forkDelegatedChildArchive.ts";

const toolLoopGuardByRuntime = new WeakMap<
  ProviderAdapter.ProviderAdapterSessionRuntime,
  ReturnType<typeof makeToolLoopGuardWatch>
>();

/** Records a turn-start failure against NVIDIA NIM health before running the upstream failure effect. */
export const tapTurnStartFailure =
  (model: string | null, cause: Cause.Cause<unknown>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.sync(() => {
      if (model !== null && isNvidiaModelSlug(model)) {
        recordNvidiaModelFailure(model, makeProviderFailure({ cause }).message);
      }
    }).pipe(Effect.andThen(effect));

/** Observes a normalized pump event for tool-loop detection and NVIDIA NIM turn-terminal health. */
export const observePumpEvent = Effect.fnUntraced(function* <
  Entry extends {
    readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
    readonly exposedRuntime: ProviderAdapter.ProviderAdapterSessionRuntime;
  },
>(
  entry: Entry,
  event: ProviderAdapter.ProviderAdapterEvent,
  deps: {
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly serverSettings: Option.Option<ServerSettings.ServerSettingsService["Service"]>;
    readonly sessions: Ref.Ref<Map<string, Entry>>;
    readonly sessionKey: (providerSessionId: ProviderSessionId) => string;
  },
) {
  let guard = toolLoopGuardByRuntime.get(entry.runtime);
  if (guard === undefined) {
    guard = makeToolLoopGuardWatch({
      providerSessionId: entry.runtime.providerSessionId,
      driver: entry.runtime.driver,
      interruptTurn: entry.exposedRuntime.interruptTurn,
      steerTurn: entry.exposedRuntime.steerTurn,
      projectionStore: deps.projectionStore,
      serverSettings: deps.serverSettings,
      isSessionCurrent: () =>
        Ref.get(deps.sessions).pipe(
          Effect.map(
            (current) =>
              current.get(deps.sessionKey(entry.runtime.providerSessionId))?.runtime ===
              entry.runtime,
          ),
        ),
    });
    toolLoopGuardByRuntime.set(entry.runtime, guard);
  }
  yield* guard.observe(event);
  if (
    event.type === "turn.terminal" &&
    entry.runtime.providerSession.model !== null &&
    isNvidiaModelSlug(entry.runtime.providerSession.model)
  ) {
    if (event.status === "failed") {
      recordNvidiaModelFailure(
        entry.runtime.providerSession.model,
        `${event.failure.message}${event.failure.code ? ` (${event.failure.code})` : ""}`,
      );
    } else if (event.status === "completed") {
      recordNvidiaModelSuccess(entry.runtime.providerSession.model);
    }
  }
});

/** Records a provider runtime failure against NVIDIA NIM health and returns the detail unchanged. */
export function recordRuntimeFailure(model: string | null, detail: string): string {
  if (model !== null && isNvidiaModelSlug(model)) {
    recordNvidiaModelFailure(model, detail);
  }
  return detail;
}

/** Remembers thread ancestry for Agents settings and returns `{ projectId }` for `adapter.openSession`. */
export const openSessionOptions = (
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
): Effect.Effect<{ readonly projectId?: ProjectId }> =>
  projectionStore.getThread(threadId).pipe(
    Effect.tap((thread) => Effect.sync(() => rememberForkAgentThread(thread))),
    Effect.map((thread): { readonly projectId?: ProjectId } => ({ projectId: thread.projectId })),
    Effect.orElseSucceed((): { readonly projectId?: ProjectId } => ({})),
  );
