/**
 * Live host resource snapshot and safe online SQLite compaction RPCs for the
 * Settings → Environments Fleet Health card. Fork add-on: thread retention.
 */
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { IsoDateTime, NonNegativeInt } from "./baseSchemas.ts";

export const FORK_HEALTH_WS_METHODS = {
  hostResources: "fork.hostResources",
  compactDatabase: "fork.compactDatabase",
} as const;

export const ForkHostResourcesResult = Schema.Struct({
  hostname: Schema.String,
  platform: Schema.String,
  cpuCores: NonNegativeInt,
  load1m: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  rssBytes: NonNegativeInt,
  freeMemBytes: NonNegativeInt,
  totalMemBytes: NonNegativeInt,
  dbBytes: NonNegativeInt,
  walBytes: NonNegativeInt,
  freelistBytes: Schema.optionalKey(NonNegativeInt),
  autoVacuum: Schema.optionalKey(NonNegativeInt),
  coldArchiveBytes: NonNegativeInt,
  coldArchiveFiles: NonNegativeInt,
  activeWorkers: NonNegativeInt,
  detachedLaunchd: Schema.optional(Schema.Boolean),
  sampledAt: IsoDateTime,
});
export type ForkHostResourcesResult = typeof ForkHostResourcesResult.Type;

export const ForkCompactDatabaseResult = Schema.Struct({
  beforeBytes: NonNegativeInt,
  afterBytes: NonNegativeInt,
  freedBytes: NonNegativeInt,
  message: Schema.String,
});
export type ForkCompactDatabaseResult = typeof ForkCompactDatabaseResult.Type;

export class ForkHealthError extends Schema.TaggedError<ForkHealthError>()("ForkHealthError", {
  message: Schema.String,
}) {}

const ForkHostResourcesRpc = Rpc.make(FORK_HEALTH_WS_METHODS.hostResources, {
  payload: Schema.Struct({}),
  success: ForkHostResourcesResult,
  error: Schema.Union([ForkHealthError, EnvironmentAuthorizationError]),
});

const ForkCompactDatabaseRpc = Rpc.make(FORK_HEALTH_WS_METHODS.compactDatabase, {
  payload: Schema.Struct({}),
  success: ForkCompactDatabaseResult,
  error: Schema.Union([ForkHealthError, EnvironmentAuthorizationError]),
});

export const ForkHealthRpcs = [ForkHostResourcesRpc, ForkCompactDatabaseRpc] as const;

export const FORK_HEALTH_RPC_SCOPES = {
  [FORK_HEALTH_WS_METHODS.hostResources]: AuthOrchestrationReadScope,
  [FORK_HEALTH_WS_METHODS.compactDatabase]: AuthEnvironmentMaintainScope,
} as const;
