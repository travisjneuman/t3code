/**
 * Fork add-on(host-releases): HTTPS mirror guard and release-repository resolution
 * for `t3 update`, extracted from update.ts to keep upstream diffs minimal.
 *
 * @module cli/updateHooks
 */
import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_REPOSITORY_ENV,
  cliReleaseBaseUrlProblem,
  cliReleaseRepositoryOf,
  cliReleaseRepositoryProblem,
} from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";

type ReleaseEnvironment = Readonly<Record<string, string | undefined>>;

export const resolveReleaseRepository = Effect.fn("cli.update.resolve_release_repository")(
  function* <E>(input: {
    readonly environment: ReleaseEnvironment;
    readonly repository?: string | undefined;
    readonly validateBaseUrl?: boolean;
    readonly makeError: (reason: string) => E;
  }) {
    const baseUrl = input.environment[CLI_RELEASE_BASE_URL_ENV];
    if (input.validateBaseUrl) {
      const mirrorProblem = cliReleaseBaseUrlProblem(baseUrl);
      if (mirrorProblem !== undefined) return yield* Effect.fail(input.makeError(mirrorProblem));
    }
    const repositoryOverride = input.repository ?? input.environment[CLI_RELEASE_REPOSITORY_ENV];
    const repositoryProblem = cliReleaseRepositoryProblem(repositoryOverride, baseUrl);
    if (repositoryProblem !== undefined) {
      return yield* Effect.fail(input.makeError(repositoryProblem));
    }
    return cliReleaseRepositoryOf(repositoryOverride, baseUrl);
  },
);
