// Fork-owned: release-source classification and download guards for host updates. Re-exported
// through `@t3tools/shared/cliRelease` because the shared package has no subpath for this file.

import { DEFAULT_FORK_REPOSITORY } from "./forkConfig.ts";

export {
  DEFAULT_FORK_OWNER,
  DEFAULT_FORK_REPOSITORY,
  DEFAULT_LAUNCHD_LABEL,
  DEFAULT_MAC_APP_BUNDLE_PATH,
  FORK_REPOSITORY_ENV,
  LAUNCHD_LABEL_ENV,
  MAC_APP_BUNDLE_PATH_ENV,
  PUSH_SAFE_OWNERS_ENV,
  resolveAllowedPushOwners,
  resolveForkRepository,
  resolveLaunchdLabel,
  resolveMacAppBundlePath,
} from "./forkConfig.ts";

export type CliReleaseSource = "fork" | "upstream" | "custom";

export const CLI_RELEASE_REPOSITORY_ENV = "T3CODE_RELEASE_REPOSITORY";
const CLI_RELEASE_REPOSITORY = DEFAULT_FORK_REPOSITORY;

const GITHUB_REPOSITORY =
  /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})$/;

const isGithubRepository = (value: string) => {
  const name = GITHUB_REPOSITORY.exec(value)?.[2];
  return name !== undefined && name !== "." && name !== "..";
};

/** The `owner/name` a `https://github.com/<owner>/<name>/releases/download` base points at. */
const githubReleaseRepositoryOf = (baseUrl: string | undefined): string | undefined => {
  const fromBase = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/*$/i.exec(
    baseUrl?.trim() ?? "",
  )?.[1];
  return fromBase !== undefined && isGithubRepository(fromBase) ? fromBase : undefined;
};

/** Discovery reads the repository while downloads read the base, so a GitHub base must agree. */
export function cliReleaseRepositoryProblem(
  repository: string | undefined,
  baseUrl?: string,
): string | undefined {
  const trimmed = repository?.trim();
  if (!trimmed) return undefined;
  if (!isGithubRepository(trimmed)) {
    return "T3CODE_RELEASE_REPOSITORY must be a GitHub owner/name. Fix or remove it, then try again.";
  }
  const fromBase = githubReleaseRepositoryOf(baseUrl);
  return fromBase === undefined || fromBase.toLowerCase() === trimmed.toLowerCase()
    ? undefined
    : `T3CODE_RELEASE_REPOSITORY (${trimmed}) and T3CODE_RELEASE_BASE_URL (${fromBase}) name different repositories. Make them match or remove one, then try again.`;
}

export function cliReleaseRepositoryOf(repository: string | undefined, baseUrl?: string): string {
  const problem = cliReleaseRepositoryProblem(repository, baseUrl);
  if (problem) throw new Error(problem);
  return repository?.trim() || githubReleaseRepositoryOf(baseUrl) || CLI_RELEASE_REPOSITORY;
}

export const cliReleaseDefaultBaseUrl = (repository: string) =>
  `https://github.com/${repository}/releases/download`;

export function cliReleaseSourceOf(
  baseUrl: string | undefined,
  repository: string = CLI_RELEASE_REPOSITORY,
) {
  return classifyCliReleaseBaseUrl(baseUrl?.trim() || cliReleaseDefaultBaseUrl(repository));
}

export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl?: string,
  repository: string = CLI_RELEASE_REPOSITORY,
): string {
  return `${(baseUrl?.trim() || cliReleaseDefaultBaseUrl(repository)).replace(/\/+$/, "")}/v${version}`;
}

export function cliReleaseIndexPageUrl(
  page: number,
  repository: string = CLI_RELEASE_REPOSITORY,
  pageSize = 100,
): string {
  return `https://api.github.com/repos/${repository}/releases?per_page=${pageSize}&page=${page}`;
}

export function cliReleaseChannelOf(version: string) {
  // Fork host builds append `+<fork build>`, which keeps the channel.
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+(?:\+[0-9A-Za-z.-]+)?$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

const FORK_RELEASE_BASE_URL = cliReleaseDefaultBaseUrl(DEFAULT_FORK_REPOSITORY);
const UPSTREAM_RELEASE_BASE_URL = "https://github.com/pingdotgg/t3code/releases/download";

const normalizeBaseUrl = (baseUrl: string): string =>
  baseUrl.trim().replace(/\/+$/, "").toLowerCase();

/**
 * `effectiveBaseUrl` is the override when one is set, otherwise the build's default base URL.
 */
function classifyCliReleaseBaseUrl(effectiveBaseUrl: string): CliReleaseSource {
  const normalized = normalizeBaseUrl(effectiveBaseUrl);
  if (normalized === normalizeBaseUrl(FORK_RELEASE_BASE_URL)) return "fork";
  if (normalized === normalizeBaseUrl(UPSTREAM_RELEASE_BASE_URL)) return "upstream";
  return "custom";
}

/**
 * Archives are verified against SHA256SUMS fetched from the same base, so a plain-HTTP mirror
 * lets anyone on the path swap both. Returns a user-facing reason, or undefined when the base is
 * unset (the HTTPS default applies) or acceptable.
 */
export function cliReleaseBaseUrlProblem(baseUrl: string | undefined): string | undefined {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return undefined;
  let protocol: string;
  try {
    protocol = new URL(trimmed).protocol;
  } catch {
    return "T3CODE_RELEASE_BASE_URL is not a valid URL. Fix or remove it, then try again.";
  }
  return protocol === "https:"
    ? undefined
    : `T3CODE_RELEASE_BASE_URL must use https:// (it uses ${protocol}). Fix or remove it, then try again.`;
}

/**
 * Release archives are a few hundred MB at most and are buffered in memory before the checksum
 * check, so a hostile or broken mirror must not be able to stream unbounded data.
 */
const CLI_RELEASE_ASSET_MAX_BYTES = 768 * 1024 * 1024;

/** Phrased to follow a download step, e.g. "downloading the t3 release archive (…)". */
export function cliReleaseAssetSizeProblem(bytes: number): string | undefined {
  return bytes > CLI_RELEASE_ASSET_MAX_BYTES
    ? `stopped: larger than the ${CLI_RELEASE_ASSET_MAX_BYTES / (1024 * 1024)} MB download limit`
    : undefined;
}

const LOCAL_FORK_BUILD_PATTERN = /^[0-9a-f]{12}$/;
const CLI_RELEASE_BASE_URL_ENV = "T3CODE_RELEASE_BASE_URL";
const UNPUBLISHED_FORK_RELEASE_REPOSITORY = DEFAULT_FORK_REPOSITORY.toLowerCase();

/**
 * Locally built fork hosts stage from host builds, so skip hourly lookups against the fork's
 * default unpublished GitHub repository unless a mirror, updates policy, or env override applies.
 */
export function shouldSkipForkBackgroundCheck(input: {
  readonly forkBuild: string | undefined;
  readonly channel: ReturnType<typeof cliReleaseChannelOf>;
  readonly hasManagedMirror: boolean;
  readonly updatesPolicy?: unknown;
  readonly releaseBaseUrl?: string | undefined;
  readonly releaseRepository?: string | undefined;
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly defaultReleaseRepository?: string | undefined;
}): boolean {
  const baseUrlOverride =
    input.releaseBaseUrl?.trim() || input.environment?.[CLI_RELEASE_BASE_URL_ENV]?.trim();
  const repositoryOverride =
    input.releaseRepository?.trim() || input.environment?.[CLI_RELEASE_REPOSITORY_ENV]?.trim();
  const defaultReleaseRepository = input.defaultReleaseRepository ?? CLI_RELEASE_REPOSITORY;
  return (
    input.forkBuild !== undefined &&
    LOCAL_FORK_BUILD_PATTERN.test(input.forkBuild) &&
    (input.channel === "nightly" || input.channel === "stable") &&
    !input.hasManagedMirror &&
    input.updatesPolicy === undefined &&
    !baseUrlOverride &&
    !repositoryOverride &&
    defaultReleaseRepository.trim().toLowerCase() === UNPUBLISHED_FORK_RELEASE_REPOSITORY
  );
}
