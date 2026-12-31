/**
 * Fork add-on(host-releases): release-source schema, host descriptor fields, and
 * runtime version formatting extracted from `packages/contracts/src/environment.ts`.
 */
import * as Schema from "effect/Schema";

import { ForwardCompatibleOptional, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ServerReleaseSource = Schema.Literals(["fork", "upstream", "custom"]);
export type ServerReleaseSource = typeof ServerReleaseSource.Type;

export const ForkEnvironmentDescriptorFields = {
  /** Absent means unknown. */
  releaseSource: ForwardCompatibleOptional(ServerReleaseSource),
  /** Server start time. */
  startedAt: Schema.optionalKey(IsoDateTime),
  /** Fork commit of a host build. */
  forkBuild: Schema.optionalKey(TrimmedNonEmptyString),
};

/**
 * The version a server's launcher selects and update targets name. Two fork builds
 * of one upstream nightly differ only here.
 */
export const environmentRuntimeVersion = (environment: {
  readonly serverVersion: string;
  readonly forkBuild?: string | undefined;
}): string =>
  environment.forkBuild === undefined
    ? environment.serverVersion
    : `${environment.serverVersion}+${environment.forkBuild}`;
