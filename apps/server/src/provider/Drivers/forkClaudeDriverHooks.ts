/**
 * Fork add-on(fleet-sign-in, serve-efficiency): Claude login expiry decoration/reset
 * and 5-minute interval refresh gating extracted from `ClaudeDriver.ts`.
 *
 * @module provider/Drivers/forkClaudeDriverHooks
 */
import type { ServerProvider } from "@t3tools/contracts/server";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { usageCredentialKeys } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeClaudeAuth } from "../ClaudeAuth.ts";
import { makeClaudeLoginExpiry } from "../ClaudeLoginExpiry.ts";

const CLAUDE_REFRESH_INTERVAL_THRESHOLD_MS = 5 * 60_000 - 10_000;

export const shouldRefreshClaudeProviderOnInterval = (snapshot: ServerProvider): boolean =>
  snapshot.status !== "ready" ||
  snapshot.auth.status !== "authenticated" ||
  snapshot.usageLimits === undefined ||
  snapshot.usageLimits.unavailable !== undefined ||
  DateTime.toEpochMillis(DateTime.nowUnsafe()) - Date.parse(snapshot.checkedAt) >=
    CLAUDE_REFRESH_INTERVAL_THRESHOLD_MS;

export const makeClaudeDriverHooks = Effect.fnUntraced(function* (
  options: Parameters<typeof makeClaudeLoginExpiry>[0],
) {
  const loginExpiry = yield* makeClaudeLoginExpiry(options);

  const makeForkManagedServerProvider = <Settings>(
    input: Parameters<typeof makeManagedServerProvider<Settings>>[0],
  ) =>
    makeManagedServerProvider<Settings>({
      ...input,
      checkProvider: input.checkProvider.pipe(
        Effect.flatMap((provider) =>
          loginExpiry.decorate(provider).pipe(
            Effect.map((decorated) => {
              if (decorated.auth !== provider.auth) {
                const key = usageCredentialKeys.get(provider.auth);
                if (key !== undefined) usageCredentialKeys.set(decorated.auth, key);
              }
              return decorated;
            }),
          ),
        ),
      ),
      refreshOnInterval: input.refreshOnInterval ?? shouldRefreshClaudeProviderOnInterval,
    });

  const makeForkClaudeAuth = (authOptions: Parameters<typeof makeClaudeAuth>[0]) =>
    makeClaudeAuth({
      ...authOptions,
      onChanged: Effect.andThen(loginExpiry.reset, authOptions.onChanged),
    });

  return {
    makeManagedServerProvider: makeForkManagedServerProvider,
    makeClaudeAuth: makeForkClaudeAuth,
  };
});
