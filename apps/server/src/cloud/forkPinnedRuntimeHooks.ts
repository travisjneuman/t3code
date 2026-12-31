/**
 * Fork add-on(host-releases): fork release-version normalization, custom release
 * repository URL resolution, and download size-cap guards extracted from pinnedRuntime.ts.
 */
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as HttpClientError from "effect/http/HttpClientError";

import {
  cliArchiveFileName,
  cliReleaseAssetUrl,
  type CliArchivePlatformKey,
} from "@t3tools/shared/cliRelease";

import * as PinnedRuntimeGuards from "./pinnedRuntimeGuards.ts";

export { checkReleaseAssetLength, releaseAssetByteCap } from "./pinnedRuntimeGuards.ts";

type BaseDownloadFailure = HttpClientError.HttpClientError | Cause.TimeoutError;

const isOversize = Schema.is(PinnedRuntimeGuards.ReleaseAssetTooLargeError);

/** A fork build (`<version>+<build>`) ships in that nightly's release. */
export const releaseVersionOf = (version: string): string => version.split("+", 1)[0] ?? version;

export const releaseTarget = (version: string, platformKey: CliArchivePlatformKey) => {
  const releaseVersion = releaseVersionOf(version);
  return {
    releaseVersion,
    fileName: cliArchiveFileName(releaseVersion, platformKey),
  };
};

export const releaseAssetUrl = (
  input: {
    readonly version: string;
    readonly releaseBaseUrl?: string | undefined;
    readonly releaseRepository?: string | undefined;
  },
  fileName: string,
): string =>
  cliReleaseAssetUrl(
    releaseVersionOf(input.version),
    fileName,
    input.releaseBaseUrl,
    input.releaseRepository,
  );

export const retryGuardedDownload =
  (
    retryPolicy: {
      readonly times: number;
      readonly schedule: Schedule.Schedule<unknown>;
    },
    isTrickle: (error: BaseDownloadFailure) => boolean,
    isTransient: (error: BaseDownloadFailure) => boolean,
  ) =>
  <A, R>(
    effect: Effect.Effect<
      A,
      BaseDownloadFailure | PinnedRuntimeGuards.ReleaseAssetTooLargeError,
      R
    >,
  ) =>
    effect.pipe(
      Effect.retry({ while: (error) => !isOversize(error) && isTrickle(error) }),
      Effect.retry({
        ...retryPolicy,
        while: (error) => !isOversize(error) && isTransient(error),
      }),
    );

export const downloadErrorStep = (
  step: string,
  cause: BaseDownloadFailure | PinnedRuntimeGuards.ReleaseAssetTooLargeError,
): string =>
  cause._tag === "TimeoutError"
    ? `${step} (timed out)`
    : PinnedRuntimeGuards.releaseAssetErrorStep(step, cause);
