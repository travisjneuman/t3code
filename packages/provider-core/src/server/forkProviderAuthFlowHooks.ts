/**
 * Fork add-on(fleet-sign-in): keeps existing provider sessions alive while a
 * replacement sign-in is in flight, extracted from `providerAuthFlow.ts`.
 */
import * as Effect from "effect/Effect";

export interface ForkProviderAuthFlowOptions {
  /** Keep existing sessions running until the new sign-in lands. */
  readonly keepSessionsDuringSignIn?: boolean;
}

export type ProviderAuthFlowOperation = "idle" | "auth" | "stopping" | "closed";

export function makeAuthFlowSessionPolicy(
  keepSessionsDuringSignIn: boolean | undefined,
  getOperation: () => ProviderAuthFlowOperation,
) {
  const blocksSessions = (): boolean => {
    const operation = getOperation();
    return operation !== "idle" && !(keepSessionsDuringSignIn && operation === "auth");
  };
  return {
    blocksSessions,
    isChangingCredentials: Effect.sync(blocksSessions),
    stopBeforeAuthenticate: <E, R>(stop: Effect.Effect<void, E, R>): Effect.Effect<void, E, R> =>
      keepSessionsDuringSignIn ? Effect.void : stop,
  };
}
