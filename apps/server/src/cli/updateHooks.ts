/**
 * Fork add-on(host-releases): HTTPS mirror guard, release-repository resolution,
 * and pinned-runtime repository binding for `t3 update`, extracted from update.ts
 * to keep upstream diffs minimal.
 *
 * @module cli/updateHooks
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_REPOSITORY_ENV,
  cliReleaseBaseUrlProblem,
  cliReleaseIndexPageUrl,
  cliReleaseRepositoryOf,
  cliReleaseRepositoryProblem,
} from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";

import { ensurePinnedRuntimeInstalled as baseEnsurePinnedRuntimeInstalled } from "../cloud/pinnedRuntime.ts";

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

export const bindReleaseIndexPageUrl = Effect.fn("cli.update.bind_release_index_page_url")(
  function* <E>(input: {
    readonly environment: ReleaseEnvironment;
    readonly makeError: (reason: string) => E;
  }) {
    const releaseRepository = yield* resolveReleaseRepository(input);
    return (page: number, perPage?: number) =>
      cliReleaseIndexPageUrl(page, perPage, releaseRepository);
  },
);

export const validateReleaseConfig = Effect.fn("cli.update.validate_release_config")(function* <
  E,
>(input: { readonly environment: ReleaseEnvironment; readonly makeError: (reason: string) => E }) {
  yield* resolveReleaseRepository({ ...input, validateBaseUrl: true });
});

export const ensurePinnedRuntimeInstalled = Effect.fn("cli.update.ensure_pinned_runtime_installed")(
  function* (input: Parameters<typeof baseEnsurePinnedRuntimeInstalled>[0]) {
    const environment = yield* HostProcess.Environment;
    const releaseRepository =
      input.releaseRepository ??
      cliReleaseRepositoryOf(
        environment[CLI_RELEASE_REPOSITORY_ENV],
        environment[CLI_RELEASE_BASE_URL_ENV],
      );
    return yield* baseEnsurePinnedRuntimeInstalled({
      ...input,
      releaseRepository,
    });
  },
);
