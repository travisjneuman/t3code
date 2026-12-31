/**
 * Fork add-on(core): fork-owned settings schema fields, defaults, and helpers
 * extracted from settings.ts to keep upstream diffs minimal.
 *
 * @module contracts/forkSettingsSchemas
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
export {
  AGENT_NULLABLE_PROJECT_SETTING_KEYS,
  AGENT_PROJECT_SCOPED_SETTING_KEYS,
  AgentSettingsOptionalFields,
} from "./forkAgentSettings.ts"; // Fork add-on(agent-instructions)
import { CodexHiddenModelsSettingFields } from "./forkCodexSettings.ts"; // Fork add-on(codex-hidden-models)
import { ForkServerSettingsFields, ForkServerSettingsPatchFields } from "./forkServerSettings.ts"; // Fork add-on(core)

export { ForkServerSettingsPatchFields };

/** Fork add-on(compact-cards): client settings fields added by the fork. */
export const ForkClientSettingsFields = {
  /** One panel width for every thread and Other Agents session by default. */
  sharedPanelWidth: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
};

/** Fork add-on(removable-providers): default enabled flag for removable providers. */
export const REMOVABLE_PROVIDER_DEFAULT_ENABLED = false;

const ForkDisabledByDefaultEnabledField = Schema.Boolean.pipe(
  Schema.withDecodingDefault(Effect.succeed(REMOVABLE_PROVIDER_DEFAULT_ENABLED)),
  Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
);

/**
 * Fork add-on(removable-providers,codex-hidden-models): applies fork defaults and
 * extra fields to CodexSettings.
 */
export const withForkCodexSettingsFields = <
  const Fields extends Schema.Struct.Fields & {
    readonly enabled: typeof ForkDisabledByDefaultEnabledField;
  },
>(
  fields: Fields,
): Fields & typeof CodexHiddenModelsSettingFields => ({
  ...fields,
  enabled: ForkDisabledByDefaultEnabledField,
  ...CodexHiddenModelsSettingFields,
});

const ForkUsageHistoryRetentionDays = Schema.Union([
  Schema.Int.check(Schema.isGreaterThan(0)),
  Schema.Literal("unlimited"),
]).pipe(Schema.withDecodingDefault(Effect.succeed("unlimited" as const)));

/**
 * Fork add-on(core,usage-all-time): spreads fork server settings fields and keeps
 * all scanned usage days by default for all-time usage views.
 */
export const withForkServerSettingsFields = <
  const Fields extends Schema.Struct.Fields & {
    readonly usageHistoryRetentionDays: typeof ForkUsageHistoryRetentionDays;
  },
>(
  fields: Fields,
): Fields & typeof ForkServerSettingsFields => ({
  ...fields,
  ...ForkServerSettingsFields,
  usageHistoryRetentionDays: ForkUsageHistoryRetentionDays,
});

const FORK_DISABLED_PROVIDER_DRIVERS = ["claudeAgent", "hermes", "openbot"] as const;
const FORK_ENABLED_DEFAULT_INSTANCES = ["codex"] as const;

/**
 * Fork add-on(removable-providers,hermes,openbot): builds the default disabled driver
 * set and enabled default instance set with fork overrides applied.
 */
export function makeForkProviderDefaultSets(
  upstreamDisabledDrivers: ReadonlyArray<ProviderDriverKind>,
): {
  readonly disabledDrivers: ReadonlySet<ProviderDriverKind>;
  readonly enabledDefaultInstances: ReadonlySet<ProviderInstanceId>;
} {
  return {
    disabledDrivers: new Set([
      ...upstreamDisabledDrivers,
      ...FORK_DISABLED_PROVIDER_DRIVERS.map((driver) => ProviderDriverKind.make(driver)),
    ]),
    enabledDefaultInstances: new Set(
      FORK_ENABLED_DEFAULT_INSTANCES.map((instanceId) => ProviderInstanceId.make(instanceId)),
    ),
  };
}
