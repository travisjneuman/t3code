/**
 * Fork add-on(host-releases): HTTPS mirror guard, release-repository resolution,
 * and fork background update-check suppression extracted from selfUpdate.ts.
 */
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import {
  CLI_RELEASE_REPOSITORY_ENV,
  cliReleaseBaseUrlProblem,
  cliReleaseChannelOf,
  cliReleaseRepositoryOf,
  cliReleaseRepositoryProblem,
  shouldSkipForkBackgroundCheck,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { forkParked as upstreamForkParked } from "../serverActivation.ts";
import {
  ensurePinnedRuntimeInstalled as upstreamEnsurePinnedRuntimeInstalled,
  PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import { FORK_BUILD } from "./runtimeVersion.ts";

export const make = Effect.fnUntraced(function* (
  releaseBaseUrl: string | undefined,
  mirror: unknown,
  policy: { readonly document: ManagedPolicyDocument | undefined },
  currentVersion?: string,
) {
  const environment = yield* HostProcess.Environment;
  const releaseRepositoryOverride = Option.getOrUndefined(
    yield* Config.String(CLI_RELEASE_REPOSITORY_ENV).pipe(Config.option),
  );

  const resolveReleaseRepository = Effect.fnUntraced(function* <E>(
    failWith: (reason: string) => E,
  ) {
    const mirrorProblem = cliReleaseBaseUrlProblem(releaseBaseUrl);
    if (mirrorProblem) return yield* Effect.fail(failWith(mirrorProblem));
    const repositoryProblem = cliReleaseRepositoryProblem(
      releaseRepositoryOverride,
      releaseBaseUrl,
    );
    if (repositoryProblem) return yield* Effect.fail(failWith(repositoryProblem));
    return cliReleaseRepositoryOf(releaseRepositoryOverride, releaseBaseUrl);
  });

  const skipBackgroundCheck = (channel: CliReleaseChannel) =>
    shouldSkipForkBackgroundCheck({
      forkBuild: FORK_BUILD,
      channel,
      hasManagedMirror: mirror !== undefined,
      updatesPolicy: policy.document?.limits?.updates,
      releaseBaseUrl,
      releaseRepository: releaseRepositoryOverride,
      environment,
    });

  const ensurePinnedRuntimeInstalled: typeof upstreamEnsurePinnedRuntimeInstalled =
    Effect.fnUntraced(function* (input) {
      const mirrorProblem = cliReleaseBaseUrlProblem(releaseBaseUrl);
      if (mirrorProblem) {
        return yield* new PinnedRuntimePreflightBlockedError({
          version: input.version,
          reason: mirrorProblem,
        });
      }
      const repositoryProblem = cliReleaseRepositoryProblem(
        releaseRepositoryOverride,
        releaseBaseUrl,
      );
      if (repositoryProblem) {
        return yield* new PinnedRuntimePreflightBlockedError({
          version: input.version,
          reason: repositoryProblem,
        });
      }
      const releaseRepository = cliReleaseRepositoryOf(releaseRepositoryOverride, releaseBaseUrl);
      return yield* upstreamEnsurePinnedRuntimeInstalled({ ...input, releaseRepository });
    });

  const channel = currentVersion === undefined ? undefined : cliReleaseChannelOf(currentVersion);
  const forkParked: typeof upstreamForkParked = (effect) =>
    channel !== undefined && skipBackgroundCheck(channel)
      ? Effect.void
      : upstreamForkParked(effect);

  return {
    resolveReleaseRepository,
    skipBackgroundCheck,
    ensurePinnedRuntimeInstalled,
    forkParked,
  };
});
