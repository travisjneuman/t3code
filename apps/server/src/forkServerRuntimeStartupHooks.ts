/**
 * Fork add-on(core): server startup hooks bridging auto-pull idle gating
 * (serve-efficiency) and host runtime maintenance (host-releases).
 */
import * as Effect from "effect/Effect";

import { moveServiceToCurrentRuntime } from "./cloud/currentRuntimeMove.ts";
import { refreshLauncherAndPruneRuntimes } from "./cloud/runtimeRetention.ts";
import { hasAnyAutoPullEnabled } from "./forkAutoPullHooks.ts";

export { hasAnyAutoPullEnabled };

export const runForkServiceRuntimeMaintenance = Effect.fnUntraced(function* (
  managed: boolean,
  baseDir: string,
) {
  yield* moveServiceToCurrentRuntime(managed, baseDir);
  yield* refreshLauncherAndPruneRuntimes(managed, baseDir);
});

const FORK_SERVER_RUNTIME_STARTUP_HOOKS = {
  hasAnyAutoPullEnabled,
  runServiceRuntimeMaintenance: runForkServiceRuntimeMaintenance,
} as const;

export function resolveForkServerRuntimeStartupHooks() {
  return FORK_SERVER_RUNTIME_STARTUP_HOOKS;
}
