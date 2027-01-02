/**
 * Fork add-on(core): fork-owned schema field groups and provider defaults spread
 * into upstream `packages/contracts/src/{server,model,usage,project}.ts`.
 */
import * as Schema from "effect/Schema";
import {
  ForwardCompatibleOptional,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

const HERMES_DRIVER_KIND = ProviderDriverKind.make("hermes");
const OPENBOT_DRIVER_KIND = ProviderDriverKind.make("openbot");

/** Let Hermes use its own configured model. Never send this ID to Hermes. */
export const HERMES_DEFAULT_MODEL = "default";

export const FORK_DEFAULT_MODEL_BY_PROVIDER: Partial<Record<ProviderDriverKind, string>> = {
  [HERMES_DRIVER_KIND]: HERMES_DEFAULT_MODEL,
};

export const FORK_PROVIDER_DISPLAY_NAMES: Partial<Record<ProviderDriverKind, string>> = {
  [HERMES_DRIVER_KIND]: "Hermes Agent",
  [OPENBOT_DRIVER_KIND]: "OpenBot",
};

export const FORK_USAGE_PROVIDER_KINDS = ["hermes", "openbot"] as const;

export const ForkProjectLinkFields = {
  /** Cross-machine project link key; null unlinks on updates. */
  linkKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
};

export const ForkServerProviderAuthFields = {
  /** When the sign-in itself ends; refreshing can't extend it. */
  loginExpiresAt: ForwardCompatibleOptional(IsoDateTime),
};

export const ForkServerModelMeta = Schema.Struct({
  contextWindow: Schema.optional(PositiveInt),
  maxTokens: Schema.optional(PositiveInt),
  inputCostPerM: Schema.optional(Schema.Number),
  outputCostPerM: Schema.optional(Schema.Number),
  reasoning: Schema.optional(Schema.Boolean),
  vision: Schema.optional(Schema.Boolean),
});
export type ForkServerModelMeta = typeof ForkServerModelMeta.Type;

export const ForkServerProviderModelFields = {
  supersedes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  modelMeta: ForwardCompatibleOptional(ForkServerModelMeta),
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
