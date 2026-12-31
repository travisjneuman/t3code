/**
 * Fork add-on(host-releases): HTTPS mirror guard, release-repository resolution,
 * and fork background update-check suppression extracted from selfUpdate.ts.
 */
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import {
  CLI_RELEASE_REPOSITORY_ENV,
  cliReleaseBaseUrlProblem,
  cliReleaseRepositoryOf,
  cliReleaseRepositoryProblem,
  shouldSkipForkBackgroundCheck,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { FORK_BUILD } from "./runtimeVersion.ts";

export const make = Effect.fnUntraced(function* (
  releaseBaseUrl: string | undefined,
  mirror: unknown,
  policy: { readonly document: ManagedPolicyDocument | undefined },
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

  return {
    resolveReleaseRepository,
    skipBackgroundCheck,
  };
});
