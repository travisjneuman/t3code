/**
 * Fork add-on(host-releases): fork release-version normalization, custom release
 * repository URL/index resolution, and download size-cap guards extracted from `pinnedRuntime.ts`.
 *
 * @module cloud/forkPinnedRuntimeHooks
 */
import type * as Cause from "effect/Cause";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  CLI_RELEASE_CHECKSUMS_FILE,
  cliArchiveFileName,
  cliReleaseAssetUrl,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  type CliArchivePlatformKey,
  parseChecksums,
} from "@t3tools/shared/cliRelease";
import * as HttpObservability from "@t3tools/shared/httpObservability";

import * as PinnedRuntimeGuards from "./pinnedRuntimeGuards.ts";

export { checkReleaseAssetLength, releaseAssetByteCap } from "./pinnedRuntimeGuards.ts";

type BaseDownloadFailure = HttpClientError.HttpClientError | Cause.TimeoutError;

const isOversize = Schema.is(PinnedRuntimeGuards.ReleaseAssetTooLargeError);

const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_RELEASE_INDEX_MAX_PAGES = 10;

const GithubReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    assets: Schema.optional(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          url: Schema.String,
        }),
      ),
    ),
  }),
);
const decodeGithubReleaseIndex = Schema.decodeUnknownEffect(
  Schema.fromJsonString(GithubReleaseIndex),
);

export interface InstallErrorFields {
  readonly step: string;
  readonly httpStatus?: number | undefined;
  readonly downloadHost?: string | undefined;
  readonly cause?: unknown;
}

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

/**
 * Enforce declared Content-Length and streaming byte-cap guards, non-oversize retries,
 * error-step mapping, and URL parameter redaction for a pinned-runtime asset download.
 */
export function runGuardedDownload<A, E, R>(
  options: {
    readonly retryPolicy: {
      readonly times: number;
      readonly schedule: Schedule.Schedule<unknown>;
    };
    readonly isTrickle: (error: BaseDownloadFailure) => boolean;
    readonly isTransient: (error: BaseDownloadFailure) => boolean;
    readonly step: string;
    readonly url: string;
    readonly getReceived: () => number;
    readonly makeError: (fields: InstallErrorFields) => E;
  },
  run: (
    guardResponse: (
      response: HttpClientResponse.HttpClientResponse,
    ) => Effect.Effect<
      Stream.Stream<
        Uint8Array,
        HttpClientError.HttpClientError | PinnedRuntimeGuards.ReleaseAssetTooLargeError
      >,
      PinnedRuntimeGuards.ReleaseAssetTooLargeError
    >,
  ) => Effect.Effect<A, BaseDownloadFailure | PinnedRuntimeGuards.ReleaseAssetTooLargeError, R>,
): Effect.Effect<A, E, R> {
  const guardResponse = (response: HttpClientResponse.HttpClientResponse) =>
    PinnedRuntimeGuards.checkReleaseAssetLength(response).pipe(
      Effect.as(
        Stream.suspend(() =>
          response.stream.pipe(
            Stream.tap(PinnedRuntimeGuards.releaseAssetByteCap(options.getReceived())),
          ),
        ),
      ),
    );

  return run(guardResponse).pipe(
    retryGuardedDownload(options.retryPolicy, options.isTrickle, options.isTransient),
    Effect.mapError((cause) =>
      options.makeError({
        step: downloadErrorStep(options.step, cause),
        httpStatus:
          HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
            ? cause.reason.response.status
            : undefined,
        downloadHost: URL.parse(
          HttpClientError.isHttpClientError(cause) ? cause.request.url : options.url,
        )?.host,
        cause,
      }),
    ),
    // A mirror's query can sign the download under any name, such as a token or signature.
    HttpObservability.redactingEveryUrlParam,
  );
}

/** Build fork-aware GitHub release index, named asset, and checksum lookup helpers. */
export function makeReleaseLookup<
  Input extends {
    readonly version: string;
    readonly httpClient: HttpClient.HttpClient;
    readonly releaseBaseUrl?: string | undefined;
    readonly githubToken?: string | undefined;
    readonly releaseRepository?: string | undefined;
  },
  Progress,
  E,
>(deps: {
  readonly stallTimeout: Duration.Input;
  readonly retryPolicy: {
    readonly times: number;
    readonly schedule: Schedule.Schedule<unknown>;
  };
  readonly isTransient: (error: BaseDownloadFailure) => boolean;
  readonly isUnpublishedRelease: (error: unknown) => boolean;
  readonly makeError: (fields: InstallErrorFields) => E;
  readonly fetchReleaseAsset: (
    httpClient: HttpClient.HttpClient,
    url: string,
    step: string,
    resume: boolean,
    onProgress?: (progress: Progress) => void,
    headers?: Readonly<Record<string, string>>,
  ) => Effect.Effect<Uint8Array, E>;
}) {
  const resolveGithubReleaseAssets = Effect.fn(
    "cloud.pinned_runtime.resolve_github_release_assets",
  )(function* (
    httpClient: HttpClient.HttpClient,
    version: string,
    githubToken: string,
    repository?: string,
  ) {
    const tag = `v${version}`;
    for (let page = 1; page <= GITHUB_RELEASE_INDEX_MAX_PAGES; page += 1) {
      const url = cliReleaseIndexPageUrl(page, undefined, repository);
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
        HttpClientRequest.setHeader("Authorization", `Bearer ${githubToken}`),
      );
      const body = yield* httpClient.execute(request).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
        Effect.timeout(deps.stallTimeout),
        Effect.retry({ ...deps.retryPolicy, while: deps.isTransient }),
        Effect.mapError((cause) =>
          deps.makeError({
            step:
              cause._tag === "TimeoutError"
                ? "listing t3 releases (timed out)"
                : "listing t3 releases",
            httpStatus:
              HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
                ? cause.reason.response.status
                : undefined,
            downloadHost: URL.parse(
              HttpClientError.isHttpClientError(cause) ? cause.request.url : url,
            )?.host,
            cause,
          }),
        ),
      );
      const releases = yield* decodeGithubReleaseIndex(body).pipe(
        Effect.mapError((cause) =>
          deps.makeError({
            step: "decoding the t3 release index",
            cause,
          }),
        ),
      );
      const release = releases.find((candidate) => candidate.tag_name === tag);
      if (release !== undefined) {
        return new Map((release.assets ?? []).map((asset) => [asset.name, asset.url] as const));
      }
      if (releases.length === 0) break;
    }
    return yield* Effect.fail(
      deps.makeError({
        step: `finding t3@${version} in GitHub releases`,
      }),
    );
  });

  const fetchNamedReleaseAsset = Effect.fn("cloud.pinned_runtime.fetch_named_release_asset")(
    function* (
      input: Input,
      fileName: string,
      step: string,
      resume: boolean,
      releaseAssets: ReadonlyMap<string, string> | undefined,
      onProgress?: (progress: Progress) => void,
    ) {
      if (releaseAssets !== undefined) {
        const assetUrl = releaseAssets.get(fileName);
        if (assetUrl === undefined) {
          return yield* Effect.fail(
            deps.makeError({
              step: `finding ${fileName} in the t3 release assets`,
            }),
          );
        }
        const headers: Record<string, string> = { Accept: "application/octet-stream" };
        if (input.githubToken !== undefined && URL.parse(assetUrl)?.origin === GITHUB_API_ORIGIN) {
          headers["Authorization"] = `Bearer ${input.githubToken}`;
        }
        return yield* deps.fetchReleaseAsset(
          input.httpClient,
          assetUrl,
          step,
          resume,
          onProgress,
          headers,
        );
      }
      return yield* deps.fetchReleaseAsset(
        input.httpClient,
        releaseAssetUrl(input, fileName),
        step,
        resume,
        onProgress,
      );
    },
  );

  const publishedArchive = Effect.fn("cloud.pinned_runtime.published_archive")(function* (
    input: Input,
    platformKey: CliArchivePlatformKey,
  ) {
    const { releaseVersion, fileName } = releaseTarget(input.version, platformKey);
    const canUseGithubApi = input.releaseBaseUrl === undefined && input.githubToken !== undefined;
    let releaseAssets: ReadonlyMap<string, string> | undefined;
    const fetchChecksumsFromApi = Effect.gen(function* () {
      releaseAssets = yield* resolveGithubReleaseAssets(
        input.httpClient,
        releaseVersion,
        input.githubToken!,
        input.releaseRepository,
      );
      return yield* fetchNamedReleaseAsset(
        input,
        CLI_RELEASE_CHECKSUMS_FILE,
        "downloading the t3 release checksums",
        false,
        releaseAssets,
      );
    });
    // Preview releases stay GitHub drafts, so their public download URLs always 404.
    const checksumsBytes =
      canUseGithubApi && cliReleaseChannelOf(input.version) === "preview"
        ? yield* fetchChecksumsFromApi
        : yield* fetchNamedReleaseAsset(
            input,
            CLI_RELEASE_CHECKSUMS_FILE,
            "downloading the t3 release checksums",
            false,
            undefined,
          ).pipe(
            Effect.catchIf(
              (error) => canUseGithubApi && deps.isUnpublishedRelease(error),
              () => fetchChecksumsFromApi,
            ),
          );
    const checksums = parseChecksums(new TextDecoder().decode(checksumsBytes));
    const expected = checksums.get(fileName);
    if (expected === undefined) {
      return yield* Effect.fail(
        deps.makeError({
          step: `finding ${fileName} in the t3 release checksums`,
        }),
      );
    }
    return { fileName, expected, releaseAssets, checksums };
  });

  return { fetchNamedReleaseAsset, publishedArchive };
}
