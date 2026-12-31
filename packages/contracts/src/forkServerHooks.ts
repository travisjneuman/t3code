/**
 * Fork add-on(core): fork-owned schema field groups spread into upstream
 * `packages/contracts/src/server.ts` structs (`ServerProviderAuth`,
 * `ServerProviderModel`, and `ServerEventLoopStall`).
 */
import * as Schema from "effect/Schema";
import {
  ForwardCompatibleOptional,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const ForkServerProviderAuthFields = {
  /** When the sign-in itself ends; refreshing can't extend it. */
  loginExpiresAt: ForwardCompatibleOptional(IsoDateTime),
};

export const ForkServerProviderModelFields = {
  supersedes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
};

export const ForkServerEventLoopStallFields = {
  /**
   * CPU time the T3 Code server process used over the sample interval that included the stall.
   * Sent only where there is no load average (Windows); older servers omit it. It describes
   * this process, not the whole host.
   */
  processCpu: Schema.optionalKey(
    Schema.Struct({
      cpuMs: NonNegativeInt,
      intervalMs: PositiveInt,
    }),
  ),
};
