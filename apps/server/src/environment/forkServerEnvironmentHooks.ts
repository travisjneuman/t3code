/**
 * Fork add-on(core): enriches the server environment base descriptor with fork
 * capabilities and host release facts, extracted from ServerEnvironment.ts.
 */
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { FORK_SERVER_CAPABILITIES } from "@t3tools/contracts/forkExports";
import * as Effect from "effect/Effect";

import { readServerReleaseFacts } from "./ServerReleaseFacts.ts";

export const enrichServerEnvironmentDescriptor = Effect.fnUntraced(function* (
  base: Omit<ExecutionEnvironmentDescriptor, "label" | "platform">,
) {
  const releaseFacts = yield* readServerReleaseFacts;
  return {
    ...base,
    ...releaseFacts,
    capabilities: {
      ...base.capabilities,
      ...FORK_SERVER_CAPABILITIES,
    },
  };
});
