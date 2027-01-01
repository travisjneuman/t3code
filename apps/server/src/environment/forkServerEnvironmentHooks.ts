/**
 * Fork add-on(core): enriches the server environment base descriptor with fork
 * capabilities, effective nightly serverVersion, and host release facts.
 */
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { FORK_SERVER_CAPABILITIES } from "@t3tools/contracts/forkExports";
import * as Effect from "effect/Effect";

import { FORK_SERVER_VERSION } from "../cloud/runtimeVersion.ts";
import { readServerReleaseFacts } from "./ServerReleaseFacts.ts";

export const enrichServerEnvironmentDescriptor = Effect.fnUntraced(function* (
  base: Omit<ExecutionEnvironmentDescriptor, "label" | "platform">,
) {
  const releaseFacts = yield* readServerReleaseFacts;
  return {
    ...base,
    serverVersion: FORK_SERVER_VERSION,
    ...releaseFacts,
    capabilities: {
      ...base.capabilities,
      ...FORK_SERVER_CAPABILITIES,
    },
  };
});
