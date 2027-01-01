// Fork-owned: host-release hooks for `packages/shared/src/cliRelease.ts`.
// Preserves the exact public API and parameter order of `@t3tools/shared/cliRelease`
// while re-exporting all release-source, HTTPS, and download-size guards from `./cliReleaseGuards.ts`.
import * as ReleaseGuards from "./cliReleaseGuards.ts";
import { DEFAULT_FORK_REPOSITORY } from "./forkConfig.ts";

export * from "./cliReleaseGuards.ts";

export const FORK_CLI_RELEASE_REPOSITORY = DEFAULT_FORK_REPOSITORY;

/** `segments` added to `baseUrl`'s path, keeping its query, such as a signed mirror URL's token. */
function appendReleaseAssetPath(baseUrl: string, ...segments: ReadonlyArray<string>): string {
  const url = new URL(baseUrl);
  url.pathname = [url.pathname.replace(/\/+$/, ""), ...segments.map(encodeURIComponent)].join("/");
  return url.toString();
}

export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl?: string | undefined,
  repository: string = FORK_CLI_RELEASE_REPOSITORY,
): string {
  return ReleaseGuards.cliReleaseDownloadBaseUrl(version, baseUrl, repository);
}

/** A file of release `version`, from `baseUrl` laid out as GitHub's release downloads. */
export function cliReleaseAssetUrl(
  version: string,
  fileName: string,
  baseUrl?: string | undefined,
  repository: string = FORK_CLI_RELEASE_REPOSITORY,
): string {
  return appendReleaseAssetPath(
    baseUrl?.trim() || ReleaseGuards.cliReleaseDefaultBaseUrl(repository),
    `v${version}`,
    fileName,
  );
}

/** Page until the channel matches; nightlies can push preview/stable releases past the first page. */
export function cliReleaseIndexPageUrl(
  page: number,
  pageSize = 100,
  repository: string = FORK_CLI_RELEASE_REPOSITORY,
): string {
  return ReleaseGuards.cliReleaseIndexPageUrl(page, repository, pageSize);
}
